"""Observe or enable the distribution's scheduled security updates."""
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time


class _UpdateStop(Exception):
    pass


class _LinuxUpdates:
    # postinst may turn on 20auto-upgrades before the first simulation. Keep
    # only unattended upgrades paused through a disconnect, not list refreshes.
    pause = b'// MyClaw guided setup: pending dry run\nAPT::Periodic::Unattended-Upgrade "0";\n'
    schedule = b'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n'
    locks = {
        "/var/lib/dpkg/lock", "/var/lib/dpkg/lock-frontend", "/var/lib/apt/lists/lock",
        "/var/cache/apt/archives/lock", "/run/unattended-upgrades.lock", "/var/lib/apt/daily_lock",
    }
    dependencies = {
        "unattended-upgrades", "python3-apt", "python3-dbus", "python3-distro-info",
        "distro-info-data", "lsb-base", "lsb-release", "ucf", "xz-utils", "libdbus-1-3",
        "libcap2", "libapparmor1", "libexpat1", "sensible-utils", "python-apt-common",
        "libtext-charwidth-perl", "libtext-wrapi18n-perl", "libatomic1", "libglib2.0-0t64",
        "procps", "libproc2-0",
    }
    env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C",
           "DEBIAN_FRONTEND": "noninteractive", "NEEDRESTART_MODE": "l"}

    def __init__(self, distro, can_apply, root=Path("/")):
        self.distro = distro
        self.can_apply = can_apply
        self.root = root
        self.parts = root / "etc/apt/apt.conf.d"
        self.guard = self.parts / "99myclaw-pending"
        self.defaults = self.parts / "19myclaw-periodic"

    def run(self, *args, timeout=12, codes=(0,), config=None, failure="unknown"):
        env = self.env if config is None else dict(self.env, APT_CONFIG=str(config))
        result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, env=env, timeout=timeout)
        if result.returncode not in codes:
            raise _UpdateStop(failure)
        return result.stdout.decode("utf-8", "replace").strip()

    def last_run(self):
        # apt.systemd.daily touches upgrade-stamp only after unattended-upgrade
        # exits successfully. Its download-only phase uses a different stamp.
        result = self.run("systemctl", "show", "apt-daily-upgrade.service", "-p", "Result", "--value")
        if result in ("exit-code", "signal", "timeout", "core-dump", "oom-kill"):
            return "failed"
        stamp = self.root / "var/lib/apt/periodic/upgrade-stamp"
        if result != "success" or not stamp.is_file() or stamp.is_symlink():
            return "unknown"
        when = stamp.stat().st_mtime
        for path in (self.root / "var/log/unattended-upgrades/unattended-upgrades.log",
                     self.parts / "20auto-upgrades", self.parts / "50unattended-upgrades", self.defaults):
            if path.exists() and path.stat().st_mtime > when:
                return "unknown"
        return "ok" if 0 <= time.time() - when <= 48 * 3600 else "unknown"

    def paused(self):
        try:
            info = self.guard.lstat()
        except FileNotFoundError:
            return False
        if (not stat.S_ISREG(info.st_mode) or info.st_size != len(self.pause)
                or self.guard.read_bytes() != self.pause):
            raise _UpdateStop("custom")
        return True

    def dump(self, pending):
        if not pending:
            return self.run("apt-config", "dump")
        # Inspect the effective post-activation policy without unpausing it or
        # overriding a later administrator change. Never used by a read-only scan.
        with tempfile.TemporaryDirectory(dir=self.parts, prefix=".myclaw-") as directory:
            folder = Path(directory)
            for path in self.parts.iterdir():
                if path != self.guard and not path.name.startswith(".") and path.is_file():
                    (folder / path.name).symlink_to(path)
            config = folder / ".apt.conf"
            with config.open("x", encoding="ascii") as stream:
                stream.write(f'Dir::Etc::parts "{folder}";\n')
            return self.run("apt-config", "dump", config=config)

    def policy(self, installed, pending=False):
        conf = {}
        for line in self.dump(pending).splitlines():
            match = re.fullmatch(r'(\S+) "(.*)";', line)
            if match and match[2]:
                conf.setdefault(match[1].lower(), []).append(match[2])
        for key in ("unattended-upgrade::automatic-reboot", "unattended-upgrade::installonshutdown",
                    "unattended-upgrade::remove-unused-dependencies", "apt::get::allowunauthenticated",
                    "acquire::allowinsecurerepositories", "acquire::allowweakrepositories",
                    "acquire::allowdowngradetoinsecurerepositories"):
            if conf.get(key, ["false"])[0].lower() not in ("false", "0", "no"):
                raise _UpdateStop("custom")
        for key in ("apt::periodic::enable", "acquire::check-valid-until", "acquire::check-date"):
            if conf.get(key, ["1"])[0].lower() not in ("true", "1", "yes"):
                raise _UpdateStop("custom")
        if self.distro == "ubuntu":
            origin_key = "unattended-upgrade::allowed-origins::"
            base = "${distro_id}:${distro_codename}"
            security = {base + "-security", "Ubuntu:noble-security"}
            allowed = security | {base, "Ubuntu:noble", "${distro_id}ESMApps:${distro_codename}-apps-security",
                                  "${distro_id}ESM:${distro_codename}-infra-security"}
        else:
            origin_key = "unattended-upgrade::origins-pattern::"
            base = "origin=Debian,codename=${distro_codename}"
            security = {base + "-security,label=Debian-Security",
                        "origin=Debian,codename=trixie-security,label=Debian-Security"}
            allowed = security | {base + ",label=Debian", base + ",label=Debian-Security"}
        origins = set()
        for key, values in conf.items():
            if not key.startswith("unattended-upgrade::"):
                continue
            if key == origin_key:
                origins.update(values)
            elif key not in ("unattended-upgrade::devrelease", "unattended-upgrade::minimalsteps",
                             "unattended-upgrade::automatic-reboot", "unattended-upgrade::installonshutdown",
                             "unattended-upgrade::remove-unused-dependencies",
                             "unattended-upgrade::remove-unused-kernel-packages"):
                raise _UpdateStop("custom")
        if origins - allowed or (installed and not origins & security) or (not installed and origins):
            raise _UpdateStop("custom")
        schedule = [conf.get("apt::periodic::" + key, [""])[0]
                    for key in ("update-package-lists", "unattended-upgrade")]
        if any(value and not re.fullmatch(r"[1-9]\d{0,2}|always", value) for value in schedule):
            raise _UpdateStop("custom")
        if all(schedule):
            return True
        if (schedule[0] not in ("", "1") or schedule[1] or (self.parts / "20auto-upgrades").exists()
                or self.defaults.exists()):
            raise _UpdateStop("custom")
        return False

    def repositories(self):
        apt = self.parts.parent
        # A visible, signed security pocket can still be excluded by a pin.
        for path in (apt / "preferences", *(apt / "preferences.d").glob("*")):
            if path.is_file() and any(line.split("#")[0].strip() for line in
                                      path.read_text(errors="replace").splitlines()):
                raise _UpdateStop("custom")
        # APT reports Trusted: yes for a trusted=yes source even if the
        # Packages files were never authenticated with an archive key.
        unsafe = re.compile(r"(?i)\b(?:(?:trusted|allow-insecure|allow-weak|allow-downgrade-to-insecure)"
                            r"\s*[:=]\s*(?:yes|true|1)|check-(?:valid-until|date)\s*[:=]\s*(?:no|false|0))\b")
        for path in (apt / "sources.list", *(apt / "sources.list.d").glob("*.list"),
                     *(apt / "sources.list.d").glob("*.sources")):
            if path.is_file() and any(unsafe.search(line.split("#")[0]) for line in
                                      path.read_text(errors="replace").splitlines()):
                raise _UpdateStop("custom")
        indexes = self.run("apt-get", "-o", "Dir::Cache::pkgcache=", "-o", "Dir::Cache::srcpkgcache=",
                           "indextargets", "Identifier: Packages", timeout=30)
        debian = self.distro == "debian"
        name, codename = ("Debian", "trixie") if debian else ("Ubuntu", "noble")
        suites = {codename + suffix for suffix in ("", "-updates", "-security", "-backports")}
        security = False
        for entry in indexes.split("\n\n"):
            fields = dict(line.split(": ", 1) for line in entry.splitlines() if ": " in line)
            if not fields:
                continue
            suite = fields.get("Codename" if debian else "Suite")
            # Backports may be indexed alongside stable. It is never a security origin.
            origin = "Debian Backports" if debian and suite == "trixie-backports" else name
            label = "Debian-Security" if debian and suite == "trixie-security" else origin
            if (suite not in suites or fields.get("Trusted") != "yes"
                    or fields.get("Origin") != origin or fields.get("Label") != label):
                raise _UpdateStop("custom")
            security |= suite == codename + "-security" and fields.get("Component") == "main"
        if not security:
            raise _UpdateStop("unknown")

    def ready(self):
        for unit in ("apt-daily", "apt-daily-upgrade"):
            timer = unit + ".timer"
            if self.run("systemctl", "show", unit + ".service", "-p", "LoadState", "--value") != "loaded":
                raise _UpdateStop("custom")
            if self.run("systemctl", "is-enabled", timer, codes=(0, 1)) != "enabled":
                raise _UpdateStop("custom")
            if self.run("systemctl", "is-active", timer, codes=(0, 3)) != "active":
                raise _UpdateStop("off")

    def idle(self):
        if self.can_apply and not self.can_apply():
            raise _UpdateStop("busy")
        if self.locks.intersection(self.run("lslocks", "-n", "-r", "-o", "PATH").splitlines()):
            raise _UpdateStop("busy")
        if self.run("dpkg", "--audit"):
            raise _UpdateStop("failed")

    def installed(self):
        state = self.run("dpkg-query", "-W", "-f=${db:Status-Status}", "unattended-upgrades", codes=(0, 1))
        if state not in ("", "not-installed", "installed"):
            raise _UpdateStop("custom")
        binary = self.root / "usr/bin/unattended-upgrade"
        if state == "installed" and not (binary.is_file() and os.access(binary, os.X_OK)):
            raise _UpdateStop("failed")
        return state == "installed"

    def create(self, target, content):
        self.idle()
        # A hard link publishes a complete file and cannot replace someone else's.
        with tempfile.NamedTemporaryFile(dir=self.parts, prefix=".", delete=False) as handle:
            path = Path(handle.name)
            try:
                handle.write(content)
                handle.flush()
                os.fsync(handle.fileno())
                handle.close()
                path.chmod(0o644)
                os.link(path, target)
            finally:
                handle.close()
                path.unlink()

    def install(self):
        command = ["apt-get", "-o", "DPkg::Lock::Timeout=0", "--no-remove", "--no-upgrade",
                   "--no-install-recommends", "install"]
        plan = self.run(*command, "--simulate", "unattended-upgrades", timeout=45, failure="failed")
        packages = {}
        for line in plan.splitlines():
            if (line.startswith(("Remv ", "Purg "))
                    or (line.startswith("Conf ") and line.split(" ", 2)[1] not in packages)):
                raise _UpdateStop("custom")
            if not line.startswith("Inst "):
                continue
            match = re.fullmatch(r"Inst (\S+) \(([a-zA-Z0-9.+:~-]+) (.+) \[\w+\]\)", line)
            origin = (r"Debian(?:-Security)?:13(?:\.\d+)?/stable(?:-updates|-security)?"
                      if self.distro == "debian" else r"Ubuntu:24\.04/noble(?:-updates|-security)?")
            if (not match or match[1] not in self.dependencies or match[1] in packages
                    or not all(re.fullmatch(origin, entry) for entry in match[3].split(", "))):
                raise _UpdateStop("custom")
            packages[match[1]] = match[2]
        if "unattended-upgrades" not in packages:
            raise _UpdateStop("failed")
        if not self.paused():
            self.create(self.guard, self.pause)
        if 'apt::periodic::unattended-upgrade "0";' not in self.dump(False).lower().splitlines():
            raise _UpdateStop("custom")
        self.idle()
        # A lost SSH session or a slow maintainer script must not kill dpkg.
        # A separate system unit survives logind closing the SSH session. No
        # application-owned file or caller-supplied argument runs in this unit.
        install = ["systemd-run", "--quiet", "--collect", "--wait", "--unit=myclaw-native-packages",
                   "--property=StandardOutput=null", "--property=StandardError=null",
                   "/usr/bin/env", "-i", *(f"{k}={v}" for k, v in self.env.items()),
                   *command, "-y", *(f"{k}={v}" for k, v in packages.items())]
        process = subprocess.Popen(install,
                                   env=self.env, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                   stderr=subprocess.DEVNULL, start_new_session=True)
        if process.wait(timeout=180) or not self.installed():
            raise _UpdateStop("failed")

    def check(self, enable):
        self.ready()
        installed = self.installed()
        pending = self.paused()
        if pending and not enable:
            return "off"
        scheduled = self.policy(installed, pending)
        if not enable and not (installed and scheduled):
            return "off"
        self.repositories()
        if installed and scheduled and not pending:
            return "on"
        self.idle()
        # A stale local index can still produce a successful dry run offline.
        # Refresh indexes only for a prospective change, never during a scan.
        self.run("apt-get", "-o", "APT::Update::Error-Mode=any", "-o", "Acquire::Retries=0",
                 "-o", "Acquire::http::Timeout=15", "-o", "Acquire::https::Timeout=15",
                 "update", "-qq", timeout=90, failure="failed")
        self.repositories()
        if self.installed() != installed or self.policy(installed, pending) != scheduled:
            raise _UpdateStop("busy")
        self.idle()
        if not installed:
            self.install()
            pending = self.paused()
            scheduled = self.policy(True, pending)
        self.idle()
        # A cold Ubuntu cache can take over two minutes to calculate the
        # transaction. A timeout must leave the pending policy paused.
        self.run("unattended-upgrade", "--dry-run", timeout=240, failure="failed")
        self.ready()
        self.repositories()
        if self.policy(True, pending) != scheduled:
            raise _UpdateStop("custom")
        if not scheduled:
            self.create(self.defaults, self.schedule)
        if pending:
            self.idle()
            if not self.paused() or not self.policy(True, True):
                raise _UpdateStop("failed")
            self.guard.unlink()
        return "on" if self.check(False) == "on" else "failed"


def linux_updates(distro: str, enable: bool, can_apply=None) -> tuple[str, str]:
    if distro not in ("debian", "ubuntu"):
        return "unknown", "unknown"
    updates = _LinuxUpdates(distro, can_apply)
    try:
        status = updates.check(enable)
    except _UpdateStop as stop:
        status = stop.args[0]
    except (OSError, subprocess.SubprocessError):
        status = "failed" if enable else "unknown"
    try:
        last = updates.last_run()
    except (_UpdateStop, OSError, subprocess.SubprocessError):
        last = "unknown"
    return status, last

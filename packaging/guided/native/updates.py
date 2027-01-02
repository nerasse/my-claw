"""Observe the distribution's scheduled security updates."""
import os
from pathlib import Path
import re
import subprocess
import time


class _UpdateStop(Exception):
    pass


class _LinuxUpdates:
    env = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"}

    def __init__(self, distro, root=Path("/")):
        self.distro = distro
        self.root = root
        self.parts = root / "etc/apt/apt.conf.d"
        self.defaults = self.parts / "19myclaw-periodic"

    def run(self, *args, timeout=12, codes=(0,)):
        result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.DEVNULL, env=self.env, timeout=timeout)
        if result.returncode not in codes:
            raise _UpdateStop("unknown")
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

    def policy(self, installed):
        conf = {}
        for line in self.run("apt-config", "dump").splitlines():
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

    def installed(self):
        state = self.run("dpkg-query", "-W", "-f=${db:Status-Status}", "unattended-upgrades", codes=(0, 1))
        if state not in ("", "not-installed", "installed"):
            raise _UpdateStop("custom")
        binary = self.root / "usr/bin/unattended-upgrade"
        if state == "installed" and not (binary.is_file() and os.access(binary, os.X_OK)):
            raise _UpdateStop("failed")
        return state == "installed"

    def check(self):
        self.ready()
        installed = self.installed()
        if not self.policy(installed) or not installed:
            return "off"
        self.repositories()
        return "on"


def linux_updates(distro: str, enable: bool = False) -> tuple[str, str]:
    if distro not in ("debian", "ubuntu"):
        return "unknown", "unknown"
    updates = _LinuxUpdates(distro)
    try:
        status = updates.check()
    except _UpdateStop as stop:
        status = stop.args[0]
    except (OSError, subprocess.SubprocessError):
        status = "unknown"
    try:
        last = updates.last_run()
    except (_UpdateStop, OSError, subprocess.SubprocessError):
        last = "unknown"
    return status, last

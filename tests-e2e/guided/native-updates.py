"""No package manager, network, systemd or host paths are used."""
import os
from pathlib import Path
import runpy
import shutil
import subprocess
import tempfile
import unittest
from unittest.mock import patch


linux_updates = runpy.run_path(str(Path(__file__).resolve().parents[2] /
                                  "packaging/guided/native/updates.py"))["linux_updates"]
Updates = linux_updates.__globals__["_LinuxUpdates"]
DEBIAN = '''Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=${distro_codename},label=Debian";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=${distro_codename},label=Debian-Security";
Unattended-Upgrade::Origins-Pattern:: "origin=Debian,codename=${distro_codename}-security,label=Debian-Security";'''
UBUNTU = '''Unattended-Upgrade::Allowed-Origins:: "${distro_id}:${distro_codename}";
Unattended-Upgrade::Allowed-Origins:: "${distro_id}:${distro_codename}-security";
Unattended-Upgrade::Allowed-Origins:: "${distro_id}ESMApps:${distro_codename}-apps-security";
Unattended-Upgrade::Allowed-Origins:: "${distro_id}ESM:${distro_codename}-infra-security";
Unattended-Upgrade::DevRelease "auto";'''
PERIODIC = 'APT::Periodic::Update-Package-Lists "1";\nAPT::Periodic::Unattended-Upgrade "1";\n'
BACKPORTS = ("Origin: Debian Backports\nLabel: Debian Backports\nCodename: trixie-backports\n"
             "Suite: stable-backports\nComponent: main\nTrusted: yes\n")


class NativeUpdates(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.parts = self.root / "etc/apt/apt.conf.d"
        self.parts.mkdir(parents=True)
        self.binary = self.root / "usr/bin/unattended-upgrade"
        self.binary.parent.mkdir(parents=True)
        self.binary.touch()
        self.binary.chmod(0o755)
        self.vendor = self.parts / "20auto-upgrades"
        self.guard = self.parts / "99myclaw-pending"
        self.vendor.write_text(PERIODIC)
        self.distro = "debian"
        self.installed = "installed"
        self.policy = DEBIAN
        self.indexes = ("Origin: Debian\nCodename: trixie-security\nComponent: main\n"
                        "Label: Debian-Security\nTrusted: yes\n")
        self.extra = self.locks = self.audit = ""
        self.enabled, self.active = "enabled", "active"
        self.service = "success"
        self.loaded = "loaded"
        self.offline = False
        self.fail_dry_run = False
        self.plan = ("Inst python3-apt (3.0.0 Debian:13.8/stable [amd64])\n"
                     "Inst libdbus-1-3 (1.16.6-0+deb13u1 Debian-Security:13/stable-security [amd64])\n"
                     "Inst unattended-upgrades (2.12 Debian:13.8/stable [all])\n")
        self.commands = []
        self.enterContext(patch("subprocess.run", side_effect=self.run_command))
        self.launch = self.enterContext(patch("subprocess.Popen", side_effect=self.install))
        if os.name == "nt":
            # Restricted Windows sandboxes cannot publish hard or symbolic links.
            self.enterContext(patch.object(Path, "symlink_to", lambda dest, src: shutil.copyfile(src, dest)))
            self.enterContext(patch("os.link", side_effect=self.link))
        self.enterContext(patch.dict(linux_updates.__globals__, {
            "_LinuxUpdates": lambda *args: Updates(*args, root=self.root),
        }))

    @staticmethod
    def link(source, target):
        with target.open("xb") as stream:
            stream.write(source.read_bytes())

    def status(self, enable=False, can_apply=None):
        if can_apply is not None:
            return linux_updates(self.distro, enable, can_apply)
        return linux_updates(self.distro, enable)

    def run_command(self, cmd, **kwargs):
        self.commands.append(cmd)
        self.assertIn("timeout", kwargs)
        out = ""
        code = 0
        if cmd[0] == "systemctl":
            out = {"is-enabled": self.enabled, "is-active": self.active, "show": self.service}[cmd[1]]
            if "LoadState" in cmd:
                out = self.loaded
        elif cmd[0] == "dpkg-query":
            out = self.installed
            code = 0 if self.installed else 1
        elif cmd[0] == "apt-config":
            folder = self.parts
            if config := kwargs["env"].get("APT_CONFIG"):
                folder = Path(config).parent
                self.assertIn(str(folder), Path(config).read_text())
                self.assertFalse((folder / self.guard.name).exists())
            out = (self.policy if self.installed else "") + "\n"
            for path in sorted(folder.iterdir()):
                if path.is_file() and not path.name.startswith("."):
                    out += path.read_text() + "\n"
            out += self.extra
        elif cmd[0] == "apt-get" and "indextargets" in cmd:
            self.assertIn("Dir::Cache::pkgcache=", cmd)
            self.assertIn("Dir::Cache::srcpkgcache=", cmd)
            out = self.indexes
        elif cmd[0] == "apt-get" and "update" in cmd:
            self.assertIn("APT::Update::Error-Mode=any", cmd)
            code = 100 if self.offline else 0
        elif cmd[0] == "apt-get":
            self.assertIn("--simulate", cmd)
            out = self.plan
        elif cmd[0] == "lslocks":
            out = self.locks
        elif cmd == ("dpkg", "--audit"):
            out = self.audit
        elif cmd == ("unattended-upgrade", "--dry-run"):
            code = int(self.fail_dry_run)
        else:
            self.fail(f"unexpected command {cmd[0]}")
        return subprocess.CompletedProcess(cmd, code, out.encode(), b"private bytes")

    def install(self, cmd, **kwargs):
        self.assertEqual(cmd[0], "systemd-run")
        self.assertIn("--unit=myclaw-native-packages", cmd)
        self.assertTrue(self.guard.exists())
        self.assertIn("--no-remove", cmd)
        self.assertIn("--no-upgrade", cmd)
        self.assertIn("--no-install-recommends", cmd)
        self.assertIn("unattended-upgrades=2.12", cmd)
        self.assertIn("python3-apt=3.0.0", cmd)
        self.assertEqual(kwargs["env"]["NEEDRESTART_MODE"], "l")
        self.assertTrue(kwargs["start_new_session"])
        self.installed = "installed"
        self.vendor.write_text(PERIODIC)
        return self.launch.return_value

    def pristine(self):
        self.installed = ""
        self.vendor.unlink()
        self.launch.return_value.wait.return_value = 0

    def test_existing_distribution_policy_is_never_rewritten(self):
        self.vendor.write_text(PERIODIC.replace('"1"', '"2"'))
        before = self.vendor.stat()
        for distro in ("debian", "ubuntu"):
            if distro == "ubuntu":
                self.distro, self.policy = distro, UBUNTU
                self.indexes = ("Origin: Ubuntu\nSuite: noble-security\nLabel: Ubuntu\n"
                                "Component: main\nTrusted: yes\n")
            for enable in (False, True):
                self.assertEqual(self.status(enable), ("on", "unknown"))
        self.assertEqual(self.vendor.stat().st_mtime_ns, before.st_mtime_ns)
        self.assertEqual(list(self.parts.iterdir()), [self.vendor])
        self.assertEqual({cmd[0] for cmd in self.commands}, {"systemctl", "apt-config", "dpkg-query", "apt-get"})
        self.assertFalse(any("update" in cmd for cmd in self.commands))
        self.launch.assert_not_called()

    def test_only_a_recent_uncontradicted_upgrade_stamp_proves_success(self):
        stamp = self.root / "var/lib/apt/periodic/upgrade-stamp"
        stamp.parent.mkdir(parents=True)
        stamp.with_name("download-upgradeable-stamp").touch()
        self.assertEqual(self.status()[1], "unknown")
        stamp.touch()
        self.assertEqual(self.status()[1], "ok")
        self.service = "exit-code"
        self.assertEqual(self.status()[1], "failed")
        self.service = "success"
        with patch("time.time", return_value=stamp.stat().st_mtime + 172801):
            self.assertEqual(self.status()[1], "unknown")

    def test_refuse_disabled_or_custom_policy(self):
        for extra in ('APT::Periodic::Enable "0";', 'Unattended-Upgrade::Automatic-Reboot "yes";',
                      'Unattended-Upgrade::Package-Blacklist:: "private";',
                      'Unattended-Upgrade::Origins-Pattern:: "origin=Debian";',
                      'Unattended-Upgrade::Allowed-Origins:: "private";',
                      'Acquire::AllowInsecureRepositories "true";', 'APT::Get::AllowUnauthenticated "1";'):
            self.extra = extra
            self.assertEqual(self.status(True)[0], "custom", extra)
        self.extra = ""
        self.policy = DEBIAN.splitlines()[0]
        self.assertEqual(self.status(True)[0], "custom")
        self.policy = DEBIAN
        self.vendor.write_text(PERIODIC.replace('"1"', '"0"'))
        self.assertEqual(self.status(True)[0], "custom")
        self.assertEqual(list(self.parts.iterdir()), [self.vendor])
        self.vendor.unlink()
        self.extra = 'APT::Periodic::Update-Package-Lists "7";'
        self.assertEqual(self.status(True)[0], "custom")
        self.assertFalse(list(self.parts.iterdir()))
        self.launch.assert_not_called()

    def test_a_missing_runner_or_pinned_packages_never_report_on(self):
        pins = self.parts.parent / "preferences.d"
        pins.mkdir()
        policy = pins / "local.pref"
        policy.write_text("Package: *\nPin: release n=trixie-security\nPin-Priority: -1\n")
        self.assertEqual(self.status()[0], "custom")
        policy.unlink()
        self.binary.unlink()
        self.assertEqual(self.status()[0], "failed")

    def test_repository_trust_and_timers(self):
        source = self.parts.parent / "sources.list"
        for text in ["deb [trusted=yes] https://private stable main", "Allow-Insecure: yes"]:
            source.write_text(text)
            self.assertEqual(self.status(True)[0], "custom")
        source.unlink()
        self.indexes += "\nOrigin: third-party\nTrusted: yes\n"
        self.assertEqual(self.status(True)[0], "custom")
        self.indexes = ""
        self.assertEqual(self.status(True)[0], "unknown")
        self.enabled = "masked"
        self.assertEqual(self.status(True)[0], "custom")
        self.enabled, self.active = "enabled", "inactive"
        self.assertEqual(self.status(True)[0], "off")
        self.loaded, self.active = "masked", "active"
        self.assertEqual(self.status(True)[0], "custom")
        self.launch.assert_not_called()

    def test_debian_backports_index_does_not_change_the_upgrade_policy(self):
        self.indexes += "\n" + BACKPORTS
        self.assertEqual(self.status(), ("on", "unknown"))
        self.assertEqual(self.status(True), ("on", "unknown"))
        self.assertFalse(any("update" in cmd for cmd in self.commands))
        self.extra = ('Unattended-Upgrade::Origins-Pattern:: '
                      '"origin=Debian Backports,codename=trixie-backports,label=Debian Backports";')
        self.assertEqual(self.status(True)[0], "custom")
        self.extra = ""
        self.indexes = BACKPORTS
        self.assertEqual(self.status(True)[0], "unknown")
        self.launch.assert_not_called()

    def test_debian_backports_requires_the_trusted_release_tuple(self):
        security = self.indexes
        for field, altered in (("Origin: Debian Backports", "Origin: Debian"),
                               ("Label: Debian Backports", "Label: Debian"),
                               ("Debian Backports", "Debian"),
                               ("Trusted: yes", "Trusted: no"),
                               ("trixie-backports", "trixie-updates")):
            with self.subTest(field=field):
                self.indexes = security + "\n" + BACKPORTS.replace(field, altered)
                self.assertEqual(self.status(True)[0], "custom")
        self.launch.assert_not_called()

    def test_inaccessible_mirror_never_relies_on_cached_lists(self):
        self.pristine()
        self.offline = True
        self.assertEqual(self.status(True), ("failed", "unknown"))
        self.assertFalse(list(self.parts.iterdir()))
        self.launch.assert_not_called()

    def test_busy_or_incomplete_transactions_never_launch_apt(self):
        self.pristine()
        self.assertEqual(self.status(True, lambda: False)[0], "busy")
        for self.locks in Updates.locks:
            self.assertEqual(self.status(True)[0], "busy")
        self.locks = ""
        self.audit = "private package error"
        self.assertEqual(self.status(True)[0], "failed")
        self.assertFalse(list(self.parts.iterdir()))
        self.launch.assert_not_called()

    def test_simulation_rejects_removals_upgrades_unrelated_or_foreign_sources(self):
        self.pristine()
        for line in ("Remv openssh-server", "Inst python3-apt [1.0] (2.0 Debian:13.8/stable [amd64])",
                     "Inst sudo (1 Debian:13.8/stable [amd64])",
                     "Inst libcap2 (1 Debian Backports:13/stable-backports [amd64])",
                     "Inst libcap2 (1 Debian:13.8/stable, Third:1/repo [amd64])"):
            with patch.object(self, "plan", self.plan + line):
                self.assertEqual(self.status(True)[0], "custom")
        self.assertFalse(list(self.parts.iterdir()))
        self.launch.assert_not_called()

    def test_missing_package_pause_on_dry_run_failure_and_resume_without_install(self):
        self.pristine()
        self.assertEqual(self.status(), ("off", "unknown"))
        self.assertFalse(list(self.parts.iterdir()))
        self.fail_dry_run = True
        self.assertEqual(self.status(True)[0], "failed")
        self.assertEqual(self.guard.read_bytes(), Updates.pause)
        self.assertEqual(self.status(), ("off", "unknown"))
        self.fail_dry_run = False
        self.assertEqual(self.status(True), ("on", "unknown"))
        self.assertEqual(self.status(True), ("on", "unknown"))
        self.assertEqual(list(self.parts.iterdir()), [self.vendor])
        self.assertEqual(self.commands.count(("unattended-upgrade", "--dry-run")), 2)
        self.launch.assert_called_once()

    def test_disconnect_leaves_pause_and_does_not_replace_later_local_policy(self):
        self.pristine()
        self.launch.return_value.wait.side_effect = subprocess.TimeoutExpired("apt-get", 180)
        self.assertEqual(self.status(True)[0], "failed")
        self.launch.return_value.kill.assert_not_called()
        self.assertTrue(self.guard.exists())
        self.vendor.write_text(PERIODIC.replace('"1"', '"0"'))
        hidden = self.parts / ".apt.conf"
        hidden.write_text("owner policy")
        self.assertEqual(self.status(True)[0], "custom")
        self.assertEqual(hidden.read_text(), "owner policy")
        self.assertEqual(self.guard.read_bytes(), Updates.pause)
        self.guard.write_text("owner policy")
        self.assertEqual(self.status(True)[0], "custom")
        self.assertEqual(self.guard.read_text(), "owner policy")
        self.launch.assert_called_once()

    def test_installed_without_schedule_recheck_activity_then_create_once(self):
        self.vendor.unlink()
        self.assertEqual(self.status(True, lambda: ("unattended-upgrade", "--dry-run") not in self.commands)[0],
                         "busy")
        self.assertFalse(list(self.parts.iterdir()))
        self.assertEqual(self.status(True), ("on", "unknown"))
        self.assertEqual(self.status(True), ("on", "unknown"))
        self.assertEqual((self.parts / "19myclaw-periodic").read_bytes(), PERIODIC.encode())
        self.launch.assert_not_called()


if __name__ == "__main__":
    unittest.main()

"""Hermetic fixtures. No process, credential store or live service is used."""
import json
import os
import sys
import tempfile
from pathlib import Path
import runpy
import stat
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch


native = Path(__file__).resolve().parents[2] / "packaging/guided/native"
report = runpy.run_path(str(native / "health.py"))["report"]
api = report.__globals__
PORTS = "\n".join(f"LISTEN 0 128 127.0.0.1:{port} 0.0.0.0:*" for port in api["PRIVATE"])


def command(*args, user=None, **options):
    if args[0] == "ss":
        return PORTS
    if args[0] == "curl":
        return "401"
    if args[0] == "systemctl":
        if "-pResult" in args:
            return "success"
        count = len(args) - args.index("--value") - 1
        return ("enabled\n" if "-pUnitFileState" in args else "active\n") * count
    raise AssertionError(args)


class Fixture(unittest.TestCase):
    def setUp(self):
        self.updates = Mock(return_value=("on", "unknown"))
        patcher = patch.dict(api, identity=lambda host: ("debian", 1001, 1001), command=command,
                             linux_updates=self.updates, disk_space=lambda: "ok", reboot=lambda os: "unknown")
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_repeat_and_read_only(self):
        for i in range(2):
            self.assertEqual(report("care.test", "health"), "CARE1 ok ok ok ok unknown on unknown")
        self.assertEqual(self.updates.call_count, 2)
        self.updates.assert_called_with("debian", False)
        with self.assertRaisesRegex(SystemExit, "45"):
            report("care.test", "shell")

    def test_activity_is_unprivileged_and_unknown_is_busy(self):
        run = Mock(return_value="")
        with patch.dict(api, command=run):
            self.assertTrue(api["idle"]((1001, 1001), "enable"))
            self.assertEqual(run.call_args.kwargs["user"], (1001, 1001))
            self.assertEqual(run.call_args.args[0:4], ("/usr/bin/python3", "-I", "-B", "-c"))
            for run.return_value in ("ESTAB", None):
                self.assertFalse(api["idle"]((1001, 1001), "enable"))

    def test_browser_and_agent_work_are_preserved(self):
        with tempfile.TemporaryDirectory() as root:
            fixture = {"__name__": "fixture"}
            with patch.object(Path, "home", return_value=Path(root)):
                exec(api["ACTIVITY"], fixture)
            base = Path(root) / ".my-claw"
            browser = base / "browser"
            browser.mkdir(parents=True)

            def save(devices):
                app = {"port": 18080, "loopbackOnly": True, "devices": devices}
                (base / "config.json").write_text(json.dumps({"channels": {"my-claw-app": app}}))

            idle = fixture["idle"]
            pages = [{"type": "page", "url": "about:blank"}]
            health = {"activeRun": False}
            downloads = []
            services = {9222: pages, 9223: {"downloads": downloads}, 18080: health}
            fixture["request"] = lambda port, *args: services[port]
            save({})
            self.assertTrue(idle(True))
            self.assertFalse(idle(False))
            save({"phone": {"lastSeenAt": "yesterday", "token": "test-token"}})
            self.assertFalse(idle(True))
            self.assertTrue(idle(False))
            for value in (True, None, "false", 0):
                health["activeRun"] = value
                self.assertFalse(idle(False))
            health["activeRun"] = False
            for state in ("saving", "unexpected"):
                downloads[:] = [{"state": state}]
                self.assertFalse(idle(False))
            downloads[:] = [{"state": "ready"}]
            self.assertTrue(idle(False))
            for kind in ("holds", "pages"):
                path = browser / (kind + ".json")
                path.write_text(json.dumps({kind: [{}]}))
                self.assertFalse(idle(False))
                path.unlink()
            download = Path(root) / "Downloads" / "active.crdownload"
            download.parent.mkdir()
            download.touch()
            self.assertFalse(idle(False))
            download.unlink()
            pages[0]["url"] = "https://example.org/form"
            self.assertFalse(idle(False))
            save({"phone": {"token": "not-yet-paired"}})
            self.assertFalse(idle(True))

    @unittest.skipUnless(sys.platform == "linux", "requires Linux advisory locks")
    def test_exclusive_lock_and_disk_failure_never_enable_updates(self):
        import fcntl
        with tempfile.TemporaryDirectory() as root, patch.dict(api, STATE=Path(root)):
            fd = os.open(root, os.O_DIRECTORY)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX)
                self.assertIn(" busy ", report("care.test", "enable"))
            finally:
                os.close(fd)
            with patch.dict(api, disk_space=lambda: "failed"):
                self.assertIn(" failed unknown failed ", report("care.test", "enable"))
            for call in self.updates.call_args_list:
                self.assertFalse(call.args[1])

    def test_no_root_service_bus(self):
        with patch.object(api["subprocess"], "run", return_value=SimpleNamespace(
                returncode=0, stdout=b"ok")) as invoked:
            actual_command("systemctl", "--user", "show", user=(1001, 1001))
        argv = invoked.call_args.args[0]
        self.assertEqual(argv[:5], ("setpriv", "--reuid=1001", "--regid=1001",
                                   "--clear-groups", "--no-new-privs"))
        self.assertEqual(invoked.call_args.kwargs["cwd"], "/")

    def test_exposure_stops_before_linux(self):
        for port in api["PRIVATE"]:
            for address in ("[::]", "*", "0.0.0.0", "192.0.2.1"):
                result = PORTS + f"\nLISTEN 0 128 {address}:{port} *:*\n"
                with patch.dict(api, command=lambda *a, **kw: result):
                    with self.assertRaisesRegex(SystemExit, "46"):
                        report("care.test", "health")
        for index in (0, 1):
            replies = iter(["401"] * index + ["200"])
            with patch.dict(api, command=lambda *a, **kw: next(replies) if a[0] == "curl" else command(*a, **kw)):
                with self.assertRaisesRegex(SystemExit, "46"):
                    report("care.test", "health")
        self.updates.assert_not_called()

    def test_no_false_success_or_echo(self):
        with patch.dict(api, command=lambda *a, **kw: None):
            self.assertEqual(report("care.test", "health"), "CARE1 unknown unknown unknown ok unknown on unknown")
        def partial(*args, **kw):
            if "my-claw-chromium.service" in args:
                return command(*args, **kw).replace("active", "inactive", 1)
            if "myclaw-native-renew.service" in args:
                return "sensitive-output"
            return command(*args, **kw)
        with patch.dict(api, command=partial):
            self.assertEqual(report("care.test", "health"), "CARE1 failed failed ok ok unknown on unknown")

    def test_markers_are_private_regular_files_matching_exact_bytes(self):
        expected = "native-v1 care.test debian"
        path = Mock()
        path.read_bytes.return_value = (expected + "\n").encode()
        metadata = dict(st_uid=0, st_mode=stat.S_IFREG | 0o600, st_nlink=1, st_size=len(expected)+1)
        path.lstat.return_value = SimpleNamespace(**metadata)
        api["marker"](path, expected)
        with self.assertRaisesRegex(SystemExit, "45"):
            api["marker"](path, expected.replace("care", "fake"))
        for change in (dict(st_uid=1001), dict(st_mode=stat.S_IFLNK | 0o600),
                       dict(st_mode=stat.S_IFREG | 0o644), dict(st_nlink=2)):
            path.lstat.return_value = SimpleNamespace(**(metadata | change))
            with self.assertRaisesRegex(SystemExit, "45"):
                api["marker"](path, expected)


actual_command = api["command"]
if __name__ == "__main__":
    unittest.main()

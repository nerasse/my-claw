"""Hermetic fixtures. No process, credential store or live service is used."""
import os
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

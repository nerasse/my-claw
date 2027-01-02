"""Offline status contract. No cloud-init binary or live boot state required."""
import copy
import json
from pathlib import Path
import runpy
import subprocess
from unittest.mock import Mock, patch

wait = runpy.run_path(str(Path(__file__).resolve().parents[2] /
                          "packaging/guided/native/cloud-init.py"))["wait_for_boot"]

with patch("shutil.which", return_value=None), patch("os.path.exists") as present:
    present.return_value = False
    assert wait() == 0
    present.return_value = True
    assert wait() == 40

with patch("shutil.which", return_value="/usr/bin/cloud-init"), patch("subprocess.run") as run:
    for rc, status, extended, errors, expected in [
        (0, "done", "done", [], 0),
        (0, "disabled", "disabled", [], 0),
        (2, "done", "degraded done", [], 0),
        (2, "done", "unknown", [], 40),
        (0, "done", "done", ["private message"], 43),
        (1, "error", "error - done", ["private message"], 43),
        (0, "error", "", [], 43),
        (0, "running", "", [], 40),
        (0, "not started", "", [], 40),
        (127, "done", "", [], 40),
    ]:
        report = {"status": status, "extended_status": extended, "errors": errors}
        run.return_value = subprocess.CompletedProcess([], rc, json.dumps(report).encode())
        assert wait() == expected, report
    run.assert_called_with(
        ["/usr/bin/cloud-init", "status", "--wait", "--format", "json"],
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=900, check=False,
    )
    for output in (b"[]", b"private message", b"{}"):
        run.return_value = subprocess.CompletedProcess([], 0, output)
        assert wait() == 40
    for error in (subprocess.TimeoutExpired("cloud-init", 900), OSError()):
        run.side_effect = error
        assert wait() == 40

# A provider requested a reload before the first sshd start. A different
# bootcmd, another failure or an unverified service must still block setup.
failure = r"""('bootcmd', ProcessExecutionError("Unexpected error while running command.\nCommand: ['/bin/sh', '/run/cloud-init/tmp/tmpa_b1c2d3.sh']\nExit code: 1\nReason: -\nStdout: -\nStderr: -"))"""
boot = {
    "status": "error", "extended_status": "error - done", "errors": [failure],
    "init-local": {"finished": 27.1, "errors": []},
    "init": {"finished": 34.45, "errors": [failure]},
    "modules-config": {"finished": 36.95, "errors": []},
    "modules-final": {"finished": 524.69, "errors": []},
}
active = b"ActiveState=active\nExecMainStartTimestampMonotonic=426117733\n"


commands = wait.__globals__["SSH_BOOTCMD"]


def check_boot(report=boot, config=commands, service=active, ssh_error=None):
    results = [subprocess.CompletedProcess([], 1, json.dumps(report).encode()),
               subprocess.CompletedProcess([], 0, service),
               ssh_error or subprocess.CompletedProcess([], 0)]
    with patch.dict(wait.__globals__, boot_commands=Mock(return_value=config)), \
         patch("shutil.which", return_value="/usr/bin/cloud-init"), \
         patch("subprocess.run", side_effect=results) as run:
        result = wait()
        if result == 0:
            assert run.call_args_list[1].args[0][:3] == ["systemctl", "show", "ssh.service"]
            assert run.call_args_list[2].args[0] == ["/usr/sbin/sshd", "-t"]
            assert run.call_args_list[2].kwargs["check"]
        return result


assert check_boot() == 0
for config in (None, [], commands + ["another command"], commands[:-1], commands[::-1]):
    assert check_boot(config=config) == 43
assert check_boot(dict(boot, errors=[failure, failure])) == 43
assert check_boot(dict(boot, extended_status="error - running")) == 43
assert check_boot(service=active.replace(b"active", b"failed")) == 43
assert check_boot(service=active.replace(b"426117733", b"34450000")) == 43
assert check_boot(service=b"ActiveState=active\n") == 43
assert check_boot(ssh_error=subprocess.CalledProcessError(1, "sshd")) == 43
assert check_boot(ssh_error=subprocess.TimeoutExpired("sshd", 10)) == 43
for stage in ("init-local", "init", "modules-config", "modules-final"):
    broken = copy.deepcopy(boot)
    broken[stage]["errors"].append("another failure")
    assert check_boot(broken) == 43
    broken = copy.deepcopy(boot)
    broken[stage]["finished"] = None
    assert check_boot(broken) == 43
for old, new in (("bootcmd", "scripts-user"), ("code: 1", "code: 2"), ("Stderr: -", "Stderr: failed")):
    broken = copy.deepcopy(boot)
    broken["errors"] = broken["init"]["errors"] = [failure.replace(old, new)]
    assert check_boot(broken) == 43

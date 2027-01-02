"""Wait from the SSH receiver, never from a cloud-init module itself."""
import json
import math
import os
import re
import shutil
import stat
import subprocess
import sys

UNKNOWN = 40
FAILED = 43


# Match data only. Never run these commands or change the host's SSH policy.
# Some images ask sshd to reload before ssh.service has even started.
SSH_BOOTCMD = [
    "sed 's/#PermitRootLogin .*/PermitRootLogin yes/' -i /etc/ssh/sshd_config",
    "grep PermitRootLogin /etc/ssh/sshd_config || echo PermitRootLogin yes >> /etc/ssh/sshd_config",
    "pkill -HUP sshd",
]
BOOTCMD_FAILURE = re.compile(
    re.escape(r"""('bootcmd', ProcessExecutionError("Unexpected error while running command.\nCommand: ['/bin/sh', '/run/cloud-init/tmp/tmp""")
    + r"[a-z0-9_]{8}"
    + re.escape(r""".sh']\nExit code: 1\nReason: -\nStdout: -\nStderr: -"))""")
)


def boot_commands():
    # This file can contain secrets. Read only the current boot's private copy.
    path = "/run/cloud-init/combined-cloud-config.json"
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o077:
            return None
        config = json.load(stream)
    return config.get("bootcmd") if isinstance(config, dict) else None


def ssh_loaded_after_init(report):
    """Only tolerate a missed reload when a subsequent sshd start superseded it."""
    if report.get("status") != "error" or report.get("extended_status") != "error - done":
        return False
    errors = report.get("errors")
    if not (isinstance(errors, list) and len(errors) == 1 and isinstance(errors[0], str)
            and BOOTCMD_FAILURE.fullmatch(errors[0])):
        return False
    for name in ("init-local", "init", "modules-config", "modules-final"):
        stage = report.get(name)
        expected = errors if name == "init" else []
        if not isinstance(stage, dict) or stage.get("errors") != expected:
            return False
        end = stage.get("finished")
        if type(end) not in (float, int) or not 0 < end < math.inf:
            return False
    try:
        if boot_commands() != SSH_BOOTCMD:
            return False
        # Both timestamps are relative to the current boot, independent of NTP.
        finished = report["init"]["finished"]
        opts = dict(stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=True)
        service = subprocess.run(
            ["systemctl", "show", "ssh.service", "-p", "ActiveState", "-p", "ExecMainStartTimestampMonotonic"],
            stdout=subprocess.PIPE, **opts,
        )
        props = dict(line.split("=", 1) for line in service.stdout.decode().splitlines())
        started = int(props.get("ExecMainStartTimestampMonotonic", "0"))
        if props.get("ActiveState") != "active" or not 0 < finished * 1_000_000 < started:
            return False
        subprocess.run(["/usr/sbin/sshd", "-t"], stdout=subprocess.DEVNULL, **opts)
    except (OSError, ValueError, TypeError, OverflowError, subprocess.SubprocessError):
        return False
    return True


def wait_for_boot():
    cli = shutil.which("cloud-init")
    if not cli:
        return UNKNOWN if os.path.exists("/run/cloud-init") else 0
    try:
        # Status may contain user data or provider diagnostics. Never forward it.
        result = subprocess.run(
            [cli, "status", "--wait", "--format", "json"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=900, check=False,
        )
        report = json.loads(result.stdout)
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return UNKNOWN
    if not isinstance(report, dict):
        return UNKNOWN
    status = report.get("status")
    if status == "error" or report.get("errors") or result.returncode == 1:
        if result.returncode == 1 and ssh_loaded_after_init(report):
            return 0
        return FAILED
    if result.returncode == 0 and status in ("done", "disabled"):
        return 0
    # Recent versions distinguish recoverable warnings from failed provisioning.
    if result.returncode == 2 and status == "done" and report.get("extended_status") == "degraded done":
        return 0
    return UNKNOWN


if __name__ == "__main__":
    sys.exit(wait_for_boot())

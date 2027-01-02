"""Read-only native checks. The packer supplies linux_updates in the same trusted stream."""
import os
from pathlib import Path
import platform
import re
import shutil
import stat
import subprocess
import sys


STATE = Path("/opt/myclaw-native")
TLS = Path("/etc/myclaw-native-https")
HOME = Path("/home/myclaw")
ENV = {"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C", "HOME": "/root"}
PRIVATE = {"18080", "5900", "6080", "9222", "9223", "8000"}


def require(condition):
    if not condition:
        raise SystemExit(45)


def directory(path, owner, modes=None):
    info = path.lstat()
    require(stat.S_ISDIR(info.st_mode) and info.st_uid == owner)
    if modes:
        require(stat.S_IMODE(info.st_mode) in modes)


def marker(path, expected=""):
    info = path.lstat()
    data = (expected + "\n").encode() if expected else b""
    require(stat.S_ISREG(info.st_mode) and info.st_uid == 0 and info.st_nlink == 1
            and stat.S_IMODE(info.st_mode) == 0o600 and info.st_size == len(data)
            and path.read_bytes() == data)


def identity(host):
    import grp
    import pwd

    require(os.geteuid() == 0 and sys.platform == "linux")
    require(3 <= len(host) <= 253 and "." in host and all(
        re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label) for label in host.split(".")))
    release = platform.freedesktop_os_release()
    distro = release["ID"]
    require((distro, release["VERSION_ID"]) in {("debian", "13"), ("ubuntu", "24.04")})
    directory(STATE.parent, 0, (0o755, 0o750, 0o705, 0o700))
    for path in (STATE, TLS):
        directory(path, 0, (0o700,))
        marker(path / "ready")
    marker(STATE / "identity", f"native-v1 {host} {distro}")
    marker(TLS / "identity", f"native-https-v1 {host}")
    marker(STATE / "prepared")
    require(not os.path.lexists(STATE / "pending"))
    account = pwd.getpwnam("myclaw")
    uid, gid = account.pw_uid, account.pw_gid
    require(uid > 0 and gid > 0 and account.pw_dir == str(HOME)
            and grp.getgrgid(gid).gr_name == "myclaw"
            and set(os.getgrouplist("myclaw", gid)) == {gid})
    marker(STATE / "uid", str(uid))
    directory(HOME, uid)
    directory(Path("/opt/my-claw"), uid)
    return distro, uid, gid


def command(*args, user=None, timeout=5):
    env = ENV.copy()
    if user:
        uid, gid = user
        env.update(HOME=str(HOME), XDG_RUNTIME_DIR=f"/run/user/{uid}",
                   DBUS_SESSION_BUS_ADDRESS=f"unix:path=/run/user/{uid}/bus")
        args = ("setpriv", f"--reuid={uid}", f"--regid={gid}", "--clear-groups",
                "--no-new-privs", *args)
    try:
        proc = subprocess.run(args, env=env, cwd="/", timeout=timeout, stdin=subprocess.DEVNULL,
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        if proc.returncode == 0:
            return proc.stdout.decode("ascii").strip()
    except (OSError, UnicodeError, subprocess.SubprocessError):
        pass
    return None


def combine(*states):
    return "failed" if "failed" in states else "unknown" if "unknown" in states else "ok"


def units(*names, user=None, enabled=False):
    # is-active with multiple arguments succeeds if only one unit is active.
    args = ("systemctl", "--user") if user else ("systemctl",)
    prop = "UnitFileState" if enabled else "ActiveState"
    result = command(*args, "show", f"-p{prop}", "--value", *names, user=user)
    if result is None or len(result.split()) != len(names):
        return "unknown"
    expected = "enabled" if enabled else "active"
    return "ok" if all(value == expected for value in result.split()) else "failed"


def listeners():
    rows = command("ss", "-H", "-ltn")
    if rows is None:
        return "unknown"
    found = set()
    malformed = False
    for row in rows.splitlines():
        fields = row.split()
        if len(fields) < 5 or ":" not in fields[3]:
            malformed = True
            continue
        host, port = fields[3].rsplit(":", 1)
        if port in PRIVATE and host not in ("127.0.0.1", "[::1]"):
            raise SystemExit(46)
        if host == "127.0.0.1":
            found.add(port)
    if malformed:
        return "unknown"
    return "ok" if found >= {"18080", "9222", "9223"} else "failed"


def auth(host=None):
    args = ("--connect-to", f"{host}:443:127.0.0.1:443", f"https://{host}/health") if host else (
        "http://127.0.0.1:18080/health",)
    code = command("curl", "-q", "--noproxy", "*", "-s", "--max-time", "4", "-o",
                   "/dev/null", "-w", "%{http_code}", *args)
    if code and code.startswith("2"):
        raise SystemExit(46)
    return "ok" if code == "401" else "failed" if code else "unknown"


def disk_space():
    try:
        return "ok" if min(shutil.disk_usage(path).free for path in (
            "/", "/var", "/opt", str(HOME))) >= 1024**3 else "failed"
    except OSError:
        return "unknown"


def reboot(distro):
    if Path("/run/reboot-required").exists():
        return "yes"
    # Absence is not a kernel version check. Debian may have no notifier.
    return "no" if distro == "ubuntu" or Path("/usr/share/update-notifier/notify-reboot-required").exists() else "unknown"


def checks(host, user):
    services = combine(listeners(), auth(), units(
        "my-claw.service", "my-claw-browser-sidecar.service", "my-claw-chromium.service",
        "my-claw-xvfb.service", "my-claw-vnc.service", "my-claw-novnc.service", user=user))
    timers = ("nginx.service", "myclaw-native-renew.timer")
    renewal = command("systemctl", "show", "-pResult", "--value", "myclaw-native-renew.service")
    https = combine(auth(host), units(*timers), units(*timers, enabled=True),
                    "ok" if renewal == "success" else "failed" if renewal else "unknown")
    timer = "my-claw-auto-update.timer"
    auto = combine(units(timer, user=user), units(timer, user=user, enabled=True))
    return services, https, auto, disk_space()


def report(host, action):
    require(action == "health")
    distro, uid, gid = identity(host)
    states = checks(host, (uid, gid))
    linux, last = linux_updates(distro, False)
    return " ".join(("CARE1", *states, reboot(distro), linux, last))


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 3)
        print(report(*sys.argv[1:]))
    except (KeyError, OSError, ValueError, subprocess.SubprocessError):
        sys.exit(45)

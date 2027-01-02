"""Native care. The packer supplies linux_updates in the same trusted stream."""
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


# Only this unprivileged process opens the service's files. In particular,
# device tokens never cross argv, stdout, SSH, the journal or a redirect.
ACTIVITY = r"""
import http.client
import json
from pathlib import Path
import sys

home = Path.home()
base = home / ".my-claw"

def read(path):
    with path.open("rb") as stream:
        return json.loads(stream.read(1024 * 1024))

def request(port, path, headers):
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    conn.request("GET", path, headers=headers)
    response = conn.getresponse()
    if response.status != 200:
        sys.exit(1)
    return json.loads(response.read(1024 * 1024))

def idle(install):
    for kind in ("holds", "pages"):
        try:
            if read(base / "browser" / (kind + ".json"))[kind] != []:
                return False
        except FileNotFoundError:
            pass
    for folder in (home / "Downloads", base / "browser" / "downloads"):
        if folder.is_dir() and any(p.suffix == ".crdownload" for p in folder.iterdir()):
            return False
    # Playwright can still be writing after the page itself has closed.
    transfers = request(9223, "/downloads", {})["downloads"]
    if not isinstance(transfers, list) or any(t["state"] not in ("ready", "failed") for t in transfers):
        return False
    tabs = request(9222, "/json/list", {})
    blank = {"about:blank", "chrome://newtab/", "chrome://new-tab-page/", "chrome://new-tab-page-third-party/"}
    if not isinstance(tabs, list):
        return False
    pages = [tab["url"] for tab in tabs if tab["type"] == "page"]
    if len(pages) > 1 or any(url not in blank for url in pages):
        return False
    channel = read(base / "config.json")["channels"]["my-claw-app"]
    devices = channel["devices"]
    if channel["port"] != 18080 or channel["loopbackOnly"] is not True:
        return False
    if install:
        return not any(device.get("lastSeenAt") for device in devices.values())
    for device_id, device in devices.items():
        if device.get("enabled") is not False and device.get("lastSeenAt") and device.get("token"):
            result = request(18080, "/health", {"X-My-Claw-Device": device_id,
                                                "Authorization": "Bearer " + device["token"]})
            return result.get("activeRun") is False
    return False

if __name__ == "__main__":
    sys.exit(0 if idle(sys.argv[1] == "install") else 1)
"""


def idle(user, action):
    return (command("ss", "-H", "-tn", "state", "established", "( sport = :5900 or sport = :6080 )") == ""
            and command("/usr/bin/python3", "-I", "-B", "-c", ACTIVITY, action,
                        user=user, timeout=8) == "")


def maintain(host, user, distro, action, states):
    import fcntl

    def safe():
        return disk_space() == "ok" and listeners() == "ok" and idle(user, action)

    # Share the installer's lock, even across two separate SSH connections.
    fd = os.open(STATE, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            _, last = linux_updates(distro, False)
            return states, "busy", last
        require(identity(host) == (distro, *user))
        if combine(*states) != "ok":
            _, last = linux_updates(distro, False)
            return states, "failed", last
        linux, last = linux_updates(distro, True, safe)
        return checks(host, user), linux, last
    finally:
        os.close(fd)


def report(host, action):
    require(action in ("health", "enable", "install"))
    distro, uid, gid = identity(host)
    user = (uid, gid)
    states = checks(host, user)
    if action == "health":
        linux, last = linux_updates(distro, False)
    else:
        states, linux, last = maintain(host, user, distro, action, states)
    return " ".join(("CARE1", *states, reboot(distro), linux, last))


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 3)
        print(report(*sys.argv[1:]))
    except (KeyError, OSError, ValueError, subprocess.SubprocessError):
        sys.exit(45)

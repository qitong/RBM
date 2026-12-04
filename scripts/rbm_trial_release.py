#!/usr/bin/env python3
"""Install or roll back the synthetic trial from a fixed git SHA.

The process and compose project name are rbm-synthetic-trial. Ports 8600,
8602, and the requested port must be free before install. A non-empty
directory that is not this release is refused. Rollback only signals this
trial's own pid. Nothing here talks to a remote host.
"""

from __future__ import annotations

import argparse
import errno
import json
import os
import shlex
import signal
import socket
import subprocess
import sys
from pathlib import Path

PROCESS_NAME = "rbm-synthetic-trial"
COMPOSE_PROJECT_NAME = "rbm-synthetic-trial"
MARKER_NAME = ".rbm-trial-release"
RESERVED_PORTS = (8600, 8602)
START_SCRIPT = '''#!/usr/bin/env python3
import os
import sys
from pathlib import Path

def main() -> int:
    password = os.environ.get("RBM_TRIAL_PASSWORD", "")
    if password.strip() == "":
        sys.stderr.write("trial password is not configured\\n")
        return 2
    backend = Path(__file__).resolve().parents[1] / "backend"
    os.chdir(backend)
    host = os.environ.get("RBM_TRIAL_HOST", "127.0.0.1")
    port = os.environ.get("RBM_TRIAL_PORT", "")
    if port.strip() == "":
        sys.stderr.write("trial port is not configured\\n")
        return 2
    os.execv(
        sys.executable,
        ["rbm-synthetic-trial", "-m", "src.trial", "--host", host, "--port", port],
    )
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
'''


class ReleaseError(RuntimeError):
    pass


def validate_sha(sha: str) -> str:
    if len(sha) != 40 or any(char not in "0123456789abcdef" for char in sha):
        raise ReleaseError("release must be a full 40-character lowercase git SHA")
    return sha


def validate_port(port: int) -> int:
    if not isinstance(port, int) or isinstance(port, bool) or not 1 <= port <= 65535:
        raise ReleaseError("port must be an integer from 1 to 65535")
    return port


def assert_isolated_name(value: str) -> None:
    lowered = value.lower()
    if "emulatrx" in lowered or "gigatime" in lowered:
        raise ReleaseError("name collides with another service")


def required_ports(target: int) -> list[int]:
    ports: list[int] = []
    for port in (*RESERVED_PORTS, target):
        if port not in ports:
            ports.append(port)
    return ports


def assert_dest_isolated(dest: Path) -> None:
    assert_isolated_name(str(dest))
    assert_isolated_name(PROCESS_NAME)
    assert_isolated_name(COMPOSE_PROJECT_NAME)


def _bind_addresses() -> list[tuple[int, str]]:
    addresses = [(socket.AF_INET, "127.0.0.1"), (socket.AF_INET, "0.0.0.0")]
    if socket.has_ipv6:
        addresses.extend([(socket.AF_INET6, "::1"), (socket.AF_INET6, "::")])
    return addresses


def port_is_bound(port: int) -> bool:
    """True when another socket already holds the port, even before listen().

    Each address is probed on its own socket and then closed. A successful
    probe does not keep the port, and a failed probe does not stop the holder.
    """
    for family, host in _bind_addresses():
        try:
            sock = socket.socket(family, socket.SOCK_STREAM)
        except OSError:
            continue
        try:
            if family == socket.AF_INET6:
                sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
            sock.bind((host, port))
        except OSError as exc:
            if exc.errno in (errno.EADDRINUSE, errno.EACCES):
                return True
        finally:
            sock.close()
    return False


def lsof_tcp_pids(port: int) -> set[int] | None:
    """Pids with any TCP socket on this port, including bound but not listening."""
    try:
        result = subprocess.run(
            ["lsof", "-nP", f"-iTCP:{port}", "-t"],
            capture_output=True,
            text=True,
            check=False,
        )
    except FileNotFoundError:
        return None
    if result.returncode not in (0, 1):
        return None
    pids: set[int] = set()
    for token in result.stdout.split():
        if token.isdigit():
            pids.add(int(token))
    return pids


def default_listeners(port: int) -> set[int] | None:
    pids = lsof_tcp_pids(port)
    if port_is_bound(port):
        if pids:
            return pids
        return None
    if not pids:
        return pids
    return pids


def marker_path(dest: Path) -> Path:
    return dest / MARKER_NAME


def read_marker(dest: Path) -> dict | None:
    path = marker_path(dest)
    if not path.is_file():
        return None
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise ReleaseError("destination is not empty and is not this release") from exc
    if not isinstance(data, dict):
        raise ReleaseError("destination is not empty and is not this release")
    return data


def write_marker(dest: Path, sha: str, port: int) -> None:
    payload = {
        "process": PROCESS_NAME,
        "composeProject": COMPOSE_PROJECT_NAME,
        "sha": sha,
        "port": port,
        "defaultBindHost": "127.0.0.1",
    }
    path = marker_path(dest)
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def start_script_path(dest: Path) -> Path:
    return dest / "bin" / PROCESS_NAME


def checked_out_release(dest: Path, sha: str, runner) -> bool:
    """True only when this directory is a git checkout of sha with the launcher."""
    if not (dest / ".git").exists():
        return False
    script = start_script_path(dest)
    if not script.is_file():
        return False
    try:
        head = run_git(["git", "-C", str(dest), "rev-parse", "HEAD"], runner)
    except ReleaseError:
        return False
    return head.stdout.strip() == sha


def classify_dest(dest: Path, sha: str, runner=subprocess.run) -> str:
    assert_dest_isolated(dest)
    if not dest.exists():
        return "absent"
    if not dest.is_dir():
        raise ReleaseError("destination is not a directory")
    children = list(dest.iterdir())
    marker = read_marker(dest)
    if not children:
        return "empty"
    if marker is None:
        raise ReleaseError("destination is not empty and is not this release")
    same_release = (
        marker.get("sha") == sha
        and marker.get("process") == PROCESS_NAME
        and marker.get("composeProject") == COMPOSE_PROJECT_NAME
    )
    if same_release and checked_out_release(dest, sha, runner):
        return "current"
    raise ReleaseError("destination is not empty and is not this release")


def ensure_ports_available(
    ports: list[int],
    target: int,
    own_pid: int | None,
    listeners,
    allow_own: bool,
) -> None:
    for port in ports:
        pids = listeners(port)
        if pids is None:
            raise ReleaseError(
                "cannot identify the process on a required port; existing processes were left running"
            )
        if not pids:
            continue
        if allow_own and port == target and own_pid is not None and pids == {own_pid}:
            continue
        raise ReleaseError(
            "required port is already in use; existing processes were left running"
        )


def run_git(args: list[str], runner) -> subprocess.CompletedProcess[str]:
    result = runner(args, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        raise ReleaseError("git command failed")
    return result


def write_start_script(dest: Path) -> None:
    path = start_script_path(dest)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(START_SCRIPT, encoding="utf-8")
    path.chmod(0o755)


def materialize(repo: str, sha: str, dest: Path, port: int, runner) -> None:
    if dest.exists() and any(dest.iterdir()):
        raise ReleaseError("destination is not empty and is not this release")
    run_git(["git", "clone", "--no-checkout", repo, str(dest)], runner)
    run_git(["git", "-C", str(dest), "checkout", "--detach", sha], runner)
    head = run_git(["git", "-C", str(dest), "rev-parse", "HEAD"], runner)
    if head.stdout.strip() != sha:
        raise ReleaseError("checkout does not match the requested release")
    write_start_script(dest)
    write_marker(dest, sha, port)


def pidfile(dest: Path) -> Path:
    return dest / "run" / f"{PROCESS_NAME}.pid"


def read_own_pid(dest: Path) -> int | None:
    path = pidfile(dest)
    if not path.is_file():
        return None
    raw = path.read_text(encoding="utf-8").strip()
    if not raw.isdigit():
        raise ReleaseError("trial pid file is not a process id; not signalling it")
    return int(raw)


def _ps_command(pid: int) -> str | None:
    result = subprocess.run(
        ["ps", "-p", str(pid), "-o", "command="],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return None
    command = result.stdout.strip()
    return command or None


def _process_cwd(pid: int) -> str | None:
    result = subprocess.run(
        ["lsof", "-a", "-p", str(pid), "-d", "cwd", "-Fn"],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return None
    for line in result.stdout.splitlines():
        if line.startswith("n"):
            return line[1:]
    return None


def _process_executable(pid: int) -> str | None:
    result = subprocess.run(
        ["lsof", "-a", "-p", str(pid), "-d", "txt", "-Fn"],
        capture_output=True,
        text=True,
        check=False,
    )
    if result.returncode != 0:
        return None
    for line in result.stdout.splitlines():
        if line.startswith("n") and line[1:]:
            return line[1:]
    return None


def command_is_trial(
    argv: list[str],
    executable: str | None,
    cwd: str | None,
    dest: Path,
) -> bool:
    """True only for this trial's python launch, not a reused pid.

    A command that merely contains the process name and the destination path,
    such as tail following a log under that directory, is not a match.
    Missing executable or working directory information is not a match.
    """
    if not argv or not executable or not cwd:
        return False
    if not Path(executable).name.lower().startswith("python"):
        return False
    lowered = " ".join(argv).lower()
    if "emulatrx" in lowered or "gigatime" in lowered:
        return False
    try:
        cwd_path = Path(cwd).resolve()
        resolved = dest.resolve()
    except OSError:
        return False
    script = resolved / "bin" / PROCESS_NAME
    backend = resolved / "backend"
    if argv[0] == PROCESS_NAME and argv[1:3] == ["-m", "src.trial"]:
        rest = argv[3:]
        return cwd_path == backend and rest[:1] == ["--host"] and "--port" in rest[1:3]
    if len(argv) == 2:
        try:
            invoked = Path(argv[1]).resolve()
        except OSError:
            return False
        return invoked == script and cwd_path in {resolved, backend}
    return False


def process_is_ours(pid: int, dest: Path) -> bool:
    command = _ps_command(pid)
    executable = _process_executable(pid)
    cwd = _process_cwd(pid)
    if command is None or executable is None or cwd is None:
        return False
    try:
        argv = shlex.split(command)
    except ValueError:
        return False
    return command_is_trial(argv, executable, cwd, dest)


def default_spawn(dest: Path, port: int) -> int:
    script = dest / "bin" / PROCESS_NAME
    if not script.is_file():
        raise ReleaseError("trial start script is missing")
    env = os.environ.copy()
    env["RBM_TRIAL_PORT"] = str(port)
    env.setdefault("RBM_TRIAL_HOST", "127.0.0.1")
    proc = subprocess.Popen(
        [sys.executable, str(script)],
        cwd=str(dest),
        env=env,
        start_new_session=True,
    )
    path = pidfile(dest)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f"{proc.pid}\n", encoding="utf-8")
    return proc.pid


def restart_owned(dest: Path, port: int, kill, spawn, identify) -> None:
    own_pid = read_own_pid(dest)
    if own_pid is None:
        spawn(dest, port)
        return
    if not identify(own_pid, dest):
        raise ReleaseError("pid file is not this trial process; not signalling it")
    kill(own_pid, signal.SIGTERM)
    spawn(dest, port)


def install_release(
    repo: str,
    sha: str,
    dest: Path | str,
    port: int,
    listeners=default_listeners,
    runner=subprocess.run,
) -> None:
    sha = validate_sha(sha)
    port = validate_port(port)
    destination = Path(dest)
    state = classify_dest(destination, sha, runner)
    ensure_ports_available(
        required_ports(port),
        port,
        own_pid=None,
        listeners=listeners,
        allow_own=False,
    )
    if state == "current":
        return
    materialize(repo, sha, destination, port, runner)


def rollback_release(
    dest: Path | str,
    sha: str,
    port: int,
    listeners=default_listeners,
    runner=subprocess.run,
    kill=os.kill,
    spawn=default_spawn,
    identify=process_is_ours,
) -> None:
    sha = validate_sha(sha)
    port = validate_port(port)
    destination = Path(dest)
    assert_dest_isolated(destination)
    marker = read_marker(destination)
    if (
        marker is None
        or marker.get("process") != PROCESS_NAME
        or marker.get("composeProject") != COMPOSE_PROJECT_NAME
    ):
        raise ReleaseError("destination is not an rbm-synthetic-trial release")
    own_pid = read_own_pid(destination)
    ensure_ports_available(
        required_ports(port),
        port,
        own_pid=own_pid,
        listeners=listeners,
        allow_own=True,
    )
    if own_pid is not None and not identify(own_pid, destination):
        raise ReleaseError("pid file is not this trial process; not signalling it")
    run_git(["git", "-C", str(destination), "fetch", "origin"], runner)
    run_git(["git", "-C", str(destination), "checkout", "--detach", sha], runner)
    head = run_git(["git", "-C", str(destination), "rev-parse", "HEAD"], runner)
    if head.stdout.strip() != sha:
        raise ReleaseError("checkout does not match the requested release")
    write_start_script(destination)
    write_marker(destination, sha, port)
    restart_owned(destination, port, kill, spawn, identify)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(prog="rbm_trial_release")
    sub = parser.add_subparsers(dest="command", required=True)

    install = sub.add_parser("install")
    install.add_argument("--repo", required=True)
    install.add_argument("--sha", required=True)
    install.add_argument("--dest", required=True)
    install.add_argument("--port", required=True, type=int)

    rollback = sub.add_parser("rollback")
    rollback.add_argument("--dest", required=True)
    rollback.add_argument("--sha", required=True)
    rollback.add_argument("--port", required=True, type=int)

    args = parser.parse_args(argv)
    try:
        if args.command == "install":
            install_release(args.repo, args.sha, args.dest, args.port)
        else:
            rollback_release(args.dest, args.sha, args.port)
    except ReleaseError as exc:
        sys.stderr.write(f"{exc}\n")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))

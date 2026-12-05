import errno
import importlib.util
import json
import os
import socket
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location(
    "rbm_trial_release", ROOT / "scripts" / "rbm_trial_release.py"
)
release = importlib.util.module_from_spec(SPEC)
sys.modules["rbm_trial_release"] = release
SPEC.loader.exec_module(release)

SCRIPT = ROOT / "scripts" / "rbm_trial_release.py"
SHA_A = "a" * 40
SHA_B = "b" * 40
PORT = 18761


def free_listeners(_port: int) -> set[int]:
    return set()


def git_env() -> dict[str, str]:
    env = os.environ.copy()
    env["GIT_AUTHOR_NAME"] = "RBM Trial Test"
    env["GIT_AUTHOR_EMAIL"] = "trial-test@example.com"
    env["GIT_COMMITTER_NAME"] = "RBM Trial Test"
    env["GIT_COMMITTER_EMAIL"] = "trial-test@example.com"
    return env


def run_git(repo: Path, *args: str) -> None:
    subprocess.run(
        ["git", "-C", str(repo), *args],
        check=True,
        env=git_env(),
        capture_output=True,
        text=True,
    )


def make_repo(path: Path) -> tuple[str, str]:
    path.mkdir()
    subprocess.run(
        ["git", "init", "-b", "main", str(path)],
        check=True,
        env=git_env(),
        capture_output=True,
        text=True,
    )
    (path / "README").write_text("one\n", encoding="utf-8")
    run_git(path, "add", "README")
    run_git(path, "commit", "-m", "one")
    first = subprocess.check_output(
        ["git", "-C", str(path), "rev-parse", "HEAD"], text=True
    ).strip()
    (path / "README").write_text("two\n", encoding="utf-8")
    run_git(path, "commit", "-am", "two")
    second = subprocess.check_output(
        ["git", "-C", str(path), "rev-parse", "HEAD"], text=True
    ).strip()
    return first, second


def cli(args: list[str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [sys.executable, str(SCRIPT), *args],
        capture_output=True,
        text=True,
        check=False,
    )


def bind_local() -> tuple[socket.socket, int]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    sock.listen(1)
    return sock, sock.getsockname()[1]


def assert_still_listening(sock: socket.socket, port: int) -> None:
    sock.settimeout(0.2)
    while True:
        try:
            conn, _addr = sock.accept()
        except TimeoutError:
            break
        conn.close()
    probe = socket.create_connection(("127.0.0.1", port), timeout=1)
    probe.close()


def test_only_the_trial_port_must_be_free():
    assert release.required_ports(8611) == [8611]
    assert release.external_ports(8611) == [8600, 8602]
    assert 8600 not in release.required_ports(8611)
    assert 8602 not in release.required_ports(8611)
    assert release.external_ports(8600) == [8602]
    assert release.required_ports(8600) == [8600]
    assert "emulatrx" not in release.PROCESS_NAME
    assert "gigatime" not in release.PROCESS_NAME
    assert release.COMPOSE_PROJECT_NAME == release.PROCESS_NAME


def test_install_refuses_nonempty_directory_that_is_not_this_release(tmp_path):
    dest = tmp_path / "occupied"
    dest.mkdir()
    (dest / "keep.txt").write_text("keep", encoding="utf-8")
    result = cli([
        "install",
        "--repo", "https://example.invalid/RBM.git",
        "--sha", SHA_A,
        "--dest", str(dest),
        "--port", "8611",
    ])
    assert result.returncode != 0
    assert "not this release" in result.stderr
    assert (dest / "keep.txt").read_text(encoding="utf-8") == "keep"
    assert not (dest / release.MARKER_NAME).exists()


def bind_held(host: str = "127.0.0.1") -> tuple[socket.socket, int]:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind((host, 0))
    return sock, sock.getsockname()[1]


def assert_still_bound(sock: socket.socket, port: int, host: str) -> None:
    assert sock.getsockname()[1] == port
    other = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        other.bind((host, port))
    except OSError:
        return
    else:
        other.close()
        raise AssertionError("bound socket was released")
    finally:
        if other.fileno() != -1:
            other.close()


def test_install_refuses_a_marker_that_is_not_a_checkout(tmp_path):
    dest = tmp_path / "marked"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    calls = []

    def runner(args, **_kwargs):
        calls.append(args)
        raise AssertionError("git should not run")

    with pytest.raises(release.ReleaseError, match="not this release"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            dest,
            8611,
            listeners=free_listeners,
            runner=runner,
        )
    assert calls == []
    assert release.read_marker(dest)["sha"] == SHA_A
    assert not (dest / ".git").exists()
    assert not (dest / "bin" / release.PROCESS_NAME).exists()


def test_install_refuses_a_checkout_without_the_launcher(tmp_path):
    origin = tmp_path / "origin"
    _first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    script = dest / "bin" / release.PROCESS_NAME
    script.unlink()
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == second
    assert not script.exists()


def test_install_refuses_a_marker_whose_head_differs(tmp_path):
    origin = tmp_path / "origin"
    first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    subprocess.run(
        ["git", "-C", str(dest), "checkout", "--detach", first],
        check=True,
        capture_output=True,
        text=True,
    )
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == first
    assert release.read_marker(dest)["sha"] == second


def make_trial_repo(path: Path) -> str:
    path.mkdir()
    subprocess.run(
        ["git", "init", "-b", "main", str(path)],
        check=True,
        env=git_env(),
        capture_output=True,
        text=True,
    )
    entry = path / "backend" / "src" / "trial" / "__main__.py"
    entry.parent.mkdir(parents=True)
    entry.write_text("raise SystemExit(0)\n", encoding="utf-8")
    server = path / "backend" / "src" / "trial" / "server.py"
    server.write_text("APP = 'trial'\n", encoding="utf-8")
    api = path / "backend" / "src" / "api" / "main.py"
    api.parent.mkdir(parents=True)
    api.write_text("APP = 'api'\n", encoding="utf-8")
    run_git(path, "add", "backend")
    run_git(path, "commit", "-m", "trial entry")
    return subprocess.check_output(
        ["git", "-C", str(path), "rev-parse", "HEAD"], text=True
    ).strip()


def test_install_refuses_a_deleted_trial_entry_file(tmp_path):
    origin = tmp_path / "origin"
    sha = make_trial_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), sha, dest, 8611, listeners=free_listeners)
    entry = dest / "backend" / "src" / "trial" / "__main__.py"
    entry.unlink()
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.install_release(str(origin), sha, dest, 8611, listeners=free_listeners)
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.classify_dest(dest, sha)
    assert not entry.exists()
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == sha
    assert release.read_marker(dest)["sha"] == sha


def test_install_refuses_a_modified_trial_entry_file(tmp_path):
    origin = tmp_path / "origin"
    sha = make_trial_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), sha, dest, 8611, listeners=free_listeners)
    server = dest / "backend" / "src" / "trial" / "server.py"
    server.write_text("APP = 'changed'\n", encoding="utf-8")
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.install_release(str(origin), sha, dest, 8611, listeners=free_listeners)
    assert server.read_text(encoding="utf-8") == "APP = 'changed'\n"
    assert release.read_marker(dest)["sha"] == sha


def test_install_refuses_a_deleted_file_marked_assume_unchanged(tmp_path):
    origin = tmp_path / "origin"
    make_trial_repo(origin)
    bind = origin / "backend" / "src" / "trial" / "bind.py"
    bind.write_text("BOUND = True\n", encoding="utf-8")
    run_git(origin, "add", "backend/src/trial/bind.py")
    run_git(origin, "commit", "-m", "bind")
    sha = subprocess.check_output(
        ["git", "-C", str(origin), "rev-parse", "HEAD"], text=True
    ).strip()
    dest = tmp_path / "trial"
    release.install_release(str(origin), sha, dest, 8611, listeners=free_listeners)
    installed = dest / "backend" / "src" / "trial" / "bind.py"
    subprocess.run(
        ["git", "-C", str(dest), "update-index", "--assume-unchanged", "backend/src/trial/bind.py"],
        check=True,
        capture_output=True,
        text=True,
    )
    installed.unlink()
    quiet = subprocess.run(
        ["git", "-C", str(dest), "diff", "--quiet", "HEAD"],
        capture_output=True,
        text=True,
    )
    assert quiet.returncode == 0
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.install_release(str(origin), sha, dest, 8611, listeners=free_listeners)
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.classify_dest(dest, sha)
    assert not installed.exists()
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == sha
    assert release.read_marker(dest)["sha"] == sha


def test_install_refuses_a_replaced_launcher(tmp_path):
    origin = tmp_path / "origin"
    _first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    script = dest / "bin" / release.PROCESS_NAME
    replacement = "#!/bin/sh\necho other\n"
    script.write_text(replacement, encoding="utf-8")
    script.chmod(0o755)
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    assert script.read_text(encoding="utf-8") == replacement
    assert script.stat().st_mode & 0o111 != 0
    assert release.read_marker(dest)["sha"] == second


def test_install_refuses_a_launcher_that_is_not_executable(tmp_path):
    origin = tmp_path / "origin"
    _first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    script = dest / "bin" / release.PROCESS_NAME
    script.chmod(0o644)
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    assert script.stat().st_mode & 0o111 == 0
    assert script.read_text(encoding="utf-8") == release.START_SCRIPT


def test_install_refuses_a_launcher_the_owner_cannot_execute(tmp_path):
    origin = tmp_path / "origin"
    _first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    script = dest / "bin" / release.PROCESS_NAME
    script.chmod(0o401)
    assert not os.access(script, os.X_OK)
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    with pytest.raises(release.ReleaseError, match="not this release"):
        release.classify_dest(dest, second)
    assert script.stat().st_mode & 0o777 == 0o401
    assert script.read_text(encoding="utf-8") == release.START_SCRIPT
    assert release.read_marker(dest)["sha"] == second


def test_install_accepts_the_same_checkout_again(tmp_path):
    origin = tmp_path / "origin"
    _first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == second
    assert (dest / "bin" / release.PROCESS_NAME).is_file()


def test_install_refuses_a_busy_target_port_without_stopping_it(tmp_path):
    sock, port = bind_local()
    dest = tmp_path / "empty"
    dest.mkdir()
    try:
        result = cli([
            "install",
            "--repo", "https://example.invalid/RBM.git",
            "--sha", SHA_A,
            "--dest", str(dest),
            "--port", str(port),
        ])
        assert result.returncode != 0
        assert "8611" in result.stderr
        assert list(dest.iterdir()) == []
        assert_still_listening(sock, port)
    finally:
        sock.close()


def test_this_process_bind_is_visible_when_linux_would_allow_another_bind(monkeypatch):
    monkeypatch.setattr(release, "sockets_bound_by_this_process", lambda _port: {os.getpid()})
    monkeypatch.setattr(release, "linux_tcp_occupancy", lambda _port: (False, set()))
    monkeypatch.setattr(release, "lsof_tcp_pids", lambda _port: None)
    monkeypatch.setattr(release, "port_is_bound", lambda _port: False)
    found = release.default_listeners(PORT)
    assert found == {os.getpid()}


@pytest.mark.parametrize("table", [None, (False, set())])
def test_port_is_free_when_a_complete_lsof_view_reports_nobody(monkeypatch, table):
    monkeypatch.setattr(release.os, "geteuid", lambda: 0)
    monkeypatch.setattr(release, "sockets_bound_by_this_process", lambda _port: set())
    monkeypatch.setattr(release, "linux_tcp_occupancy", lambda _port: table)
    monkeypatch.setattr(release, "lsof_tcp_pids", lambda _port: set())
    monkeypatch.setattr(release, "port_is_bound", lambda _port: False)
    monkeypatch.setattr(release, "privileged_ss_tcp", lambda _port: None)
    assert release.default_listeners(8611) is None


def test_unprivileged_lsof_does_not_treat_a_hidden_bind_as_free(monkeypatch, tmp_path):
    monkeypatch.setattr(release.os, "geteuid", lambda: 1000)
    monkeypatch.setattr(release, "default_sudo_ok", lambda: False)
    monkeypatch.setattr(release, "sockets_bound_by_this_process", lambda _port: set())
    monkeypatch.setattr(release, "linux_tcp_occupancy", lambda _port: (False, set()))
    monkeypatch.setattr(release, "lsof_tcp_pids", lambda _port: set())
    monkeypatch.setattr(release, "port_is_bound", lambda _port: False)
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    assert release.default_listeners(8611) is None
    calls = []

    def runner(args, **_kwargs):
        calls.append(args)
        raise AssertionError("git should not run")

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=runner,
        )
    assert calls == []


def test_other_process_occupancy_is_unknown_when_lsof_is_unavailable(monkeypatch, tmp_path):
    monkeypatch.setattr(release.os, "geteuid", lambda: 1000)
    monkeypatch.setattr(release, "default_sudo_ok", lambda: False)
    monkeypatch.setattr(release, "sockets_bound_by_this_process", lambda _port: set())
    monkeypatch.setattr(release, "linux_tcp_occupancy", lambda _port: (False, set()))
    monkeypatch.setattr(release, "lsof_tcp_pids", lambda _port: None)
    monkeypatch.setattr(release, "port_is_bound", lambda _port: False)

    def refuse_signal(*_args, **_kwargs):
        raise AssertionError("must not signal")

    monkeypatch.setattr(release.os, "kill", refuse_signal)
    for port in (8600, 8602, 8611):
        assert release.default_listeners(port) is None
    calls = []

    def runner(args, **_kwargs):
        calls.append(args)
        raise AssertionError("git should not run")

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=runner,
        )
    assert calls == []


def test_unnamed_bind_still_stops_install_without_a_signal(monkeypatch, tmp_path):
    monkeypatch.setattr(release, "sockets_bound_by_this_process", lambda _port: set())
    monkeypatch.setattr(release, "linux_tcp_occupancy", lambda _port: (False, set()))
    monkeypatch.setattr(release, "lsof_tcp_pids", lambda _port: None)
    monkeypatch.setattr(release, "port_is_bound", lambda port: port == 8611)
    calls = []

    def runner(args, **_kwargs):
        calls.append(args)
        raise AssertionError("git should not run")

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=runner,
        )
    assert calls == []


def test_tcp_table_counts_a_bind_that_is_not_listen():
    port = 18761
    assert int("4949", 16) == port
    text = (
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n"
        "   0: 0100007F:4949 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 424242 1 0000000000000000 100 0 0 10 0\n"
        "   1: 00000000:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 99 1 0000000000000000 100 0 0 10 0\n"
    )
    assert release._tcp_table_inodes(text, port) == {"424242"}
    assert release._tcp_table_inodes(text, 0x1F90) == {"99"}
    assert release._tcp_table_inodes(text, 9) == set()


@pytest.mark.parametrize("host", ["127.0.0.1", "0.0.0.0"])
def test_install_refuses_a_bound_socket_that_is_not_listening(tmp_path, host):
    sock, port = bind_held(host)
    assert port not in {8600, 8602, 8611}
    dest = tmp_path / "empty"
    dest.mkdir()
    try:
        probe = socket.socket()
        probe.settimeout(0.2)
        assert probe.connect_ex(("127.0.0.1", port)) != 0
        probe.close()
        found = release.default_listeners(port)
        assert found not in (set(), None)
        assert all(isinstance(pid, int) and pid > 0 for pid in found)
        result = cli([
            "install",
            "--repo", "https://example.invalid/RBM.git",
            "--sha", SHA_A,
            "--dest", str(dest),
            "--port", str(port),
        ])
        assert result.returncode != 0
        assert "8611" in result.stderr
        assert list(dest.iterdir()) == []
        assert_still_bound(sock, port, host)
    finally:
        sock.close()


def test_install_stops_before_git_when_the_target_port_is_busy(tmp_path):
    calls = []
    seen = []

    def runner(args, **_kwargs):
        calls.append(args)
        raise AssertionError("git should not run")

    def listeners(port: int):
        seen.append(port)
        return {4242} if port == 8611 else set()

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=listeners,
            runner=runner,
        )
    assert calls == []
    assert 8600 in seen
    assert 8611 in seen


def test_install_refuses_another_service_directory(tmp_path):
    with pytest.raises(release.ReleaseError, match="another service"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "emulatrx-data",
            8611,
            listeners=free_listeners,
        )


def test_rollback_refuses_a_directory_that_is_not_a_release(tmp_path):
    dest = tmp_path / "notes"
    dest.mkdir()
    (dest / "keep.txt").write_text("keep", encoding="utf-8")
    result = cli([
        "rollback",
        "--dest", str(dest),
        "--sha", SHA_B,
        "--port", "8611",
    ])
    assert result.returncode != 0
    assert "not an rbm-synthetic-trial release" in result.stderr
    assert (dest / "keep.txt").read_text(encoding="utf-8") == "keep"


def test_rollback_leaves_a_foreign_listener_running(tmp_path):
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    before = (dest / release.MARKER_NAME).read_text(encoding="utf-8")
    sock, port = bind_local()
    try:
        result = cli([
            "rollback",
            "--dest", str(dest),
            "--sha", SHA_B,
            "--port", str(port),
        ])
        assert result.returncode != 0
        assert "8611" in result.stderr
        assert (dest / release.MARKER_NAME).read_text(encoding="utf-8") == before
        assert_still_listening(sock, port)
    finally:
        sock.close()


def test_log_tail_is_not_the_trial_process(tmp_path):
    dest = tmp_path / "trial"
    command = f"tail -f {dest}/logs/rbm-synthetic-trial.log"
    assert release.command_is_trial(
        ["tail", "-f", f"{dest}/logs/{release.PROCESS_NAME}.log"],
        "/usr/bin/tail",
        str(dest),
        dest,
    ) is False
    assert command.startswith("tail -f ")
    assert release.command_is_trial(
        ["rbm-synthetic-trial", "-m", "src.trial", "--host", "127.0.0.1", "--port", "8611"],
        sys.executable,
        str(dest / "backend"),
        dest,
    ) is True
    assert release.command_is_trial(
        ["rbm-synthetic-trial", "-m", "src.trial", "--host", "127.0.0.1", "--port", "8611"],
        sys.executable,
        None,
        dest,
    ) is False


def test_rollback_does_not_signal_a_reused_pid(tmp_path, monkeypatch):
    dest = tmp_path / "trial"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    (dest / "run").mkdir()
    (dest / "run" / f"{release.PROCESS_NAME}.pid").write_text("424242\n", encoding="utf-8")
    monkeypatch.setattr(
        release,
        "_ps_command",
        lambda _pid: f"tail -f {dest}/logs/rbm-synthetic-trial.log",
    )
    monkeypatch.setattr(release, "_process_executable", lambda _pid: "/usr/bin/tail")
    monkeypatch.setattr(release, "_process_cwd", lambda _pid: str(dest))
    signaled = []

    with pytest.raises(release.ReleaseError, match="not signalling"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=free_listeners,
            runner=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("git should not run")),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
        )
    assert signaled == []


def test_rollback_does_not_signal_a_pid_that_is_not_ours(tmp_path):
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    (dest / "run").mkdir()
    (dest / "run" / f"{release.PROCESS_NAME}.pid").write_text(f"{os.getpid()}\n", encoding="utf-8")
    signaled = []

    with pytest.raises(release.ReleaseError, match="not signalling"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=free_listeners,
            runner=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("git should not run")),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
            identify=lambda _pid, _dest: False,
        )
    assert signaled == []


def test_install_and_rollback_switch_sha_without_listening(tmp_path):
    origin = tmp_path / "origin"
    first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(
        str(origin),
        second,
        dest,
        8611,
        listeners=free_listeners,
    )
    script_path = dest / "bin" / release.PROCESS_NAME
    script = script_path.read_text(encoding="utf-8")
    assert "rbm-synthetic-trial" in script
    assert "emulatrx" not in script.lower()
    assert "gigatime" not in script.lower()
    assert 'os.environ.get("RBM_TRIAL_PASSWORD"' in script
    assert "127.0.0.1" in script
    marker = release.read_marker(dest)
    assert marker["sha"] == second
    assert marker["process"] == "rbm-synthetic-trial"
    assert marker["composeProject"] == "rbm-synthetic-trial"
    assert "password" not in marker
    refused = subprocess.run(
        [sys.executable, str(script_path)],
        capture_output=True,
        text=True,
        check=False,
        env={**os.environ, "RBM_TRIAL_PASSWORD": "", "RBM_TRIAL_HOST": "127.0.0.1", "RBM_TRIAL_PORT": str(PORT)},
    )
    assert refused.returncode == 2
    assert refused.stderr.strip() == "trial password is not configured"

    spawned = []

    def spawn(destination, port):
        spawned.append((Path(destination), port))

    def kill(*_args):
        raise AssertionError("rollback signalled a process")

    release.rollback_release(
        dest,
        first,
        8611,
        listeners=free_listeners,
        kill=kill,
        spawn=spawn,
        identify=lambda _pid, _dest: False,
    )
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == first
    assert release.read_marker(dest)["sha"] == first
    assert spawned == [(dest, 8611)]
    with pytest.raises(OSError):
        socket.create_connection(("127.0.0.1", 8611), timeout=0.2)


def _refuse_signal(*_args, **_kwargs):
    raise AssertionError("must not signal")


def _gigatime_describe(pid, sudo):
    assert sudo is False
    return {"command": "gigatime-server", "executable": "/opt/gigatime/bin/gigatime-server"}


def _flash_container(pids: set[int]):
    def read():
        return {
            "id": "a" * 64,
            "name": "gigatime-flash",
            "image": "gigatime-flash:local",
            "ports": [("0.0.0.0", 8600), ("::", 8600)],
            "pids": set(pids),
            "running": True,
            "endpoint": {"ip": "172.17.0.8", "port": 8600},
        }
    return read


def _supply_flash_baseline(fn):
    """Other gates still run when a caller does not pass a container.

    A test that passes container= keeps that value, including one that
    passes None to show a missing baseline is refused.
    """

    def wrapped(*args, **kwargs):
        kwargs.setdefault("container", _flash_container(set()))
        kwargs.setdefault("health", lambda: (200, "ok"))
        return fn(*args, **kwargs)

    return wrapped


release.install_release = _supply_flash_baseline(release.install_release)
release.rollback_release = _supply_flash_baseline(release.rollback_release)


def test_install_keeps_a_stable_gigatime_listener_on_8600(tmp_path, monkeypatch):
    origin = tmp_path / "origin"
    _first, second = make_repo(origin)
    dest = tmp_path / "trial"
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    health_calls = []

    def listeners(port: int):
        if port == 8600:
            return {4242}
        return set()

    def health():
        health_calls.append("healthz")
        return (200, "ok")

    release.install_release(
        str(origin),
        second,
        dest,
        8611,
        listeners=listeners,
        describe=_gigatime_describe,
        health=health,
        sudo_ok=lambda: False,
        container=_flash_container({4242}),
    )
    assert health_calls == ["healthz", "healthz"]
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == second


def test_unreadable_8600_without_sudo_is_not_confirmed_gigatime(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    calls = []

    def runner(args, **_kwargs):
        calls.append(args)
        raise AssertionError("git should not run")

    def listeners(port: int):
        if port == 8600:
            return {4242}
        return set()

    def describe(pid, sudo):
        assert sudo is False
        assert pid == 4242
        return None

    with pytest.raises(release.ReleaseError, match="cannot identify the process on 8600") as raised:
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=listeners,
            runner=runner,
            describe=describe,
            health=lambda: (200, "ok"),
            sudo_ok=lambda: False,
        )
    assert "existing GigaTIME" not in str(raised.value)
    assert calls == []


def test_sudo_cannot_turn_an_unknown_8600_process_into_gigatime(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    calls = []
    sudo_reads = []

    def runner(args, **_kwargs):
        calls.append(args)
        raise AssertionError("git should not run")

    def listeners(port: int):
        if port == 8600:
            return {4242}
        return set()

    def describe(pid, sudo):
        sudo_reads.append(sudo)
        if not sudo:
            return None
        return {"command": "nginx: master", "executable": "/usr/sbin/nginx"}

    with pytest.raises(release.ReleaseError, match="cannot identify the process on 8600") as raised:
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=listeners,
            runner=runner,
            describe=describe,
            health=lambda: (200, "ok"),
            sudo_ok=lambda: True,
        )
    assert sudo_reads == []
    assert "confirmed" not in str(raised.value)
    assert calls == []


def test_sudo_still_unreadable_8600_is_not_confirmed_gigatime(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    seen = []

    def listeners(port: int):
        if port == 8600:
            return {4242}
        return set()

    def describe(pid, sudo):
        seen.append(sudo)
        return None

    with pytest.raises(release.ReleaseError, match="cannot identify the process on 8600") as raised:
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("git should not run")),
            describe=describe,
            sudo_ok=lambda: True,
        )
    assert seen == []
    assert "existing GigaTIME" not in str(raised.value)


def test_install_fails_when_8600_healthz_changes(tmp_path, monkeypatch):
    origin = tmp_path / "origin"
    _first, second = make_repo(origin)
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    bodies = iter([(200, "ok"), (200, "changed")])

    def listeners(port: int):
        if port == 8600:
            return {4242}
        return set()

    with pytest.raises(release.ReleaseError, match="fingerprint or /healthz changed"):
        release.install_release(
            str(origin),
            second,
            tmp_path / "trial",
            8611,
            listeners=listeners,
            describe=_gigatime_describe,
            health=lambda: next(bodies),
            sudo_ok=lambda: False,
            container=_flash_container({4242}),
        )


@pytest.mark.parametrize("reserved", [8600, 8602])
def test_install_and_rollback_reject_reserved_ports(tmp_path, reserved):
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    signaled = []
    with pytest.raises(release.ReleaseError, match="8611"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            reserved,
            listeners=free_listeners,
        )
    with pytest.raises(release.ReleaseError, match="8611"):
        release.rollback_release(
            dest,
            SHA_B,
            reserved,
            listeners=free_listeners,
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
        )
    assert signaled == []


def test_existing_8602_listener_does_not_stop_install_or_get_signalled(tmp_path, monkeypatch):
    origin = tmp_path / "origin"
    _first, second = make_repo(origin)
    dest = tmp_path / "trial"
    monkeypatch.setattr(release.os, "kill", _refuse_signal)

    def listeners(port: int):
        if port == 8602:
            return {77}
        return set()

    release.install_release(str(origin), second, dest, 8611, listeners=listeners)
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == second


def test_install_fails_when_8602_listener_cannot_be_classified(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)

    def listeners(port: int):
        if port == 8602:
            return None
        return set()

    with pytest.raises(release.ReleaseError, match="cannot tell whether 8602"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("git should not run")),
        )


def test_install_fails_when_8611_occupancy_cannot_be_determined(tmp_path, monkeypatch):
    calls = []
    monkeypatch.setattr(release.os, "kill", _refuse_signal)

    def runner(args, **_kwargs):
        calls.append(args)
        raise AssertionError("git should not run")

    def listeners(port: int):
        if port == 8611:
            return None
        if port == 8600:
            return {5150}
        return set()

    def describe(pid, sudo):
        assert sudo is False
        assert pid == 5150
        return {"command": "gigatime-server", "executable": "/opt/gigatime/bin/gigatime-server"}

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=listeners,
            runner=runner,
            describe=describe,
            health=lambda: (200, "ok"),
            sudo_ok=lambda: False,
        )
    assert calls == []


def test_install_leaves_a_real_listener_on_8600_running(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    owned = False
    try:
        sock.bind(("127.0.0.1", 8600))
        sock.listen(1)
        owned = True
    except OSError:
        sock.close()
        sock = None
    origin = tmp_path / "origin"
    _first, second = make_repo(origin)
    dest = tmp_path / "trial"
    try:
        with pytest.raises(release.ReleaseError, match="left running"):
            release.install_release(str(origin), second, dest, 8611)
        assert not (dest / ".git").exists()
        if owned:
            assert_still_listening(sock, 8600)
        else:
            probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                probe.bind(("127.0.0.1", 8600))
            except OSError:
                pass
            else:
                raise AssertionError("8600 was not held")
            finally:
                probe.close()
    finally:
        if sock is not None:
            sock.close()


def test_install_fails_when_8611_is_bound_without_listening(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    owned = False
    try:
        sock.bind(("127.0.0.1", 8611))
        owned = True
    except OSError:
        sock.close()
        sock = None
    dest = tmp_path / "empty"
    dest.mkdir()
    try:
        with pytest.raises(release.ReleaseError, match="left running"):
            release.install_release(
                "https://example.invalid/RBM.git",
                SHA_A,
                dest,
                8611,
            )
        assert list(dest.iterdir()) == []
        if owned:
            assert_still_bound(sock, 8611, "127.0.0.1")
        else:
            probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
            try:
                probe.bind(("127.0.0.1", 8611))
            except OSError:
                pass
            else:
                raise AssertionError("8611 became free")
            finally:
                probe.close()
    finally:
        if sock is not None:
            sock.close()


def test_rollback_keeps_the_8600_listener_fingerprint_and_healthz(tmp_path):
    origin = tmp_path / "origin"
    first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    signaled = []

    def listeners(port: int):
        if port == 8600:
            return {4242}
        if port == 8602:
            return {77}
        return set()

    def health():
        return (200, "ok")

    def describe(pid, sudo):
        assert sudo is False
        assert pid == 4242
        return {"command": "gigatime-server", "executable": "/opt/gigatime/bin/gigatime-server"}

    release.rollback_release(
        dest,
        first,
        8611,
        listeners=listeners,
        kill=lambda pid, _sig: signaled.append(pid),
        spawn=lambda destination, port: signaled.append(("spawn", port)),
        describe=describe,
        health=health,
        sudo_ok=lambda: False,
        identify=lambda _pid, _dest: False,
        container=_flash_container({4242}),
    )
    assert 4242 not in signaled
    assert 77 not in signaled
    assert signaled == [("spawn", 8611)]
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == first


def test_rollback_does_not_signal_a_foreign_8600_or_start_8602(tmp_path, monkeypatch):
    origin = tmp_path / "origin"
    first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    signaled = []
    before = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()

    def listeners(port: int):
        if port == 8600:
            return {86001}
        if port == 8602:
            return set()
        return set()

    def describe(pid, sudo):
        if not sudo:
            return None
        return {"command": "nginx", "executable": "/usr/sbin/nginx"}

    with pytest.raises(release.ReleaseError, match="cannot identify the process on 8600"):
        release.rollback_release(
            dest,
            first,
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("git should not run")),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda destination, port: signaled.append(("spawn", port)),
            describe=describe,
            sudo_ok=lambda: True,
        )
    assert signaled == []
    assert subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip() == before

    signaled.clear()
    with pytest.raises(release.ReleaseError, match="8611"):
        release.rollback_release(
            dest,
            first,
            8602,
            listeners=free_listeners,
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda destination, port: signaled.append(("spawn", port)),
        )
    assert signaled == []


def test_rollback_fails_when_8611_cannot_be_classified(tmp_path):
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    signaled = []

    def listeners(port: int):
        if port == 8611:
            return None
        if port == 8600:
            return {5150}
        return set()

    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("git should not run")),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
            describe=_gigatime_describe,
            health=lambda: (200, "ok"),
            sudo_ok=lambda: False,
        )
    assert signaled == []
    assert release.read_marker(dest)["sha"] == SHA_A


def _listeners_holding_8600(port: int):
    if port == 8600:
        return {50}
    return set()


def test_log_path_and_nginx_are_not_a_confirmed_listener(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    calls = []

    def describe(_pid, sudo):
        assert sudo is False
        return {"command": "tail -f /var/log/gigatime.log", "executable": "/usr/sbin/nginx"}

    with pytest.raises(release.ReleaseError, match="cannot identify the process on 8600"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=_listeners_holding_8600,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            describe=describe,
            health=lambda: (200, "ok"),
            sudo_ok=lambda: False,
        )
    assert calls == []


def test_missing_executable_path_is_not_a_confirmed_listener(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)

    def describe(_pid, _sudo):
        return {"command": "/opt/gigatime/bin/gigatime-server --port 8600", "executable": None}

    with pytest.raises(release.ReleaseError, match="cannot identify the process on 8600"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=_listeners_holding_8600,
            runner=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("git")),
            describe=describe,
            health=lambda: (200, "ok"),
            sudo_ok=lambda: False,
        )


def test_healthz_500_is_not_healthy(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    with pytest.raises(release.ReleaseError, match="healthz"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=_listeners_holding_8600,
            runner=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("git")),
            describe=_gigatime_describe,
            health=lambda: (500, "down"),
            sudo_ok=lambda: False,
            container=_flash_container({50}),
        )


def test_empty_lsof_and_a_second_bind_do_not_mean_8611_is_free(monkeypatch, tmp_path):
    monkeypatch.setattr(release.os, "geteuid", lambda: 0)
    monkeypatch.setattr(release, "default_sudo_ok", lambda: True)
    monkeypatch.setattr(release, "sockets_bound_by_this_process", lambda _port: set())
    monkeypatch.setattr(release, "linux_tcp_occupancy", lambda _port: (False, set()))
    monkeypatch.setattr(release, "lsof_tcp_pids", lambda _port: set())
    monkeypatch.setattr(release, "_lsof_tcp_pids", lambda _port, _argv: set())
    monkeypatch.setattr(release, "port_is_bound", lambda _port: False)
    monkeypatch.setattr(release, "privileged_ss_tcp", lambda _port: None)
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    assert release.default_listeners(8611) is None
    calls = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
        )
    assert calls == []


def test_privileged_ss_names_a_pid_and_blank_output_is_free(monkeypatch):
    monkeypatch.setattr(release.os, "geteuid", lambda: 0)

    def occupied(_argv):
        completed = subprocess.CompletedProcess(
            args=[],
            returncode=0,
            stdout='CLOSE 0 0 127.0.0.1:8600 0.0.0.0:* users:(("gigatime-server",pid=50,fd=3))\n',
        )
        return completed

    monkeypatch.setattr(release, "_run_readonly", occupied)
    assert release.privileged_ss_tcp(8600) == {50}
    monkeypatch.setattr(
        release,
        "_run_readonly",
        lambda _argv: subprocess.CompletedProcess(args=[], returncode=0, stdout=""),
    )
    assert release.privileged_ss_tcp(8611) == set()


def test_proven_free_8611_keeps_a_stable_listener(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    monkeypatch.setattr(release.os, "geteuid", lambda: 0)
    monkeypatch.setattr(release, "sockets_bound_by_this_process", lambda _port: set())
    monkeypatch.setattr(release, "linux_tcp_occupancy", lambda _port: (False, set()))
    monkeypatch.setattr(release, "lsof_tcp_pids", lambda _port: set())
    monkeypatch.setattr(release, "port_is_bound", lambda _port: False)

    def ss(port: int):
        if port == 8600:
            return {50}
        return set()

    monkeypatch.setattr(release, "privileged_ss_tcp", ss)
    assert release.default_listeners(8611) == set()
    origin = tmp_path / "origin"
    first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(
        str(origin),
        second,
        dest,
        8611,
        listeners=release.default_listeners,
        describe=_gigatime_describe,
        health=lambda: (200, "ok"),
        sudo_ok=lambda: False,
        container=_flash_container({50}),
    )
    signaled = []
    release.rollback_release(
        dest,
        first,
        8611,
        listeners=release.default_listeners,
        describe=_gigatime_describe,
        health=lambda: (200, "ok"),
        sudo_ok=lambda: False,
        container=_flash_container({50}),
        kill=lambda pid, _sig: signaled.append(pid),
        spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
        identify=lambda _pid, _dest: False,
    )
    assert signaled == ["spawn"]
    assert 50 not in signaled
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == first


@pytest.mark.parametrize("port", [8600, 8602, 18761])
def test_only_8611_is_accepted_and_nothing_is_spawned(tmp_path, port):
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    spawned = []
    with pytest.raises(release.ReleaseError, match="8611"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            port,
            listeners=free_listeners,
        )
    with pytest.raises(release.ReleaseError, match="8611"):
        release.rollback_release(
            dest,
            SHA_B,
            port,
            listeners=free_listeners,
            runner=lambda *_args, **_kwargs: (_ for _ in ()).throw(AssertionError("git")),
            kill=lambda *_args, **_kwargs: spawned.append("kill"),
            spawn=lambda *_args, **_kwargs: spawned.append("spawn"),
        )
    assert spawned == []


def _ss_query_covers_bound_inactive(argv: list[str]) -> bool:
    for arg in argv:
        if arg == "--bound-inactive":
            return True
        if arg.startswith("-") and not arg.startswith("--") and "B" in arg[1:]:
            return True
    return False


def _hide_other_socket_views(monkeypatch) -> None:
    monkeypatch.setattr(release.os, "geteuid", lambda: 0)
    monkeypatch.setattr(release, "sockets_bound_by_this_process", lambda _port: set())
    monkeypatch.setattr(release, "linux_tcp_occupancy", lambda _port: (False, set()))
    monkeypatch.setattr(release, "lsof_tcp_pids", lambda _port: set())
    monkeypatch.setattr(release, "_lsof_tcp_pids", lambda _port, _argv: set())


def test_empty_ss_is_free_only_when_bound_inactive_was_queried_and_bind_succeeds(monkeypatch):
    issued: list[list[str]] = []

    def run(argv):
        issued.append(list(argv))
        return subprocess.CompletedProcess(args=argv, returncode=0, stdout="")

    _hide_other_socket_views(monkeypatch)
    monkeypatch.setattr(release, "_run_readonly", run)
    monkeypatch.setattr(release, "port_is_bound", lambda _port: False)
    assert release.default_listeners(8611) == set()
    assert any(_ss_query_covers_bound_inactive(argv) for argv in issued)

    issued.clear()
    monkeypatch.setattr(release, "port_is_bound", lambda _port: True)
    assert release.default_listeners(8611) is None
    assert any(_ss_query_covers_bound_inactive(argv) for argv in issued)


def test_ss_tanp_misses_a_cross_user_bound_socket_so_install_and_rollback_stop(monkeypatch, tmp_path):
    """ss -tanp omits a bound inactive socket. -B shows the other user's pid."""

    def run(argv):
        if not _ss_query_covers_bound_inactive(argv):
            return subprocess.CompletedProcess(args=argv, returncode=0, stdout="")
        return subprocess.CompletedProcess(
            args=argv,
            returncode=0,
            stdout='UNCONN 0 0 127.0.0.1:8611 0.0.0.0:* users:(("python",pid=9091,fd=4))\n',
        )

    _hide_other_socket_views(monkeypatch)
    monkeypatch.setattr(release, "_run_readonly", run)
    monkeypatch.setattr(release, "port_is_bound", lambda _port: False)
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    assert release.default_listeners(8611) == {9091}

    calls = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
        )
    assert calls == []

    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    signaled = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
        )
    assert calls == []
    assert signaled == []
    assert release.read_marker(dest)["sha"] == SHA_A


def test_bind_errors_other_than_in_use_do_not_prove_8611_is_free(monkeypatch, tmp_path):
    class Probe:
        def setsockopt(self, *_args, **_kwargs):
            return None

        def bind(self, address):
            if address[1] == 8611:
                raise OSError(errno.ENOBUFS, "No buffer space available")

        def close(self):
            return None

    _hide_other_socket_views(monkeypatch)
    monkeypatch.setattr(release, "privileged_ss_tcp", lambda _port: set())
    monkeypatch.setattr(release.socket, "socket", lambda *_args, **_kwargs: Probe())
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    assert release.port_is_bound(8611) is True
    assert release.default_listeners(8611) is None

    calls = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    signaled = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
        )
    assert calls == []
    assert signaled == []
    assert release.read_marker(dest)["sha"] == SHA_A


def _docker_proxy_describe(pid, sudo):
    assert sudo is False
    command = "/usr/bin/docker-proxy -proto tcp -host-ip 0.0.0.0 -host-port 8600 -container-port 8080"
    assert "gigatime" not in command
    return {"command": command, "executable": "/usr/bin/docker-proxy", "pid": pid}


def test_confirmed_docker_proxy_with_stable_healthz_can_stay(tmp_path, monkeypatch):
    origin = tmp_path / "origin"
    first, second = make_repo(origin)
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    health = []

    def listeners(port: int):
        if port == 8600:
            return {4100, 4101}
        if port == 8602:
            return set()
        return set()

    def describe(pid, sudo):
        found = _docker_proxy_describe(pid, sudo)
        assert found["executable"] == "/usr/bin/docker-proxy"
        return found

    def read_health():
        health.append((200, "ok"))
        return (200, "ok")

    dest = tmp_path / "trial"
    container = _flash_container({4100, 4101})
    before = release.live_snapshot(listeners, describe, read_health, lambda: False, container)
    assert before["containerId"] == "a" * 64
    assert ("0.0.0.0", 8600) in before["ports"]
    assert before["healthz"] == [200, "ok"]
    assert before["pids"] == (4100, 4101)
    release.install_release(
        str(origin),
        second,
        dest,
        8611,
        listeners=listeners,
        describe=describe,
        health=read_health,
        sudo_ok=lambda: False,
        container=container,
    )
    after = release.live_snapshot(listeners, describe, read_health, lambda: False, container)
    assert after["containerId"] == before["containerId"]
    assert after["ports"] == before["ports"]
    assert after["healthz"] == before["healthz"]
    signaled = []
    release.rollback_release(
        dest,
        first,
        8611,
        listeners=listeners,
        describe=describe,
        health=read_health,
        sudo_ok=lambda: False,
        container=_flash_container({4100, 4101}),
        kill=lambda pid, _sig: signaled.append(pid),
        spawn=lambda destination, port: signaled.append(("spawn", port)),
        identify=lambda _pid, _dest: False,
    )
    assert health
    assert set(health) == {(200, "ok")}
    assert 4100 not in signaled
    assert 4101 not in signaled
    assert signaled == [("spawn", 8611)]
    head = subprocess.check_output(
        ["git", "-C", str(dest), "rev-parse", "HEAD"], text=True
    ).strip()
    assert head == first


def _quiet_socket_views(monkeypatch) -> None:
    _hide_other_socket_views(monkeypatch)
    monkeypatch.setattr(release, "privileged_ss_tcp", lambda _port: set())
    monkeypatch.setattr(release.os, "kill", _refuse_signal)


def test_probe_failure_does_not_treat_8611_as_free(monkeypatch, tmp_path):
    def refuse_socket(*_args, **_kwargs):
        raise OSError(errno.EMFILE, "Too many open files")

    _quiet_socket_views(monkeypatch)
    monkeypatch.setattr(release.socket, "socket", refuse_socket)
    assert release.exclusive_bind_probe(8611) == "failed"
    assert release.default_listeners(8611) is None
    calls = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    signaled = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
        )
    assert calls == []
    assert signaled == []


def test_only_an_exclusive_bind_can_prove_8611_is_free(monkeypatch):
    class Probe:
        def __init__(self):
            self.exclusive = False

        def setsockopt(self, level, option, value):
            if level == socket.SOL_SOCKET and option == socket.SO_REUSEADDR and value == 0:
                self.exclusive = True

        def bind(self, _address):
            if not self.exclusive:
                raise OSError(errno.EADDRINUSE, "Address already in use")

        def close(self):
            return None

    _quiet_socket_views(monkeypatch)
    monkeypatch.setattr(release.socket, "socket", lambda *_args, **_kwargs: Probe())
    assert release.exclusive_bind_probe(8611) == "free"
    assert release.default_listeners(8611) == set()


@pytest.mark.parametrize(
    ("errno_value", "verdict"),
    [(errno.EADDRINUSE, "held"), (errno.EACCES, "held"), (errno.ENOBUFS, "failed")],
)
def test_bind_errno_is_classified_and_never_means_8611_is_free(monkeypatch, errno_value, verdict):
    class Probe:
        def setsockopt(self, *_args, **_kwargs):
            return None

        def bind(self, address):
            if address[1] == 8611:
                raise OSError(errno_value, "bind failed")

        def close(self):
            return None

    _quiet_socket_views(monkeypatch)
    monkeypatch.setattr(release.socket, "socket", lambda *_args, **_kwargs: Probe())
    assert release.exclusive_bind_probe(8611) == verdict
    assert release.default_listeners(8611) is None


def test_live_bind_without_listen_is_not_a_free_8611(monkeypatch):
    _quiet_socket_views(monkeypatch)
    held = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        held.bind(("127.0.0.1", 8611))
    except OSError:
        held.close()
        pytest.skip("8611 is already taken on this machine")
    try:
        assert release.exclusive_bind_probe(8611) == "held"
        assert release.default_listeners(8611) is None
    finally:
        held.close()


def _two_docker_proxy_listeners(port: int):
    if port == 8600:
        return {4100, 4101}
    return set()


def test_untrusted_docker_proxy_paths_stop_install_and_rollback(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    link = tmp_path / "docker-proxy"
    link.symlink_to("/usr/sbin/nginx")
    untrusted = [
        "docker-proxy",
        "/usr/bin/../../tmp/docker-proxy",
        str(link),
    ]
    calls = []
    for executable in untrusted:
        def describe(_pid, sudo, path=executable):
            assert sudo is False
            return {
                "command": "/usr/bin/docker-proxy -proto tcp -host-port 8600",
                "executable": path,
            }

        with pytest.raises(release.ReleaseError, match="left running"):
            release.install_release(
                "https://example.invalid/RBM.git",
                SHA_A,
                tmp_path / "empty",
                8611,
                listeners=_two_docker_proxy_listeners,
                runner=lambda *_args, **_kwargs: calls.append("git"),
                describe=describe,
                health=lambda: (200, "ok"),
                sudo_ok=lambda: False,
            )
    assert calls == []
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    signaled = []

    def describe_relative(_pid, sudo):
        assert sudo is False
        return {"command": "docker-proxy", "executable": "docker-proxy"}

    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=_two_docker_proxy_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
            describe=describe_relative,
            health=lambda: (200, "ok"),
            sudo_ok=lambda: False,
        )
    assert calls == []
    assert signaled == []


def test_two_docker_proxies_need_a_stable_healthz(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    calls = []
    with pytest.raises(release.ReleaseError, match="healthz"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=_two_docker_proxy_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            describe=_docker_proxy_describe,
            health=lambda: (500, "down"),
            sudo_ok=lambda: False,
            container=_flash_container({4100, 4101}),
        )
    assert calls == []


def test_socket_creation_failure_does_not_leave_8611_free(monkeypatch, tmp_path):
    created = {"n": 0}

    class Open:
        def setsockopt(self, level, option, value):
            if level == socket.SOL_SOCKET and option == socket.SO_REUSEADDR and value == 0:
                self.exclusive = True

        def __init__(self):
            self.exclusive = False

        def bind(self, _address):
            if not self.exclusive:
                raise OSError(errno.EADDRINUSE, "Address already in use")

        def close(self):
            return None

    def open_socket(family, *_args, **_kwargs):
        if family == socket.AF_INET:
            raise OSError(errno.EAFNOSUPPORT, "Address family not supported")
        return Open()

    _quiet_socket_views(monkeypatch)
    monkeypatch.setattr(release.socket, "socket", open_socket)
    assert release.exclusive_bind_probe(8611) == "failed"
    assert release.default_listeners(8611) is None
    calls = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    signaled = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
        )
    assert calls == []
    assert signaled == []


def test_spoofed_paths_are_not_the_gigatime_flash_container(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    calls = []
    spoofs = [
        ("/tmp/docker-proxy", {4100, 4101}),
        ("docker-proxy", {4100, 4101}),
        ("/tmp/fake-gigatime", {4242}),
    ]
    for executable, pids in spoofs:
        def listeners(port: int, held=pids):
            if port == 8600:
                return set(held)
            return set()

        def describe(_pid, sudo, path=executable):
            assert sudo is False
            return {"command": f"{path} --port 8600", "executable": path}

        with pytest.raises(release.ReleaseError, match="left running"):
            release.install_release(
                "https://example.invalid/RBM.git",
                SHA_A,
                tmp_path / "empty",
                8611,
                listeners=listeners,
                runner=lambda *_args, **_kwargs: calls.append("git"),
                describe=describe,
                health=lambda: (200, "ok"),
                sudo_ok=lambda: False,
                container=lambda: None,
            )
    assert calls == []


def test_unknown_pid_is_not_the_gigatime_flash_container(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    calls = []
    signaled = []

    def listeners(port: int):
        if port == 8600:
            return {4100, 9999}
        return set()

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            health=lambda: (200, "ok"),
            container=_flash_container({4100, 4101}),
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
            health=lambda: (200, "ok"),
            container=_flash_container({4100, 4101}),
        )
    assert calls == []
    assert signaled == []


def test_gigatime_flash_baseline_comes_from_inspect_and_docker_top(monkeypatch):
    container_id = "b" * 64
    inspected = json.dumps([{
        "Id": container_id,
        "Name": "/gigatime-flash",
        "State": {"Status": "running", "Running": True, "Pid": 4101},
        "Config": {"Image": "registry.example/gigatime-flash:local"},
        "HostConfig": {
            "PortBindings": {
                "8600/tcp": [
                    {"HostIp": "0.0.0.0", "HostPort": "8600"},
                    {"HostIp": "::", "HostPort": "8600"},
                ]
            },
        },
        "NetworkSettings": {
            "IPAddress": "172.17.0.8",
            "Ports": {
                "8600/tcp": [
                    {"HostIp": "0.0.0.0", "HostPort": "8600"},
                    {"HostIp": "::", "HostPort": "8600"},
                ]
            },
        },
    }])
    top = "PID\n4101\n"
    ps = "4100 nginx -host-port 8600 -container-ip 172.17.0.8\n"

    def run(argv):
        if argv[:2] == ["docker", "inspect"]:
            return subprocess.CompletedProcess(argv, 0, inspected, "")
        if argv[:2] == ["docker", "top"]:
            return subprocess.CompletedProcess(argv, 0, top, "")
        if argv[:2] == ["ps", "-ax"]:
            return subprocess.CompletedProcess(argv, 0, ps, "")
        raise AssertionError(argv)

    monkeypatch.setattr(release, "_run_readonly", run)
    found = release.default_gigatime_container()
    assert found is not None
    assert found["id"] == container_id
    assert found["pids"] == {4101}
    assert 4100 not in found["pids"]

    def listeners(port: int):
        if port == 8600:
            return {4101}
        return set()

    snapshot = release.live_snapshot(
        listeners, lambda *_args: None, lambda: (200, "ok"), lambda: False,
        lambda: found,
    )
    assert snapshot["containerId"] == container_id
    assert snapshot["ports"] == (("0.0.0.0", 8600), ("::", 8600))
    assert snapshot["healthz"] == [200, "ok"]


def test_quiet_8600_still_needs_the_flash_baseline(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    calls = []
    signaled = []

    def listeners(_port: int):
        return set()

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            container=lambda: None,
            health=lambda: (200, "ok"),
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
            container=lambda: None,
            health=lambda: (200, "ok"),
        )
    assert calls == []
    assert signaled == []
    with pytest.raises(release.ReleaseError, match="healthz"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            container=_flash_container(set()),
            health=lambda: (500, "down"),
        )
    assert calls == []


def test_nginx_publish_args_are_not_a_container_pid(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    container_id = "c" * 64
    inspected = json.dumps([{
        "Id": container_id,
        "Name": "/gigatime-flash",
        "State": {"Status": "running", "Running": True, "Pid": 4101},
        "Config": {"Image": "gigatime-flash:local"},
        "HostConfig": {
            "PortBindings": {
                "8600/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8600"}],
            },
        },
        "NetworkSettings": {
            "IPAddress": "172.17.0.8",
            "Ports": {
                "8600/tcp": [{"HostIp": "0.0.0.0", "HostPort": "8600"}],
            },
        },
    }])
    top = "PID\n4101\n"
    ps = "9999 nginx -host-port 8600 -container-ip 172.17.0.8\n"

    def run(argv):
        if argv[:2] == ["docker", "inspect"]:
            return subprocess.CompletedProcess(argv, 0, inspected, "")
        if argv[:2] == ["docker", "top"]:
            return subprocess.CompletedProcess(argv, 0, top, "")
        if argv[:2] == ["ps", "-ax"]:
            return subprocess.CompletedProcess(argv, 0, ps, "")
        raise AssertionError(argv)

    monkeypatch.setattr(release, "_run_readonly", run)
    found = release.default_gigatime_container()
    assert found is not None
    assert 9999 not in found["pids"]
    assert found["pids"] == {4101}
    calls = []
    signaled = []

    def listeners(port: int):
        if port == 8600:
            return {9999}
        return set()

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            health=lambda: (200, "ok"),
            container=release.default_gigatime_container,
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
            health=lambda: (200, "ok"),
            container=release.default_gigatime_container,
        )
    assert calls == []
    assert signaled == []
    assert 9999 not in signaled


def test_reuseport_einval_does_not_leave_8611_free(monkeypatch, tmp_path):
    class Open:
        def setsockopt(self, level, option, value):
            if level == socket.SOL_SOCKET and option == socket.SO_REUSEPORT:
                raise OSError(errno.EINVAL, "Invalid argument")
            if level == socket.SOL_SOCKET and option == socket.SO_REUSEADDR and value == 0:
                self.exclusive = True

        def __init__(self):
            self.exclusive = False

        def bind(self, _address):
            return None

        def close(self):
            return None

    _quiet_socket_views(monkeypatch)
    monkeypatch.setattr(release.socket, "socket", lambda *_args, **_kwargs: Open())
    assert release.exclusive_bind_probe(8611) == "failed"
    assert release.default_listeners(8611) is None
    calls = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            container=_flash_container(set()),
            health=lambda: (200, "ok"),
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    signaled = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
            container=_flash_container(set()),
            health=lambda: (200, "ok"),
        )
    assert calls == []
    assert signaled == []


def _flash_inspect(container_id: str) -> str:
    return _inspect_flash(container_id, running=True)


def _proxy_command() -> str:
    return (
        "/usr/bin/docker-proxy -proto tcp -host-ip 0.0.0.0 "
        "-host-port 8600 -container-ip 172.17.0.8 -container-port 8600"
    )


def test_two_real_docker_proxies_keep_the_flash_baseline(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    container_id = "d" * 64
    inspected = _flash_inspect(container_id)

    def run(argv):
        if argv[:2] == ["docker", "inspect"]:
            return subprocess.CompletedProcess(argv, 0, inspected, "")
        if argv[:2] == ["docker", "top"]:
            return subprocess.CompletedProcess(argv, 0, "PID\n5150\n", "")
        raise AssertionError(argv)

    monkeypatch.setattr(release, "_run_readonly", run)

    def read_process(pid: int):
        proxies = {
            4100: ("/usr/bin/docker-proxy", "0.0.0.0"),
            4101: ("/usr/libexec/docker/docker-proxy", "::"),
        }
        if pid not in proxies:
            return None
        executable, host_ip = proxies[pid]
        return {
            "executable": executable,
            "command": (
                f"{executable} -proto tcp -host-ip {host_ip} -host-port 8600 "
                "-container-ip 172.17.0.8 -container-port 8600 -use-listen-fd"
            ),
            "listens": [("127.0.0.1", 9)],
            "sockets": [{"ip": host_ip, "port": 8600, "state": "LISTEN"}],
        }

    def listeners(port: int):
        if port == 8600:
            return {4100, 4101}
        return set()

    origin = tmp_path / "origin"
    first, second = make_repo(origin)
    dest = tmp_path / "trial"
    before = release.live_snapshot(
        listeners, lambda *_args: None, lambda: (200, "ok"), lambda: False,
        release.default_gigatime_container, read_process,
    )
    assert before["containerId"] == container_id
    assert ("0.0.0.0", 8600) in before["ports"]
    assert before["healthz"] == [200, "ok"]
    assert before["pids"] == (4100, 4101)
    release.install_release(
        str(origin), second, dest, 8611,
        listeners=listeners,
        health=lambda: (200, "ok"),
        container=release.default_gigatime_container,
        read_process=read_process,
    )
    after = release.live_snapshot(
        listeners, lambda *_args: None, lambda: (200, "ok"), lambda: False,
        release.default_gigatime_container, read_process,
    )
    assert after["containerId"] == before["containerId"]
    assert after["ports"] == before["ports"]
    assert after["healthz"] == before["healthz"]
    signaled = []
    release.rollback_release(
        dest, first, 8611,
        listeners=listeners,
        health=lambda: (200, "ok"),
        container=release.default_gigatime_container,
        read_process=read_process,
        kill=lambda pid, _sig: signaled.append(pid),
        spawn=lambda destination, port: signaled.append(("spawn", port)),
        identify=lambda _pid, _dest: False,
    )
    assert signaled == [("spawn", 8611)]
    assert 4100 not in signaled and 4101 not in signaled


def test_command_line_docker_proxy_does_not_impersonate_the_container(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    inspected = _flash_inspect("e" * 64)

    def run(argv):
        if argv[:2] == ["docker", "inspect"]:
            return subprocess.CompletedProcess(argv, 0, inspected, "")
        if argv[:2] == ["docker", "top"]:
            return subprocess.CompletedProcess(argv, 0, "PID\n5150\n", "")
        raise AssertionError(argv)

    monkeypatch.setattr(release, "_run_readonly", run)

    def read_process(_pid: int):
        return {"executable": "/usr/sbin/nginx", "command": _proxy_command()}

    def listeners(port: int):
        if port == 8600:
            return {9999}
        return set()

    calls = []
    signaled = []
    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git", SHA_A, tmp_path / "empty", 8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            health=lambda: (200, "ok"),
            container=release.default_gigatime_container,
            read_process=read_process,
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest, SHA_B, 8611,
            listeners=listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
            health=lambda: (200, "ok"),
            container=release.default_gigatime_container,
            read_process=read_process,
        )
    assert calls == []
    assert signaled == []


def test_existing_checkout_runs_no_git_before_the_live_gates(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    origin = tmp_path / "origin"
    _first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(str(origin), second, dest, 8611, listeners=free_listeners)
    calls = []

    def runner(args, **kwargs):
        calls.append(args)
        return subprocess.run(args, **kwargs)

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            str(origin), second, dest, 8611,
            listeners=free_listeners,
            runner=runner,
            container=lambda: None,
            health=lambda: (200, "ok"),
        )
    assert calls == []

    calls.clear()

    def unknown(port: int):
        if port == 8600:
            return {9999}
        return set()

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            str(origin), second, dest, 8611,
            listeners=unknown,
            runner=runner,
            container=_flash_container(set()),
            health=lambda: (200, "ok"),
            read_process=lambda _pid: {
                "executable": "/usr/sbin/nginx",
                "command": _proxy_command(),
            },
        )
    assert calls == []

    calls.clear()

    def probe_failed(port: int):
        if port == 8611:
            return None
        return set()

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            str(origin), second, dest, 8611,
            listeners=probe_failed,
            runner=runner,
            container=_flash_container(set()),
            health=lambda: (200, "ok"),
        )
    assert calls == []


def _published_8600_bindings() -> list[dict[str, str]]:
    return [
        {"HostIp": "0.0.0.0", "HostPort": "8600"},
        {"HostIp": "::", "HostPort": "8600"},
    ]


def _inspect_flash(
    container_id: str,
    *,
    running: bool,
    ip: str = "172.17.0.8",
    ports_live: bool = True,
) -> str:
    bindings = _published_8600_bindings()
    return json.dumps([{
        "Id": container_id,
        "Name": "/gigatime-flash",
        "State": {
            "Status": "running" if running else "exited",
            "Running": running,
            "Paused": False,
            "Restarting": False,
            "Pid": 5150 if running else 0,
        },
        "Config": {"Image": "gigatime-flash:local"},
        "HostConfig": {"PortBindings": {"8600/tcp": bindings}},
        "NetworkSettings": {
            "IPAddress": ip,
            "Ports": {"8600/tcp": bindings} if ports_live else None,
        },
    }])


def _stub_flash_docker(monkeypatch, inspected: str, *, top_ok: bool = True) -> None:
    def run(argv):
        if argv[:2] == ["docker", "inspect"]:
            return subprocess.CompletedProcess(argv, 0, inspected, "")
        if argv[:2] == ["docker", "top"]:
            if not top_ok:
                return subprocess.CompletedProcess(argv, 1, "", "not running")
            return subprocess.CompletedProcess(argv, 0, "PID\n5150\n", "")
        raise AssertionError(argv)

    monkeypatch.setattr(release, "_run_readonly", run)


def _proxy_listeners(port: int):
    if port == 8600:
        return {4100, 4101}
    return set()


def _proxy_reader(executable: str, container_ip: str, *, host_ips=("0.0.0.0", "::"), container_port: int = 8600, command: bool = True):
    def read_process(pid: int):
        if pid not in {4100, 4101}:
            return None
        host_ip = host_ips[0] if pid == 4100 else host_ips[1]
        info = {"executable": executable}
        if command:
            info["command"] = (
                f"{executable} -proto tcp -host-ip {host_ip} -host-port 8600 "
                f"-container-ip {container_ip} -container-port {container_port}"
            )
        return info

    return read_process


def _assert_gate_stops(tmp_path, monkeypatch, read_process) -> None:
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    calls = []
    signaled = []

    def runner(*_args, **_kwargs):
        calls.append("git")
        raise AssertionError("git ran")

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=_proxy_listeners,
            runner=runner,
            health=lambda: (200, "ok"),
            container=release.default_gigatime_container,
            read_process=read_process,
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    with pytest.raises(release.ReleaseError, match="left running"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=_proxy_listeners,
            runner=runner,
            kill=lambda pid, _sig: signaled.append(pid),
            spawn=lambda *_args, **_kwargs: signaled.append("spawn"),
            health=lambda: (200, "ok"),
            container=release.default_gigatime_container,
            read_process=read_process,
        )
    assert calls == []
    assert signaled == []
    assert release.read_marker(dest)["sha"] == SHA_A


def test_stopped_flash_does_not_adopt_another_docker_proxy(tmp_path, monkeypatch):
    _stub_flash_docker(
        monkeypatch,
        _inspect_flash("f" * 64, running=False, ip="172.17.0.8"),
        top_ok=False,
    )
    _assert_gate_stops(
        tmp_path,
        monkeypatch,
        _proxy_reader("/usr/bin/docker-proxy", "172.17.0.8"),
    )


@pytest.mark.parametrize(
    ("container_ip", "host_ips", "container_port"),
    [
        ("10.9.9.9", ("0.0.0.0", "::"), 8600),
        ("172.17.0.8", ("127.0.0.1", "127.0.0.1"), 8600),
        ("172.17.0.8", ("0.0.0.0", "::"), 8080),
    ],
)
def test_misbound_docker_proxy_stops_install_and_rollback(
    tmp_path, monkeypatch, container_ip, host_ips, container_port,
):
    _stub_flash_docker(monkeypatch, _inspect_flash("a1" * 32, running=True))
    _assert_gate_stops(
        tmp_path,
        monkeypatch,
        _proxy_reader(
            "/usr/bin/docker-proxy",
            container_ip,
            host_ips=host_ips,
            container_port=container_port,
        ),
    )


@pytest.mark.parametrize("executable", ["/opt/docker-proxy", "/var/lib/rbm/docker-proxy", "/usr/local/bin/docker-proxy"])
def test_disguised_docker_proxy_outside_tmp_stops_install_and_rollback(tmp_path, monkeypatch, executable):
    _stub_flash_docker(monkeypatch, _inspect_flash("b1" * 32, running=True))
    _assert_gate_stops(
        tmp_path,
        monkeypatch,
        _proxy_reader(executable, "172.17.0.8"),
    )


def test_proxy_filename_without_forwarding_endpoint_stops_install_and_rollback(tmp_path, monkeypatch):
    _stub_flash_docker(monkeypatch, _inspect_flash("c1" * 32, running=True))
    _assert_gate_stops(
        tmp_path,
        monkeypatch,
        _proxy_reader("/usr/bin/docker-proxy", "172.17.0.8", command=False),
    )


def test_proc_listen_table_keeps_only_this_pids_listen_socket():
    text = "\n".join([
        "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
        "   0: 00000000:2198 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1 0000000000000000 100 0 0 10 0",
        "   1: 0100007F:2198 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 99999 1 0000000000000000 100 0 0 10 0",
        "   2: 00000000:2198 0100007F:01BB 01 00000000:00000000 00:00000000 00000000     0        0 12345 1 0000000000000000 100 0 0 10 0",
    ])
    ipv6 = "\n".join([
        "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
        "   0: 00000000000000000000000000000000:2198 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 12345 1 0000000000000000 100 0 0 10 0",
    ])
    assert release._listen_sockets_in_table(text, {"12345"}) == {("0.0.0.0", 8600)}
    assert release._listen_sockets_in_table(ipv6, {"12345"}) == {("::", 8600)}


def test_proxy_command_without_its_listen_socket_stops_install_and_rollback(tmp_path, monkeypatch):
    _stub_flash_docker(monkeypatch, _inspect_flash("d1" * 32, running=True))
    _assert_gate_stops(
        tmp_path,
        monkeypatch,
        _proxy_reader("/usr/bin/docker-proxy", "172.17.0.8"),
    )


def _proxy_with_sockets(sockets_for):
    base = _proxy_reader("/usr/bin/docker-proxy", "172.17.0.8")

    def read_process(pid: int):
        info = base(pid)
        if not isinstance(info, dict):
            return None
        host_ip = "0.0.0.0" if pid == 4100 else "::"
        info["listens"] = [(host_ip, 8600)]
        info["sockets"] = sockets_for(pid, host_ip)
        return info

    return read_process


def test_swapped_listen_socket_stops_install_and_rollback(tmp_path, monkeypatch):
    _stub_flash_docker(monkeypatch, _inspect_flash("f1" * 32, running=True))

    def sockets_for(_pid: int, host_ip: str):
        other = "::" if host_ip == "0.0.0.0" else "0.0.0.0"
        return [{"ip": other, "port": 8600, "state": "LISTEN"}]

    _assert_gate_stops(tmp_path, monkeypatch, _proxy_with_sockets(sockets_for))


def test_non_listen_socket_stops_install_and_rollback(tmp_path, monkeypatch):
    _stub_flash_docker(monkeypatch, _inspect_flash("a2" * 32, running=True))

    def sockets_for(_pid: int, host_ip: str):
        return [{"ip": host_ip, "port": 8600, "state": "ESTABLISHED"}]

    _assert_gate_stops(tmp_path, monkeypatch, _proxy_with_sockets(sockets_for))


def test_unreadable_proxy_pid_stops_install_and_rollback(tmp_path, monkeypatch):
    _stub_flash_docker(monkeypatch, _inspect_flash("f2" * 32, running=True))

    def read_process(_pid: int):
        raise OSError(errno.EACCES, "Permission denied")

    _assert_gate_stops(tmp_path, monkeypatch, read_process)


def test_missing_proxy_identity_stops_install_and_rollback(tmp_path, monkeypatch):
    _stub_flash_docker(monkeypatch, _inspect_flash("a3" * 32, running=True))
    _assert_gate_stops(tmp_path, monkeypatch, lambda _pid: None)


def test_empty_listen_sockets_stop_install_and_rollback(tmp_path, monkeypatch):
    _stub_flash_docker(monkeypatch, _inspect_flash("b3" * 32, running=True))

    def read_process(pid: int):
        info = _proxy_reader("/usr/bin/docker-proxy", "172.17.0.8")(pid)
        if not isinstance(info, dict):
            return None
        info["listens"] = []
        return info

    _assert_gate_stops(tmp_path, monkeypatch, read_process)


def test_listen_socket_that_disagrees_with_the_proxy_stops_install_and_rollback(tmp_path, monkeypatch):
    _stub_flash_docker(monkeypatch, _inspect_flash("e1" * 32, running=True))

    def read_process(pid: int):
        info = _proxy_reader("/usr/bin/docker-proxy", "172.17.0.8")(pid)
        if not isinstance(info, dict):
            return None
        info["listens"] = [("127.0.0.1", 8600)]
        return info

    _assert_gate_stops(tmp_path, monkeypatch, read_process)


_SS_HELP_WITHOUT_BOUND_INACTIVE = "Usage: ss [ OPTIONS ]\n\t-t, --tcp          display TCP sockets\n"
_SS_REJECTS_BOUND_INACTIVE = "ss: invalid option -- 'B'\n"
_SS_8600_LISTENER = 'LISTEN 0 128 127.0.0.1:8600 0.0.0.0:* users:(("gigatime-server",pid=50,fd=3))\n'
_SS_8602_LISTENER = 'LISTEN 0 128 127.0.0.1:8602 0.0.0.0:* users:(("other",pid=77,fd=3))\n'


class _ExclusiveProbe:
    """Stand-in socket. A plain bind succeeds; an exclusive bind follows modes."""

    live: list["_ExclusiveProbe"] = []
    modes: dict[int, str] = {}

    def __init__(self, *_args, **_kwargs):
        self.closed = False
        self.reuseaddr = None
        _ExclusiveProbe.live.append(self)

    def setsockopt(self, _level, option, value):
        if option == socket.SO_REUSEADDR:
            self.reuseaddr = value

    def bind(self, address):
        if self.reuseaddr != 0:
            return
        mode = _ExclusiveProbe.modes.get(address[1], "free")
        if mode == "held":
            raise OSError(errno.EADDRINUSE, "Address already in use")
        if mode == "failed":
            raise OSError(errno.ENOBUFS, "No buffer space available")

    def close(self):
        self.closed = True


def _assert_exclusive_probes_closed() -> None:
    assert _ExclusiveProbe.live
    assert all(probe.closed for probe in _ExclusiveProbe.live)


def _rejecting_ss(
    monkeypatch,
    *,
    lines: str,
    bound_rc: int = 255,
    bound_stderr: str = _SS_REJECTS_BOUND_INACTIVE,
    bound_stdout: str = "",
    help_text: str = _SS_HELP_WITHOUT_BOUND_INACTIVE,
    listen_rc: int = 0,
    listen_stderr: str = "",
    modes: dict[int, str] | None = None,
) -> list[list[str]]:
    _ExclusiveProbe.live = []
    _ExclusiveProbe.modes = dict(modes or {})
    issued: list[list[str]] = []
    monkeypatch.setattr(release.socket, "socket", _ExclusiveProbe)
    monkeypatch.setattr(release.os, "geteuid", lambda: 1000)
    monkeypatch.setattr(release, "sockets_bound_by_this_process", lambda _port: set())
    monkeypatch.setattr(release, "linux_tcp_occupancy", lambda _port: (False, set()))
    monkeypatch.setattr(release, "lsof_tcp_pids", lambda _port: set())
    monkeypatch.setattr(release, "_lsof_tcp_pids", lambda _port, _argv: set())
    monkeypatch.setattr(release.os, "kill", _refuse_signal)

    def run(argv):
        issued.append(list(argv))
        if argv == ["sudo", "-n", "true"]:
            return subprocess.CompletedProcess(argv, 0, "", "")
        if argv[-1] == "--help":
            return subprocess.CompletedProcess(argv, 0, help_text, "")
        if _ss_query_covers_bound_inactive(argv):
            return subprocess.CompletedProcess(argv, bound_rc, bound_stdout, bound_stderr)
        if "ss" in argv:
            return subprocess.CompletedProcess(argv, listen_rc, lines, listen_stderr)
        raise AssertionError(argv)

    monkeypatch.setattr(release, "_run_readonly", run)
    return issued


def _flash_snapshot():
    container = _flash_container({50})
    health = lambda: (200, "ok")

    def take():
        return release.live_snapshot(
            release.default_listeners,
            _gigatime_describe,
            health,
            lambda: True,
            container,
        )

    return container, health, take


def test_docs_describe_the_bound_inactive_fallback():
    text = (ROOT / "docs" / "SYNTHETIC_TRIAL.md").read_text(encoding="utf-8")
    assert "ss 不认识 bound-inactive 时，替代证据是成功的监听查询加上一次成功且随即释放的独占 bind。" in text
    assert "单独的 `ss -tanp` 可以证明" not in text
    assert "ss -tanp 可以证明 `8611` 空闲" not in text


def test_listening_8602_survives_install_and_rollback_when_ss_rejects_bound_inactive(tmp_path, monkeypatch):
    _rejecting_ss(monkeypatch, lines=_SS_8600_LISTENER + _SS_8602_LISTENER)
    assert release.privileged_ss_tcp(8602) == {77}
    container, health, snapshot = _flash_snapshot()
    before = snapshot()
    assert before["port8602"] == (77,)
    origin = tmp_path / "origin"
    first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(
        str(origin),
        second,
        dest,
        8611,
        listeners=release.default_listeners,
        describe=_gigatime_describe,
        health=health,
        container=container,
    )
    _assert_exclusive_probes_closed()
    assert snapshot() == before
    spawned = []
    release.rollback_release(
        dest,
        first,
        8611,
        listeners=release.default_listeners,
        describe=_gigatime_describe,
        health=health,
        container=container,
        kill=lambda pid, _sig: (_ for _ in ()).throw(AssertionError(pid)),
        spawn=lambda _dest, port: spawned.append(port),
        identify=lambda _pid, _dest: False,
    )
    assert spawned == [8611]
    assert snapshot() == before
    assert 77 not in spawned


def test_rejected_bound_inactive_and_a_released_exclusive_bind_leave_8602_free(tmp_path, monkeypatch):
    issued = _rejecting_ss(
        monkeypatch,
        lines=_SS_8600_LISTENER,
        bound_stdout='UNCONN 0 0 127.0.0.1:8602 0.0.0.0:* users:(("python",pid=999,fd=4))\n',
    )
    assert release.privileged_ss_tcp(8602) == set()
    assert release.privileged_ss_tcp(8611) == set()
    assert any(_ss_query_covers_bound_inactive(argv) for argv in issued)
    _assert_exclusive_probes_closed()
    container, health, snapshot = _flash_snapshot()
    before = snapshot()
    assert before["port8602"] == ()
    origin = tmp_path / "origin"
    first, second = make_repo(origin)
    dest = tmp_path / "trial"
    release.install_release(
        str(origin),
        second,
        dest,
        8611,
        listeners=release.default_listeners,
        describe=_gigatime_describe,
        health=health,
        container=container,
    )
    assert dest.is_dir()
    assert snapshot() == before
    spawned = []
    release.rollback_release(
        dest,
        first,
        8611,
        listeners=release.default_listeners,
        describe=_gigatime_describe,
        health=health,
        container=container,
        kill=lambda pid, _sig: (_ for _ in ()).throw(AssertionError(pid)),
        spawn=lambda _dest, port: spawned.append(port),
    )
    assert spawned == [8611]
    assert snapshot() == before


def test_held_8611_stays_occupied_when_ss_rejects_bound_inactive(tmp_path, monkeypatch):
    _rejecting_ss(monkeypatch, lines=_SS_8600_LISTENER, modes={8611: "held"})
    assert release.privileged_ss_tcp(8602) == set()
    assert release.privileged_ss_tcp(8611) is None
    assert release.default_listeners(8611) is None
    _assert_exclusive_probes_closed()
    calls = []
    container, health, _snapshot = _flash_snapshot()
    with pytest.raises(release.ReleaseError, match="required port") as caught:
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            describe=_gigatime_describe,
            health=health,
            container=container,
        )
    assert "8602" not in str(caught.value)
    assert calls == []
    assert not (tmp_path / "empty").exists()


@pytest.mark.parametrize(
    "failure",
    ["listen", "supported-option", "bind"],
)
def test_ss_probe_failure_stops_before_git_without_a_signal(tmp_path, monkeypatch, failure):
    if failure == "listen":
        _rejecting_ss(
            monkeypatch,
            lines="",
            listen_rc=255,
            listen_stderr="ss: netlink receive error\n",
        )
    elif failure == "supported-option":
        _rejecting_ss(
            monkeypatch,
            lines=_SS_8600_LISTENER,
            bound_rc=255,
            bound_stderr="ss: netlink receive error\n",
            help_text="Usage: ss [ OPTIONS ]\n\t-B, --bound-inactive\n",
        )
    else:
        _rejecting_ss(monkeypatch, lines=_SS_8600_LISTENER, modes={8602: "failed"})
    assert release.privileged_ss_tcp(8602) is None
    calls = []
    container, health, _snapshot = _flash_snapshot()
    with pytest.raises(release.ReleaseError, match="cannot tell whether 8602"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            describe=_gigatime_describe,
            health=health,
            container=container,
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    spawned = []
    with pytest.raises(release.ReleaseError, match="cannot tell whether 8602"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            describe=_gigatime_describe,
            health=health,
            container=container,
            kill=lambda pid, _sig: spawned.append(pid),
            spawn=lambda *_args, **_kwargs: spawned.append("spawn"),
        )
    assert calls == []
    assert spawned == []
    assert not (tmp_path / "empty").exists()
    assert release.read_marker(dest)["sha"] == SHA_A


def test_supported_bound_inactive_failure_with_listener_stops_before_git(tmp_path, monkeypatch):
    _rejecting_ss(
        monkeypatch,
        lines=_SS_8600_LISTENER + _SS_8602_LISTENER,
        bound_rc=255,
        bound_stderr="ss: netlink receive error\n",
        help_text="Usage: ss [ OPTIONS ]\n\t-B, --bound-inactive\n",
    )
    assert release.privileged_ss_tcp(8602) is None
    calls = []
    container, health, _snapshot = _flash_snapshot()
    with pytest.raises(release.ReleaseError, match="cannot tell whether 8602"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            describe=_gigatime_describe,
            health=health,
            container=container,
        )
    dest = tmp_path / "release"
    dest.mkdir()
    release.write_marker(dest, SHA_A, 8611)
    spawned = []
    with pytest.raises(release.ReleaseError, match="cannot tell whether 8602"):
        release.rollback_release(
            dest,
            SHA_B,
            8611,
            listeners=release.default_listeners,
            runner=lambda *_args, **_kwargs: calls.append("git"),
            describe=_gigatime_describe,
            health=health,
            container=container,
            kill=lambda pid, _sig: spawned.append(pid),
            spawn=lambda *_args, **_kwargs: spawned.append("spawn"),
        )
    assert calls == []
    assert spawned == []
    assert not (tmp_path / "empty").exists()
    assert release.read_marker(dest)["sha"] == SHA_A


def test_a_supported_empty_bound_inactive_query_is_still_required(monkeypatch):
    issued = _rejecting_ss(
        monkeypatch,
        lines="",
        bound_rc=0,
        bound_stderr="",
        modes={8611: "failed"},
    )
    assert release.privileged_ss_tcp(8611) == set()
    assert any(_ss_query_covers_bound_inactive(argv) for argv in issued)
    assert _ExclusiveProbe.live == []


def test_plain_bind_does_not_free_8611_when_ss_rejects_bound_inactive(monkeypatch):
    _rejecting_ss(monkeypatch, lines="", modes={8611: "held"})
    assert release.linux_tcp_occupancy(8611) == (False, set())
    assert release.lsof_tcp_pids(8611) == set()
    assert release.privileged_ss_tcp(8611) is None
    assert release.default_listeners(8611) is None


def test_rejected_option_is_not_unsupported_when_help_lists_bound_inactive(monkeypatch):
    _rejecting_ss(
        monkeypatch,
        lines="",
        help_text="Usage: ss [ OPTIONS ]\n\t-B, --bound-inactive\n",
    )
    assert release.privileged_ss_tcp(8611) is None


def _machine_flash_inspect(
    *,
    name: str = "/gigatime-flash",
    image: str = "gigatime-flash:local",
    container_port: str = "8600",
    host_port: str = "8600",
    host_ip: str = "",
    live_bindings: list[dict[str, str]] | None = None,
    configured_bindings: list[dict[str, str]] | None = None,
    extra_ports: dict | None = None,
) -> str:
    """Running gigatime-flash as inspected on the host. Nothing is signalled."""
    if live_bindings is None:
        live_bindings = [
            {"HostIp": "0.0.0.0", "HostPort": host_port},
            {"HostIp": "::", "HostPort": host_port},
        ]
    published = configured_bindings or [{"HostIp": host_ip, "HostPort": host_port}]

    def table(bindings):
        ports = {
            f"{container_port}/tcp": bindings,
            "6006/tcp": None,
            "8888/tcp": None,
        }
        if extra_ports:
            ports.update(extra_ports)
        return ports

    return json.dumps([{
        "Id": "9ad62dd060d4" + ("a" * 52),
        "Name": name,
        "State": {
            "Status": "running",
            "Running": True,
            "Paused": False,
            "Restarting": False,
            "Pid": 5150,
            "Health": None,
        },
        "Config": {"Image": image},
        "HostConfig": {"PortBindings": table(published)},
        "NetworkSettings": {
            "IPAddress": "172.19.0.2",
            "Ports": table(live_bindings),
        },
    }])


def _stub_machine_flash(monkeypatch, inspected: str) -> None:
    def run(argv):
        if argv[:2] == ["docker", "inspect"]:
            assert argv[2:] == ["gigatime-flash"]
            return subprocess.CompletedProcess(argv, 0, inspected, "")
        if argv[:2] == ["docker", "top"]:
            return subprocess.CompletedProcess(argv, 0, "PID\n5150\n", "")
        raise AssertionError(argv)

    monkeypatch.setattr(release, "_run_readonly", run)


def _dual_stack_proxy(pid: int):
    proxies = {
        4100: ("/usr/bin/docker-proxy", "0.0.0.0"),
        4101: ("/usr/libexec/docker/docker-proxy", "::"),
    }
    if pid not in proxies:
        return None
    executable, host_ip = proxies[pid]
    return {
        "executable": executable,
        "command": (
            f"{executable} -proto tcp -host-ip {host_ip} -host-port 8600 "
            "-container-ip 172.19.0.2 -container-port 8600"
        ),
        "sockets": [{"ip": host_ip, "port": 8600, "state": "LISTEN"}],
    }


def _both_stack_listeners(port: int):
    if port == 8600:
        return {4100, 4101}
    return set()


def test_empty_host_ip_dual_stack_confirms_running_flash(monkeypatch):
    _stub_machine_flash(monkeypatch, _machine_flash_inspect())
    found = release.default_gigatime_container()
    assert found is not None
    assert found["id"].startswith("9ad62dd060d4")
    assert found["name"] == "gigatime-flash"
    assert found["image"] == "gigatime-flash:local"
    assert found["endpoint"] == {"ip": "172.19.0.2", "port": 8600}
    assert found["ports"] == (("0.0.0.0", 8600), ("::", 8600))
    assert all(host != "" for host, _port in found["ports"])
    snapshot = release.live_snapshot(
        _both_stack_listeners,
        lambda *_args: None,
        lambda: (200, "ok"),
        lambda: False,
        release.default_gigatime_container,
        _dual_stack_proxy,
    )
    assert snapshot["containerId"].startswith("9ad62dd060d4")
    assert snapshot["ports"] == (("0.0.0.0", 8600), ("::", 8600))
    assert snapshot["pids"] == (4100, 4101)
    assert snapshot["healthz"] == [200, "ok"]


def _install_stops_before_git(tmp_path, monkeypatch, *, health, inspected: str) -> None:
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    _stub_machine_flash(monkeypatch, inspected)
    calls = []

    def runner(*_args, **_kwargs):
        calls.append("git")
        raise AssertionError("git ran")

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=free_listeners,
            runner=runner,
            health=health,
            container=release.default_gigatime_container,
        )
    assert calls == []
    assert not (tmp_path / "empty").exists()


@pytest.mark.parametrize(
    ("name", "image"),
    [("/other-service", "gigatime-flash:local"), ("/gigatime-flash", "nginx:latest")],
)
def test_wrong_flash_name_or_image_stops_before_git(tmp_path, monkeypatch, name, image):
    _install_stops_before_git(
        tmp_path,
        monkeypatch,
        health=lambda: (200, "ok"),
        inspected=_machine_flash_inspect(name=name, image=image),
    )


@pytest.mark.parametrize(
    ("container_port", "host_port"),
    [("8600", "8601"), ("8080", "8600")],
)
def test_wrong_8600_publish_stops_before_git(tmp_path, monkeypatch, container_port, host_port):
    _install_stops_before_git(
        tmp_path,
        monkeypatch,
        health=lambda: (200, "ok"),
        inspected=_machine_flash_inspect(container_port=container_port, host_port=host_port),
    )


def test_healthz_other_than_200_stops_before_git(tmp_path, monkeypatch):
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    _stub_machine_flash(monkeypatch, _machine_flash_inspect())
    calls = []

    def runner(*_args, **_kwargs):
        calls.append("git")
        raise AssertionError("git ran")

    with pytest.raises(release.ReleaseError, match="healthz"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=_both_stack_listeners,
            runner=runner,
            health=lambda: (500, "down"),
            container=release.default_gigatime_container,
            read_process=_dual_stack_proxy,
        )
    assert calls == []
    assert not (tmp_path / "empty").exists()


def test_empty_host_ip_without_ipv6_stops_before_git(tmp_path, monkeypatch):
    _install_stops_before_git(
        tmp_path,
        monkeypatch,
        health=lambda: (200, "ok"),
        inspected=_machine_flash_inspect(live_bindings=[
            {"HostIp": "0.0.0.0", "HostPort": "8600"},
        ]),
    )


def _dual_stack_bindings() -> list[dict[str, str]]:
    return [
        {"HostIp": "0.0.0.0", "HostPort": "8600"},
        {"HostIp": "::", "HostPort": "8600"},
    ]


def _assert_publish_tables_rejected(inspected: str, *, configured: bool = True, live: bool = True) -> None:
    payload = json.loads(inspected)[0]
    if configured:
        assert release._published_8600(payload["HostConfig"]["PortBindings"]) is None
    if live:
        assert release._published_8600(payload["NetworkSettings"]["Ports"]) is None
    assert release.default_gigatime_container() is None


def _install_with_both_listeners_stops_before_git(tmp_path, monkeypatch, inspected: str) -> None:
    monkeypatch.setattr(release.os, "kill", _refuse_signal)
    calls = []

    def runner(*_args, **_kwargs):
        calls.append("git")
        raise AssertionError("git ran")

    with pytest.raises(release.ReleaseError, match="left running"):
        release.install_release(
            "https://example.invalid/RBM.git",
            SHA_A,
            tmp_path / "empty",
            8611,
            listeners=_both_stack_listeners,
            runner=runner,
            health=lambda: (200, "ok"),
            container=release.default_gigatime_container,
            read_process=_dual_stack_proxy,
        )
    assert calls == []
    assert not (tmp_path / "empty").exists()


def test_extra_published_host_port_stops_before_git(tmp_path, monkeypatch):
    inspected = _machine_flash_inspect(live_bindings=[
        *_dual_stack_bindings(),
        {"HostIp": "127.0.0.1", "HostPort": "8601"},
    ])
    _stub_machine_flash(monkeypatch, inspected)
    _assert_publish_tables_rejected(inspected, configured=False, live=True)
    _install_with_both_listeners_stops_before_git(tmp_path, monkeypatch, inspected)


def test_expanded_dual_stack_without_listeners_stops_before_git(tmp_path, monkeypatch):
    _install_stops_before_git(
        tmp_path,
        monkeypatch,
        health=lambda: (200, "ok"),
        inspected=_machine_flash_inspect(),
    )


def test_null_on_non_numeric_port_stops_before_git(tmp_path, monkeypatch):
    inspected = _machine_flash_inspect(extra_ports={"bad/tcp": None})
    _stub_machine_flash(monkeypatch, inspected)
    _assert_publish_tables_rejected(inspected)
    _install_with_both_listeners_stops_before_git(tmp_path, monkeypatch, inspected)


def test_explicit_dual_stack_plus_another_host_port_stops_before_git(tmp_path, monkeypatch):
    bindings = [
        *_dual_stack_bindings(),
        {"HostIp": "127.0.0.1", "HostPort": "8601"},
    ]
    inspected = _machine_flash_inspect(configured_bindings=bindings, live_bindings=bindings)
    _stub_machine_flash(monkeypatch, inspected)
    _assert_publish_tables_rejected(inspected)
    _install_with_both_listeners_stops_before_git(tmp_path, monkeypatch, inspected)


def test_published_udp_beside_dual_stack_stops_before_git(tmp_path, monkeypatch):
    inspected = _machine_flash_inspect(extra_ports={
        "8601/udp": [{"HostIp": "127.0.0.1", "HostPort": "8601"}],
    })
    _stub_machine_flash(monkeypatch, inspected)
    _assert_publish_tables_rejected(inspected)
    _install_with_both_listeners_stops_before_git(tmp_path, monkeypatch, inspected)

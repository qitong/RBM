#!/usr/bin/env python3
"""Install or roll back the synthetic trial from a fixed git SHA.

The process and compose project name are rbm-synthetic-trial. The existing
gigatime-flash container is the 8600 baseline even when nothing is listening
there, except an empty HostIp expanded to 0.0.0.0 and ::. Those two
listeners both have to be present. The baseline is its container id, the
published mapping for 8600, and a 200 /healthz.
Install and rollback compare those three before and after, and all three
must stay the same. They do not signal, restart, or change that container.
Listener pids inside the container may come from docker top. A host
docker-proxy does not have to appear there or in State.Pid. It counts only
when the container is running and /healthz is 200, the executable is an
installed docker-proxy, the command names this container's address, and the
process has a listening socket on that same host address. A stopped container can still
show the same id and PortBindings; another listener on 8600 is not its
proxy. A copy named docker-proxy in any other directory is not the
installed proxy. A command line by itself is not an executable. Install
reads those facts before it runs git. An unknown pid is not that identity.
If the baseline is missing, or /healthz is not 200, the command exits and
does not signal anything. Port 8602 stays frozen with no listener: the command
does not start it and does not signal it. The requested port must be free,
including a socket that is bound but not yet listening. ss -tanp alone
cannot show that. The port is free only when every exclusive bind probe
succeeds and the probe socket is closed immediately, and a privileged ss
query that includes bound inactive sockets is empty. When ss does not
recognize bound-inactive, the rejected query is not an empty result. The
alternative evidence is a successful listening query plus one exclusive
bind that succeeds and is released immediately. A failure while
creating a socket, binding, setting permissions, or releasing the probe
means the port was not shown to be free. The command then exits and does
not spawn or signal any process. A non-empty directory that is not this
release is refused. Rollback only signals this trial's own pid. Nothing
here talks to a remote host.
"""

from __future__ import annotations

import argparse
import errno
import hashlib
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
EXTERNAL_PORTS = (8600, 8602)
GIGATIME_PORT = 8600
FROZEN_PORT = 8602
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


def external_ports(target: int) -> list[int]:
    """Live ports other processes may hold. The trial port is never included."""
    ports: list[int] = []
    for port in EXTERNAL_PORTS:
        if port != target and port not in ports:
            ports.append(port)
    return ports


def required_ports(target: int) -> list[int]:
    """Only the requested trial port must be free."""
    return [target]


def assert_trial_port_allowed(port: int) -> None:
    if port != 8611:
        raise ReleaseError("trial port must be 8611")


def _run_readonly(argv: list[str]) -> subprocess.CompletedProcess[str] | None:
    try:
        return subprocess.run(argv, capture_output=True, text=True, check=False)
    except OSError:
        return None


def default_sudo_ok() -> bool:
    """True only when sudo can run without a password and without a prompt."""
    result = _run_readonly(["sudo", "-n", "true"])
    return result is not None and result.returncode == 0


def default_describe(pid: int, sudo: bool) -> dict | None:
    """Read a process command and executable. Never signals the process."""
    prefix = ["sudo", "-n"] if sudo else []
    ps = _run_readonly([*prefix, "ps", "-p", str(pid), "-o", "command="])
    command = None
    if ps is not None and ps.returncode == 0:
        command = ps.stdout.strip() or None
    listed = _run_readonly([*prefix, "lsof", "-a", "-p", str(pid), "-d", "txt", "-Fn"])
    executable = None
    if listed is not None and listed.returncode == 0:
        for line in listed.stdout.splitlines():
            if line.startswith("n") and line[1:]:
                executable = line[1:]
                break
    if command is None and executable is None:
        return None
    return {"command": command, "executable": executable}


def default_healthz() -> tuple[int, str] | None:
    """GET http://127.0.0.1:8600/healthz. Read-only; nothing is written."""
    try:
        sock = socket.create_connection(("127.0.0.1", GIGATIME_PORT), timeout=2)
    except OSError:
        return None
    try:
        sock.sendall(
            b"GET /healthz HTTP/1.1\r\nHost: 127.0.0.1:8600\r\nConnection: close\r\n\r\n"
        )
        chunks: list[bytes] = []
        while True:
            block = sock.recv(8192)
            if not block:
                break
            chunks.append(block)
    except OSError:
        return None
    finally:
        sock.close()
    head, separator, body = b"".join(chunks).partition(b"\r\n\r\n")
    if separator != b"\r\n\r\n":
        return None
    status_line = head.split(b"\r\n", 1)[0].decode("latin1", errors="replace")
    parts = status_line.split()
    if len(parts) < 2 or not parts[1].isdigit():
        return None
    return int(parts[1]), body.decode("utf-8", errors="replace")


def _image_name(image: str) -> str:
    without_digest = image.split("@", 1)[0]
    basename = without_digest.rsplit("/", 1)[-1]
    return basename.split(":", 1)[0]


def _port_mapping(record: dict) -> tuple[tuple[str, int], ...] | None:
    raw = record.get("ports")
    if not isinstance(raw, (list, tuple)):
        return None
    mapping: list[tuple[str, int]] = []
    for item in raw:
        if not isinstance(item, (list, tuple)) or len(item) != 2:
            return None
        host, port = item
        if not isinstance(host, str) or isinstance(port, bool) or not isinstance(port, int):
            return None
        mapping.append((host, port))
    return tuple(sorted(mapping))


def _known_pids(record: dict) -> set[int] | None:
    raw = record.get("pids")
    if not isinstance(raw, (set, frozenset, list, tuple)):
        return None
    pids: set[int] = set()
    for pid in raw:
        if isinstance(pid, bool) or not isinstance(pid, int):
            return None
        pids.add(pid)
    return pids


def default_process_identity(pid: int) -> dict | None:
    """Read /proc for an executable and command. Never signals the process."""
    try:
        executable = os.readlink(f"/proc/{pid}/exe")
        raw = Path(f"/proc/{pid}/cmdline").read_bytes()
    except OSError:
        return None
    command = raw.replace(b"\x00", b" ").decode("utf-8", "replace").strip()
    return {
        "executable": executable,
        "command": command,
        "sockets": _process_tcp_sockets(pid),
    }


# Installed locations of the Docker userland proxy. A basename match is not
# one of these paths, including a copy outside temporary directories.
TRUSTED_DOCKER_PROXY_PATHS = frozenset({
    "/usr/bin/docker-proxy",
    "/usr/libexec/docker/docker-proxy",
    "/usr/lib/docker/docker-proxy",
})
_PROXY_VALUE_FLAGS = {
    "-proto": "proto",
    "--proto": "proto",
    "-host-ip": "host_ip",
    "--host-ip": "host_ip",
    "-host-port": "host_port",
    "--host-port": "host_port",
    "-container-ip": "container_ip",
    "--container-ip": "container_ip",
    "-container-port": "container_port",
    "--container-port": "container_port",
}
_PROXY_BOOL_FLAGS = frozenset({"-use-listen-fd", "--use-listen-fd"})


def _is_ip_address(value) -> bool:
    if not isinstance(value, str) or value == "" or any(char.isspace() for char in value):
        return False
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            socket.inet_pton(family, value)
        except OSError:
            continue
        else:
            return True
    return False


def _state_running(state: dict) -> bool:
    """True only for a container Docker reports as running. Nothing is signalled."""
    if state.get("Running") is not True:
        return False
    if state.get("Paused") is True or state.get("Restarting") is True or state.get("Dead") is True:
        return False
    status = state.get("Status")
    if status is not None and status != "running":
        return False
    pid = state.get("Pid")
    return isinstance(pid, int) and not isinstance(pid, bool) and pid > 0


def _trusted_proxy_executable(executable) -> bool:
    """True when /proc/<pid>/exe is an installed docker-proxy binary.

    The command line is not an executable. A relative path, a temporary
    path, or another directory whose file is named docker-proxy is not the
    installed proxy.
    """
    if not isinstance(executable, str) or executable == "" or "\x00" in executable:
        return False
    if executable != executable.strip():
        return False
    raw = Path(executable)
    if not raw.is_absolute() or ".." in raw.parts:
        return False
    if any(part in {"tmp", "temp"} for part in raw.parts):
        return False
    try:
        resolved = raw.resolve()
    except OSError:
        return False
    if ".." in resolved.parts or any(part in {"tmp", "temp"} for part in resolved.parts):
        return False
    return resolved.as_posix() in TRUSTED_DOCKER_PROXY_PATHS


def _parse_proxy_command(command) -> dict | None:
    """Host and container addresses from a docker-proxy command. Nothing is signalled."""
    if not isinstance(command, str) or command.strip() == "":
        return None
    try:
        argv = shlex.split(command)
    except ValueError:
        return None
    if not argv:
        return None
    index = 0 if argv[0].startswith("-") else 1
    flags: dict[str, str] = {}
    while index < len(argv):
        token = argv[index]
        if token in _PROXY_BOOL_FLAGS:
            index += 1
            continue
        name = _PROXY_VALUE_FLAGS.get(token)
        if name is None or name in flags or index + 1 >= len(argv):
            return None
        flags[name] = argv[index + 1]
        index += 2
    if flags.get("proto") != "tcp":
        return None
    host_port = flags.get("host_port")
    container_port = flags.get("container_port")
    host_ip = flags.get("host_ip")
    container_ip = flags.get("container_ip")
    if (
        not isinstance(host_port, str)
        or not host_port.isdigit()
        or not isinstance(container_port, str)
        or not container_port.isdigit()
        or not _is_ip_address(host_ip)
        or not _is_ip_address(container_ip)
    ):
        return None
    host_port_number = int(host_port)
    container_port_number = int(container_port)
    if not 1 <= host_port_number <= 65535 or not 1 <= container_port_number <= 65535:
        return None
    return {
        "host_ip": host_ip,
        "host_port": host_port_number,
        "container_ip": container_ip,
        "container_port": container_port_number,
    }


def _normalize_ip(value) -> str | None:
    if not _is_ip_address(value):
        return None
    for family in (socket.AF_INET, socket.AF_INET6):
        try:
            packed = socket.inet_pton(family, value)
        except OSError:
            continue
        return socket.inet_ntop(family, packed)
    return None


def _decode_proc_local(local: str) -> tuple[str, int] | None:
    """Decode one /proc/net/tcp local_address. Nothing is signalled."""
    ip_hex, separator, port_hex = local.partition(":")
    if separator != ":" or ip_hex == "" or port_hex == "":
        return None
    try:
        port = int(port_hex, 16)
    except ValueError:
        return None
    if not 1 <= port <= 65535:
        return None
    try:
        if len(ip_hex) == 8:
            raw = bytes.fromhex(ip_hex)[::-1]
            family = socket.AF_INET
        elif len(ip_hex) == 32:
            raw = b"".join(bytes.fromhex(ip_hex[index:index + 8])[::-1] for index in range(0, 32, 8))
            family = socket.AF_INET6
        else:
            return None
        address = socket.inet_ntop(family, raw)
    except (OSError, ValueError):
        return None
    return address, port


_TCP_STATES = {
    "01": "ESTABLISHED",
    "02": "SYN_SENT",
    "03": "SYN_RECV",
    "04": "FIN_WAIT1",
    "05": "FIN_WAIT2",
    "06": "TIME_WAIT",
    "07": "CLOSE",
    "08": "CLOSE_WAIT",
    "09": "LAST_ACK",
    "0A": "LISTEN",
    "0B": "CLOSING",
}


def _tcp_socket_records(text: str, inodes: set[str]) -> list[dict[str, object]]:
    """Local address, port, and TCP state for sockets this pid holds.

    LISTEN is state 0A. A connected socket on the same port is not a listener.
    Nothing is signalled.
    """
    found: list[dict[str, object]] = []
    for line in text.splitlines():
        fields = line.split()
        if len(fields) < 10 or not fields[0].endswith(":"):
            continue
        if fields[9] not in inodes:
            continue
        decoded = _decode_proc_local(fields[1])
        if decoded is None:
            continue
        state = _TCP_STATES.get(fields[3].upper(), fields[3].upper())
        address, port = decoded
        found.append({"ip": address, "port": port, "state": state})
    return found


def _listen_sockets_in_table(text: str, inodes: set[str]) -> set[tuple[str, int]]:
    """LISTEN sockets in one tcp table whose inode this pid holds."""
    return {
        (record["ip"], record["port"])
        for record in _tcp_socket_records(text, inodes)
        if record["state"] == "LISTEN"
    }


def _process_tcp_sockets(pid: int) -> list[dict[str, object]]:
    """Sockets this pid holds, including ones that are not listening.

    Unreadable proc yields nothing. Nothing is signalled.
    """
    inodes: set[str] = set()
    try:
        names = os.listdir(f"/proc/{pid}/fd")
    except OSError:
        return []
    for name in names:
        try:
            target = os.readlink(f"/proc/{pid}/fd/{name}")
        except OSError:
            continue
        if target.startswith("socket:[") and target.endswith("]"):
            inode = target[len("socket:["):-1]
            if inode.isdigit() and int(inode) > 0:
                inodes.add(inode)
    found: list[dict[str, object]] = []
    if inodes:
        for table in (f"/proc/{pid}/net/tcp", f"/proc/{pid}/net/tcp6"):
            try:
                text = Path(table).read_text(encoding="ascii", errors="replace")
            except OSError:
                continue
            found.extend(_tcp_socket_records(text, inodes))
    return found


def _socket_records(raw) -> list[dict[str, object]] | None:
    """Normalize read-only socket rows. A bare address list is not a socket."""
    if not isinstance(raw, (list, tuple)):
        return None
    found: list[dict[str, object]] = []
    for item in raw:
        if not isinstance(item, dict):
            return None
        address = _normalize_ip(item.get("ip"))
        port = item.get("port")
        state = item.get("state")
        if address is None or isinstance(port, bool) or not isinstance(port, int):
            return None
        if not 1 <= port <= 65535 or not isinstance(state, str) or state.strip() == "":
            return None
        found.append({"ip": address, "port": port, "state": state.strip().upper()})
    return found


def _proxy_target(pid: int, read_process) -> dict | None:
    """Forwarding endpoint of one host proxy pid. Nothing is signalled.

    The installed executable, the command's container address, and a socket
    whose local address is in LISTEN all have to describe the same proxy.
    Matching -host-ip to PortBindings is not that socket. A connected socket
    on the same port is not listening. An unreadable pid or socket is not a proxy.
    """
    try:
        info = read_process(pid)
    except OSError:
        return None
    if not isinstance(info, dict) or not _trusted_proxy_executable(info.get("executable")):
        return None
    parsed = _parse_proxy_command(info.get("command"))
    sockets = _socket_records(info.get("sockets"))
    if parsed is None or sockets is None:
        return None
    host_ip = _normalize_ip(parsed["host_ip"])
    container_ip = _normalize_ip(parsed["container_ip"])
    if host_ip is None or container_ip is None:
        return None
    listening = {
        (item["ip"], item["port"])
        for item in sockets
        if item["state"] == "LISTEN"
    }
    if (host_ip, parsed["host_port"]) not in listening:
        return None
    parsed["host_ip"] = host_ip
    parsed["container_ip"] = container_ip
    return parsed


def _confirm_flash(record, listener_pids: set[int], read_process) -> dict | None:
    """Container id, live 8600 binding, and each host listener.

    The container has to be running. docker top and State.Pid are
    in-container processes. A host docker-proxy is accepted only when its
    installed executable, its command, and its listening socket all name a
    host address this container publishes and the container address inspect
    records. A matching file name in another directory is not that proxy.
    """
    if not isinstance(record, dict) or record.get("running") is not True:
        return None
    container_id = record.get("id")
    if not isinstance(container_id, str):
        return None
    normalized = container_id.strip().lower()
    if len(normalized) < 12 or any(char not in "0123456789abcdef" for char in normalized):
        return None
    name = str(record.get("name") or "").lstrip("/")
    image = _image_name(str(record.get("image") or ""))
    if name != "gigatime-flash" or image != "gigatime-flash":
        return None
    mapping = _port_mapping(record)
    if mapping is None or not any(port == GIGATIME_PORT for _host, port in mapping):
        return None
    endpoint = record.get("endpoint")
    endpoint_ip = _normalize_ip(endpoint.get("ip")) if isinstance(endpoint, dict) else None
    if endpoint_ip is None:
        return None
    container_port = endpoint.get("port")
    if isinstance(container_port, bool) or not isinstance(container_port, int):
        return None
    if not 1 <= container_port <= 65535:
        return None
    host_bindings: set[tuple[str, int]] = set()
    for host, port in mapping:
        if port != GIGATIME_PORT:
            continue
        address = _normalize_ip(host)
        if address is None:
            return None
        host_bindings.add((address, port))
    known = _known_pids(record) or set()
    claimed: list[tuple[str, int]] = []
    unknown = listener_pids - known
    # An empty HostIp expanded to both stacks is not confirmed by the Docker
    # record alone. Both published listeners have to be present.
    must_see_listeners = record.get("requireHostListeners") is True
    if must_see_listeners or unknown:
        for pid in unknown:
            target = _proxy_target(pid, read_process)
            if target is None:
                return None
            host_key = (target["host_ip"], target["host_port"])
            if host_key not in host_bindings or target["host_port"] != GIGATIME_PORT:
                return None
            if target["container_ip"] != endpoint_ip or target["container_port"] != container_port:
                return None
            claimed.append(host_key)
        if len(claimed) != len(set(claimed)) or set(claimed) != host_bindings:
            return None
    return {"id": normalized, "ports": mapping, "pids": tuple(sorted(listener_pids))}


def _docker_associated_pids(container_id: str, state_pid) -> set[int] | None:
    """Pids Docker itself attributes to this container. The command line is not read.

    ``docker top`` and the inspect state pid are the association. A process
    that only copies -host-port and -container-ip onto its command line is
    not included. Nothing is signalled.
    """
    pids: set[int] = set()
    if isinstance(state_pid, int) and not isinstance(state_pid, bool) and state_pid > 0:
        pids.add(state_pid)
    listed = _run_readonly(["docker", "top", container_id, "-eo", "pid"])
    if listed is None or listed.returncode != 0:
        return pids or None
    for line in listed.stdout.splitlines():
        text = line.strip()
        if text.isdigit():
            pid = int(text)
            if pid > 0:
                pids.add(pid)
    return pids or None


def _published_8600(raw) -> tuple[int, tuple[tuple[str, int], ...], bool] | None:
    """Container port, explicit host addresses, and whether HostIp was empty.

    A null value is an unpublished port only when the key is a numeric tcp
    port; any other null fails the whole table. Any other non-list, a missing
    HostIp or HostPort, or a port that is not a number also fails the table.
    A published binding is kept only when it is 0.0.0.0:8600 or [::]:8600.
    Any other published address, port, or non-TCP entry fails the table.
    An empty HostIp means all interfaces and is not stored as 0.0.0.0 or ::.
    Nothing is signalled.
    """
    if not isinstance(raw, dict):
        return None
    container_port = None
    explicit: list[tuple[str, int]] = []
    empty_host = 0
    for key, bindings in raw.items():
        text = str(key)
        left, slash, proto = text.partition("/")
        valid_tcp = (
            slash == "/"
            and proto == "tcp"
            and left.isdigit()
            and 1 <= int(left) <= 65535
        )
        if bindings is None:
            if not valid_tcp:
                return None
            continue
        if not isinstance(bindings, list):
            return None
        if not valid_tcp:
            return None
        for binding in bindings:
            if not isinstance(binding, dict):
                return None
            if "HostIp" not in binding or "HostPort" not in binding:
                return None
            host_ip = binding.get("HostIp")
            host_port = binding.get("HostPort")
            if not isinstance(host_ip, str) or not isinstance(host_port, str) or not host_port.isdigit():
                return None
            host_port_number = int(host_port)
            if not 1 <= host_port_number <= 65535:
                return None
            port = int(left)
            if container_port is None:
                container_port = port
            elif container_port != port:
                return None
            if host_ip == "":
                if port != GIGATIME_PORT or host_port_number != GIGATIME_PORT:
                    return None
                empty_host += 1
                continue
            explicit.append((host_ip, host_port_number))
    allowed = {("0.0.0.0", GIGATIME_PORT), ("::", GIGATIME_PORT)}
    if container_port is None or empty_host > 1 or (empty_host and explicit):
        return None
    if explicit and (set(explicit) - allowed or len(set(explicit)) != len(explicit)):
        return None
    if empty_host == 0 and not explicit:
        return None
    return container_port, tuple(sorted(explicit)), empty_host == 1


def _accept_published_8600(parsed, other) -> tuple[tuple[str, int], ...] | None:
    """Host bindings for one published 8600 table. Nothing is signalled.

    Empty HostIp is all interfaces, and only the observed pair 0.0.0.0 and
    :: on port 8600 is that publication. Another published address or port
    is not that pair. A written 0.0.0.0 or :: stays that one address. The
    returned bindings are those addresses, never an empty HostIp, because
    later address normalization rejects the empty string.
    """
    port, explicit, empty_host = parsed
    if port != GIGATIME_PORT:
        return None
    if empty_host:
        other_port, other_explicit, other_empty = other
        dual_stack = (("0.0.0.0", GIGATIME_PORT), ("::", GIGATIME_PORT))
        if other_empty or other_port != GIGATIME_PORT or other_explicit != dual_stack:
            return None
        return dual_stack
    return explicit


def _primary_container_ip(network: dict) -> str | None:
    """Address Docker is using for this running container. Nothing is signalled."""
    primary = network.get("IPAddress")
    if _is_ip_address(primary):
        return primary
    networks = network.get("Networks")
    if not isinstance(networks, dict):
        return None
    found: list[str] = []
    for item in networks.values():
        if not isinstance(item, dict):
            continue
        address = item.get("IPAddress")
        if _is_ip_address(address) and address not in found:
            found.append(address)
    if len(found) == 1:
        return found[0]
    return None


def default_gigatime_container() -> dict | None:
    """Read a running gigatime-flash. docker inspect and docker top only.

    A stopped container still has an id and PortBindings. Those fields are
    not a live forwarding endpoint, so this returns nothing. Nothing is signalled.
    """
    inspected = _run_readonly(["docker", "inspect", "gigatime-flash"])
    if inspected is None or inspected.returncode != 0 or not inspected.stdout.strip():
        return None
    try:
        payload = json.loads(inspected.stdout)
    except json.JSONDecodeError:
        return None
    if not isinstance(payload, list) or len(payload) != 1 or not isinstance(payload[0], dict):
        return None
    item = payload[0]
    container_id = item.get("Id")
    if not isinstance(container_id, str) or container_id.strip() == "":
        return None
    state = item.get("State") if isinstance(item.get("State"), dict) else {}
    if not _state_running(state):
        return None
    name = str(item.get("Name") or "").lstrip("/")
    config = item.get("Config") if isinstance(item.get("Config"), dict) else {}
    image = str(config.get("Image") or "")
    host_config = item.get("HostConfig") if isinstance(item.get("HostConfig"), dict) else {}
    bindings = host_config.get("PortBindings") if isinstance(host_config.get("PortBindings"), dict) else {}
    network = item.get("NetworkSettings") if isinstance(item.get("NetworkSettings"), dict) else {}
    configured = _published_8600(bindings)
    live = _published_8600(network.get("Ports"))
    if configured is None or live is None:
        return None
    mapping = _accept_published_8600(configured, live)
    observed = _accept_published_8600(live, configured)
    if mapping is None or observed is None or mapping != observed:
        return None
    container_port = configured[0]
    address = _primary_container_ip(network)
    if address is None:
        return None
    pids = _docker_associated_pids(container_id, state.get("Pid"))
    record = {
        "id": container_id,
        "name": name,
        "image": image,
        "ports": mapping,
        "running": True,
        "endpoint": {"ip": address, "port": container_port},
    }
    if configured[2] or live[2]:
        record["requireHostListeners"] = True
    if pids is not None:
        record["pids"] = pids
    return record


def live_snapshot(listeners, describe, health, sudo_ok, container, read_process=default_process_identity) -> dict:
    """Read 8600 and 8602. Does not signal either port.

    8600 is confirmed only as the running gigatime-flash container: its id,
    the published mapping for 8600, the container address that mapping
    forwards to, and a 200 /healthz. That baseline is required even when no
    listener is bound, except an empty HostIp expanded to 0.0.0.0 and ::.
    Those two listeners both have to be present. A host listener must be the installed docker-proxy
    for that same forwarding endpoint, and its listening socket must be that
    host address. describe is not an identity. An
    existing listener on 8602 is left untouched and does not by itself stop
    install.
    """
    del describe, sudo_ok
    frozen = listeners(FROZEN_PORT)
    if frozen is None:
        raise ReleaseError(
            "cannot tell whether 8602 is listening; existing processes were left running"
        )
    held_8602 = tuple(sorted(frozen))
    pids = listeners(GIGATIME_PORT)
    if pids is None:
        raise ReleaseError(
            "cannot identify the process on 8600; existing processes were left running"
        )
    confirmed = _confirm_flash(container(), set(pids), read_process)
    if confirmed is None:
        raise ReleaseError(
            "cannot identify the process on 8600; existing processes were left running"
        )
    probed = health()
    if probed is None:
        raise ReleaseError(
            "cannot read GigaTIME /healthz; existing processes were left running"
        )
    status, body = probed
    if status != 200:
        raise ReleaseError(
            "GigaTIME /healthz is not healthy; existing processes were left running"
        )
    return {
        "port8600": "gigatime-flash",
        "containerId": confirmed["id"],
        "ports": confirmed["ports"],
        "pids": confirmed["pids"],
        "healthz": [status, body],
        "port8602": held_8602,
    }


def assert_live_unchanged(before: dict, after: dict) -> None:
    if before != after:
        raise ReleaseError(
            "8600 listen fingerprint or /healthz changed; existing processes were left running"
        )


def assert_dest_isolated(dest: Path) -> None:
    assert_isolated_name(str(dest))
    assert_isolated_name(PROCESS_NAME)
    assert_isolated_name(COMPOSE_PROJECT_NAME)


def _bind_addresses() -> list[tuple[int, str]]:
    addresses = [(socket.AF_INET, "127.0.0.1"), (socket.AF_INET, "0.0.0.0")]
    if socket.has_ipv6:
        addresses.extend([(socket.AF_INET6, "::1"), (socket.AF_INET6, "::")])
    return addresses


def _tcp_table_inodes(text: str, port: int) -> set[str]:
    """Inodes in a /proc/net/tcp table whose local port matches.

    Linux records a bind before listen() as state 07 (TCP_CLOSE). A second
    bind() can still succeed, so the table is the occupancy record. Any state
    counts. The probe does not close or signal the holder.
    """
    inodes: set[str] = set()
    for line in text.splitlines():
        fields = line.split()
        if len(fields) < 10 or not fields[0].endswith(":"):
            continue
        local = fields[1]
        if ":" not in local:
            continue
        try:
            local_port = int(local.rsplit(":", 1)[1], 16)
        except ValueError:
            continue
        inode = fields[9]
        if local_port == port and inode.isdigit() and int(inode) > 0:
            inodes.add(inode)
    return inodes


def _pids_for_socket_inodes(inodes: set[str]) -> set[int]:
    pids: set[int] = set()
    try:
        names = os.listdir("/proc")
    except OSError:
        return set()
    for name in names:
        if not name.isdigit():
            continue
        fd_dir = f"/proc/{name}/fd"
        try:
            fds = os.listdir(fd_dir)
        except OSError:
            continue
        for fd in fds:
            try:
                target = os.readlink(f"{fd_dir}/{fd}")
            except OSError:
                continue
            if target.startswith("socket:[") and target.endswith("]"):
                if target[len("socket:["):-1] in inodes:
                    pids.add(int(name))
                    break
    return pids


def linux_tcp_occupancy(port: int) -> tuple[bool, set[int]] | None:
    """(listed, pids) from the Linux TCP table, or None when there is no table.

    ``listed`` is true when the port appears in any state. A bound socket that
    has not called listen() is often absent here; callers still inspect their
    own descriptors and try bind().
    """
    tables = [Path("/proc/net/tcp"), Path("/proc/net/tcp6")]
    present = [path for path in tables if path.is_file()]
    if not present:
        return None
    inodes: set[str] = set()
    for path in present:
        try:
            text = path.read_text(encoding="ascii", errors="replace")
        except OSError:
            return None
        inodes.update(_tcp_table_inodes(text, port))
    if not inodes:
        return False, set()
    return True, _pids_for_socket_inodes(inodes)


def sockets_bound_by_this_process(port: int) -> set[int]:
    """Return this pid when one of its TCP sockets is already bound to port.

    getsockname() sees the bind itself, including the Linux case where the
    socket is not listening and a new bind() is still allowed. Only a duplicate
    descriptor is closed.
    """
    fd_dir = "/proc/self/fd"
    if not os.path.isdir(fd_dir):
        return set()
    try:
        names = os.listdir(fd_dir)
    except OSError:
        return set()
    for name in names:
        if not name.isdigit():
            continue
        try:
            target = os.readlink(f"{fd_dir}/{name}")
        except OSError:
            continue
        if not (target.startswith("socket:[") and target.endswith("]")):
            continue
        fd = int(name)
        for family in (socket.AF_INET, socket.AF_INET6):
            try:
                probed = socket.fromfd(fd, family, socket.SOCK_STREAM)
            except OSError:
                continue
            try:
                local = probed.getsockname()
            except OSError:
                local = None
            finally:
                probed.close()
            if isinstance(local, tuple) and len(local) >= 2 and local[1] == port:
                return {os.getpid()}
    return set()


_HELD_BIND_ERRNOS = frozenset({errno.EADDRINUSE, errno.EACCES})


def _bind_exclusively(sock, family: int) -> None:
    """Ask the kernel for an exclusive bind before the probe calls bind().

    SO_REUSEADDR stays off. SO_REUSEPORT stays off where it exists.
    SO_EXCLUSIVEADDRUSE is set on platforms that have it. A failure here
    is a failed probe, not a free port.
    """
    if family == socket.AF_INET6:
        sock.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 0)
    reuseport = getattr(socket, "SO_REUSEPORT", None)
    if reuseport is not None:
        sock.setsockopt(socket.SOL_SOCKET, reuseport, 0)
    exclusive = getattr(socket, "SO_EXCLUSIVEADDRUSE", None)
    if exclusive is not None:
        sock.setsockopt(socket.SOL_SOCKET, exclusive, 1)


def exclusive_bind_probe(port: int) -> str:
    """Classify an exclusive bind of this port as free, held, or failed.

    ``free`` means every probed address accepted an exclusive bind and that
    socket was closed before the next address. ``held`` is only EADDRINUSE
    or EACCES. Creating a socket, setting options, binding, or closing
    fails the probe on any other error. A skipped address is not a success.
    Nothing here signals another process. ``ss -tanp`` is not this answer.
    """
    saw_free = False
    for family, host in _bind_addresses():
        sock = None
        verdict = None
        try:
            try:
                sock = socket.socket(family, socket.SOCK_STREAM)
            except OSError:
                return "failed"
            try:
                _bind_exclusively(sock, family)
                sock.bind((host, port))
            except OSError as exc:
                if exc.errno in _HELD_BIND_ERRNOS:
                    verdict = "held"
                else:
                    verdict = "failed"
        finally:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    if verdict is None:
                        verdict = "failed"
        if verdict is not None:
            return verdict
        saw_free = True
    if not saw_free:
        return "failed"
    return "free"


def port_is_bound(port: int) -> bool:
    """True unless an exclusive bind probe showed this port is free.

    Held and failed are both true. A false result still needs a privileged
    ss query that included bound inactive sockets, or a successful listening
    query when ss does not recognize that option. Nothing is signalled.
    """
    return exclusive_bind_probe(port) != "free"


def _lsof_tcp_pids(port: int, argv: list[str]) -> set[int] | None:
    try:
        result = subprocess.run(argv, capture_output=True, text=True, check=False)
    except (OSError, FileNotFoundError):
        return None
    if result.returncode not in (0, 1):
        return None
    pids: set[int] = set()
    for token in result.stdout.split():
        if token.isdigit():
            pids.add(int(token))
    return pids


def lsof_tcp_pids(port: int) -> set[int] | None:
    """Pids with any TCP socket on this port, including bound but not listening."""
    return _lsof_tcp_pids(port, ["lsof", "-nP", f"-iTCP:{port}", "-t"])


def _socket_view_is_complete() -> bool:
    """True when lsof can see other users' sockets.

    Root can. Otherwise only a non-interactive sudo read can. An empty
    unprivileged lsof result is not proof that nobody holds the port.
    """
    geteuid = getattr(os, "geteuid", None)
    if geteuid is not None and geteuid() == 0:
        return True
    return default_sudo_ok()


def listeners_visible_across_users(port: int) -> set[int] | None:
    """Pids from lsof, or None when the view cannot prove the port is free.

    A bind that has not called listen() can be missing from the Linux TCP
    table while another bind() still succeeds. Without a root-capable lsof,
    exit status 1 and no output does not show that other user's socket, so
    the port is not known to be free. Nothing here signals a process.
    """
    if _socket_view_is_complete() and getattr(os, "geteuid", lambda: 1)() == 0:
        return lsof_tcp_pids(port)
    named = lsof_tcp_pids(port)
    if named:
        return named
    if not _socket_view_is_complete():
        return None
    return _lsof_tcp_pids(port, ["sudo", "-n", "lsof", "-nP", f"-iTCP:{port}", "-t"])


def _ss_local_port(address: str) -> int | None:
    if address.startswith("["):
        mark = address.rfind("]:")
        text = address[mark + 2:] if mark != -1 else ""
    else:
        text = address.rsplit(":", 1)[-1]
    if text.isdigit():
        return int(text)
    return None


def _ss_commands() -> list[list[str]]:
    """TCP queries whose union covers listening sockets and bound inactive ones.

    ``ss -a`` still omits TCP bound-inactive sockets. ``-B`` shows only that
    state, and putting it on the same command replaces the ``-a`` mask, so
    the two queries stay separate.
    """
    return [
        ["ss", "-H", "-tanp"],
        ["ss", "-H", "-tnpB"],
    ]


def _ss_covers_bound_inactive(argv: list[str]) -> bool:
    for arg in argv:
        if arg == "--bound-inactive":
            return True
        if arg.startswith("-") and not arg.startswith("--") and "B" in arg[1:]:
            return True
    return False


def _pids_from_ss_stdout(text: str, port: int) -> set[int] | None:
    pids: set[int] = set()
    for line in text.splitlines():
        fields = line.split()
        if len(fields) < 5 or _ss_local_port(fields[3]) != port:
            continue
        found: set[int] = set()
        for token in line.split("pid=")[1:]:
            number = token.split(",", 1)[0]
            if number.isdigit():
                found.add(int(number))
        if not found:
            return None
        pids.update(found)
    return pids


def _ss_help_lacks_bound_inactive(use_sudo: bool) -> bool:
    argv = ["ss", "--help"]
    if use_sudo:
        argv = ["sudo", "-n", *argv]
    shown = _run_readonly(argv)
    if shown is None:
        return False
    text = f"{shown.stdout}\n{shown.stderr}"
    if not text.strip():
        return False
    return "bound-inactive" not in text


def _ss_rejects_bound_inactive(result: subprocess.CompletedProcess[str] | None, use_sudo: bool) -> bool:
    """True when ss itself reports that -B is not an option and help agrees."""
    if result is None or result.returncode == 0:
        return False
    if "invalid option -- 'B'" not in (result.stderr or ""):
        return False
    return _ss_help_lacks_bound_inactive(use_sudo)


def privileged_ss_tcp(port: int) -> set[int] | None:
    """Pids from privileged ss, or an empty set when the port is shown free.

    ``ss -tanp`` alone omits a bound socket that has not called listen().
    An empty result is free only after the bound-inactive query also returned
    no socket. A rejected ``-B`` is not that empty result. When ss does not
    recognize bound-inactive, the substitute is a successful listening query
    with no socket plus one exclusive bind that succeeds and is closed
    immediately. None means ss could not prove anything. Judge ``-B``
    before using a listening pid: only a rejected option is unsupported.
    A supported ``-B`` that exits non-zero returns None even when that pid
    is already known. An empty lsof listing, an empty ``/proc`` table, or a
    successful second bind is not this answer. A socket with no visible pid
    is not proof that the port is free. Nothing is signalled.
    """
    geteuid = getattr(os, "geteuid", lambda: 1)
    use_sudo = geteuid() != 0
    if use_sudo and not default_sudo_ok():
        return None
    covered = False
    unsupported = False
    pids: set[int] = set()
    for command in _ss_commands():
        argv = ["sudo", "-n", *command] if use_sudo else list(command)
        inactive = _ss_covers_bound_inactive(argv)
        result = _run_readonly(argv)
        if inactive:
            if result is not None and result.returncode == 0:
                covered = True
            elif _ss_rejects_bound_inactive(result, use_sudo):
                unsupported = True
                continue
            else:
                return None
        elif result is None or result.returncode != 0:
            return None
        parsed = _pids_from_ss_stdout(result.stdout, port)
        if parsed is None:
            return None
        pids.update(parsed)
    if pids:
        return pids
    if unsupported:
        if exclusive_bind_probe(port) != "free":
            return None
        return set()
    if not covered:
        return None
    return set()


def default_listeners(port: int) -> set[int] | None:
    """Pids on this port, an empty set only when it is shown to be free.

    None stops install and does not signal anyone. Empty lsof output, an
    empty kernel TCP table, and a successful second bind do not prove the
    port is free. Privileged ss does only when its query included bound
    inactive sockets and every bind probe succeeded. When ss does not
    recognize bound-inactive, a successful listening query plus one
    exclusive bind that succeeds and is released is the substitute. A bind
    error other than a successful second bind means the port is not known
    to be free.
    """
    pids = set(sockets_bound_by_this_process(port))
    occupancy = linux_tcp_occupancy(port)
    if occupancy is not None:
        listed, table_pids = occupancy
        pids.update(table_pids)
        if listed and not pids:
            named = listeners_visible_across_users(port)
            if named:
                return named
            return None
    named = listeners_visible_across_users(port)
    if named:
        pids.update(named)
    if pids:
        return pids
    proven = privileged_ss_tcp(port)
    if proven:
        return proven
    if port_is_bound(port):
        return None
    return proven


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


def _git_result(dest: Path, args: list[str], runner):
    try:
        return runner(
            ["git", "-C", str(dest), *args],
            capture_output=True,
            text=True,
            check=False,
        )
    except OSError:
        return None


def _blob_sha(data: bytes) -> str:
    prefix = f"blob {len(data)}\0".encode("ascii")
    return hashlib.sha1(prefix + data).hexdigest()


def _tracked_file_matches(dest: Path, relative: str, mode: str, blob: str) -> bool:
    path = Path(relative)
    if path.is_absolute() or ".." in path.parts:
        return False
    file = dest / path
    try:
        if mode == "120000":
            if not file.is_symlink():
                return False
            data = os.readlink(file).encode()
        elif mode in {"100644", "100755", "100664"}:
            if not file.is_file() or file.is_symlink():
                return False
            data = file.read_bytes()
        else:
            return False
    except OSError:
        return False
    return _blob_sha(data) == blob


def _worktree_matches_head(dest: Path, runner) -> bool:
    """True when every file listed in HEAD is still present with that blob.

    The list comes from the commit tree, not from git diff or the index, so
    assume-unchanged and skip-worktree cannot hide a deleted or edited file.
    Untracked files written by install, such as the marker and the launcher,
    are not in that list.
    """
    listed = _git_result(dest, ["ls-tree", "-r", "-z", "HEAD"], runner)
    if listed is None or listed.returncode != 0:
        return False
    seen: set[str] = set()
    for record in listed.stdout.split("\0"):
        if not record:
            continue
        meta, separator, relative = record.partition("\t")
        if separator != "\t" or not relative or relative in seen:
            return False
        seen.add(relative)
        parts = meta.split(" ")
        if len(parts) != 3:
            return False
        mode, kind, blob = parts
        if kind != "blob":
            return False
        if len(blob) != 40 or any(char not in "0123456789abcdef" for char in blob):
            return False
        if not _tracked_file_matches(dest, relative, mode, blob):
            return False
    return True


def start_script_matches(dest: Path) -> bool:
    """True when the launcher text matches and this user can execute it.

    Permission is the access check for the user running install, not any
    execute bit on the mode. Mode 0401 is not executable by the owner.
    """
    path = start_script_path(dest)
    if not path.is_file() or path.is_symlink():
        return False
    try:
        text = path.read_text(encoding="utf-8")
    except (OSError, UnicodeError):
        return False
    if text != START_SCRIPT:
        return False
    return os.access(path, os.X_OK)


def checked_out_release(dest: Path, sha: str, runner) -> bool:
    """True only when this directory is a clean checkout of sha with the launcher."""
    if not (dest / ".git").exists():
        return False
    if not start_script_matches(dest):
        return False
    try:
        head = run_git(["git", "-C", str(dest), "rev-parse", "HEAD"], runner)
    except ReleaseError:
        return False
    if head.stdout.strip() != sha:
        return False
    return _worktree_matches_head(dest, runner)


def dest_gate(dest: Path, sha: str) -> str:
    """Classify a destination without running git.

    ``marker`` means the marker names this release and this SHA. Whether the
    checkout still matches is a later git read, and install does that only
    after the 8600 and 8611 checks.
    """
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
    if same_release:
        return "marker"
    raise ReleaseError("destination is not empty and is not this release")


def classify_dest(dest: Path, sha: str, runner=subprocess.run) -> str:
    state = dest_gate(dest, sha)
    if state != "marker":
        return state
    if checked_out_release(dest, sha, runner):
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
    describe=default_describe,
    health=default_healthz,
    sudo_ok=default_sudo_ok,
    container=default_gigatime_container,
    read_process=default_process_identity,
) -> None:
    sha = validate_sha(sha)
    port = validate_port(port)
    assert_trial_port_allowed(port)
    destination = Path(dest)
    state = dest_gate(destination, sha)
    before = live_snapshot(listeners, describe, health, sudo_ok, container, read_process)
    ensure_ports_available(
        required_ports(port),
        port,
        own_pid=None,
        listeners=listeners,
        allow_own=False,
    )
    if state == "marker":
        if not checked_out_release(destination, sha, runner):
            raise ReleaseError("destination is not empty and is not this release")
        state = "current"
    if state != "current":
        materialize(repo, sha, destination, port, runner)
    after = live_snapshot(listeners, describe, health, sudo_ok, container, read_process)
    assert_live_unchanged(before, after)


def rollback_release(
    dest: Path | str,
    sha: str,
    port: int,
    listeners=default_listeners,
    runner=subprocess.run,
    kill=os.kill,
    spawn=default_spawn,
    identify=process_is_ours,
    describe=default_describe,
    health=default_healthz,
    sudo_ok=default_sudo_ok,
    container=default_gigatime_container,
    read_process=default_process_identity,
) -> None:
    sha = validate_sha(sha)
    port = validate_port(port)
    assert_trial_port_allowed(port)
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
    before = live_snapshot(listeners, describe, health, sudo_ok, container, read_process)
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
    after = live_snapshot(listeners, describe, health, sudo_ok, container, read_process)
    assert_live_unchanged(before, after)
    restart_owned(destination, port, kill, spawn, identify)
    assert_live_unchanged(before, live_snapshot(listeners, describe, health, sudo_ok, container, read_process))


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

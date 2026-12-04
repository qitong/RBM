"""Refuse a listen that would expose the synthetic API.

The trial process may listen off loopback only when an out-of-repo password is
configured. The legacy ``uvicorn src.api.main:app`` entry is loopback-only even
then. The guard is installed on interpreter startup, before Uvicorn's parent
process binds a socket for ``--reload`` or ``--workers``.
"""

from __future__ import annotations

import ipaddress
import os
import sys
import tempfile
from pathlib import Path


class BindRefused(RuntimeError):
    """The process must not open a socket."""

LEGACY_APP_IMPORT = "src.api.main:app"


def normalize_secret(value: str | None) -> str | None:
    if value is None or value.strip() == "":
        return None
    return value


def is_loopback(host: str) -> bool:
    value = host.strip().lower()
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    if "%" in value:
        value = value.split("%", 1)[0]
    if value == "localhost":
        return True
    try:
        return ipaddress.ip_address(value).is_loopback
    except ValueError:
        return False


def assert_bind_allowed(host: str, password: str | None) -> None:
    """Refuse a non-loopback listen when no out-of-repo password is configured.

    This only inspects the host string. It does not open a socket.
    """
    if normalize_secret(password) is None and not is_loopback(host):
        raise BindRefused(
            f"refusing to listen on host {host!r} without a configured trial password"
        )


def is_public_bind_host(host: object) -> bool:
    """True for a real non-loopback IP, including wildcard binds.

    Names that are not IP addresses stay false so the local demo and test
    clients are unchanged.
    """
    if not isinstance(host, str):
        return False
    value = host.strip().lower()
    if value.startswith("[") and value.endswith("]"):
        value = value[1:-1]
    if "%" in value:
        value = value.split("%", 1)[0]
    if value == "":
        return False
    try:
        return not ipaddress.ip_address(value).is_loopback
    except ValueError:
        return False


def is_legacy_uvicorn_target(config) -> bool:
    app = getattr(config, "app", None)
    if isinstance(app, str) and app.strip() == LEGACY_APP_IMPORT:
        return True
    for candidate in (app, getattr(config, "loaded_app", None)):
        if getattr(candidate, "_rbm_legacy_open_demo", False):
            return True
    return False


def _refuse_config(config, sockets) -> None:
    password = os.environ.get("RBM_TRIAL_PASSWORD")
    hosts: list[str] = []
    host = getattr(config, "host", None)
    if host:
        hosts.append(str(host))
    for sock in sockets or []:
        try:
            sockaddr = sock.getsockname()
        except OSError as exc:
            raise BindRefused(
                "refusing to serve a socket whose address cannot be confirmed"
            ) from exc
        if isinstance(sockaddr, tuple) and sockaddr:
            hosts.append(str(sockaddr[0]))
        else:
            hosts.append("non-ip-socket")
    legacy = is_legacy_uvicorn_target(config)
    for candidate in hosts:
        assert_bind_allowed(candidate, password)
        if legacy and not is_loopback(candidate):
            raise BindRefused(
                f"refusing to listen on host {candidate!r}: the legacy API entry is loopback-only"
            )


def _arm_bind_trace() -> None:
    """Record bind() calls when a test points RBM_BIND_TRACE at a temp file.

    The file is created only if something actually binds. Production starts do
    not set the variable, and paths outside the system temp directory are ignored.
    """
    raw = os.environ.get("RBM_BIND_TRACE")
    if not raw or getattr(sys.modules[__name__], "_bind_trace_armed", False):
        return
    import socket

    try:
        target = Path(raw).expanduser().resolve()
        temp_root = Path(tempfile.gettempdir()).resolve()
    except OSError:
        return
    if target != temp_root and temp_root not in target.parents:
        return
    original = socket.socket.bind

    def bind(self, address):
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("a", encoding="utf-8") as handle:
            handle.write(repr(address) + "\n")
        return original(self, address)

    socket.socket.bind = bind
    sys.modules[__name__]._bind_trace_armed = True  # type: ignore[attr-defined]


def install_server_bind_guard() -> None:
    """Patch uvicorn so every backend entry checks the bind before listening."""
    _arm_bind_trace()
    import uvicorn.config
    import uvicorn.server

    if not getattr(uvicorn.server.Server.startup, "_rbm_guarded", False):
        original_startup = uvicorn.server.Server.startup

        async def startup(self, sockets=None):
            try:
                _refuse_config(self.config, sockets)
            except BindRefused as exc:
                sys.stderr.write(f"{exc}\n")
                raise SystemExit(2) from exc
            await original_startup(self, sockets)

        startup._rbm_guarded = True  # type: ignore[attr-defined]
        uvicorn.server.Server.startup = startup

    if not getattr(uvicorn.config.Config.bind_socket, "_rbm_guarded", False):
        original_bind = uvicorn.config.Config.bind_socket

        def bind_socket(self):
            try:
                _refuse_config(self, None)
            except BindRefused as exc:
                sys.stderr.write(f"{exc}\n")
                raise SystemExit(2) from exc
            return original_bind(self)

        bind_socket._rbm_guarded = True  # type: ignore[attr-defined]
        uvicorn.config.Config.bind_socket = bind_socket

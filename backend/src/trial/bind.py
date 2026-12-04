"""Refuse a non-loopback listen unless an out-of-repo password is configured.

Importing the API installs this guard on uvicorn. It runs before a socket is
opened. Loopback demo starts stay allowed without a password.
"""

from __future__ import annotations

import ipaddress
import os
import sys


class BindRefused(RuntimeError):
    """The process must not open a socket."""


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
    for candidate in hosts:
        assert_bind_allowed(candidate, password)


def install_server_bind_guard() -> None:
    """Patch uvicorn so every backend entry checks the bind before listening."""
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

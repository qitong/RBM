import asyncio
import json
from base64 import b64encode
from secrets import token_hex

import pytest
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

import src.trial.server as trial_server
from src.api.main import app as open_demo_app
from src.rbqm.service import get_store
from src.trial.server import build_trial_app

RECORD = "/api/rbqm/risks/RSK-KRI-101"


def _secret() -> str:
    return token_hex(16)


def _bearer(value: str) -> list[tuple[bytes, bytes]]:
    return [(b"authorization", f"Bearer {value}".encode("ascii"))]


def _basic(user: str, password: str) -> dict[str, str]:
    token = b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
    return {"Authorization": f"Basic {token}"}


def _http_scope(
    method: str,
    path: str,
    *,
    server: tuple[str, int] = ("0.0.0.0", 80),
    client: tuple[str, int] = ("192.0.2.8", 54321),
    headers: list[tuple[bytes, bytes]] | None = None,
    extensions: dict | None = None,
) -> dict:
    scope = {
        "type": "http",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": list(headers or []),
        "client": client,
        "server": server,
    }
    if extensions is not None:
        scope["extensions"] = extensions
    return scope


def _ws_scope(
    path: str,
    *,
    server: tuple[str, int] = ("0.0.0.0", 80),
    client: tuple[str, int] = ("192.0.2.8", 54321),
    headers: list[tuple[bytes, bytes]] | None = None,
    extensions: dict | None = None,
) -> dict:
    scope = {
        "type": "websocket",
        "asgi": {"version": "3.0", "spec_version": "2.3"},
        "http_version": "1.1",
        "scheme": "ws",
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": b"",
        "headers": list(headers or []),
        "client": client,
        "server": server,
        "subprotocols": [],
    }
    if extensions is not None:
        scope["extensions"] = extensions
    return scope


def _run_asgi(app, scope: dict, body: bytes = b"") -> list[dict]:
    messages: list[dict] = []
    sent = False

    async def receive():
        nonlocal sent
        if scope.get("type") == "websocket":
            if sent:
                return {"type": "websocket.disconnect", "code": 1000}
            sent = True
            return {"type": "websocket.connect"}
        if sent:
            return {"type": "http.disconnect"}
        sent = True
        return {"type": "http.request", "body": body, "more_body": False}

    async def send(message: dict):
        messages.append(message)

    asyncio.run(app(scope, receive, send))
    return messages


def _parse_http(messages: list[dict]) -> tuple[int, dict[str, str], bytes]:
    start = next(m for m in messages if m["type"] == "http.response.start")
    headers = {k.decode("latin-1").lower(): v.decode("latin-1") for k, v in start.get("headers", [])}
    body = b"".join(m.get("body", b"") for m in messages if m["type"] == "http.response.body")
    return start["status"], headers, body


# ---------------------------------------------------------------------------
# SYN Positive Cases: HEAD /trial, cached trial_app, rbm.skip_public_guard
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("path", ["/", "/trial", "/trial/"])
def test_head_trial_paths_return_empty_body_matching_get_headers(path):
    configured = _secret()
    app = build_trial_app(configured)
    auth_headers = _bearer(configured)

    get_status, get_headers, get_body = _parse_http(
        _run_asgi(app, _http_scope("GET", path, server=("127.0.0.1", 8000), headers=auth_headers))
    )
    head_msgs = _run_asgi(app, _http_scope("HEAD", path, server=("127.0.0.1", 8000), headers=auth_headers))
    head_status, head_headers, head_body = _parse_http(head_msgs)

    assert get_status == 200
    assert len(get_body) > 0
    assert b"SYN-STUDY-001" in get_body
    assert b"SYN-SITE-101" in get_body

    assert head_status == get_status == 200
    assert head_body == b""
    assert all(
        m.get("body", b"") == b"" for m in head_msgs if m["type"] == "http.response.body"
    )
    assert head_headers["content-type"] == get_headers["content-type"] == "text/html; charset=utf-8"
    assert head_headers["cache-control"] == get_headers["cache-control"] == "no-store"
    assert head_headers["content-length"] == get_headers["content-length"] == str(len(get_body))


def test_head_trial_via_testclient_with_basic_and_bearer():
    configured = _secret()
    client = TestClient(build_trial_app(configured))

    get_resp = client.get("/trial", headers=_basic("trial", configured))
    head_resp = client.head("/trial", headers=_basic("trial", configured))

    assert get_resp.status_code == 200
    assert head_resp.status_code == 200
    assert head_resp.content == b""
    assert head_resp.headers["content-type"] == get_resp.headers["content-type"]
    assert head_resp.headers["cache-control"] == get_resp.headers["cache-control"]
    assert head_resp.headers["content-length"] == str(len(get_resp.content))


def test_head_error_and_api_responses_emit_empty_raw_asgi_body():
    configured = _secret()
    app = build_trial_app(configured)

    # 401 on HEAD without auth
    st_401, hdr_401, body_401 = _parse_http(_run_asgi(app, _http_scope("HEAD", "/trial")))
    assert st_401 == 401
    assert body_401 == b""
    assert int(hdr_401["content-length"]) > 0

    # 404 on HEAD non-whitelist path
    st_404, hdr_404, body_404 = _parse_http(
        _run_asgi(app, _http_scope("HEAD", "/api/health", headers=_bearer(configured)))
    )
    assert st_404 == 404
    assert body_404 == b""
    assert int(hdr_404["content-length"]) > 0

    # 403 on HEAD with Upgrade header
    st_403, hdr_403, body_403 = _parse_http(
        _run_asgi(
            app,
            _http_scope("HEAD", "/trial", headers=_bearer(configured) + [(b"Upgrade", b"websocket")]),
        )
    )
    assert st_403 == 403
    assert body_403 == b""
    assert int(hdr_403["content-length"]) > 0

    # Forwarded HEAD to api_app emits empty raw ASGI body
    st_api, _, body_api = _parse_http(
        _run_asgi(app, _http_scope("HEAD", RECORD, server=("0.0.0.0", 80), headers=_bearer(configured)))
    )
    assert st_api in {200, 405}
    assert body_api == b""


def test_direct_trial_app_sets_skip_public_guard_without_double_auth(monkeypatch):
    """Direct trial_app on a public host must set rbm.skip_public_guard and not fail
    even when RBM_TRIAL_PASSWORD is unset or set to a different value."""
    configured = _secret()
    other_env_secret = _secret()
    monkeypatch.setenv("RBM_TRIAL_PASSWORD", other_env_secret)

    build_calls = []
    real_build = trial_server.build_trial_app

    def spy_build(pw):
        build_calls.append(pw)
        return real_build(pw)

    monkeypatch.setattr(trial_server, "build_trial_app", spy_build)

    app = real_build(configured)
    original_extensions = {"caller.marker": "preserved"}
    scope = _http_scope(
        "GET",
        RECORD,
        server=("0.0.0.0", 8611),
        headers=_bearer(configured),
        extensions=original_extensions,
    )
    status, _, body = _parse_http(_run_asgi(app, scope))
    assert status == 200
    payload = json.loads(body.decode("utf-8"))
    assert payload["isSynthetic"] is True
    assert payload["data"]["risk"]["id"] == "RSK-KRI-101"
    assert payload["data"]["risk"]["studyId"] == "SYN-STUDY-001"
    assert payload["data"]["risk"]["siteId"] == "SYN-SITE-101"
    # ReadOnlyOffLoopback must NOT have rebuilt trial_app or re-authenticated against env
    assert build_calls == []
    # Caller's original extensions dict must not be mutated
    assert original_extensions == {"caller.marker": "preserved"}

    # Also works when RBM_TRIAL_PASSWORD is completely unset
    monkeypatch.delenv("RBM_TRIAL_PASSWORD", raising=False)
    status2, _, body2 = _parse_http(
        _run_asgi(app, _http_scope("GET", RECORD, server=("192.0.2.10", 8611), headers=_bearer(configured)))
    )
    assert status2 == 200
    assert json.loads(body2.decode("utf-8"))["data"]["risk"]["studyId"] == "SYN-STUDY-001"
    assert build_calls == []


def test_read_only_off_loopback_caches_trial_app_across_multi_round_requests(tmp_path, monkeypatch):
    configured = _secret()
    monkeypatch.setenv("RBM_TRIAL_PASSWORD", configured)
    store_file = tmp_path / "ctq_plan.json"
    monkeypatch.setenv("RBM_CTQ_STORE", str(store_file))
    before_version = get_store().config_version

    build_calls = []
    real_build = trial_server.build_trial_app

    def spy_build(pw):
        build_calls.append(pw)
        return real_build(pw)

    monkeypatch.setattr(trial_server, "build_trial_app", spy_build)

    authed = _bearer(configured)
    results = []
    for server_host in ("0.0.0.0", "::", "192.0.2.10"):
        st_get, _, body_get = _parse_http(
            _run_asgi(open_demo_app, _http_scope("GET", RECORD, server=(server_host, 80), headers=authed))
        )
        assert st_get == 200
        results.append(json.loads(body_get.decode("utf-8"))["data"]["risk"])

        st_trial, hdr_trial, body_trial = _parse_http(
            _run_asgi(open_demo_app, _http_scope("GET", "/trial", server=(server_host, 80), headers=authed))
        )
        assert st_trial == 200
        assert b"SYN-STUDY-001" in body_trial

        st_head, hdr_head, body_head = _parse_http(
            _run_asgi(open_demo_app, _http_scope("HEAD", "/trial", server=(server_host, 80), headers=authed))
        )
        assert st_head == 200
        assert body_head == b""
        assert hdr_head["content-length"] == hdr_trial["content-length"]

    # Built exactly once for this secret across all 9 off-loopback requests!
    assert len(build_calls) == 1
    assert all(r["id"] == "RSK-KRI-101" and r["studyId"] == "SYN-STUDY-001" for r in results)
    assert get_store().config_version == before_version
    assert not store_file.exists()

    # Rotating password invalidates cache once and reuses new instance
    rotated = _secret()
    monkeypatch.setenv("RBM_TRIAL_PASSWORD", rotated)
    st_old, _, _ = _parse_http(
        _run_asgi(open_demo_app, _http_scope("GET", RECORD, server=("0.0.0.0", 80), headers=authed))
    )
    assert st_old == 401
    st_new, _, _ = _parse_http(
        _run_asgi(open_demo_app, _http_scope("GET", RECORD, server=("0.0.0.0", 80), headers=_bearer(rotated)))
    )
    assert st_new == 200
    assert len(build_calls) == 2

    # Unsetting password fails closed immediately
    monkeypatch.delenv("RBM_TRIAL_PASSWORD", raising=False)
    st_unset, _, _ = _parse_http(
        _run_asgi(open_demo_app, _http_scope("GET", RECORD, server=("0.0.0.0", 80), headers=_bearer(rotated)))
    )
    assert st_unset == 401
    assert len(build_calls) == 3


# ---------------------------------------------------------------------------
# SYN Boundary Cases: Upgrade headers, loopback vs non-loopback client/server
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "upgrade_headers",
    [
        [(b"Upgrade", b"websocket")],
        [(b"upgrade", b"h2c")],
        [(b"UpGrAdE", b"TLS/1.2")],
        [(b"UPGRADE", b"")],
        [(b"Connection", b"Upgrade")],
        [(b"connection", b"keep-alive, Upgrade")],
        [(b"CONNECTION", b"close, upgrade")],
        [(b"Connection", b"keep-alive"), (b"connection", b"Upgrade")],
        [(b"Upgrade", b"websocket"), (b"Connection", b"Upgrade")],
    ],
)
@pytest.mark.parametrize("with_auth", [False, True])
def test_upgrade_headers_rejected_fail_closed_on_trial_and_off_loopback(
    monkeypatch, upgrade_headers, with_auth
):
    configured = _secret()
    monkeypatch.setenv("RBM_TRIAL_PASSWORD", configured)
    headers = (_bearer(configured) if with_auth else []) + upgrade_headers

    # Direct trial_app
    app = build_trial_app(configured)
    st1, _, body1 = _parse_http(
        _run_asgi(app, _http_scope("GET", "/trial", server=("127.0.0.1", 8000), headers=headers))
    )
    assert st1 == 403
    assert json.loads(body1.decode("utf-8")) == {"detail": "protocol upgrade not allowed"}

    # ReadOnlyOffLoopback (public server)
    st2, _, body2 = _parse_http(
        _run_asgi(open_demo_app, _http_scope("GET", RECORD, server=("0.0.0.0", 80), headers=headers))
    )
    assert st2 == 403
    assert json.loads(body2.decode("utf-8")) == {"detail": "protocol upgrade not allowed"}


@pytest.mark.parametrize(
    "normal_headers",
    [
        [(b"Connection", b"keep-alive")],
        [(b"connection", b"close")],
        [(b"X-Upgrade-Note", b"keep-alive")],
    ],
)
def test_non_upgrade_connection_headers_allowed(monkeypatch, normal_headers):
    configured = _secret()
    monkeypatch.setenv("RBM_TRIAL_PASSWORD", configured)
    headers = _bearer(configured) + normal_headers

    st, _, _ = _parse_http(
        _run_asgi(open_demo_app, _http_scope("GET", "/trial", server=("0.0.0.0", 80), headers=headers))
    )
    assert st == 200


@pytest.mark.parametrize(
    "client_addr",
    [("127.0.0.1", 54321), ("::1", 54321), ("192.0.2.8", 54321), ("203.0.113.42", 54321)],
)
def test_client_address_boundary_loopback_and_non_loopback(monkeypatch, client_addr):
    configured = _secret()
    monkeypatch.setenv("RBM_TRIAL_PASSWORD", configured)

    # Off-loopback server enforces auth & whitelist regardless of client address
    st_unauth, _, _ = _parse_http(
        _run_asgi(open_demo_app, _http_scope("GET", "/api/health", server=("0.0.0.0", 80), client=client_addr))
    )
    assert st_unauth == 401

    st_authed_trial, _, _ = _parse_http(
        _run_asgi(
            open_demo_app,
            _http_scope("GET", "/trial", server=("0.0.0.0", 80), client=client_addr, headers=_bearer(configured)),
        )
    )
    assert st_authed_trial == 200

    st_authed_non_wl, _, _ = _parse_http(
        _run_asgi(
            open_demo_app,
            _http_scope("GET", "/api/health", server=("0.0.0.0", 80), client=client_addr, headers=_bearer(configured)),
        )
    )
    assert st_authed_non_wl == 404

    # Loopback server keeps local demo open
    st_loopback, _, _ = _parse_http(
        _run_asgi(open_demo_app, _http_scope("GET", "/api/health", server=("127.0.0.1", 80), client=client_addr))
    )
    assert st_loopback == 200


def test_unknown_asgi_scope_type_fails_closed_without_forwarding():
    configured = _secret()
    app = build_trial_app(configured)

    msgs_trial = _run_asgi(app, {"type": "custom.protocol", "server": ("0.0.0.0", 80)})
    assert msgs_trial == []

    msgs_public = _run_asgi(open_demo_app, {"type": "custom.protocol", "server": ("0.0.0.0", 80)})
    assert msgs_public == []


# ---------------------------------------------------------------------------
# SYN Negative (Fail-Closed) Cases: WebSocket, Write Methods, Unauthenticated
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("path", ["/", "/trial", RECORD, "/api/health"])
@pytest.mark.parametrize("with_auth", [False, True])
def test_websocket_scope_explicitly_closed_on_trial_app(path, with_auth):
    configured = _secret()
    app = build_trial_app(configured)
    headers = _bearer(configured) if with_auth else []

    msgs = _run_asgi(app, _ws_scope(path, server=("127.0.0.1", 8000), headers=headers))
    assert msgs == [{"type": "websocket.close", "code": 1008}]


def test_websocket_handshake_rejected_via_testclient():
    configured = _secret()
    client = TestClient(build_trial_app(configured))
    with pytest.raises(WebSocketDisconnect) as exc_info:
        with client.websocket_connect("/trial", headers={"Authorization": f"Bearer {configured}"}):
            pass
    assert exc_info.value.code == 1008


@pytest.mark.parametrize("server_host", ["0.0.0.0", "::", "192.0.2.10"])
@pytest.mark.parametrize("skip_flag", [False, True])
def test_websocket_scope_explicitly_closed_on_read_only_off_loopback(monkeypatch, server_host, skip_flag):
    configured = _secret()
    monkeypatch.setenv("RBM_TRIAL_PASSWORD", configured)
    extensions = {"rbm.skip_public_guard": True} if skip_flag else None

    msgs = _run_asgi(
        open_demo_app,
        _ws_scope(
            RECORD,
            server=(server_host, 80),
            headers=_bearer(configured),
            extensions=extensions,
        ),
    )
    assert msgs == [{"type": "websocket.close", "code": 1008}]


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
@pytest.mark.parametrize(
    "path",
    ["/trial", RECORD, "/api/rbqm/thresholds", "/api/rbqm/risks/RSK-KRI-101/transitions", "/api/ctq/extract"],
)
def test_write_methods_deterministically_rejected_with_zero_writeback(tmp_path, monkeypatch, method, path):
    configured = _secret()
    monkeypatch.setenv("RBM_TRIAL_PASSWORD", configured)
    store_file = tmp_path / "ctq_plan.json"
    monkeypatch.setenv("RBM_CTQ_STORE", str(store_file))
    before_version = get_store().config_version
    authed = _bearer(configured)
    app = build_trial_app(configured)

    # Unauthenticated write -> 401
    st_unauth_t, _, _ = _parse_http(_run_asgi(app, _http_scope(method, path, server=("0.0.0.0", 80)), body=b"{}"))
    assert st_unauth_t == 401
    st_unauth_p, _, _ = _parse_http(
        _run_asgi(open_demo_app, _http_scope(method, path, server=("0.0.0.0", 80)), body=b"{}")
    )
    assert st_unauth_p == 401

    # Authenticated write -> 405
    st_auth_t, _, body_t = _parse_http(
        _run_asgi(app, _http_scope(method, path, server=("0.0.0.0", 80), headers=authed), body=b"{}")
    )
    assert st_auth_t == 405
    assert json.loads(body_t.decode("utf-8")) == {"detail": "method not allowed"}

    st_auth_p, _, body_p = _parse_http(
        _run_asgi(open_demo_app, _http_scope(method, path, server=("0.0.0.0", 80), headers=authed), body=b"{}")
    )
    assert st_auth_p == 405
    assert json.loads(body_p.decode("utf-8")) == {"detail": "method not allowed"}

    assert get_store().config_version == before_version
    assert not store_file.exists()

"""Trial process entry. Decides the bind, then serves the existing synthetic API."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import html
import json
import os
import sys
from base64 import b64decode

import uvicorn

from src.api.main import app as api_app
from src.rbqm.service import get_store
from src.rbqm.synthetic import DISCLAIMER
from src.trial.bind import BindRefused, assert_bind_allowed, normalize_secret

RECORD_ID = "RSK-KRI-101"
PROCESS_NAME = "rbm-synthetic-trial"
READ_PATHS = {"/", "/trial", "/trial/", f"/api/rbqm/risks/{RECORD_ID}"}


def _digest(value: str) -> bytes:
    return hashlib.sha256(value.encode("utf-8")).digest()


def extract_secret(authorization: str | None) -> str:
    if authorization is None:
        return ""
    parts = authorization.split(" ", 1)
    if len(parts) != 2:
        return ""
    scheme, rest = parts[0], parts[1].strip()
    if rest == "":
        return ""
    if scheme.lower() == "bearer":
        return rest
    if scheme.lower() != "basic":
        return ""
    try:
        decoded = b64decode(rest, validate=True).decode("utf-8")
    except (ValueError, UnicodeDecodeError):
        return ""
    if ":" not in decoded:
        return ""
    return decoded.split(":", 1)[1]


def credentials_match(authorization: str | None, password: str | None) -> bool:
    expected = normalize_secret(password)
    presented = extract_secret(authorization)
    if expected is None or presented == "":
        return False
    return hmac.compare_digest(_digest(presented), _digest(expected))


def _header(scope: dict, name: str) -> str | None:
    target = name.lower().encode("latin-1")
    for key, value in scope.get("headers") or []:
        if key.lower() == target:
            return value.decode("latin-1")
    return None


def _is_upgrade_request(scope: dict) -> bool:
    for key, value in scope.get("headers") or []:
        lower_key = key.lower()
        if lower_key == b"upgrade":
            return True
        if lower_key == b"connection":
            tokens = [token.strip() for token in value.decode("latin-1").lower().split(",")]
            if "upgrade" in tokens:
                return True
    return False


async def _send_http_response(
    send,
    method: str,
    status: int,
    headers: list[tuple[bytes, bytes]],
    body: bytes,
) -> None:
    await send({"type": "http.response.start", "status": status, "headers": headers})
    await send({
        "type": "http.response.body",
        "body": b"" if method == "HEAD" else body,
        "more_body": False,
    })


def _head_only_send(send):
    async def wrapped_send(message: dict) -> None:
        if message.get("type") == "http.response.body":
            if message.get("more_body", False):
                return
            await send({"type": "http.response.body", "body": b"", "more_body": False})
            return
        await send(message)

    return wrapped_send


def render_trial_page() -> str:
    detail = get_store().risk_detail(RECORD_ID)
    risk = detail["risk"]
    study_id = str(risk["studyId"])
    site_id = str(risk["siteId"])
    if not study_id.startswith("SYN-") or not site_id.startswith("SYN-"):
        raise RuntimeError("trial record is not a fully synthetic SYN-* record")
    payload = {
        "id": risk["id"],
        "studyId": study_id,
        "siteId": site_id,
        "scope": risk["scope"],
        "title": risk["title"],
        "metric": risk["metric"],
        "metricValue": risk["metricValue"],
        "unit": risk["unit"],
        "status": risk["status"],
        "readOnly": True,
        "writesStudyQtl": False,
        "mergesThresholdSets": False,
        "claimsClinicalOrRegulatoryOptimum": False,
    }
    record_json = html.escape(json.dumps(payload, ensure_ascii=False, indent=2))
    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>合成交互试用</title>
</head>
<body>
  <h1>合成交互试用</h1>
  <p>{html.escape(DISCLAIMER)}</p>
  <p>这里的数据是 SYN-* 合成记录，不是真实临床试验，也不是监管证据。</p>
  <p>点击下面的按钮只读展示这一条已经存在的合成记录。页面不提交表单，不改状态。</p>
  <ul>
    <li>不写研究级 QTL。</li>
    <li>不合并 CtQ 计划阈值和 RBQM 阈值这两套界限。</li>
    <li>不声称临床最优或监管最优。</li>
    <li>不展开成整套风险平台。</li>
  </ul>
  <p>GitHub Pages 上的静态演示不是这个试用进程，也不要求登录。</p>
  <button type="button" id="open-record">打开这条合成记录（只读）</button>
  <section id="record" hidden>
    <h2>只读合成记录</h2>
    <p>记录 {html.escape(str(risk["id"]))}，研究 {html.escape(study_id)}，中心 {html.escape(site_id)}。</p>
    <p>范围是 {html.escape(str(risk["scope"]))}。这次点击只展示，不写入研究级 QTL。</p>
    <pre>{record_json}</pre>
  </section>
  <script>
    document.getElementById("open-record").addEventListener("click", function (event) {{
      event.preventDefault();
      document.getElementById("record").hidden = false;
    }});
  </script>
</body>
</html>
"""


def _send_json(status: int, payload: dict, extra_headers: list[tuple[bytes, bytes]] | None = None):
    body = json.dumps(payload).encode("utf-8")
    headers = [
        (b"content-type", b"application/json"),
        (b"cache-control", b"no-store"),
        (b"content-length", str(len(body)).encode("ascii")),
    ]
    if extra_headers:
        headers.extend(extra_headers)
    return body, headers, status


def build_trial_app(password: str | None):
    """ASGI app: authenticate, then serve only the one synthetic read."""

    async def trial_app(scope, receive, send):
        scope_type = scope.get("type")
        if scope_type == "lifespan":
            await api_app(scope, receive, send)
            return
        if scope_type == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        if scope_type != "http":
            return
        method = str(scope.get("method", "GET")).upper()
        if _is_upgrade_request(scope):
            body, headers, status = _send_json(403, {"detail": "protocol upgrade not allowed"})
            await _send_http_response(send, method, status, headers, body)
            return
        if not credentials_match(_header(scope, "authorization"), password):
            body, headers, status = _send_json(
                401,
                {"detail": "unauthorized"},
                [(b"www-authenticate", b'Basic realm="rbm-synthetic-trial", Bearer')],
            )
            await _send_http_response(send, method, status, headers, body)
            return
        path = scope.get("path", "")
        if method not in {"GET", "HEAD"} or path not in READ_PATHS:
            status = 405 if method not in {"GET", "HEAD"} else 404
            detail = "method not allowed" if status == 405 else "not found"
            body, headers, status = _send_json(status, {"detail": detail})
            await _send_http_response(send, method, status, headers, body)
            return
        if path in {"/", "/trial", "/trial/"}:
            body = render_trial_page().encode("utf-8")
            await _send_http_response(
                send,
                method,
                200,
                [
                    (b"content-type", b"text/html; charset=utf-8"),
                    (b"cache-control", b"no-store"),
                    (b"content-length", str(len(body)).encode("ascii")),
                ],
                body,
            )
            return
        raw_extensions = scope.get("extensions")
        forwarded_extensions = dict(raw_extensions) if isinstance(raw_extensions, dict) else {}
        forwarded_extensions["rbm.skip_public_guard"] = True
        forwarded_scope = {**scope, "extensions": forwarded_extensions}
        effective_send = _head_only_send(send) if method == "HEAD" else send
        await api_app(forwarded_scope, receive, effective_send)

    return trial_app


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog=PROCESS_NAME)
    parser.add_argument("--host", default=None)
    parser.add_argument("--port", type=int, default=None)
    args = parser.parse_args(argv)
    if args.host is None:
        args.host = os.environ.get("RBM_TRIAL_HOST", "127.0.0.1")
    if args.port is None:
        raw_port = os.environ.get("RBM_TRIAL_PORT")
        args.port = int(raw_port) if raw_port else 8000
    return args


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    password = os.environ.get("RBM_TRIAL_PASSWORD")
    try:
        assert_bind_allowed(args.host, password)
    except BindRefused as exc:
        sys.stderr.write(f"{exc}\n")
        return 2
    uvicorn.run(
        build_trial_app(password),
        host=args.host,
        port=args.port,
        log_level="info",
    )
    return 0

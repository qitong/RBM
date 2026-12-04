"""Trial process entry. Decides the bind, then serves the existing synthetic API."""

from __future__ import annotations

import argparse
import hashlib
import hmac
import html
import ipaddress
import json
import os
import sys
from base64 import b64decode

import uvicorn

from src.api.main import app as api_app
from src.rbqm.service import get_store
from src.rbqm.synthetic import DISCLAIMER

RECORD_ID = "RSK-KRI-101"
PROCESS_NAME = "rbm-synthetic-trial"


class BindRefused(RuntimeError):
    """The process must not open a socket."""


def normalize_secret(value: str | None) -> str | None:
    if value is None:
        return None
    if value.strip() == "":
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


def build_trial_app(password: str | None):
    """ASGI app: authenticate every request, then show one record or the existing API."""

    async def trial_app(scope, receive, send):
        if scope["type"] != "http":
            await api_app(scope, receive, send)
            return
        if not credentials_match(_header(scope, "authorization"), password):
            body = b'{"detail":"unauthorized"}'
            await send({
                "type": "http.response.start",
                "status": 401,
                "headers": [
                    (b"content-type", b"application/json"),
                    (b"www-authenticate", b'Basic realm="rbm-synthetic-trial", Bearer'),
                    (b"cache-control", b"no-store"),
                    (b"content-length", str(len(body)).encode("ascii")),
                ],
            })
            await send({"type": "http.response.body", "body": body})
            return
        path = scope.get("path", "")
        if path in {"/", "/trial", "/trial/"}:
            body = render_trial_page().encode("utf-8")
            await send({
                "type": "http.response.start",
                "status": 200,
                "headers": [
                    (b"content-type", b"text/html; charset=utf-8"),
                    (b"cache-control", b"no-store"),
                    (b"content-length", str(len(body)).encode("ascii")),
                ],
            })
            await send({"type": "http.response.body", "body": body})
            return
        await api_app(scope, receive, send)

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

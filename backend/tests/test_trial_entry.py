import json
import os
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from base64 import b64encode
from pathlib import Path
from secrets import token_hex

import pytest
from fastapi.testclient import TestClient

from src.api.main import app as open_demo_app
from src.rbqm.service import get_store
from src.trial.server import (
    BindRefused,
    assert_bind_allowed,
    build_trial_app,
    main,
    parse_args,
)

BACKEND = Path(__file__).resolve().parents[1]
PROTOCOL = Path(__file__).resolve().parents[0] / "fixtures" / "synthetic_mist_protocol.txt"

RECORD = "/api/rbqm/risks/RSK-KRI-101"


def secret() -> str:
    return token_hex(16)


def bearer(value: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {value}"}


def basic(user: str, password: str) -> dict[str, str]:
    token = b64encode(f"{user}:{password}".encode("utf-8")).decode("ascii")
    return {"Authorization": f"Basic {token}"}


def test_missing_password_is_401():
    client = TestClient(build_trial_app(None))
    response = client.get(RECORD)
    assert response.status_code == 401
    assert response.json()["detail"] == "unauthorized"

    blank = TestClient(build_trial_app("   "))
    assert blank.get("/trial").status_code == 401


def test_empty_credentials_are_401():
    client = TestClient(build_trial_app(secret()))
    assert client.get(RECORD).status_code == 401
    assert client.get(RECORD, headers={"Authorization": "Bearer"}).status_code == 401
    assert client.get(RECORD, headers={"Authorization": "Bearer "}).status_code == 401
    assert client.get(RECORD, headers=basic("trial", "")).status_code == 401
    assert client.get(RECORD, headers=basic("", "")).status_code == 401


def test_wrong_password_is_401():
    configured = secret()
    presented = secret()
    client = TestClient(build_trial_app(configured))
    response = client.get(RECORD, headers=bearer(presented))
    assert response.status_code == 401
    assert configured not in response.text
    assert presented not in response.text
    basic_response = client.get(RECORD, headers=basic("trial", presented))
    assert basic_response.status_code == 401
    assert presented not in basic_response.text


def test_correct_password_reads_one_synthetic_record():
    configured = secret()
    client = TestClient(build_trial_app(configured))
    response = client.get(RECORD, headers=bearer(configured))
    assert response.status_code == 200
    risk = response.json()["data"]["risk"]
    assert risk["id"] == "RSK-KRI-101"
    assert risk["studyId"] == "SYN-STUDY-001"
    assert risk["siteId"] == "SYN-SITE-101"
    assert response.json()["isSynthetic"] is True
    assert configured not in response.text

    page = client.get("/trial", headers=basic("trial", configured))
    assert page.status_code == 200
    assert "RSK-KRI-101" in page.text
    assert "SYN-STUDY-001" in page.text
    assert "SYN-SITE-101" in page.text
    assert "只读" in page.text
    assert "不写研究级 QTL" in page.text
    assert "不合并" in page.text
    assert "不声称临床最优或监管最优" in page.text
    assert "<form" not in page.text
    assert configured not in page.text


def test_existing_demo_api_stays_open():
    response = TestClient(open_demo_app).get("/api/health")
    assert response.status_code == 200


def test_default_bind_is_loopback(monkeypatch):
    monkeypatch.delenv("RBM_TRIAL_HOST", raising=False)
    monkeypatch.delenv("RBM_TRIAL_PORT", raising=False)
    args = parse_args([])
    assert args.host == "127.0.0.1"
    assert args.port == 8000


def test_bind_guard_does_not_open_a_socket(monkeypatch):
    def blocked(*_args, **_kwargs):
        raise AssertionError("socket opened")

    monkeypatch.setattr(socket, "socket", blocked)
    configured = secret()
    assert_bind_allowed("127.0.0.1", None)
    assert_bind_allowed("localhost", None)
    assert_bind_allowed("0.0.0.0", configured)
    assert_bind_allowed("::", configured)
    with pytest.raises(BindRefused):
        assert_bind_allowed("0.0.0.0", None)
    with pytest.raises(BindRefused):
        assert_bind_allowed("::", "   ")
    with pytest.raises(BindRefused):
        assert_bind_allowed("192.0.2.10", None)


def test_main_refuses_wildcard_without_listening(monkeypatch):
    def fail_run(*_args, **_kwargs):
        raise AssertionError("uvicorn was called")

    monkeypatch.setattr("src.trial.server.uvicorn.run", fail_run)
    monkeypatch.delenv("RBM_TRIAL_PASSWORD", raising=False)
    for host in ("0.0.0.0", "::"):
        assert main(["--host", host, "--port", "9"]) == 2


def test_main_with_password_does_not_bind_wildcard(monkeypatch):
    calls = []
    monkeypatch.setenv("RBM_TRIAL_PASSWORD", secret())
    monkeypatch.setattr(
        "src.trial.server.uvicorn.run",
        lambda app, **kwargs: calls.append(kwargs),
    )
    assert main(["--host", "0.0.0.0", "--port", "9"]) == 0
    assert calls == [{"host": "0.0.0.0", "port": 9, "log_level": "info"}]


def env_without_password() -> dict[str, str]:
    env = os.environ.copy()
    env.pop("RBM_TRIAL_PASSWORD", None)
    return env


def free_port() -> int:
    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    sock.close()
    return port


def assert_port_closed(port: int) -> None:
    for family, address in ((socket.AF_INET, "127.0.0.1"), (socket.AF_INET6, "::1")):
        probe = socket.socket(family, socket.SOCK_STREAM)
        probe.settimeout(0.2)
        try:
            assert probe.connect_ex((address, port)) != 0
        except OSError:
            pass
        finally:
            probe.close()


@pytest.mark.parametrize("host", ["0.0.0.0", "::"])
def test_demo_entry_refuses_wildcard_without_password(host):
    port = free_port()
    assert port != 8611
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "src.api.main:app", "--host", host, "--port", str(port)],
        cwd=BACKEND,
        env=env_without_password(),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        stdout, stderr = proc.communicate(timeout=8)
    except subprocess.TimeoutExpired:
        proc.kill()
        proc.communicate()
        raise AssertionError("uvicorn stayed up on a wildcard host")
    assert proc.returncode == 2
    assert "without a configured trial password" in stderr
    assert stdout == "" or "Uvicorn running" not in stdout
    assert_port_closed(port)


def test_loopback_demo_stays_open_without_password():
    port = free_port()
    proc = subprocess.Popen(
        [sys.executable, "-m", "uvicorn", "src.api.main:app", "--host", "127.0.0.1", "--port", str(port)],
        cwd=BACKEND,
        env=env_without_password(),
        stdout=subprocess.DEVNULL,
        stderr=subprocess.PIPE,
        text=True,
    )
    try:
        deadline = time.time() + 10
        seen = False
        while time.time() < deadline:
            if proc.poll() is not None:
                err = proc.stderr.read() if proc.stderr is not None else ""
                raise AssertionError(f"loopback demo exited {proc.returncode}: {err}")
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=0.3) as resp:
                    body = json.loads(resp.read().decode())
                seen = resp.status == 200 and body == {"status": "ok"}
                if seen:
                    break
            except (urllib.error.URLError, TimeoutError, json.JSONDecodeError):
                time.sleep(0.1)
        assert seen
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()


def test_authenticated_trial_rejects_writes(tmp_path, monkeypatch):
    configured = secret()
    store = tmp_path / "plan.json"
    monkeypatch.setenv("RBM_CTQ_STORE", str(store))
    client = TestClient(build_trial_app(configured))
    headers = bearer(configured)
    before = get_store().config_version
    threshold = client.post("/api/rbqm/thresholds", headers=headers, json={
        "operator": "合成质量员甲",
        "rules": [{
            "scope": "site_kri",
            "ctqId": "CTQ-ICF",
            "metric": "informed_consent_sd",
            "dimension": "INFORMED CONSENT",
            "unit": "SD",
            "warningThreshold": 2,
            "actionThreshold": 3,
            "weight": 0.25,
            "rationale": "合成",
        }],
    })
    assert threshold.status_code == 405
    assert get_store().config_version == before
    protocol = PROTOCOL.read_text(encoding="utf-8")
    writes = [
        ("/api/ctq/extract", {"protocolText": protocol}),
        ("/api/ctq/drafts/DR-0001/approve", {"operator": "合成", "decisions": []}),
        ("/api/ctq/drafts/DR-0001/reject", {"operator": "合成", "reason": "不批准"}),
        ("/api/ctq/active/rollback", {"operator": "合成", "reason": "不回滚"}),
    ]
    for path, payload in writes:
        response = client.post(path, headers=headers, json=payload)
        assert response.status_code == 405
    assert not store.exists()
    record = client.get(RECORD, headers=headers)
    assert record.status_code == 200
    assert record.json()["data"]["risk"]["id"] == "RSK-KRI-101"
    page = client.get("/trial", headers=headers)
    assert "SYN-*" in page.text
    assert "只读" in page.text
    assert "不写研究级 QTL" in page.text
    assert "不合并" in page.text
    assert "不声称临床最优或监管最优" in page.text

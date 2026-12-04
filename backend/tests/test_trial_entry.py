import socket
from base64 import b64encode
from secrets import token_hex

import pytest
from fastapi.testclient import TestClient

from src.api.main import app as open_demo_app
from src.trial.server import (
    BindRefused,
    assert_bind_allowed,
    build_trial_app,
    main,
    parse_args,
)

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

"""SYN positive, boundary, and fail-closed tests for dual-store combined audit."""

from __future__ import annotations

import asyncio
import copy
import errno
import json
import re
import threading
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq import service as ctq_service
from src.ctq.service import reset_store as reset_ctq, store_path as ctq_store_path
from src.rbqm.combined_audit import (
    COMBINED_AUDIT_WATERMARK,
    CTQ_EMPTY_NOTICE,
    NON_PART11_NOTICE,
    render_combined_audit_markdown,
)
from src.rbqm.service import Store, get_store, reset_store as reset_rbqm

FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
MIST_PROTOCOL = FIXTURE.read_text(encoding="utf-8")
UTC_STAMP_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")

client = TestClient(app)


@pytest.fixture(autouse=True)
def _clean_stores(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "ctq-monitoring-plan.json"))
    reset_ctq()
    reset_rbqm()
    yield
    reset_ctq()
    reset_rbqm()


def _freeze() -> dict:
    store = get_store()
    path = ctq_store_path()
    return {
        "ctq_exists": path.exists(),
        "ctq_bytes": path.read_bytes() if path.exists() else None,
        "ctq_drafts": copy.deepcopy(ctq_service._STORE.drafts),
        "ctq_versions": copy.deepcopy(ctq_service._STORE.versions),
        "ctq_order": list(ctq_service._STORE.version_order),
        "ctq_events": copy.deepcopy(ctq_service._STORE.events),
        "ctq_seq": dict(ctq_service._STORE._seq),
        "rbqm_tick": store._tick,
        "rbqm_state": copy.deepcopy(store._state),
        "rbqm_obs": copy.deepcopy(store._exceedance_observations),
    }


def _raw_get(path: str, query: bytes) -> tuple[int, bytes]:
    status: dict[str, int] = {}
    chunks: list[bytes] = []

    async def receive():
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message):
        if message["type"] == "http.response.start":
            status["code"] = message["status"]
        elif message["type"] == "http.response.body":
            chunks.append(message.get("body", b""))

    scope = {
        "type": "http",
        "asgi": {"spec_version": "2.3", "version": "3.0"},
        "http_version": "1.1",
        "method": "GET",
        "scheme": "http",
        "path": path,
        "raw_path": path.encode("latin-1"),
        "query_string": query,
        "headers": [(b"host", b"testserver")],
        "client": ("127.0.0.1", 50000),
        "server": ("testserver", 80),
    }
    asyncio.run(app(scope, receive, send))
    return status["code"], b"".join(chunks)


def _seed_ctq_lifecycle(
    *,
    reject_reason: str = "合成驳回：等待次月复核",
    rollback_reason: str = "合成回滚：恢复首版界限",
) -> dict[str, str]:
    d1 = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()
    v1 = client.post(
        f"/api/ctq/drafts/{d1['draftId']}/approve",
        json={
            "operator": "审阅员-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 4,
                    "actionThreshold": 9,
                    "monitoringMethod": "CENTRAL_REVIEW",
                },
                {"candidateId": "QTL-01", "accept": False},
            ],
        },
    ).json()

    d2 = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()
    v2 = client.post(
        f"/api/ctq/drafts/{d2['draftId']}/approve",
        json={
            "operator": "审阅员-合成乙",
            "decisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 3,
                    "actionThreshold": 8,
                    "monitoringMethod": "CENTRAL_REVIEW",
                },
                {"candidateId": "QTL-01", "accept": False},
            ],
        },
    ).json()

    rb = client.post(
        "/api/ctq/active/rollback",
        json={
            "operator": "审阅员-合成丙",
            "reason": rollback_reason,
            "studyCode": "SYN-FICTION-MIST-001",
        },
    )
    assert rb.status_code == 200, rb.text

    d3 = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()
    rej = client.post(
        f"/api/ctq/drafts/{d3['draftId']}/reject",
        json={"operator": "审阅员-合成丁", "reason": reject_reason},
    )
    assert rej.status_code == 200, rej.text

    return {
        "draft1": d1["draftId"],
        "version1": v1["activeVersionId"],
        "draft2": d2["draftId"],
        "version2": v2["activeVersionId"],
        "draft3": d3["draftId"],
    }


def test_syn_positive_dual_store_union_and_export_consistency():
    ids = _seed_ctq_lifecycle()
    # Add an RBQM transition on SYN-STUDY-001 so both stores have fresh mutations
    tr = client.post(
        "/api/rbqm/risks/RSK-KRI-101/transitions",
        json={
            "toStatus": "Under_RCA",
            "operator": "中央监查员-合成",
            "operatorRole": "central_monitor",
            "rootCause": "合成根因：知情同意日期顺序核对",
        },
    )
    assert tr.status_code == 200

    legacy_before = client.get("/api/rbqm/audit").json()
    frozen = _freeze()

    resp = client.get("/api/rbqm/audit/combined")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["isSynthetic"] is True
    assert body["fallbackActive"] is False
    data = body["data"]
    assert data["physicalSeparationMaintained"] is True
    assert data["readOnly"] is True
    assert data["writesBack"] is False
    assert data["part11Certified"] is False
    assert data["aiSummaryDisabled"] is True
    assert data["watermark"] == COMBINED_AUDIT_WATERMARK
    assert data["nonPart11Notice"] == NON_PART11_NOTICE
    assert data["ctqStoreEmpty"] is False
    assert data["ctqEmptyNotice"] is None
    assert set(data["availableStudies"]) >= {"SYN-STUDY-001", "SYN-FICTION-MIST-001"}

    # 6 RBQM events (5 initial + 1 transition) + 7 CtQ events (3 extract + 2 approve + 1 rollback + 1 reject)
    assert data["rbqmEventCount"] == 6
    assert data["ctqEventCount"] == 7
    assert data["totalCount"] == 13
    assert len(data["events"]) == 13

    # Every event explicitly declares physical sourceStore and preserves provenance
    stores_seen = {item["sourceStore"] for item in data["events"]}
    assert stores_seen == {"rbqm", "ctq"}
    for item in data["events"]:
        assert item["sourceStore"] in ("rbqm", "ctq")
        assert isinstance(item["before"], dict)
        assert isinstance(item["after"], dict)
        assert isinstance(item["details"], dict)
        if item["sourceStore"] == "rbqm":
            assert item["sourceStoreLabel"] == "RBQM 风险库"
            assert item["configVersion"] is not None
            assert item["inputBatchHash"] is not None
            assert item["sourceHash"] is None
        else:
            assert item["sourceStoreLabel"] == "CtQ 监测计划"
            assert item["action"] in ("extract", "approve", "reject", "rollback")
            assert item["sourceHash"] is not None
            assert item["configVersion"] is None
            assert item["inputBatchHash"] is None

    # SYN-FICTION-MIST-001 spans BOTH stores (RBQM AUD-0005 on RSK-KRI-01 + 7 CtQ events)
    mist = client.get("/api/rbqm/audit/combined?studyId=SYN-FICTION-MIST-001").json()["data"]
    assert mist["rbqmEventCount"] == 1
    assert mist["ctqEventCount"] == 7
    assert mist["totalCount"] == 8
    assert {e["action"] for e in mist["events"] if e["sourceStore"] == "ctq"} == {
        "extract",
        "approve",
        "reject",
        "rollback",
    }

    # SYN-STUDY-001 has RBQM events only (0 CtQ events)
    study1 = client.get("/api/rbqm/audit/combined?studyId=SYN-STUDY-001").json()["data"]
    assert study1["rbqmEventCount"] == 5
    assert study1["ctqEventCount"] == 0

    # Source store, action, and entityId filters
    only_ctq = client.get("/api/rbqm/audit/combined?sourceStore=ctq").json()["data"]
    assert only_ctq["rbqmEventCount"] == 0
    assert only_ctq["ctqEventCount"] == 7

    only_rollback = client.get("/api/rbqm/audit/combined?action=rollback").json()["data"]
    assert only_rollback["totalCount"] == 1
    assert only_rollback["events"][0]["versionId"] == ids["version1"]
    assert only_rollback["events"][0]["before"]["activeVersionId"] == ids["version2"]
    assert only_rollback["events"][0]["after"]["activeVersionId"] == ids["version1"]

    by_entity = client.get(f"/api/rbqm/audit/combined?entityId={ids['version1']}").json()["data"]
    assert {item["action"] for item in by_entity["events"]} == {"approve", "rollback"}

    # JSON export and Markdown export match combined query 100%
    json_res = client.get("/api/rbqm/audit/export.json?studyId=SYN-FICTION-MIST-001")
    assert json_res.status_code == 200
    assert "attachment;" in json_res.headers["content-disposition"]
    assert "rbm-synthetic-combined-audit-SYN-FICTION-MIST-001-all.json" in json_res.headers["content-disposition"]
    exported_json = json_res.json()
    assert exported_json["ok"] is True
    assert exported_json["format"] == "json"
    assert exported_json["fallbackActive"] is False
    assert UTC_STAMP_RE.match(exported_json["exportedAt"])
    assert exported_json["events"] == mist["events"]
    assert exported_json["rbqmEventCount"] == mist["rbqmEventCount"]
    assert exported_json["ctqEventCount"] == mist["ctqEventCount"]

    md_res = client.get("/api/rbqm/audit/export.md?studyId=SYN-FICTION-MIST-001")
    assert md_res.status_code == 200
    assert md_res.headers["content-type"].startswith("text/markdown")
    assert "rbm-synthetic-combined-audit-SYN-FICTION-MIST-001-all.md" in md_res.headers["content-disposition"]
    md_text = md_res.text
    assert md_text.startswith(f"# {COMBINED_AUDIT_WATERMARK}\n")
    stamp_match = re.search(r"- exportedAt: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)", md_text)
    assert stamp_match is not None
    expected_md = render_combined_audit_markdown(mist, exported_at=stamp_match.group(1))
    assert md_text == expected_md

    # Legacy GET /api/rbqm/audit untouched & byte-level zero writeback on both stores
    assert client.get("/api/rbqm/audit").json() == legacy_before
    assert _freeze() == frozen


def test_boundary_empty_ctq_store_never_fabricates_events_or_creates_file():
    # Case 1: CtQ file does not exist
    assert not ctq_store_path().exists()
    frozen_missing = _freeze()
    res = client.get("/api/rbqm/audit/combined")
    assert res.status_code == 200
    data = res.json()["data"]
    assert data["ctqEventCount"] == 0
    assert data["ctqStoreEmpty"] is True
    assert data["ctqEmptyNotice"] == CTQ_EMPTY_NOTICE
    assert data["stores"]["ctq"]["storeStatus"] == "missing_file"
    assert all(e["sourceStore"] == "rbqm" for e in data["events"])
    assert not ctq_store_path().exists()
    assert _freeze() == frozen_missing

    # Case 2: CtQ file exists but is 0 bytes (initial empty file allowed)
    ctq_store_path().parent.mkdir(parents=True, exist_ok=True)
    ctq_store_path().write_text("", encoding="utf-8")
    frozen_empty = _freeze()
    res_empty = client.get("/api/rbqm/audit/combined")
    assert res_empty.status_code == 200
    empty_data = res_empty.json()["data"]
    assert empty_data["ctqEventCount"] == 0
    assert empty_data["ctqStoreEmpty"] is True
    assert empty_data["stores"]["ctq"]["storeStatus"] == "empty_file"
    assert _freeze() == frozen_empty

    # Case 3: CtQ file is valid empty JSON object ({}) or empty events list ({"events": []})
    for valid_empty in ("{}", '{"events": []}'):
        ctq_store_path().write_text(valid_empty, encoding="utf-8")
        frozen_empty_list = _freeze()
        res_empty_list = client.get("/api/rbqm/audit/combined")
        assert res_empty_list.status_code == 200
        assert res_empty_list.json()["data"]["ctqEventCount"] == 0
        assert res_empty_list.json()["data"]["ctqStoreEmpty"] is True
        assert res_empty_list.json()["data"]["stores"]["ctq"]["storeStatus"] == "empty_events"
        assert _freeze() == frozen_empty_list


def test_negative_corrupted_invalid_or_unreadable_ctq_file_fails_closed(monkeypatch):
    ctq_store_path().parent.mkdir(parents=True, exist_ok=True)
    endpoints = ("/api/rbqm/audit/combined", "/api/rbqm/audit/export.json", "/api/rbqm/audit/export.md")

    # 1) Corrupted JSON syntax -> 422 CTQ_STORE_CORRUPTED (never 200 empty archive)
    ctq_store_path().write_text("{broken-json", encoding="utf-8")
    frozen_bad_json = _freeze()
    for endpoint in endpoints:
        res = client.get(endpoint)
        assert res.status_code == 422, f"{endpoint} returned {res.status_code}: {res.text}"
        body = res.json()
        assert body["ok"] is False
        assert body["code"] == "CTQ_STORE_CORRUPTED"
    assert _freeze() == frozen_bad_json

    # 2) Invalid UTF-8 bytes -> 422 CTQ_STORE_CORRUPTED
    ctq_store_path().write_bytes(b"\xff\xfe\xfd")
    frozen_bad_bytes = _freeze()
    for endpoint in endpoints:
        res = client.get(endpoint)
        assert res.status_code == 422
        assert res.json()["code"] == "CTQ_STORE_CORRUPTED"
    assert _freeze() == frozen_bad_bytes

    # 3) Invalid schema: non-object top-level, events:null, events non-list, non-dict / empty dict / missing required fields
    invalid_schema_payloads = (
        '["not", "an", "object"]',
        '{"events": null}',
        '{"events": "not-a-list"}',
        '{"events": ["bad-entry"]}',
        '{"events": [{}]}',
        '{"events": [{"eventId": "EV-0001", "type": "unknown", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0001", "type": "extract", "at": "not-a-timestamp", "studyCode": "SYN-STUDY-001", "draftId": "DR-0001", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0001", "type": "extract", "at": "2026-12-26T00:00:00Z", "studyCode": "REAL-001", "draftId": "DR-0001", "sourceHash": "h1"}]}',
        # extract missing or blank sourceHash
        '{"events": [{"eventId": "EV-0001", "type": "extract", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "draftId": "DR-0001"}]}',
        '{"events": [{"eventId": "EV-0001", "type": "extract", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "draftId": "DR-0001", "sourceHash": "   "}]}',
        # approve missing versionId, missing/blank operator, or missing sourceHash
        '{"events": [{"eventId": "EV-0002", "type": "approve", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "operator": "审阅员", "draftId": "DR-0001", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0002", "type": "approve", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "draftId": "DR-0001", "versionId": "MP-0001", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0002", "type": "approve", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "operator": "", "draftId": "DR-0001", "versionId": "MP-0001", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0002", "type": "approve", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "operator": "审阅员", "draftId": "DR-0001", "versionId": "MP-0001"}]}',
        # reject missing/blank reason, missing operator, or missing sourceHash
        '{"events": [{"eventId": "EV-0003", "type": "reject", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "operator": "审阅员", "draftId": "DR-0001", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0003", "type": "reject", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "operator": "审阅员", "draftId": "DR-0001", "reason": "  ", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0003", "type": "reject", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "draftId": "DR-0001", "reason": "合成驳回", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0003", "type": "reject", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "operator": "审阅员", "draftId": "DR-0001", "reason": "合成驳回"}]}',
        # rollback missing toVersionId, missing operator, missing/blank reason, or missing sourceHash
        '{"events": [{"eventId": "EV-0004", "type": "rollback", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "operator": "审阅员", "fromVersionId": "MP-0002", "reason": "合成回滚", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0004", "type": "rollback", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "fromVersionId": "MP-0002", "toVersionId": "MP-0001", "reason": "合成回滚", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0004", "type": "rollback", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "operator": "审阅员", "fromVersionId": "MP-0002", "toVersionId": "MP-0001", "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0004", "type": "rollback", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "operator": "审阅员", "fromVersionId": "MP-0002", "toVersionId": "MP-0001", "reason": 123, "sourceHash": "h1"}]}',
        '{"events": [{"eventId": "EV-0004", "type": "rollback", "at": "2026-12-26T00:00:00Z", "studyCode": "SYN-STUDY-001", "operator": "审阅员", "fromVersionId": "MP-0002", "toVersionId": "MP-0001", "reason": "合成回滚"}]}',
    )
    for invalid_payload in invalid_schema_payloads:
        ctq_store_path().write_text(invalid_payload, encoding="utf-8")
        frozen_schema = _freeze()
        for endpoint in endpoints:
            res = client.get(endpoint)
            assert res.status_code == 422, f"{endpoint} on {invalid_payload} returned {res.status_code}: {res.text}"
            body = res.json()
            assert body["ok"] is False
            assert body["code"] == "CTQ_STORE_INVALID_SCHEMA"
        assert _freeze() == frozen_schema

    # 4) Unreadable CtQ file (read_text OSError) -> 500 CTQ_STORE_UNREADABLE
    ctq_store_path().write_text('{"events": []}', encoding="utf-8")
    frozen_unreadable = _freeze()
    original_read_text = Path.read_text

    def _raise_read_permission(self: Path, *args, **kwargs):
        if self == ctq_store_path():
            raise PermissionError("simulated unreadable CtQ file on read_text")
        return original_read_text(self, *args, **kwargs)

    monkeypatch.setattr(Path, "read_text", _raise_read_permission)
    for endpoint in endpoints:
        res = client.get(endpoint)
        assert res.status_code == 500
        body = res.json()
        assert body["ok"] is False
        assert body["code"] == "CTQ_STORE_UNREADABLE"
    monkeypatch.setattr(Path, "read_text", original_read_text)
    assert _freeze() == frozen_unreadable

    # 5) Unreadable CtQ file during path.exists() / stat() (PermissionError) -> 500 CTQ_STORE_UNREADABLE
    original_exists = Path.exists

    def _raise_exists_permission(self: Path, *args, **kwargs):
        if self == ctq_store_path():
            raise PermissionError("simulated stat/exists permission error on CtQ path")
        return original_exists(self, *args, **kwargs)

    monkeypatch.setattr(Path, "exists", _raise_exists_permission)
    for endpoint in endpoints:
        res = client.get(endpoint)
        assert res.status_code == 500
        body = res.json()
        assert body["ok"] is False
        assert body["code"] == "CTQ_STORE_UNREADABLE"
    monkeypatch.setattr(Path, "exists", original_exists)

    original_stat = Path.stat

    def _raise_stat_permission(self: Path, *args, **kwargs):
        if self == ctq_store_path():
            raise PermissionError(errno.EACCES, "simulated stat permission error on CtQ path")
        return original_stat(self, *args, **kwargs)

    monkeypatch.setattr(Path, "stat", _raise_stat_permission)
    for endpoint in endpoints:
        res = client.get(endpoint)
        assert res.status_code == 500
        body = res.json()
        assert body["ok"] is False
        assert body["code"] == "CTQ_STORE_UNREADABLE"
    monkeypatch.setattr(Path, "stat", original_stat)
    assert _freeze() == frozen_unreadable


def test_boundary_markdown_escaping_and_zero_match_empty_archive():
    tricky_reject = "包含,逗号|竖线\n换行与`反引号`和```围栏```以及[链接](x)*斜体*<script>alert(1)</script>"
    tricky_rollback = "回滚#标题\r\n第二行|单元格_下划线"
    _seed_ctq_lifecycle(reject_reason=tricky_reject, rollback_reason=tricky_rollback)

    frozen = _freeze()
    md_res = client.get("/api/rbqm/audit/export.md?sourceStore=ctq")
    assert md_res.status_code == 200
    md = md_res.text

    # Table rows must remain single-line, pipe-escaped, AND preserve multiline semantics via <br>
    table_lines = [line for line in md.splitlines() if line.startswith("| ") and "EV-" in line]
    assert len(table_lines) == 7
    for row in table_lines:
        # Unescaped pipes count must always be 9 (8 columns + outer borders)
        unescaped_pipes = len(re.findall(r"(?<!\\)\|", row))
        assert unescaped_pipes == 9
    assert r"\|竖线<br>换行与\`反引号\`" in md
    assert r"回滚\#标题<br>第二行\|单元格\_下划线" in md
    assert r"\<script\>" in md
    # Detail section preserves full raw multiline description losslessly inside dynamic text fence
    assert "````text\n人工驳回草稿 DR-0003：包含,逗号|竖线\n换行与`反引号`和```围栏```以及[链接](x)*斜体*<script>alert(1)</script>。\n````" in md
    assert "```text\n监测计划从 MP-0002 回滚至 MP-0001：回滚#标题\n第二行|单元格_下划线。\n```" in md
    # Dynamic backtick fence protects triple backticks inside JSON payload
    assert "````json" in md

    # Zero-match query returns deterministic empty archive for both JSON and Markdown
    empty_json = client.get("/api/rbqm/audit/export.json?studyId=SYN-STUDY-999")
    assert empty_json.status_code == 200
    ej = empty_json.json()
    assert ej["totalCount"] == 0
    assert ej["rbqmEventCount"] == 0
    assert ej["ctqEventCount"] == 0
    assert ej["events"] == []
    assert ej["watermark"] == COMBINED_AUDIT_WATERMARK

    empty_md = client.get("/api/rbqm/audit/export.md?studyId=SYN-STUDY-999")
    assert empty_md.status_code == 200
    assert COMBINED_AUDIT_WATERMARK in empty_md.text
    assert "- totalCount: 0" in empty_md.text
    assert "匹配 0 条审计事件（确定性空归档）" in empty_md.text

    assert _freeze() == frozen


def test_deterministic_timestamp_normalization_and_tiebreak_order():
    _seed_ctq_lifecycle()
    # Inject same-timestamp mixed Z vs +00:00 events in memory/disk to verify UTC ordering
    anchor = (datetime.now(timezone.utc) + timedelta(days=365)).replace(microsecond=0)
    ts_z = anchor.strftime("%Y-%m-%dT%H:%M:%SZ")
    ts_offset = anchor.strftime("%Y-%m-%dT%H:%M:%S+00:00")
    ts_half_later = anchor.replace(microsecond=500000).strftime("%Y-%m-%dT%H:%M:%S.%f+00:00")
    store = get_store()
    store._state["events"].append({
        "eventId": "AUD-9999",
        "type": "THRESHOLD_SET",
        "at": ts_z,
        "actorRole": "rbqm_lead",
        "actorName": "合成测试员",
        "fromStatus": None,
        "toStatus": None,
        "configVersion": "v1",
        "riskId": None,
        "taskId": None,
        "capaId": None,
        "inputBatchHash": store.input_batch_hash,
        "note": "同秒测试 RBQM",
        "before": {},
        "after": {"configVersion": "v1"},
    })
    raw = json.loads(ctq_store_path().read_text(encoding="utf-8"))
    raw["events"].append({
        "eventId": "EV-9999",
        "type": "reject",
        "at": ts_offset,
        "operator": "合成测试员",
        "draftId": "DR-0001",
        "reason": "同秒测试 CtQ",
        "studyCode": "SYN-FICTION-MIST-001",
        "sourceHash": "abc123",
    })
    raw["events"].append({
        "eventId": "EV-9998",
        "type": "reject",
        "at": ts_half_later,
        "operator": "合成测试员",
        "draftId": "DR-0001",
        "reason": "半秒更晚 CtQ",
        "studyCode": "SYN-FICTION-MIST-001",
        "sourceHash": "abc123",
    })
    ctq_store_path().write_text(json.dumps(raw, ensure_ascii=False, indent=2), encoding="utf-8")

    frozen = _freeze()
    events = client.get("/api/rbqm/audit/combined").json()["data"]["events"]
    top3 = [(e["eventId"], e["sourceStore"]) for e in events[:3]]
    # EV-9998 (12:00:00.5) > EV-9999 (12:00:00, "EV-9999" > "AUD-9999") > AUD-9999 (12:00:00)
    assert top3 == [("EV-9998", "ctq"), ("EV-9999", "ctq"), ("AUD-9999", "rbqm")]
    assert _freeze() == frozen


@pytest.mark.parametrize(
    "raw_query,expected_code",
    [
        (b"studyId=REAL-CLINICAL-01", "NON_SYNTHETIC_STUDY"),
        (b"studyId=STUDY-001", "NON_SYNTHETIC_STUDY"),
        (b"studyId=SYN-", "NON_SYNTHETIC_STUDY"),
        (b"studyId=SYN-STUDY-001%20", "NON_SYNTHETIC_STUDY"),
        (b"sourceStore=merged", "INVALID_SOURCE_STORE"),
        (b"sourceStore=RBQM", "INVALID_SOURCE_STORE"),
        (b"sourceStore=%72bqm", "INVALID_SOURCE_STORE"),
        (b"action=DELETE_ALL", "INVALID_AUDIT_ACTION"),
        (b"action=APPROVE", "INVALID_AUDIT_ACTION"),
        (b"entityId=", "INVALID_ENTITY_ID"),
        (b"entityId=../secret", "INVALID_ENTITY_ID"),
        (b"entityId=RSK%2001", "INVALID_ENTITY_ID"),
        (b"unknownKey=1", "UNKNOWN_QUERY_PARAM"),
        (b"studyId=SYN-STUDY-001&studyId=SYN-FICTION-MIST-001", "DUPLICATE_QUERY_PARAM"),
        (b"sourceStore=rbqm&sourceStore=ctq", "DUPLICATE_QUERY_PARAM"),
        (b"action=approve&action=reject", "DUPLICATE_QUERY_PARAM"),
        (b"entityId=RSK-KRI-01&entityId=MP-0001", "DUPLICATE_QUERY_PARAM"),
        (b"studyId", "INVALID_AUDIT_QUERY"),
    ],
)
def test_negative_fail_closed_422_and_zero_writeback_across_all_endpoints(raw_query, expected_code):
    _seed_ctq_lifecycle()
    frozen = _freeze()

    for path in ("/api/rbqm/audit/combined", "/api/rbqm/audit/export.json", "/api/rbqm/audit/export.md"):
        status, raw_body = _raw_get(path, raw_query)
        assert status == 422, f"{path}?{raw_query!r} returned {status}: {raw_body!r}"
        payload = json.loads(raw_body.decode("utf-8"))
        assert payload["ok"] is False
        assert payload["code"] == expected_code
        assert payload["isSynthetic"] is True

    assert _freeze() == frozen


def test_audit_source_snapshot_standalone_main_mode_without_lock():
    store = Store()
    if hasattr(store, "_lock"):
        delattr(store, "_lock")
    assert not hasattr(store, "_lock")
    frozen = copy.deepcopy(store._state)

    snap = store.audit_source_snapshot()
    assert snap["configVersion"] == store._state["configVersion"]
    assert snap["inputBatchHash"] == store._state["inputBatchHash"]
    assert snap["study"] == store._state["study"]
    assert snap["risks"] == store._state["risks"]
    assert snap["studyCandidates"] == store._state["studyCandidates"]
    assert snap["events"] == store._state["events"]

    # Deep-copy isolation: mutating snapshot never affects store state
    snap["study"]["studyId"] = "SYN-MUTATED"
    snap["risks"][0]["status"] = "Closed"
    snap["events"].append({"eventId": "AUD-MUTATED"})
    assert store._state == frozen


def test_audit_source_snapshot_concurrent_locked_writer_zero_tears_and_non_reentrant_safe():
    store = Store()
    # Non-reentrant threading.Lock must not deadlock (single lock acquisition, no nested property calls)
    store._lock = threading.Lock()
    non_reentrant_snap = store.audit_source_snapshot()
    assert non_reentrant_snap["configVersion"] == store._state["configVersion"]

    # Simulated #84 concurrent writer mode with threading.RLock
    store._lock = threading.RLock()
    iterations = 80
    writer_started = threading.Event()
    writer_done = threading.Event()
    tears: list[tuple[str, str | None]] = []
    errors: list[BaseException] = []
    read_count = 0

    def _writer() -> None:
        try:
            writer_started.set()
            for idx in range(1, iterations + 1):
                new_ver = f"v-sync-{idx:03d}"
                with store._lock:
                    store._state["configVersion"] = new_ver
                    # Intentional window inside the lock so an unlocked reader would observe torn state
                    time.sleep(0.0002)
                    store._state["events"].append({
                        "eventId": f"AUD-SYNC-{idx:04d}",
                        "type": "THRESHOLD_SET",
                        "at": f"2026-11-24T09:{idx // 60:02d}:{idx % 60:02d}Z",
                        "actorRole": "rbqm_lead",
                        "actorName": "并发测试员",
                        "fromStatus": None,
                        "toStatus": None,
                        "configVersion": new_ver,
                        "riskId": None,
                        "taskId": None,
                        "capaId": None,
                        "inputBatchHash": store._state["inputBatchHash"],
                        "note": f"同步阈值更新 {new_ver}",
                        "before": {},
                        "after": {"configVersion": new_ver},
                    })
        except BaseException as exc:  # pragma: no cover - asserted empty below
            errors.append(exc)
        finally:
            writer_done.set()

    def _reader() -> None:
        nonlocal read_count
        try:
            writer_started.wait(timeout=5.0)
            while not writer_done.is_set() or read_count < 20:
                snap = store.audit_source_snapshot()
                read_count += 1
                threshold_events = [
                    ev for ev in snap["events"] if ev.get("type") == "THRESHOLD_SET"
                ]
                assert threshold_events, "snapshot must always include THRESHOLD_SET event"
                latest_after_ver = threshold_events[-1].get("after", {}).get("configVersion")
                latest_event_ver = threshold_events[-1].get("configVersion")
                if snap["configVersion"] != latest_after_ver or snap["configVersion"] != latest_event_ver:
                    tears.append((snap["configVersion"], latest_after_ver))
                if writer_done.is_set() and read_count >= 20:
                    break
        except BaseException as exc:  # pragma: no cover - asserted empty below
            errors.append(exc)

    t_writer = threading.Thread(target=_writer, name="xpr-p1-1-writer")
    t_reader = threading.Thread(target=_reader, name="xpr-p1-1-reader")
    t_writer.start()
    t_reader.start()
    t_writer.join(timeout=15.0)
    t_reader.join(timeout=15.0)

    assert not t_writer.is_alive()
    assert not t_reader.is_alive()
    assert errors == []
    assert read_count >= 20
    assert tears == []
    assert store._state["configVersion"] == f"v-sync-{iterations:03d}"

"""Read-only Markdown archive export for one review and the study gap checklist."""

from __future__ import annotations

import json
import os
import re
from copy import deepcopy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import reset_store as reset_ctq
from src.rbqm.review_pack import SINGLE_REVIEW_ARCHIVE_WATERMARK
from src.rbqm.review_summary import SUMMARY_ARCHIVE_WATERMARK
from src.rbqm.service import get_store, reset_store as reset_rbqm
from src.rbqm.synthetic import STUDY_ID

client = TestClient(app)
FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
CANDIDATE = "CAND-SYN-SITE-101-informed_consent_sd"
UTC_STAMP = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
FORBIDDEN_THRESHOLD_TOKENS = (
    "thresholdId",
    "configVersion",
    "warningThreshold",
    "actionThreshold",
    "unit",
    "THR-",
    "v0",
    "v1",
    "SD",
    "百分比",
    "1.5",
    "2.0",
    "3.0",
    "8.0",
    "9.0",
)


@pytest.fixture(autouse=True)
def _clean(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "plan.json"))
    reset_ctq()
    reset_rbqm()
    yield
    reset_ctq()
    reset_rbqm()


def _approve_other_store(action: float) -> Path:
    draft_id = client.post(
        "/api/ctq/extract",
        json={"protocolText": FIXTURE.read_text(encoding="utf-8")},
    ).json()["draftId"]
    approved = client.post(
        f"/api/ctq/drafts/{draft_id}/approve",
        json={
            "operator": "审阅员-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 1.5,
                    "actionThreshold": action,
                    "monitoringMethod": "CENTRAL_REVIEW",
                },
                {"candidateId": "CD-01", "accept": False},
                {"candidateId": "QTL-01", "accept": False},
            ],
        },
    )
    assert approved.status_code == 200, approved.text
    return Path(os.environ["RBM_CTQ_STORE"])


def _section(markdown: str, heading: str, until: str | None) -> str:
    start = markdown.index(heading)
    if until is None:
        return markdown[start:]
    end = markdown.index(until, start + len(heading))
    return markdown[start:end]


def _checklist_block(markdown: str, subject_id: str) -> str:
    body = _section(markdown, "## 未闭环证据缺口清单", "## 不可打开复盘提示")
    marker = f"### {subject_id}\n"
    start = body.index(marker)
    rest = body[start + len(marker):]
    next_heading = rest.find("\n### ")
    return body[start:] if next_heading < 0 else body[start:start + len(marker) + next_heading]


def _assert_no_threshold_leak(text: str) -> None:
    for token in FORBIDDEN_THRESHOLD_TOKENS:
        assert token not in text, token


def test_json_format_stays_byte_compatible_and_markdown_archive_is_deterministic():
    _approve_other_store(12)
    plain = client.get("/api/rbqm/reviews/RSK-KRI-HIST/export")
    explicit = client.get("/api/rbqm/reviews/RSK-KRI-HIST/export?format=json")
    assert plain.status_code == 200
    assert explicit.status_code == 200
    assert plain.headers["content-disposition"] == explicit.headers["content-disposition"]
    assert "markdown" not in plain.headers["content-type"].lower()
    left = plain.json()
    right = explicit.json()
    assert left.keys() == right.keys()
    left.pop("exportedAt")
    right.pop("exportedAt")
    assert left == right

    summary_plain = client.get("/api/rbqm/review-summary")
    summary_json = client.get("/api/rbqm/review-summary?format=json&studyId=SYN-STUDY-001")
    summary_omitted = client.get("/api/rbqm/review-summary?studyId=SYN-STUDY-001")
    assert summary_plain.status_code == 200
    assert summary_json.json() == summary_omitted.json()
    assert "format" not in summary_omitted.json()["data"]

    openapi = app.openapi()
    export_params = openapi["paths"]["/api/rbqm/reviews/{subject_id}/export"]["get"].get("parameters", [])
    assert all(param.get("name") != "format" for param in export_params)


def test_single_review_markdown_includes_bound_threshold_and_four_columns():
    _approve_other_store(12)
    response = client.get("/api/rbqm/reviews/RSK-KRI-HIST/export?format=markdown")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["format"] == "markdown"
    assert body["filename"] == "rbqm-review-RSK-KRI-HIST.md"
    assert body["contentType"] == "text/markdown; charset=utf-8"
    assert body["siteScoringDisabled"] is True
    assert body["autoInferenceDisabled"] is True
    assert UTC_STAMP.fullmatch(body["exportedAt"])
    assert response.headers["content-disposition"] == 'attachment; filename="rbqm-review-RSK-KRI-HIST.md"'
    markdown = body["markdown"]
    assert markdown.startswith(f"# {SINGLE_REVIEW_ARCHIVE_WATERMARK}\n")
    assert "isSynthetic: true" in markdown
    assert "autoInferenceDisabled: true" in markdown
    assert "siteScoringDisabled: true" in markdown
    assert f"exportedAt: {body['exportedAt']}" in markdown
    assert "subjectId: RSK-KRI-HIST" in markdown
    assert "subjectType: risk" in markdown
    assert f"studyId: {STUDY_ID}" in markdown
    assert "siteId: SYN-SITE-201" in markdown
    assert "metricId: informed_consent_sd" in markdown
    assert "category: site_kri" in markdown
    assert "status: 未确认 / 未确认" in markdown
    threshold = _section(markdown, "## 历史绑定阈值", "## 四栏 RCA 证据链")
    assert "traceable: true" in threshold
    assert "thresholdId: THR-KRI-ICF-V1" in threshold
    assert "configVersion: v1" in threshold
    assert "unit: SD" in threshold
    assert "warningThreshold: 2" in threshold
    assert "actionThreshold: 3" in threshold
    for column in ("触发与历史阈值溯源", "人工根因记录", "CAPA / 处置与任务", "有效性验证与审计留痕"):
        assert f"### {column}" in markdown
    assert "人工录入研判：合成根因：旧版知情同意书仍在使用。" in markdown
    assert "人工录入研判：合成中心更换现行版本并复训。" in markdown
    assert "人工录入研判：合成复核：随后两次访视未再使用旧版。" in markdown
    assert "AUD-0004" in markdown
    assert "- evidenceGapCount: 0" in markdown
    stamped = markdown.replace(body["exportedAt"], "EXPORTED_AT")
    assert "1.5" not in stamped
    assert "4.5" not in stamped
    assert "12" not in stamped
    without_stamp = stamped
    again = client.get("/api/rbqm/reviews/RSK-KRI-HIST/export?format=markdown").json()
    assert again["markdown"].replace(again["exportedAt"], "EXPORTED_AT") == without_stamp


def test_untraceable_markdown_never_borrows_limits_and_closed_gates_stay_422():
    _approve_other_store(12)
    for subject_id in ("RSK-KRI-MISSING", "RSK-KRI-WRONG-STUDY"):
        response = client.get(f"/api/rbqm/reviews/{subject_id}/export?format=markdown")
        assert response.status_code == 200, response.text
        markdown = response.json()["markdown"]
        assert "traceable: false" in markdown
        assert "无法溯源" in markdown
        _assert_no_threshold_leak(markdown)
        assert "未记录" not in markdown

    refused = client.get("/api/rbqm/reviews/RSK-KRI-101/export?format=markdown")
    assert refused.status_code == 422
    assert refused.json()["code"] == "REVIEW_NOT_OPENABLE"
    refused_json = client.get("/api/rbqm/reviews/RSK-KRI-101/export?format=json")
    assert refused_json.status_code == 422
    assert refused_json.json()["code"] == "REVIEW_NOT_OPENABLE"

    missing = client.get("/api/rbqm/reviews/RSK-DOES-NOT-EXIST/export?format=markdown")
    assert missing.status_code == 404
    assert missing.json()["code"] == "REVIEW_NOT_FOUND"

    for dirty in ("%20RSK-KRI-HIST", "RSK-KRI-HIST%20", "%20%20"):
        dirty_resp = client.get(f"/api/rbqm/reviews/{dirty}/export?format=markdown")
        assert dirty_resp.status_code == 422, dirty_resp.text
        assert dirty_resp.json()["code"] == "INVALID_SUBJECT_ID"


def test_pending_candidate_markdown_stays_unconfirmed_until_confirm_closes_export():
    opened = client.post("/api/rbqm/site-exceedances", json={
        "operator": "中央监查员-合成",
        "observations": [
            {"studyId": STUDY_ID, "siteId": "SYN-SITE-101", "metric": "informed_consent_sd", "value": 3.5, "observedAt": "2026-11-02"},
            {"studyId": STUDY_ID, "siteId": "SYN-SITE-101", "metric": "informed_consent_sd", "value": 3.8, "observedAt": "2026-11-09"},
        ],
    })
    assert opened.status_code == 200
    pending = client.get(f"/api/rbqm/reviews/{CANDIDATE}/export?format=markdown")
    assert pending.status_code == 200, pending.text
    markdown = pending.json()["markdown"]
    assert "subjectType: candidate" in markdown
    assert "status: 待确认 / 未确认" in markdown
    assert "traceable: true" in markdown
    assert "thresholdId: THR-KRI-ICF-V1" in markdown
    assert "observation: 3.5 · 2026-11-02" in markdown
    assert "observation: 3.8 · 2026-11-09" in markdown
    assert "已确认" not in markdown

    confirmed = client.post(
        f"/api/rbqm/study-candidates/{CANDIDATE}/confirm",
        json={"operator": "质量负责人-合成甲"},
    )
    assert confirmed.status_code == 200
    blocked = client.get(f"/api/rbqm/reviews/{CANDIDATE}/export?format=markdown")
    assert blocked.status_code == 422
    assert blocked.json()["code"] == "REVIEW_NOT_OPENABLE"
    blocked_json = client.get(f"/api/rbqm/reviews/{CANDIDATE}/export?format=json")
    assert blocked_json.status_code == 422
    assert blocked_json.json()["code"] == "REVIEW_NOT_OPENABLE"


def test_summary_markdown_checklist_isolates_untraceable_and_unopenable_rows():
    response = client.get("/api/rbqm/review-summary?format=markdown")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["filename"] == "rbm-synthetic-review-gap-checklist-ALL.md"
    assert body["contentType"] == "text/markdown; charset=utf-8"
    assert body["studyFilter"] == "ALL"
    assert UTC_STAMP.fullmatch(body["exportedAt"])
    markdown = body["markdown"]
    assert markdown.startswith(f"# {SUMMARY_ARCHIVE_WATERMARK}\n")
    assert "isSynthetic: true" in markdown
    assert "autoInferenceDisabled: true" in markdown
    assert "siteScoringDisabled: true" in markdown
    assert "studyFilter: ALL" in markdown
    assert "- openableCount: 4" in markdown
    assert "- completeCount: 1" in markdown
    assert "- withGapCount: 3" in markdown
    assert "- untraceableCount: 2" in markdown
    assert "- unopenableCount: 3" in markdown
    for subject_id in ("RSK-KRI-MISSING", "RSK-KRI-WRONG-STUDY"):
        block = _checklist_block(markdown, subject_id)
        assert "traceable: false" in block
        assert "无法溯源" in block
        _assert_no_threshold_leak(block)
    unopenable = _section(markdown, "## 不可打开复盘提示", None)
    assert "### RSK-KRI-101" in unopenable
    assert "reasonCode: REVIEW_NOT_OPENABLE" in unopenable
    gap_section = _section(markdown, "## 缺口类别分布", "## 中心客观计数")
    assert "RSK-KRI-101" not in gap_section
    checklist = _section(markdown, "## 未闭环证据缺口清单", "## 不可打开复盘提示")
    assert "RSK-KRI-101" not in checklist
    assert "ranking" not in markdown.lower()
    assert "\n- rank:" not in markdown.lower()

    scoped = client.get("/api/rbqm/review-summary?studyId=SYN-FICTION-MIST-001&format=markdown")
    assert scoped.status_code == 200, scoped.text
    scoped_body = scoped.json()
    assert scoped_body["filename"] == "rbm-synthetic-review-gap-checklist-SYN-FICTION-MIST-001.md"
    assert scoped_body["studyFilter"] == "SYN-FICTION-MIST-001"
    assert "studyFilter: SYN-FICTION-MIST-001" in scoped_body["markdown"]
    assert "RSK-KRI-01" in scoped_body["markdown"]
    assert "RSK-KRI-MISSING" not in scoped_body["markdown"]


def test_percent_encoded_query_keys_and_values_fail_closed_before_decoding():
    encoded = [
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=%6darkdown",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=%6ason",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?fo%72mat=markdown",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=markdown+",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?%73tudyId=SYN-STUDY-001&format=markdown",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?studyId=%53YN-STUDY-001&format=markdown",
        "/api/rbqm/reviews/%52SK-KRI-HIST/export?format=markdown",
        "/api/rbqm/review-summary?format=%6darkdown",
        "/api/rbqm/review-summary?format=%6ason",
        "/api/rbqm/review-summary?fo%72mat=markdown",
        "/api/rbqm/review-summary?%73tudyId=SYN-STUDY-001&format=markdown",
        "/api/rbqm/review-summary?studyId=%53YN-STUDY-001&format=markdown",
        "/api/rbqm/review-summary?format=markdown+",
    ]
    for path in encoded:
        resp = client.get(path)
        assert resp.status_code == 422, f"{path} -> {resp.status_code} {resp.text}"
        assert resp.json()["ok"] is False
        assert resp.json()["isSynthetic"] is True

    plain = client.get("/api/rbqm/reviews/RSK-KRI-HIST/export?format=markdown")
    assert plain.status_code == 200, plain.text
    missing = client.get("/api/rbqm/reviews/RSK-DOES-NOT-EXIST/export?format=markdown")
    assert missing.status_code == 404
    assert missing.json()["code"] == "REVIEW_NOT_FOUND"
    spaced = client.get("/api/rbqm/reviews/%20RSK-KRI-HIST/export?format=markdown")
    assert spaced.status_code == 422
    assert spaced.json()["code"] == "INVALID_SUBJECT_ID"


def test_malformed_format_and_study_query_fail_closed_without_store_or_ctq_writes():
    plan_path = _approve_other_store(12)
    store = get_store()
    before_state = deepcopy(store._state)
    before_obs = deepcopy(store._exceedance_observations)
    before_tick = store._tick
    before_ctq = deepcopy(client.get("/api/ctq/active").json())
    before_bytes = plan_path.read_bytes()

    rejected = [
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=%20%20",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=md",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=MARKDOWN",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=JSON",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=true",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=1",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=json&format=markdown",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?foo=bar",
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format",
        "/api/rbqm/review-summary?format=",
        "/api/rbqm/review-summary?format=%20markdown",
        "/api/rbqm/review-summary?format=md",
        "/api/rbqm/review-summary?format=MARKDOWN",
        "/api/rbqm/review-summary?format=json&format=markdown",
        "/api/rbqm/review-summary?studyId=SYN-STUDY-001&studyId=SYN-STUDY-001&format=markdown",
        "/api/rbqm/review-summary?studyId=",
        "/api/rbqm/review-summary?studyId=%20SYN-STUDY-001",
        "/api/rbqm/review-summary?foo=bar",
        "/api/rbqm/review-summary?format=markdown&foo=1",
    ]
    for path in rejected:
        resp = client.get(path)
        assert resp.status_code == 422, f"{path} -> {resp.status_code} {resp.text}"
        assert resp.json()["ok"] is False
        assert resp.json()["isSynthetic"] is True

    ok_paths = [
        "/api/rbqm/reviews/RSK-KRI-HIST/export?format=markdown",
        "/api/rbqm/reviews/RSK-KRI-MISSING/export?format=markdown",
        "/api/rbqm/reviews/RSK-KRI-101/export?format=markdown",
        "/api/rbqm/review-summary?format=markdown",
        "/api/rbqm/review-summary?format=markdown&studyId=SYN-STUDY-001",
        "/api/rbqm/review-summary?format=markdown&studyId=SYN-FICTION-MIST-001",
        "/api/rbqm/review-summary?format=markdown&studyId=SYN-STUDY-002",
        "/api/rbqm/review-summary?format=json",
    ]
    for path in ok_paths:
        resp = client.get(path)
        assert resp.status_code in {200, 422}, path
        if "RSK-KRI-101" in path:
            assert resp.status_code == 422

    assert store._state == before_state
    store._state["risks"].append({
        "id": "RSK-REAL-01",
        "studyId": "REAL-STUDY-01",
        "siteId": "REAL-SITE-01",
        "scope": "site_kri",
        "metric": "informed_consent_sd",
        "metricValue": 3.5,
        "unit": "SD",
        "configVersion": "v1",
        "exceedanceCount": 1,
        "generatedAt": "2026-11-19T00:00:00Z",
        "rootCause": "真实试验记录不应被导出",
    })
    non_syn = client.get("/api/rbqm/reviews/RSK-REAL-01/export?format=markdown")
    assert non_syn.status_code == 422
    assert non_syn.json()["code"] == "NON_SYNTHETIC_STUDY"
    assert "真实试验记录" not in non_syn.text
    injected = deepcopy(store._state)
    assert store._state == injected
    assert store._exceedance_observations == before_obs
    assert store._tick == before_tick
    assert client.get("/api/ctq/active").json() == before_ctq
    assert plan_path.read_bytes() == before_bytes
    assert "未记录" not in json.dumps(client.get("/api/rbqm/review-summary?format=markdown").json(), ensure_ascii=False)

"""Read-only synthetic CAPA closed-loop evidence board and archive tests."""

from __future__ import annotations

import json
from copy import deepcopy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import reset_store as reset_ctq
from src.rbqm.capa_evidence import (
    CAPA_EVIDENCE_ARCHIVE_WATERMARK,
    CAPA_EVIDENCE_WATERMARK,
    capa_evidence_filename,
    format_markdown_field,
)
from src.rbqm.service import CLOSE_FIELDS, RbqmError, get_store, reset_store as reset_rbqm
from src.rbqm.synthetic import STUDY_ID

client = TestClient(app)
FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
OFFLINE = Path(__file__).resolve().parents[2] / "frontend" / "public" / "api" / "rbqm-offline.json"
FORBIDDEN_SCORE_KEYS = ("score", "riskScore", "rank", "ranking", "grade", "rating", "tier", "siteScore")


@pytest.fixture(autouse=True)
def _clean(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "plan.json"))
    reset_ctq()
    reset_rbqm()
    yield
    reset_ctq()
    reset_rbqm()


def _approve_other_store() -> Path:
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
                    "actionThreshold": 9,
                    "monitoringMethod": "CENTRAL_REVIEW",
                },
                {"candidateId": "CD-01", "accept": False},
                {"candidateId": "QTL-01", "accept": False},
            ],
        },
    )
    assert approved.status_code == 200, approved.text
    import os

    return Path(os.environ["RBM_CTQ_STORE"])


def _get(query: str = "") -> dict:
    response = client.get(f"/api/rbqm/capa/evidence-readiness{query}")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["isSynthetic"] is True
    assert body["fallbackActive"] is False
    data = body["data"]
    assert data["readOnly"] is True
    assert data["autoCloseDisabled"] is True
    assert data["autoInferenceDisabled"] is True
    assert data["siteScoringDisabled"] is True
    assert data["humanDecisionRetained"] is True
    assert data["watermark"] == CAPA_EVIDENCE_WATERMARK
    return data


def _pack(value: object) -> tuple[int | None, int, bytes]:
    blob = json.dumps(value, ensure_ascii=False, sort_keys=True, default=str).encode("utf-8")
    count = len(value) if isinstance(value, list) else None
    return count, len(blob), blob


def _store_digest(store) -> dict[str, tuple[int | None, int, bytes]]:
    state = store._state
    return {
        "risks": _pack(state["risks"]),
        "actions": _pack(state["actions"]),
        "tasks": _pack(state["tasks"]),
        "events": _pack(state["events"]),
        "studyCandidates": _pack(state["studyCandidates"]),
        "thresholds": _pack(store.thresholds()),
    }


def _assert_no_scores(document: dict) -> None:
    raw = json.dumps(document, ensure_ascii=False)
    for key in FORBIDDEN_SCORE_KEYS:
        assert f'"{key}"' not in raw


def _inject_positive_and_partial(store) -> None:
    store._state["risks"].extend([
        {
            "id": "RSK-CAPA-READY",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
            "scope": "site_kri",
            "title": "证据齐备仍待人工关闭",
            "configVersion": "v1",
            "metric": "informed_consent_sd",
            "metricValue": 3.5,
            "status": "Effectiveness_Check",
            "rootCause": "合成根因：签署顺序已核对。",
            "assignee": "合成CRA-甲",
            "effectivenessNote": "合成复核：随后两次访视未再超限。",
            "taskId": "TASK-CAPA-READY",
            "capaId": "CAPA-READY",
        },
        {
            "id": "RSK-CAPA-READY-NO-LINK",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-105",
            "scope": "site_kri",
            "title": "三字段齐备但没有关联 CAPA 记录",
            "metric": "informed_consent_sd",
            "metricValue": 3.5,
            "status": "Detected",
            "rootCause": "合成根因：已有人工说明。",
            "assignee": "合成CRA-乙",
            "effectivenessNote": "合成复核：待人工关闭。",
            "taskId": None,
            "capaId": None,
        },
        {
            "id": "RSK-CAPA-MULTI",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
            "scope": "site_kri",
            "title": "多项证据同时缺失",
            "metric": "informed_consent_sd",
            "metricValue": 3.5,
            "status": "Under_RCA",
            "rootCause": "   ",
            "assignee": None,
            "effectivenessNote": "",
            "taskId": "TASK-CAPA-MULTI",
            "capaId": "CAPA-MULTI",
        },
        {
            "id": "RSK-CAPA-OWNER",
            "studyId": "SYN-STUDY-002",
            "siteId": "SYN-SITE-402",
            "scope": "site_kri",
            "title": "只缺责任人",
            "metric": "informed_consent_sd",
            "metricValue": 3.5,
            "status": "Action_In_Progress",
            "rootCause": "合成根因：已录入。",
            "assignee": None,
            "effectivenessNote": "合成复核：有效性说明已录入。",
            "taskId": None,
            "capaId": "CAPA-OWNER-ONLY",
        },
    ])
    store._state["actions"].extend([
        {
            "id": "CAPA-READY",
            "riskId": "RSK-CAPA-READY",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
            "category": "知情同意",
            "openDate": "2026-11-20",
            "closeDate": None,
            "status": "open",
            "cycleTimeDays": None,
            "assignee": "合成CRA-甲",
            "summary": "合成 CAPA：待人工关闭。",
        },
        {
            "id": "CAPA-MULTI",
            "riskId": "RSK-CAPA-MULTI",
            "siteId": "SYN-SITE-101",
            "category": "知情同意",
            "openDate": "2026-11-21",
            "closeDate": None,
            "status": "open",
            "cycleTimeDays": None,
            "assignee": "",
            "summary": "合成 CAPA：多项证据仍缺。",
        },
        {
            "id": "CAPA-DIRTY",
            "riskId": "RSK-CAPA-READY",
            "siteId": "REAL-SITE-1",
            "category": "真实中心不应出现",
            "status": "open",
            "assignee": "真实CRA",
            "summary": "真实试验机密文本不应泄露",
        },
    ])
    store._state["tasks"].append({
            "taskId": "TASK-CAPA-READY",
            "title": "合成待人工关闭任务",
            "relatedAlertId": "RSK-CAPA-READY",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
        "siteName": "SYN-SITE-101",
        "assignee": "合成CRA-甲",
        "category": "知情同意",
        "status": "In Progress",
        "priority": "High",
        "createdAt": "2026-11-20T00:00:00Z",
        "dueDate": "2026-12-01T00:00:00Z",
    })


def test_all_and_study_boards_match_close_gate_and_risk_detail():
    board = _get()
    assert board["studyFilter"] == "ALL"
    assert board["readinessFilter"] is None
    assert board["availableStudies"] == ["SYN-FICTION-MIST-001", "SYN-STUDY-001", "SYN-STUDY-002"]
    assert board["generatedAt"] == "2026-11-18T03:00:00Z"
    assert board["totals"] == {
        "openRiskCount": 6,
        "evidenceCompleteCount": 0,
        "closeAllowedCount": 0,
        "missingRootCauseCount": 6,
        "missingOwnerCapaCount": 6,
        "missingEffectivenessCount": 6,
        "multiGapCount": 6,
        "linkedActionCount": 0,
        "linkedTaskCount": 0,
    }
    assert [item["riskId"] for item in board["items"]] == [
        "RSK-KRI-01",
        "RSK-KRI-101",
        "RSK-KRI-105",
        "RSK-KRI-MISSING",
        "RSK-QTL-001",
        "RSK-KRI-WRONG-STUDY",
    ]
    assert "RSK-KRI-HIST" not in [item["riskId"] for item in board["items"]]
    explicit = _get("?studyId=ALL")
    assert explicit == board
    scoped = _get("?studyId=SYN-STUDY-001")
    assert scoped["studyFilter"] == "SYN-STUDY-001"
    assert [item["riskId"] for item in scoped["items"]] == [
        "RSK-KRI-101",
        "RSK-KRI-105",
        "RSK-KRI-MISSING",
        "RSK-QTL-001",
    ]
    assert scoped["totals"]["openRiskCount"] == 4
    assert scoped["totals"]["multiGapCount"] == 4

    store = get_store()
    for item in board["items"]:
        detail = client.get(f"/api/rbqm/risks/{item['riskId']}").json()["data"]["risk"]
        missing = store._missing_close_fields(detail, {})
        assert item["missingCloseFields"] == missing == list(CLOSE_FIELDS)
        assert item["readinessCodes"] == [
            "missing_root_cause",
            "missing_owner_capa",
            "missing_effectiveness",
        ]
        assert item["readinessLabels"] == ["缺人工根因", "缺责任人/CAPA", "缺有效性验证"]
        for key in ("rootCause", "assignee", "effectivenessNote", "status", "studyId", "taskId", "capaId"):
            assert item[key] == detail[key]
        assert item["humanCloseRequired"] is True
        assert item["evidenceComplete"] is False
        assert item["closeAllowed"] is False
        assert item["actions"] == []
        assert item["tasks"] == []
    _assert_no_scores(board)
    labels = [row["label"] for row in board["categories"]]
    assert labels == [
        "三项闭环证据齐备",
        "当前状态允许人工关闭",
        "缺人工根因",
        "缺责任人/CAPA",
        "缺有效性验证",
    ]


def test_positive_ready_partial_and_simultaneous_gaps_follow_the_close_gate():
    store = get_store()
    _inject_positive_and_partial(store)
    board = _get("?studyId=SYN-STUDY-001")
    by_id = {item["riskId"]: item for item in board["items"]}

    ready = by_id["RSK-CAPA-READY"]
    assert store._missing_close_fields(
        next(risk for risk in store._state["risks"] if risk["id"] == "RSK-CAPA-READY"),
        {},
    ) == []
    assert ready["readinessCodes"] == ["evidence_complete", "close_allowed"]
    assert ready["evidenceComplete"] is True
    assert ready["closeAllowed"] is True
    assert ready["missingCloseFields"] == []
    assert ready["status"] == "Effectiveness_Check"
    assert [action["id"] for action in ready["actions"]] == ["CAPA-READY"]
    assert ready["actions"][0]["summary"] == "合成 CAPA：待人工关闭。"
    assert [task["taskId"] for task in ready["tasks"]] == ["TASK-CAPA-READY"]
    assert "真实试验机密文本" not in json.dumps(ready, ensure_ascii=False)

    unlinked = by_id["RSK-CAPA-READY-NO-LINK"]
    assert unlinked["readinessCodes"] == ["evidence_complete"]
    assert unlinked["evidenceComplete"] is True
    assert unlinked["closeAllowed"] is False
    assert unlinked["actions"] == []
    assert unlinked["capaId"] is None
    blocked = client.post(
        "/api/rbqm/risks/RSK-CAPA-READY-NO-LINK/transitions",
        json={"toStatus": "Closed", "operator": "reviewer"},
    )
    assert blocked.status_code == 422
    assert blocked.json()["code"] == "ILLEGAL_TRANSITION"
    assert blocked.json()["missing"] == []
    assert client.get("/api/rbqm/risks/RSK-CAPA-READY-NO-LINK").json()["data"]["risk"]["status"] == "Detected"

    multi = by_id["RSK-CAPA-MULTI"]
    assert multi["missingCloseFields"] == ["rootCause", "assignee", "effectivenessNote"]
    assert multi["readinessCodes"] == [
        "missing_root_cause",
        "missing_owner_capa",
        "missing_effectiveness",
    ]
    assert [action["id"] for action in multi["actions"]] == ["CAPA-MULTI"]

    owner_only = _get("?studyId=SYN-STUDY-002&readiness=missing_owner_capa")
    owner_ids = [item["riskId"] for item in owner_only["items"]]
    assert "RSK-CAPA-OWNER" in owner_ids
    assert "RSK-KRI-WRONG-STUDY" in owner_ids
    owner = next(item for item in owner_only["items"] if item["riskId"] == "RSK-CAPA-OWNER")
    assert owner["missingCloseFields"] == ["assignee"]
    assert owner["readinessCodes"] == ["missing_owner_capa"]
    assert owner["rootCause"] == "合成根因：已录入。"

    complete_only = _get("?studyId=SYN-STUDY-001&readiness=evidence_complete")
    assert [item["riskId"] for item in complete_only["items"]] == [
        "RSK-CAPA-READY",
        "RSK-CAPA-READY-NO-LINK",
    ]
    assert complete_only["totals"]["evidenceCompleteCount"] == 2
    assert complete_only["totals"]["closeAllowedCount"] == 1
    assert complete_only["totals"]["multiGapCount"] == 5
    close_only = _get("?studyId=SYN-STUDY-001&readiness=close_allowed")
    assert [item["riskId"] for item in close_only["items"]] == ["RSK-CAPA-READY"]
    allowed = client.post(
        "/api/rbqm/risks/RSK-CAPA-READY/transitions",
        json={"toStatus": "Closed", "operator": "reviewer"},
    )
    assert allowed.status_code == 200, allowed.text
    after = _get("?studyId=SYN-STUDY-001&readiness=close_allowed")
    assert "RSK-CAPA-READY" not in [item["riskId"] for item in after["items"]]

    root_only = _get("?readiness=missing_root_cause")
    root_ids = [item["riskId"] for item in root_only["items"]]
    assert "RSK-CAPA-READY" not in root_ids
    assert "RSK-CAPA-OWNER" not in root_ids
    assert "RSK-CAPA-MULTI" in root_ids
    assert "RSK-KRI-101" in root_ids


def test_queries_filters_and_exports_do_not_write_store_or_ctq_plan():
    plan_path = _approve_other_store()
    store = get_store()
    _inject_positive_and_partial(store)
    before_state = deepcopy(store._state)
    before_obs = deepcopy(store._exceedance_observations)
    before_tick = store._tick
    before_digest = _store_digest(store)
    before_ctq = plan_path.read_bytes()
    before_ctq_json = client.get("/api/ctq/active").json()

    queries = [
        "",
        "?studyId=ALL",
        "?studyId=SYN-STUDY-001",
        "?studyId=SYN-STUDY-001&readiness=missing_root_cause",
        "?studyId=SYN-STUDY-001&readiness=missing_root_cause&readiness=missing_owner_capa",
        "?format=json",
        "?format=markdown",
        "?studyId=SYN-STUDY-001&readiness=close_allowed&format=markdown",
        "?readiness=missing_root_cause&readiness=missing_effectiveness&format=markdown",
        "?studyId=REAL-STUDY-88",
        "?studyId=SYN-STUDY-009",
        "?readiness=not-a-status",
        "?studyId=SYN-STUDY-001&studyId=SYN-STUDY-002",
        "?format=%6darkdown",
        "?readiness=missing_root_cause&readiness=missing_owner_capa",
        "?readiness=evidence_complete&readiness=missing_root_cause",
    ]
    for query in queries:
        client.get(f"/api/rbqm/capa/evidence-readiness{query}")

    assert store._state == before_state
    assert store._exceedance_observations == before_obs
    assert store._tick == before_tick
    assert _store_digest(store) == before_digest
    for key, packed in before_digest.items():
        assert _store_digest(store)[key][0] == packed[0]
        assert _store_digest(store)[key][1] == packed[1]
    assert plan_path.read_bytes() == before_ctq
    assert client.get("/api/ctq/active").json() == before_ctq_json

    mutated = store.capa_evidence_readiness()
    mutated["totals"]["openRiskCount"] = 0
    mutated["items"].clear()
    assert store._state == before_state


def test_invalid_study_readiness_and_encoded_queries_are_422():
    cases = [
        ("?studyId=REAL-STUDY-88", "NON_SYNTHETIC_STUDY"),
        ("?studyId=all", "NON_SYNTHETIC_STUDY"),
        ("?studyId=", "NON_SYNTHETIC_STUDY"),
        ("?studyId=SYN-STUDY-009", "UNKNOWN_SYNTHETIC_STUDY"),
        ("?studyId=SYN-NO-SUCH", "UNKNOWN_SYNTHETIC_STUDY"),
        ("?readiness=closed", "INVALID_READINESS_FILTER"),
        ("?readiness=", "INVALID_READINESS_FILTER"),
        ("?readiness=ready_for_human_close", "INVALID_READINESS_FILTER"),
        ("?readiness=missing_root_cause&readiness=missing_root_cause", "DUPLICATE_READINESS"),
        ("?readiness=missing_root_cause,missing_owner_capa", "INVALID_READINESS_FILTER"),
        ("?studyId=SYN-STUDY-001&studyId=ALL", "MULTIPLE_STUDY_FILTERS"),
        ("?format=markdown&format=json", "DUPLICATE_FORMAT"),
        ("?format=md", "INVALID_EXPORT_FORMAT"),
        ("?format=%6darkdown", "INVALID_EXPORT_FORMAT"),
        ("?format=%6ason", "INVALID_EXPORT_FORMAT"),
        ("?studyId=%53YN-STUDY-001", "NON_SYNTHETIC_STUDY"),
        ("?%73tudyId=SYN-STUDY-001", "UNKNOWN_QUERY_PARAM"),
        ("?readiness=%6dissing_root_cause", "INVALID_READINESS_FILTER"),
        ("?siteId=SYN-SITE-101", "UNKNOWN_QUERY_PARAM"),
        ("?studyId", "INVALID_CAPA_EVIDENCE_QUERY"),
        ("?foo", "INVALID_CAPA_EVIDENCE_QUERY"),
        ("?=", "UNKNOWN_QUERY_PARAM"),
        ("?studyId=SYN-STUDY-001&", "INVALID_CAPA_EVIDENCE_QUERY"),
    ]
    for query, code in cases:
        response = client.get(f"/api/rbqm/capa/evidence-readiness{query}")
        assert response.status_code == 422, f"{query} -> {response.status_code} {response.text}"
        body = response.json()
        assert body["ok"] is False
        assert body["code"] == code
        assert body["isSynthetic"] is True
        assert "未记录" not in response.text


@pytest.mark.parametrize(
    ("first", "second"),
    [
        ("evidence_complete", "close_allowed"),
        ("evidence_complete", "missing_root_cause"),
        ("missing_owner_capa", "close_allowed"),
    ],
)
@pytest.mark.parametrize("format_query", ["", "&format=markdown"])
def test_multi_readiness_rejects_non_gap_statuses(first: str, second: str, format_query: str):
    response = client.get(
        "/api/rbqm/capa/evidence-readiness"
        f"?studyId=SYN-STUDY-001&readiness={first}&readiness={second}{format_query}"
    )
    assert response.status_code == 422
    assert response.json()["code"] == "INVALID_READINESS_FILTER"

    with pytest.raises(RbqmError) as error:
        get_store().capa_evidence_readiness(
            study_id="SYN-STUDY-001",
            readiness=f"{first},{second}",
        )
    assert error.value.status == 422
    assert error.value.code == "INVALID_READINESS_FILTER"


def test_markdown_archive_lists_gaps_without_closing_or_scoring():
    response = client.get("/api/rbqm/capa/evidence-readiness?format=markdown")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("text/markdown")
    assert response.headers["content-disposition"] == (
        f'attachment; filename="{capa_evidence_filename("ALL", None, "md")}"'
    )
    markdown = response.text
    assert markdown.startswith(f"# {CAPA_EVIDENCE_ARCHIVE_WATERMARK}\n")
    assert not markdown.startswith("{")
    json_response = client.get("/api/rbqm/capa/evidence-readiness?format=json")
    assert json_response.status_code == 200
    assert json_response.headers["content-type"].startswith("application/json")
    assert json_response.json()["ok"] is True
    omitted = client.get("/api/rbqm/capa/evidence-readiness")
    assert omitted.headers["content-type"].startswith("application/json")
    assert omitted.json()["data"]["studyFilter"] == "ALL"
    assert "- autoCloseDisabled: true" in markdown
    assert "- openRiskCount: 6" in markdown
    assert "- multiGapCount: 6" in markdown
    assert "- matchedCount: 6" in markdown
    assert "label=缺人工根因" in markdown
    assert "### RSK-KRI-101" in markdown
    assert "### RSK-KRI-HIST" not in markdown
    assert "- rootCause: null" in markdown
    assert "- evidenceComplete: false" in markdown
    assert "- closeAllowed: false" in markdown
    assert "- actionCount: 0" in markdown
    assert "- taskCount: 0" in markdown
    assert "- humanCloseRequired: true" in markdown
    assert "不自动关闭，不自动补根因，不对中心打分" in markdown
    assert "ranking" not in markdown.lower()
    for key in FORBIDDEN_SCORE_KEYS:
        assert f"{key}:" not in markdown

    scoped = client.get(
        "/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001&readiness=missing_effectiveness&format=markdown"
    )
    assert scoped.status_code == 200, scoped.text
    assert scoped.headers["content-disposition"] == (
        f'attachment; filename="{capa_evidence_filename("SYN-STUDY-001", "missing_effectiveness", "md")}"'
    )
    assert "studyFilter: SYN-STUDY-001" in scoped.text
    assert "readinessFilter: missing_effectiveness" in scoped.text
    assert "### RSK-KRI-01" not in scoped.text
    assert "### RSK-QTL-001" in scoped.text


def test_non_synthetic_records_stay_out_of_the_board():
    store = get_store()
    store._state["risks"].append({
        "id": "RSK-REAL-DIRTY",
        "studyId": "REAL-STUDY-88",
        "siteId": "REAL-SITE-88",
        "scope": "site_kri",
        "title": "真实试验机密文本不应泄露",
        "status": "Detected",
        "rootCause": "真实试验机密文本不应泄露",
        "assignee": "真实CRA",
        "effectivenessNote": None,
    })
    board = _get()
    raw = json.dumps(board, ensure_ascii=False)
    assert "RSK-REAL-DIRTY" not in raw
    assert "REAL-STUDY-88" not in raw
    assert "真实试验机密文本" not in raw
    assert "REAL-STUDY-88" not in board["availableStudies"]


def test_cross_study_conflicts_and_unattributed_legacy_records_stay_out():
    store = get_store()
    risk = next(item for item in store._state["risks"] if item["id"] == "RSK-KRI-101")
    risk["capaId"] = "CAPA-OTHER"
    risk["taskId"] = "TASK-OTHER"
    risk["rootCause"] = "synthetic owner cause"
    risk["assignee"] = "synthetic owner"
    risk["effectivenessNote"] = "synthetic verified"
    store._state["actions"].append({
        "id": "CAPA-OTHER",
        "riskId": "RSK-OTHER",
        "studyId": "SYN-STUDY-002",
        "siteId": "SYN-SITE-402",
        "status": "open",
        "assignee": "other owner",
        "summary": "other study secret",
    })
    store._state["tasks"].append({
        "taskId": "TASK-OTHER",
        "relatedAlertId": "RSK-OTHER",
        "studyId": "SYN-STUDY-002",
        "siteId": "SYN-SITE-402",
        "title": "other study secret task",
        "status": "To Do",
        "assignee": "other owner",
        "dueDate": "2026-12-02T00:00:00Z",
    })
    store._state["actions"].append({
        "id": "CAPA-SITE-ONLY",
        "riskId": None,
        "siteId": "SYN-SITE-101",
        "status": "open",
        "summary": "legacy site only",
    })
    store._state["actions"].append({
        "id": "CAPA-LEGACY",
        "riskId": None,
        "siteId": "SYN-SITE-105",
        "status": "open",
        "assignee": "合成CRA-乙",
        "summary": "legacy attributed capa",
    })
    legacy_risk = next(item for item in store._state["risks"] if item["id"] == "RSK-KRI-105")
    legacy_risk["capaId"] = "CAPA-LEGACY"
    store._state["actions"].append({
        "id": "CAPA-SITE-CONFLICT",
        "riskId": "RSK-KRI-105",
        "studyId": STUDY_ID,
        "siteId": "SYN-SITE-402",
        "status": "open",
        "summary": "same study wrong site",
    })

    board = _get("?studyId=SYN-STUDY-001")
    raw = json.dumps(board, ensure_ascii=False)
    assert "other study secret" not in raw
    assert "legacy site only" not in raw
    assert "same study wrong site" not in raw
    row = next(item for item in board["items"] if item["riskId"] == "RSK-KRI-101")
    assert row["actions"] == []
    assert row["tasks"] == []
    assert row["readinessCodes"] == ["evidence_complete"]
    assert row["closeAllowed"] is False
    legacy = next(item for item in board["items"] if item["riskId"] == "RSK-KRI-105")
    assert [action["id"] for action in legacy["actions"]] == ["CAPA-LEGACY"]
    assert legacy["actions"][0]["summary"] == "legacy attributed capa"

    other = _get("?studyId=SYN-STUDY-002")
    assert "other study secret" not in json.dumps(other, ensure_ascii=False)


def test_markdown_keeps_review_fields_that_json_contains():
    store = get_store()
    _inject_positive_and_partial(store)
    document = _get("?studyId=SYN-STUDY-001&readiness=close_allowed")
    response = client.get(
        "/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001&readiness=close_allowed&format=markdown"
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/markdown")
    markdown = response.text
    ready = document["items"][0]
    assert ready["rootCause"] in markdown
    assert ready["assignee"] in markdown
    assert ready["effectivenessNote"] in markdown
    action = ready["actions"][0]
    task = ready["tasks"][0]
    for token in (action["summary"], action["status"], action["assignee"], action["id"]):
        assert token in markdown
    for token in (task["title"], task["status"], task["assignee"], task["dueDate"], task["taskId"]):
        assert token in markdown
    assert "other study secret" not in markdown


def test_markdown_retains_every_public_json_field_including_zero_and_empty():
    store = get_store()
    store._state["risks"].append({
        "id": "RSK-CAPA-FIELDS",
        "studyId": STUDY_ID,
        "siteId": "SYN-SITE-101",
        "scope": "site_kri",
        "title": "动态字段样本",
        "status": "Detected",
        "metric": "query_rate",
        "metricValue": 0,
        "rootCause": "",
        "assignee": "合成责任人",
        "effectivenessNote": "合成有效性",
        "taskId": "TASK-CAPA-ZERO",
        "capaId": "CAPA-FIELDS",
        "generatedAt": "2026-11-18T03:00:00Z",
    })
    store._state["actions"].extend([
        {
            "id": "CAPA-FIELDS",
            "riskId": "RSK-CAPA-FIELDS",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
            "category": "Action category",
            "status": "open",
            "assignee": "Action owner",
            "summary": "Action summary",
            "openDate": "2026-12-01",
            "closeDate": "2026-12-09",
            "cycleTimeDays": 8,
        },
        {
            "id": "CAPA-ZERO",
            "riskId": "RSK-CAPA-FIELDS",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
            "category": "",
            "status": "open",
            "assignee": "",
            "summary": "",
            "openDate": "2026-12-02",
            "closeDate": None,
            "cycleTimeDays": 0,
        },
    ])
    store._state["tasks"].extend([
        {
            "taskId": "TASK-CAPA-FIELDS",
            "title": "Task title",
            "relatedAlertId": "RSK-CAPA-FIELDS",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
            "siteName": "Study 1 site",
            "assignee": "Task owner",
            "category": "Task category",
            "status": "To Do",
            "priority": "High",
            "createdAt": "2026-12-01T00:00:00Z",
            "dueDate": "2026-12-05T00:00:00Z",
        },
        {
            "taskId": "TASK-CAPA-ZERO",
            "title": "",
            "relatedAlertId": "RSK-CAPA-FIELDS",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
            "siteName": "",
            "assignee": "",
            "category": "",
            "status": "",
            "priority": "",
            "createdAt": None,
            "dueDate": None,
        },
    ])
    document = _get(f"?studyId={STUDY_ID}")
    item = next(row for row in document["items"] if row["riskId"] == "RSK-CAPA-FIELDS")
    response = client.get(
        f"/api/rbqm/capa/evidence-readiness?studyId={STUDY_ID}&format=markdown"
    )
    assert response.status_code == 200
    assert response.headers["content-type"].startswith("text/markdown")
    assert "attachment;" in response.headers["content-disposition"]
    markdown = response.text
    assert not markdown.startswith("{")
    for key, value in item.items():
        if key in {"actions", "tasks"}:
            continue
        assert f"- {key}: {format_markdown_field(value)}" in markdown
    assert list(item["actions"][0]) == [
        "id", "riskId", "studyId", "siteId", "category", "status",
        "assignee", "summary", "openDate", "closeDate", "cycleTimeDays",
    ]
    assert list(item["tasks"][0]) == [
        "taskId", "title", "relatedAlertId", "studyId", "siteId", "siteName",
        "assignee", "category", "status", "priority", "createdAt", "dueDate",
    ]
    for action in item["actions"]:
        line = "- action: " + " · ".join(
            f"{key}={format_markdown_field(action[key])}" for key in action
        )
        assert line in markdown
    for task in item["tasks"]:
        line = "- task: " + " · ".join(
            f"{key}={format_markdown_field(task[key])}" for key in task
        )
        assert line in markdown
    zero_action = next(action for action in item["actions"] if action["id"] == "CAPA-ZERO")
    zero_task = next(task for task in item["tasks"] if task["taskId"] == "TASK-CAPA-ZERO")
    assert item["metricValue"] == 0
    assert item["rootCause"] == ""
    assert item["scope"] == "site_kri"
    assert item["metric"] == "query_rate"
    assert zero_action["cycleTimeDays"] == 0
    assert zero_action["summary"] == ""
    assert zero_action["closeDate"] is None
    assert zero_task["siteName"] == ""
    assert zero_task["priority"] == ""
    assert zero_task["createdAt"] is None
    assert "cycleTimeDays=0" in markdown
    assert "closeDate=null" in markdown
    assert "summary= ·" in markdown
    assert "siteName= ·" in markdown
    assert "priority= ·" in markdown
    assert "createdAt=null" in markdown
    assert "Action category" in markdown
    assert "Study 1 site" in markdown
    assert "Task category" in markdown
    assert "relatedAlertId=RSK-CAPA-FIELDS" in markdown
    assert "riskId=RSK-CAPA-FIELDS" in markdown


def _inject_single_and_double_gaps(store) -> None:
    store._state["risks"].extend([
        {
            "id": "RSK-CAPA-ROOT-ONLY",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
            "scope": "site_kri",
            "title": "只缺人工根因",
            "metric": "informed_consent_sd",
            "metricValue": 3.5,
            "status": "Under_RCA",
            "rootCause": None,
            "assignee": "合成CRA-丙",
            "effectivenessNote": "合成复核：有效性说明已录入。",
            "taskId": None,
            "capaId": None,
        },
        {
            "id": "RSK-CAPA-ROOT-OWNER",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-105",
            "scope": "site_kri",
            "title": "同时缺根因与责任人",
            "metric": "informed_consent_sd",
            "metricValue": 3.5,
            "status": "Action_In_Progress",
            "rootCause": "",
            "assignee": None,
            "effectivenessNote": "合成复核：有效性说明已录入。",
            "taskId": None,
            "capaId": None,
        },
        {
            "id": "RSK-CAPA-OWNER-ONLY",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
            "scope": "site_kri",
            "title": "只缺责任人",
            "metric": "informed_consent_sd",
            "metricValue": 3.5,
            "status": "Action_In_Progress",
            "rootCause": "合成根因：已录入。",
            "assignee": None,
            "effectivenessNote": "合成复核：有效性说明已录入。",
            "taskId": None,
            "capaId": None,
        },
        {
            "id": "RSK-CAPA-MULTI-GAP",
            "studyId": STUDY_ID,
            "siteId": "SYN-SITE-101",
            "scope": "site_kri",
            "title": "三项缺口同时存在",
            "metric": "informed_consent_sd",
            "metricValue": 3.5,
            "status": "Under_RCA",
            "rootCause": None,
            "assignee": None,
            "effectivenessNote": None,
            "taskId": None,
            "capaId": None,
        },
    ])


def test_multi_gap_intersection_aligns_list_counts_and_archives():
    store = get_store()
    _inject_single_and_double_gaps(store)
    single = _get("?studyId=SYN-STUDY-001&readiness=missing_root_cause")
    single_ids = [item["riskId"] for item in single["items"]]
    assert "RSK-CAPA-ROOT-ONLY" in single_ids
    assert "RSK-CAPA-ROOT-OWNER" in single_ids
    assert "RSK-CAPA-OWNER-ONLY" not in single_ids
    assert single["readinessFilter"] == "missing_root_cause"
    assert single["matchedCount"] == len(single["items"])

    intersection = _get(
        "?studyId=SYN-STUDY-001&readiness=missing_owner_capa&readiness=missing_root_cause"
    )
    intersection_ids = [item["riskId"] for item in intersection["items"]]
    assert intersection["readinessFilter"] == "missing_root_cause,missing_owner_capa"
    assert intersection["studyFilter"] == "SYN-STUDY-001"
    assert "RSK-CAPA-ROOT-OWNER" in intersection_ids
    assert "RSK-CAPA-MULTI-GAP" in intersection_ids
    assert "RSK-CAPA-ROOT-ONLY" not in intersection_ids
    assert "RSK-CAPA-OWNER-ONLY" not in intersection_ids
    assert intersection["matchedCount"] == len(intersection["items"])
    assert intersection["totals"]["openRiskCount"] == single["totals"]["openRiskCount"]
    for item in intersection["items"]:
        assert "missing_root_cause" in item["readinessCodes"]
        assert "missing_owner_capa" in item["readinessCodes"]

    reversed_query = _get(
        "?studyId=SYN-STUDY-001&readiness=missing_root_cause&readiness=missing_owner_capa"
    )
    assert reversed_query == intersection

    triple = _get(
        "?studyId=SYN-STUDY-001"
        "&readiness=missing_root_cause"
        "&readiness=missing_owner_capa"
        "&readiness=missing_effectiveness"
    )
    triple_ids = [item["riskId"] for item in triple["items"]]
    assert triple["readinessFilter"] == (
        "missing_root_cause,missing_owner_capa,missing_effectiveness"
    )
    assert "RSK-CAPA-MULTI-GAP" in triple_ids
    assert "RSK-CAPA-ROOT-OWNER" not in triple_ids
    assert "RSK-CAPA-ROOT-ONLY" not in triple_ids

    json_export = client.get(
        "/api/rbqm/capa/evidence-readiness"
        "?studyId=SYN-STUDY-001&readiness=missing_root_cause"
        "&readiness=missing_owner_capa&format=json"
    )
    assert json_export.status_code == 200
    assert json_export.json()["data"] == intersection

    markdown = client.get(
        "/api/rbqm/capa/evidence-readiness"
        "?studyId=SYN-STUDY-001&readiness=missing_root_cause"
        "&readiness=missing_owner_capa&format=markdown"
    )
    assert markdown.status_code == 200
    assert markdown.headers["content-disposition"] == (
        'attachment; filename="'
        + capa_evidence_filename(
            "SYN-STUDY-001",
            "missing_root_cause,missing_owner_capa",
            "md",
        )
        + '"'
    )
    assert "studyFilter: SYN-STUDY-001" in markdown.text
    assert "readinessFilter: missing_root_cause,missing_owner_capa" in markdown.text
    assert f"- matchedCount: {intersection['matchedCount']}" in markdown.text
    assert "### RSK-CAPA-ROOT-OWNER" in markdown.text
    assert "### RSK-CAPA-MULTI-GAP" in markdown.text
    assert "### RSK-CAPA-ROOT-ONLY" not in markdown.text
    assert "### RSK-CAPA-OWNER-ONLY" not in markdown.text
    _assert_no_scores(intersection)


def test_offline_snapshot_matches_live_all_and_study_boards():
    snapshot = json.loads(OFFLINE.read_text(encoding="utf-8"))
    datasets = snapshot["datasets"]
    live_all = _get()
    assert datasets["/api/rbqm/capa/evidence-readiness"] == live_all
    assert datasets["/api/rbqm/capa/evidence-readiness?studyId=ALL"] == live_all
    assert datasets["/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001"] == _get("?studyId=SYN-STUDY-001")

"""Read-only review pack: copy the bound RBQM version, or stay untraceable."""

import json
from copy import deepcopy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import reset_store as reset_ctq
from src.rbqm.review_pack import build_review
from src.rbqm.service import get_store, reset_store as reset_rbqm
from src.rbqm.synthetic import STUDY_ID

client = TestClient(app)
FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
CANDIDATE = "CAND-SYN-SITE-101-informed_consent_sd"


@pytest.fixture(autouse=True)
def _clean(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "plan.json"))
    reset_ctq()
    reset_rbqm()
    yield
    reset_ctq()
    reset_rbqm()


def _rule(version: str, study_id: str, candidate_id: str) -> dict:
    listed = client.get("/api/rbqm/thresholds").json()["data"]["versions"]
    found = next(
        item for item in listed if item["configVersion"] == version and item["studyId"] == study_id
    )
    return next(rule for rule in found["rules"] if rule.get("candidateId") == candidate_id)


def _qtl_ids() -> list[str]:
    risks = client.get("/api/rbqm/risks").json()["data"]
    return [item["id"] for item in risks if item["scope"] == "study_qtl"]


def _approve_other_store(action: float) -> None:
    draft_id = client.post("/api/ctq/extract", json={"protocolText": FIXTURE.read_text(encoding="utf-8")}).json()["draftId"]
    approved = client.post(f"/api/ctq/drafts/{draft_id}/approve", json={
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
    })
    assert approved.status_code == 200, approved.text


def _review(subject_id: str) -> dict:
    response = client.get(f"/api/rbqm/reviews/{subject_id}")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["isSynthetic"] is True
    return body["data"]


def test_positive_review_copies_the_bound_historical_version_not_the_other_store():
    _approve_other_store(12)
    active = client.get("/api/ctq/active").json()["active"]
    current = next(rule for rule in active["legacyThresholdMap"] if rule["candidateId"] == "KRI-01")
    assert current["actionThreshold"] == 12
    assert current["warningThreshold"] == 1.5
    rule = _rule("v-mist-1", "SYN-FICTION-MIST-001", "KRI-01")
    assert rule["unit"] == "百分比"
    assert rule["warningThreshold"] == 4
    assert rule["actionThreshold"] == 9
    newer = _rule("v-mist-2", "SYN-FICTION-MIST-001", "KRI-01")
    assert newer["warningThreshold"] == 1
    assert newer["actionThreshold"] == 2

    for subject_id in ("RSK-KRI-01", "KRI-01"):
        review = _review(subject_id)
        assert review["readOnly"] is True
        assert review["studyId"] == "SYN-FICTION-MIST-001"
        assert review["candidateId"] == "KRI-01"
        assert review["traceable"] is True
        assert review["configVersion"] == rule["configVersion"]
        assert review["unit"] == rule["unit"]
        assert review["warningThreshold"] == rule["warningThreshold"]
        assert review["actionThreshold"] == rule["actionThreshold"]
        assert review["thresholdId"] == rule["thresholdId"]
        assert review["humanDecision"] == "未确认"
        assert review["candidateStatus"] == "未确认"
        assert review["exceedanceCount"] == 1
        assert review["generatedAt"] == "2026-11-18T03:00:00Z"
        assert "RSK-QTL-001" in _qtl_ids()
        assert review["studyQtlIds"] == []
        text = json.dumps(review, ensure_ascii=False)
        assert "已升级" not in text
        assert review["warningThreshold"] != current["warningThreshold"]
        assert review["actionThreshold"] != current["actionThreshold"]
        assert review["configVersion"] != newer["configVersion"]
        assert "1.5" not in text
        assert "12" not in text


def test_missing_version_or_wrong_study_is_untraceable_and_does_not_borrow_current_limits():
    _approve_other_store(12)
    for subject_id in ("RSK-KRI-MISSING", "RSK-KRI-WRONG-STUDY"):
        review = _review(subject_id)
        assert review["traceable"] is False
        assert review["label"] == "无法溯源"
        assert "configVersion" not in review
        assert "unit" not in review
        assert "warningThreshold" not in review
        assert "actionThreshold" not in review
        assert "thresholdId" not in review
        text = json.dumps(review, ensure_ascii=False)
        assert "12" not in text
        assert "1.5" not in text
        assert "8.0" not in text
        assert "9.0" not in text
        assert "百分比" not in text
        listed = client.get(f"/api/rbqm/risks/{subject_id}").json()["data"]["risk"]
        assert review["exceedanceCount"] == listed["exceedanceCount"] == 1
        assert review["generatedAt"] == listed["generatedAt"]
        assert review["generatedAt"]
        if subject_id == "RSK-KRI-MISSING":
            assert review["studyQtlIds"] == ["RSK-QTL-001"]
        else:
            assert review["studyQtlIds"] == []


def test_module_does_not_copy_limits_kept_on_the_record_itself():
    record = {
        "id": "CAND-SYN-SITE-101-informed_consent_sd",
        "status": "pending_confirmation",
        "studyId": STUDY_ID,
        "siteId": "SYN-SITE-101",
        "metric": "informed_consent_sd",
        "scope": "study_candidate",
        "unit": "百分比",
        "warningThreshold": 4,
        "actionThreshold": 9,
        "configVersion": "v0",
        "exceedanceCount": 2,
        "generatedAt": "2026-11-24T08:00:01Z",
    }
    review = build_review(
        record,
        [],
        candidate=record,
        risks=[
            {"id": "RSK-QTL-001", "scope": "study_qtl", "studyId": STUDY_ID},
            {"id": "RSK-QTL-OTHER", "scope": "study_qtl", "studyId": "SYN-OTHER"},
        ],
        subject_kind="candidate",
    )
    assert review["label"] == "无法溯源"
    assert review["exceedanceCount"] == 2
    assert review["candidateStatus"] == "待确认"
    assert review["humanDecision"] == "未确认"
    assert review["studyQtlIds"] == ["RSK-QTL-001"]
    assert "warningThreshold" not in review
    assert "actionThreshold" not in review
    assert "unit" not in review
    assert "已确认" not in json.dumps(review, ensure_ascii=False)
    assert "已升级" not in json.dumps(review, ensure_ascii=False)


def test_two_crossings_review_as_one_unconfirmed_candidate_and_do_not_add_a_qtl():
    before = _qtl_ids()
    opened = client.post("/api/rbqm/site-exceedances", json={
        "operator": "中央监查员-合成",
        "observations": [
            {
                "studyId": STUDY_ID,
                "siteId": "SYN-SITE-101",
                "metric": "informed_consent_sd",
                "value": 3.5,
                "observedAt": "2026-11-02",
            },
            {
                "studyId": STUDY_ID,
                "siteId": "SYN-SITE-101",
                "metric": "informed_consent_sd",
                "value": 3.8,
                "observedAt": "2026-11-09",
            },
        ],
    })
    assert opened.status_code == 200, opened.text
    pending = opened.json()["data"]["pending"]
    assert [item["id"] for item in pending] == [CANDIDATE]
    assert pending[0]["exceedanceCount"] == 2
    assert pending[0]["status"] == "pending_confirmation"
    assert opened.json()["data"]["studyLevel"] == []
    assert opened.json()["data"]["studyQtlIds"] == before

    review = _review(CANDIDATE)
    assert review["subjectKind"] == "candidate"
    assert review["candidateStatus"] == "待确认"
    assert review["humanDecision"] == "未确认"
    assert review["exceedanceCount"] == 2
    assert review["generatedAt"] == pending[0]["generatedAt"]
    assert review["studyQtlIds"] == before
    assert review["configVersion"] == "v1"
    assert review["unit"] == "SD"
    assert review["warningThreshold"] == 2
    assert review["actionThreshold"] == 3
    text = json.dumps(review, ensure_ascii=False)
    assert "已确认" not in text
    assert "已升级" not in text
    assert _qtl_ids() == before
    assert len(client.get("/api/rbqm/study-candidates").json()["data"]["pending"]) == 1

    saved = client.post("/api/rbqm/thresholds", json={
        "operator": "合成质量员甲",
        "rules": [{
            "scope": "site_kri",
            "ctqId": "CTQ-ICF",
            "metric": "informed_consent_sd",
            "dimension": "INFORMED CONSENT",
            "unit": "SD",
            "warningThreshold": 1.25,
            "actionThreshold": 4.5,
            "weight": 0.25,
            "rationale": "较新版本，不能改写已经绑定的复盘。",
        }],
    })
    assert saved.status_code == 200, saved.text
    again = _review(CANDIDATE)
    assert again["configVersion"] == "v1"
    assert again["warningThreshold"] == 2
    assert again["actionThreshold"] == 3
    assert again["exceedanceCount"] == 2
    assert again["humanDecision"] == "未确认"
    assert "已确认" not in json.dumps(again, ensure_ascii=False)
    assert _qtl_ids() == before
    assert "1.25" not in json.dumps(again)
    assert "4.5" not in json.dumps(again)


def test_risk_without_recorded_count_and_time_does_not_open():
    response = client.get("/api/rbqm/reviews/RSK-KRI-101")
    assert response.status_code == 422
    body = response.json()
    assert body["code"] == "REVIEW_NOT_OPENABLE"
    text = json.dumps(body, ensure_ascii=False)
    assert "未记录" not in text
    assert "warningThreshold" not in body
    assert "actionThreshold" not in body


def test_historical_risk_has_four_complete_evidence_parts_without_inference():
    review = _review("RSK-KRI-HIST")
    fact = review["rcaEvidence"]["triggerFact"]
    assert review["traceable"] is True
    assert review["exceedanceCount"] == 1
    assert review["generatedAt"] <= review["rcaEvidence"]["auditTrail"][0]["timestamp"]
    assert (fact["metric"], fact["metricValue"], fact["configVersion"], fact["unit"]) == ("informed_consent_sd", 3.5, "v1", "SD")
    assert (fact["warningThreshold"], fact["actionThreshold"], fact["observations"]) == (2, 3, [])
    assert [(item["id"], item["fromStatus"], item["toStatus"]) for item in review["rcaEvidence"]["auditTrail"]] == [("AUD-0004", "Effectiveness_Check", "Closed")]
    assert review["rcaEvidence"]["autoInferenceDisabled"] is True
    assert review["rcaEvidence"]["disclaimer"] == "不含自动根因推断，规则触发不等同于已证实根因"
    for key, original in (
        ("rootCause", "合成根因：旧版知情同意书仍在使用。"),
        ("actionSummary", "合成中心更换现行版本并复训。"),
        ("effectivenessNote", "合成复核：随后两次访视未再使用旧版。"),
    ):
        assert review["rcaEvidence"]["humanAssessment"][key] == {
            "entered": True, "value": original, "displayText": f"人工录入研判：{original}"
        }
    assert review["rcaEvidence"]["evidenceGaps"] == []


def test_rule_fact_is_not_promoted_to_human_assessment_and_uses_only_bound_version():
    review = _review("RSK-KRI-01")
    evidence = review["rcaEvidence"]
    fact = evidence["triggerFact"]
    assert (fact["metric"], fact["metricValue"], fact["configVersion"], fact["unit"]) == ("overdue_consent_rate", 9, "v-mist-1", "百分比")
    assert (fact["warningThreshold"], fact["actionThreshold"]) == (4, 9)
    assert [item["id"] for item in evidence["auditTrail"]] == ["AUD-0005"]
    assert all(evidence["humanAssessment"][key] == {"entered": False, "value": None, "displayText": "未录入（证据缺口）"} for key in ("rootCause", "actionSummary", "effectivenessNote"))
    assert {gap["code"] for gap in evidence["evidenceGaps"]} == {"ROOT_CAUSE_MISSING", "ACTION_SUMMARY_MISSING", "EFFECTIVENESS_NOTE_MISSING"}


def test_candidate_observations_survive_separate_requests_and_replay_is_deduplicated():
    rows = [
        {"studyId": STUDY_ID, "siteId": "SYN-SITE-101", "metric": "informed_consent_sd", "value": value, "observedAt": date}
        for value, date in ((3.5, "2026-11-02"), (3.8, "2026-11-09"))
    ]
    for row in (rows[0], rows[0], rows[1]):
        response = client.post("/api/rbqm/site-exceedances", json={"operator": "中央监查员-合成", "observations": [row]})
        assert response.status_code == 200, response.text
    review = _review(CANDIDATE)
    evidence = review["rcaEvidence"]
    assert review["exceedanceCount"] == 2
    assert (review["candidateStatus"], review["humanDecision"]) == ("待确认", "未确认")
    assert evidence["triggerFact"]["observations"] == [
        {"value": 3.5, "observedAt": "2026-11-02"}, {"value": 3.8, "observedAt": "2026-11-09"}
    ]
    assert (evidence["triggerFact"]["configVersion"], evidence["triggerFact"]["warningThreshold"], evidence["triggerFact"]["actionThreshold"], evidence["triggerFact"]["unit"]) == ("v1", 2, 3, "SD")
    assert [item["eventType"] for item in evidence["auditTrail"]] == ["CANDIDATE_RECORDED"]
    assert {gap["code"] for gap in evidence["evidenceGaps"]} == {"ROOT_CAUSE_MISSING", "ACTION_SUMMARY_MISSING", "EFFECTIVENESS_NOTE_MISSING"}
    assert "已确认" not in json.dumps(review, ensure_ascii=False)
    assert "已升级" not in json.dumps(review, ensure_ascii=False)
    assert review["studyQtlIds"] == ["RSK-QTL-001"]


def test_untraceable_evidence_has_no_borrowed_limits_or_unit():
    for subject_id in ("RSK-KRI-MISSING", "RSK-KRI-WRONG-STUDY"):
        review = _review(subject_id)
        fact = review["rcaEvidence"]["triggerFact"]
        assert all(fact[key] is None for key in ("configVersion", "unit", "warningThreshold", "actionThreshold", "thresholdId"))
        assert "HISTORICAL_THRESHOLD_UNTRACEABLE" in {gap["code"] for gap in review["rcaEvidence"]["evidenceGaps"]}
        assert {"ROOT_CAUSE_MISSING", "ACTION_SUMMARY_MISSING", "EFFECTIVENESS_NOTE_MISSING"} <= {gap["code"] for gap in review["rcaEvidence"]["evidenceGaps"]}


def test_non_synthetic_and_cross_subject_events_are_isolated_and_reads_do_not_mutate_state():
    store = get_store()
    store._state["risks"].append({
        "id": "RSK-EXTERNAL", "studyId": "OTHER-STUDY", "scope": "site_kri", "metric": "informed_consent_sd",
        "metricValue": 3.5, "unit": "SD", "configVersion": "v1", "exceedanceCount": 1,
        "generatedAt": "2026-11-19T00:00:00Z", "rootCause": None,
    })
    store._state["events"].extend([
        {"eventId": "AUD-OTHER-RISK", "type": "TRANSITION", "riskId": "RSK-KRI-101", "at": "2026-11-19T00:00:00Z", "actorName": "另一主体", "fromStatus": None, "toStatus": None, "note": "other", "after": {"candidateId": "KRI-01"}},
        {"eventId": "AUD-OTHER-CAND", "type": "CANDIDATE_RECORDED", "riskId": None, "at": "2026-11-19T00:00:00Z", "actorName": "另一主体", "fromStatus": None, "toStatus": None, "note": "other", "after": {"created": ["CAND-OTHER"]}},
    ])
    keys = ("risks", "studyCandidates", "studyQtlIds", "actions", "tasks", "events")
    before = {key: deepcopy(store._state.get(key)) for key in keys}
    assert _review("RSK-EXTERNAL")["rcaEvidence"]["triggerFact"]["unit"] is None
    assert _review("RSK-EXTERNAL")["traceable"] is False
    assert [item["id"] for item in _review("RSK-KRI-01")["rcaEvidence"]["auditTrail"]] == ["AUD-0005"]
    rows = [
        {"studyId": STUDY_ID, "siteId": "SYN-SITE-101", "metric": "informed_consent_sd", "value": value, "observedAt": date}
        for value, date in ((3.5, "2026-11-02"), (3.8, "2026-11-09"))
    ]
    client.post("/api/rbqm/site-exceedances", json={"operator": "合成", "observations": rows})
    after_write = {key: deepcopy(store._state.get(key)) for key in keys}
    for _ in range(2):
        assert [item["eventType"] for item in _review(CANDIDATE)["rcaEvidence"]["auditTrail"]] == ["CANDIDATE_RECORDED"]
    assert {key: store._state.get(key) for key in keys} == after_write
    assert before["risks"] == after_write["risks"]

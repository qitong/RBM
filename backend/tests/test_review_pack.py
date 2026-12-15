"""Read-only review pack: copy the bound RBQM version, or stay untraceable."""

import json
import re
from copy import deepcopy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import reset_store as reset_ctq
from src.rbqm.review_pack import SYNTHETIC_REVIEW_WATERMARK, build_review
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


def test_filter_reviews_precisely_by_evidence_gap_study_and_site():
    gap_resp = client.get(
        "/api/rbqm/reviews",
        params=[("studyId", "SYN-STUDY-001"), ("studyId", "SYN-FICTION-MIST-001"), ("hasEvidenceGap", "true")],
    )
    assert gap_resp.status_code == 200, gap_resp.text
    gap_body = gap_resp.json()
    assert gap_body["isSynthetic"] is True
    gap_items = gap_body["data"]
    gap_ids = [item["subjectId"] for item in gap_items]
    assert "RSK-KRI-01" in gap_ids
    assert "RSK-KRI-MISSING" in gap_ids
    assert "RSK-KRI-HIST" not in gap_ids
    assert "RSK-KRI-101" not in gap_ids
    assert "RSK-KRI-WRONG-STUDY" not in gap_ids
    kri_01 = next(item for item in gap_items if item["subjectId"] == "RSK-KRI-01")
    assert kri_01["hasEvidenceGap"] is True
    assert kri_01["evidenceGapCount"] == 3
    assert set(kri_01["evidenceGapCodes"]) == {
        "ROOT_CAUSE_MISSING",
        "ACTION_SUMMARY_MISSING",
        "EFFECTIVENESS_NOTE_MISSING",
    }
    assert (kri_01["traceable"], kri_01["configVersion"], kri_01["unit"], kri_01["warningThreshold"], kri_01["actionThreshold"]) == (
        True,
        "v-mist-1",
        "百分比",
        4.0,
        9.0,
    )

    complete_resp = client.get(
        "/api/rbqm/reviews",
        params=[("studyId", "SYN-STUDY-001,SYN-FICTION-MIST-001"), ("hasEvidenceGap", "false")],
    )
    assert complete_resp.status_code == 200, complete_resp.text
    complete_items = complete_resp.json()["data"]
    assert [item["subjectId"] for item in complete_items] == ["RSK-KRI-HIST"]
    assert complete_items[0]["hasEvidenceGap"] is False
    assert complete_items[0]["evidenceGapCount"] == 0
    assert complete_items[0]["evidenceGapCodes"] == []
    assert complete_items[0]["isSynthetic"] is True
    assert complete_items[0]["readOnly"] is True

    combo_mist = client.get("/api/rbqm/reviews", params={"studyId": "SYN-FICTION-MIST-001", "siteId": "SYN-SITE-101"})
    assert combo_mist.status_code == 200
    assert [item["subjectId"] for item in combo_mist.json()["data"]] == ["RSK-KRI-01"]

    combo_empty = client.get("/api/rbqm/reviews", params={"studyId": "SYN-STUDY-001", "siteId": "SYN-SITE-101"})
    assert combo_empty.status_code == 200
    assert combo_empty.json()["data"] == []


def test_export_complete_historical_review_pack_retains_bound_v1_and_four_rca_columns():
    _approve_other_store(12)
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
            "rationale": "较新版本，导出仍须绑定历史 v1。",
        }],
    })
    assert saved.status_code == 200

    response = client.get("/api/rbqm/reviews/RSK-KRI-HIST/export")
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("application/json")
    assert response.headers["content-disposition"] == 'attachment; filename="rbqm-review-RSK-KRI-HIST.json"'
    exported = response.json()
    assert exported["isSynthetic"] is True
    assert exported["readOnly"] is True
    assert exported["autoInferenceDisabled"] is True
    assert exported["syntheticWatermark"] == SYNTHETIC_REVIEW_WATERMARK
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", exported["exportedAt"])
    assert (exported["subjectId"], exported["subjectKind"], exported["studyId"]) == ("RSK-KRI-HIST", "risk", STUDY_ID)
    assert (exported["traceable"], exported["configVersion"], exported["unit"], exported["warningThreshold"], exported["actionThreshold"]) == (
        True,
        "v1",
        "SD",
        2.0,
        3.0,
    )
    evidence = exported["rcaEvidence"]
    assert evidence["autoInferenceDisabled"] is True
    assert evidence["disclaimer"] == "不含自动根因推断，规则触发不等同于已证实根因"
    assert [item["id"] for item in evidence["auditTrail"]] == ["AUD-0004"]
    for key, original in (
        ("rootCause", "合成根因：旧版知情同意书仍在使用。"),
        ("actionSummary", "合成中心更换现行版本并复训。"),
        ("effectivenessNote", "合成复核：随后两次访视未再使用旧版。"),
    ):
        assert evidence["humanAssessment"][key] == {
            "entered": True,
            "value": original,
            "displayText": f"人工录入研判：{original}",
        }
    assert evidence["evidenceGaps"] == []
    without_stamp = {k: v for k, v in exported.items() if k != "exportedAt"}
    raw_text = json.dumps(without_stamp, ensure_ascii=False)
    assert "未记录" not in raw_text
    assert "1.25" not in raw_text
    assert "4.5" not in raw_text


def test_pending_candidate_filter_and_export_keep_two_observations_without_confirming_or_adding_qtl():
    before_qtl = _qtl_ids()
    opened = client.post("/api/rbqm/site-exceedances", json={
        "operator": "中央监查员-合成",
        "observations": [
            {"studyId": STUDY_ID, "siteId": "SYN-SITE-101", "metric": "informed_consent_sd", "value": 3.5, "observedAt": "2026-11-02"},
            {"studyId": STUDY_ID, "siteId": "SYN-SITE-101", "metric": "informed_consent_sd", "value": 3.8, "observedAt": "2026-11-09"},
        ],
    })
    assert opened.status_code == 200

    filtered = client.get(
        "/api/rbqm/reviews",
        params={"studyId": STUDY_ID, "siteId": "SYN-SITE-101", "hasEvidenceGap": "true"},
    )
    assert filtered.status_code == 200
    rows = filtered.json()["data"]
    assert [row["subjectId"] for row in rows] == [CANDIDATE]
    assert rows[0]["subjectKind"] == "candidate"
    assert rows[0]["exceedanceCount"] == 2
    assert rows[0]["candidateStatus"] == "待确认"
    assert rows[0]["humanDecision"] == "未确认"
    assert (rows[0]["traceable"], rows[0]["configVersion"], rows[0]["warningThreshold"], rows[0]["actionThreshold"], rows[0]["unit"]) == (
        True,
        "v1",
        2.0,
        3.0,
        "SD",
    )
    row_text = json.dumps(rows[0], ensure_ascii=False)
    assert "已确认" not in row_text
    assert "已升级" not in row_text
    assert "未记录" not in row_text

    exported_resp = client.get(f"/api/rbqm/reviews/{CANDIDATE}/export")
    assert exported_resp.status_code == 200
    assert exported_resp.headers["content-disposition"] == f'attachment; filename="rbqm-review-{CANDIDATE}.json"'
    exported = exported_resp.json()
    assert exported["isSynthetic"] is True
    assert exported["syntheticWatermark"] == SYNTHETIC_REVIEW_WATERMARK
    assert exported["exceedanceCount"] == 2
    assert exported["candidateStatus"] == "待确认"
    assert exported["humanDecision"] == "未确认"
    assert (exported["configVersion"], exported["warningThreshold"], exported["actionThreshold"], exported["unit"]) == ("v1", 2.0, 3.0, "SD")
    assert exported["rcaEvidence"]["triggerFact"]["observations"] == [
        {"value": 3.5, "observedAt": "2026-11-02"},
        {"value": 3.8, "observedAt": "2026-11-09"},
    ]
    export_text = json.dumps(exported, ensure_ascii=False)
    assert "已确认" not in export_text
    assert "已升级" not in export_text
    assert "未记录" not in export_text
    assert _qtl_ids() == before_qtl


def test_untraceable_filter_and_export_do_not_borrow_limits_and_unopenable_risk_returns_422():
    _approve_other_store(12)
    listed = client.get("/api/rbqm/reviews").json()["data"]
    listed_ids = {item["subjectId"] for item in listed}
    assert "RSK-KRI-101" not in listed_ids
    assert {"RSK-KRI-MISSING", "RSK-KRI-WRONG-STUDY"} <= listed_ids

    for subject_id in ("RSK-KRI-MISSING", "RSK-KRI-WRONG-STUDY"):
        summary = next(item for item in listed if item["subjectId"] == subject_id)
        assert summary["traceable"] is False
        assert summary["label"] == "无法溯源"
        for forbidden_key in ("configVersion", "unit", "warningThreshold", "actionThreshold", "thresholdId"):
            assert forbidden_key not in summary
        summary_text = json.dumps(summary, ensure_ascii=False)
        for token in ("1.5", "8.0", "9.0", "2.0", "3.0", "百分比", "SD", "v0", "v1", "未记录"):
            assert token not in summary_text

        exp_resp = client.get(f"/api/rbqm/reviews/{subject_id}/export")
        assert exp_resp.status_code == 200
        exported = exp_resp.json()
        assert exported["traceable"] is False
        assert exported["label"] == "无法溯源"
        for forbidden_key in ("configVersion", "unit", "warningThreshold", "actionThreshold", "thresholdId"):
            assert forbidden_key not in exported
            assert exported["rcaEvidence"]["triggerFact"][forbidden_key] is None
        without_stamp = {k: v for k, v in exported.items() if k != "exportedAt"}
        exp_text = json.dumps(without_stamp, ensure_ascii=False)
        for token in ("1.5", "8.0", "9.0", "2.0", "3.0", "百分比", "SD", "v0", "v1", "未记录"):
            assert token not in exp_text

    refused = client.get("/api/rbqm/reviews/RSK-KRI-101/export")
    assert refused.status_code == 422
    refused_body = refused.json()
    assert refused_body["code"] == "REVIEW_NOT_OPENABLE"
    assert "未记录" not in json.dumps(refused_body, ensure_ascii=False)
    assert "warningThreshold" not in refused_body
    assert "actionThreshold" not in refused_body

    missing = client.get("/api/rbqm/reviews/RSK-DOES-NOT-EXIST/export")
    assert missing.status_code == 404
    assert missing.json()["code"] == "REVIEW_NOT_FOUND"


def test_non_synthetic_requests_fail_closed_and_filter_export_have_zero_state_mutation():
    _approve_other_store(12)
    store = get_store()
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

    keys = ("risks", "studyCandidates", "actions", "tasks", "events", "versions", "rules")
    before_state = {key: deepcopy(store._state[key]) for key in keys}
    before_tick = store._tick
    before_qtl = _qtl_ids()
    before_ctq = deepcopy(client.get("/api/ctq/active").json())

    for bad_params in (
        [("studyId", "REAL-STUDY-01")],
        [("studyId", "SYN-STUDY-001,REAL-STUDY-01")],
        [("studyId", "OTHER-STUDY")],
        [("studyId", "SYN-")],
        [("studyId", "")],
    ):
        bad_filter = client.get("/api/rbqm/reviews", params=bad_params)
        assert bad_filter.status_code == 422
        assert bad_filter.json()["code"] == "NON_SYNTHETIC_STUDY"
        assert "REAL-SITE-01" not in bad_filter.text
        assert "真实试验记录" not in bad_filter.text

    all_syn = client.get("/api/rbqm/reviews")
    assert all_syn.status_code == 200
    assert all(item["studyId"].startswith("SYN-") for item in all_syn.json()["data"])
    assert "RSK-REAL-01" not in {item["subjectId"] for item in all_syn.json()["data"]}

    bad_export = client.get("/api/rbqm/reviews/RSK-REAL-01/export")
    assert bad_export.status_code == 422
    assert bad_export.json()["code"] == "NON_SYNTHETIC_STUDY"
    assert "真实试验记录" not in bad_export.text

    ok_export = client.get("/api/rbqm/reviews/RSK-KRI-01/export")
    assert ok_export.status_code == 200
    assert "markdown" not in ok_export.headers.get("content-type", "").lower()

    openapi = app.openapi()
    export_params = openapi["paths"]["/api/rbqm/reviews/{subject_id}/export"]["get"].get("parameters", [])
    assert all(param.get("name") != "format" for param in export_params)

    assert {key: store._state[key] for key in keys} == before_state
    assert store._tick == before_tick
    assert _qtl_ids() == before_qtl
    assert client.get("/api/ctq/active").json() == before_ctq

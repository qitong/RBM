"""Read-only study review summary and open RCA evidence-gap checklist tests."""

from __future__ import annotations

import json
import re
from copy import deepcopy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import reset_store as reset_ctq
from src.rbqm.review_pack import EVIDENCE_GAP_CATALOG, REVIEW_SUMMARY_WATERMARK
from src.rbqm.service import get_store, reset_store as reset_rbqm
from src.rbqm.synthetic import STUDY_ID

client = TestClient(app)
FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
CANDIDATE = "CAND-SYN-SITE-101-informed_consent_sd"
EXPECTED_GAP_CODES = [code for code, _label, _detail in EVIDENCE_GAP_CATALOG]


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
    import os

    return Path(os.environ["RBM_CTQ_STORE"])


def _qtl_ids() -> list[str]:
    risks = client.get("/api/rbqm/risks").json()["data"]
    return [item["id"] for item in risks if item["scope"] == "study_qtl"]


def _get_summary(query: str = "") -> dict:
    path = f"/api/rbqm/review-summary{query}"
    resp = client.get(path)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert body["ok"] is True
    assert body["isSynthetic"] is True
    assert body["dataSourceMode"] == "synthetic"
    assert body["fallbackActive"] is False
    data = body["data"]
    assert data["isSynthetic"] is True
    assert data["readOnly"] is True
    assert data["autoInferenceDisabled"] is True
    assert data["siteScoringDisabled"] is True
    assert data["watermark"] == REVIEW_SUMMARY_WATERMARK
    assert data["disclaimer"] == REVIEW_SUMMARY_WATERMARK
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", data["generatedAt"])
    return data


def _assert_summary_matches_single_review_list(summary: dict, study_id: str | None) -> None:
    params = {"studyId": study_id} if study_id is not None else {}
    all_open = client.get("/api/rbqm/reviews", params=params).json()["data"]
    complete_open = client.get("/api/rbqm/reviews", params={**params, "hasEvidenceGap": "false"}).json()["data"]
    gap_open = client.get("/api/rbqm/reviews", params={**params, "hasEvidenceGap": "true"}).json()["data"]

    totals = summary["totals"]
    assert totals["openableCount"] == len(all_open)
    assert totals["completeEvidenceCount"] == len(complete_open)
    assert totals["withEvidenceGapsCount"] == len(gap_open)
    assert totals["openableCount"] == totals["completeEvidenceCount"] + totals["withEvidenceGapsCount"]
    assert totals["untraceableThresholdCount"] == sum(1 for item in all_open if item["traceable"] is False)
    assert [row["subjectId"] for row in summary["openGapChecklist"]] == [row["subjectId"] for row in gap_open]

    # Site breakdown sums equal totals and never contain score/rank fields
    rows = summary["siteBreakdown"]
    assert [
        (row["studyId"], row["siteId"] or "STUDY_LEVEL")
        for row in rows
    ] == sorted((row["studyId"], row["siteId"] or "STUDY_LEVEL") for row in rows)
    for key in (
        "openableCount",
        "completeEvidenceCount",
        "withEvidenceGapsCount",
        "untraceableThresholdCount",
        "unopenableCount",
    ):
        assert sum(row[key] for row in rows) == totals[key]
    for row in rows:
        for forbidden in ("score", "riskScore", "rank", "ranking", "grade", "rating", "tier"):
            assert forbidden not in row


def test_all_synthetic_and_per_study_summaries_match_single_review_lists_100_percent():
    all_summary = _get_summary()
    assert all_summary["studyFilter"] is None
    assert all_summary["availableStudies"] == [
        "SYN-FICTION-MIST-001",
        "SYN-STUDY-001",
        "SYN-STUDY-002",
    ]
    assert all_summary["totals"] == {
        "openableCount": 4,
        "completeEvidenceCount": 1,
        "withEvidenceGapsCount": 3,
        "untraceableThresholdCount": 2,
        "unopenableCount": 3,
    }
    _assert_summary_matches_single_review_list(all_summary, None)

    checklist_ids = [item["subjectId"] for item in all_summary["openGapChecklist"]]
    assert "RSK-KRI-HIST" not in checklist_ids
    assert checklist_ids == ["RSK-KRI-MISSING", "RSK-KRI-WRONG-STUDY", "RSK-KRI-01"]

    kri_01 = next(item for item in all_summary["openGapChecklist"] if item["subjectId"] == "RSK-KRI-01")
    assert kri_01["traceable"] is True
    assert (kri_01["configVersion"], kri_01["unit"], kri_01["warningThreshold"], kri_01["actionThreshold"]) == (
        "v-mist-1",
        "百分比",
        4.0,
        9.0,
    )
    assert kri_01["gapCount"] == 3
    assert [gap["code"] for gap in kri_01["evidenceGaps"]] == [
        "ROOT_CAUSE_MISSING",
        "ACTION_SUMMARY_MISSING",
        "EFFECTIVENESS_NOTE_MISSING",
    ]

    assert [row["code"] for row in all_summary["gapDistribution"]] == EXPECTED_GAP_CODES
    dist_by_code = {row["code"]: row for row in all_summary["gapDistribution"]}
    assert dist_by_code["HISTORICAL_THRESHOLD_UNTRACEABLE"]["subjectIds"] == [
        "RSK-KRI-MISSING",
        "RSK-KRI-WRONG-STUDY",
    ]
    assert dist_by_code["ROOT_CAUSE_MISSING"]["subjectCount"] == 3
    assert dist_by_code["ACTION_SUMMARY_MISSING"]["subjectCount"] == 3
    assert dist_by_code["EFFECTIVENESS_NOTE_MISSING"]["subjectCount"] == 3
    assert dist_by_code["AUDIT_TRAIL_MISSING"]["subjectIds"] == [
        "RSK-KRI-MISSING",
        "RSK-KRI-WRONG-STUDY",
    ]
    assert dist_by_code["CANDIDATE_OBSERVATIONS_MISSING"]["subjectIds"] == []

    # Per-study verification across all 3 known SYN-* studies
    expected_per_study = {
        "SYN-STUDY-001": {
            "openableCount": 2,
            "completeEvidenceCount": 1,
            "withEvidenceGapsCount": 1,
            "untraceableThresholdCount": 1,
            "unopenableCount": 3,
        },
        "SYN-FICTION-MIST-001": {
            "openableCount": 1,
            "completeEvidenceCount": 0,
            "withEvidenceGapsCount": 1,
            "untraceableThresholdCount": 0,
            "unopenableCount": 0,
        },
        "SYN-STUDY-002": {
            "openableCount": 1,
            "completeEvidenceCount": 0,
            "withEvidenceGapsCount": 1,
            "untraceableThresholdCount": 1,
            "unopenableCount": 0,
        },
    }
    for study_id, expected_totals in expected_per_study.items():
        sub = _get_summary(f"?studyId={study_id}")
        assert sub["studyFilter"] == study_id
        assert sub["availableStudies"] == [
            "SYN-FICTION-MIST-001",
            "SYN-STUDY-001",
            "SYN-STUDY-002",
        ]
        assert sub["totals"] == expected_totals
        _assert_summary_matches_single_review_list(sub, study_id)
        assert all(item["studyId"] == study_id for item in sub["openGapChecklist"])
        assert all(item["studyId"] == study_id for item in sub["unopenableItems"])
        assert all(item["studyId"] == study_id for item in sub["siteBreakdown"])

    raw_text = json.dumps(all_summary, ensure_ascii=False)
    assert "未记录" not in raw_text
    assert "已确认" not in raw_text
    assert "已升级" not in raw_text


def test_pending_candidate_after_two_exceedances_updates_summary_as_unconfirmed_without_adding_qtl():
    before_qtl = _qtl_ids()
    opened = client.post(
        "/api/rbqm/site-exceedances",
        json={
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
        },
    )
    assert opened.status_code == 200, opened.text

    all_summary = _get_summary()
    study_summary = _get_summary(f"?studyId={STUDY_ID}")
    _assert_summary_matches_single_review_list(all_summary, None)
    _assert_summary_matches_single_review_list(study_summary, STUDY_ID)

    assert all_summary["totals"]["openableCount"] == 5
    assert all_summary["totals"]["withEvidenceGapsCount"] == 4
    assert study_summary["totals"] == {
        "openableCount": 3,
        "completeEvidenceCount": 1,
        "withEvidenceGapsCount": 2,
        "untraceableThresholdCount": 1,
        "unopenableCount": 3,
    }

    cand_item = next(
        item for item in study_summary["openGapChecklist"] if item["subjectId"] == CANDIDATE
    )
    assert cand_item["subjectKind"] == "candidate"
    assert cand_item["studyId"] == STUDY_ID
    assert cand_item["siteId"] == "SYN-SITE-101"
    assert cand_item["scope"] == "study_candidate"
    assert cand_item["metric"] == "informed_consent_sd"
    assert cand_item["exceedanceCount"] == 2
    assert cand_item["candidateStatus"] == "待确认"
    assert cand_item["humanDecision"] == "未确认"
    assert (
        cand_item["traceable"],
        cand_item["configVersion"],
        cand_item["unit"],
        cand_item["warningThreshold"],
        cand_item["actionThreshold"],
    ) == (True, "v1", "SD", 2.0, 3.0)
    assert cand_item["gapCount"] == 3
    assert [gap["code"] for gap in cand_item["evidenceGaps"]] == [
        "ROOT_CAUSE_MISSING",
        "ACTION_SUMMARY_MISSING",
        "EFFECTIVENESS_NOTE_MISSING",
    ]

    site_101 = next(
        row for row in study_summary["siteBreakdown"] if row["siteId"] == "SYN-SITE-101"
    )
    assert site_101["openableCount"] == 1
    assert site_101["withEvidenceGapsCount"] == 1
    assert site_101["unopenableCount"] == 1

    text = json.dumps(all_summary, ensure_ascii=False)
    assert "已确认" not in text
    assert "已升级" not in text
    assert "未记录" not in text
    assert _qtl_ids() == before_qtl


def test_confirming_candidate_removes_it_from_review_list_and_summary_and_blocks_export_422():
    client.post(
        "/api/rbqm/site-exceedances",
        json={
            "operator": "中央监查员-合成",
            "observations": [
                {"studyId": STUDY_ID, "siteId": "SYN-SITE-101", "metric": "informed_consent_sd", "value": 3.5, "observedAt": "2026-11-02"},
                {"studyId": STUDY_ID, "siteId": "SYN-SITE-101", "metric": "informed_consent_sd", "value": 3.8, "observedAt": "2026-11-09"},
            ],
        },
    )

    # While pending_confirmation: present in list_reviews, present in review-summary, and exportable (200)
    pending_list = client.get("/api/rbqm/reviews").json()["data"]
    assert CANDIDATE in [row["subjectId"] for row in pending_list]
    pending_summary_all = _get_summary()
    pending_summary_study = _get_summary(f"?studyId={STUDY_ID}")
    assert CANDIDATE in [row["subjectId"] for row in pending_summary_all["openGapChecklist"]]
    assert CANDIDATE in [row["subjectId"] for row in pending_summary_study["openGapChecklist"]]
    assert pending_summary_all["totals"]["openableCount"] == 5
    assert pending_summary_study["totals"]["openableCount"] == 3
    pending_export = client.get(f"/api/rbqm/reviews/{CANDIDATE}/export")
    assert pending_export.status_code == 200, pending_export.text

    # Confirm the candidate -> must leave GET /api/rbqm/reviews & GET /api/rbqm/review-summary, and single export must return 422
    confirmed = client.post(
        f"/api/rbqm/study-candidates/{CANDIDATE}/confirm",
        json={"operator": "质量负责人-合成甲"},
    )
    assert confirmed.status_code == 200, confirmed.text

    after_list = client.get("/api/rbqm/reviews").json()["data"]
    assert CANDIDATE not in [row["subjectId"] for row in after_list]

    after_summary_all = _get_summary()
    after_summary_study = _get_summary(f"?studyId={STUDY_ID}")
    _assert_summary_matches_single_review_list(after_summary_all, None)
    _assert_summary_matches_single_review_list(after_summary_study, STUDY_ID)
    assert CANDIDATE not in [row["subjectId"] for row in after_summary_all["openGapChecklist"]]
    assert CANDIDATE not in [row["subjectId"] for row in after_summary_study["openGapChecklist"]]
    assert after_summary_all["totals"]["openableCount"] == 4
    assert after_summary_study["totals"]["openableCount"] == 2
    for dist in after_summary_all["gapDistribution"]:
        assert CANDIDATE not in dist["subjectIds"]

    confirmed_export = client.get(f"/api/rbqm/reviews/{CANDIDATE}/export")
    assert confirmed_export.status_code == 422
    assert confirmed_export.json()["code"] == "REVIEW_NOT_OPENABLE"

    # Single-record detail GET /api/rbqm/reviews/{subject_id} preserves existing read-only detail behavior
    detail_resp = client.get(f"/api/rbqm/reviews/{CANDIDATE}")
    assert detail_resp.status_code == 200, detail_resp.text
    assert detail_resp.json()["data"]["candidateStatus"] == "已确认"
    assert detail_resp.json()["data"]["humanDecision"] == "质量负责人-合成甲"
    assert _qtl_ids() == ["RSK-QTL-001"]

    # Pending candidate without exceedanceObservations triggers CANDIDATE_OBSERVATIONS_MISSING and filters by evidenceGapCode
    store = get_store()
    store._state["studyCandidates"].append({
        "id": "CAND-SYN-SITE-203-informed_consent_sd",
        "status": "pending_confirmation",
        "studyId": STUDY_ID,
        "siteId": "SYN-SITE-203",
        "metric": "informed_consent_sd",
        "scope": "study_candidate",
        "configVersion": "v1",
        "exceedanceCount": 2,
        "exceedanceObservations": [],
        "generatedAt": "2026-11-24T08:05:00Z",
    })

    obs_gap_summary = _get_summary(f"?studyId={STUDY_ID}")
    _assert_summary_matches_single_review_list(obs_gap_summary, STUDY_ID)
    dist_by_code = {row["code"]: row for row in obs_gap_summary["gapDistribution"]}
    assert dist_by_code["CANDIDATE_OBSERVATIONS_MISSING"]["subjectIds"] == [
        "CAND-SYN-SITE-203-informed_consent_sd"
    ]

    untraceable_only = client.get(
        "/api/rbqm/reviews",
        params={"hasEvidenceGap": "true", "evidenceGapCode": "HISTORICAL_THRESHOLD_UNTRACEABLE"},
    )
    assert untraceable_only.status_code == 200
    assert [row["subjectId"] for row in untraceable_only.json()["data"]] == [
        "RSK-KRI-MISSING",
        "RSK-KRI-WRONG-STUDY",
    ]
    for bad_review_query in (
        "?evidenceGapCode=UNKNOWN_GAP_CODE",
        "?evidenceGapCode=",
        "?evidenceGapCode=%20%20",
        "?evidenceGapCode=%20HISTORICAL_THRESHOLD_UNTRACEABLE",
        "?evidenceGapCode=HISTORICAL_THRESHOLD_UNTRACEABLE%20",
        "?evidenceGapCode=HISTORICAL_THRESHOLD_UNTRACEABLE&evidenceGapCode=ROOT_CAUSE_MISSING",
        "?evidenceGapCode=HISTORICAL_THRESHOLD_UNTRACEABLE&evidenceGapCode=HISTORICAL_THRESHOLD_UNTRACEABLE",
        "?evidenceGapCode=&evidenceGapCode=HISTORICAL_THRESHOLD_UNTRACEABLE",
        "?hasEvidenceGap=true&hasEvidenceGap=false",
        "?foo=bar",
        "?evidenceGapCode",
    ):
        bad_resp = client.get(f"/api/rbqm/reviews{bad_review_query}")
        assert bad_resp.status_code == 422, f"Expected 422 for {bad_review_query}, got {bad_resp.status_code}: {bad_resp.text}"
        assert bad_resp.json()["ok"] is False


def test_untraceable_thresholds_never_leak_limits_and_unopenable_records_stay_isolated():
    _approve_other_store(12)
    summary = _get_summary()

    unopenable_ids = [item["subjectId"] for item in summary["unopenableItems"]]
    assert unopenable_ids == ["RSK-KRI-101", "RSK-KRI-105", "RSK-QTL-001"]
    assert summary["totals"]["unopenableCount"] == 3
    for item in summary["unopenableItems"]:
        assert item["reasonCode"] == "REVIEW_NOT_OPENABLE"
        assert item["reasonLabel"]
        for forbidden_key in ("configVersion", "unit", "warningThreshold", "actionThreshold", "thresholdId"):
            assert forbidden_key not in item
        assert item["subjectId"] not in {row["subjectId"] for row in summary["openGapChecklist"]}
        for dist in summary["gapDistribution"]:
            assert item["subjectId"] not in dist["subjectIds"]

    for untraceable_id in ("RSK-KRI-MISSING", "RSK-KRI-WRONG-STUDY"):
        entry = next(row for row in summary["openGapChecklist"] if row["subjectId"] == untraceable_id)
        assert entry["traceable"] is False
        assert entry["label"] == "无法溯源"
        for forbidden_key in ("configVersion", "unit", "warningThreshold", "actionThreshold", "thresholdId"):
            assert forbidden_key not in entry
        entry_text = json.dumps(entry, ensure_ascii=False)
        for token in ("1.5", "12", "8.0", "9.0", "2.0", "3.0", "百分比", "SD", "v0", "v1", "未记录"):
            assert token not in entry_text


def test_same_study_or_site_filters_are_rejected_and_distinct_or_filters_stay_read_only():
    store = get_store()
    keys = ("risks", "studyCandidates", "actions", "tasks", "events", "versions", "rules")
    before_state = {key: deepcopy(store._state[key]) for key in keys}
    before_tick = store._tick
    before_obs = deepcopy(store._exceedance_observations)

    rejected = [
        ("?studyId=SYN-STUDY-001&studyId=SYN-STUDY-001", "DUPLICATE_STUDY_FILTER"),
        ("?studyId=SYN-STUDY-001,SYN-STUDY-001", "DUPLICATE_STUDY_FILTER"),
        ("?studyId=SYN-STUDY-001&studyId=SYN-STUDY-001,SYN-FICTION-MIST-001", "DUPLICATE_STUDY_FILTER"),
        ("?siteId=SYN-SITE-101&siteId=SYN-SITE-101", "DUPLICATE_SITE_FILTER"),
        ("?siteId=SYN-SITE-101,SYN-SITE-101", "DUPLICATE_SITE_FILTER"),
        ("?siteId=", "INVALID_SITE_FILTER"),
        ("?siteId=%20%20", "INVALID_SITE_FILTER"),
        ("?siteId=REAL-SITE-01", "INVALID_SITE_FILTER"),
        ("?siteId=SYN-SITE-101,", "INVALID_SITE_FILTER"),
    ]
    for query, code in rejected:
        resp = client.get(f"/api/rbqm/reviews{query}")
        assert resp.status_code == 422, f"Expected 422 for {query}, got {resp.status_code}: {resp.text}"
        body = resp.json()
        assert body["ok"] is False
        assert body["code"] == code
        assert body["isSynthetic"] is True

    study_a = client.get("/api/rbqm/reviews", params={"studyId": "SYN-STUDY-001"})
    study_b = client.get("/api/rbqm/reviews", params={"studyId": "SYN-FICTION-MIST-001"})
    assert study_a.status_code == 200
    assert study_b.status_code == 200
    both_studies = client.get(
        "/api/rbqm/reviews",
        params=[("studyId", "SYN-STUDY-001"), ("studyId", "SYN-FICTION-MIST-001")],
    )
    assert both_studies.status_code == 200, both_studies.text
    assert {item["subjectId"] for item in both_studies.json()["data"]} == {
        item["subjectId"] for item in study_a.json()["data"] + study_b.json()["data"]
    }

    site_a = client.get("/api/rbqm/reviews", params={"siteId": "SYN-SITE-101"})
    site_b = client.get("/api/rbqm/reviews", params={"siteId": "SYN-SITE-102"})
    assert site_a.status_code == 200
    assert site_b.status_code == 200
    both_sites = client.get(
        "/api/rbqm/reviews",
        params=[("siteId", "SYN-SITE-101"), ("siteId", "SYN-SITE-102")],
    )
    assert both_sites.status_code == 200, both_sites.text
    both_site_rows = both_sites.json()["data"]
    assert {item["subjectId"] for item in both_site_rows} == {
        item["subjectId"] for item in site_a.json()["data"] + site_b.json()["data"]
    }
    assert all(item["siteId"] in {"SYN-SITE-101", "SYN-SITE-102"} for item in both_site_rows)

    assert {key: store._state[key] for key in keys} == before_state
    assert store._tick == before_tick
    assert store._exceedance_observations == before_obs


def test_has_evidence_gap_accepts_only_literal_true_or_false():
    rejected = [
        "?hasEvidenceGap=yes",
        "?hasEvidenceGap=1",
        "?hasEvidenceGap=on",
        "?hasEvidenceGap=0",
        "?hasEvidenceGap=no",
        "?hasEvidenceGap=off",
        "?hasEvidenceGap=TRUE",
        "?hasEvidenceGap=",
        "?hasEvidenceGap=%20",
        "?hasEvidenceGap=all",
    ]
    for query in rejected:
        resp = client.get(f"/api/rbqm/reviews{query}")
        assert resp.status_code == 422, f"Expected 422 for {query}, got {resp.status_code}: {resp.text}"
        body = resp.json()
        assert body["ok"] is False
        assert body["code"] == "INVALID_EVIDENCE_GAP_FLAG"
        assert body["isSynthetic"] is True

    omitted = client.get("/api/rbqm/reviews")
    assert omitted.status_code == 200
    only_true = client.get("/api/rbqm/reviews", params={"hasEvidenceGap": "true"})
    only_false = client.get("/api/rbqm/reviews", params={"hasEvidenceGap": "false"})
    assert only_true.status_code == 200
    assert only_false.status_code == 200
    assert all(item["hasEvidenceGap"] is True for item in only_true.json()["data"])
    assert all(item["hasEvidenceGap"] is False for item in only_false.json()["data"])
    assert {item["subjectId"] for item in only_true.json()["data"] + only_false.json()["data"]} == {
        item["subjectId"] for item in omitted.json()["data"]
    }


def test_invalid_non_synthetic_unknown_duplicate_and_extra_query_params_fail_closed_422():
    invalid_queries = [
        "?studyId=REAL-STUDY-01",
        "?studyId=OTHER-STUDY",
        "?studyId=syn-study-001",
        "?studyId=SYN-",
        "?studyId=",
        "?studyId=%20%20",
        "?studyId=%20SYN-STUDY-001",
        "?studyId=SYN-STUDY-001%20",
        "?studyId=SYN-STUDY-001+",
        "?studyId=+SYN-STUDY-001",
        "?studyId=SYN-UNKNOWN-999",
        "?studyId=SYN-STUDY-009",  # exists only in decoy versions, no study/risk/candidate record
        "?studyId=SYN-STUDY-001,SYN-FICTION-MIST-001",
        "?studyId=SYN-STUDY-001&studyId=SYN-STUDY-001",
        "?studyId=SYN-STUDY-001&studyId=SYN-FICTION-MIST-001",
        "?foo=bar",
        "?studyId=SYN-STUDY-001&foo=bar",
        "?studyId=SYN-STUDY-001&siteId=SYN-SITE-101",
        "?studyid=SYN-STUDY-001",
        "?studyId",
        "?foo",
        "?=",
        "?studyId=SYN-STUDY-001&",
    ]
    for query in invalid_queries:
        resp = client.get(f"/api/rbqm/review-summary{query}")
        assert resp.status_code == 422, f"Expected 422 for {query}, got {resp.status_code}: {resp.text}"
        body = resp.json()
        assert body["ok"] is False
        assert body["isSynthetic"] is True
        assert "未记录" not in resp.text


def test_non_synthetic_dirty_records_are_excluded_and_reads_have_zero_store_or_ctq_mutation():
    plan_path = _approve_other_store(12)
    assert plan_path.exists()
    store = get_store()

    # Inject dirty non-SYN-* and mixed records to verify defensive isolation
    store._state["risks"].extend([
        {
            "id": "RSK-REAL-DIRTY",
            "studyId": "REAL-STUDY-88",
            "siteId": "REAL-SITE-88",
            "scope": "site_kri",
            "metric": "informed_consent_sd",
            "metricValue": 3.5,
            "unit": "SD",
            "configVersion": "v1",
            "exceedanceCount": 1,
            "generatedAt": "2026-11-19T00:00:00Z",
            "rootCause": "真实试验机密文本不应泄露",
        },
        {
            "id": "RSK-MIXED-SITE-DIRTY",
            "studyId": STUDY_ID,
            "siteId": "REAL-SITE-99",
            "scope": "site_kri",
            "metric": "informed_consent_sd",
            "metricValue": 3.5,
            "unit": "SD",
            "configVersion": "v1",
            "exceedanceCount": 1,
            "generatedAt": "2026-11-19T00:00:00Z",
            "rootCause": None,
        },
    ])

    before_rbqm_state = deepcopy(store._state)
    before_rbqm_obs = deepcopy(store._exceedance_observations)
    before_tick = store._tick
    before_ctq_json = deepcopy(client.get("/api/ctq/active").json())
    before_ctq_bytes = plan_path.read_bytes()

    first = _get_summary()
    second = _get_summary()
    assert first == second
    assert "REAL-STUDY-88" not in first["availableStudies"]
    serialized = json.dumps(first, ensure_ascii=False)
    for dirty_token in ("RSK-REAL-DIRTY", "RSK-MIXED-SITE-DIRTY", "REAL-STUDY-88", "REAL-SITE-88", "REAL-SITE-99", "真实试验机密文本"):
        assert dirty_token not in serialized

    for study_id in ("SYN-STUDY-001", "SYN-FICTION-MIST-001", "SYN-STUDY-002"):
        _get_summary(f"?studyId={study_id}")
    assert client.get("/api/rbqm/review-summary?studyId=REAL-STUDY-88").status_code == 422

    # Mutating returned Python dict directly must never mutate Store._state (deepcopy isolation)
    direct = store.review_summary()
    direct["totals"]["openableCount"] = 999
    direct["openGapChecklist"][0]["evidenceGaps"].clear()
    direct["availableStudies"].append("SYN-TAMPERED")

    assert store._state == before_rbqm_state
    assert store._exceedance_observations == before_rbqm_obs
    assert store._tick == before_tick
    assert client.get("/api/ctq/active").json() == before_ctq_json
    assert plan_path.read_bytes() == before_ctq_bytes

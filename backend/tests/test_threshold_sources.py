"""Opening a synthetic risk reads both threshold stores and writes to neither."""

import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import list_versions, reset_store as reset_ctq
from src.ctq.service import store_path
from src.rbqm.service import reset_store as reset_rbqm
from src.threshold_sources import read_threshold_sources

FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
PROTOCOL = FIXTURE.read_text(encoding="utf-8")
client = TestClient(app)


@pytest.fixture(autouse=True)
def _clean(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "plan.json"))
    reset_ctq()
    reset_rbqm()
    yield
    reset_ctq()
    reset_rbqm()


def _snapshot():
    path = store_path()
    ctq_file = path.read_bytes() if path.exists() else None
    return (
        ctq_file,
        list_versions(None),
        client.get("/api/rbqm/thresholds").json(),
        client.get("/api/rbqm/risks").json(),
    )


def _rule(thresholds: dict, version: str, study_id: str, metric: str) -> dict:
    found = next(
        item
        for item in thresholds["data"]["versions"]
        if item["configVersion"] == version and item["studyId"] == study_id
    )
    return next(rule for rule in found["rules"] if rule["metric"] == metric)


def _protocol_for(study_code: str) -> str:
    return PROTOCOL.replace("研究编号：SYN-FICTION-MIST-001", f"研究编号：{study_code}", 1)


def _approve_suggested_kri(study_code: str | None = None):
    protocol = PROTOCOL if study_code is None else _protocol_for(study_code)
    extracted = client.post("/api/ctq/extract", json={"protocolText": protocol})
    assert extracted.status_code == 200, extracted.text
    body = extracted.json()
    if study_code is not None:
        assert body["studyCode"] == study_code
    kri = next(item for item in body["candidates"] if item["kind"] == "kri")
    saved = client.post(f"/api/ctq/drafts/{body['draftId']}/approve", json={
        "operator": "审阅员-合成甲",
        "decisions": [{
            "candidateId": kri["id"],
            "accept": True,
            "warningThreshold": kri["suggestedWarning"],
            "actionThreshold": kri["suggestedAction"],
            "monitoringMethod": "CENTRAL_REVIEW",
        }],
    })
    assert saved.status_code == 200, saved.text
    return saved.json()


def _plan_row(ctq_body: dict) -> tuple[dict, dict]:
    version = next(item for item in ctq_body["versions"] if item["status"] == "approved")
    row = next(item for item in version["legacyThresholdMap"] if item["source"] == "approved_kri")
    return version, row


def test_both_sources_stay_visible_and_stores_do_not_change():
    risk = client.get("/api/rbqm/risks/RSK-KRI-101").json()["data"]["risk"]
    _approve_suggested_kri(risk["studyId"])
    before = _snapshot()
    opened = client.get("/api/rbqm/risks/RSK-KRI-101/threshold-sources")
    assert opened.status_code == 200, opened.text
    after = _snapshot()
    assert after == before

    body = opened.json()["data"]
    version, row = _plan_row(before[1])
    assert version["studyCode"] == risk["studyId"]
    rule = _rule(before[2], "v1", risk["studyId"], "informed_consent_sd")
    ctq = body["ctqPlanFile"]
    rbqm = body["rbqmThresholdVersion"]
    assert body["autoSelected"] is False
    assert body["statement"] == "没有自动选择"
    assert ctq["sourceLabel"] == "CtQ 计划文件"
    assert ctq["recordId"] == version["versionId"]
    assert ctq["unit"] == row["unit"]
    assert ctq["warningThreshold"] == row["warningThreshold"]
    assert ctq["actionThreshold"] == row["actionThreshold"]
    assert rbqm["sourceLabel"] == "RBQM 阈值版本"
    assert rbqm["recordId"] == rule["configVersion"]
    assert rbqm["unit"] == rule["unit"]
    assert rbqm["warningThreshold"] == rule["warningThreshold"]
    assert rbqm["actionThreshold"] == rule["actionThreshold"]
    assert ctq["unit"] != rbqm["unit"]
    assert ctq["warningThreshold"] != rbqm["warningThreshold"]
    assert str(ctq["warningThreshold"]) not in json.dumps(rbqm)
    assert str(rbqm["warningThreshold"]) not in json.dumps(ctq)


def test_missing_plan_is_a_gap_and_does_not_copy_the_version():
    before = _snapshot()
    opened = client.get("/api/rbqm/risks/RSK-KRI-101/threshold-sources")
    assert opened.status_code == 200, opened.text
    assert _snapshot() == before
    body = opened.json()["data"]
    rule = _rule(before[2], "v1", "SYN-STUDY-001", "informed_consent_sd")
    assert body["ctqPlanFile"] == {"present": False, "sourceLabel": "CtQ 计划文件", "gap": "缺口"}
    assert body["rbqmThresholdVersion"]["warningThreshold"] == rule["warningThreshold"]
    assert body["rbqmThresholdVersion"]["actionThreshold"] == rule["actionThreshold"]
    assert str(rule["warningThreshold"]) not in json.dumps(body["ctqPlanFile"])
    assert str(rule["actionThreshold"]) not in json.dumps(body["ctqPlanFile"])


def test_other_study_plan_is_a_gap_and_does_not_fill_this_risk():
    _approve_suggested_kri()
    before = _snapshot()
    opened = client.get("/api/rbqm/risks/RSK-KRI-101/threshold-sources")
    assert opened.status_code == 200, opened.text
    assert _snapshot() == before
    body = opened.json()["data"]
    version, row = _plan_row(before[1])
    risk = client.get("/api/rbqm/risks/RSK-KRI-101").json()["data"]["risk"]
    assert version["studyCode"] != risk["studyId"]
    rule = _rule(before[2], "v1", risk["studyId"], "informed_consent_sd")
    assert body["autoSelected"] is False
    assert body["ctqPlanFile"] == {"present": False, "sourceLabel": "CtQ 计划文件", "gap": "缺口"}
    assert body["rbqmThresholdVersion"]["warningThreshold"] == rule["warningThreshold"]
    assert body["rbqmThresholdVersion"]["actionThreshold"] == rule["actionThreshold"]
    assert str(row["warningThreshold"]) not in json.dumps(body["ctqPlanFile"])
    assert str(row["actionThreshold"]) not in json.dumps(body["ctqPlanFile"])
    assert version["studyCode"] not in json.dumps(body["ctqPlanFile"])


def test_missing_version_is_a_gap_and_does_not_copy_the_plan():
    risk = client.get("/api/rbqm/risks/RSK-KRI-MISSING").json()["data"]["risk"]
    _approve_suggested_kri(risk["studyId"])
    before = _snapshot()
    opened = client.get("/api/rbqm/risks/RSK-KRI-MISSING/threshold-sources")
    assert opened.status_code == 200, opened.text
    assert _snapshot() == before
    body = opened.json()["data"]
    _, row = _plan_row(before[1])
    assert body["rbqmThresholdVersion"] == {"present": False, "sourceLabel": "RBQM 阈值版本", "gap": "缺口"}
    assert body["ctqPlanFile"]["warningThreshold"] == row["warningThreshold"]
    assert str(row["warningThreshold"]) not in json.dumps(body["rbqmThresholdVersion"])
    assert str(row["actionThreshold"]) not in json.dumps(body["rbqmThresholdVersion"])


def test_study_risk_does_not_borrow_a_plan_row_without_its_metric():
    risk = client.get("/api/rbqm/risks/RSK-QTL-001").json()["data"]["risk"]
    _approve_suggested_kri(risk["studyId"])
    before = _snapshot()
    opened = client.get("/api/rbqm/risks/RSK-QTL-001/threshold-sources")
    assert opened.status_code == 200, opened.text
    assert _snapshot() == before
    body = opened.json()["data"]
    rule = _rule(before[2], "v1", "SYN-STUDY-001", "important_pd_proportion")
    _, row = _plan_row(before[1])
    assert body["ctqPlanFile"] == {"present": False, "sourceLabel": "CtQ 计划文件", "gap": "缺口"}
    assert body["rbqmThresholdVersion"]["warningThreshold"] == rule["warningThreshold"]
    assert str(row["warningThreshold"]) not in json.dumps(body["ctqPlanFile"])
    assert str(row["actionThreshold"]) not in json.dumps(body["ctqPlanFile"])


def test_two_plan_rows_are_a_gap():
    risk = client.get("/api/rbqm/risks/RSK-KRI-101").json()["data"]["risk"]
    _approve_suggested_kri(risk["studyId"])
    listed = client.get("/api/rbqm/risks/RSK-KRI-101").json()["data"]["risk"]
    versions = list_versions(None)["versions"]
    approved = [item for item in versions if item["status"] == "approved"]
    body = read_threshold_sources(listed, [], approved + approved)
    assert body["autoSelected"] is False
    assert body["ctqPlanFile"] == {"present": False, "sourceLabel": "CtQ 计划文件", "gap": "缺口"}
    assert body["rbqmThresholdVersion"]["present"] is False
    assert "warningThreshold" not in body["ctqPlanFile"]


def test_unknown_risk_does_not_change_either_store():
    _approve_suggested_kri()
    before = _snapshot()
    missing = client.get("/api/rbqm/risks/RSK-NOT-A-RISK/threshold-sources")
    assert missing.status_code == 404
    assert _snapshot() == before


def test_approved_study_qtl_shows_both_sources_without_mutating_either_store():
    risk = client.get("/api/rbqm/risks/RSK-QTL-001").json()["data"]["risk"]
    extracted = client.post("/api/ctq/extract", json={"protocolText": _protocol_for(risk["studyId"])})
    assert extracted.status_code == 200, extracted.text
    draft = extracted.json()
    saved = client.post(f"/api/ctq/drafts/{draft['draftId']}/approve", json={
        "operator": "审阅员-合成甲",
        "decisions": [
            {
                "candidateId": "KRI-01",
                "accept": True,
                "warningThreshold": 4,
                "actionThreshold": 9,
                "monitoringMethod": "CENTRAL_REVIEW",
            },
            {
                "candidateId": "QTL-01",
                "accept": True,
                "warningThreshold": 3,
                "actionThreshold": 6,
                "monitoringMethod": "SYSTEM_CHECK",
            },
        ],
    })
    assert saved.status_code == 200, saved.text
    version_id = saved.json()["version"]["versionId"]

    before = _snapshot()
    opened = client.get("/api/rbqm/risks/RSK-QTL-001/threshold-sources")
    assert opened.status_code == 200, opened.text
    assert _snapshot() == before

    body = opened.json()["data"]
    assert body["autoSelected"] is False
    assert body["ctqPlanFile"] == {
        "present": True,
        "sourceLabel": "CtQ 计划文件",
        "recordId": version_id,
        "unit": "百分比",
        "warningThreshold": 3.0,
        "actionThreshold": 6.0,
    }
    assert body["rbqmThresholdVersion"]["present"] is True
    assert body["rbqmThresholdVersion"]["unit"] == "proportion"
    assert body["rbqmThresholdVersion"]["warningThreshold"] == 0.0625
    assert body["rbqmThresholdVersion"]["actionThreshold"] == 0.125


def test_single_risk_study_qtl_fails_closed_422_on_stored_malformed_or_blank_metric():
    from src.ctq import service as ctq_service

    risk = client.get("/api/rbqm/risks/RSK-QTL-001").json()["data"]["risk"]
    extracted = client.post("/api/ctq/extract", json={"protocolText": _protocol_for(risk["studyId"])})
    assert extracted.status_code == 200, extracted.text
    draft = extracted.json()
    saved = client.post(f"/api/ctq/drafts/{draft['draftId']}/approve", json={
        "operator": "审阅员-合成甲",
        "decisions": [
            {
                "candidateId": "QTL-01",
                "accept": True,
                "warningThreshold": 3,
                "actionThreshold": 6,
                "monitoringMethod": "SYSTEM_CHECK",
            },
        ],
    })
    assert saved.status_code == 200, saved.text
    version_id = saved.json()["version"]["versionId"]

    for bad_metric in ("", "   ", None, " important_pd_proportion ", 123):
        ctq_service._STORE.versions[version_id]["studyQtls"][0]["metric"] = bad_metric
        before = _snapshot()
        opened = client.get("/api/rbqm/risks/RSK-QTL-001/threshold-sources")
        assert opened.status_code == 422, (bad_metric, opened.text)
        assert opened.json()["code"] == "INCOMPLETE_THRESHOLD_SOURCE_RULE"
        assert _snapshot() == before

    # Missing metric and missing title must also fail closed 422 (no fallback to candidateId).
    ctq_service._STORE.versions[version_id]["studyQtls"][0].pop("metric")
    ctq_service._STORE.versions[version_id]["studyQtls"][0]["title"] = "   "
    before = _snapshot()
    opened = client.get("/api/rbqm/risks/RSK-QTL-001/threshold-sources")
    assert opened.status_code == 422, opened.text
    assert opened.json()["code"] == "INCOMPLETE_THRESHOLD_SOURCE_RULE"
    assert _snapshot() == before

    # Legacy stored QTL lacking the metric key but having a valid title still resolves deterministically.
    ctq_service._STORE.versions[version_id]["studyQtls"][0]["title"] = "全研究重要偏离比例"
    before = _snapshot()
    legacy_ok = client.get("/api/rbqm/risks/RSK-QTL-001/threshold-sources")
    assert legacy_ok.status_code == 200, legacy_ok.text
    assert legacy_ok.json()["data"]["ctqPlanFile"]["present"] is True
    assert legacy_ok.json()["data"]["ctqPlanFile"]["warningThreshold"] == 3.0
    assert _snapshot() == before

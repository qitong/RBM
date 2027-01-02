import copy
import json
from datetime import date
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq import service as ctq
from src.rbqm.service import get_store, reset_store

ROOT = "/api/rbqm/ract-coverage"
STUDY = "studyId=SYN-STUDY-001"
client = TestClient(app)


@pytest.fixture(autouse=True)
def isolated_stores(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "ctq-monitoring-plan.json"))
    monkeypatch.setenv("RBM_RBQM_STORE", str(tmp_path / "rbqm.json"))
    ctq.reset_store()
    reset_store()
    yield
    ctq.reset_store()
    reset_store()


def test_demo_and_deterministic_exports():
    before = copy.deepcopy(get_store().snapshot())
    for gap in ("ALL", "ANY", "STALE_RECONCILIATION_OVER_30D"):
        query = f"{STUDY}&gap={gap}"
        response = client.get(f"{ROOT}?{query}")
        assert response.status_code == 200
        data = response.json()["data"]
        assert data["ctqActiveVersionId"] is None
        assert data["asOfDate"] == "2026-12-01"
        for kind in ("json", "markdown"):
            url = f"{ROOT}/export?{query}&format={kind}"
            export = client.get(url)
            assert export.status_code == 200
            assert export.content == client.get(url).content
            if kind == "json":
                assert export.json() == data
            else:
                assert data["demoThresholdNote"] in export.text
                for name, count in data["counts"].items():
                    assert f"`{name}` | {count} |" in export.text
        if gap == "ALL":
            assert data["rbqmControlCoverage"] == {"covered": 2, "total": 3, "percent": 66.7}
            coverage = {row["ctqId"]: row for row in data["coverageRows"]}
            assert coverage["CTQ-ICF"]["monitoringControlIds"] == ["THR-KRI-ICF-V1"]
            assert coverage["CTQ-PD"]["monitoringControlIds"] == ["THR-QTL-PD-V1"]
            assert "MISSING_MONITORING_CONTROL" in coverage["CTQ-LAB-SYN"]["coverageGapCodes"]
            assert [row["reconciliationLagDays"] for row in data["provenanceRows"]] == [7, 42, 11]
            assert [row["provenanceGapCodes"] for row in data["provenanceRows"]] == [
                [], ["STALE_RECONCILIATION_OVER_30D"], ["MISSING_PROVENANCE_META"],
            ]
        else:
            assert all(row["coverageGapCodes"] for row in data["coverageRows"])
            assert all(row["provenanceGapCodes"] for row in data["provenanceRows"])
    assert get_store().snapshot() == before
    assert not ctq.store_path().exists()
    assert not get_store().persist_path.exists()


@pytest.mark.parametrize("query", [
    "studyId=REAL-001", "studyId=SYN-UNKNOWN", f"{STUDY}&gap=unknown",
    f"{STUDY}&gap=ALL&gap=ANY", f"{STUDY}&{STUDY}", f"{STUDY}&format=csv",
    f"{STUDY}&format=json&format=json", f"{STUDY}&format=%6darkdown",
    f"{STUDY}&extra=true", f"{STUDY}&gap=", f"{STUDY}&",
])
def test_invalid_export_query(query):
    assert client.get(f"{ROOT}/export?{query}").status_code == 422


def test_existing_bytes_are_untouched_on_reads_and_rejected_writes():
    ctq.store_path().write_bytes(b'{ "versions": {} }\n')
    store = get_store()
    rbqm_path = store.persist()
    before = (ctq.store_path().read_bytes(), rbqm_path.read_bytes(), copy.deepcopy(store.snapshot()))
    for suffix in ("", "/export"):
        url = f"{ROOT}{suffix}?{STUDY}"
        assert client.get(url).status_code == 200
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            assert client.request(method, url).status_code == 405
    assert (ctq.store_path().read_bytes(), rbqm_path.read_bytes(), store.snapshot()) == before


def test_unreadable_plan_is_visible():
    ctq.store_path().write_bytes(b'invalid json')
    response = client.get(f"{ROOT}?{STUDY}")
    assert response.status_code == 503
    assert response.json()["detail"]["code"] == "CTQ_PLAN_UNREADABLE"
    assert ctq.store_path().read_bytes() == b'invalid json'


def test_approved_plan_keeps_its_native_linkage_and_store():
    fixture = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
    protocol = fixture.read_text(encoding="utf-8").replace("SYN-FICTION-MIST-001", "SYN-STUDY-001")
    draft = client.post("/api/ctq/extract", json={"protocolText": protocol}).json()
    kri = next(row for row in draft["candidates"] if row["kind"] == "kri")
    target = kri["linkedProcess"]
    decisions = [
        {"candidateId": target, "accept": True, "monitoringMethod": "SDR"},
        {"candidateId": kri["id"], "accept": True, "monitoringMethod": "CENTRAL_REVIEW",
         "warningThreshold": kri["suggestedWarning"], "actionThreshold": kri["suggestedAction"]},
    ]
    approved = client.post(f"/api/ctq/drafts/{draft['draftId']}/approve", json={
        "operator": "SYN-REVIEWER", "decisions": decisions,
    })
    assert approved.status_code == 200, approved.text
    before = (ctq.store_path().read_bytes(), copy.deepcopy(get_store().study_view()))
    data = client.get(f"{ROOT}?{STUDY}").json()["data"]
    assert data["ctqActiveVersionId"] == ctq.read_active_snapshot("SYN-STUDY-001")["versionId"]
    plan_row, = [row for row in data["coverageRows"] if row["sourceStore"] == "ctq_plan"]
    assert plan_row["ctqId"] == target
    assert plan_row["monitoringControlIds"] == [kri["id"]]
    assert not plan_row["hasAssessment"]
    assert not plan_row["hasPeriodicReviewStamp"]
    assert data["rbqmControlCoverage"] == {"covered": 2, "total": 3, "percent": 66.7}
    assert (ctq.store_path().read_bytes(), get_store().study_view()) == before


def test_orphan_assessment_keeps_its_id_outside_coverage_denominator():
    from src.rbqm.ract_provenance import build_checklist

    view = copy.deepcopy(get_store().study_view())
    view["assessments"].append({"assessmentId": "SYN-ORPHAN", "ctqId": "SYN-NO-CTQ"})
    data = build_checklist(view, None, None, "ORPHAN_ASSESSMENT_LINK")
    orphan, = data["coverageRows"]
    assert orphan["assessmentIds"] == ["SYN-ORPHAN"]
    assert "ORPHAN_ASSESSMENT_LINK" in orphan["coverageGapCodes"]
    assert data["rbqmControlCoverage"]["total"] == 3


def test_static_mirror_matches_no_plan_responses():
    mirror = Path(__file__).resolve().parents[2] / "frontend/src/rbqm/ractProvenanceSnapshot.json"
    payload = json.loads(mirror.read_text(encoding="utf-8"))
    for gap in ("ALL", "ANY"):
        query = f"{STUDY}&gap={gap}"
        assert payload[gap]["document"] == client.get(f"{ROOT}?{query}").json()["data"]
        assert payload[gap]["markdown"] == client.get(f"{ROOT}/export?{query}&format=markdown").text
        assert "合成 eCOA&#44; 日记平台" in payload[gap]["markdown"]


@pytest.mark.parametrize(("timestamp", "lag", "code"), [
    ("2026-11-01", 30, None),
    ("2026-10-31", 31, "STALE_RECONCILIATION_OVER_30D"),
    ("2026-12-02", None, "INVALID_RECONCILIATION_TIMESTAMP"),
    (None, None, "INVALID_RECONCILIATION_TIMESTAMP"),
    ("2026-11-31", None, "INVALID_RECONCILIATION_TIMESTAMP"),
])
def test_date_boundary_and_markdown_cell_escaping(timestamp, lag, code):
    from src.rbqm.ract_provenance import ProvenanceSource, project_provenance, markdown_cell

    row = project_provenance(
        ProvenanceSource("SYN-SRC", "lab, A|B\nC", "SYN-DATA", True, timestamp),
        date(2026, 12, 1),
    )
    assert row["reconciliationLagDays"] == lag
    assert row["provenanceGapCodes"] == ([code] if code else [])
    assert markdown_cell(row["sourceSystemName"]) == "lab&#44; A&#124;B&#92;nC"
    assert markdown_cell([row["sourceSystemName"], "second"]) == "lab&#44; A&#124;B&#92;nC, second"

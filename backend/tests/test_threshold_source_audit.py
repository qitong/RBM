"""Read-only cross-store audit. Queries, filters, and exports write nothing."""

import copy
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.api import threshold_source_routes
from src.ctq.service import list_versions, reset_store as reset_ctq
from src.ctq.service import store_path
from src.ctq import service as ctq_service
from src.rbqm.service import RbqmError, get_store, reset_store as reset_rbqm
from src.threshold_sources import (
    RECOGNIZED_SYNTHETIC_STUDIES,
    build_threshold_source_audit,
    render_threshold_source_audit_markdown,
)

FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
PROTOCOL = FIXTURE.read_text(encoding="utf-8")
client = TestClient(app)
FORBIDDEN = ("recommendedSource", "authoritativeSource", "winner", "mergedThreshold")
FIVE_PROTOCOL = """研究编号：SYN-STUDY-001
研究名称：合成跨源核对
版本：0.0-synth

关键数据｜CD-01｜知情同意｜虚构同意签署日期｜须在任何研究步骤之前签署虚构同意
关键数据｜CD-02｜安全性报告｜虚构不适获知时间｜须在获知后 24 小时内记录
关键数据｜CD-03｜试验用药｜紫雾叶茶饮用次数｜每日 1 杯，漏服超过 2 次记为依从偏离
关键数据｜CD-04｜访视与检查｜虚构访视完成时间｜须按计划完成虚构访视
CtQ｜CP-01｜CONSENT｜虚构同意签署时限｜CD-01｜须在随机前 7 日内完成签署
CtQ｜CP-02｜SAFETY｜虚构安全时限｜CD-02｜须在获知后记录
CtQ｜CP-03｜IMP｜紫雾叶杯次记录｜CD-03｜漏服超过 2 次记为依从偏离
CtQ｜CP-04｜PROCEDURE｜虚构访视时限｜CD-04｜须按计划完成
KRI｜KRI-11｜CP-01｜一致指标｜中心指标说明｜建议预警 2｜建议行动 3｜SD｜INFORMED CONSENT
KRI｜KRI-12｜CP-02｜数值不一致｜中心指标说明｜建议预警 5｜建议行动 8｜SD｜SAFETY REPORTING
KRI｜KRI-13｜CP-03｜单位不一致｜中心指标说明｜建议预警 4｜建议行动 9｜百分比｜INVESTIGATIONAL PRODUCT
KRI｜KRI-14｜CP-04｜仅CtQ｜中心指标说明｜建议预警 1｜建议行动 2｜百分比｜PROCEDURES TESTS
"""


@pytest.fixture(autouse=True)
def _clean(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "plan.json"))
    reset_ctq()
    reset_rbqm()
    yield
    reset_ctq()
    reset_rbqm()


def _snapshot():
    store = get_store()
    path = store_path()
    return (
        path.read_bytes() if path.exists() else None,
        copy.deepcopy(list_versions(None)),
        copy.deepcopy(store._state),
        store._tick,
        copy.deepcopy(store.thresholds()),
    )


def _audit(query: str):
    return client.get(f"/api/rbqm/threshold-sources/audit-checklist?{query}")


def _raw_get(query: bytes):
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
        "path": "/api/rbqm/threshold-sources/audit-checklist",
        "raw_path": b"/api/rbqm/threshold-sources/audit-checklist",
        "query_string": query,
        "headers": [(b"host", b"testserver")],
        "client": ("127.0.0.1", 50000),
        "server": ("testserver", 80),
    }

    import asyncio

    asyncio.run(app(scope, receive, send))
    raw = b"".join(chunks)
    return status["code"], json.loads(raw.decode()) if raw else {}


def _assert_governance(document: dict):
    assert document["isSynthetic"] is True
    assert document["dataSourceMode"] == "synthetic"
    assert document["readOnly"] is True
    assert document["physicalSeparationMaintained"] is True
    assert document["autoSelected"] is False
    assert document["autoReconcileDisabled"] is True
    assert document["unitMatchPolicy"] == "literal"
    assert document["watermark"] == "完全合成跨源阈值只读核对清单（CtQ 计划文件与 RBQM 阈值版本物理分离、不合并、不自动择一、不写回）"
    dumped = json.dumps(document, ensure_ascii=False)
    for key in FORBIDDEN:
        assert key not in dumped


def _approve_five():
    extracted = client.post("/api/ctq/extract", json={"protocolText": FIVE_PROTOCOL})
    assert extracted.status_code == 200, extracted.text
    body = extracted.json()
    kris = [item for item in body["candidates"] if item["kind"] == "kri"]
    assert len(kris) == 4
    saved = client.post(f"/api/ctq/drafts/{body['draftId']}/approve", json={
        "operator": "审阅员-合成甲",
        "decisions": [{
            "candidateId": item["id"],
            "accept": True,
            "warningThreshold": item["suggestedWarning"],
            "actionThreshold": item["suggestedAction"],
            "monitoringMethod": "CENTRAL_REVIEW",
        } for item in kris],
    })
    assert saved.status_code == 200, saved.text
    posted = client.post("/api/rbqm/thresholds", json={
        "operator": "合成质量员甲",
        "rules": [
            {
                "scope": "site_kri",
                "ctqId": "CTQ-ICF",
                "metric": "matched_indicator",
                "dimension": "INFORMED CONSENT",
                "unit": "SD",
                "warningThreshold": 2,
                "actionThreshold": 3,
                "weight": 0.25,
                "rationale": "合成一致",
            },
            {
                "scope": "site_kri",
                "ctqId": "CTQ-SAFETY",
                "metric": "numeric_indicator",
                "dimension": "SAFETY REPORTING",
                "unit": "SD",
                "warningThreshold": 2,
                "actionThreshold": 3,
                "weight": 0.25,
                "rationale": "合成数值不一致",
            },
            {
                "scope": "site_kri",
                "ctqId": "CTQ-IMP",
                "metric": "unit_indicator",
                "dimension": "INVESTIGATIONAL PRODUCT",
                "unit": "SD",
                "warningThreshold": 4,
                "actionThreshold": 9,
                "weight": 0.25,
                "rationale": "合成单位不一致",
            },
            {
                "scope": "site_kri",
                "ctqId": "CTQ-VISIT",
                "metric": "rbqm_only_indicator",
                "dimension": "VISIT SCHEDULE",
                "unit": "SD",
                "warningThreshold": 1.5,
                "actionThreshold": 2.5,
                "weight": 0.25,
                "rationale": "合成仅 RBQM",
            },
        ],
    })
    assert posted.status_code == 200, posted.text


def test_recognized_studies_come_from_the_synthetic_catalog():
    assert RECOGNIZED_SYNTHETIC_STUDIES == (
        "SYN-FICTION-MIST-001",
        "SYN-STUDY-001",
        "SYN-STUDY-002",
        "SYN-STUDY-009",
    )


def test_initial_studies_are_read_only_and_do_not_borrow_defaults():
    before = _snapshot()
    mist = _audit("studyId=SYN-FICTION-MIST-001")
    study = _audit("studyId=SYN-STUDY-001")
    empty = _audit("studyId=SYN-STUDY-002")
    decoy = _audit("studyId=SYN-STUDY-009")
    assert mist.status_code == 200, mist.text
    assert study.status_code == 200, study.text
    assert empty.status_code == 200, empty.text
    assert decoy.status_code == 200, decoy.text
    assert _snapshot() == before

    mist_body = mist.json()["data"]
    _assert_governance(mist_body)
    assert mist_body["ctqSourceMeta"] == {"present": False, "versionId": None, "studyCode": None, "ruleCount": 0}
    assert mist_body["rbqmSourceMeta"]["present"] is True
    assert mist_body["rbqmSourceMeta"]["configVersion"] == "v-mist-2"
    assert mist_body["rbqmSourceMeta"]["ruleCount"] == 1
    assert mist_body["summaryCounts"] == {
        "totalItems": 1,
        "matchedCount": 0,
        "thresholdMismatchCount": 0,
        "unitMismatchCount": 0,
        "ctqOnlyCount": 0,
        "rbqmOnlyCount": 1,
    }
    row = mist_body["items"][0]
    assert row["diffCategory"] == "RBQM_ONLY"
    assert row["rbqm"]["unit"] == "百分比"
    assert row["rbqm"]["warningThreshold"] == 1.0
    assert row["rbqm"]["actionThreshold"] == 2.0
    assert row["rbqm"]["configVersion"] == "v-mist-2"
    assert row["ctq"] == {"present": False, "gap": "缺口"}
    assert "v-mist-1" not in json.dumps(mist_body["items"])

    study_body = study.json()["data"]
    assert study_body["ctqSourceMeta"]["present"] is False
    assert study_body["rbqmSourceMeta"]["configVersion"] == "v1"
    assert study_body["summaryCounts"]["rbqmOnlyCount"] == 2
    assert study_body["summaryCounts"]["totalItems"] == 2
    units = sorted(item["rbqm"]["unit"] for item in study_body["items"])
    assert units == ["SD", "proportion"]
    assert "THR-KRI-ICF-OTHER" not in json.dumps(study_body)
    for item in study_body["items"]:
        assert item["ctq"] == {"present": False, "gap": "缺口"}

    empty_body = empty.json()["data"]
    assert empty_body["ctqSourceMeta"]["present"] is False
    assert empty_body["rbqmSourceMeta"]["present"] is False
    assert empty_body["items"] == []
    assert empty_body["summaryCounts"]["totalItems"] == 0
    assert "2.0" not in json.dumps(empty_body["items"])
    assert "3.0" not in json.dumps(empty_body["items"])

    decoy_body = decoy.json()["data"]
    assert decoy_body["items"][0]["rbqm"]["warningThreshold"] == 8.0
    assert decoy_body["items"][0]["rbqm"]["actionThreshold"] == 9.0
    assert decoy_body["items"][0]["ctq"]["present"] is False


def test_other_study_plan_is_not_borrowed():
    extracted = client.post("/api/ctq/extract", json={"protocolText": PROTOCOL})
    assert extracted.status_code == 200, extracted.text
    body = extracted.json()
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
    version_id = saved.json()["version"]["versionId"]
    before = _snapshot()
    opened = _audit("studyId=SYN-STUDY-001")
    assert opened.status_code == 200, opened.text
    assert _snapshot() == before
    document = opened.json()["data"]
    assert document["ctqSourceMeta"]["present"] is False
    assert version_id not in json.dumps(document["ctqSourceMeta"])
    assert all(item["ctq"]["present"] is False for item in document["items"])


def test_five_categories_filters_and_export_leave_both_stores_unchanged():
    _approve_five()
    before = _snapshot()
    opened = _audit("studyId=SYN-STUDY-001")
    assert opened.status_code == 200, opened.text
    document = opened.json()["data"]
    _assert_governance(document)
    by_key = {item["canonicalKey"]: item for item in document["items"]}
    assert set(by_key) == {
        "site_kri|INFORMED CONSENT",
        "site_kri|SAFETY REPORTING",
        "site_kri|INVESTIGATIONAL PRODUCT",
        "site_kri|PROCEDURES TESTS",
        "site_kri|VISIT SCHEDULE",
    }
    assert by_key["site_kri|INFORMED CONSENT"]["diffCategory"] == "MATCHED"
    assert by_key["site_kri|SAFETY REPORTING"]["diffCategory"] == "THRESHOLD_MISMATCH"
    assert by_key["site_kri|INVESTIGATIONAL PRODUCT"]["diffCategory"] == "UNIT_MISMATCH"
    assert by_key["site_kri|INVESTIGATIONAL PRODUCT"]["ctq"]["unit"] == "百分比"
    assert by_key["site_kri|INVESTIGATIONAL PRODUCT"]["rbqm"]["unit"] == "SD"
    assert by_key["site_kri|PROCEDURES TESTS"]["diffCategory"] == "CTQ_ONLY"
    assert by_key["site_kri|PROCEDURES TESTS"]["rbqm"] == {"present": False, "gap": "缺口"}
    assert by_key["site_kri|VISIT SCHEDULE"]["diffCategory"] == "RBQM_ONLY"
    assert by_key["site_kri|VISIT SCHEDULE"]["ctq"] == {"present": False, "gap": "缺口"}
    assert document["summaryCounts"] == {
        "totalItems": 5,
        "matchedCount": 1,
        "thresholdMismatchCount": 1,
        "unitMismatchCount": 1,
        "ctqOnlyCount": 1,
        "rbqmOnlyCount": 1,
    }
    assert document["ctqSourceMeta"]["present"] is True
    assert document["ctqSourceMeta"]["ruleCount"] == 4
    assert document["rbqmSourceMeta"]["present"] is True
    assert document["rbqmSourceMeta"]["ruleCount"] == 4
    assert document["rbqmSourceMeta"]["configVersion"] != "v1"

    for category, count_key in (
        ("MATCHED", "matchedCount"),
        ("THRESHOLD_MISMATCH", "thresholdMismatchCount"),
        ("UNIT_MISMATCH", "unitMismatchCount"),
        ("CTQ_ONLY", "ctqOnlyCount"),
        ("RBQM_ONLY", "rbqmOnlyCount"),
        ("ALL", "totalItems"),
    ):
        filtered = _audit(f"studyId=SYN-STUDY-001&diffCategory={category}")
        assert filtered.status_code == 200, filtered.text
        body = filtered.json()["data"]
        assert body["summaryCounts"] == document["summaryCounts"]
        assert body["filteredCount"] == body["summaryCounts"][count_key]
        assert len(body["items"]) == body["filteredCount"]
        if category != "ALL":
            assert {item["diffCategory"] for item in body["items"]} == {category}
        exported = client.get(f"/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&diffCategory={category}")
        assert exported.status_code == 200, exported.text
        assert exported.headers["content-disposition"] == 'attachment; filename="rbqm-threshold-source-audit-SYN-STUDY-001.json"'
        payload = exported.json()
        assert payload["exportedAt"].endswith("Z")
        assert "T" in payload["exportedAt"]
        comparable = {key: value for key, value in payload.items() if key != "exportedAt"}
        assert comparable == body

    flagged = _audit("studyId=SYN-STUDY-001&diffCategory=UNIT_MISMATCH&export=true")
    assert flagged.status_code == 200, flagged.text
    assert flagged.headers["content-disposition"] == 'attachment; filename="rbqm-threshold-source-audit-SYN-STUDY-001.json"'
    assert _snapshot() == before


def test_markdown_and_json_share_one_study_filter_versions_counts_and_utc_stamp(monkeypatch):
    def valid_utc_stamp(value):
        assert isinstance(value, str)
        assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z", value)
        assert datetime.strptime(value, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc).isoformat().replace("+00:00", "Z") == value
        return value

    def markdown_stamp(text):
        matches = re.findall(r'^- exportedAt: "([^"]+)"$', text, flags=re.MULTILINE)
        assert len(matches) == 1
        return valid_utc_stamp(matches[0])

    def without_stamp(text):
        stamp = markdown_stamp(text)
        return text.replace(f'- exportedAt: "{stamp}"', '- exportedAt: "<UTC>"', 1)

    class AdvancingDatetime:
        calls = 0

        @staticmethod
        def now(tz):
            assert tz == timezone.utc
            value = datetime(2026, 12, 22, 9, 30, tzinfo=timezone.utc) + timedelta(seconds=AdvancingDatetime.calls)
            AdvancingDatetime.calls += 1
            return value

    monkeypatch.setattr(threshold_source_routes, "datetime", AdvancingDatetime)
    before = _snapshot()
    base = "/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&diffCategory=RBQM_ONLY"
    initial_json = client.get(base + "&format=json")
    initial_markdown = client.get(base + "&format=markdown")
    assert initial_json.status_code == initial_markdown.status_code == 200
    initial = initial_json.json()
    assert initial["ctqSourceMeta"] == {"present": False, "versionId": None, "studyCode": None, "ruleCount": 0}
    assert initial["rbqmSourceMeta"]["configVersion"] == "v1"
    assert initial["summaryCounts"]["rbqmOnlyCount"] == initial["filteredCount"] == 2
    initial_json_stamp = valid_utc_stamp(initial["exportedAt"])
    initial_markdown_stamp = markdown_stamp(initial_markdown.text)
    assert initial_json_stamp != initial_markdown_stamp
    assert initial_markdown.text.startswith(f'# {initial["watermark"]}\n')
    assert initial_markdown.text == render_threshold_source_audit_markdown({**initial, "exportedAt": initial_markdown_stamp})
    repeated_markdown = client.get(base + "&format=markdown")
    assert repeated_markdown.status_code == 200
    assert without_stamp(initial_markdown.text) == without_stamp(repeated_markdown.text)
    assert '"SYN-STUDY-001"' in initial_markdown.text
    assert '"RBQM_ONLY"' in initial_markdown.text
    assert f'- exportedAt: "{initial_markdown_stamp}"' in initial_markdown.text
    assert "- versionId: null" in initial_markdown.text
    assert "- configVersion: \"v1\"" in initial_markdown.text
    assert "v-mist-2" not in initial_markdown.text
    assert initial_markdown.headers["content-type"].startswith("text/markdown")
    assert initial_markdown.headers["content-disposition"].endswith('SYN-STUDY-001.md"')
    assert _snapshot() == before

    _approve_five()
    after_setup = _snapshot()
    filtered_base = "/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&diffCategory=CTQ_ONLY"
    json_response = client.get(filtered_base)
    markdown_response = client.get(filtered_base + "&format=markdown")
    assert json_response.status_code == markdown_response.status_code == 200
    document = json_response.json()
    markdown = markdown_response.text
    json_stamp = valid_utc_stamp(document["exportedAt"])
    markdown_export_stamp = markdown_stamp(markdown)
    assert json_stamp != markdown_export_stamp
    assert markdown.startswith(f'# {document["watermark"]}\n')
    assert markdown == render_threshold_source_audit_markdown({**document, "exportedAt": markdown_export_stamp})
    assert document["summaryCounts"]["totalItems"] == 5
    assert document["summaryCounts"]["ctqOnlyCount"] == document["filteredCount"] == 1
    assert document["items"][0]["rbqm"] == {"present": False, "gap": "缺口"}
    for key, value in document["summaryCounts"].items():
        assert f"- {key}: {value}" in markdown
    assert f'- versionId: "{document["ctqSourceMeta"]["versionId"]}"' in markdown
    assert "- present: false\n- gap: \"缺口\"" in markdown
    assert "- diffCategory: \"CTQ_ONLY\"" in markdown
    assert "- filteredCount: 1" in markdown
    assert _snapshot() == after_setup


def test_markdown_export_invalid_queries_fail_closed_without_store_changes():
    before = _snapshot()
    cases = (
        "studyId=REAL-001&format=markdown",
        "studyId=SYN-STUDY-001&studyId=SYN-STUDY-001&format=markdown",
        "studyId=SYN-STUDY-001&format=markdown&format=json",
        "studyId=SYN-STUDY-001&format=Markdown",
        "studyId=SYN-STUDY-001&format=",
        "studyId=SYN-STUDY-001&diffCategory=ALL&diffCategory=ALL&format=markdown",
        "studyId=SYN-STUDY-001&diffCategory=UNKNOWN&format=markdown",
        "studyId=SYN-STUDY-001&format=%6darkdown",
    )
    for query in cases:
        response = client.get(f"/api/rbqm/threshold-sources/audit-checklist/export?{query}")
        assert response.status_code == 422, (query, response.text)
        assert not response.headers["content-type"].startswith("text/markdown")
    ordinary = client.get("/api/rbqm/threshold-sources/audit-checklist?studyId=SYN-STUDY-001&format=markdown")
    assert ordinary.status_code == 422
    assert ordinary.json()["code"] == "FORMAT_REQUIRES_EXPORT"
    assert _snapshot() == before


def test_literal_units_do_not_coerce_and_rejected_rows_are_ignored():
    plan = {
        "versionId": "MP-UNIT",
        "status": "approved",
        "approvalStatus": "approved",
        "studyCode": "SYN-STUDY-001",
        "legacyThresholdMap": [
            {
                "source": "rejected_candidate",
                "rbmCategoryId": "",
                "unit": "",
                "warningThreshold": True,
                "actionThreshold": None,
            },
            {
                "source": "approved_kri",
                "rbmCategoryId": "SAFETY REPORTING",
                "candidateId": "KRI-C",
                "unit": "%",
                "warningThreshold": 4,
                "actionThreshold": 9,
            },
        ],
        "studyQtls": [],
    }
    version = {
        "configVersion": "v9",
        "studyId": "SYN-STUDY-001",
        "rules": [
            {
                "thresholdId": "THR-PERCENT",
                "scope": "site_kri",
                "dimension": "SAFETY REPORTING",
                "metric": "safety_rate",
                "unit": "百分比",
                "warningThreshold": 4,
                "actionThreshold": 9,
            },
            {
                "thresholdId": "THR-INT",
                "scope": "site_kri",
                "dimension": "VISIT SCHEDULE",
                "metric": "visit_sd",
                "unit": "SD",
                "warningThreshold": 2,
                "actionThreshold": 3,
            },
        ],
    }
    same_numbers = {
        "configVersion": "v9",
        "studyId": "SYN-STUDY-001",
        "rules": [{
            "thresholdId": "THR-INT",
            "scope": "site_kri",
            "dimension": "VISIT SCHEDULE",
            "metric": "visit_sd",
            "unit": "SD",
            "warningThreshold": 2.0,
            "actionThreshold": 3.0,
        }],
    }
    ctq_same = {
        "versionId": "MP-NUM",
        "status": "approved",
        "approvalStatus": "approved",
        "studyCode": "SYN-STUDY-001",
        "legacyThresholdMap": [{
            "source": "approved_kri",
            "rbmCategoryId": "VISIT SCHEDULE",
            "candidateId": "KRI-NUM",
            "unit": "SD",
            "warningThreshold": 2,
            "actionThreshold": 3,
        }],
        "studyQtls": [],
    }
    classified = build_threshold_source_audit("SYN-STUDY-001", plan, version)
    categories = {item["canonicalKey"]: item["diffCategory"] for item in classified["items"]}
    assert categories["site_kri|SAFETY REPORTING"] == "UNIT_MISMATCH"
    assert categories["site_kri|VISIT SCHEDULE"] == "RBQM_ONLY"
    assert len(classified["items"]) == 2
    assert classified["ctqSourceMeta"]["ruleCount"] == 1
    assert classified["rbqmSourceMeta"]["ruleCount"] == 2
    safety = next(item for item in classified["items"] if item["canonicalKey"] == "site_kri|SAFETY REPORTING")
    assert safety["ctq"]["unit"] == "%"
    assert safety["rbqm"]["unit"] == "百分比"
    matched = build_threshold_source_audit("SYN-STUDY-001", ctq_same, same_numbers)
    assert matched["items"][0]["diffCategory"] == "MATCHED"


def _expect_audit_error(study_id: str, code: str):
    before = _snapshot()
    for path in (
        f"/api/rbqm/threshold-sources/audit-checklist?studyId={study_id}",
        f"/api/rbqm/threshold-sources/audit-checklist/export?studyId={study_id}",
    ):
        opened = client.get(path)
        assert opened.status_code == 422, opened.text
        assert opened.json()["code"] == code
        assert "RBQM_ONLY" not in opened.text
        assert "CTQ_ONLY" not in opened.text
    assert _snapshot() == before


def _approve_study_kri(study_code: str = "SYN-STUDY-001") -> str:
    text = PROTOCOL.replace("研究编号：SYN-FICTION-MIST-001", f"研究编号：{study_code}", 1)
    extracted = client.post("/api/ctq/extract", json={"protocolText": text})
    assert extracted.status_code == 200, extracted.text
    body = extracted.json()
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
    return saved.json()["version"]["versionId"]


def test_incomplete_rules_fail_closed_instead_of_a_false_gap():
    plan = {
        "versionId": "MP-BARE",
        "status": "approved",
        "approvalStatus": "approved",
        "studyCode": "SYN-STUDY-001",
        "legacyThresholdMap": [{
            "source": "approved_kri",
            "rbmCategoryId": "INFORMED CONSENT",
            "warningThreshold": 2,
            "actionThreshold": 3,
        }],
        "studyQtls": [],
    }
    version = {
        "configVersion": "v1",
        "studyId": "SYN-STUDY-001",
        "rules": [{
            "scope": "site_kri",
            "dimension": "INFORMED CONSENT",
            "metric": "informed_consent_sd",
            "unit": "SD",
            "warningThreshold": 2,
            "actionThreshold": 3,
        }],
    }
    with pytest.raises(RbqmError) as missing_unit:
        build_threshold_source_audit("SYN-STUDY-001", plan, version)
    assert missing_unit.value.status == 422
    assert missing_unit.value.code == "INCOMPLETE_THRESHOLD_SOURCE_RULE"
    bare_qtl = {
        **plan,
        "legacyThresholdMap": [],
        "studyQtls": [{
            "candidateId": "QTL-01",
            "metric": "   ",
            "unit": "百分比",
            "warningThreshold": 1,
            "actionThreshold": 2,
        }],
    }
    with pytest.raises(RbqmError) as blank_key:
        build_threshold_source_audit("SYN-STUDY-001", bare_qtl, None)
    assert blank_key.value.code == "INCOMPLETE_THRESHOLD_SOURCE_RULE"
    broken_version = {
        "configVersion": "v1",
        "studyId": "SYN-STUDY-001",
        "rules": [{
            "scope": "site_kri",
            "dimension": "INFORMED CONSENT",
            "unit": "SD",
            "warningThreshold": float("nan"),
            "actionThreshold": 3,
        }],
    }
    with pytest.raises(RbqmError) as nan_limit:
        build_threshold_source_audit("SYN-STUDY-001", None, broken_version)
    assert nan_limit.value.code == "INCOMPLETE_THRESHOLD_SOURCE_RULE"

    version_id = _approve_study_kri()
    stored = ctq_service._STORE.versions[version_id]["legacyThresholdMap"][0]
    stored.pop("unit")
    _expect_audit_error("SYN-STUDY-001", "INCOMPLETE_THRESHOLD_SOURCE_RULE")

    reset_ctq()
    reset_rbqm()
    rule = get_store()._state["versions"][0]["rules"][0]
    rule["warningThreshold"] = True
    _expect_audit_error("SYN-STUDY-001", "INCOMPLETE_THRESHOLD_SOURCE_RULE")


def test_duplicate_join_keys_fail_closed_instead_of_splitting():
    plan = {
        "versionId": "MP-DUP",
        "status": "approved",
        "approvalStatus": "approved",
        "studyCode": "SYN-STUDY-001",
        "legacyThresholdMap": [
            {
                "source": "approved_kri",
                "rbmCategoryId": "INFORMED CONSENT",
                "candidateId": "KRI-A",
                "unit": "百分比",
                "warningThreshold": 4,
                "actionThreshold": 9,
            },
            {
                "source": "approved_kri",
                "rbmCategoryId": "INFORMED CONSENT",
                "candidateId": "KRI-B",
                "unit": "百分比",
                "warningThreshold": 1,
                "actionThreshold": 2,
            },
        ],
        "studyQtls": [],
    }
    version = {
        "configVersion": "v9",
        "studyId": "SYN-STUDY-001",
        "rules": [{
            "thresholdId": "THR-A",
            "scope": "site_kri",
            "dimension": "INFORMED CONSENT",
            "metric": "overdue_consent_rate",
            "unit": "百分比",
            "warningThreshold": 4,
            "actionThreshold": 9,
        }],
    }
    with pytest.raises(RbqmError) as duplicated:
        build_threshold_source_audit("SYN-STUDY-001", plan, version)
    assert duplicated.value.status == 422
    assert duplicated.value.code == "AMBIGUOUS_THRESHOLD_SOURCE_KEY"
    repeated = {
        "configVersion": "v1",
        "studyId": "SYN-STUDY-001",
        "rules": version["rules"] + version["rules"],
    }
    with pytest.raises(RbqmError) as repeated_error:
        build_threshold_source_audit("SYN-STUDY-001", None, repeated)
    assert repeated_error.value.code == "AMBIGUOUS_THRESHOLD_SOURCE_KEY"

    version_id = _approve_study_kri()
    row = ctq_service._STORE.versions[version_id]["legacyThresholdMap"][0]
    ctq_service._STORE.versions[version_id]["legacyThresholdMap"].append(dict(row))
    _expect_audit_error("SYN-STUDY-001", "AMBIGUOUS_THRESHOLD_SOURCE_KEY")

    reset_ctq()
    reset_rbqm()
    rules = get_store()._state["versions"][0]["rules"]
    rules.append(dict(rules[0]))
    _expect_audit_error("SYN-STUDY-001", "AMBIGUOUS_THRESHOLD_SOURCE_KEY")


def test_malformed_queries_fail_closed_and_do_not_write():
    before = _snapshot()
    cases = [
        ("", 422, "MISSING_STUDY_ID"),
        ("diffCategory=MATCHED", 422, "MISSING_STUDY_ID"),
        ("studyId=REAL-001", 422, "INVALID_STUDY_ID"),
        ("studyId=SYN-UNKNOWN-999", 422, "UNKNOWN_SYNTHETIC_STUDY"),
        ("studyId=SYN-STUDY-OPT-001", 422, "UNKNOWN_SYNTHETIC_STUDY"),
        ("studyId=SYN-STUDY-001&diffCategory=matched", 422, "INVALID_DIFF_CATEGORY"),
        ("studyId=SYN-STUDY-001&diffCategory=ALL&foo=1", 422, "UNKNOWN_QUERY_PARAM"),
        ("studyId=SYN-STUDY-001&studyId=SYN-STUDY-001", 422, "DUPLICATE_QUERY_PARAM"),
        ("studyId=SYN-STUDY-001&diffCategory=", 422, "INVALID_AUDIT_QUERY"),
        ("studyId=SYN-STUDY-001&export=false", 422, "INVALID_EXPORT_FLAG"),
        ("studyId=SYN-STUDY-001&export=true&export=true", 422, "DUPLICATE_QUERY_PARAM"),
        ("studyId=SYN-STUDY-001&", 422, "INVALID_AUDIT_QUERY"),
    ]
    for query, status, code in cases:
        opened = client.get("/api/rbqm/threshold-sources/audit-checklist" + (f"?{query}" if query else ""))
        assert opened.status_code == status, (query, opened.text)
        assert opened.json()["code"] == code
        exported = client.get("/api/rbqm/threshold-sources/audit-checklist/export" + (f"?{query}" if query else ""))
        assert exported.status_code == 422, (query, exported.text)
    encoded = [
        b"studyId=%53YN-STUDY-001",
        b"%73tudyId=SYN-STUDY-001",
        b"studyId=SYN-STUDY-001&diffCategory=%4dATCHED",
        b"studyId=+SYN-STUDY-001",
        b"studyId=SYN-STUDY-001+",
    ]
    for query in encoded:
        status, body = _raw_get(query)
        assert status == 422, (query, body)
        assert body["code"] == "INVALID_AUDIT_QUERY"
        status, body = _raw_get_export(query)
        assert status == 422, (query, body)
    assert _snapshot() == before


def _raw_get_export(query: bytes):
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
        "path": "/api/rbqm/threshold-sources/audit-checklist/export",
        "raw_path": b"/api/rbqm/threshold-sources/audit-checklist/export",
        "query_string": query,
        "headers": [(b"host", b"testserver")],
        "client": ("127.0.0.1", 50000),
        "server": ("testserver", 80),
    }

    import asyncio

    asyncio.run(app(scope, receive, send))
    raw = b"".join(chunks)
    return status["code"], json.loads(raw.decode()) if raw else {}


def _approve_kri_and_qtl(protocol_text: str, *, qtl_decisions: list[dict] | None = None) -> dict:
    extracted = client.post("/api/ctq/extract", json={"protocolText": protocol_text})
    assert extracted.status_code == 200, extracted.text
    draft = extracted.json()
    decisions = []
    qtl_by_id = {item["candidateId"]: item for item in (qtl_decisions or [])}
    for candidate in draft["candidates"]:
        if candidate["kind"] == "kri":
            decisions.append({
                "candidateId": candidate["id"],
                "accept": True,
                "warningThreshold": candidate["suggestedWarning"],
                "actionThreshold": candidate["suggestedAction"],
                "monitoringMethod": "CENTRAL_REVIEW",
            })
        elif candidate["kind"] == "qtl":
            override = qtl_by_id.get(candidate["id"])
            decisions.append({
                "candidateId": candidate["id"],
                "accept": True,
                "warningThreshold": 3 if override is None else override["warningThreshold"],
                "actionThreshold": candidate["suggestedAction"] if override is None else override["actionThreshold"],
                "monitoringMethod": "SYSTEM_CHECK",
            })
    approved = client.post(f"/api/ctq/drafts/{draft['draftId']}/approve", json={
        "operator": "审阅员-合成甲",
        "decisions": decisions,
    })
    assert approved.status_code == 200, approved.text
    return approved.json()


def test_syn_positive_approved_kri01_and_qtl01_audit_json_and_markdown_succeed_without_writeback():
    extracted = client.post("/api/ctq/extract", json={"protocolText": PROTOCOL})
    assert extracted.status_code == 200, extracted.text
    draft = extracted.json()
    qtl_candidate = next(item for item in draft["candidates"] if item["id"] == "QTL-01")
    assert qtl_candidate["metric"] == "important_pd_proportion"

    approved = client.post(f"/api/ctq/drafts/{draft['draftId']}/approve", json={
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
    assert approved.status_code == 200, approved.text
    version = approved.json()["version"]
    assert version["studyQtls"][0]["candidateId"] == "QTL-01"
    assert version["studyQtls"][0]["metric"] == "important_pd_proportion"

    # Reload from persisted JSON to prove metric survives restart without mutation.
    ctq_service.reload_store()
    before = _snapshot()

    checklist_res = _audit("studyId=SYN-FICTION-MIST-001")
    json_export = client.get("/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-FICTION-MIST-001&format=json")
    md_export = client.get("/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-FICTION-MIST-001&format=markdown")
    assert checklist_res.status_code == 200, checklist_res.text
    assert json_export.status_code == 200, json_export.text
    assert md_export.status_code == 200, md_export.text

    document = checklist_res.json()["data"]
    _assert_governance(document)
    assert document["ctqSourceMeta"] == {
        "present": True,
        "versionId": version["versionId"],
        "studyCode": "SYN-FICTION-MIST-001",
        "ruleCount": 2,
    }
    assert document["rbqmSourceMeta"] == {
        "present": True,
        "configVersion": "v-mist-2",
        "studyId": "SYN-FICTION-MIST-001",
        "ruleCount": 1,
    }
    assert document["summaryCounts"] == {
        "totalItems": 2,
        "matchedCount": 0,
        "thresholdMismatchCount": 1,
        "unitMismatchCount": 0,
        "ctqOnlyCount": 1,
        "rbqmOnlyCount": 0,
    }
    by_key = {item["canonicalKey"]: item for item in document["items"]}
    assert set(by_key) == {
        "site_kri|INFORMED CONSENT",
        "study_qtl|important_pd_proportion",
    }
    qtl_item = by_key["study_qtl|important_pd_proportion"]
    assert qtl_item["indicator"] == "important_pd_proportion"
    assert qtl_item["diffCategory"] == "CTQ_ONLY"
    assert qtl_item["ctq"] == {
        "present": True,
        "versionId": version["versionId"],
        "studyCode": "SYN-FICTION-MIST-001",
        "unit": "百分比",
        "warningThreshold": 3.0,
        "actionThreshold": 6.0,
        "rbmCategoryId": None,
        "metric": "important_pd_proportion",
        "candidateId": "QTL-01",
    }
    assert qtl_item["rbqm"] == {"present": False, "gap": "缺口"}

    export_doc = json_export.json()
    comparable = {k: v for k, v in export_doc.items() if k != "exportedAt"}
    assert comparable == document
    md_text = md_export.text
    assert md_export.headers["content-type"].startswith("text/markdown")
    stamp = re.search(r'^- exportedAt: "([^"]+)"$', md_text, flags=re.MULTILINE).group(1)
    assert md_text == render_threshold_source_audit_markdown({**export_doc, "exportedAt": stamp})
    assert '- canonicalKey: "study_qtl|important_pd_proportion"' in md_text
    assert '- metric: "important_pd_proportion"' in md_text
    assert '- candidateId: "QTL-01"' in md_text
    assert _snapshot() == before


def test_syn_boundary_multiple_kris_and_qtls_across_diff_categories_stay_deterministic():
    multi_protocol = """研究编号：SYN-STUDY-001
研究名称：合成多 KRI 与多 QTL 跨源核对边界测试
版本：0.0-synth-multi

关键数据｜CD-01｜知情同意｜虚构同意签署日期｜须在任何研究步骤之前签署虚构同意
关键数据｜CD-02｜安全性报告｜虚构不适获知时间｜须在获知后 24 小时内记录
CtQ｜CP-01｜CONSENT｜虚构同意签署时限｜CD-01｜须在随机前 7 日内完成签署
CtQ｜CP-02｜SAFETY｜虚构安全时限｜CD-02｜须在获知后记录
KRI｜KRI-01｜CP-01｜知情同意偏离｜中心指标说明｜建议预警 2｜建议行动 3｜SD｜INFORMED CONSENT
KRI｜KRI-02｜CP-02｜安全报告偏离｜中心指标说明｜建议预警 1｜建议行动 2｜百分比｜SAFETY REPORTING
QTL｜QTL-01｜全研究重要偏离比例｜重要偏离的虚构志愿者数/随机人数｜建议上限 0.125｜proportion
QTL｜QTL-02｜全研究提前停药比例｜提前停药的虚构志愿者数/随机人数｜建议上限 10｜百分比｜｜study_discontinuation_rate
QTL｜QTL-03｜全研究盲态复核偏离率｜盲态复核异常受试者数/随机人数｜建议上限 8｜百分比
"""
    approved = _approve_kri_and_qtl(
        multi_protocol,
        qtl_decisions=[
            {"candidateId": "QTL-01", "warningThreshold": 0.0625, "actionThreshold": 0.125},
            {"candidateId": "QTL-02", "warningThreshold": 5, "actionThreshold": 10},
            {"candidateId": "QTL-03", "warningThreshold": 4, "actionThreshold": 8},
        ],
    )
    version_id = approved["version"]["versionId"]

    posted = client.post("/api/rbqm/thresholds", json={
        "operator": "合成质量员甲",
        "rules": [
            {
                "scope": "site_kri",
                "ctqId": "CTQ-ICF",
                "metric": "informed_consent_sd",
                "dimension": "INFORMED CONSENT",
                "unit": "SD",
                "warningThreshold": 2.0,
                "actionThreshold": 3.0,
                "weight": 0.25,
                "rationale": "合成一致 KRI",
            },
            {
                "scope": "study_qtl",
                "ctqId": "CTQ-PD",
                "metric": "important_pd_proportion",
                "dimension": "IMPORTANT_PD_PROPORTION",
                "unit": "proportion",
                "warningThreshold": 0.0625,
                "actionThreshold": 0.125,
                "weight": 0.35,
                "rationale": "合成一致 QTL",
            },
            {
                "scope": "study_qtl",
                "ctqId": "CTQ-DISC",
                "metric": "study_discontinuation_rate",
                "dimension": "STUDY_DISCONTINUATION",
                "unit": "%",
                "warningThreshold": 5.0,
                "actionThreshold": 10.0,
                "weight": 0.2,
                "rationale": "合成单位不一致 QTL（百分比 vs %）",
            },
            {
                "scope": "study_qtl",
                "ctqId": "CTQ-RBQM-ONLY",
                "metric": "rbqm_only_qtl_rate",
                "dimension": "RBQM_ONLY_QTL",
                "unit": "proportion",
                "warningThreshold": 0.02,
                "actionThreshold": 0.05,
                "weight": 0.2,
                "rationale": "合成仅 RBQM 存在 QTL",
            },
        ],
    })
    assert posted.status_code == 200, posted.text

    before = _snapshot()
    opened = _audit("studyId=SYN-STUDY-001")
    exported_json = client.get("/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&format=json")
    exported_md = client.get("/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&format=markdown")
    assert opened.status_code == exported_json.status_code == exported_md.status_code == 200

    document = opened.json()["data"]
    _assert_governance(document)
    assert document["ctqSourceMeta"] == {
        "present": True,
        "versionId": version_id,
        "studyCode": "SYN-STUDY-001",
        "ruleCount": 5,
    }
    assert document["rbqmSourceMeta"]["present"] is True
    assert document["rbqmSourceMeta"]["ruleCount"] == 4
    by_key = {item["canonicalKey"]: item for item in document["items"]}
    assert {k: v["diffCategory"] for k, v in by_key.items()} == {
        "site_kri|INFORMED CONSENT": "MATCHED",
        "site_kri|SAFETY REPORTING": "CTQ_ONLY",
        "study_qtl|important_pd_proportion": "MATCHED",
        "study_qtl|study_discontinuation_rate": "UNIT_MISMATCH",
        "study_qtl|全研究盲态复核偏离率": "CTQ_ONLY",
        "study_qtl|rbqm_only_qtl_rate": "RBQM_ONLY",
    }
    assert document["summaryCounts"] == {
        "totalItems": 6,
        "matchedCount": 2,
        "thresholdMismatchCount": 0,
        "unitMismatchCount": 1,
        "ctqOnlyCount": 2,
        "rbqmOnlyCount": 1,
    }
    assert {k: v for k, v in exported_json.json().items() if k != "exportedAt"} == document
    stamp = re.search(r'^- exportedAt: "([^"]+)"$', exported_md.text, flags=re.MULTILINE).group(1)
    assert exported_md.text == render_threshold_source_audit_markdown({**exported_json.json(), "exportedAt": stamp})
    assert _snapshot() == before


def test_syn_boundary_legacy_persisted_ctq_qtl_without_metric_key_reads_without_mutating_file():
    legacy_payload = {
        "drafts": {},
        "versions": {
            "MP-0001": {
                "versionId": "MP-0001",
                "status": "approved",
                "approvalStatus": "approved",
                "studyCode": "SYN-STUDY-001",
                "studyTitle": "历史合成方案",
                "sourceHash": "0" * 64,
                "sourceDraftId": "DR-0001",
                "approvedBy": "审阅员-历史甲",
                "approvedAt": "2026-12-01T00:00:00+00:00",
                "previousVersionId": None,
                "rules": [],
                "legacyThresholdMap": [
                    {
                        "rbmCategoryId": "INFORMED CONSENT",
                        "warningThreshold": 4.0,
                        "actionThreshold": 9.0,
                        "monitoringMethod": "CENTRAL_REVIEW",
                        "candidateId": "KRI-01",
                        "unit": "百分比",
                        "source": "approved_kri",
                    }
                ],
                "studyQtls": [
                    {
                        "candidateId": "QTL-01",
                        "kind": "qtl",
                        "title": "全研究重要偏离比例",
                        "rbmCategoryId": None,
                        "warningThreshold": 3.0,
                        "actionThreshold": 6.0,
                        "monitoringMethod": "SYSTEM_CHECK",
                        "unit": "百分比",
                        "quote": "重要偏离的虚构志愿者数/随机人数",
                        "line": 12,
                    },
                    {
                        "candidateId": "QTL-02",
                        "kind": "qtl",
                        "title": "全研究历史自定义偏离率",
                        "rbmCategoryId": None,
                        "warningThreshold": 2.0,
                        "actionThreshold": 5.0,
                        "monitoringMethod": "SYSTEM_CHECK",
                        "unit": "百分比",
                        "quote": "自定义偏离/随机人数",
                        "line": 13,
                    },
                ],
            }
        },
        "version_order": ["MP-0001"],
        "events": [],
        "seq": {"DR": 1, "MP": 1, "EV": 0},
    }
    path = store_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(legacy_payload, ensure_ascii=False, indent=2), encoding="utf-8")
    ctq_service.reload_store()

    before = _snapshot()
    opened = _audit("studyId=SYN-STUDY-001")
    exported_md = client.get("/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-STUDY-001&format=markdown")
    assert opened.status_code == 200, opened.text
    assert exported_md.status_code == 200, exported_md.text

    document = opened.json()["data"]
    _assert_governance(document)
    by_key = {item["canonicalKey"]: item for item in document["items"]}
    assert by_key["study_qtl|important_pd_proportion"]["diffCategory"] == "UNIT_MISMATCH"
    assert by_key["study_qtl|important_pd_proportion"]["ctq"]["metric"] == "important_pd_proportion"
    assert by_key["study_qtl|important_pd_proportion"]["ctq"]["warningThreshold"] == 3.0
    assert by_key["study_qtl|important_pd_proportion"]["ctq"]["actionThreshold"] == 6.0
    assert by_key["study_qtl|important_pd_proportion"]["rbqm"]["configVersion"] == "v1"
    assert by_key["study_qtl|全研究历史自定义偏离率"]["diffCategory"] == "CTQ_ONLY"
    assert by_key["study_qtl|全研究历史自定义偏离率"]["ctq"]["metric"] == "全研究历史自定义偏离率"
    assert _snapshot() == before


def test_syn_negative_qtl_malformed_or_missing_metric_and_duplicate_metric_fail_closed():
    # 1. Explicit malformed/empty/null/padded metric must NEVER fall back to title.
    base_plan = {
        "versionId": "MP-BAD-QTL",
        "status": "approved",
        "approvalStatus": "approved",
        "studyCode": "SYN-STUDY-001",
        "legacyThresholdMap": [],
    }
    bad_qtl_entries = [
        {"candidateId": "QTL-01", "title": "全研究重要偏离比例", "metric": "", "unit": "百分比", "warningThreshold": 3, "actionThreshold": 6},
        {"candidateId": "QTL-01", "title": "全研究重要偏离比例", "metric": "   ", "unit": "百分比", "warningThreshold": 3, "actionThreshold": 6},
        {"candidateId": "QTL-01", "title": "全研究重要偏离比例", "metric": None, "unit": "百分比", "warningThreshold": 3, "actionThreshold": 6},
        {"candidateId": "QTL-01", "title": "全研究重要偏离比例", "metric": " important_pd_proportion ", "unit": "百分比", "warningThreshold": 3, "actionThreshold": 6},
        {"candidateId": "QTL-01", "title": "全研究重要偏离比例", "metric": 123, "unit": "百分比", "warningThreshold": 3, "actionThreshold": 6},
        {"candidateId": "QTL-01", "unit": "百分比", "warningThreshold": 3, "actionThreshold": 6},
        {"candidateId": "QTL-01", "title": "   ", "unit": "百分比", "warningThreshold": 3, "actionThreshold": 6},
        {"candidateId": "QTL-01", "title": None, "unit": "百分比", "warningThreshold": 3, "actionThreshold": 6},
    ]
    for entry in bad_qtl_entries:
        with pytest.raises(RbqmError) as exc:
            build_threshold_source_audit("SYN-STUDY-001", {**base_plan, "studyQtls": [entry]}, None)
        assert exc.value.status == 422
        assert exc.value.code == "INCOMPLETE_THRESHOLD_SOURCE_RULE"

    # 2. Same fail-closed check via live HTTP endpoints (JSON + Markdown) with zero write-back.
    approved = _approve_kri_and_qtl(PROTOCOL)
    version_id = approved["version"]["versionId"]
    ctq_service._STORE.versions[version_id]["studyQtls"][0]["metric"] = "   "
    before = _snapshot()
    for path in (
        "/api/rbqm/threshold-sources/audit-checklist?studyId=SYN-FICTION-MIST-001",
        "/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-FICTION-MIST-001&format=json",
        "/api/rbqm/threshold-sources/audit-checklist/export?studyId=SYN-FICTION-MIST-001&format=markdown",
    ):
        res = client.get(path)
        assert res.status_code == 422, (path, res.text)
        assert res.json()["code"] == "INCOMPLETE_THRESHOLD_SOURCE_RULE"
    assert _snapshot() == before

    # 3. Non-SYN study fails closed with 422 and zero write-back.
    non_syn = _audit("studyId=REAL-001")
    assert non_syn.status_code == 422
    assert non_syn.json()["code"] == "INVALID_STUDY_ID"
    assert _snapshot() == before

    # 4. Extraction rejects empty QTL title or malformed/blank explicit metric columns.
    qtl_base = "QTL｜QTL-01｜全研究重要偏离比例｜重要偏离的虚构志愿者数/随机人数｜建议上限 6｜百分比"
    bad_qtl_lines = [
        "QTL｜QTL-01｜｜重要偏离的虚构志愿者数/随机人数｜建议上限 6｜百分比",
        f"{qtl_base}｜｜",
        f"{qtl_base}｜｜   ",
        f"{qtl_base}｜｜metric=",
        f"{qtl_base}｜｜metric=   ",
        f"{qtl_base}｜OTHER｜metric=   ",
        f"{qtl_base}｜metric=",
        f"{qtl_base}｜metric=   ",
        f"{qtl_base}｜｜ study_discontinuation_rate ",
        f"{qtl_base}｜｜metric= study_discontinuation_rate",
        f"{qtl_base}｜｜  metric=study_discontinuation_rate",
    ]
    for bad_line in bad_qtl_lines:
        bad_protocol = PROTOCOL.replace(qtl_base, bad_line, 1)
        res = client.post("/api/ctq/extract", json={"protocolText": bad_protocol})
        assert res.status_code == 422, (bad_line, res.status_code, res.text)
        assert res.json()["code"] == "MALFORMED_CANDIDATE"

    # Valid explicit metric= syntax succeeds deterministically.
    explicit_ok = client.post("/api/ctq/extract", json={
        "protocolText": PROTOCOL.replace(qtl_base, f"{qtl_base}｜metric=study_discontinuation_rate", 1),
    })
    assert explicit_ok.status_code == 200, explicit_ok.text
    explicit_qtl = next(item for item in explicit_ok.json()["candidates"] if item["id"] == "QTL-01")
    assert explicit_qtl["metric"] == "study_discontinuation_rate"

    # 5. Approving two QTLs that map to the same canonical metric fails closed with 422.
    dup_qtl_protocol = (
        PROTOCOL.strip()
        + "\nQTL｜QTL-02｜重要方案偏离比例｜重要偏离的虚构志愿者数/随机人数｜建议上限 8｜百分比\n"
    )
    extracted = client.post("/api/ctq/extract", json={"protocolText": dup_qtl_protocol})
    assert extracted.status_code == 200, extracted.text
    draft_id = extracted.json()["draftId"]
    before_dup = _snapshot()
    dup_approve = client.post(f"/api/ctq/drafts/{draft_id}/approve", json={
        "operator": "审阅员-合成甲",
        "decisions": [
            {
                "candidateId": "QTL-01",
                "accept": True,
                "warningThreshold": 3,
                "actionThreshold": 6,
                "monitoringMethod": "SYSTEM_CHECK",
            },
            {
                "candidateId": "QTL-02",
                "accept": True,
                "warningThreshold": 4,
                "actionThreshold": 8,
                "monitoringMethod": "SYSTEM_CHECK",
            },
        ],
    })
    assert dup_approve.status_code == 422, dup_approve.text
    assert dup_approve.json()["code"] == "DUPLICATE_QTL_METRIC"
    assert _snapshot() == before_dup

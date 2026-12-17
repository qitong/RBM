"""Read-only JSON and Markdown archive for approved synthetic CtQ plans."""

import copy

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.archive import CTQ_PLAN_ARCHIVE_WATERMARK, render_ctq_archive_markdown
from src.ctq.service import reset_store, store_path
from src.rbqm.service import get_store

MIST_PROTOCOL = """研究编号：SYN-FICTION-MIST-001
研究名称：虚构紫雾叶茶对办公打哈欠次数的影响（非真实临床试验）
版本：0.0-synth

关键数据｜CD-01｜知情同意｜虚构同意签署日期｜须在任何研究步骤之前签署虚构同意
关键数据｜CD-02｜入排标准｜虚构办公志愿者年龄｜入选年龄 22 至 40 岁
关键数据｜CD-03｜试验用药｜紫雾叶茶饮用次数｜每日 1 杯，漏服超过 2 次记为依从偏离
关键数据｜CD-04｜安全性报告｜虚构不适获知时间｜须在获知后 24 小时内记录
关键数据｜CD-05｜其他｜虚构数据质疑答复时限｜须在质疑发出后 14 日内完成虚构核实答复
关键数据｜CD-06｜访视计划｜虚构随访时间窗记录｜须在计划访视窗内完成虚构随访记录
CtQ｜CP-01｜CONSENT｜虚构同意签署时限｜CD-01｜须在随机前 7 日内完成签署
CtQ｜CP-02｜IMP｜紫雾叶杯次记录｜CD-03｜漏服超过 2 次记为依从偏离
CtQ｜CP-03｜OTHER｜虚构质疑闭环及时性｜CD-05｜逾期 14 日未答记为数据质疑偏离
CtQ｜CP-04｜VISIT｜虚构访视窗依从性｜CD-06｜超出计划时间窗记为访视超窗偏离
CtQ｜CP-05｜SAFETY｜虚构安全性上报及时性｜CD-04｜逾期录入记为安全性上报偏离
KRI｜KRI-01｜CP-01｜逾期签署比例｜中心每月逾期签署人数/随机人数｜建议预警 4｜建议行动 9｜百分比｜INFORMED CONSENT
KRI｜KRI-02｜CP-03｜质疑逾期未答率｜中心每月逾期未答质疑数/总质疑数｜建议预警 10｜建议行动 20｜%｜OTHER
KRI｜KRI-03｜CP-04｜访视超窗率｜中心每月超窗访视例次/应访视例次｜建议预警 5｜建议行动 12｜百分比｜VISIT SCHEDULE
KRI｜KRI-04｜CP-05｜安全性报告偏离 Z 分数｜中心月度虚构安全性偏离标准化得分｜建议预警 2｜建议行动 3｜SD｜SAFETY REPORTING
QTL｜QTL-01｜全研究重要偏离比例｜重要偏离的虚构志愿者数/随机人数｜建议上限 6｜百分比
"""

SD_PROTOCOL = """研究编号：SYN-FICTION-SD-001
研究名称：虚构木槿茶饮用记录完整性演练（非真实临床试验）
版本：0.0-synth-sd

关键数据｜CD-01｜安全性报告｜虚构不适记录时限｜须在获知后 24 小时内录入虚构系统
CtQ｜CP-01｜SAFETY｜虚构安全性上报及时性｜CD-01｜逾期录入记为流程偏离
KRI｜KRI-02｜CP-01｜安全性报告偏离 Z 分数｜中心月度虚构偏离标准化得分｜建议预警 2｜建议行动 3｜SD｜SAFETY REPORTING
"""

UTC_STAMP = r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$"

client = TestClient(app)


@pytest.fixture(autouse=True)
def _clean_store(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "ctq-plan.json"))
    reset_store()
    yield
    reset_store()


def _approve(protocol: str, operator: str, overrides: dict | None = None) -> tuple[dict, dict]:
    extracted = client.post("/api/ctq/extract", json={"protocolText": protocol})
    assert extracted.status_code == 200, extracted.text
    draft = extracted.json()
    decisions = []
    for candidate in draft["candidates"]:
        if candidate["kind"] in ("kri", "qtl"):
            warning = candidate["suggestedWarning"]
            action = candidate["suggestedAction"]
            if warning is None:
                warning = 3
            override = (overrides or {}).get(candidate["id"])
            if override:
                warning = override["warning"]
                action = override["action"]
            decisions.append({
                "candidateId": candidate["id"],
                "accept": True,
                "warningThreshold": warning,
                "actionThreshold": action,
                "monitoringMethod": "CENTRAL_REVIEW",
            })
        else:
            decisions.append({"candidateId": candidate["id"], "accept": False})
    approved = client.post(f"/api/ctq/drafts/{draft['draftId']}/approve", json={
        "operator": operator,
        "decisions": decisions,
    })
    assert approved.status_code == 200, approved.text
    return draft, approved.json()


def _freeze() -> dict:
    from src.ctq import service as ctq_service

    store = get_store()
    path = store_path()
    return {
        "file": path.read_bytes() if path.exists() else None,
        "versions": copy.deepcopy(ctq_service._STORE.versions),
        "order": list(ctq_service._STORE.version_order),
        "events": copy.deepcopy(ctq_service._STORE.events),
        "drafts": copy.deepcopy(ctq_service._STORE.drafts),
        "seq": dict(ctq_service._STORE._seq),
        "rbqm_tick": store._tick,
        "rbqm_state": copy.deepcopy(store._state),
        "rbqm_obs": copy.deepcopy(store._exceedance_observations),
    }


def _same_freeze(before: dict) -> None:
    after = _freeze()
    assert after == before


def _without_stamp(body: dict, markdown_key: str = "markdown") -> str:
    return body[markdown_key].replace(body["exportedAt"], "EXPORTED_AT")


def _decision_map(body: dict) -> dict:
    return {item["candidateId"]: item for item in body["decisions"]}


def test_positive_mist_current_and_historical_archives_match_and_do_not_write(monkeypatch):
    _draft, first = _approve(MIST_PROTOCOL, "审阅员-合成甲")
    _draft2, second = _approve(MIST_PROTOCOL, "审阅员-合成乙", {"KRI-04": {"warning": 2, "action": 4}})
    first_id = first["version"]["versionId"]
    second_id = second["version"]["versionId"]
    assert first_id == "MP-0001"
    assert second_id == "MP-0002"

    before = _freeze()
    monkeypatch.setattr(
        "src.ctq.service._save",
        lambda: (_ for _ in ()).throw(AssertionError("ctq plan file was saved")),
    )

    current = client.get(f"/api/ctq/versions/{second_id}/export?format=json&studyCode=SYN-FICTION-MIST-001")
    assert current.status_code == 200, current.text
    current_body = current.json()
    historical = client.get(f"/api/ctq/versions/{first_id}/export")
    assert historical.status_code == 200, historical.text
    historical_body = historical.json()
    current_md = client.get(f"/api/ctq/versions/{second_id}/export?format=markdown")
    assert current_md.status_code == 200, current_md.text
    assert current_md.text.startswith("# ")

    assert current_body["watermark"] == CTQ_PLAN_ARCHIVE_WATERMARK
    assert current_body["isSynthetic"] is True
    assert current_body["synArtifact"] == "SYN-*"
    assert current_body["readOnly"] is True
    assert current_body["writesBack"] is False
    assert current_body["fallbackActive"] is False
    assert current_body["dataSourceMode"] == "synthetic"
    assert current_body["versionId"] == "MP-0002"
    assert current_body["lineageRole"] == "current"
    assert current_body["status"] == "approved"
    assert current_body["studyCode"] == "SYN-FICTION-MIST-001"
    assert current_body["approvedBy"] == "审阅员-合成乙"
    assert current_body["activeVersionId"] == "MP-0002"
    assert current_body["previousVersionId"] == "MP-0001"
    assert current_body["exportedAt"].endswith("Z")
    assert __import__("re").fullmatch(UTC_STAMP, current_body["exportedAt"])
    assert current_body["approvedAt"].endswith("+00:00")
    assert current_body["markdown"] == render_ctq_archive_markdown(current_body)
    assert current_body["markdown"].startswith(f"# {CTQ_PLAN_ARCHIVE_WATERMARK}\n")
    assert f"exportedAt: {current_body['exportedAt']}" in current_body["markdown"]
    assert "application/json" in current.headers["content-type"]
    assert 'filename="ctq-plan-MP-0002.json"' in current.headers["content-disposition"]

    roles = {item["versionId"]: item["lineageRole"] for item in current_body["lineage"]}
    assert roles == {"MP-0001": "historical", "MP-0002": "current"}
    assert historical_body["lineageRole"] == "historical"
    assert historical_body["status"] == "superseded"
    assert historical_body["activeVersionId"] == "MP-0002"
    assert {item["versionId"] for item in historical_body["lineage"]} == {"MP-0001", "MP-0002"}

    decisions = _decision_map(current_body)
    assert decisions["KRI-01"]["decision"] == "adopted"
    assert decisions["KRI-01"]["unit"] == "百分比"
    assert decisions["KRI-01"]["warningThreshold"] == 4
    assert decisions["KRI-01"]["actionThreshold"] == 9
    assert decisions["KRI-01"]["appliesToSdPreset"] is False
    assert decisions["KRI-01"]["sdPresetLabel"] == "不写入 SD 预设"
    assert decisions["KRI-02"]["unit"] == "%"
    assert decisions["KRI-02"]["appliesToSdPreset"] is False
    assert decisions["KRI-03"]["unit"] == "百分比"
    assert decisions["KRI-03"]["appliesToSdPreset"] is False
    assert decisions["KRI-04"]["unit"] == "SD"
    assert decisions["KRI-04"]["warningThreshold"] == 2
    assert decisions["KRI-04"]["actionThreshold"] == 4
    assert decisions["KRI-04"]["appliesToSdPreset"] is True
    assert decisions["KRI-04"]["sdPresetLabel"] == "写入 SD 预设"
    assert decisions["QTL-01"]["unit"] == "百分比"
    assert decisions["QTL-01"]["appliesToSdPreset"] is False
    assert decisions["CD-01"]["decision"] == "rejected"
    assert decisions["CD-01"]["decisionLabel"] == "驳回"
    assert decisions["CD-01"]["appliesToSdPreset"] is False
    assert decisions["CD-01"]["warningThreshold"] is None
    historical_decisions = _decision_map(historical_body)
    assert historical_decisions["KRI-04"]["actionThreshold"] == 3
    assert historical_decisions["KRI-04"]["appliesToSdPreset"] is True

    for body in (current_body, historical_body):
        markdown = body["markdown"]
        for item in body["decisions"]:
            assert f"unit {item['unit'] if item['unit'] is not None else 'null'}" in markdown
            assert item["sdPresetLabel"] in markdown
            assert item["candidateId"] in markdown
            assert item["decisionLabel"] in markdown
        for item in body["lineage"]:
            assert item["versionId"] in markdown
            assert item["lineageRole"] in markdown
        for event in body["approvalEvents"]:
            assert event["eventId"] in markdown
            assert event["at"].endswith("+00:00")
            for key in (
                "studyCode",
                "draftId",
                "versionId",
                "previousVersionId",
                "fromVersionId",
                "toVersionId",
                "activeVersionId",
                "reason",
                "sourceHash",
            ):
                value = event.get(key)
                if isinstance(value, str) and value:
                    assert f"{key} {value}" in markdown
        assert any(event["type"] == "approve" and event["versionId"] == body["versionId"] for event in body["approvalEvents"])
        assert any(event["type"] == "extract" and event["draftId"] == body["sourceDraftId"] for event in body["approvalEvents"])

    assert current_md.headers["content-type"].startswith("text/markdown")
    assert "application/json" not in current_md.headers["content-type"]
    assert 'filename="ctq-plan-MP-0002.md"' in current_md.headers["content-disposition"]
    assert current_md.text == current_body["markdown"]
    assert CTQ_PLAN_ARCHIVE_WATERMARK in current_md.text
    again = client.get(f"/api/ctq/versions/{second_id}/export?format=json")
    assert _without_stamp(again.json()) == _without_stamp(current_body)

    _same_freeze(before)


def test_positive_sd_study_marks_the_original_sd_unit(monkeypatch):
    _draft, approved = _approve(SD_PROTOCOL, "审阅员-合成丙")
    version_id = approved["version"]["versionId"]
    before = _freeze()
    monkeypatch.setattr("src.ctq.service._save", lambda: (_ for _ in ()).throw(AssertionError("saved")))
    exported = client.get(f"/api/ctq/versions/{version_id}/export?format=markdown&studyCode=SYN-FICTION-SD-001")
    assert exported.status_code == 200, exported.text
    assert exported.headers["content-type"].startswith("text/markdown")
    markdown = exported.text
    assert "studyCode: SYN-FICTION-SD-001" in markdown
    assert "unit SD" in markdown
    assert "写入 SD 预设" in markdown
    assert "百分比" not in markdown.split("## 候选采纳与驳回", 1)[1].split("KRI-02", 1)[0]
    _same_freeze(before)


def test_draft_missing_wrong_study_and_malformed_query_are_422_without_writes(monkeypatch):
    draft = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL})
    assert draft.status_code == 200
    draft_id = draft.json()["draftId"]
    _draft, approved = _approve(SD_PROTOCOL, "审阅员-合成丙")
    version_id = approved["version"]["versionId"]
    before = _freeze()
    monkeypatch.setattr("src.ctq.service._save", lambda: (_ for _ in ()).throw(AssertionError("saved")))

    cases = [
        (f"/api/ctq/versions/{draft_id}/export", "DRAFT_NOT_EXPORTABLE"),
        ("/api/ctq/versions/MP-9999/export", "VERSION_NOT_FOUND"),
        ("/api/ctq/versions/MP-0099/export?format=markdown", "VERSION_NOT_FOUND"),
        (f"/api/ctq/versions/{version_id}/export?studyCode=REAL-001", "NON_SYNTHETIC_STUDY"),
        (f"/api/ctq/versions/{version_id}/export?studyCode=SYN-FICTION-MIST-001", "STUDY_MISMATCH"),
        (f"/api/ctq/versions/{version_id}/export?studyCode=SYN-FICTION-SD-001&studyCode=SYN-FICTION-SD-001", "DUPLICATE_QUERY_PARAM"),
        (f"/api/ctq/versions/{version_id}/export?format=json&format=markdown", "DUPLICATE_FORMAT"),
        (f"/api/ctq/versions/{version_id}/export?format=", "INVALID_EXPORT_FORMAT"),
        (f"/api/ctq/versions/{version_id}/export?format", "INVALID_CTQ_ARCHIVE_QUERY"),
        (f"/api/ctq/versions/{version_id}/export?format=JSON", "INVALID_EXPORT_FORMAT"),
        (f"/api/ctq/versions/{version_id}/export?format=md", "INVALID_EXPORT_FORMAT"),
        (f"/api/ctq/versions/{version_id}/export?format=markdown+", "INVALID_EXPORT_FORMAT"),
        (f"/api/ctq/versions/{version_id}/export?extra=1", "UNKNOWN_QUERY_PARAM"),
        (f"/api/ctq/versions/{version_id}/export?format=%6darkdown", "INVALID_EXPORT_FORMAT"),
        (f"/api/ctq/versions/{version_id}/export?format=%6ason", "INVALID_EXPORT_FORMAT"),
        (f"/api/ctq/versions/{version_id}/export?fo%72mat=json", "UNKNOWN_QUERY_PARAM"),
        (f"/api/ctq/versions/{version_id}/export?studyCode=%53YN-FICTION-SD-001", "NON_SYNTHETIC_STUDY"),
        (f"/api/ctq/versions/%20{version_id}/export?format=json", "INVALID_VERSION_ID"),
        (f"/api/ctq/versions/%4D{version_id[1:]}/export?format=json", "INVALID_VERSION_ID"),
    ]
    for path, code in cases:
        response = client.get(path)
        assert response.status_code == 422, f"{path} -> {response.status_code} {response.text}"
        assert response.status_code != 500
        payload = response.json()
        assert payload["ok"] is False
        assert payload["code"] == code
        assert payload["isSynthetic"] is True
        assert payload["fallbackActive"] is False
        assert payload["writesBack"] is False
        assert "markdown" not in payload
        assert "versionId" not in payload

    from src.ctq import service as ctq_service

    ctq_service._STORE.versions[version_id]["studyCode"] = "REAL-001"
    tainted = client.get(f"/api/ctq/versions/{version_id}/export")
    assert tainted.status_code == 422
    assert tainted.json()["code"] == "NON_SYNTHETIC_STUDY"
    ctq_service._STORE.versions[version_id]["studyCode"] = "SYN-FICTION-SD-001"

    _same_freeze(before)


def test_missing_source_draft_fails_closed_without_saving(monkeypatch):
    _draft, approved = _approve(SD_PROTOCOL, "审阅员-合成丙")
    version_id = approved["version"]["versionId"]
    from src.ctq import service as ctq_service

    source_draft_id = ctq_service._STORE.versions[version_id]["sourceDraftId"]
    del ctq_service._STORE.drafts[source_draft_id]
    before = _freeze()
    monkeypatch.setattr("src.ctq.service._save", lambda: (_ for _ in ()).throw(AssertionError("saved")))
    response = client.get(f"/api/ctq/versions/{version_id}/export")
    assert response.status_code == 422
    assert response.json()["code"] == "ARCHIVE_SOURCE_DRAFT_MISSING"
    _same_freeze(before)


def _approve_selected(protocol: str, decisions: list[dict]) -> dict:
    extracted = client.post("/api/ctq/extract", json={"protocolText": protocol})
    assert extracted.status_code == 200, extracted.text
    draft = extracted.json()
    approved = client.post(f"/api/ctq/drafts/{draft['draftId']}/approve", json={
        "operator": "审阅员-合成丁",
        "decisions": decisions,
    })
    assert approved.status_code == 200, approved.text
    assert "candidateDecisions" not in approved.json()["version"]
    return approved.json()


def test_partial_request_distinguishes_omitted_candidates_from_explicit_rejects(monkeypatch):
    partial = _approve_selected(SD_PROTOCOL, [{
        "candidateId": "KRI-02",
        "accept": True,
        "warningThreshold": 2,
        "actionThreshold": 3,
        "monitoringMethod": "CENTRAL_REVIEW",
    }])
    explicit = _approve_selected(SD_PROTOCOL, [
        {
            "candidateId": "KRI-02",
            "accept": True,
            "warningThreshold": 2,
            "actionThreshold": 3,
            "monitoringMethod": "CENTRAL_REVIEW",
        },
        {"candidateId": "CD-01", "accept": False},
    ])
    before = _freeze()
    monkeypatch.setattr("src.ctq.service._save", lambda: (_ for _ in ()).throw(AssertionError("saved")))
    exported = client.get(f"/api/ctq/versions/{partial['version']['versionId']}/export?format=json")
    assert exported.status_code == 200, exported.text
    decisions = _decision_map(exported.json())
    assert decisions["KRI-02"]["decision"] == "adopted"
    assert decisions["KRI-02"]["decisionLabel"] == "采纳"
    assert decisions["CD-01"]["decision"] == "undecided"
    assert decisions["CD-01"]["decisionLabel"] == "未决定"
    assert decisions["CP-01"]["decision"] == "undecided"
    assert decisions["CD-01"]["appliesToSdPreset"] is False
    markdown = exported.json()["markdown"]
    assert "CD-01 · undecided · 未决定" in markdown
    assert "CP-01 · undecided · 未决定" in markdown
    assert "CD-01 · rejected" not in markdown
    assert "· 驳回 ·" not in markdown

    explicit_body = client.get(f"/api/ctq/versions/{explicit['version']['versionId']}/export").json()
    explicit_decisions = _decision_map(explicit_body)
    assert explicit_decisions["CD-01"]["decision"] == "rejected"
    assert explicit_decisions["CD-01"]["decisionLabel"] == "驳回"
    assert explicit_decisions["CP-01"]["decision"] == "undecided"
    assert explicit_decisions["CP-01"]["decisionLabel"] == "未决定"
    assert "CD-01 · rejected · 驳回" in explicit_body["markdown"]
    assert "CP-01 · undecided · 未决定" in explicit_body["markdown"]
    _same_freeze(before)


def test_historical_version_without_a_decision_table_is_unrecorded_not_rejected(monkeypatch):
    approved = _approve_selected(SD_PROTOCOL, [
        {
            "candidateId": "KRI-02",
            "accept": True,
            "warningThreshold": 2,
            "actionThreshold": 3,
            "monitoringMethod": "CENTRAL_REVIEW",
        },
        {"candidateId": "CD-01", "accept": False},
        {"candidateId": "CP-01", "accept": False},
    ])
    version_id = approved["version"]["versionId"]
    from src.ctq import service as ctq_service

    del ctq_service._STORE.versions[version_id]["candidateDecisions"]
    before = _freeze()
    monkeypatch.setattr("src.ctq.service._save", lambda: (_ for _ in ()).throw(AssertionError("saved")))
    exported = client.get(f"/api/ctq/versions/{version_id}/export")
    assert exported.status_code == 200, exported.text
    decisions = _decision_map(exported.json())
    assert decisions["KRI-02"]["decision"] == "adopted"
    assert decisions["KRI-02"]["unit"] == "SD"
    assert decisions["CD-01"]["decision"] == "unrecorded"
    assert decisions["CD-01"]["decisionLabel"] == "未记录"
    assert decisions["CP-01"]["decision"] == "unrecorded"
    assert decisions["CD-01"]["decision"] != "rejected"
    markdown = exported.json()["markdown"]
    assert "CD-01 · unrecorded · 未记录" in markdown
    assert "CP-01 · unrecorded · 未记录" in markdown
    assert "· 驳回 ·" not in markdown
    _same_freeze(before)


def test_rollback_reason_and_related_versions_match_across_json_and_markdown(monkeypatch):
    _approve(MIST_PROTOCOL, "审阅员-合成甲")
    _draft, second = _approve(MIST_PROTOCOL, "审阅员-合成乙", {"KRI-04": {"warning": 2, "action": 4}})
    rolled = client.post("/api/ctq/active/rollback", json={
        "operator": "审阅员-合成丙",
        "reason": "质量会议撤回第二版",
        "studyCode": "SYN-FICTION-MIST-001",
    })
    assert rolled.status_code == 200, rolled.text
    assert rolled.json()["rolledBackVersionId"] == second["version"]["versionId"]
    before = _freeze()
    monkeypatch.setattr("src.ctq.service._save", lambda: (_ for _ in ()).throw(AssertionError("saved")))

    for version_id in ("MP-0002", "MP-0001"):
        exported = client.get(f"/api/ctq/versions/{version_id}/export?format=json")
        assert exported.status_code == 200, exported.text
        assert exported.headers["content-type"].startswith("application/json")
        body = exported.json()
        markdown_file = client.get(f"/api/ctq/versions/{version_id}/export?format=markdown")
        assert markdown_file.status_code == 200
        assert markdown_file.headers["content-type"].startswith("text/markdown")
        assert markdown_file.text == body["markdown"]
        assert body["markdown"] == render_ctq_archive_markdown(body)
        event = next(item for item in body["approvalEvents"] if item["type"] == "rollback")
        assert event["reason"] == "质量会议撤回第二版"
        assert event["fromVersionId"] == "MP-0002"
        assert event["toVersionId"] == "MP-0001"
        assert event["studyCode"] == "SYN-FICTION-MIST-001"
        for key in ("reason", "fromVersionId", "toVersionId", "studyCode", "sourceHash"):
            assert f"{key} {event[key]}" in body["markdown"]
        assert "质量会议撤回第二版" in markdown_file.text
    assert client.get("/api/ctq/versions/MP-0002/export").json()["status"] == "rolled_back"
    assert client.get("/api/ctq/versions/MP-0001/export").json()["lineageRole"] == "current"
    _same_freeze(before)

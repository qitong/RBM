import copy
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import reload_store, reset_store, store_path
from src.ctq.version_preview import BLOCKING_LABEL, _format_js_number

FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
MIST_PROTOCOL = FIXTURE.read_text(encoding="utf-8")

SD_PROTOCOL = """研究编号：SYN-FICTION-SD-001
研究名称：虚构木槿茶饮用记录完整性演练（非真实临床试验）
版本：0.0-synth-sd

关键数据｜CD-01｜安全性报告｜虚构不适记录时限｜须在获知后 24 小时内录入虚构系统
CtQ｜CP-01｜SAFETY｜虚构安全性上报及时性｜CD-01｜逾期录入记为流程偏离
KRI｜KRI-02｜CP-01｜安全性报告偏离 Z 分数｜中心月度虚构偏离标准化得分｜建议预警 2｜建议行动 3｜SD｜SAFETY REPORTING
"""

MULTI_RULE_MIST_PROTOCOL = """研究编号：SYN-FICTION-MIST-001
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
KRI｜KRI-02｜CP-03｜质疑逾期未答率｜中心每月逾期未答质疑数/总质疑数｜建议预警 10｜建议行动 20｜百分比｜OTHER
KRI｜KRI-03｜CP-04｜访视超窗率｜中心每月超窗访视例次/应访视例次｜建议预警 5｜建议行动 12｜百分比｜VISIT SCHEDULE
KRI｜KRI-04｜CP-05｜安全性报告偏离 Z 分数｜中心月度虚构安全性偏离标准化得分｜建议预警 2｜建议行动 3｜SD｜SAFETY REPORTING
QTL｜QTL-01｜全研究重要偏离比例｜重要偏离的虚构志愿者数/随机人数｜建议上限 6｜百分比
"""

client = TestClient(app)


@pytest.fixture(autouse=True)
def _clean_store(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "ctq-plan.json"))
    reset_store()
    yield
    reset_store()


def test_positive_1_mist_percent_rule_grade_migration_and_unit_preservation():
    res = client.post("/api/ctq/version-preview", json={"scenarioId": "mist-v1-to-v2"})
    assert res.status_code == 200
    body = res.json()

    assert body["ok"] is True
    assert body["isSynthetic"] is True
    assert body["dataSourceMode"] == "synthetic"
    assert body["readOnly"] is True
    assert body["autoApplied"] is False
    assert body["comparable"] is True
    assert body["studyId"] == "SYN-FICTION-MIST-001"
    assert body["baseVersion"]["versionId"] == "v-mist-1"
    assert body["targetVersion"]["versionId"] == "v-mist-2"
    assert len(body["ruleComparisons"]) == 4

    rules_by_id = {item["candidateId"]: item for item in body["ruleComparisons"]}
    assert list(rules_by_id.keys()) == ["KRI-01", "KRI-02", "KRI-03", "KRI-04"]

    # 1. KRI-01 / overdue_consent_rate (%)
    rule1 = rules_by_id["KRI-01"]
    assert rule1["metric"] == "overdue_consent_rate"
    assert rule1["unit"] == "%"
    assert rule1["baseBounds"] == {
        "warningThreshold": 4.0,
        "actionThreshold": 9.0,
        "unit": "%",
        "formattedWarning": "4%",
        "formattedAction": "9%",
    }
    assert rule1["targetBounds"] == {
        "warningThreshold": 1.0,
        "actionThreshold": 2.0,
        "unit": "%",
        "formattedWarning": "1%",
        "formattedAction": "2%",
    }
    sites1 = {item["siteId"]: item for item in rule1["siteImpacts"]}
    assert list(sites1.keys()) == ["SYN-SITE-01", "SYN-SITE-02", "SYN-SITE-03"]
    assert (sites1["SYN-SITE-01"]["formattedValue"], sites1["SYN-SITE-01"]["transitionLabel"], sites1["SYN-SITE-01"]["direction"]) == (
        "1.5%",
        "正常 -> 预警",
        "escalated",
    )
    assert (sites1["SYN-SITE-02"]["formattedValue"], sites1["SYN-SITE-02"]["transitionLabel"], sites1["SYN-SITE-02"]["direction"]) == (
        "4.0%",
        "预警 -> 行动",
        "escalated",
    )
    assert (sites1["SYN-SITE-03"]["formattedValue"], sites1["SYN-SITE-03"]["transitionLabel"], sites1["SYN-SITE-03"]["direction"]) == (
        "9.0%",
        "行动 -> 行动",
        "unchanged",
    )

    # 2. KRI-02 / query_overdue_pct (%)
    rule2 = rules_by_id["KRI-02"]
    assert rule2["metric"] == "query_overdue_pct"
    assert rule2["title"] == "质疑逾期未答率"
    assert rule2["unit"] == "%"
    assert (rule2["baseBounds"]["formattedWarning"], rule2["baseBounds"]["formattedAction"]) == ("10%", "20%")
    assert (rule2["targetBounds"]["formattedWarning"], rule2["targetBounds"]["formattedAction"]) == ("8%", "15%")
    sites2 = {item["siteId"]: item for item in rule2["siteImpacts"]}
    assert (sites2["SYN-SITE-01"]["formattedValue"], sites2["SYN-SITE-01"]["transitionLabel"], sites2["SYN-SITE-01"]["direction"]) == (
        "8.0%",
        "正常 -> 预警",
        "escalated",
    )
    assert (sites2["SYN-SITE-02"]["formattedValue"], sites2["SYN-SITE-02"]["transitionLabel"], sites2["SYN-SITE-02"]["direction"]) == (
        "15.0%",
        "预警 -> 行动",
        "escalated",
    )
    assert (sites2["SYN-SITE-03"]["formattedValue"], sites2["SYN-SITE-03"]["transitionLabel"], sites2["SYN-SITE-03"]["direction"]) == (
        "5.0%",
        "正常 -> 正常",
        "unchanged",
    )

    # 3. KRI-03 / visit_out_of_window_pct (%) — relaxation / deescalation
    rule3 = rules_by_id["KRI-03"]
    assert rule3["metric"] == "visit_out_of_window_pct"
    assert rule3["title"] == "访视超窗率"
    assert rule3["unit"] == "%"
    assert (rule3["baseBounds"]["formattedWarning"], rule3["baseBounds"]["formattedAction"]) == ("5%", "12%")
    assert (rule3["targetBounds"]["formattedWarning"], rule3["targetBounds"]["formattedAction"]) == ("6%", "15%")
    sites3 = {item["siteId"]: item for item in rule3["siteImpacts"]}
    assert (sites3["SYN-SITE-01"]["formattedValue"], sites3["SYN-SITE-01"]["transitionLabel"], sites3["SYN-SITE-01"]["direction"]) == (
        "5.0%",
        "预警 -> 正常",
        "deescalated",
    )
    assert (sites3["SYN-SITE-02"]["formattedValue"], sites3["SYN-SITE-02"]["transitionLabel"], sites3["SYN-SITE-02"]["direction"]) == (
        "12.0%",
        "行动 -> 预警",
        "deescalated",
    )
    assert (sites3["SYN-SITE-03"]["formattedValue"], sites3["SYN-SITE-03"]["transitionLabel"], sites3["SYN-SITE-03"]["direction"]) == (
        "15.0%",
        "行动 -> 行动",
        "unchanged",
    )

    # 4. KRI-04 / safety_reporting_zscore (SD) — coexisting on the exact same preview screen
    rule4 = rules_by_id["KRI-04"]
    assert rule4["metric"] == "safety_reporting_zscore"
    assert rule4["unit"] == "SD"
    assert (rule4["baseBounds"]["formattedWarning"], rule4["baseBounds"]["formattedAction"]) == ("2 SD", "3 SD")
    assert (rule4["targetBounds"]["formattedWarning"], rule4["targetBounds"]["formattedAction"]) == ("1.5 SD", "2.5 SD")
    sites4 = {item["siteId"]: item for item in rule4["siteImpacts"]}
    assert (sites4["SYN-SITE-01"]["formattedValue"], sites4["SYN-SITE-01"]["transitionLabel"], sites4["SYN-SITE-01"]["direction"]) == (
        "1.6 SD",
        "正常 -> 预警",
        "escalated",
    )
    assert (sites4["SYN-SITE-02"]["formattedValue"], sites4["SYN-SITE-02"]["transitionLabel"], sites4["SYN-SITE-02"]["direction"]) == (
        "-2.5 SD",
        "预警 -> 行动",
        "escalated",
    )
    assert (sites4["SYN-SITE-03"]["formattedValue"], sites4["SYN-SITE-03"]["transitionLabel"], sites4["SYN-SITE-03"]["direction"]) == (
        "3.0 SD",
        "行动 -> 行动",
        "unchanged",
    )

    assert body["overallSummary"] == {
        "totalRules": 4,
        "totalSiteEvaluations": 12,
        "changedEvaluations": 8,
        "escalatedEvaluations": 6,
        "deescalatedEvaluations": 2,
        "unchangedEvaluations": 4,
    }


def test_positive_1b_live_draft_and_rollback_multi_rule_preview_for_3_percent_and_sd_rules():
    d1 = client.post("/api/ctq/extract", json={"protocolText": MULTI_RULE_MIST_PROTOCOL}).json()
    base_decisions = [
        {"candidateId": "KRI-01", "accept": True, "warningThreshold": 4.0, "actionThreshold": 9.0, "monitoringMethod": "CENTRAL_REVIEW"},
        {"candidateId": "KRI-02", "accept": True, "warningThreshold": 10.0, "actionThreshold": 20.0, "monitoringMethod": "CENTRAL_REVIEW"},
        {"candidateId": "KRI-03", "accept": True, "warningThreshold": 5.0, "actionThreshold": 12.0, "monitoringMethod": "CENTRAL_REVIEW"},
        {"candidateId": "KRI-04", "accept": True, "warningThreshold": 2.0, "actionThreshold": 3.0, "monitoringMethod": "SDV"},
    ]
    approved1 = client.post(
        f"/api/ctq/drafts/{d1['draftId']}/approve",
        json={"operator": "质量负责人-合成甲", "decisions": base_decisions},
    )
    assert approved1.status_code == 200

    d2 = client.post("/api/ctq/extract", json={"protocolText": MULTI_RULE_MIST_PROTOCOL}).json()
    target_decisions = [
        {"candidateId": "KRI-01", "accept": True, "warningThreshold": 1.0, "actionThreshold": 2.0},
        {"candidateId": "KRI-02", "accept": True, "warningThreshold": 8.0, "actionThreshold": 15.0},
        {"candidateId": "KRI-03", "accept": True, "warningThreshold": 6.0, "actionThreshold": 15.0},
        {"candidateId": "KRI-04", "accept": True, "warningThreshold": 1.5, "actionThreshold": 2.5},
    ]
    pre_approve = client.post(
        "/api/ctq/version-preview",
        json={
            "mode": "draft",
            "baseVersionId": "MP-0001",
            "targetDraftId": d2["draftId"],
            "draftDecisions": target_decisions,
        },
    )
    assert pre_approve.status_code == 200
    pre_body = pre_approve.json()
    assert [(r["candidateId"], r["metric"], r["unit"]) for r in pre_body["ruleComparisons"]] == [
        ("KRI-01", "overdue_consent_rate", "%"),
        ("KRI-02", "query_overdue_pct", "%"),
        ("KRI-03", "visit_out_of_window_pct", "%"),
        ("KRI-04", "sd_safety_reporting", "SD"),
    ]
    assert pre_body["overallSummary"]["changedEvaluations"] == 8

    # Approve MP-0002 and preview rollback MP-0002 -> MP-0001
    approved2 = client.post(
        f"/api/ctq/drafts/{d2['draftId']}/approve",
        json={
            "operator": "质量负责人-合成甲",
            "decisions": [
                {**item, "monitoringMethod": "CENTRAL_REVIEW"} for item in target_decisions
            ],
        },
    )
    assert approved2.status_code == 200

    pre_rollback = client.post(
        "/api/ctq/version-preview",
        json={"mode": "rollback", "baseVersionId": "MP-0002", "targetVersionId": "MP-0001"},
    )
    assert pre_rollback.status_code == 200
    rb_body = pre_rollback.json()
    assert rb_body["overallSummary"] == {
        "totalRules": 4,
        "totalSiteEvaluations": 12,
        "changedEvaluations": 8,
        "escalatedEvaluations": 2,
        "deescalatedEvaluations": 6,
        "unchangedEvaluations": 4,
    }


def test_positive_2_sd_rule_pre_approve_and_pre_rollback_preview_without_extra_percent_rules():
    scenarios = client.get("/api/ctq/version-preview/scenarios")
    assert scenarios.status_code == 200
    scenario_ids = [item["scenarioId"] for item in scenarios.json()["scenarios"]]
    assert scenario_ids == ["mist-v1-to-v2", "sd-v1-to-v2"]

    draft1 = client.post("/api/ctq/extract", json={"protocolText": SD_PROTOCOL}).json()
    approved1 = client.post(
        f"/api/ctq/drafts/{draft1['draftId']}/approve",
        json={
            "operator": "质量负责人-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-02",
                    "accept": True,
                    "warningThreshold": 2.0,
                    "actionThreshold": 3.0,
                    "monitoringMethod": "CENTRAL_REVIEW",
                }
            ],
        },
    )
    assert approved1.status_code == 200

    draft2 = client.post("/api/ctq/extract", json={"protocolText": SD_PROTOCOL}).json()
    pre_approve = client.post(
        "/api/ctq/version-preview",
        json={
            "baseVersionId": "MP-0001",
            "targetDraftId": draft2["draftId"],
            "draftDecisions": [
                {
                    "candidateId": "KRI-02",
                    "accept": True,
                    "warningThreshold": 1.5,
                    "actionThreshold": 2.5,
                }
            ],
        },
    )
    assert pre_approve.status_code == 200
    pre_body = pre_approve.json()
    assert pre_body["studyId"] == "SYN-FICTION-SD-001"
    sd_rule = pre_body["ruleComparisons"][0]
    assert sd_rule["unit"] == "SD"
    assert sd_rule["baseBounds"]["formattedWarning"] == "2 SD"
    assert sd_rule["baseBounds"]["formattedAction"] == "3 SD"
    assert sd_rule["targetBounds"]["formattedWarning"] == "1.5 SD"
    assert sd_rule["targetBounds"]["formattedAction"] == "2.5 SD"

    transitions = {item["siteId"]: item["transitionLabel"] for item in sd_rule["siteImpacts"]}
    assert transitions == {
        "SYN-SITE-SD-01": "正常 -> 预警",
        "SYN-SITE-SD-02": "预警 -> 行动",
        "SYN-SITE-SD-03": "行动 -> 行动",
    }
    assert all(item["unit"] == "SD" and item["formattedValue"].endswith(" SD") for item in sd_rule["siteImpacts"])

    # Approve MP-0002, then preview rollback MP-0002 -> MP-0001 before actually rolling back
    approved2 = client.post(
        f"/api/ctq/drafts/{draft2['draftId']}/approve",
        json={
            "operator": "质量负责人-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-02",
                    "accept": True,
                    "warningThreshold": 1.5,
                    "actionThreshold": 2.5,
                    "monitoringMethod": "CENTRAL_REVIEW",
                }
            ],
        },
    )
    assert approved2.status_code == 200

    pre_rollback = client.post(
        "/api/ctq/version-preview",
        json={
            "baseVersionId": "MP-0002",
            "targetVersionId": "MP-0001",
        },
    )
    assert pre_rollback.status_code == 200
    rb_rule = pre_rollback.json()["ruleComparisons"][0]
    assert rb_rule["unit"] == "SD"
    rb_transitions = {item["siteId"]: (item["transitionLabel"], item["direction"]) for item in rb_rule["siteImpacts"]}
    assert rb_transitions == {
        "SYN-SITE-SD-01": ("预警 -> 正常", "deescalated"),
        "SYN-SITE-SD-02": ("行动 -> 预警", "deescalated"),
        "SYN-SITE-SD-03": ("行动 -> 行动", "unchanged"),
    }


@pytest.mark.parametrize(
    "bad_case,override",
    [
        (
            "missing_target_unit",
            lambda base: _set_target_rule(base, unit=None),
        ),
        (
            "blank_target_unit",
            lambda base: _set_target_rule(base, unit="   "),
        ),
        (
            "missing_observation_unit",
            lambda base: _set_obs(base, unit=""),
        ),
        (
            "sd_mixed_into_overdue_consent_rate",
            lambda base: _set_target_rule(base, unit="SD"),
        ),
        (
            "percent_mixed_into_sd_or_second_percent_rule",
            lambda base: {
                "baseVersion": {
                    "versionId": "v-bad-1",
                    "studyId": "SYN-FICTION-MIST-001",
                    "rules": [
                        {
                            "candidateId": "KRI-02",
                            "metric": "second_percent_kri",
                            "rbmCategoryId": "SAFETY REPORTING",
                            "warningThreshold": 2,
                            "actionThreshold": 5,
                            "unit": "%",
                        }
                    ],
                },
                "targetVersion": {
                    "versionId": "v-bad-2",
                    "studyId": "SYN-FICTION-MIST-001",
                    "rules": [
                        {
                            "candidateId": "KRI-02",
                            "metric": "second_percent_kri",
                            "rbmCategoryId": "SAFETY REPORTING",
                            "warningThreshold": 1,
                            "actionThreshold": 3,
                            "unit": "%",
                        }
                    ],
                },
                "observations": [
                    {"siteId": "SYN-SITE-01", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-02", "value": 2.0, "unit": "%"}
                ],
            },
        ),
        (
            "version_study_mismatch",
            lambda base: {**base, "targetVersion": {**base["targetVersion"], "studyId": "SYN-OTHER-STUDY-001"}},
        ),
        (
            "observation_study_mismatch",
            lambda base: _set_obs(base, studyId="SYN-OTHER-STUDY-001"),
        ),
        (
            "non_synthetic_study_id",
            lambda base: {
                **base,
                "baseVersion": {**base["baseVersion"], "studyId": "REAL-TRIAL-001"},
                "targetVersion": {**base["targetVersion"], "studyId": "REAL-TRIAL-001"},
            },
        ),
        (
            "non_synthetic_site_id",
            lambda base: _set_obs(base, siteId="SITE-REAL-01"),
        ),
        (
            "warning_ge_action_bounds",
            lambda base: _set_target_rule(base, warningThreshold=5.0, actionThreshold=3.0),
        ),
    ],
)
def test_negative_1_fail_closed_on_unit_or_study_mismatch(bad_case, override):
    valid_payload = {
        "baseVersion": {
            "versionId": "v-mist-1",
            "studyId": "SYN-FICTION-MIST-001",
            "rules": [
                {
                    "candidateId": "KRI-01",
                    "metric": "overdue_consent_rate",
                    "rbmCategoryId": "INFORMED CONSENT",
                    "warningThreshold": 4.0,
                    "actionThreshold": 9.0,
                    "unit": "%",
                }
            ],
        },
        "targetVersion": {
            "versionId": "v-mist-2",
            "studyId": "SYN-FICTION-MIST-001",
            "rules": [
                {
                    "candidateId": "KRI-01",
                    "metric": "overdue_consent_rate",
                    "rbmCategoryId": "INFORMED CONSENT",
                    "warningThreshold": 1.0,
                    "actionThreshold": 2.0,
                    "unit": "%",
                }
            ],
        },
        "observations": [
            {
                "siteId": "SYN-SITE-01",
                "studyId": "SYN-FICTION-MIST-001",
                "candidateId": "KRI-01",
                "value": 1.5,
                "unit": "%",
            }
        ],
    }
    payload = override(copy.deepcopy(valid_payload))
    res = client.post("/api/ctq/version-preview", json=payload)
    assert res.status_code == 422, bad_case
    body = res.json()
    assert body["ok"] is False
    assert body["comparable"] is False
    assert body["readOnly"] is True
    assert body["autoApplied"] is False
    assert body["blockingLabel"] == BLOCKING_LABEL
    assert BLOCKING_LABEL in body["message"]
    assert "ruleComparisons" not in body


def test_negative_2_preview_causes_zero_mutation_to_ctq_store_and_rbqm_state():
    draft1 = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()
    client.post(
        f"/api/ctq/drafts/{draft1['draftId']}/approve",
        json={
            "operator": "审阅员-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 4.0,
                    "actionThreshold": 9.0,
                    "monitoringMethod": "CENTRAL_REVIEW",
                }
            ],
        },
    )
    draft2 = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()

    active_before = client.get("/api/ctq/active").json()
    versions_before = client.get("/api/ctq/versions").json()
    disk_before = store_path().read_bytes()
    rbqm_thresholds_before = client.get("/api/rbqm/thresholds").json()
    rbqm_risks_before = client.get("/api/rbqm/risks").json()

    # Run built-in previews, live draft preview, and fail-closed requests
    assert client.post("/api/ctq/version-preview", json={"scenarioId": "mist-v1-to-v2"}).status_code == 200
    assert client.post("/api/ctq/version-preview", json={"scenarioId": "sd-v1-to-v2"}).status_code == 200
    assert (
        client.post(
            "/api/ctq/version-preview",
            json={
                "baseVersionId": "MP-0001",
                "targetDraftId": draft2["draftId"],
                "draftDecisions": [
                    {
                        "candidateId": "KRI-01",
                        "accept": True,
                        "warningThreshold": 1.0,
                        "actionThreshold": 2.0,
                    }
                ],
            },
        ).status_code
        == 200
    )
    assert (
        client.post(
            "/api/ctq/version-preview",
            json={
                "baseVersionId": "MP-0001",
                "targetDraftId": draft2["draftId"],
                "draftDecisions": [
                    {
                        "candidateId": "KRI-01",
                        "accept": True,
                        "warningThreshold": 1.0,
                        "actionThreshold": 2.0,
                        "unit": "SD",
                    }
                ],
            },
        ).status_code
        == 422
    )

    assert client.get("/api/ctq/active").json() == active_before
    assert client.get("/api/ctq/versions").json() == versions_before
    assert store_path().read_bytes() == disk_before
    assert client.get("/api/rbqm/thresholds").json() == rbqm_thresholds_before
    assert client.get("/api/rbqm/risks").json() == rbqm_risks_before


def _set_target_rule(payload: dict, **updates) -> dict:
    payload["targetVersion"]["rules"][0].update(updates)
    return payload


def _set_obs(payload: dict, **updates) -> dict:
    payload["observations"][0].update(updates)
    return payload


def test_blocker_1_unaccepted_or_empty_draft_decisions_fail_closed_422():
    draft1 = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()
    approved1 = client.post(
        f"/api/ctq/drafts/{draft1['draftId']}/approve",
        json={
            "operator": "审阅员-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 4.0,
                    "actionThreshold": 9.0,
                    "monitoringMethod": "CENTRAL_REVIEW",
                }
            ],
        },
    )
    assert approved1.status_code == 200

    draft2 = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()

    # All accept=False, empty list, omitted draftDecisions, non-boolean accept, unknown candidateId, duplicate candidateId
    for case_name, bad_decisions in [
        (
            "all_accept_false",
            [
                {
                    "candidateId": "KRI-01",
                    "accept": False,
                    "warningThreshold": 1.0,
                    "actionThreshold": 2.0,
                }
            ],
        ),
        ("empty_decisions_list", []),
        ("omitted_decisions_none", None),
        (
            "non_boolean_accept_int",
            [
                {
                    "candidateId": "KRI-01",
                    "accept": 1,
                    "warningThreshold": 1.0,
                    "actionThreshold": 2.0,
                }
            ],
        ),
        (
            "unknown_candidate_id",
            [
                {
                    "candidateId": "KRI-99",
                    "accept": True,
                    "warningThreshold": 1.0,
                    "actionThreshold": 2.0,
                }
            ],
        ),
        (
            "duplicate_candidate_id",
            [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 1.0,
                    "actionThreshold": 2.0,
                },
                {
                    "candidateId": "KRI-01",
                    "accept": False,
                    "warningThreshold": 1.0,
                    "actionThreshold": 2.0,
                },
            ],
        ),
    ]:
        req_body = {
            "baseVersionId": "MP-0001",
            "targetDraftId": draft2["draftId"],
        }
        if bad_decisions is not None:
            req_body["draftDecisions"] = bad_decisions
        res = client.post("/api/ctq/version-preview", json=req_body)
        assert res.status_code == 422, case_name
        body = res.json()
        assert body["ok"] is False
        assert body["comparable"] is False
        assert body["blockingLabel"] == BLOCKING_LABEL
        assert BLOCKING_LABEL in body["message"]
        assert "ruleComparisons" not in body


def test_blocker_1_partial_unaccepted_kri_does_not_fallback_to_suggested_bounds():
    two_kri_sd_protocol = """研究编号：SYN-FICTION-SD-002
研究名称：虚构双指标茶饮记录演练（非真实临床试验）
版本：0.0-synth-sd2

关键数据｜CD-01｜安全性报告｜虚构不适记录时限｜须在获知后 24 小时内录入虚构系统
关键数据｜CD-02｜访视计划｜虚构访视窗记录｜须在计划窗内完成虚构记录
CtQ｜CP-01｜SAFETY｜虚构安全性上报及时性｜CD-01｜逾期录入记为流程偏离
CtQ｜CP-02｜VISIT｜虚构访视依从性｜CD-02｜超窗记为访视偏离
KRI｜KRI-02｜CP-01｜安全性报告偏离 Z 分数｜中心月度虚构偏离标准化得分｜建议预警 2｜建议行动 3｜SD｜SAFETY REPORTING
KRI｜KRI-03｜CP-02｜访视超窗偏离 Z 分数｜中心月度虚构超窗标准化得分｜建议预警 2｜建议行动 3｜SD｜VISIT SCHEDULE
"""
    d1 = client.post("/api/ctq/extract", json={"protocolText": two_kri_sd_protocol}).json()
    r1 = client.post(
        f"/api/ctq/drafts/{d1['draftId']}/approve",
        json={
            "operator": "质量负责人-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-02",
                    "accept": True,
                    "warningThreshold": 2.0,
                    "actionThreshold": 3.0,
                    "monitoringMethod": "CENTRAL_REVIEW",
                },
                {
                    "candidateId": "KRI-03",
                    "accept": True,
                    "warningThreshold": 2.0,
                    "actionThreshold": 3.0,
                    "monitoringMethod": "CENTRAL_REVIEW",
                },
            ],
        },
    )
    assert r1.status_code == 200

    d2 = client.post("/api/ctq/extract", json={"protocolText": two_kri_sd_protocol}).json()
    # Uncheck KRI-03 (accept=False): must NOT silently substitute KRI-03's suggested bounds!
    res = client.post(
        "/api/ctq/version-preview",
        json={
            "baseVersionId": "MP-0001",
            "targetDraftId": d2["draftId"],
            "draftDecisions": [
                {
                    "candidateId": "KRI-02",
                    "accept": True,
                    "warningThreshold": 1.5,
                    "actionThreshold": 2.5,
                },
                {
                    "candidateId": "KRI-03",
                    "accept": False,
                    "warningThreshold": 1.5,
                    "actionThreshold": 2.5,
                },
            ],
        },
    )
    assert res.status_code == 422
    assert res.json()["code"] == "RULE_SET_MISMATCH"
    assert BLOCKING_LABEL in res.json()["message"]


def test_blocker_2_forged_client_decision_unit_cannot_override_server_draft_candidate_unit():
    base_draft = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()
    approved = client.post(
        f"/api/ctq/drafts/{base_draft['draftId']}/approve",
        json={
            "operator": "审阅员-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 4.0,
                    "actionThreshold": 9.0,
                    "monitoringMethod": "CENTRAL_REVIEW",
                }
            ],
        },
    )
    assert approved.status_code == 200

    # Case A: Server extracted draft has KRI-01 unit == "SD"
    mist_with_sd_kri = MIST_PROTOCOL.replace(
        "建议预警 4｜建议行动 9｜百分比｜INFORMED CONSENT",
        "建议预警 1｜建议行动 2｜SD｜INFORMED CONSENT",
    )
    sd_draft = client.post("/api/ctq/extract", json={"protocolText": mist_with_sd_kri}).json()
    assert sd_draft["ok"] is True

    forged_on_sd = client.post(
        "/api/ctq/version-preview",
        json={
            "baseVersionId": "MP-0001",
            "targetDraftId": sd_draft["draftId"],
            "draftDecisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "unit": "%",
                    "warningThreshold": 1,
                    "actionThreshold": 2,
                }
            ],
        },
    )
    assert forged_on_sd.status_code == 422
    assert BLOCKING_LABEL in forged_on_sd.json()["message"]

    # Case B: Server extracted draft has KRI-01 with missing/empty unit ""
    mist_with_missing_unit = MIST_PROTOCOL.replace(
        "建议预警 4｜建议行动 9｜百分比｜INFORMED CONSENT",
        "建议预警 1｜建议行动 2｜｜INFORMED CONSENT",
    )
    missing_unit_draft = client.post("/api/ctq/extract", json={"protocolText": mist_with_missing_unit}).json()
    assert missing_unit_draft["ok"] is True

    forged_on_missing = client.post(
        "/api/ctq/version-preview",
        json={
            "baseVersionId": "MP-0001",
            "targetDraftId": missing_unit_draft["draftId"],
            "draftDecisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "unit": "%",
                    "warningThreshold": 1,
                    "actionThreshold": 2,
                }
            ],
        },
    )
    assert forged_on_missing.status_code == 422
    assert BLOCKING_LABEL in forged_on_missing.json()["message"]


def test_blocker_3_rollback_preview_strictly_limited_to_active_previous_version_id():
    bounds_seq = [(2.5, 3.5), (2.0, 3.0), (1.5, 2.5)]
    for warn_val, act_val in bounds_seq:
        draft = client.post("/api/ctq/extract", json={"protocolText": SD_PROTOCOL}).json()
        res = client.post(
            f"/api/ctq/drafts/{draft['draftId']}/approve",
            json={
                "operator": "质量负责人-合成甲",
                "decisions": [
                    {
                        "candidateId": "KRI-02",
                        "accept": True,
                        "warningThreshold": warn_val,
                        "actionThreshold": act_val,
                        "monitoringMethod": "CENTRAL_REVIEW",
                    }
                ],
            },
        )
        assert res.status_code == 200

    active = client.get("/api/ctq/active").json()["active"]
    assert active["versionId"] == "MP-0003"
    assert active["previousVersionId"] == "MP-0002"

    # Direct predecessor MP-0003 -> MP-0002 succeeds
    ok_rollback = client.post(
        "/api/ctq/version-preview",
        json={
            "mode": "rollback",
            "baseVersionId": "MP-0003",
            "targetVersionId": "MP-0002",
        },
    )
    assert ok_rollback.status_code == 200
    assert ok_rollback.json()["baseVersion"]["versionId"] == "MP-0003"
    assert ok_rollback.json()["targetVersion"]["versionId"] == "MP-0002"

    # Unreachable skip-level rollback MP-0003 -> MP-0001 must fail closed 422 (with or without explicit mode)
    for bad_payload in [
        {"mode": "rollback", "baseVersionId": "MP-0003", "targetVersionId": "MP-0001"},
        {"baseVersionId": "MP-0003", "targetVersionId": "MP-0001"},
        {"mode": "rollback", "baseVersionId": "MP-0002", "targetVersionId": "MP-0001"},
    ]:
        rejected = client.post("/api/ctq/version-preview", json=bad_payload)
        assert rejected.status_code == 422, bad_payload
        body = rejected.json()
        assert body["ok"] is False
        assert body["comparable"] is False
        assert BLOCKING_LABEL in body["message"]


def test_round2_blocker_1_mode_spoofing_and_rollback_reachability_matrix_100_percent_422():
    """Adversarial matrix covering MP-0003 -> MP-0001 across all modes, mixed params, no predecessor, and cross-study predecessor."""
    # 0. When no active plan exists yet, draft and rollback requests must fail closed 422
    early_draft = client.post("/api/ctq/extract", json={"protocolText": SD_PROTOCOL}).json()
    for no_active_payload in [
        {
            "mode": "draft",
            "targetDraftId": early_draft["draftId"],
            "draftDecisions": [
                {"candidateId": "KRI-02", "accept": True, "warningThreshold": 1.5, "actionThreshold": 2.5}
            ],
        },
        {"mode": "rollback", "targetVersionId": "MP-0001"},
    ]:
        res = client.post("/api/ctq/version-preview", json=no_active_payload)
        assert res.status_code == 422, no_active_payload
        assert BLOCKING_LABEL in res.json()["message"]

    # 1. Single approved version MP-0001 (previousVersionId is None) -> no predecessor, all modes 422
    r1 = client.post(
        f"/api/ctq/drafts/{early_draft['draftId']}/approve",
        json={
            "operator": "质量负责人-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-02",
                    "accept": True,
                    "warningThreshold": 2.5,
                    "actionThreshold": 3.5,
                    "monitoringMethod": "CENTRAL_REVIEW",
                }
            ],
        },
    )
    assert r1.status_code == 200
    for no_pred_payload in [
        {"mode": "rollback", "baseVersionId": "MP-0001", "targetVersionId": "MP-0001"},
        {"mode": None, "baseVersionId": "MP-0001", "targetVersionId": "MP-0001"},
        {"mode": "inline", "baseVersionId": "MP-0001", "targetVersionId": "MP-0001"},
        {"mode": "scenario", "baseVersionId": "MP-0001", "targetVersionId": "MP-0001"},
        {"mode": "draft", "baseVersionId": "MP-0001", "targetVersionId": "MP-0001"},
    ]:
        res = client.post("/api/ctq/version-preview", json=no_pred_payload)
        assert res.status_code == 422, no_pred_payload
        assert BLOCKING_LABEL in res.json()["message"]

    # 2. Advance to MP-0002 -> MP-0003 (active = MP-0003, previousVersionId = MP-0002)
    for warn_val, act_val in [(2.0, 3.0), (1.5, 2.5)]:
        draft = client.post("/api/ctq/extract", json={"protocolText": SD_PROTOCOL}).json()
        res = client.post(
            f"/api/ctq/drafts/{draft['draftId']}/approve",
            json={
                "operator": "质量负责人-合成甲",
                "decisions": [
                    {
                        "candidateId": "KRI-02",
                        "accept": True,
                        "warningThreshold": warn_val,
                        "actionThreshold": act_val,
                        "monitoringMethod": "CENTRAL_REVIEW",
                    }
                ],
            },
        )
        assert res.status_code == 200

    pending_draft = client.post("/api/ctq/extract", json={"protocolText": SD_PROTOCOL}).json()
    inline_v1 = {
        "versionId": "v-inline-1",
        "studyId": "SYN-FICTION-SD-001",
        "rules": [
            {
                "candidateId": "KRI-02",
                "rbmCategoryId": "SAFETY REPORTING",
                "warningThreshold": 2.0,
                "actionThreshold": 3.0,
                "unit": "SD",
            }
        ],
    }
    inline_v2 = {
        "versionId": "v-inline-2",
        "studyId": "SYN-FICTION-SD-001",
        "rules": [
            {
                "candidateId": "KRI-02",
                "rbmCategoryId": "SAFETY REPORTING",
                "warningThreshold": 1.5,
                "actionThreshold": 2.5,
                "unit": "SD",
            }
        ],
    }

    adversarial_cases = [
        # Skip-level MP-0003 -> MP-0001 disguised under every mode
        ("skip_mode_rollback", {"mode": "rollback", "baseVersionId": "MP-0003", "targetVersionId": "MP-0001"}),
        ("skip_mode_none_explicit", {"mode": None, "baseVersionId": "MP-0003", "targetVersionId": "MP-0001"}),
        ("skip_mode_omitted", {"baseVersionId": "MP-0003", "targetVersionId": "MP-0001"}),
        ("skip_mode_inline_spoof", {"mode": "inline", "baseVersionId": "MP-0003", "targetVersionId": "MP-0001"}),
        ("skip_mode_scenario_spoof", {"mode": "scenario", "baseVersionId": "MP-0003", "targetVersionId": "MP-0001"}),
        ("skip_mode_draft_spoof", {"mode": "draft", "baseVersionId": "MP-0003", "targetVersionId": "MP-0001"}),
        ("skip_no_base_vid", {"mode": "rollback", "targetVersionId": "MP-0001"}),
        ("self_target_mp3", {"mode": "rollback", "baseVersionId": "MP-0003", "targetVersionId": "MP-0003"}),
        ("superseded_base_mp2_to_mp1", {"mode": "rollback", "baseVersionId": "MP-0002", "targetVersionId": "MP-0001"}),
        ("superseded_base_mode_inline", {"mode": "inline", "baseVersionId": "MP-0002", "targetVersionId": "MP-0001"}),
        # Scenario mode mixed with forbidden parameters
        ("scenario_plus_target_vid", {"mode": "scenario", "scenarioId": "sd-v1-to-v2", "targetVersionId": "MP-0001"}),
        ("scenario_plus_base_vid", {"mode": "scenario", "scenarioId": "sd-v1-to-v2", "baseVersionId": "MP-0003"}),
        ("scenario_plus_base_inline", {"mode": "scenario", "scenarioId": "sd-v1-to-v2", "baseVersion": inline_v1}),
        ("scenario_plus_target_inline", {"mode": "scenario", "scenarioId": "sd-v1-to-v2", "targetVersion": inline_v2}),
        ("scenario_plus_draft_id", {"mode": "scenario", "scenarioId": "sd-v1-to-v2", "targetDraftId": pending_draft["draftId"]}),
        ("scenario_plus_draft_alias", {"mode": "scenario", "scenarioId": "sd-v1-to-v2", "draftId": pending_draft["draftId"]}),
        ("scenario_plus_decisions", {"mode": "scenario", "scenarioId": "sd-v1-to-v2", "draftDecisions": []}),
        ("scenario_missing_id", {"mode": "scenario"}),
        # Inline mode mixed with forbidden parameters or missing inline object
        ("inline_plus_target_vid", {"mode": "inline", "baseVersion": inline_v1, "targetVersion": inline_v2, "targetVersionId": "MP-0001"}),
        ("inline_plus_base_vid", {"mode": "inline", "baseVersion": inline_v1, "targetVersion": inline_v2, "baseVersionId": "MP-0003"}),
        ("inline_plus_scenario", {"mode": "inline", "baseVersion": inline_v1, "targetVersion": inline_v2, "scenarioId": "sd-v1-to-v2"}),
        ("inline_plus_draft_id", {"mode": "inline", "baseVersion": inline_v1, "targetVersion": inline_v2, "targetDraftId": pending_draft["draftId"]}),
        ("inline_only_base", {"mode": "inline", "baseVersion": inline_v1}),
        # Draft mode mixed with forbidden parameters or stale baseVersionId
        (
            "draft_stale_base_mp1",
            {
                "mode": "draft",
                "baseVersionId": "MP-0001",
                "targetDraftId": pending_draft["draftId"],
                "draftDecisions": [
                    {"candidateId": "KRI-02", "accept": True, "warningThreshold": 1.2, "actionThreshold": 2.2}
                ],
            },
        ),
        (
            "draft_plus_target_vid",
            {
                "mode": "draft",
                "baseVersionId": "MP-0003",
                "targetDraftId": pending_draft["draftId"],
                "targetVersionId": "MP-0002",
                "draftDecisions": [
                    {"candidateId": "KRI-02", "accept": True, "warningThreshold": 1.2, "actionThreshold": 2.2}
                ],
            },
        ),
        (
            "draft_plus_inline_base",
            {
                "mode": "draft",
                "baseVersion": inline_v1,
                "targetDraftId": pending_draft["draftId"],
                "draftDecisions": [
                    {"candidateId": "KRI-02", "accept": True, "warningThreshold": 1.2, "actionThreshold": 2.2}
                ],
            },
        ),
        (
            "draft_plus_scenario",
            {
                "mode": "draft",
                "baseVersionId": "MP-0003",
                "scenarioId": "sd-v1-to-v2",
                "targetDraftId": pending_draft["draftId"],
                "draftDecisions": [
                    {"candidateId": "KRI-02", "accept": True, "warningThreshold": 1.2, "actionThreshold": 2.2}
                ],
            },
        ),
        # Rollback mode mixed with forbidden parameters
        ("rollback_plus_scenario", {"mode": "rollback", "baseVersionId": "MP-0003", "targetVersionId": "MP-0002", "scenarioId": "sd-v1-to-v2"}),
        ("rollback_plus_inline", {"mode": "rollback", "baseVersionId": "MP-0003", "targetVersionId": "MP-0002", "baseVersion": inline_v1}),
        ("rollback_plus_draft", {"mode": "rollback", "baseVersionId": "MP-0003", "targetVersionId": "MP-0002", "targetDraftId": pending_draft["draftId"]}),
        ("unknown_top_level_key", {"mode": "scenario", "scenarioId": "sd-v1-to-v2", "unexpectedKey": True}),
    ]

    for case_name, bad_payload in adversarial_cases:
        rejected = client.post("/api/ctq/version-preview", json=bad_payload)
        assert rejected.status_code == 422, case_name
        body = rejected.json()
        assert body["ok"] is False, case_name
        assert body["comparable"] is False, case_name
        assert body["blockingLabel"] == BLOCKING_LABEL, case_name
        assert BLOCKING_LABEL in body["message"], case_name

    # 3. Cross-study predecessor version in store must fail closed 422 with BLOCKING_LABEL
    mist_draft = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()
    mist_approved = client.post(
        f"/api/ctq/drafts/{mist_draft['draftId']}/approve",
        json={
            "operator": "审阅员-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 4.0,
                    "actionThreshold": 9.0,
                    "monitoringMethod": "CENTRAL_REVIEW",
                }
            ],
        },
    )
    assert mist_approved.status_code == 200
    mist_vid = mist_approved.json()["activeVersionId"]

    # Tamper on-disk store so MP-0003 (SYN-FICTION-SD-001) points previousVersionId to mist_vid (SYN-FICTION-MIST-001)
    disk_data = json.loads(store_path().read_text(encoding="utf-8"))
    disk_data["versions"]["MP-0003"]["previousVersionId"] = mist_vid
    disk_data["versions"][mist_vid]["status"] = "superseded"
    store_path().write_text(json.dumps(disk_data, ensure_ascii=False, indent=2), encoding="utf-8")
    reload_store()

    for cross_study_payload in [
        {"mode": "rollback", "baseVersionId": "MP-0003", "targetVersionId": mist_vid},
        {"baseVersionId": "MP-0003", "targetVersionId": mist_vid},
        {"mode": "rollback", "targetVersionId": mist_vid},
    ]:
        cross_res = client.post("/api/ctq/version-preview", json=cross_study_payload)
        assert cross_res.status_code == 422, cross_study_payload
        cross_body = cross_res.json()
        assert cross_body["ok"] is False
        assert cross_body["code"] == "STUDY_MISMATCH"
        assert cross_body["blockingLabel"] == BLOCKING_LABEL
        assert BLOCKING_LABEL in cross_body["message"]


def test_round2_blocker_2_ecmascript_isomorphic_number_formatting_and_high_precision_preview():
    """Verify _format_js_number matches ECMAScript String(Number(x)) identically and live draft/inline previews preserve full precision."""
    expected_pairs = [
        (0, "0"),
        (-0.0, "0"),
        (4, "4"),
        (4.0, "4"),
        (1.5, "1.5"),
        (0.1234567, "0.1234567"),
        (-0.1234567, "-0.1234567"),
        (2.3456789, "2.3456789"),
        (0.1234567890123456, "0.1234567890123456"),
        (1e-5, "0.00001"),
        (1e-6, "0.000001"),
        (1e-7, "1e-7"),
        (-1e-7, "-1e-7"),
        (1000000, "1000000"),
        (1e20, "100000000000000000000"),
        (1e21, "1e+21"),
        (-1e21, "-1e+21"),
    ]
    for raw_val, expected_str in expected_pairs:
        assert _format_js_number(raw_val) == expected_str, (raw_val, expected_str)

    # Real MIST (%) draft preview path with 0.1234567 / 2.3456789, 1e-5, 1e-7, 1000000
    base_draft = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()
    approved = client.post(
        f"/api/ctq/drafts/{base_draft['draftId']}/approve",
        json={
            "operator": "审阅员-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 4.0,
                    "actionThreshold": 9.0,
                    "monitoringMethod": "CENTRAL_REVIEW",
                }
            ],
        },
    )
    assert approved.status_code == 200

    next_draft = client.post("/api/ctq/extract", json={"protocolText": MIST_PROTOCOL}).json()
    res = client.post(
        "/api/ctq/version-preview",
        json={
            "mode": "draft",
            "baseVersionId": "MP-0001",
            "targetDraftId": next_draft["draftId"],
            "draftDecisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 0.1234567,
                    "actionThreshold": 2.3456789,
                }
            ],
            "observations": [
                {"siteId": "SYN-SITE-01", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-01", "value": 1e-7, "unit": "%"},
                {"siteId": "SYN-SITE-02", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-01", "value": 1e-5, "unit": "%"},
                {"siteId": "SYN-SITE-03", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-01", "value": 0.1234567, "unit": "%"},
                {"siteId": "SYN-SITE-04", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-01", "value": 100, "unit": "%"},
            ],
        },
    )
    assert res.status_code == 200
    rule = res.json()["ruleComparisons"][0]
    assert rule["targetBounds"]["formattedWarning"] == "0.1234567%"
    assert rule["targetBounds"]["formattedAction"] == "2.3456789%"
    site_formats = {item["siteId"]: item["formattedValue"] for item in rule["siteImpacts"]}
    assert site_formats == {
        "SYN-SITE-01": "1e-7%",
        "SYN-SITE-02": "0.00001%",
        "SYN-SITE-03": "0.1234567%",
        "SYN-SITE-04": "100.0%",
    }

    # Out-of-[0, 100] percentage observation (e.g. 1000000) must now fail closed 422
    out_of_range_pct = client.post(
        "/api/ctq/version-preview",
        json={
            "mode": "draft",
            "baseVersionId": "MP-0001",
            "targetDraftId": next_draft["draftId"],
            "draftDecisions": [
                {"candidateId": "KRI-01", "accept": True, "warningThreshold": 0.1234567, "actionThreshold": 2.3456789}
            ],
            "observations": [
                {"siteId": "SYN-SITE-01", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-01", "value": 1000000, "unit": "%"}
            ],
        },
    )
    assert out_of_range_pct.status_code == 422
    assert out_of_range_pct.json()["code"] == "INVALID_OBSERVATION_VALUE"

    # High-precision positive/negative SD bounds and observations
    sd_inline = client.post(
        "/api/ctq/version-preview",
        json={
            "mode": "inline",
            "baseVersion": {
                "versionId": "v-sd-prec-1",
                "studyId": "SYN-FICTION-SD-001",
                "rules": [
                    {
                        "candidateId": "KRI-02",
                        "rbmCategoryId": "SAFETY REPORTING",
                        "warningThreshold": 1e-5,
                        "actionThreshold": 1000000,
                        "unit": "SD",
                    }
                ],
            },
            "targetVersion": {
                "versionId": "v-sd-prec-2",
                "studyId": "SYN-FICTION-SD-001",
                "rules": [
                    {
                        "candidateId": "KRI-02",
                        "rbmCategoryId": "SAFETY REPORTING",
                        "warningThreshold": 1e-7,
                        "actionThreshold": 0.1234567,
                        "unit": "SD",
                    }
                ],
            },
            "observations": [
                {"siteId": "SYN-SITE-SD-01", "studyId": "SYN-FICTION-SD-001", "value": -0.1234567, "unit": "SD"},
                {"siteId": "SYN-SITE-SD-02", "studyId": "SYN-FICTION-SD-001", "value": -1e-7, "unit": "SD"},
                {"siteId": "SYN-SITE-SD-03", "studyId": "SYN-FICTION-SD-001", "value": 1e21, "unit": "SD"},
            ],
        },
    )
    assert sd_inline.status_code == 200
    sd_rule = sd_inline.json()["ruleComparisons"][0]
    assert sd_rule["baseBounds"]["formattedWarning"] == "0.00001 SD"
    assert sd_rule["baseBounds"]["formattedAction"] == "1000000 SD"
    assert sd_rule["targetBounds"]["formattedWarning"] == "1e-7 SD"
    assert sd_rule["targetBounds"]["formattedAction"] == "0.1234567 SD"
    assert {item["siteId"]: item["formattedValue"] for item in sd_rule["siteImpacts"]} == {
        "SYN-SITE-SD-01": "-0.1234567 SD",
        "SYN-SITE-SD-02": "-1e-7 SD",
        "SYN-SITE-SD-03": "1e+21 SD",
    }


def test_round3_nonblocking_oversized_400_digit_integers_fail_closed_422_without_store_mutation():
    """400-digit positive/negative JSON integers in observations, draftDecisions, or inline bounds fail closed with HTTP 422 (never 500)."""
    base_draft = client.post("/api/ctq/extract", json={"protocolText": SD_PROTOCOL}).json()
    approved = client.post(
        f"/api/ctq/drafts/{base_draft['draftId']}/approve",
        json={
            "operator": "质量负责人-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-02",
                    "accept": True,
                    "warningThreshold": 2.0,
                    "actionThreshold": 3.0,
                    "monitoringMethod": "CENTRAL_REVIEW",
                }
            ],
        },
    )
    assert approved.status_code == 200
    next_draft = client.post("/api/ctq/extract", json={"protocolText": SD_PROTOCOL}).json()

    active_before = client.get("/api/ctq/active").json()
    versions_before = client.get("/api/ctq/versions").json()
    disk_before = store_path().read_bytes()

    huge_pos = 10**400
    huge_neg = -(10**400)

    inline_base = {
        "versionId": "v-sd-base",
        "studyId": "SYN-FICTION-SD-001",
        "rules": [
            {
                "candidateId": "KRI-02",
                "rbmCategoryId": "SAFETY REPORTING",
                "warningThreshold": 2.0,
                "actionThreshold": 3.0,
                "unit": "SD",
            }
        ],
    }
    inline_target = {
        "versionId": "v-sd-target",
        "studyId": "SYN-FICTION-SD-001",
        "rules": [
            {
                "candidateId": "KRI-02",
                "rbmCategoryId": "SAFETY REPORTING",
                "warningThreshold": 1.5,
                "actionThreshold": 2.5,
                "unit": "SD",
            }
        ],
    }

    oversized_cases: list[tuple[str, dict, str]] = [
        (
            "obs_pos_10e400_scenario_mist",
            {
                "mode": "scenario",
                "scenarioId": "mist-v1-to-v2",
                "observations": [
                    {
                        "siteId": "SYN-SITE-01",
                        "studyId": "SYN-FICTION-MIST-001",
                        "candidateId": "KRI-01",
                        "value": huge_pos,
                        "unit": "%",
                    }
                ],
            },
            "INVALID_OBSERVATION_VALUE",
        ),
        (
            "obs_neg_10e400_scenario_mist",
            {
                "mode": "scenario",
                "scenarioId": "mist-v1-to-v2",
                "observations": [
                    {
                        "siteId": "SYN-SITE-01",
                        "studyId": "SYN-FICTION-MIST-001",
                        "candidateId": "KRI-01",
                        "value": huge_neg,
                        "unit": "%",
                    }
                ],
            },
            "INVALID_OBSERVATION_VALUE",
        ),
        (
            "obs_pos_10e400_sd_inline",
            {
                "mode": "inline",
                "baseVersion": inline_base,
                "targetVersion": inline_target,
                "observations": [
                    {"siteId": "SYN-SITE-SD-01", "studyId": "SYN-FICTION-SD-001", "value": huge_pos, "unit": "SD"}
                ],
            },
            "INVALID_OBSERVATION_VALUE",
        ),
        (
            "obs_neg_10e400_sd_inline",
            {
                "mode": "inline",
                "baseVersion": inline_base,
                "targetVersion": inline_target,
                "observations": [
                    {"siteId": "SYN-SITE-SD-01", "studyId": "SYN-FICTION-SD-001", "value": huge_neg, "unit": "SD"}
                ],
            },
            "INVALID_OBSERVATION_VALUE",
        ),
        (
            "draft_decision_warning_10e400",
            {
                "mode": "draft",
                "baseVersionId": "MP-0001",
                "targetDraftId": next_draft["draftId"],
                "draftDecisions": [
                    {
                        "candidateId": "KRI-02",
                        "accept": True,
                        "warningThreshold": huge_pos,
                        "actionThreshold": 2.5,
                    }
                ],
            },
            "INVALID_BOUNDS",
        ),
        (
            "draft_decision_action_10e400",
            {
                "mode": "draft",
                "baseVersionId": "MP-0001",
                "targetDraftId": next_draft["draftId"],
                "draftDecisions": [
                    {
                        "candidateId": "KRI-02",
                        "accept": True,
                        "warningThreshold": 1.5,
                        "actionThreshold": huge_pos,
                    }
                ],
            },
            "INVALID_BOUNDS",
        ),
        (
            "draft_decision_warning_neg_10e400",
            {
                "mode": "draft",
                "baseVersionId": "MP-0001",
                "targetDraftId": next_draft["draftId"],
                "draftDecisions": [
                    {
                        "candidateId": "KRI-02",
                        "accept": True,
                        "warningThreshold": huge_neg,
                        "actionThreshold": 2.5,
                    }
                ],
            },
            "INVALID_BOUNDS",
        ),
        (
            "inline_target_action_10e400",
            {
                "mode": "inline",
                "baseVersion": inline_base,
                "targetVersion": {
                    **inline_target,
                    "rules": [{**inline_target["rules"][0], "actionThreshold": huge_pos}],
                },
            },
            "INVALID_BOUNDS",
        ),
        (
            "inline_base_warning_10e400",
            {
                "mode": "inline",
                "baseVersion": {
                    **inline_base,
                    "rules": [{**inline_base["rules"][0], "warningThreshold": huge_pos}],
                },
                "targetVersion": inline_target,
            },
            "INVALID_BOUNDS",
        ),
    ]

    for case_name, bad_payload, expected_code in oversized_cases:
        res = client.post("/api/ctq/version-preview", json=bad_payload)
        assert res.status_code == 422, case_name
        body = res.json()
        assert body["ok"] is False, case_name
        assert body["isSynthetic"] is True, case_name
        assert body["dataSourceMode"] == "synthetic", case_name
        assert body["readOnly"] is True, case_name
        assert body["autoApplied"] is False, case_name
        assert body["comparable"] is False, case_name
        assert body["code"] == expected_code, case_name
        assert body["blockingLabel"] == BLOCKING_LABEL, case_name
        assert BLOCKING_LABEL in body["message"], case_name
        assert "ruleComparisons" not in body, case_name

    # Verify _format_js_number also raises ValueError (not OverflowError) if given an oversized integer directly
    with pytest.raises(ValueError, match="non-finite number"):
        _format_js_number(huge_pos)

    assert client.get("/api/ctq/active").json() == active_before
    assert client.get("/api/ctq/versions").json() == versions_before
    assert store_path().read_bytes() == disk_before


def test_option_a_three_authorized_percent_rules_boundaries_and_fail_closed_adversarial_matrix():
    """Verify Option A exact boundary grading [0, 100], rejection of 4th % rule, unit mixing, padded IDs, lineage, and scenario query params."""
    # 1. Scenario query parameter validation on GET /api/ctq/version-preview/scenarios
    filtered = client.get("/api/ctq/version-preview/scenarios?studyId=SYN-FICTION-MIST-001")
    assert filtered.status_code == 200
    assert [s["scenarioId"] for s in filtered.json()["scenarios"]] == ["mist-v1-to-v2"]

    for bad_url in [
        "/api/ctq/version-preview/scenarios?unknownParam=1",
        "/api/ctq/version-preview/scenarios?studyId=SYN-FICTION-MIST-001&studyId=SYN-FICTION-SD-001",
        "/api/ctq/version-preview/scenarios?studyId=REAL-TRIAL-001",
        "/api/ctq/version-preview/scenarios?studyId=",
        "/api/ctq/version-preview/scenarios?studyId=%20SYN-FICTION-MIST-001",
        "/api/ctq/version-preview/scenarios?malformed",
    ]:
        bad_q = client.get(bad_url)
        assert bad_q.status_code == 422, bad_url
        assert bad_q.json()["ok"] is False
        assert bad_q.json()["blockingLabel"] == BLOCKING_LABEL

    post_with_query = client.post("/api/ctq/version-preview?extra=1", json={"scenarioId": "mist-v1-to-v2"})
    assert post_with_query.status_code == 422
    assert post_with_query.json()["code"] == "UNKNOWN_QUERY_PARAM"

    # 2. Exact boundary inclusive grading [0, 100] across all 3 authorized percentage rules
    boundary_res = client.post(
        "/api/ctq/version-preview",
        json={
            "mode": "inline",
            "baseVersion": {
                "versionId": "v-pct-base",
                "status": "approved",
                "studyId": "SYN-FICTION-MIST-001",
                "previousVersionId": None,
                "rules": [
                    {"candidateId": "KRI-01", "metric": "overdue_consent_rate", "rbmCategoryId": "INFORMED CONSENT", "warningThreshold": 0.0, "actionThreshold": 100.0, "unit": "%"},
                    {"candidateId": "KRI-02", "metric": "query_overdue_pct", "rbmCategoryId": "OTHER", "warningThreshold": 10.0, "actionThreshold": 20.0, "unit": "百分比"},
                    {"candidateId": "KRI-03", "metric": "visit_out_of_window_pct", "rbmCategoryId": "VISIT SCHEDULE", "warningThreshold": 5.0, "actionThreshold": 12.0, "unit": "%"},
                ],
            },
            "targetVersion": {
                "versionId": "v-pct-target",
                "status": "approved",
                "studyId": "SYN-FICTION-MIST-001",
                "previousVersionId": "v-pct-base",
                "rules": [
                    {"candidateId": "KRI-01", "metric": "overdue_consent_rate", "rbmCategoryId": "INFORMED CONSENT", "warningThreshold": 5.0, "actionThreshold": 50.0, "unit": "百分比"},
                    {"candidateId": "KRI-02", "metric": "query_overdue_pct", "rbmCategoryId": "OTHER", "warningThreshold": 8.0, "actionThreshold": 15.0, "unit": "%"},
                    {"candidateId": "KRI-03", "metric": "visit_out_of_window_pct", "rbmCategoryId": "VISIT SCHEDULE", "warningThreshold": 5.0, "actionThreshold": 100.0, "unit": "%"},
                ],
            },
            "observations": [
                {"siteId": "SYN-SITE-01", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-01", "value": 0.0, "unit": "%"},
                {"siteId": "SYN-SITE-02", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-01", "value": 100.0, "unit": "百分比"},
                {"siteId": "SYN-SITE-01", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-02", "value": 8.0, "unit": "%"},
                {"siteId": "SYN-SITE-02", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-02", "value": 15.0, "unit": "%"},
                {"siteId": "SYN-SITE-01", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-03", "value": 100.0, "unit": "%"},
            ],
        },
    )
    assert boundary_res.status_code == 200
    b_rules = {r["candidateId"]: r for r in boundary_res.json()["ruleComparisons"]}
    assert b_rules["KRI-01"]["siteImpacts"][0]["transitionLabel"] == "预警 -> 正常"
    assert b_rules["KRI-01"]["siteImpacts"][1]["transitionLabel"] == "行动 -> 行动"
    assert b_rules["KRI-02"]["siteImpacts"][0]["transitionLabel"] == "正常 -> 预警"
    assert b_rules["KRI-02"]["siteImpacts"][1]["transitionLabel"] == "预警 -> 行动"
    assert b_rules["KRI-03"]["siteImpacts"][0]["transitionLabel"] == "行动 -> 行动"

    # 3. Adversarial 422 fail-closed matrix for Option A boundaries
    def _single_inline(rule_dict: dict, obs_dict: dict, *, base_extra: dict | None = None, target_extra: dict | None = None) -> dict:
        return {
            "mode": "inline",
            "baseVersion": {
                "versionId": "v-base",
                "studyId": "SYN-FICTION-MIST-001",
                "rules": [copy.deepcopy(rule_dict)],
                **(base_extra or {}),
            },
            "targetVersion": {
                "versionId": "v-target",
                "studyId": "SYN-FICTION-MIST-001",
                "rules": [copy.deepcopy(rule_dict)],
                **(target_extra or {}),
            },
            "observations": [copy.deepcopy(obs_dict)],
        }

    valid_q_rule = {
        "candidateId": "KRI-02",
        "metric": "query_overdue_pct",
        "title": "质疑逾期未答率",
        "rbmCategoryId": "OTHER",
        "warningThreshold": 8.0,
        "actionThreshold": 15.0,
        "unit": "%",
    }
    valid_q_obs = {
        "siteId": "SYN-SITE-01",
        "studyId": "SYN-FICTION-MIST-001",
        "candidateId": "KRI-02",
        "value": 10.0,
        "unit": "%",
    }

    adversarial_422_payloads: list[tuple[str, dict]] = [
        # Unauthorized 4th percentage rule
        (
            "unauthorized_4th_percent_rule_kri04",
            _single_inline(
                {"candidateId": "KRI-04", "metric": "ae_overdue_pct", "rbmCategoryId": "SAFETY REPORTING", "warningThreshold": 5, "actionThreshold": 10, "unit": "%"},
                {"siteId": "SYN-SITE-01", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-04", "value": 6.0, "unit": "%"},
            ),
        ),
        (
            "swapped_kri02_with_visit_out_of_window_pct",
            _single_inline({**valid_q_rule, "metric": "visit_out_of_window_pct"}, valid_q_obs),
        ),
        (
            "swapped_kri03_with_query_overdue_pct",
            _single_inline(
                {"candidateId": "KRI-03", "metric": "query_overdue_pct", "rbmCategoryId": "VISIT SCHEDULE", "warningThreshold": 5, "actionThreshold": 12, "unit": "%"},
                {"siteId": "SYN-SITE-01", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-03", "value": 6.0, "unit": "%"},
            ),
        ),
        # SD unit fed to query_overdue_pct or visit_out_of_window_pct (by metric or title)
        ("sd_unit_fed_to_query_overdue_pct", _single_inline({**valid_q_rule, "unit": "SD"}, {**valid_q_obs, "unit": "SD"})),
        (
            "sd_unit_fed_to_visit_out_of_window_title",
            _single_inline(
                {"candidateId": "KRI-03", "title": "访视超窗率", "rbmCategoryId": "VISIT SCHEDULE", "warningThreshold": 2, "actionThreshold": 3, "unit": "SD"},
                {"siteId": "SYN-SITE-01", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-03", "value": 2.5, "unit": "SD"},
            ),
        ),
        # % unit fed to SD rule
        (
            "percent_unit_fed_to_sd_rule",
            _single_inline(
                {"candidateId": "KRI-04", "metric": "safety_reporting_zscore", "rbmCategoryId": "SAFETY REPORTING", "warningThreshold": 2, "actionThreshold": 3, "unit": "%"},
                {"siteId": "SYN-SITE-01", "studyId": "SYN-FICTION-MIST-001", "candidateId": "KRI-04", "value": 2.5, "unit": "%"},
            ),
        ),
        # Out of [0, 100] bounds or values, booleans, strings, None, NaN, Infinity
        ("pct_value_negative", _single_inline(valid_q_rule, {**valid_q_obs, "value": -0.01})),
        ("pct_value_gt_100", _single_inline(valid_q_rule, {**valid_q_obs, "value": 100.01})),
        ("pct_action_gt_100", _single_inline({**valid_q_rule, "actionThreshold": 100.01}, valid_q_obs)),
        ("pct_warning_eq_action", _single_inline({**valid_q_rule, "warningThreshold": 15.0, "actionThreshold": 15.0}, valid_q_obs)),
        ("pct_value_bool_true", _single_inline(valid_q_rule, {**valid_q_obs, "value": True})),
        ("pct_warning_bool_false", _single_inline({**valid_q_rule, "warningThreshold": False}, valid_q_obs)),
        ("pct_value_string", _single_inline(valid_q_rule, {**valid_q_obs, "value": "10.0"})),
        ("pct_value_none", _single_inline(valid_q_rule, {**valid_q_obs, "value": None})),
        # Whitespace-padded IDs & units
        ("padded_study_id", _single_inline(valid_q_rule, valid_q_obs, base_extra={"studyId": " SYN-FICTION-MIST-001 "}, target_extra={"studyId": " SYN-FICTION-MIST-001 "})),
        ("padded_site_id", _single_inline(valid_q_rule, {**valid_q_obs, "siteId": " SYN-SITE-01 "})),
        ("padded_version_id", _single_inline(valid_q_rule, valid_q_obs, base_extra={"versionId": " v-base "})),
        ("padded_candidate_id", _single_inline({**valid_q_rule, "candidateId": " KRI-02 "}, valid_q_obs)),
        ("padded_unit", _single_inline({**valid_q_rule, "unit": " % "}, valid_q_obs)),
        ("padded_scenario_id", {"mode": "scenario", "scenarioId": " mist-v1-to-v2 "}),
        # Non-direct-predecessor inline rollback lineage
        (
            "inline_skip_level_rollback_v3_to_v1",
            _single_inline(
                valid_q_rule,
                valid_q_obs,
                base_extra={"versionId": "MP-0003", "status": "approved", "previousVersionId": "MP-0002"},
                target_extra={"versionId": "MP-0001", "status": "superseded", "previousVersionId": None},
            ),
        ),
    ]

    for case_name, bad_payload in adversarial_422_payloads:
        res = client.post("/api/ctq/version-preview", json=bad_payload)
        assert res.status_code == 422, case_name
        body = res.json()
        assert body["ok"] is False, case_name
        assert body["comparable"] is False, case_name
        assert body["blockingLabel"] == BLOCKING_LABEL, case_name
        assert "ruleComparisons" not in body, case_name

    # Raw JSON payloads with NaN / Infinity / -Infinity literals
    for raw_non_finite in [
        '{"mode":"scenario","scenarioId":"mist-v1-to-v2","observations":[{"siteId":"SYN-SITE-01","studyId":"SYN-FICTION-MIST-001","candidateId":"KRI-02","value":NaN,"unit":"%"}]}',
        '{"mode":"scenario","scenarioId":"mist-v1-to-v2","observations":[{"siteId":"SYN-SITE-01","studyId":"SYN-FICTION-MIST-001","candidateId":"KRI-02","value":Infinity,"unit":"%"}]}',
        '{"mode":"scenario","scenarioId":"mist-v1-to-v2","observations":[{"siteId":"SYN-SITE-01","studyId":"SYN-FICTION-MIST-001","candidateId":"KRI-02","value":-Infinity,"unit":"%"}]}',
    ]:
        nf_res = client.post(
            "/api/ctq/version-preview",
            content=raw_non_finite,
            headers={"Content-Type": "application/json"},
        )
        assert nf_res.status_code == 422
        assert nf_res.json()["ok"] is False
        assert nf_res.json()["blockingLabel"] == BLOCKING_LABEL


def test_round1_percent_candidate_identity_cannot_disguise_as_sd():
    """Omitted metric/title must not let KRI-02/KRI-03 pass as SD in percentage context."""

    def _inline(study_id: str, rule: dict, obs_unit: str) -> dict:
        site_id = "SYN-SITE-SD-01" if study_id == "SYN-FICTION-SD-001" else "SYN-SITE-01"
        return {
            "mode": "inline",
            "baseVersion": {
                "versionId": "v-base",
                "studyId": study_id,
                "rules": [copy.deepcopy(rule)],
            },
            "targetVersion": {
                "versionId": "v-target",
                "studyId": study_id,
                "rules": [copy.deepcopy(rule)],
            },
            "observations": [
                {
                    "siteId": site_id,
                    "studyId": study_id,
                    "candidateId": rule["candidateId"],
                    "value": 2.0,
                    "unit": obs_unit,
                }
            ],
        }

    disguised: list[tuple[str, str, dict, str]] = [
        (
            "kri01_omitted_metric_title_sd",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-01",
                "rbmCategoryId": "INFORMED CONSENT",
                "warningThreshold": 2,
                "actionThreshold": 3,
                "unit": "SD",
            },
            "SD",
        ),
        (
            "kri02_other_omitted_metric_title_sd",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-02",
                "rbmCategoryId": "OTHER",
                "warningThreshold": 2,
                "actionThreshold": 3,
                "unit": "SD",
            },
            "SD",
        ),
        (
            "kri03_visit_schedule_omitted_metric_title_sd",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-03",
                "rbmCategoryId": "VISIT SCHEDULE",
                "warningThreshold": 2,
                "actionThreshold": 3,
                "unit": "SD",
            },
            "SD",
        ),
        (
            "kri02_other_omitted_metric_title_sd_outside_mist",
            "SYN-FICTION-SD-001",
            {
                "candidateId": "KRI-02",
                "rbmCategoryId": "OTHER",
                "warningThreshold": 2,
                "actionThreshold": 3,
                "unit": "SD",
            },
            "SD",
        ),
        (
            "kri02_mist_fake_sd_metric_and_title",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-02",
                "metric": "safety_reporting_zscore",
                "title": "安全性报告偏离 Z 分数",
                "rbmCategoryId": "SAFETY REPORTING",
                "warningThreshold": 2,
                "actionThreshold": 3,
                "unit": "SD",
            },
            "SD",
        ),
        (
            "kri03_mist_fake_sd_metric_and_title",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-03",
                "metric": "safety_reporting_zscore",
                "title": "安全性报告偏离 Z 分数",
                "rbmCategoryId": "SAFETY REPORTING",
                "warningThreshold": 2,
                "actionThreshold": 3,
                "unit": "SD",
            },
            "SD",
        ),
        (
            "crosswire_kri01_query_overdue_pct",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-01",
                "metric": "query_overdue_pct",
                "title": "质疑逾期未答率",
                "rbmCategoryId": "INFORMED CONSENT",
                "warningThreshold": 8,
                "actionThreshold": 15,
                "unit": "%",
            },
            "%",
        ),
        (
            "crosswire_kri02_visit_out_of_window_pct",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-02",
                "metric": "visit_out_of_window_pct",
                "title": "访视超窗率",
                "rbmCategoryId": "OTHER",
                "warningThreshold": 5,
                "actionThreshold": 12,
                "unit": "%",
            },
            "%",
        ),
        (
            "crosswire_kri03_overdue_consent_rate",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-03",
                "metric": "overdue_consent_rate",
                "title": "逾期签署比例",
                "rbmCategoryId": "VISIT SCHEDULE",
                "warningThreshold": 4,
                "actionThreshold": 9,
                "unit": "%",
            },
            "%",
        ),
        (
            "crosswire_kri02_sd_with_query_metric",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-02",
                "metric": "query_overdue_pct",
                "title": "质疑逾期未答率",
                "rbmCategoryId": "OTHER",
                "warningThreshold": 2,
                "actionThreshold": 3,
                "unit": "SD",
            },
            "SD",
        ),
    ]

    for case_name, study_id, rule, obs_unit in disguised:
        res = client.post("/api/ctq/version-preview", json=_inline(study_id, rule, obs_unit))
        assert res.status_code == 422, case_name
        body = res.json()
        assert body["ok"] is False, case_name
        assert body["comparable"] is False, case_name
        assert body["blockingLabel"] == BLOCKING_LABEL, case_name
        assert "无法对比（单位或研究不匹配）" in body["message"], case_name
        assert "ruleComparisons" not in body, case_name

    legitimate_sd_shapes = [
        {
            "candidateId": "KRI-02",
            "metric": "safety_reporting_zscore",
            "title": "安全性报告偏离 Z 分数",
            "rbmCategoryId": "SAFETY REPORTING",
            "warningThreshold": 2,
            "actionThreshold": 3,
            "unit": "SD",
        },
        {
            "candidateId": "KRI-02",
            "rbmCategoryId": "SAFETY REPORTING",
            "warningThreshold": 2,
            "actionThreshold": 3,
            "unit": "SD",
        },
    ]
    for rule in legitimate_sd_shapes:
        ok_res = client.post(
            "/api/ctq/version-preview",
            json=_inline("SYN-FICTION-SD-001", rule, "SD"),
        )
        assert ok_res.status_code == 200
        ok_body = ok_res.json()
        assert ok_body["ok"] is True
        assert ok_body["studyId"] == "SYN-FICTION-SD-001"
        assert ok_body["ruleComparisons"][0]["candidateId"] == "KRI-02"
        assert ok_body["ruleComparisons"][0]["unit"] == "SD"
        assert ok_body["ruleComparisons"][0]["rbmCategoryId"] == "SAFETY REPORTING"


def _sd_bounds(candidate_id: str, **extra: object) -> dict:
    rule = {
        "candidateId": candidate_id,
        "warningThreshold": 2,
        "actionThreshold": 3,
        "unit": "SD",
    }
    rule.update(extra)
    return rule


@pytest.mark.parametrize(
    "case_name,study_id,rule,obs_unit",
    [
        (
            "other_kri02_other_forged_metric_title",
            "SYN-OTHER-001",
            _sd_bounds("KRI-02", rbmCategoryId="OTHER", metric="custom_sd_metric", title="虚构 SD 指标"),
            "SD",
        ),
        (
            "other_kri03_visit_forged_metric_title",
            "SYN-OTHER-001",
            _sd_bounds("KRI-03", rbmCategoryId="VISIT SCHEDULE", metric="custom_sd_metric", title="虚构 SD 指标"),
            "SD",
        ),
        (
            "other_kri02_copied_sd001_signature",
            "SYN-OTHER-001",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING", metric="safety_reporting_zscore", title="安全性报告偏离 Z 分数"),
            "SD",
        ),
        (
            "other_kri03_copied_sd002_signature",
            "SYN-OTHER-001",
            _sd_bounds("KRI-03", rbmCategoryId="VISIT SCHEDULE", title="访视超窗偏离 Z 分数"),
            "SD",
        ),
        (
            "other_kri02_omitted_identity_safety",
            "SYN-OTHER-001",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING"),
            "SD",
        ),
        (
            "other_kri03_ccmeds_forged",
            "SYN-OTHER-001",
            _sd_bounds("KRI-03", rbmCategoryId="CCMEDS", metric="custom_sd_metric", title="虚构 SD 指标"),
            "SD",
        ),
        (
            "other_kri01_sd",
            "SYN-OTHER-001",
            _sd_bounds("KRI-01", rbmCategoryId="INFORMED CONSENT"),
            "SD",
        ),
        (
            "sd001_kri02_percent_category",
            "SYN-FICTION-SD-001",
            _sd_bounds("KRI-02", rbmCategoryId="OTHER"),
            "SD",
        ),
        (
            "sd001_kri02_forged_metric",
            "SYN-FICTION-SD-001",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING", metric="custom_sd_metric", title="安全性报告偏离 Z 分数"),
            "SD",
        ),
        (
            "sd001_kri02_forged_title",
            "SYN-FICTION-SD-001",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING", metric="safety_reporting_zscore", title="虚构 SD 指标"),
            "SD",
        ),
        (
            "sd001_kri03_visit_sd",
            "SYN-FICTION-SD-001",
            _sd_bounds("KRI-03", rbmCategoryId="VISIT SCHEDULE", title="访视超窗偏离 Z 分数"),
            "SD",
        ),
        (
            "sd001_kri03_copied_kri02_signature",
            "SYN-FICTION-SD-001",
            _sd_bounds("KRI-03", rbmCategoryId="SAFETY REPORTING", metric="safety_reporting_zscore", title="安全性报告偏离 Z 分数"),
            "SD",
        ),
        (
            "sd002_kri02_other_category",
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-02", rbmCategoryId="OTHER"),
            "SD",
        ),
        (
            "sd002_kri02_forged_metric",
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING", metric="custom_sd_metric", title="安全性报告偏离 Z 分数"),
            "SD",
        ),
        (
            "sd002_kri02_forged_title",
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING", metric="safety_reporting_zscore", title="虚构 SD 指标"),
            "SD",
        ),
        (
            "sd002_kri03_percent_category",
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-03", rbmCategoryId="OTHER"),
            "SD",
        ),
        (
            "sd002_kri03_forged_metric",
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-03", rbmCategoryId="VISIT SCHEDULE", metric="custom_sd_metric", title="访视超窗偏离 Z 分数"),
            "SD",
        ),
        (
            "sd002_kri03_forged_title",
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-03", rbmCategoryId="VISIT SCHEDULE", title="虚构 SD 指标"),
            "SD",
        ),
        (
            "sd002_kri02_visit_category",
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-02", rbmCategoryId="VISIT SCHEDULE"),
            "SD",
        ),
        (
            "sd001_kri02_percent_metric_disguised_as_sd",
            "SYN-FICTION-SD-001",
            _sd_bounds("KRI-02", rbmCategoryId="OTHER", metric="query_overdue_pct", title="质疑逾期未答率"),
            "SD",
        ),
        (
            "kri02_custom_percent_metric",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-02",
                "metric": "custom_pct_metric",
                "title": "质疑逾期未答率",
                "rbmCategoryId": "OTHER",
                "warningThreshold": 8,
                "actionThreshold": 15,
                "unit": "%",
            },
            "%",
        ),
        (
            "kri03_crosswired_visit_metric_on_kri02",
            "SYN-FICTION-MIST-001",
            {
                "candidateId": "KRI-02",
                "metric": "visit_out_of_window_pct",
                "rbmCategoryId": "OTHER",
                "warningThreshold": 5,
                "actionThreshold": 12,
                "unit": "%",
            },
            "%",
        ),
    ],
)
def test_round2_reserved_ids_reject_forged_sd_outside_allowlist(case_name, study_id, rule, obs_unit):
    site_id = "SYN-SITE-SD-01" if "SD-00" in study_id else "SYN-SITE-01"
    payload = {
        "mode": "inline",
        "baseVersion": {"versionId": "v-base", "studyId": study_id, "rules": [rule]},
        "targetVersion": {"versionId": "v-target", "studyId": study_id, "rules": [copy.deepcopy(rule)]},
        "observations": [{
            "siteId": site_id,
            "studyId": study_id,
            "candidateId": rule["candidateId"],
            "value": 2,
            "unit": obs_unit,
        }],
    }
    res = client.post("/api/ctq/version-preview", json=payload)
    assert res.status_code == 422, case_name
    body = res.json()
    assert body["ok"] is False, case_name
    assert body["blockingLabel"] == BLOCKING_LABEL, case_name
    assert "无法对比（单位或研究不匹配）" in body["message"], case_name
    assert "ruleComparisons" not in body, case_name


def test_round2_trusted_sd_allowlist_still_previews():
    allowed = [
        (
            "SYN-FICTION-SD-001",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING", metric="safety_reporting_zscore", title="安全性报告偏离 Z 分数"),
        ),
        (
            "SYN-FICTION-SD-001",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING", title="安全性报告偏离 Z 分数"),
        ),
        (
            "SYN-FICTION-SD-001",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING"),
        ),
        (
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING", metric="safety_reporting_zscore", title="安全性报告偏离 Z 分数"),
        ),
        (
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING", title="安全性报告偏离 Z 分数"),
        ),
        (
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-02", rbmCategoryId="SAFETY REPORTING"),
        ),
        (
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-03", rbmCategoryId="VISIT SCHEDULE", title="访视超窗偏离 Z 分数"),
        ),
        (
            "SYN-FICTION-SD-002",
            _sd_bounds("KRI-03", rbmCategoryId="VISIT SCHEDULE"),
        ),
    ]
    for study_id, rule in allowed:
        site_id = "SYN-SITE-SD-01"
        res = client.post(
            "/api/ctq/version-preview",
            json={
                "mode": "inline",
                "baseVersion": {"versionId": "v-base", "studyId": study_id, "rules": [rule]},
                "targetVersion": {"versionId": "v-target", "studyId": study_id, "rules": [copy.deepcopy(rule)]},
                "observations": [{
                    "siteId": site_id,
                    "studyId": study_id,
                    "candidateId": rule["candidateId"],
                    "value": 2,
                    "unit": "SD",
                }],
            },
        )
        assert res.status_code == 200, rule
        body = res.json()
        assert body["ok"] is True
        assert body["ruleComparisons"][0]["unit"] == "SD"
        assert body["ruleComparisons"][0]["candidateId"] == rule["candidateId"]

    protocol = """研究编号：SYN-FICTION-SD-002
研究名称：虚构访视超窗标准差演练（非真实临床试验）
版本：0.0-synth-sd2-kri03

关键数据｜CD-02｜访视计划｜虚构访视窗记录｜须在计划窗内完成虚构记录
CtQ｜CP-02｜VISIT｜虚构访视依从性｜CD-02｜超窗记为访视偏离
KRI｜KRI-03｜CP-02｜访视超窗偏离 Z 分数｜中心月度虚构超窗标准化得分｜建议预警 2｜建议行动 3｜SD｜VISIT SCHEDULE
"""
    approved_draft = client.post("/api/ctq/extract", json={"protocolText": protocol}).json()
    approved = client.post(
        f"/api/ctq/drafts/{approved_draft['draftId']}/approve",
        json={
            "operator": "质量负责人-合成甲",
            "decisions": [{
                "candidateId": "KRI-03",
                "accept": True,
                "warningThreshold": 2.0,
                "actionThreshold": 3.0,
                "monitoringMethod": "CENTRAL_REVIEW",
            }],
        },
    )
    assert approved.status_code == 200
    next_draft = client.post("/api/ctq/extract", json={"protocolText": protocol}).json()
    live = client.post(
        "/api/ctq/version-preview",
        json={
            "baseVersionId": "MP-0001",
            "targetDraftId": next_draft["draftId"],
            "draftDecisions": [{
                "candidateId": "KRI-03",
                "accept": True,
                "warningThreshold": 1.5,
                "actionThreshold": 2.5,
            }],
        },
    )
    assert live.status_code == 200
    live_rule = live.json()["ruleComparisons"][0]
    assert live_rule["candidateId"] == "KRI-03"
    assert live_rule["unit"] == "SD"
    assert live_rule["rbmCategoryId"] == "VISIT SCHEDULE"
    assert live_rule["title"] == "访视超窗偏离 Z 分数"


def test_round3_sd002_two_sd_rules_draft_and_rollback_preview():
    protocol = """研究编号：SYN-FICTION-SD-002
研究名称：虚构双指标茶饮记录演练（非真实临床试验）
版本：0.0-synth-sd2

关键数据｜CD-01｜安全性报告｜虚构不适记录时限｜须在获知后 24 小时内录入虚构系统
关键数据｜CD-02｜访视计划｜虚构访视窗记录｜须在计划窗内完成虚构记录
CtQ｜CP-01｜SAFETY｜虚构安全性上报及时性｜CD-01｜逾期录入记为流程偏离
CtQ｜CP-02｜VISIT｜虚构访视依从性｜CD-02｜超窗记为访视偏离
KRI｜KRI-02｜CP-01｜安全性报告偏离 Z 分数｜中心月度虚构偏离标准化得分｜建议预警 2｜建议行动 3｜SD｜SAFETY REPORTING
KRI｜KRI-03｜CP-02｜访视超窗偏离 Z 分数｜中心月度虚构超窗标准化得分｜建议预警 2｜建议行动 3｜SD｜VISIT SCHEDULE
"""
    both_v1 = [
        {"candidateId": "KRI-02", "accept": True, "warningThreshold": 2.0, "actionThreshold": 3.0, "monitoringMethod": "CENTRAL_REVIEW"},
        {"candidateId": "KRI-03", "accept": True, "warningThreshold": 2.0, "actionThreshold": 3.0, "monitoringMethod": "CENTRAL_REVIEW"},
    ]
    both_v2 = [
        {"candidateId": "KRI-02", "accept": True, "warningThreshold": 1.5, "actionThreshold": 2.5},
        {"candidateId": "KRI-03", "accept": True, "warningThreshold": 1.5, "actionThreshold": 2.5},
    ]
    draft1 = client.post("/api/ctq/extract", json={"protocolText": protocol}).json()
    approved1 = client.post(f"/api/ctq/drafts/{draft1['draftId']}/approve", json={"operator": "质量负责人-合成甲", "decisions": both_v1})
    assert approved1.status_code == 200

    draft2 = client.post("/api/ctq/extract", json={"protocolText": protocol}).json()
    preview = client.post(
        "/api/ctq/version-preview",
        json={"baseVersionId": "MP-0001", "targetDraftId": draft2["draftId"], "draftDecisions": both_v2},
    )
    assert preview.status_code == 200
    body = preview.json()
    assert body["ok"] is True
    assert body["studyId"] == "SYN-FICTION-SD-002"
    by_id = {rule["candidateId"]: rule for rule in body["ruleComparisons"]}
    assert set(by_id) == {"KRI-02", "KRI-03"}
    assert by_id["KRI-02"]["unit"] == "SD"
    assert by_id["KRI-02"]["rbmCategoryId"] == "SAFETY REPORTING"
    assert by_id["KRI-02"]["title"] == "安全性报告偏离 Z 分数"
    assert by_id["KRI-02"]["baseBounds"]["formattedWarning"] == "2 SD"
    assert by_id["KRI-02"]["targetBounds"]["formattedWarning"] == "1.5 SD"
    assert by_id["KRI-03"]["unit"] == "SD"
    assert by_id["KRI-03"]["rbmCategoryId"] == "VISIT SCHEDULE"
    assert by_id["KRI-03"]["title"] == "访视超窗偏离 Z 分数"
    assert by_id["KRI-03"]["targetBounds"]["formattedAction"] == "2.5 SD"

    approve_v2 = [
        {**item, "monitoringMethod": "CENTRAL_REVIEW"} for item in both_v2
    ]
    approved2 = client.post(
        f"/api/ctq/drafts/{draft2['draftId']}/approve",
        json={"operator": "质量负责人-合成甲", "decisions": approve_v2},
    )
    assert approved2.status_code == 200
    rollback = client.post(
        "/api/ctq/version-preview",
        json={"baseVersionId": "MP-0002", "targetVersionId": "MP-0001"},
    )
    assert rollback.status_code == 200
    rolled = {rule["candidateId"]: rule for rule in rollback.json()["ruleComparisons"]}
    assert set(rolled) == {"KRI-02", "KRI-03"}
    assert rolled["KRI-02"]["unit"] == "SD"
    assert rolled["KRI-03"]["unit"] == "SD"
    assert rolled["KRI-02"]["baseBounds"]["formattedWarning"] == "1.5 SD"
    assert rolled["KRI-02"]["targetBounds"]["formattedWarning"] == "2 SD"

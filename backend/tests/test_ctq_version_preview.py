import copy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import reset_store, store_path
from src.ctq.version_preview import BLOCKING_LABEL

FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
MIST_PROTOCOL = FIXTURE.read_text(encoding="utf-8")

SD_PROTOCOL = """研究编号：SYN-FICTION-SD-001
研究名称：虚构木槿茶饮用记录完整性演练（非真实临床试验）
版本：0.0-synth-sd

关键数据｜CD-01｜安全性报告｜虚构不适记录时限｜须在获知后 24 小时内录入虚构系统
CtQ｜CP-01｜SAFETY｜虚构安全性上报及时性｜CD-01｜逾期录入记为流程偏离
KRI｜KRI-02｜CP-01｜安全性报告偏离 Z 分数｜中心月度虚构偏离标准化得分｜建议预警 2｜建议行动 3｜SD｜SAFETY REPORTING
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
    assert len(body["ruleComparisons"]) == 1

    rule = body["ruleComparisons"][0]
    assert rule["candidateId"] == "KRI-01"
    assert rule["metric"] == "overdue_consent_rate"
    assert rule["unit"] == "%"
    assert rule["baseBounds"] == {
        "warningThreshold": 4.0,
        "actionThreshold": 9.0,
        "unit": "%",
        "formattedWarning": "4%",
        "formattedAction": "9%",
    }
    assert rule["targetBounds"] == {
        "warningThreshold": 1.0,
        "actionThreshold": 2.0,
        "unit": "%",
        "formattedWarning": "1%",
        "formattedAction": "2%",
    }

    sites = {item["siteId"]: item for item in rule["siteImpacts"]}
    assert list(sites.keys()) == ["SYN-SITE-01", "SYN-SITE-02", "SYN-SITE-03"]

    assert sites["SYN-SITE-01"]["formattedValue"] == "1.5%"
    assert sites["SYN-SITE-01"]["unit"] == "%"
    assert sites["SYN-SITE-01"]["baseLevelLabel"] == "正常"
    assert sites["SYN-SITE-01"]["targetLevelLabel"] == "预警"
    assert sites["SYN-SITE-01"]["transitionLabel"] == "正常 -> 预警"
    assert sites["SYN-SITE-01"]["direction"] == "escalated"

    assert sites["SYN-SITE-02"]["formattedValue"] == "4.0%"
    assert sites["SYN-SITE-02"]["unit"] == "%"
    assert sites["SYN-SITE-02"]["baseLevelLabel"] == "预警"
    assert sites["SYN-SITE-02"]["targetLevelLabel"] == "行动"
    assert sites["SYN-SITE-02"]["transitionLabel"] == "预警 -> 行动"
    assert sites["SYN-SITE-02"]["direction"] == "escalated"

    assert sites["SYN-SITE-03"]["formattedValue"] == "9.0%"
    assert sites["SYN-SITE-03"]["unit"] == "%"
    assert sites["SYN-SITE-03"]["baseLevelLabel"] == "行动"
    assert sites["SYN-SITE-03"]["targetLevelLabel"] == "行动"
    assert sites["SYN-SITE-03"]["transitionLabel"] == "行动 -> 行动"
    assert sites["SYN-SITE-03"]["changed"] is False
    assert sites["SYN-SITE-03"]["direction"] == "unchanged"

    assert rule["summary"]["totalSites"] == 3
    assert rule["summary"]["changedSites"] == 2
    assert rule["summary"]["escalatedSites"] == 2
    assert rule["summary"]["deescalatedSites"] == 0
    assert rule["summary"]["unchangedSites"] == 1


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

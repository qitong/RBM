"""Comprehensive unit & API tests for RBM-1229-F2 study-level QTL predictive monitor.

Covers:
- Exact closed-form Beta-Binomial math across all 5 #90 scenarios (A-E) + n=0 priorOnlyMode
- Decimal ROUND_CEILING floating-point trap resistance (e.g., 100 * 0.14 = 14, 300 * 0.07 = 21)
- Dual-prior side-by-side output (confirmed default Jeffreys Beta(0.5, 0.5) alongside Uniform Beta(1, 1) sensitivity)
- Two-stage temporal drift z-test (|z| > 2.0 detection and boundary checks)
- Dual-store physical isolation: sourceStore=rbqm vs sourceStore=ctq (approved proportion QTL, explicit empty state, non-proportion QTLs, corrupted JSON 422)
- Fail-closed HTTP 422 across every invalid parameter, raw percent-encoding, duplicates, unit != proportion, out-of-range thresholds, and negative/inconsistent counts
- JSON and Markdown export parity, headers, disclaimers, and confirmed prior selection notice
- Byte-for-byte zero writeback to both RBQM Store and var/ctq-monitoring-plan.json
"""

from __future__ import annotations

import asyncio
import copy
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import list_versions, reset_store as reset_ctq, store_path as ctq_store_path
from src.rbqm.qtl_predictive import (
    ARCHIVE_WATERMARK,
    DEMO_BAND_DISCLAIMER,
    EXCHANGEABILITY_DISCLAIMER,
    PRIOR_SELECTION_DECISION_REF,
    PRIOR_SELECTION_NOTE,
    PRIOR_SELECTION_STATUS,
    compute_min_breach_events,
    compute_qtl_predictive,
    compute_temporal_drift,
)
from src.rbqm.service import RbqmError, get_store, reset_store as reset_rbqm
from src.rbqm.synthetic import DISCLAIMER

client = TestClient(app)

PROPORTION_CTQ_PROTOCOL = """研究编号：SYN-STUDY-001
研究名称：合成比例型 QTL 审阅对照方案
版本：0.0-synth

关键数据｜CD-01｜知情同意｜虚构同意签署日期｜须在任何研究步骤之前签署虚构同意
CtQ｜CP-01｜CONSENT｜虚构同意签署时限｜CD-01｜须在随机前 7 日内完成签署
QTL｜QTL-01｜全研究重要偏离比例｜重要偏离例数/总入组例数｜建议上限 0.10｜proportion｜metric=important_pd_proportion
"""

PERCENT_ONLY_CTQ_PROTOCOL = """研究编号：SYN-STUDY-001
研究名称：合成百分比单位 QTL 方案
版本：0.0-synth

关键数据｜CD-01｜知情同意｜虚构同意签署日期｜须在任何研究步骤之前签署虚构同意
CtQ｜CP-01｜CONSENT｜虚构同意签署时限｜CD-01｜须在随机前 7 日内完成签署
QTL｜QTL-01｜全研究重要偏离比例｜重要偏离例数/总入组例数｜建议上限 12｜百分比｜metric=important_pd_proportion
"""

KRI_ONLY_CTQ_PROTOCOL = """研究编号：SYN-STUDY-001
研究名称：仅含中心级 KRI 的合成方案
版本：0.0-synth

关键数据｜CD-01｜知情同意｜虚构同意签署日期｜须在任何研究步骤之前签署虚构同意
CtQ｜CP-01｜CONSENT｜虚构同意签署时限｜CD-01｜须在随机前 7 日内完成签署
KRI｜KRI-01｜CP-01｜逾期签署比例｜中心逾期签署人数/随机人数｜建议预警 4｜建议行动 9｜百分比｜INFORMED CONSENT
"""


@pytest.fixture(autouse=True)
def _isolated_stores(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "ctq-monitoring-plan.json"))
    monkeypatch.setenv("RBM_RBQM_STORE", str(tmp_path / "rbqm-store.json"))
    reset_ctq()
    reset_rbqm()
    yield
    reset_ctq()
    reset_rbqm()


def _snapshot_both_stores() -> tuple[Any, ...]:
    rbqm_store = get_store()
    rbqm_path = rbqm_store.persist_path
    ctq_path = ctq_store_path()
    return (
        rbqm_path.read_bytes() if rbqm_path is not None and rbqm_path.exists() else None,
        copy.deepcopy(rbqm_store.snapshot()),
        copy.deepcopy(rbqm_store.thresholds()),
        rbqm_store._tick,
        ctq_path.read_bytes() if ctq_path.exists() else None,
        copy.deepcopy(list_versions(None)),
    )


def _raw_asgi_get(path: str, raw_query: bytes) -> tuple[int, dict[str, Any]]:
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
        "path": path,
        "raw_path": path.encode("ascii"),
        "query_string": raw_query,
        "headers": [(b"host", b"testserver")],
        "client": ("127.0.0.1", 50000),
        "server": ("testserver", 80),
    }
    asyncio.run(app(scope, receive, send))
    raw = b"".join(chunks)
    return status["code"], json.loads(raw.decode("utf-8")) if raw else {}


def _approve_ctq_protocol(protocol_text: str, decisions: list[dict[str, Any]]) -> dict[str, Any]:
    draft_res = client.post("/api/ctq/extract", json={"protocolText": protocol_text})
    assert draft_res.status_code == 200, draft_res.text
    draft_id = draft_res.json()["draftId"]
    approve_res = client.post(
        f"/api/ctq/drafts/{draft_id}/approve",
        json={"operator": "合成质控审阅员", "decisions": decisions},
    )
    assert approve_res.status_code == 200, approve_res.text
    return approve_res.json()


class TestExactMathEngine:
    @pytest.mark.parametrize(
        ("planned_total", "theta", "expected_m_star"),
        [
            (200, 0.125, 25),
            (100, 0.14, 14),  # IEEE 754 trap: 100 * 0.14 == 14.000000000000002 -> math.ceil would give 15!
            (300, 0.07, 21),  # IEEE 754 trap: 300 * 0.07 == 21.000000000000004 -> math.ceil would give 22!
            (200, 0.101, 21),  # 20.2 -> ceil 21
            (50, 0.05, 3),  # 2.5 -> ceil 3
        ],
    )
    def test_decimal_round_ceiling_avoids_float_traps(self, planned_total: int, theta: float, expected_m_star: int):
        assert compute_min_breach_events(planned_total, theta) == expected_m_star

    def test_all_five_issue_90_scenarios_exact_numbers(self):
        # Scenario A: y=11, n=100, N=200, halves=(2/50, 9/50)
        res_a = compute_qtl_predictive(
            observed_events=11,
            evaluated_subjects=100,
            planned_total_subjects=200,
            warning_threshold=0.0625,
            action_threshold=0.125,
            unit="proportion",
            stage_halves={"earlyEvents": 2, "earlyEvaluated": 50, "lateEvents": 9, "lateEvaluated": 50},
        )
        assert res_a["minBreachEventsMStar"] == 25
        assert res_a["remainingBreachThresholdKStar"] == 14
        assert res_a["remainingSubjectsNRem"] == 100
        assert res_a["priorOnlyMode"] is False
        assert res_a["posteriorMean"] == 0.1139
        assert res_a["posteriorSd"] == 0.0315
        assert res_a["breachProbJeffreys"] == 0.2953
        assert res_a["breachProbUniform"] == 0.3252
        assert res_a["priorSensitivityDelta"] == 0.0299
        assert res_a["predictiveBand"] == "secondary_prob_warning"
        assert res_a["predictiveBandJeffreys"] == "secondary_prob_warning"
        assert res_a["predictiveBandUniform"] == "secondary_prob_warning"
        assert res_a["observedCrossedSecondaryLimit"] is True
        assert res_a["observedCrossedActionLimit"] is False
        assert res_a["observedThresholdStatus"] == "secondary_limit_breached"
        assert res_a["temporalDriftDetected"] is True
        assert res_a["driftZ"] == 2.2372

        # Scenario B: y=4, n=40, N=200
        res_b = compute_qtl_predictive(
            observed_events=4,
            evaluated_subjects=40,
            planned_total_subjects=200,
            warning_threshold=0.0625,
            action_threshold=0.125,
            unit="proportion",
        )
        assert res_b["minBreachEventsMStar"] == 25
        assert res_b["remainingBreachThresholdKStar"] == 21
        assert res_b["posteriorMean"] == 0.1098
        assert res_b["posteriorSd"] == 0.0482
        assert res_b["breachProbJeffreys"] == 0.3261
        assert res_b["breachProbUniform"] == 0.3898
        assert res_b["priorSensitivityDelta"] == 0.0637
        assert res_b["predictiveBand"] == "secondary_prob_warning"

        # Scenario C: y=16, n=120, N=200
        res_c = compute_qtl_predictive(
            observed_events=16,
            evaluated_subjects=120,
            planned_total_subjects=200,
            warning_threshold=0.0625,
            action_threshold=0.125,
            unit="proportion",
        )
        assert res_c["remainingBreachThresholdKStar"] == 9
        assert res_c["breachProbJeffreys"] == 0.7134
        assert res_c["breachProbUniform"] == 0.7341
        assert res_c["predictiveBand"] == "action_prob_alert"
        assert res_c["observedCrossedActionLimit"] is True

        # Scenario D: y=25, n=200, N=200 (N_rem = 0, exact indicator 1.0)
        res_d = compute_qtl_predictive(
            observed_events=25,
            evaluated_subjects=200,
            planned_total_subjects=200,
            warning_threshold=0.0625,
            action_threshold=0.125,
            unit="proportion",
        )
        assert res_d["remainingSubjectsNRem"] == 0
        assert res_d["remainingBreachThresholdKStar"] == 0
        assert res_d["breachProbJeffreys"] == 1.0
        assert res_d["breachProbUniform"] == 1.0
        assert res_d["predictiveBand"] == "action_prob_alert"

        # Completed non-breach boundary: y=24, n=200, N=200 (N_rem = 0, exact indicator 0.0)
        res_d_below = compute_qtl_predictive(
            observed_events=24,
            evaluated_subjects=200,
            planned_total_subjects=200,
            warning_threshold=0.0625,
            action_threshold=0.125,
            unit="proportion",
        )
        assert res_d_below["breachProbJeffreys"] == 0.0
        assert res_d_below["breachProbUniform"] == 0.0
        assert res_d_below["predictiveBand"] == "within_secondary_limit"

        # Scenario E: y=0, n=50, N=200
        res_e = compute_qtl_predictive(
            observed_events=0,
            evaluated_subjects=50,
            planned_total_subjects=200,
            warning_threshold=0.0625,
            action_threshold=0.125,
            unit="proportion",
        )
        assert res_e["remainingBreachThresholdKStar"] == 25
        assert res_e["posteriorMean"] == 0.0098
        assert res_e["breachProbJeffreys"] == 0.0001
        assert res_e["predictiveBand"] == "within_secondary_limit"

    def test_n_zero_prior_only_mode_no_division_by_zero(self):
        res = compute_qtl_predictive(
            observed_events=0,
            evaluated_subjects=0,
            planned_total_subjects=200,
            warning_threshold=0.0625,
            action_threshold=0.125,
            unit="proportion",
        )
        assert res["priorOnlyMode"] is True
        assert res["observedRate"] is None
        assert res["observedThresholdStatus"] == "no_evaluated_subjects"
        assert res["observedCrossedSecondaryLimit"] is False
        assert res["observedCrossedActionLimit"] is False
        assert res["posteriorMean"] == 0.5
        assert res["posteriorSd"] == 0.3536
        assert res["breachProbJeffreys"] == 0.7714
        assert res["breachProbUniform"] == 0.8756
        assert res["temporalDriftDetected"] is False
        assert res["driftZ"] is None

    def test_impossible_and_guaranteed_remaining_boundaries(self):
        # Guaranteed breach already: y=26 >= M*=25 while N_rem=100
        guaranteed = compute_qtl_predictive(
            observed_events=26,
            evaluated_subjects=100,
            planned_total_subjects=200,
            warning_threshold=0.0625,
            action_threshold=0.125,
            unit="proportion",
        )
        assert guaranteed["remainingBreachThresholdKStar"] == 0
        assert guaranteed["breachProbJeffreys"] == 1.0
        assert guaranteed["breachProbUniform"] == 1.0

        # Impossible to reach M*=25: y=0, n=190, N_rem=10 < k*=25
        impossible = compute_qtl_predictive(
            observed_events=0,
            evaluated_subjects=190,
            planned_total_subjects=200,
            warning_threshold=0.0625,
            action_threshold=0.125,
            unit="proportion",
        )
        assert impossible["remainingBreachThresholdKStar"] == 25
        assert impossible["breachProbJeffreys"] == 0.0
        assert impossible["breachProbUniform"] == 0.0

    def test_engine_rejects_invalid_inputs_fail_closed(self):
        base = dict(
            observed_events=5,
            evaluated_subjects=50,
            planned_total_subjects=200,
            warning_threshold=0.0625,
            action_threshold=0.125,
            unit="proportion",
        )
        for bad_kwargs, expected_code in [
            ({"unit": "SD"}, "UNSUPPORTED_QTL_UNIT"),
            ({"unit": "%"}, "UNSUPPORTED_QTL_UNIT"),
            ({"unit": "百分比"}, "UNSUPPORTED_QTL_UNIT"),
            ({"evaluated_subjects": 201}, "EVALUATED_EXCEEDS_PLANNED"),
            ({"observed_events": 51}, "EVENTS_EXCEEDS_EVALUATED"),
            ({"observed_events": -1}, "NEGATIVE_COUNT"),
            ({"evaluated_subjects": -1}, "NEGATIVE_COUNT"),
            ({"planned_total_subjects": 0}, "INVALID_PLANNED_TOTAL"),
            ({"planned_total_subjects": -10}, "INVALID_PLANNED_TOTAL"),
            ({"action_threshold": 0.0}, "INVALID_QTL_THRESHOLD"),
            ({"action_threshold": 1.0}, "INVALID_QTL_THRESHOLD"),
            ({"action_threshold": 1.2}, "INVALID_QTL_THRESHOLD"),
            ({"warning_threshold": 0.125, "action_threshold": 0.125}, "INVALID_QTL_THRESHOLD"),
            ({"warning_threshold": -0.01}, "INVALID_QTL_THRESHOLD"),
            ({"custom_prior": (0.0, 0.5)}, "INVALID_PRIOR_PARAMETER"),
            ({"custom_prior": (-0.5, 0.5)}, "INVALID_PRIOR_PARAMETER"),
            ({"custom_prior": (0.5, 0.0)}, "INVALID_PRIOR_PARAMETER"),
            ({"custom_prior": (float("nan"), 0.5)}, "INVALID_PRIOR_PARAMETER"),
            ({"default_prior": "laplace"}, "INVALID_PRIOR_SELECTION"),
        ]:
            with pytest.raises(RbqmError) as exc:
                compute_qtl_predictive(**{**base, **bad_kwargs})
            assert exc.value.status == 422
            assert exc.value.code == expected_code

    def test_temporal_drift_validation_and_direction_specific_copy(self):
        # D-01 positive: upward drift (2/50 -> 9/50, z = +2.2372) keeps worsening review prompt
        up = compute_temporal_drift(
            observed_events=11,
            evaluated_subjects=100,
            stage_halves={"earlyEvents": 2, "earlyEvaluated": 50, "lateEvents": 9, "lateEvaluated": 50},
        )
        assert up["available"] is True
        assert up["temporalDriftDetected"] is True
        assert up["driftZ"] == 2.2372
        assert "后半程上升" in up["interpretation"]
        assert "请人工核查近期偏离恶化或方案变化。" in up["interpretation"]

        # D-01 negative: downward drift (9/50 -> 2/50 and 12/50 -> 1/50) MUST NOT say 近期偏离恶化
        rev = compute_temporal_drift(
            observed_events=11,
            evaluated_subjects=100,
            stage_halves={"earlyEvents": 9, "earlyEvaluated": 50, "lateEvents": 2, "lateEvaluated": 50},
        )
        assert rev["available"] is True
        assert rev["temporalDriftDetected"] is True
        assert rev["driftZ"] == -2.2372
        assert "后半程下降" in rev["interpretation"]
        assert "近期偏离恶化" not in rev["interpretation"]
        assert "请人工核查是否属实际改善、延迟上报/裁决积压或方案变化。" in rev["interpretation"]

        drop_severe = compute_temporal_drift(
            observed_events=13,
            evaluated_subjects=100,
            stage_halves={"earlyEvents": 12, "earlyEvaluated": 50, "lateEvents": 1, "lateEvaluated": 50},
        )
        assert drop_severe["temporalDriftDetected"] is True
        assert drop_severe["driftZ"] == -3.2709
        assert "后半程下降" in drop_severe["interpretation"]
        assert "近期偏离恶化" not in drop_severe["interpretation"]
        assert "请人工核查是否属实际改善、延迟上报/裁决积压或方案变化。" in drop_severe["interpretation"]

        # D-02: unavailable stage halves yields available=False, driftZ=None
        unavail = compute_temporal_drift(
            observed_events=10,
            evaluated_subjects=80,
            stage_halves=None,
        )
        assert unavail["available"] is False
        assert unavail["temporalDriftDetected"] is False
        assert unavail["driftZ"] is None

        with pytest.raises(RbqmError) as exc:
            compute_temporal_drift(
                observed_events=11,
                evaluated_subjects=100,
                stage_halves={"earlyEvents": 2, "earlyEvaluated": 40, "lateEvents": 9, "lateEvaluated": 50},
            )
        assert exc.value.status == 422
        assert exc.value.code == "INVALID_DRIFT_STAGES"


class TestQtlMonitorApiAndExports:
    @pytest.mark.parametrize(
        ("scenario_id", "expected"),
        [
            (
                "SYN-QTL-INTERIM-A",
                {
                    "minBreachEventsMStar": 25,
                    "remainingBreachThresholdKStar": 14,
                    "posteriorMean": 0.1139,
                    "posteriorSd": 0.0315,
                    "breachProbJeffreys": 0.2953,
                    "breachProbUniform": 0.3252,
                    "predictiveBand": "secondary_prob_warning",
                    "temporalDriftDetected": True,
                    "driftZ": 2.2372,
                },
            ),
            (
                "SYN-QTL-EARLY-B",
                {
                    "minBreachEventsMStar": 25,
                    "remainingBreachThresholdKStar": 21,
                    "posteriorMean": 0.1098,
                    "posteriorSd": 0.0482,
                    "breachProbJeffreys": 0.3261,
                    "breachProbUniform": 0.3898,
                    "priorSensitivityDelta": 0.0637,
                    "predictiveBand": "secondary_prob_warning",
                    "temporalDriftDetected": False,
                },
            ),
            (
                "SYN-QTL-NEAR-C",
                {
                    "minBreachEventsMStar": 25,
                    "remainingBreachThresholdKStar": 9,
                    "breachProbJeffreys": 0.7134,
                    "breachProbUniform": 0.7341,
                    "predictiveBand": "action_prob_alert",
                    "temporalDriftDetected": False,
                },
            ),
            (
                "SYN-QTL-DONE-D",
                {
                    "minBreachEventsMStar": 25,
                    "remainingSubjectsNRem": 0,
                    "remainingBreachThresholdKStar": 0,
                    "breachProbJeffreys": 1.0,
                    "breachProbUniform": 1.0,
                    "predictiveBand": "action_prob_alert",
                    "temporalDriftDetected": False,
                },
            ),
            (
                "SYN-QTL-ZERO-E",
                {
                    "minBreachEventsMStar": 25,
                    "remainingBreachThresholdKStar": 25,
                    "posteriorMean": 0.0098,
                    "breachProbJeffreys": 0.0001,
                    "predictiveBand": "within_secondary_limit",
                    "temporalDriftDetected": False,
                },
            ),
        ],
    )
    def test_rbqm_source_all_five_scenarios_and_zero_writeback(self, scenario_id: str, expected: dict[str, Any]):
        before = _snapshot_both_stores()
        res = client.get(
            f"/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId={scenario_id}"
        )
        assert res.status_code == 200
        body = res.json()
        assert body["ok"] is True
        assert body["isSynthetic"] is True
        assert body["dataSourceMode"] == "synthetic"
        assert body["fallbackActive"] is False

        data = body["data"]
        assert data["isSynthetic"] is True
        assert data["readOnly"] is True
        assert data["writesThresholds"] is False
        assert data["autoCreateRiskDisabled"] is True
        assert data["physicalSeparationMaintained"] is True
        assert data["fellBackToRbqm"] is False
        assert data["hasApprovedProportionQtl"] is True
        assert data["sourceStore"] == "rbqm"
        assert data["sourceStoreLabel"] == "RBQM 阈值库"
        assert data["priorSelectionStatus"] == PRIOR_SELECTION_STATUS
        assert data["priorSelectionDecisionRef"] == PRIOR_SELECTION_DECISION_REF
        assert data["readOnlyPriorViewSwitchEnabled"] is True
        assert "msg_01MBB20C8W4EHN2EKTS9DJKF7P" in data["priorSelectionNote"]
        assert "msg_01MBB20CAP70JE5BCHD27KJJSC" in data["priorSelectionNote"]
        assert "默认采用 Jeffreys Beta(0.5, 0.5)" in data["priorSelectionNote"]
        serialized = json.dumps(body, ensure_ascii=False)
        for stale in ("尚无最终定案", "尚未在原评审线程最终定案", "待原评审线程定案", "可逆试验假设", "provisional_experimental_assumption"):
            assert stale not in serialized

        for key, value in expected.items():
            assert data[key] == value, f"{scenario_id}: mismatch on {key}: {data[key]} != {value}"

        assert _snapshot_both_stores() == before

    def test_reversible_prior_selection_uniform_vs_jeffreys_always_side_by_side(self):
        res_j = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-EARLY-B&defaultPrior=jeffreys"
        )
        res_u = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-EARLY-B&defaultPrior=uniform"
        )
        assert res_j.status_code == 200
        assert res_u.status_code == 200
        dj = res_j.json()["data"]
        du = res_u.json()["data"]

        assert dj["activePrior"] == "jeffreys"
        assert du["activePrior"] == "uniform"
        assert dj["posteriorMean"] == 0.1098
        assert du["posteriorMean"] == 0.119
        # Both priors remain identical and side-by-side regardless of active reference toggle
        assert dj["breachProbJeffreys"] == du["breachProbJeffreys"] == 0.3261
        assert dj["breachProbUniform"] == du["breachProbUniform"] == 0.3898
        assert dj["predictiveBandJeffreys"] == du["predictiveBandJeffreys"] == "secondary_prob_warning"
        assert dj["predictiveBandUniform"] == du["predictiveBandUniform"] == "secondary_prob_warning"
        assert dj["readOnlyPriorViewSwitchEnabled"] is True
        assert du["readOnlyPriorViewSwitchEnabled"] is True
        assert dj["priorSelectionStatus"] == du["priorSelectionStatus"] == PRIOR_SELECTION_STATUS

    def test_http_n_zero_prior_only_mode(self):
        before = _snapshot_both_stores()
        res = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-ZERO-E&observedEvents=0&evaluatedSubjects=0"
        )
        assert res.status_code == 200
        data = res.json()["data"]
        assert data["priorOnlyMode"] is True
        assert data["observedRate"] is None
        assert data["breachProbJeffreys"] == 0.7714
        assert data["breachProbUniform"] == 0.8756
        assert data["temporalDriftDetected"] is False
        assert data["driftZ"] is None
        assert _snapshot_both_stores() == before

    def test_export_json_and_markdown_consistency_and_zero_writeback(self):
        before = _snapshot_both_stores()
        live = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-INTERIM-A"
        ).json()["data"]

        json_res = client.get(
            "/api/rbqm/qtl-monitor/export?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-INTERIM-A&format=json"
        )
        assert json_res.status_code == 200
        assert "attachment; filename=" in json_res.headers.get("content-disposition", "")
        exported_json = json_res.json()
        assert exported_json["ok"] is True
        assert exported_json["format"] == "json"
        assert exported_json["breachProbJeffreys"] == live["breachProbJeffreys"] == 0.2953
        assert exported_json["breachProbUniform"] == live["breachProbUniform"] == 0.3252
        assert exported_json["minBreachEventsMStar"] == live["minBreachEventsMStar"] == 25
        assert exported_json["remainingBreachThresholdKStar"] == live["remainingBreachThresholdKStar"] == 14
        assert exported_json["temporalDriftDetected"] is True
        assert exported_json["driftZ"] == 2.2372
        assert exported_json["exchangeabilityDisclaimer"] == EXCHANGEABILITY_DISCLAIMER
        assert exported_json["priorSelectionStatus"] == PRIOR_SELECTION_STATUS
        assert exported_json["priorSelectionDecisionRef"] == PRIOR_SELECTION_DECISION_REF
        assert exported_json["priorSelectionNote"] == PRIOR_SELECTION_NOTE
        assert exported_json["readOnlyPriorViewSwitchEnabled"] is True

        md_res = client.get(
            "/api/rbqm/qtl-monitor/export?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-INTERIM-A&format=markdown"
        )
        assert md_res.status_code == 200
        assert md_res.headers["content-type"] == "text/markdown; charset=utf-8"
        assert "attachment; filename=" in md_res.headers.get("content-disposition", "")
        md = md_res.text
        for required_token in (
            DISCLAIMER,
            ARCHIVE_WATERMARK,
            EXCHANGEABILITY_DISCLAIMER,
            PRIOR_SELECTION_NOTE,
            PRIOR_SELECTION_STATUS,
            PRIOR_SELECTION_DECISION_REF,
            DEMO_BAND_DISCLAIMER,
            "SYN-STUDY-001",
            "SYN-QTL-INTERIM-A",
            "- countsOverridden: false",
            "- driftAvailable: true",
            "breachProbJeffreys: 0.2953",
            "breachProbUniform: 0.3252",
            "minBreachEventsMStar (M*): 25",
            "remainingBreachThresholdKStar (k*): 14",
            "temporalDriftDetected: true",
            "driftZ: 2.2372",
            "默认弱信息先验（已确认选型）",
        ):
            assert required_token in md
        assert "已由自定义查询参数覆盖计数" not in md
        for stale in ("尚无最终定案", "尚未在原评审线程最终定案", "待原评审线程定案", "可逆试验假设", "provisional_experimental_assumption"):
            assert stale not in md

        # D-05 + D-02: countsOverridden=true must surface override flag, scenario annotation, and driftAvailable=false in Markdown
        override_json_res = client.get(
            "/api/rbqm/qtl-monitor/export?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-INTERIM-A&observedEvents=10&evaluatedSubjects=80&format=json"
        )
        assert override_json_res.status_code == 200
        override_json = override_json_res.json()
        assert override_json["countsOverridden"] is True
        assert override_json["drift"]["available"] is False

        override_md_res = client.get(
            "/api/rbqm/qtl-monitor/export?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-INTERIM-A&observedEvents=10&evaluatedSubjects=80&format=markdown"
        )
        assert override_md_res.status_code == 200
        override_md = override_md_res.text
        assert "- countsOverridden: true" in override_md
        assert "已由自定义查询参数覆盖计数，非默认情景原始计数" in override_md
        assert "- driftAvailable: false" in override_md
        assert "- driftZ: null" in override_md
        assert _snapshot_both_stores() == before


class TestDualStoreIsolationCtq:
    def test_ctq_empty_state_never_silently_falls_back_to_rbqm(self):
        before = _snapshot_both_stores()
        res = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=ctq&scenarioId=SYN-QTL-INTERIM-A"
        )
        assert res.status_code == 200
        data = res.json()["data"]
        assert data["sourceStore"] == "ctq"
        assert data["sourceStoreLabel"] == "CtQ 已批计划"
        assert data["hasApprovedProportionQtl"] is False
        assert data["fellBackToRbqm"] is False
        assert data["physicalSeparationMaintained"] is True
        assert data["emptyStateReason"] == "NO_APPROVED_CTQ_PLAN"
        assert "RBQM" in data["emptyStateMessage"]
        assert data["threshold"] is None
        assert data["breachProbJeffreys"] is None
        assert data["breachProbUniform"] is None

        # Markdown export in empty state also returns 200 without falling back to RBQM
        md_res = client.get(
            "/api/rbqm/qtl-monitor/export?studyId=SYN-STUDY-001&sourceStore=ctq&scenarioId=SYN-QTL-INTERIM-A&format=markdown"
        )
        assert md_res.status_code == 200
        assert "hasApprovedProportionQtl: false" in md_res.text
        assert "fellBackToRbqm: false" in md_res.text
        assert "NO_APPROVED_CTQ_PLAN" in md_res.text
        assert _snapshot_both_stores() == before

    def test_ctq_approved_non_proportion_qtl_returns_explicit_empty_state_no_conversion(self):
        _approve_ctq_protocol(
            PERCENT_ONLY_CTQ_PROTOCOL,
            [
                {
                    "candidateId": "QTL-01",
                    "accept": True,
                    "monitoringMethod": "CENTRAL_REVIEW",
                    "warningThreshold": 6.0,
                    "actionThreshold": 12.0,
                }
            ],
        )
        before = _snapshot_both_stores()
        res = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=ctq&scenarioId=SYN-QTL-INTERIM-A"
        )
        assert res.status_code == 200
        data = res.json()["data"]
        assert data["hasApprovedProportionQtl"] is False
        assert data["fellBackToRbqm"] is False
        assert data["emptyStateReason"] == "NO_PROPORTION_QTL_IN_CTQ_PLAN"
        assert data["sourceRecord"]["nonProportionQtlCount"] == 1
        assert data["sourceRecord"]["nonProportionQtls"][0]["unit"] == "百分比"

        # Explicitly requesting the non-proportion metric fails closed 422
        metric_res = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=ctq&metric=important_pd_proportion"
        )
        assert metric_res.status_code == 422
        assert metric_res.json()["code"] == "UNSUPPORTED_QTL_UNIT"
        assert _snapshot_both_stores() == before

    def test_ctq_approved_kri_only_plan_returns_explicit_empty_state(self):
        _approve_ctq_protocol(
            KRI_ONLY_CTQ_PROTOCOL,
            [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "monitoringMethod": "CENTRAL_REVIEW",
                    "warningThreshold": 4.0,
                    "actionThreshold": 9.0,
                }
            ],
        )
        before = _snapshot_both_stores()
        res = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=ctq&scenarioId=SYN-QTL-INTERIM-A"
        )
        assert res.status_code == 200
        data = res.json()["data"]
        assert data["hasApprovedProportionQtl"] is False
        assert data["emptyStateReason"] == "NO_STUDY_QTL_IN_CTQ_PLAN"
        assert data["fellBackToRbqm"] is False
        assert _snapshot_both_stores() == before

    def test_ctq_approved_proportion_qtl_uses_ctq_thresholds_independently_of_rbqm(self):
        approved = _approve_ctq_protocol(
            PROPORTION_CTQ_PROTOCOL,
            [
                {
                    "candidateId": "QTL-01",
                    "accept": True,
                    "monitoringMethod": "CENTRAL_REVIEW",
                    "warningThreshold": 0.05,
                    "actionThreshold": 0.10,
                }
            ],
        )
        version_id = approved["activeVersionId"]
        before = _snapshot_both_stores()

        # CtQ has actionThreshold=0.10 (M* = 20), whereas RBQM still has actionThreshold=0.125 (M* = 25)
        ctq_res = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=ctq&scenarioId=SYN-QTL-INTERIM-A"
        )
        rbqm_res = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm&scenarioId=SYN-QTL-INTERIM-A"
        )
        assert ctq_res.status_code == 200
        assert rbqm_res.status_code == 200

        ctq_data = ctq_res.json()["data"]
        rbqm_data = rbqm_res.json()["data"]
        assert ctq_data["hasApprovedProportionQtl"] is True
        assert ctq_data["sourceStore"] == "ctq"
        assert ctq_data["sourceRecord"]["versionId"] == version_id
        assert ctq_data["threshold"]["actionThreshold"] == 0.10
        assert ctq_data["threshold"]["warningThreshold"] == 0.05
        assert ctq_data["minBreachEventsMStar"] == 20
        assert ctq_data["remainingBreachThresholdKStar"] == 9
        assert ctq_data["observedCrossedActionLimit"] is True  # 11/100 = 0.11 >= 0.10

        # RBQM remains completely untouched at 0.125 / M*=25
        assert rbqm_data["threshold"]["actionThreshold"] == 0.125
        assert rbqm_data["minBreachEventsMStar"] == 25
        assert ctq_data["breachProbJeffreys"] > rbqm_data["breachProbJeffreys"]
        assert _snapshot_both_stores() == before

    @pytest.mark.parametrize(
        "corrupted_content",
        [
            "{not valid json",
            '{"versions": [], "version_order": []}',
            '{"versions": {"MP-0001": {"studyCode": "SYN-STUDY-001", "status": "approved", "approvalStatus": "approved", "versionId": "MP-0001", "studyQtls": "not-a-list"}}, "version_order": ["MP-0001"]}',
            '{"versions": {"MP-0001": {"studyCode": "SYN-STUDY-001", "status": "approved", "approvalStatus": "approved", "versionId": "MP-0001", "studyQtls": [{"metric": "", "unit": "proportion", "warningThreshold": 0.05, "actionThreshold": 0.1}]}}, "version_order": ["MP-0001"]}',
            '{"versions": {"MP-0001": {"studyCode": "SYN-STUDY-001", "status": "approved", "approvalStatus": "approved", "versionId": "MP-0001", "studyQtls": [{"metric": "important_pd_proportion", "unit": "proportion", "warningThreshold": NaN, "actionThreshold": 0.1}]}}, "version_order": ["MP-0001"]}',
            '{"versions": {"MP-0001": {"studyCode": "SYN-STUDY-001", "status": "approved", "approvalStatus": "approved", "versionId": "MP-0001", "studyQtls": []}}, "versions": {}, "version_order": ["MP-0001"]}',
        ],
    )
    def test_corrupted_ctq_store_fails_closed_422_without_rbqm_fallback(self, corrupted_content: str):
        path = ctq_store_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(corrupted_content, encoding="utf-8")
        raw_before = path.read_bytes()

        res = client.get(
            "/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=ctq&scenarioId=SYN-QTL-INTERIM-A"
        )
        assert res.status_code == 422
        assert res.json()["ok"] is False
        assert res.json()["code"] == "CORRUPTED_CTQ_STORE"
        assert path.read_bytes() == raw_before


class TestFailClosedHttp422:
    @pytest.mark.parametrize(
        ("path", "raw_query", "expected_code"),
        [
            ("/api/rbqm/qtl-monitor", b"studyId=REAL-STUDY-001", "NON_SYNTHETIC_STUDY"),
            ("/api/rbqm/qtl-monitor", b"studyId=STUDY-001", "NON_SYNTHETIC_STUDY"),
            ("/api/rbqm/qtl-monitor", b"sourceStore=merged", "INVALID_SOURCE_STORE"),
            ("/api/rbqm/qtl-monitor", b"scenarioId=SYN-QTL-UNKNOWN", "UNKNOWN_SCENARIO_ID"),
            ("/api/rbqm/qtl-monitor", b"defaultPrior=haldane", "INVALID_PRIOR_SELECTION"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&unknown=1", "UNKNOWN_QUERY_PARAM"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&format=json", "UNKNOWN_QUERY_PARAM"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&studyId=SYN-STUDY-001", "DUPLICATE_QUERY_PARAM"),
            ("/api/rbqm/qtl-monitor", b"sourceStore=rbqm&sourceStore=ctq", "DUPLICATE_QUERY_PARAM"),
            ("/api/rbqm/qtl-monitor", b"%73tudyId=SYN-STUDY-001", "INVALID_QTL_MONITOR_QUERY"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001+extra", "INVALID_QTL_MONITOR_QUERY"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&evaluatedSubjects=201", "EVALUATED_EXCEEDS_PLANNED"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&observedEvents=101&evaluatedSubjects=100", "EVENTS_EXCEEDS_EVALUATED"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&observedEvents=-1", "NEGATIVE_COUNT"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&evaluatedSubjects=-5", "NEGATIVE_COUNT"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&plannedTotalSubjects=0", "INVALID_PLANNED_TOTAL"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&priorAlpha=0&priorBeta=0.5", "INVALID_PRIOR_PARAMETER"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&priorAlpha=-0.5&priorBeta=0.5", "INVALID_PRIOR_PARAMETER"),
            ("/api/rbqm/qtl-monitor", b"studyId=SYN-STUDY-001&priorAlpha=0.5", "INCOMPLETE_PRIOR_PAIR"),
            ("/api/rbqm/qtl-monitor/export", b"studyId=SYN-STUDY-001&format=pdf", "INVALID_EXPORT_FORMAT"),
            ("/api/rbqm/qtl-monitor/export", b"studyId=SYN-STUDY-001&format=json&format=markdown", "DUPLICATE_QUERY_PARAM"),
            ("/api/rbqm/qtl-monitor/export", b"studyId=SYN-STUDY-001&format=%6darkdown", "INVALID_QTL_MONITOR_QUERY"),
        ],
    )
    def test_raw_query_fail_closed_422_and_zero_writeback(
        self,
        path: str,
        raw_query: bytes,
        expected_code: str,
    ):
        before = _snapshot_both_stores()
        status_code, payload = _raw_asgi_get(path, raw_query)
        assert status_code == 422, f"{raw_query!r} -> {status_code}: {payload}"
        assert payload["ok"] is False
        assert payload["code"] == expected_code
        assert _snapshot_both_stores() == before

    def test_non_proportion_unit_and_out_of_range_theta_fail_closed_422_from_store(self):
        # Save a study_qtl rule with unit="SD" in RBQM Store -> HTTP 422 UNSUPPORTED_QTL_UNIT
        save_sd = client.post(
            "/api/rbqm/thresholds",
            json={
                "operator": "合成质控员",
                "studyId": "SYN-STUDY-001",
                "rules": [
                    {
                        "scope": "study_qtl",
                        "ctqId": "CTQ-PD",
                        "metric": "important_pd_sd",
                        "dimension": "IMPORTANT_PD_SD",
                        "unit": "SD",
                        "warningThreshold": 2.0,
                        "actionThreshold": 3.0,
                        "weight": 0.4,
                        "rationale": "合成非比例单位测试",
                    }
                ],
            },
        )
        assert save_sd.status_code == 200
        res_sd = client.get("/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm")
        assert res_sd.status_code == 422
        assert res_sd.json()["code"] == "UNSUPPORTED_QTL_UNIT"

        # Save a study_qtl rule with actionThreshold=1.0 (not strictly in (0,1)) -> HTTP 422 INVALID_QTL_THRESHOLD
        save_one = client.post(
            "/api/rbqm/thresholds",
            json={
                "operator": "合成质控员",
                "studyId": "SYN-STUDY-001",
                "rules": [
                    {
                        "scope": "study_qtl",
                        "ctqId": "CTQ-PD",
                        "metric": "important_pd_proportion",
                        "dimension": "IMPORTANT_PD_PROPORTION",
                        "unit": "proportion",
                        "warningThreshold": 0.5,
                        "actionThreshold": 1.0,
                        "weight": 0.4,
                        "rationale": "合成越界比例上限测试",
                    }
                ],
            },
        )
        assert save_one.status_code == 200
        res_one = client.get("/api/rbqm/qtl-monitor?studyId=SYN-STUDY-001&sourceStore=rbqm")
        assert res_one.status_code == 422
        assert res_one.json()["code"] == "INVALID_QTL_THRESHOLD"

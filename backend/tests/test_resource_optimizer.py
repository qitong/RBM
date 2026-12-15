"""Locked verification suite for RBM-1130-F5 synthetic resource-constrained threshold optimizer."""

from __future__ import annotations

import json
import os
from copy import deepcopy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import _STORE as ctq_memory_store, reset_store as reset_ctq
from src.rbqm.resource_optimizer import (
    BUDGET_UNIT,
    BUDGET_UNIT_LABEL,
    DEFAULT_DEMO_MAX_SIGNALS,
    MAX_DEMO_SIGNAL_BUDGET,
    SYNTHETIC_OPTIMIZER_SEED,
    SYNTHETIC_OPTIMIZER_STUDY_ID,
    evaluate_resource_optimizer,
)
from src.rbqm.service import RbqmError, get_store as get_rbqm_store, reset_store as reset_rbqm

client = TestClient(app)
PROTOCOL_FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"


@pytest.fixture(autouse=True)
def _isolated_stores(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "ctq_plan.json"))
    reset_ctq()
    reset_rbqm()
    yield
    reset_ctq()
    reset_rbqm()


def test_benchmark_catalog_monotonicity_units_and_determinism():
    first = evaluate_resource_optimizer()
    second = evaluate_resource_optimizer(SYNTHETIC_OPTIMIZER_STUDY_ID, DEFAULT_DEMO_MAX_SIGNALS)
    assert first == second
    assert first["isSynthetic"] is True
    assert first["readOnly"] is True
    assert first["studyId"] == "SYN-STUDY-OPT-001"
    assert first["seed"] == 42 == SYNTHETIC_OPTIMIZER_SEED
    assert first["budgetUnit"] == "reviewable_signals" == BUDGET_UNIT
    assert first["budgetUnitLabel"] == "最大可复核信号条数" == BUDGET_UNIT_LABEL
    assert first["totalGridCombinations"] == 729

    serialized = json.dumps(first, ensure_ascii=False)
    assert "监查人时" not in serialized
    assert "simulatedAnnealing" not in serialized

    indicators = first["indicators"]
    assert len(indicators) == 6
    hard_floor_ids = [ind["id"] for ind in indicators if ind["hardFloorTier"] == "medium"]
    operational_ids = [ind["id"] for ind in indicators if ind["hardFloorTier"] is None]
    assert len(hard_floor_ids) == 3
    assert len(operational_ids) == 3

    for ind in indicators:
        assert ind["id"].startswith("SYN-")
        wide = ind["tiers"]["wide"]
        medium = ind["tiers"]["medium"]
        strict = ind["tiers"]["strict"]

        for tier_obj in (wide, medium, strict):
            assert isinstance(tier_obj["reviewSignals"], int) and tier_obj["reviewSignals"] > 0
            assert isinstance(tier_obj["highRiskSignals"], int) and tier_obj["highRiskSignals"] >= 0
            assert isinstance(tier_obj["falsePositiveSignals"], int) and tier_obj["falsePositiveSignals"] >= 0
            assert tier_obj["highRiskSignals"] + tier_obj["falsePositiveSignals"] == tier_obj["reviewSignals"]
            assert isinstance(tier_obj["weightedCoverage"], int) and tier_obj["weightedCoverage"] > 0

        assert wide["reviewSignals"] < medium["reviewSignals"] < strict["reviewSignals"]
        assert wide["weightedCoverage"] < medium["weightedCoverage"] < strict["weightedCoverage"]

        if ind["hardFloorTier"] == "medium":
            assert ind["hardFloorProtected"] is True
            assert ind["allowedTiers"] == ["medium", "strict"]
            assert wide["allowed"] is False
            assert medium["allowed"] is True and strict["allowed"] is True
        else:
            assert ind["hardFloorProtected"] is False
            assert ind["allowedTiers"] == ["wide", "medium", "strict"]
            assert wide["allowed"] is True and medium["allowed"] is True and strict["allowed"] is True


def test_four_preset_scenarios_and_b_trap_local_search_strictly_beats_greedy():
    default_resp = client.get("/api/rbqm/resource-optimizer")
    assert default_resp.status_code == 200
    payload = default_resp.json()
    assert payload["ok"] is True
    assert payload["isSynthetic"] is True
    data = payload["data"]

    presets = {item["id"]: item for item in data["presetScenarios"]}
    assert set(presets.keys()) == {
        "infeasible_hard_floor",
        "tight_budget_baseline_exceeded",
        "greedy_trap_local_search_jump",
        "ample_budget_diminishing_returns",
    }

    # 1. Hard-floor infeasible preset
    infeasible_budget = presets["infeasible_hard_floor"]["maxSignals"]
    infeasible = client.get(
        "/api/rbqm/resource-optimizer",
        params={"studyId": "SYN-STUDY-OPT-001", "maxSignals": str(infeasible_budget)},
    ).json()["data"]
    assert 1 <= infeasible_budget < infeasible["minimumRequiredSignals"]
    assert infeasible["feasible"] is False
    assert infeasible["infeasibleReasonCode"] == "BUDGET_BELOW_HARD_CONSTRAINTS"
    assert infeasible["shortfallSignals"] == infeasible["minimumRequiredSignals"] - infeasible_budget
    assert infeasible["greedy"] is None
    assert infeasible["localSearch"] is None
    assert infeasible["exactBenchmark"] is None
    assert infeasible["baselineMedium"] is None

    # 2. Tight budget where conventional all-medium baseline exceeds budget, optimizer stays feasible
    tight_budget = presets["tight_budget_baseline_exceeded"]["maxSignals"]
    tight = client.get(
        "/api/rbqm/resource-optimizer",
        params={"studyId": "SYN-STUDY-OPT-001", "maxSignals": str(tight_budget)},
    ).json()["data"]
    assert tight["minimumRequiredSignals"] <= tight_budget < tight["baselineMediumSignals"]
    assert tight["feasible"] is True
    assert tight["baselineMedium"]["withinBudget"] is False
    assert tight["baselineMedium"]["usedSignals"] > tight_budget
    assert tight["baselineMedium"]["overBudgetSignals"] == tight["baselineMedium"]["usedSignals"] - tight_budget
    assert tight["greedy"]["withinBudget"] is True
    assert tight["greedy"]["usedSignals"] <= tight_budget
    assert tight["localSearch"]["withinBudget"] is True
    assert tight["localSearch"]["usedSignals"] <= tight_budget

    # 3. B_trap: greedy trapped in strict local sub-optimum, localSearch jumps via 1-down-2-up swap
    trap_budget = presets["greedy_trap_local_search_jump"]["maxSignals"]
    trap = client.get(
        "/api/rbqm/resource-optimizer",
        params={"studyId": "SYN-STUDY-OPT-001", "maxSignals": str(trap_budget)},
    ).json()["data"]
    assert trap["feasible"] is True
    greedy = trap["greedy"]
    local_search = trap["localSearch"]
    exact = trap["exactBenchmark"]

    assert greedy["weightedCoverage"] < local_search["weightedCoverage"] <= exact["weightedCoverage"]
    assert local_search["weightedCoverage"] == exact["weightedCoverage"]
    assert greedy["gapToExact"] == exact["weightedCoverage"] - greedy["weightedCoverage"] > 0
    assert local_search["gapToExact"] == 0
    assert local_search["optimalityRatio"] == 1.0
    assert local_search["netGainVsGreedy"] == local_search["weightedCoverage"] - greedy["weightedCoverage"] > 0
    assert len(local_search["improvementSteps"]) >= 1
    first_step = local_search["improvementSteps"][0]
    assert len(first_step["relaxed"]) == 1
    assert len(first_step["tightened"]) >= 1
    assert first_step["netCoverageGain"] > 0
    assert "放宽" in first_step["explanation"]
    assert "信号" in first_step["explanation"]

    # 4. Ample budget preset: high coverage & diminishing returns
    ample_budget = presets["ample_budget_diminishing_returns"]["maxSignals"]
    ample = client.get(
        "/api/rbqm/resource-optimizer",
        params={"studyId": "SYN-STUDY-OPT-001", "maxSignals": str(ample_budget)},
    ).json()["data"]
    assert ample["feasible"] is True
    assert ample["localSearch"]["weightedCoverage"] > trap["localSearch"]["weightedCoverage"]
    assert ample["localSearch"]["uncoveredRiskGap"] < trap["localSearch"]["uncoveredRiskGap"]


def test_all_infeasible_and_feasible_budgets_preserve_hard_floors_and_exact_bounds():
    probe = evaluate_resource_optimizer("SYN-STUDY-OPT-001", 26)
    min_req = probe["minimumRequiredSignals"]
    assert min_req == 26

    # Every budget below minimumRequiredSignals is deterministically infeasible with no fake plans
    for b in range(1, min_req):
        res = client.get(
            "/api/rbqm/resource-optimizer",
            params={"studyId": "SYN-STUDY-OPT-001", "maxSignals": str(b)},
        )
        assert res.status_code == 200
        body = res.json()["data"]
        assert body["feasible"] is False
        assert body["infeasibleReasonCode"] == "BUDGET_BELOW_HARD_CONSTRAINTS"
        assert body["shortfallSignals"] == min_req - b
        assert len(body["hardConstraints"]) == 3
        assert body["baselineMedium"] is None
        assert body["greedy"] is None
        assert body["localSearch"] is None
        assert body["exactBenchmark"] is None

    # Every feasible budget from min_req..95 plus upper bound 10000 obeys budget & hard-floor invariants
    for b in [*range(min_req, 96), MAX_DEMO_SIGNAL_BUDGET]:
        body = evaluate_resource_optimizer("SYN-STUDY-OPT-001", b)
        assert body["feasible"] is True
        greedy = body["greedy"]
        local_search = body["localSearch"]
        exact = body["exactBenchmark"]
        baseline = body["baselineMedium"]

        assert greedy["usedSignals"] <= b
        assert local_search["usedSignals"] <= b
        assert exact["usedSignals"] <= b
        assert baseline["withinBudget"] is (baseline["usedSignals"] <= b)

        assert greedy["weightedCoverage"] <= local_search["weightedCoverage"] <= exact["weightedCoverage"]
        assert greedy["gapToExact"] == exact["weightedCoverage"] - greedy["weightedCoverage"]
        assert local_search["gapToExact"] == exact["weightedCoverage"] - local_search["weightedCoverage"]

        for plan in (baseline, greedy, local_search, exact):
            assert plan["highRiskSignals"] + plan["falsePositiveSignals"] == plan["usedSignals"]
            assert plan["weightedCoverage"] + plan["uncoveredRiskGap"] == body["maxPossibleCoverage"]
            for sel in plan["selections"]:
                if sel["hardFloorProtected"]:
                    assert sel["hardFloorTier"] == "medium"
                    assert sel["tier"] in ("medium", "strict")
                    assert sel["tier"] != "wide"


@pytest.mark.parametrize(
    "bad_study_id",
    [
        "",
        "   ",
        "REAL-STUDY-001",
        "STUDY-OPT-001",
        "syn-study-opt-001",
        "SYN-",
        "SYN-STUDY-001",
        "SYN-FICTION-MIST-001",
        "SYN-STUDY-OPT-999",
    ],
)
def test_invalid_or_non_synthetic_study_id_fails_closed_with_422(bad_study_id: str):
    res = client.get(
        "/api/rbqm/resource-optimizer",
        params={"studyId": bad_study_id, "maxSignals": "46"},
    )
    assert res.status_code == 422
    body = res.json()
    assert body["ok"] is False
    assert body["code"] == "SYNTHETIC_BENCHMARK_REQUIRED"


@pytest.mark.parametrize(
    "bad_max_signals",
    [
        "",
        "   ",
        "0",
        "000",
        "-1",
        "-46",
        "+46",
        "12.5",
        "46.0",
        "1e2",
        "true",
        "false",
        "True",
        "False",
        "null",
        "NaN",
        "Infinity",
        "abc",
        "46signals",
        "４６",
        "10001",
        "999999",
        "1000000",
        str(10**400),
        "1" + ("0" * 5000),
        "-" + ("9" * 5000),
    ],
)
def test_invalid_or_huge_max_signals_query_fails_closed_with_422_zero_500(bad_max_signals: str):
    res = client.get(
        "/api/rbqm/resource-optimizer",
        params={"studyId": "SYN-STUDY-OPT-001", "maxSignals": bad_max_signals},
    )
    assert res.status_code == 422
    body = res.json()
    assert body["ok"] is False
    assert body["code"] == "INVALID_SIGNAL_BUDGET"


def test_duplicate_query_params_and_direct_python_bad_types_fail_closed_with_422():
    dup_budget = client.get("/api/rbqm/resource-optimizer?studyId=SYN-STUDY-OPT-001&maxSignals=34&maxSignals=46")
    assert dup_budget.status_code == 422
    assert dup_budget.json()["code"] == "INVALID_SIGNAL_BUDGET"

    dup_study = client.get("/api/rbqm/resource-optimizer?studyId=SYN-STUDY-OPT-001&studyId=SYN-STUDY-OPT-001")
    assert dup_study.status_code == 422
    assert dup_study.json()["code"] == "SYNTHETIC_BENCHMARK_REQUIRED"

    for bad_direct in (True, False, 0, -5, 12.5, 10001, 10**400, 10**5000, -(10**5000)):
        with pytest.raises(RbqmError) as exc_info:
            evaluate_resource_optimizer("SYN-STUDY-OPT-001", bad_direct)  # type: ignore[arg-type]
        assert exc_info.value.status == 422
        assert exc_info.value.code == "INVALID_SIGNAL_BUDGET"


def test_zero_writeback_to_rbqm_store_and_ctq_monitoring_plan(tmp_path):
    # Populate an approved CtQ version and a pending RBQM study candidate first,
    # then verify repeated optimizer calls leave both stores bit-for-bit untouched.
    draft_resp = client.post(
        "/api/ctq/extract",
        json={"protocolText": PROTOCOL_FIXTURE.read_text(encoding="utf-8")},
    )
    assert draft_resp.status_code == 200
    draft_id = draft_resp.json()["draftId"]
    approve_resp = client.post(
        f"/api/ctq/drafts/{draft_id}/approve",
        json={
            "operator": "审阅员-合成甲",
            "decisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 4,
                    "actionThreshold": 9,
                    "monitoringMethod": "CENTRAL_REVIEW",
                },
                {"candidateId": "CD-01", "accept": False},
                {"candidateId": "QTL-01", "accept": False},
            ],
        },
    )
    assert approve_resp.status_code == 200

    exceed_resp = client.post(
        "/api/rbqm/site-exceedances",
        json={
            "operator": "中央监查员-合成",
            "observations": [
                {
                    "studyId": "SYN-STUDY-001",
                    "siteId": "SYN-SITE-101",
                    "metric": "informed_consent_sd",
                    "value": 3.5,
                    "observedAt": "2026-11-02",
                },
                {
                    "studyId": "SYN-STUDY-001",
                    "siteId": "SYN-SITE-101",
                    "metric": "informed_consent_sd",
                    "value": 3.8,
                    "observedAt": "2026-11-09",
                },
            ],
        },
    )
    assert exceed_resp.status_code == 200

    rbqm_store = get_rbqm_store()
    ctq_path = Path(os.environ["RBM_CTQ_STORE"])

    rbqm_state_before = deepcopy(rbqm_store._state)
    rbqm_tick_before = rbqm_store._tick
    rbqm_obs_before = deepcopy(rbqm_store._exceedance_observations)
    rbqm_candidates_before = deepcopy(rbqm_store.study_candidate_view())
    rbqm_thresholds_before = deepcopy(client.get("/api/rbqm/thresholds").json())
    ctq_mem_before = deepcopy(ctq_memory_store.__dict__)
    ctq_active_before = deepcopy(client.get("/api/ctq/active").json())
    ctq_versions_before = deepcopy(client.get("/api/ctq/versions").json())
    ctq_disk_before = ctq_path.read_bytes()

    # Exercise default, infeasible, tight, trap, ample, and invalid 422 calls
    assert client.get("/api/rbqm/resource-optimizer").status_code == 200
    assert client.get("/api/rbqm/resource-optimizer", params={"maxSignals": "18"}).status_code == 200
    assert client.get("/api/rbqm/resource-optimizer", params={"maxSignals": "34"}).status_code == 200
    assert client.get("/api/rbqm/resource-optimizer", params={"maxSignals": "46"}).status_code == 200
    assert client.get("/api/rbqm/resource-optimizer", params={"maxSignals": "65"}).status_code == 200
    assert client.get("/api/rbqm/resource-optimizer", params={"studyId": "REAL-01"}).status_code == 422
    assert client.get("/api/rbqm/resource-optimizer", params={"maxSignals": "1" + ("0" * 5000)}).status_code == 422

    assert rbqm_store._state == rbqm_state_before
    assert rbqm_store._tick == rbqm_tick_before
    assert rbqm_store._exceedance_observations == rbqm_obs_before
    assert rbqm_store.study_candidate_view() == rbqm_candidates_before
    assert client.get("/api/rbqm/thresholds").json() == rbqm_thresholds_before
    assert ctq_memory_store.__dict__ == ctq_mem_before
    assert client.get("/api/ctq/active").json() == ctq_active_before
    assert client.get("/api/ctq/versions").json() == ctq_versions_before
    assert ctq_path.read_bytes() == ctq_disk_before

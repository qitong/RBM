"""Cross-budget ladder and read-only brief for the approved synthetic optimizer."""

from __future__ import annotations

import os
from copy import deepcopy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import _STORE as ctq_memory_store
from src.ctq.service import reset_store as reset_ctq
from src.rbqm.budget_brief import (
    MAX_BUDGET_LADDER_TIERS,
    NON_CLINICAL_DISCLAIMER,
    build_budget_brief,
    parse_budget_brief_query,
    render_budget_brief_markdown,
)
from src.rbqm.resource_optimizer import evaluate_resource_optimizer
from src.rbqm.service import get_store as get_rbqm_store
from src.rbqm.service import reset_store as reset_rbqm

client = TestClient(app)
PROTOCOL_FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
BRIEF = "/api/rbqm/resource-optimizer/budget-brief"


@pytest.fixture(autouse=True)
def _isolated_stores(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "ctq_plan.json"))
    reset_ctq()
    reset_rbqm()
    yield
    reset_ctq()
    reset_rbqm()


def _leaves(value: object, prefix: str = "") -> list[str]:
    if isinstance(value, dict):
        rows: list[str] = []
        for key in sorted(value):
            child_prefix = f"{prefix}.{key}" if prefix else str(key)
            rows.extend(_leaves(value[key], child_prefix))
        return rows
    if isinstance(value, list):
        if not value:
            return [f"- {prefix}: []"]
        rows = []
        for index, child in enumerate(value):
            rows.extend(_leaves(child, f"{prefix}[{index}]"))
        return rows
    return [f"- {prefix}: "]


def test_preset_list_and_step_ladder_match_single_budget_calls_exactly():
    preset = client.get(BRIEF)
    assert preset.status_code == 200
    preset_body = preset.json()["data"]
    assert preset_body["nonClinicalDisclaimer"] == NON_CLINICAL_DISCLAIMER
    assert preset_body["writesThresholds"] is False
    assert preset_body["readOnly"] is True
    assert preset_body["ladderKind"] == "preset"
    assert preset_body["requestedBudgets"] == [18, 34, 46, 65]
    assert preset_body["tiers"][0]["statusLabel"] == "预算不可行"
    assert preset_body["tiers"][0]["exactGap"] is None
    assert preset_body["tiers"][0]["adjacentGain"] is None
    assert [item["indicatorId"] for item in preset_body["tiers"][0]["conflictingHardConstraints"]] == [
        "SYN-KRI-SAE-LATE",
        "SYN-KRI-CONSENT-OVERDUE",
        "SYN-QTL-ELIGIBILITY",
    ]
    assert preset_body["tiers"][0]["evaluation"]["greedy"] is None

    listed = client.get(f"{BRIEF}?studyId=SYN-STUDY-OPT-001&budgets=26,45,46,83")
    ranged = client.get(f"{BRIEF}?studyId=SYN-STUDY-OPT-001&minBudget=24&maxBudget=30&step=1")
    assert listed.status_code == 200
    assert ranged.status_code == 200
    documents = [preset_body, listed.json()["data"], ranged.json()["data"]]
    assert ranged.json()["data"]["requestedBudgets"] == [24, 25, 26, 27, 28, 29, 30]
    assert ranged.json()["data"]["tierCount"] == 7

    for document in documents:
        previous = None
        for tier in document["tiers"]:
            single = client.get(
                "/api/rbqm/resource-optimizer",
                params={"studyId": "SYN-STUDY-OPT-001", "maxSignals": str(tier["maxSignals"])},
            )
            assert single.status_code == 200
            assert tier["evaluation"] == single.json()["data"]
            assert tier["evaluation"] == evaluate_resource_optimizer("SYN-STUDY-OPT-001", tier["maxSignals"])
            if tier["feasible"]:
                assert tier["statusLabel"] == "预算可行"
                assert tier["exactGap"]["localSearchGapToExact"] == tier["evaluation"]["localSearch"]["gapToExact"]
                assert tier["exactGap"]["greedyGapToExact"] == tier["evaluation"]["greedy"]["gapToExact"]
                assert tier["localSearchScore"] == tier["evaluation"]["localSearch"]["weightedCoverage"]
            else:
                assert tier["statusLabel"] == "预算不可行"
                assert tier["greedyScore"] is None
                assert tier["conflictingHardConstraints"]
            if previous is not None and previous["feasible"] and tier["feasible"]:
                gain = tier["adjacentGain"]
                assert gain["addedSignals"] == tier["maxSignals"] - previous["maxSignals"]
                assert gain["localSearchCoverageDelta"] == (
                    tier["evaluation"]["localSearch"]["weightedCoverage"]
                    - previous["evaluation"]["localSearch"]["weightedCoverage"]
                )
            else:
                assert tier["adjacentGain"] is None
            previous = tier

    repeated = client.get(BRIEF)
    assert repeated.json()["data"] == preset_body


def test_full_legal_span_from_infeasible_preset_through_all_strict_is_accepted():
    response = client.get(f"{BRIEF}?minBudget=18&maxBudget=83&step=1")
    assert response.status_code == 200
    document = response.json()["data"]
    assert document["tierCount"] == 66
    assert document["tierCount"] <= MAX_BUDGET_LADDER_TIERS
    assert document["requestedBudgets"] == list(range(18, 84))
    assert document["infeasibleTierCount"] == 8
    for tier in document["tiers"]:
        assert tier["evaluation"] == evaluate_resource_optimizer("SYN-STUDY-OPT-001", tier["maxSignals"])


def test_markdown_brief_contains_every_public_json_leaf():
    selected_format, spec = parse_budget_brief_query("studyId=SYN-STUDY-OPT-001&budgets=18,26&format=markdown")
    assert selected_format == "markdown"
    document = build_budget_brief(spec)
    markdown = render_budget_brief_markdown(document, exported_at="2026-12-17T00:00:00Z")
    assert markdown.startswith(f"# {NON_CLINICAL_DISCLAIMER}\n")
    assert "- exportedAt: 2026-12-17T00:00:00Z" in markdown
    for line in _leaves(document):
        assert line in markdown or any(markdown_line.startswith(line) for markdown_line in markdown.splitlines())
    assert "预算不可行" in markdown
    assert "tiers[0].statusLabel: 预算不可行" in markdown
    assert "tiers[1].statusLabel: 预算可行" in markdown

    http = client.get(f"{BRIEF}?studyId=SYN-STUDY-OPT-001&budgets=18,26&format=markdown")
    assert http.status_code == 200
    assert http.headers["content-type"].startswith("text/markdown")
    body = http.text.replace(http.text.splitlines()[2], "- exportedAt: 2026-12-17T00:00:00Z")
    assert body == markdown


@pytest.mark.parametrize(
    ("query", "code"),
    [
        ("studyId=REAL-CLINICAL-01", "SYNTHETIC_BENCHMARK_REQUIRED"),
        ("studyId=SYN-STUDY-001", "SYNTHETIC_BENCHMARK_REQUIRED"),
        ("studyId=SYN%2DSTUDY-OPT-001", "INVALID_BUDGET_BRIEF_QUERY"),
        ("%73tudyId=SYN-STUDY-OPT-001", "UNKNOWN_QUERY_PARAM"),
        ("format=%6ason", "INVALID_BUDGET_BRIEF_QUERY"),
        ("minBudget=0&maxBudget=26", "INVALID_SIGNAL_BUDGET"),
        ("minBudget=-1&maxBudget=26", "INVALID_SIGNAL_BUDGET"),
        ("minBudget=12.5&maxBudget=26", "INVALID_SIGNAL_BUDGET"),
        ("minBudget=true&maxBudget=46", "INVALID_SIGNAL_BUDGET"),
        ("minBudget=false&maxBudget=46", "INVALID_SIGNAL_BUDGET"),
        (f"minBudget={'1' + '0' * 400}&maxBudget=46", "INVALID_SIGNAL_BUDGET"),
        ("minBudget=40&maxBudget=20&step=1", "INVALID_BUDGET_RANGE"),
        ("budgets=46,18", "INVALID_BUDGET_RANGE"),
        ("minBudget=1&maxBudget=81&step=1", "BUDGET_SPAN_EXCEEDED"),
        ("minBudget=26&maxBudget=29&step=2", "BUDGET_STEP_MISALIGNED"),
        ("minBudget=26&minBudget=30&maxBudget=34", "DUPLICATE_BUDGET_PARAM"),
        ("budgets=18,18,26", "DUPLICATE_BUDGET"),
        ("format=json&format=markdown", "DUPLICATE_FORMAT"),
        ("studyId=SYN-STUDY-OPT-001&studyId=SYN-STUDY-OPT-001", "SYNTHETIC_BENCHMARK_REQUIRED"),
        ("minBudget=%32%36&maxBudget=30", "INVALID_BUDGET_BRIEF_QUERY"),
        ("budgets=18%2C34", "INVALID_BUDGET_BRIEF_QUERY"),
        ("foo=1", "UNKNOWN_QUERY_PARAM"),
        ("format=pdf", "INVALID_EXPORT_FORMAT"),
        ("budgets=18,34&minBudget=18&maxBudget=34", "MIXED_BUDGET_SPEC"),
        ("minBudget=26", "INVALID_BUDGET_RANGE"),
        ("budgets=", "INVALID_SIGNAL_BUDGET"),
        ("step=1", "INVALID_BUDGET_RANGE"),
    ],
)
def test_malformed_budget_brief_queries_fail_closed_with_422(query: str, code: str):
    response = client.get(f"{BRIEF}?{query}")
    assert response.status_code == 422
    body = response.json()
    assert body["ok"] is False
    assert body["code"] == code
    assert response.status_code != 500


def test_single_budget_route_remains_unchanged():
    response = client.get("/api/rbqm/resource-optimizer?studyId=SYN-STUDY-OPT-001&maxSignals=46")
    assert response.status_code == 200
    assert response.json()["data"] == evaluate_resource_optimizer("SYN-STUDY-OPT-001", 46)


def test_budget_brief_does_not_write_ctq_or_rbqm_stores():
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

    rbqm_store = get_rbqm_store()
    ctq_path = Path(os.environ["RBM_CTQ_STORE"])
    rbqm_state_before = deepcopy(rbqm_store._state)
    ctq_mem_before = deepcopy(ctq_memory_store.__dict__)
    ctq_disk_before = ctq_path.read_bytes()
    thresholds_before = client.get("/api/rbqm/thresholds").json()
    active_before = client.get("/api/ctq/active").json()

    assert client.get(BRIEF).status_code == 200
    assert client.get(f"{BRIEF}?minBudget=18&maxBudget=28&step=2").status_code == 200
    assert client.get(f"{BRIEF}?budgets=18,34,46&format=markdown").status_code == 200
    assert client.get(f"{BRIEF}?studyId=REAL-01").status_code == 422
    assert client.get(f"{BRIEF}?minBudget={'1' + '0' * 400}&maxBudget=46").status_code == 422

    assert rbqm_store._state == rbqm_state_before
    assert ctq_memory_store.__dict__ == ctq_mem_before
    assert ctq_path.read_bytes() == ctq_disk_before
    assert client.get("/api/rbqm/thresholds").json() == thresholds_before
    assert client.get("/api/ctq/active").json() == active_before

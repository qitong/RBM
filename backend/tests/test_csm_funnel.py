"""Comprehensive tests for read-only CSM sample-size-adjusted funnel plot engine & API."""

from __future__ import annotations

import ast
import os
from copy import deepcopy
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import src.rbqm.csm_funnel as csm_funnel_mod
from src.api.main import app
from src.ctq.service import _STORE as ctq_memory_store
from src.ctq.service import reset_store as reset_ctq
from src.rbqm.csm_funnel import (
    CSM_FUNNEL_ARCHIVE_WATERMARK,
    CSM_FUNNEL_BANNER_DISCLAIMER,
    METHOD_ASSUMPTION_NOTE,
    METHOD_ASSUMPTION_STATUS,
    SYNTHETIC_FUNNEL_DATASETS,
    evaluate_csm_funnel,
    fisher_exact_two_sided,
    render_csm_funnel_markdown,
)
from src.rbqm.service import RbqmError
from src.rbqm.service import get_store as get_rbqm_store
from src.rbqm.service import reset_store as reset_rbqm

client = TestClient(app)
PROTOCOL_FIXTURE = Path(__file__).parent / "fixtures" / "synthetic_mist_protocol.txt"
FUNNEL_URL = "/api/rbqm/csm/funnel"
EXPORT_URL = "/api/rbqm/csm/funnel/export"


@pytest.fixture(autouse=True)
def _isolated_stores(tmp_path, monkeypatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "ctq_plan.json"))
    reset_ctq()
    reset_rbqm()
    yield
    reset_ctq()
    reset_rbqm()


def test_csm_funnel_module_uses_only_stdlib_and_local_rbqm_imports():
    source_path = Path(csm_funnel_mod.__file__)
    tree = ast.parse(source_path.read_text(encoding="utf-8"))
    forbidden_roots = {"numpy", "scipy", "pandas", "statsmodels", "sklearn"}
    imported: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            for alias in node.names:
                imported.add(alias.name.split(".")[0])
        elif isinstance(node, ast.ImportFrom) and node.module:
            imported.add(node.module.split(".")[0])
    assert imported.isdisjoint(forbidden_roots)


def test_benchmark_syn_study_funnel_001_matches_issue_89_section_5_precisely():
    resp = client.get(f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion")
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True
    assert body["isSynthetic"] is True
    assert body["dataSourceMode"] == "synthetic"
    assert body["fallbackActive"] is False

    data = body["data"]
    assert data["isSynthetic"] is True
    assert data["readOnly"] is True
    assert data["writesStore"] is False
    assert data["writesCtqPlan"] is False
    assert data["generatesRiskTickets"] is False
    assert data["ranksSites"] is False
    assert data["studyId"] == "SYN-STUDY-FUNNEL-001"
    assert data["metric"] == "important_pd_proportion"
    assert data["unit"] == "proportion"

    # Owner-selected default estimator calibration (2027-01-02 19:19)
    assert data["methodAssumptionStatus"] == METHOD_ASSUMPTION_STATUS == "owner_selected_default"
    assert data["methodAssumptionNote"] == METHOD_ASSUMPTION_NOTE
    assert "2027-01-02 19:19" in data["methodAssumptionNote"]
    assert "msg_01MBB20C8W4EHN2EKTS9DJKF7P" in data["methodAssumptionNote"]
    assert "msg_01MBB20CAP70JE5BCHD27KJJSC" in data["methodAssumptionNote"]
    assert "可逆试验假设" not in data["methodAssumptionNote"]
    assert "尚待" not in data["methodAssumptionNote"]
    assert "待原评审" not in data["methodAssumptionNote"]
    assert data["overdispersionMethod"] == "winsorized_10"

    # Exact #89 §5 pooled & overdispersion metrics
    assert data["validSiteCount"] == 6
    assert data["summary"]["totalEvents"] == 34
    assert data["summary"]["totalDenominator"] == 260
    assert data["pooledRate"] == 0.1308
    assert data["phiRaw"] == 3.297
    assert data["phiWinsorized"] == 1.2745
    assert data["activePhi"] == 1.2745
    assert data["q10"] == -1.1701
    assert data["q90"] == 2.0042
    assert data["phiClampedToOne"] is False
    assert data["overdispersionBypassed"] is False
    assert data["smallSitePoolWarning"] is False
    assert data["zeroVarianceGuard"] is False
    assert data["excludedZeroDenominatorSites"] == []

    by_site = {row["siteId"]: row for row in data["sites"]}
    assert list(by_site.keys()) == [
        "SYN-SITE-101",
        "SYN-SITE-102",
        "SYN-SITE-103",
        "SYN-SITE-104",
        "SYN-SITE-105",
        "SYN-SITE-106",
    ]

    # SYN-SITE-101: action_998 under Winsorized, masked to within_95 under raw Pearson
    s101 = by_site["SYN-SITE-101"]
    assert (s101["events"], s101["denominator"]) == (15, 50)
    assert s101["observedRate"] == 0.3
    assert s101["expectedEvents"] == 6.5385
    assert s101["zRaw"] == 3.5493
    assert s101["zAdj"] == 3.144
    assert s101["zAdjWinsorized"] == 3.144
    assert s101["zAdjRawPhi"] == 1.9547
    assert s101["ucl998"] == 0.2971
    assert s101["fisherExactP"] == 0.0003
    assert s101["band"] == "action_998"
    assert s101["bandWinsorized"] == "action_998"
    assert s101["bandRawPhi"] == "within_95"
    assert s101["methodDivergence"] is True
    assert s101["guardCodes"] == []
    assert data["summary"]["selfMaskingDeltaSiteIds"] == ["SYN-SITE-101"]

    # SYN-SITE-106: small_sample_exact_only (n*p_hat = 0.65 < 5)
    s106 = by_site["SYN-SITE-106"]
    assert (s106["events"], s106["denominator"]) == (1, 5)
    assert s106["observedRate"] == 0.2
    assert s106["expectedEvents"] == 0.6538
    assert s106["expectedNonEvents"] == 4.3462
    assert s106["zRaw"] == 0.4592
    assert s106["ucl95"] == 0.4644
    assert s106["fisherExactP"] == 0.5067
    assert s106["band"] == "small_sample_exact_only"
    assert s106["bandWinsorized"] == "small_sample_exact_only"
    assert s106["bandRawPhi"] == "small_sample_exact_only"
    assert s106["asymptoticEligible"] is False
    assert s106["guardCodes"] == ["EXPECTED_EVENTS_BELOW_5", "EXPECTED_NON_EVENTS_BELOW_5"]
    assert len(s106["guardReasons"]) == 2

    # Remaining 4 sites: within_95 with exact Fisher p in [0.2242, 0.6413]
    expected_rest = {
        "SYN-SITE-102": (-1.0648, 0.3496),
        "SYN-SITE-103": (-0.7069, 0.5163),
        "SYN-SITE-104": (-0.6453, 0.6413),
        "SYN-SITE-105": (-1.2754, 0.2242),
    }
    for sid, (exp_zraw, exp_p) in expected_rest.items():
        row = by_site[sid]
        assert row["band"] == "within_95"
        assert row["zRaw"] == exp_zraw
        assert row["fisherExactP"] == exp_p
        assert 0.2242 <= row["fisherExactP"] <= 0.6413
        assert row["guardCodes"] == []

    # Default omitted query matches explicit default study + metric
    default_resp = client.get(FUNNEL_URL)
    assert default_resp.status_code == 200
    assert default_resp.json()["data"] == data


def test_reversible_overdispersion_method_switch_to_raw_pearson_exposes_self_masking():
    resp = client.get(
        f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&overdispersionMethod=raw_pearson"
    )
    assert resp.status_code == 200
    data = resp.json()["data"]
    assert data["overdispersionMethod"] == "raw_pearson"
    assert data["phiRaw"] == 3.297
    assert data["phiWinsorized"] == 1.2745
    assert data["activePhi"] == 3.297

    s101 = next(row for row in data["sites"] if row["siteId"] == "SYN-SITE-101")
    assert s101["zAdj"] == 1.9547
    assert s101["zAdjWinsorized"] == 3.144
    assert s101["zAdjRawPhi"] == 1.9547
    assert s101["band"] == "within_95"
    assert s101["bandWinsorized"] == "action_998"
    assert s101["bandRawPhi"] == "within_95"
    assert s101["fisherExactP"] == 0.0003


def test_boundary_scenarios_via_api_small_pool_zero_denom_m2_zero_variance_underdispersion():
    # 1) m=4 small site pool warning + excluded n_i=0 site + warning_95_998 band
    r_small = client.get(f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-SMALLPOOL&metric=important_pd_proportion")
    assert r_small.status_code == 200
    d_small = r_small.json()["data"]
    assert d_small["validSiteCount"] == 4
    assert d_small["smallSitePoolWarning"] is True
    assert d_small["smallSitePoolWarningMessage"]
    assert d_small["overdispersionBypassed"] is False
    assert len(d_small["excludedZeroDenominatorSites"]) == 1
    excl = d_small["excludedZeroDenominatorSites"][0]
    assert excl["siteId"] == "SYN-SITE-205"
    assert excl["denominator"] == 0
    assert excl["errorCode"] == "ERR_ZERO_DENOMINATOR"
    s201 = next(row for row in d_small["sites"] if row["siteId"] == "SYN-SITE-201")
    assert s201["band"] == "warning_95_998"

    # 2) m=2 overdispersion bypass -> activePhi=1.0, all small_sample_exact_only
    r_m2 = client.get(f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-EDGE&metric=two_site_pool_proportion")
    assert r_m2.status_code == 200
    d_m2 = r_m2.json()["data"]
    assert d_m2["validSiteCount"] == 2
    assert d_m2["overdispersionBypassed"] is True
    assert d_m2["phiWinsorized"] == 1.0
    assert d_m2["activePhi"] == 1.0
    assert d_m2["smallSitePoolWarning"] is False
    assert all(row["band"] == "small_sample_exact_only" for row in d_m2["sites"])
    assert all("SMALL_SITE_POOL_BYPASS" in row["guardCodes"] for row in d_m2["sites"])

    # 3) p_hat == 0 zeroVarianceGuard -> no division by zero
    r_zero = client.get(f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-EDGE&metric=zero_event_proportion")
    assert r_zero.status_code == 200
    d_zero = r_zero.json()["data"]
    assert d_zero["pooledRate"] == 0.0
    assert d_zero["zeroVarianceGuard"] is True
    assert d_zero["overdispersionBypassed"] is True
    assert d_zero["phiWinsorized"] == 1.0
    assert d_zero["phiRaw"] is None
    assert all(row["zRaw"] is None and row["zAdj"] is None for row in d_zero["sites"])
    assert all(row["fisherExactP"] == 1.0 for row in d_zero["sites"])
    assert all(row["band"] == "small_sample_exact_only" for row in d_zero["sites"])
    assert all("ZERO_VARIANCE_GUARD" in row["guardCodes"] for row in d_zero["sites"])

    # 4) Low dispersion clamped to 1.0
    r_low = client.get(f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-EDGE&metric=underdispersed_proportion")
    assert r_low.status_code == 200
    d_low = r_low.json()["data"]
    assert d_low["phiWinsorizedUnclamped"] < 1.0
    assert d_low["phiWinsorized"] == 1.0
    assert d_low["phiClampedToOne"] is True
    assert d_low["activePhi"] == 1.0


def test_boundary_unit_cases_p_hat_one_m1_expected_non_events_below_5_and_large_n_fisher():
    # p_hat == 1.0 -> zeroVarianceGuard=True
    all_one = evaluate_csm_funnel(
        study_id="SYN-STUDY-UNIT-001",
        study_title="全事件边界",
        metric="all_events_proportion",
        metric_label="全事件比例",
        metric_description="测试 p_hat=1",
        unit="proportion",
        sites=[
            {"siteId": "SYN-SITE-01", "events": 20, "denominator": 20},
            {"siteId": "SYN-SITE-02", "events": 15, "denominator": 15},
            {"siteId": "SYN-SITE-03", "events": 10, "denominator": 10},
        ],
    )
    assert all_one["pooledRate"] == 1.0
    assert all_one["zeroVarianceGuard"] is True
    assert all_one["phiWinsorized"] == 1.0
    assert all(row["band"] == "small_sample_exact_only" for row in all_one["sites"])

    # m == 1 -> overdispersionBypassed=True, phiRaw=None, fisherExactP=1.0
    m1 = evaluate_csm_funnel(
        study_id="SYN-STUDY-UNIT-002",
        study_title="单中心边界",
        metric="single_site_proportion",
        metric_label="单中心比例",
        metric_description="测试 m=1",
        unit="proportion",
        sites=[{"siteId": "SYN-SITE-01", "events": 10, "denominator": 50}],
    )
    assert m1["validSiteCount"] == 1
    assert m1["overdispersionBypassed"] is True
    assert m1["phiRaw"] is None
    assert m1["phiWinsorized"] == 1.0
    assert m1["sites"][0]["fisherExactP"] == 1.0
    assert m1["sites"][0]["band"] == "small_sample_exact_only"

    # n_i * (1 - p_hat) < 5 triggers small_sample_exact_only even when n_i * p_hat >= 5
    high_p = evaluate_csm_funnel(
        study_id="SYN-STUDY-UNIT-003",
        study_title="高事件率边界",
        metric="high_rate_proportion",
        metric_label="高事件比例",
        metric_description="测试 n*(1-p)<5",
        unit="proportion",
        sites=[
            {"siteId": "SYN-SITE-01", "events": 28, "denominator": 30},
            {"siteId": "SYN-SITE-02", "events": 46, "denominator": 50},
            {"siteId": "SYN-SITE-03", "events": 47, "denominator": 50},
            {"siteId": "SYN-SITE-04", "events": 48, "denominator": 50},
            {"siteId": "SYN-SITE-05", "events": 46, "denominator": 50},
            {"siteId": "SYN-SITE-06", "events": 47, "denominator": 50},
        ],
    )
    s01 = high_p["sites"][0]
    assert s01["expectedEvents"] >= 5.0
    assert s01["expectedNonEvents"] < 5.0
    assert s01["band"] == "small_sample_exact_only"
    assert "EXPECTED_NON_EVENTS_BELOW_5" in s01["guardCodes"]

    # Large N > 1000 uses log-comb path without OverflowError
    p_large = fisher_exact_two_sided(150, 500, 300, 1500)
    assert 0.0 <= p_large <= 1.0
    assert p_large < 0.001


def test_deterministic_json_and_markdown_exports_match_funnel_payload():
    funnel_resp = client.get(f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion")
    assert funnel_resp.status_code == 200
    funnel_data = funnel_resp.json()["data"]

    json_resp_1 = client.get(
        f"{EXPORT_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&format=json"
    )
    json_resp_2 = client.get(
        f"{EXPORT_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&format=json"
    )
    assert json_resp_1.status_code == 200
    assert json_resp_1.json() == funnel_data
    assert json_resp_1.text == json_resp_2.text
    assert "rbm-synthetic-csm-funnel-SYN-STUDY-FUNNEL-001-important_pd_proportion.json" in (
        json_resp_1.headers["content-disposition"]
    )

    md_resp_1 = client.get(
        f"{EXPORT_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&format=markdown"
    )
    md_resp_2 = client.get(
        f"{EXPORT_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&format=markdown"
    )
    assert md_resp_1.status_code == 200
    assert md_resp_1.headers["content-type"] == "text/markdown; charset=utf-8"
    assert "rbm-synthetic-csm-funnel-SYN-STUDY-FUNNEL-001-important_pd_proportion.md" in (
        md_resp_1.headers["content-disposition"]
    )
    assert md_resp_1.text == md_resp_2.text
    assert md_resp_1.text == render_csm_funnel_markdown(funnel_data)
    assert md_resp_1.text.startswith(f"# {CSM_FUNNEL_ARCHIVE_WATERMARK}\n")
    assert CSM_FUNNEL_BANNER_DISCLAIMER in md_resp_1.text
    assert METHOD_ASSUMPTION_NOTE in md_resp_1.text
    assert "尚待" not in md_resp_1.text
    assert "可逆试验假设" not in md_resp_1.text
    assert "provisional_experimental_assumption" not in md_resp_1.text
    assert funnel_data["inputBatchHash"] in md_resp_1.text
    assert "SYN-SITE-101" in md_resp_1.text
    assert "action_998" in md_resp_1.text
    assert "SYN-SITE-106" in md_resp_1.text
    assert "small_sample_exact_only" in md_resp_1.text
    assert "0.0003" in md_resp_1.text
    assert "0.5067" in md_resp_1.text
    assert "1.2745" in md_resp_1.text
    assert "3.2970" in md_resp_1.text
    # Regular benchmark has no active guard messages -> omit empty warning lines
    assert "- smallSitePoolWarningMessage:" not in md_resp_1.text
    assert "- overdispersionBypassReason:" not in md_resp_1.text
    assert "- zeroVarianceGuardMessage:" not in md_resp_1.text


def test_markdown_export_includes_non_empty_guard_messages_and_omits_empty_ones():
    # 1) Small site pool (m=4) + n_i=0 exclusion: includes smallSitePoolWarningMessage + Section 4 excluded site
    small_json = client.get(
        f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-SMALLPOOL&metric=important_pd_proportion"
    ).json()["data"]
    small_md = client.get(
        f"{EXPORT_URL}?studyId=SYN-STUDY-FUNNEL-SMALLPOOL&metric=important_pd_proportion&format=markdown"
    ).text
    assert f"- smallSitePoolWarningMessage: {small_json['smallSitePoolWarningMessage']}" in small_md
    assert "- overdispersionBypassReason:" not in small_md
    assert "- zeroVarianceGuardMessage:" not in small_md
    assert "SYN-SITE-205" in small_md
    assert "ERR_ZERO_DENOMINATOR" in small_md

    # 2) m=2 bypass: includes overdispersionBypassReason, omits small-pool and zero-variance messages
    m2_json = client.get(
        f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-EDGE&metric=two_site_pool_proportion"
    ).json()["data"]
    m2_md = client.get(
        f"{EXPORT_URL}?studyId=SYN-STUDY-FUNNEL-EDGE&metric=two_site_pool_proportion&format=markdown"
    ).text
    assert f"- overdispersionBypassReason: {m2_json['overdispersionBypassReason']}" in m2_md
    assert "- smallSitePoolWarningMessage:" not in m2_md
    assert "- zeroVarianceGuardMessage:" not in m2_md

    # 3) p_hat=0 (m=4): includes zeroVarianceGuardMessage, overdispersionBypassReason, and smallSitePoolWarningMessage
    zero_json = client.get(
        f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-EDGE&metric=zero_event_proportion"
    ).json()["data"]
    zero_md = client.get(
        f"{EXPORT_URL}?studyId=SYN-STUDY-FUNNEL-EDGE&metric=zero_event_proportion&format=markdown"
    ).text
    assert f"- overdispersionBypassReason: {zero_json['overdispersionBypassReason']}" in zero_md
    assert f"- smallSitePoolWarningMessage: {zero_json['smallSitePoolWarningMessage']}" in zero_md
    assert f"- zeroVarianceGuardMessage: {zero_json['zeroVarianceGuardMessage']}" in zero_md


@pytest.mark.parametrize(
    ("endpoint", "query", "expected_code"),
    [
        (FUNNEL_URL, "studyId=REAL-TRIAL-01&metric=important_pd_proportion", "SYNTHETIC_STUDY_REQUIRED"),
        (FUNNEL_URL, "studyId=CLINICAL-2026", "SYNTHETIC_STUDY_REQUIRED"),
        (FUNNEL_URL, "studyId=SYN-UNKNOWN-999", "UNKNOWN_FUNNEL_STUDY"),
        (FUNNEL_URL, "studyId=SYN-STUDY-FUNNEL-001&metric=unknown_kri", "UNKNOWN_FUNNEL_METRIC"),
        (FUNNEL_URL, "studyId=SYN-STUDY-FUNNEL-001&override_p=0.5", "UNKNOWN_QUERY_PARAM"),
        (FUNNEL_URL, "studyId=SYN-STUDY-FUNNEL-001&phi=1.0", "UNKNOWN_QUERY_PARAM"),
        (FUNNEL_URL, "studyId=SYN-STUDY-FUNNEL-001&unit=SD", "UNKNOWN_QUERY_PARAM"),
        (FUNNEL_URL, "studyId=SYN-STUDY-FUNNEL-001&format=json", "UNKNOWN_QUERY_PARAM"),
        (FUNNEL_URL, "studyId=SYN-STUDY-FUNNEL-001&studyId=SYN-STUDY-FUNNEL-001", "DUPLICATE_QUERY_PARAM"),
        (
            FUNNEL_URL,
            "studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&metric=overdue_consent_proportion",
            "DUPLICATE_QUERY_PARAM",
        ),
        (
            FUNNEL_URL,
            "studyId=SYN-STUDY-FUNNEL-001&overdispersionMethod=winsorized_10&overdispersionMethod=raw_pearson",
            "DUPLICATE_QUERY_PARAM",
        ),
        (FUNNEL_URL, "studyId=SYN-STUDY-FUNNEL-001&overdispersionMethod=bayesian", "INVALID_OVERDISPERSION_METHOD"),
        (FUNNEL_URL, "studyId=", "INVALID_CSM_FUNNEL_QUERY"),
        (FUNNEL_URL, "studyId=SYN-STUDY-FUNNEL-001&metric=", "INVALID_CSM_FUNNEL_QUERY"),
        (FUNNEL_URL, "studyId=SYN%2DSTUDY-FUNNEL-001", "INVALID_CSM_FUNNEL_QUERY"),
        (FUNNEL_URL, "%73tudyId=SYN-STUDY-FUNNEL-001", "UNKNOWN_QUERY_PARAM"),
        (FUNNEL_URL, "studyId=SYN-STUDY-FUNNEL-001&", "INVALID_CSM_FUNNEL_QUERY"),
        (EXPORT_URL, "studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&format=pdf", "INVALID_EXPORT_FORMAT"),
        (EXPORT_URL, "studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&format=csv", "INVALID_EXPORT_FORMAT"),
        (EXPORT_URL, "studyId=SYN-STUDY-FUNNEL-001&format=json&format=markdown", "DUPLICATE_QUERY_PARAM"),
        (EXPORT_URL, "studyId=REAL-TRIAL-01&format=markdown", "SYNTHETIC_STUDY_REQUIRED"),
        (EXPORT_URL, "studyId=SYN-STUDY-FUNNEL-001&override_p=0.2&format=json", "UNKNOWN_QUERY_PARAM"),
    ],
)
def test_query_fail_closed_422_matrix(endpoint: str, query: str, expected_code: str):
    resp = client.get(f"{endpoint}?{query}")
    assert resp.status_code == 422
    body = resp.json()
    assert body["ok"] is False
    assert body["code"] == expected_code
    assert body["isSynthetic"] is True


@pytest.mark.parametrize(
    ("mutator", "expected_code"),
    [
        (lambda m: m.update({"unit": "SD"}), "UNSUPPORTED_METRIC_UNIT"),
        (lambda m: m["sites"][0].update({"events": 55, "denominator": 50}), "EVENTS_EXCEED_DENOMINATOR"),
        (lambda m: m["sites"][0].update({"events": 1, "denominator": 0}), "EVENTS_EXCEED_DENOMINATOR"),
        (lambda m: m["sites"][0].update({"events": 0, "denominator": -5}), "NEGATIVE_DENOMINATOR"),
        (lambda m: m["sites"][0].update({"events": -1, "denominator": 50}), "NEGATIVE_EVENTS"),
        (lambda m: m["sites"][0].update({"blindingSensitive": True}), "BLINDING_SENSITIVE_REJECTED"),
        (lambda m: m["sites"][0].update({"siteId": "REAL-SITE-01"}), "SYNTHETIC_SITE_REQUIRED"),
        (lambda m: m["sites"][1].update({"siteId": "SYN-SITE-101"}), "DUPLICATE_SITE_ID"),
        (
            lambda m: m.update({"sites": [{"siteId": "SYN-SITE-01", "events": 0, "denominator": 0}]}),
            "ERR_ZERO_DENOMINATOR",
        ),
    ],
)
def test_malformed_dataset_inputs_fail_closed_with_http_422(monkeypatch, mutator, expected_code):
    patched = deepcopy(SYNTHETIC_FUNNEL_DATASETS)
    mutator(patched["SYN-STUDY-FUNNEL-001"]["metrics"]["important_pd_proportion"])
    monkeypatch.setattr(csm_funnel_mod, "SYNTHETIC_FUNNEL_DATASETS", patched)

    resp = client.get(f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion")
    assert resp.status_code == 422
    assert resp.json()["ok"] is False
    assert resp.json()["code"] == expected_code

    exp_resp = client.get(
        f"{EXPORT_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&format=markdown"
    )
    assert exp_resp.status_code == 422
    assert exp_resp.json()["code"] == expected_code


def test_direct_domain_validation_rejects_non_syn_study_and_empty_sites():
    with pytest.raises(RbqmError) as exc1:
        evaluate_csm_funnel(
            study_id="REAL-TRIAL-01",
            study_title="非法",
            metric="important_pd_proportion",
            metric_label="重要偏离率",
            metric_description="测试",
            unit="proportion",
            sites=[{"siteId": "SYN-SITE-01", "events": 1, "denominator": 10}],
        )
    assert exc1.value.status == 422
    assert exc1.value.code == "SYNTHETIC_STUDY_REQUIRED"

    with pytest.raises(RbqmError) as exc2:
        evaluate_csm_funnel(
            study_id="SYN-STUDY-EMPTY",
            study_title="空中心",
            metric="important_pd_proportion",
            metric_label="重要偏离率",
            metric_description="测试",
            unit="proportion",
            sites=[],
        )
    assert exc2.value.status == 422
    assert exc2.value.code == "EMPTY_SITE_LIST"


@pytest.mark.parametrize("method", ["POST", "PUT", "PATCH", "DELETE"])
def test_csm_funnel_routes_are_strictly_read_only_get_only(method: str):
    r1 = client.request(method, FUNNEL_URL)
    r2 = client.request(method, EXPORT_URL)
    assert r1.status_code == 405
    assert r2.status_code == 405


def test_csm_funnel_requests_have_byte_level_zero_writeback_to_rbqm_and_ctq_stores():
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
    snapshot_before = deepcopy(rbqm_store.snapshot())
    rbqm_state_before = deepcopy(rbqm_store._state)
    rbqm_tick_before = rbqm_store._tick
    ctq_mem_before = deepcopy(ctq_memory_store.__dict__)
    ctq_disk_before = ctq_path.read_bytes()

    assert client.get(f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion").status_code == 200
    assert (
        client.get(
            f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&overdispersionMethod=raw_pearson"
        ).status_code
        == 200
    )
    assert client.get(f"{FUNNEL_URL}?studyId=SYN-STUDY-FUNNEL-SMALLPOOL&metric=important_pd_proportion").status_code == 200
    assert client.get(f"{EXPORT_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&format=json").status_code == 200
    assert (
        client.get(
            f"{EXPORT_URL}?studyId=SYN-STUDY-FUNNEL-001&metric=important_pd_proportion&format=markdown"
        ).status_code
        == 200
    )
    assert client.get(f"{FUNNEL_URL}?studyId=REAL-TRIAL-01").status_code == 422
    assert client.get(f"{FUNNEL_URL}?override_p=0.5").status_code == 422
    assert client.post(FUNNEL_URL).status_code == 405

    assert rbqm_store.snapshot() == snapshot_before
    assert rbqm_store._state == rbqm_state_before
    assert rbqm_store._tick == rbqm_tick_before
    assert ctq_memory_store.__dict__ == ctq_mem_before
    assert ctq_path.read_bytes() == ctq_disk_before

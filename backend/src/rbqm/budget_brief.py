"""Read-only multi-budget ladder for the approved synthetic resource optimizer.

Each tier is produced by calling ``evaluate_resource_optimizer`` once. This module
does not add a search method or change the hard-floor constraints.
"""

from __future__ import annotations

from typing import Any

from src.rbqm.resource_optimizer import (
    BANNER_DISCLAIMER,
    BUDGET_UNIT,
    BUDGET_UNIT_LABEL,
    EXACT_BENCHMARK_DISCLAIMER,
    SYNTHETIC_OPTIMIZER_SEED,
    evaluate_resource_optimizer,
    preset_max_signals,
    validate_max_signals,
    validate_study_id,
)
from src.rbqm.review_pack import markdown_scalar
from src.rbqm.service import RbqmError

MAX_BUDGET_LADDER_TIERS = 80
NON_CLINICAL_DISCLAIMER = (
    "完全合成商务规划演示，非临床或监管最优，试算不写回任何已绑定阈值"
)
_QUERY_KEYS = frozenset({"studyId", "minBudget", "maxBudget", "step", "budgets", "format"})
_EXPORT_FORMATS = frozenset({"json", "markdown"})
_DUPLICATE_CODES = {
    "format": "DUPLICATE_FORMAT",
    "studyId": "SYNTHETIC_BENCHMARK_REQUIRED",
    "budgets": "DUPLICATE_BUDGET",
    "minBudget": "DUPLICATE_BUDGET_PARAM",
    "maxBudget": "DUPLICATE_BUDGET_PARAM",
    "step": "DUPLICATE_BUDGET_PARAM",
}


def budget_brief_filename(study_id: str) -> str:
    return f"rbm-synthetic-budget-brief-{study_id}.md"


def parse_budget_brief_query(raw_query: str) -> tuple[str, dict[str, Any]]:
    """Accept only literal, unencoded query keys. Returns ``(format, spec)``."""
    seen: dict[str, str] = {}
    if raw_query != "":
        segments = raw_query.split("&")
        if any(not segment or "=" not in segment for segment in segments):
            raise RbqmError(422, "INVALID_BUDGET_BRIEF_QUERY", "跨预算简报查询参数格式非法，已拒绝请求。")
        for segment in segments:
            key, value = segment.split("=", 1)
            if "%" in key or "+" in key or key not in _QUERY_KEYS:
                raise RbqmError(
                    422,
                    "UNKNOWN_QUERY_PARAM",
                    "跨预算简报仅支持 studyId、minBudget、maxBudget、step、budgets 与 format，未知或编码参数已拒绝。",
                )
            if key in seen:
                raise RbqmError(
                    422,
                    _DUPLICATE_CODES[key],
                    f"不支持重复传入多个 {key} 参数，请求已拒绝。",
                )
            if "%" in value or "+" in value:
                raise RbqmError(
                    422,
                    "INVALID_BUDGET_BRIEF_QUERY",
                    "跨预算简报不接受百分号编码或加号替换的查询值，请求已拒绝。",
                )
            seen[key] = value

    selected_format = seen.get("format", "json")
    if selected_format not in _EXPORT_FORMATS:
        raise RbqmError(
            422,
            "INVALID_EXPORT_FORMAT",
            "format 仅支持字面量 json 或 markdown，非法参数已拒绝。",
        )

    study_id = validate_study_id(seen["studyId"] if "studyId" in seen else None)
    has_list = "budgets" in seen
    has_range = any(key in seen for key in ("minBudget", "maxBudget", "step"))
    if has_list and has_range:
        raise RbqmError(422, "MIXED_BUDGET_SPEC", "预算列表与区间参数不能同时传入，请求已拒绝。")

    if has_list:
        budgets = _parse_budget_list(seen["budgets"])
        spec: dict[str, Any] = {"kind": "list", "studyId": study_id, "budgets": budgets}
    elif has_range:
        if "minBudget" not in seen or "maxBudget" not in seen:
            raise RbqmError(422, "INVALID_BUDGET_RANGE", "预算区间必须同时给出 minBudget 与 maxBudget。")
        min_budget = validate_max_signals(seen["minBudget"])
        max_budget = validate_max_signals(seen["maxBudget"])
        step = validate_max_signals(seen["step"]) if "step" in seen else 1
        if min_budget > max_budget:
            raise RbqmError(
                422,
                "INVALID_BUDGET_RANGE",
                "预算区间逆序（minBudget > maxBudget），请求已拒绝。",
            )
        if (max_budget - min_budget) % step != 0:
            raise RbqmError(422, "BUDGET_STEP_MISALIGNED", "步长无法对齐区间上界，请求已拒绝。")
        tier_count = ((max_budget - min_budget) // step) + 1
        if tier_count > MAX_BUDGET_LADDER_TIERS:
            raise RbqmError(
                422,
                "BUDGET_SPAN_EXCEEDED",
                f"预算档位跨度超过上限 {MAX_BUDGET_LADDER_TIERS} 档，请求已拒绝。",
            )
        spec = {
            "kind": "range",
            "studyId": study_id,
            "minBudget": min_budget,
            "maxBudget": max_budget,
            "step": step,
        }
    else:
        spec = {"kind": "preset", "studyId": study_id}
    return selected_format, spec


def _parse_budget_list(raw: str) -> list[int]:
    if raw == "" or raw.startswith(",") or raw.endswith(",") or ",," in raw:
        raise RbqmError(422, "INVALID_SIGNAL_BUDGET", "预算档位列表必须是逗号分隔的正整数。")
    budgets = [validate_max_signals(part) for part in raw.split(",")]
    if len(budgets) != len(set(budgets)):
        raise RbqmError(422, "DUPLICATE_BUDGET", "预算档位列表含重复档位，请求已拒绝。")
    if budgets != sorted(budgets):
        raise RbqmError(422, "INVALID_BUDGET_RANGE", "预算档位列表必须严格递增，逆序请求已拒绝。")
    if len(budgets) > MAX_BUDGET_LADDER_TIERS:
        raise RbqmError(
            422,
            "BUDGET_SPAN_EXCEEDED",
            f"预算档位跨度超过上限 {MAX_BUDGET_LADDER_TIERS} 档，请求已拒绝。",
        )
    return budgets


def _resolved_budgets(spec: dict[str, Any]) -> tuple[list[int], int, int, int | None]:
    kind = spec["kind"]
    if kind == "preset":
        budgets = list(preset_max_signals())
        return budgets, budgets[0], budgets[-1], None
    if kind == "list":
        budgets = list(spec["budgets"])
        return budgets, budgets[0], budgets[-1], None
    min_budget = int(spec["minBudget"])
    max_budget = int(spec["maxBudget"])
    step = int(spec["step"])
    return list(range(min_budget, max_budget + 1, step)), min_budget, max_budget, step


def _score(plan: dict[str, Any] | None) -> int | None:
    if plan is None:
        return None
    return int(plan["weightedCoverage"])


def _tier_row(evaluation: dict[str, Any], previous: dict[str, Any] | None) -> dict[str, Any]:
    feasible = evaluation["feasible"] is True
    greedy = evaluation["greedy"]
    local_search = evaluation["localSearch"]
    exact = evaluation["exactBenchmark"]
    baseline = evaluation["baselineMedium"]
    conflicting: list[dict[str, Any]] | None = None
    exact_gap: dict[str, Any] | None = None
    if feasible:
        exact_gap = {
            "baselineGapToExact": baseline["gapToExact"],
            "greedyGapToExact": greedy["gapToExact"],
            "localSearchGapToExact": local_search["gapToExact"],
            "exactBenchmarkGapToExact": exact["gapToExact"],
        }
    else:
        conflicting = [
            {
                "indicatorId": item["indicatorId"],
                "name": item["name"],
                "hardFloorTier": item["hardFloorTier"],
                "minimumSignals": item["minimumSignals"],
                "rationale": item["rationale"],
            }
            for item in evaluation["hardConstraints"]
        ]

    adjacent: dict[str, Any] | None = None
    if previous is not None and previous["feasible"] is True and feasible:
        previous_eval = previous["evaluation"]
        adjacent = {
            "fromMaxSignals": previous["maxSignals"],
            "toMaxSignals": evaluation["maxSignals"],
            "addedSignals": evaluation["maxSignals"] - previous["maxSignals"],
            "greedyCoverageDelta": greedy["weightedCoverage"] - previous_eval["greedy"]["weightedCoverage"],
            "localSearchCoverageDelta": (
                local_search["weightedCoverage"] - previous_eval["localSearch"]["weightedCoverage"]
            ),
            "exactCoverageDelta": exact["weightedCoverage"] - previous_eval["exactBenchmark"]["weightedCoverage"],
        }

    return {
        "maxSignals": evaluation["maxSignals"],
        "feasible": feasible,
        "statusLabel": "预算可行" if feasible else "预算不可行",
        "infeasibleReasonCode": evaluation["infeasibleReasonCode"],
        "infeasibleMessage": evaluation["infeasibleMessage"],
        "conflictingHardConstraints": conflicting,
        "greedyScore": _score(greedy),
        "localSearchScore": _score(local_search),
        "exactScore": _score(exact),
        "exactGap": exact_gap,
        "adjacentGain": adjacent,
        "evaluation": evaluation,
    }


def build_budget_brief(spec: dict[str, Any]) -> dict[str, Any]:
    budgets, min_budget, max_budget, step = _resolved_budgets(spec)
    study_id = spec["studyId"]
    evaluations = [evaluate_resource_optimizer(study_id, budget) for budget in budgets]
    tiers: list[dict[str, Any]] = []
    for evaluation in evaluations:
        tiers.append(_tier_row(evaluation, tiers[-1] if tiers else None))
    anchor = evaluations[0]
    return {
        "isSynthetic": True,
        "readOnly": True,
        "writesThresholds": False,
        "studyId": anchor["studyId"],
        "studyTitle": anchor["studyTitle"],
        "seed": SYNTHETIC_OPTIMIZER_SEED,
        "budgetUnit": BUDGET_UNIT,
        "budgetUnitLabel": BUDGET_UNIT_LABEL,
        "bannerDisclaimer": BANNER_DISCLAIMER,
        "nonClinicalDisclaimer": NON_CLINICAL_DISCLAIMER,
        "exactBenchmarkDisclaimer": EXACT_BENCHMARK_DISCLAIMER,
        "ladderKind": spec["kind"],
        "minBudget": min_budget,
        "maxBudget": max_budget,
        "step": step,
        "requestedBudgets": budgets,
        "tierCount": len(tiers),
        "feasibleTierCount": sum(1 for tier in tiers if tier["feasible"]),
        "infeasibleTierCount": sum(1 for tier in tiers if not tier["feasible"]),
        "maxLadderTiers": MAX_BUDGET_LADDER_TIERS,
        "tiers": tiers,
    }


def _append_leaves(value: object, prefix: str, lines: list[str]) -> None:
    if isinstance(value, dict):
        for key in sorted(value):
            child_prefix = f"{prefix}.{key}" if prefix else str(key)
            _append_leaves(value[key], child_prefix, lines)
        return
    if isinstance(value, list):
        if not value:
            lines.append(f"- {prefix}: []")
            return
        for index, child in enumerate(value):
            _append_leaves(child, f"{prefix}[{index}]", lines)
        return
    lines.append(f"- {prefix}: {markdown_scalar(value)}")


def render_budget_brief_markdown(document: dict[str, Any], *, exported_at: str) -> str:
    """Emit every public JSON leaf so the Markdown brief stays semantically aligned."""
    lines = [
        f"# {NON_CLINICAL_DISCLAIMER}",
        "",
        f"- exportedAt: {exported_at}",
    ]
    _append_leaves(document, "", lines)
    lines.append("")
    return "\n".join(lines)

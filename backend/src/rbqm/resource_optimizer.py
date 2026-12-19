"""Read-only synthetic resource-constrained threshold optimizer (SYN-STUDY-OPT-001, seed=42).

Strictly read-only planning demonstration:
- Never reads from or writes to CtQ monitoring plans or RBQM Store threshold versions.
- Uses integer reviewable signal counts ("reviewable_signals" / "最大可复核信号条数").
- Deterministic 100% reproducible greedy + best-improvement local search + 3^6=729 exact benchmark.
"""

from __future__ import annotations

import itertools
import re
from collections.abc import Sequence
from typing import Any

from src.rbqm.service import RbqmError

SYNTHETIC_OPTIMIZER_STUDY_ID = "SYN-STUDY-OPT-001"
SYNTHETIC_OPTIMIZER_STUDY_TITLE = "完全合成多中心临床监查资源规划基准研究"
SYNTHETIC_OPTIMIZER_SEED = 42
BUDGET_UNIT = "reviewable_signals"
BUDGET_UNIT_LABEL = "最大可复核信号条数"
DEFAULT_DEMO_MAX_SIGNALS = 46
MAX_DEMO_SIGNAL_BUDGET = 10000
MAX_SIGNAL_DIGITS = 6

BANNER_DISCLAIMER = (
    "完全合成商务规划演示（SYN-STUDY-OPT-001 · seed=42）— "
    "非临床或监管最优，试算全程只读、不写回 CtQ 或 RBQM 任何已绑定阈值"
)
EXACT_BENCHMARK_DISCLAIMER = (
    "小规模 6×3（3^6 = 729 组）合成离散网格穷举仅作方法近似差距核验基准；"
    "大规模真实指标空间不要求亦不宣称证明全局最优。"
)

TIER_KEYS: tuple[str, str, str] = ("wide", "medium", "strict")
TIER_LABELS: dict[str, str] = {
    "wide": "宽档",
    "medium": "中档",
    "strict": "严档",
}
_ASCII_UINT_RE = re.compile(r"^[0-9]{1,6}$")

# Fixed deterministic benchmark catalog (SYN-STUDY-OPT-001, seed=42).
# Monotonicity invariant per indicator:
#   wide.reviewSignals < medium.reviewSignals < strict.reviewSignals
#   wide.weightedCoverage < medium.weightedCoverage < strict.weightedCoverage
#   highRiskSignals + falsePositiveSignals == reviewSignals
_BENCHMARK_INDICATORS: tuple[dict[str, Any], ...] = (
    {
        "id": "SYN-KRI-SAE-LATE",
        "name": "严重不良事件迟报率",
        "scope": "site_kri",
        "category": "核心安全",
        "unit": "%",
        "severityWeight": 10,
        "hardFloorTier": "medium",
        "description": "合成中心 SAE 超 24 小时迟报占当期应报事件比例，受核心安全保底硬约束保护。",
        "hardFloorRationale": "受试者安全核心底线指标，固定锁定最低中档，严禁为压缩信号条数放宽至宽档。",
        "tiers": {
            "wide": {
                "thresholdText": "> 12%（超24h迟报）",
                "reviewSignals": 4,
                "highRiskSignals": 3,
                "falsePositiveSignals": 1,
                "weightedCoverage": 40,
            },
            "medium": {
                "thresholdText": "> 6%（超24h迟报）",
                "reviewSignals": 8,
                "highRiskSignals": 6,
                "falsePositiveSignals": 2,
                "weightedCoverage": 75,
            },
            "strict": {
                "thresholdText": "> 2%（超24h迟报）",
                "reviewSignals": 16,
                "highRiskSignals": 10,
                "falsePositiveSignals": 6,
                "weightedCoverage": 115,
            },
        },
    },
    {
        "id": "SYN-KRI-CONSENT-OVERDUE",
        "name": "知情同意书逾期重签率",
        "scope": "site_kri",
        "category": "知情同意",
        "unit": "%",
        "severityWeight": 9,
        "hardFloorTier": "medium",
        "description": "合成中心新版知情同意书生效后逾期未完成重签比例，受伦理合规保底硬约束保护。",
        "hardFloorRationale": "受试者权益与知情同意底线指标，固定锁定最低中档，严禁退让至宽档。",
        "tiers": {
            "wide": {
                "thresholdText": "> 10%（新版ICF逾期）",
                "reviewSignals": 3,
                "highRiskSignals": 2,
                "falsePositiveSignals": 1,
                "weightedCoverage": 32,
            },
            "medium": {
                "thresholdText": "> 5%（新版ICF逾期）",
                "reviewSignals": 7,
                "highRiskSignals": 5,
                "falsePositiveSignals": 2,
                "weightedCoverage": 65,
            },
            "strict": {
                "thresholdText": "> 1.5%（新版ICF逾期）",
                "reviewSignals": 13,
                "highRiskSignals": 8,
                "falsePositiveSignals": 5,
                "weightedCoverage": 92,
            },
        },
    },
    {
        "id": "SYN-QTL-ELIGIBILITY",
        "name": "入排标准偏离研究级容忍限",
        "scope": "study_qtl",
        "category": "研究级 QTL 底线",
        "unit": "%",
        "severityWeight": 9,
        "hardFloorTier": "medium",
        "description": "合成全研究累计主要入排标准偏离比例（研究级 QTL 规划映射），受关键质量容忍限保底保护。",
        "hardFloorRationale": "主要终点可解释性与研究级 QTL 底线指标，固定锁定最低中档，禁降宽档。",
        "tiers": {
            "wide": {
                "thresholdText": "> 8%（累计入排偏离）",
                "reviewSignals": 2,
                "highRiskSignals": 2,
                "falsePositiveSignals": 0,
                "weightedCoverage": 25,
            },
            "medium": {
                "thresholdText": "> 4%（累计入排偏离）",
                "reviewSignals": 5,
                "highRiskSignals": 4,
                "falsePositiveSignals": 1,
                "weightedCoverage": 55,
            },
            "strict": {
                "thresholdText": "> 2%（累计入排偏离）",
                "reviewSignals": 11,
                "highRiskSignals": 7,
                "falsePositiveSignals": 4,
                "weightedCoverage": 81,
            },
        },
    },
    {
        "id": "SYN-KRI-ENTRY-DELAY",
        "name": "EDC 数据录入平均延迟",
        "scope": "site_kri",
        "category": "常规运营",
        "unit": "天",
        "severityWeight": 5,
        "hardFloorTier": None,
        "description": "合成中心访视发生至 EDC 首次录入完成的平均滞后天数，可在信号预算收紧时适度放宽。",
        "hardFloorRationale": None,
        "tiers": {
            "wide": {
                "thresholdText": "> 14 天",
                "reviewSignals": 2,
                "highRiskSignals": 1,
                "falsePositiveSignals": 1,
                "weightedCoverage": 14,
            },
            "medium": {
                "thresholdText": "> 7 天",
                "reviewSignals": 9,
                "highRiskSignals": 4,
                "falsePositiveSignals": 5,
                "weightedCoverage": 47,
            },
            "strict": {
                "thresholdText": "> 3 天",
                "reviewSignals": 16,
                "highRiskSignals": 6,
                "falsePositiveSignals": 10,
                "weightedCoverage": 61,
            },
        },
    },
    {
        "id": "SYN-KRI-QUERY-AGING",
        "name": "质疑超期未闭环率",
        "scope": "site_kri",
        "category": "常规运营",
        "unit": "%",
        "severityWeight": 4,
        "hardFloorTier": None,
        "description": "合成中心开放超过 14 天仍未解答的数据质疑占比，属常规数据清理运营指标。",
        "hardFloorRationale": None,
        "tiers": {
            "wide": {
                "thresholdText": "> 25%（超14天未解）",
                "reviewSignals": 2,
                "highRiskSignals": 1,
                "falsePositiveSignals": 1,
                "weightedCoverage": 12,
            },
            "medium": {
                "thresholdText": "> 15%（超14天未解）",
                "reviewSignals": 8,
                "highRiskSignals": 3,
                "falsePositiveSignals": 5,
                "weightedCoverage": 29,
            },
            "strict": {
                "thresholdText": "> 8%（超14天未解）",
                "reviewSignals": 14,
                "highRiskSignals": 5,
                "falsePositiveSignals": 9,
                "weightedCoverage": 39,
            },
        },
    },
    {
        "id": "SYN-KRI-VISIT-WINDOW",
        "name": "访视超窗偏离离散度",
        "scope": "site_kri",
        "category": "常规运营",
        "unit": "SD",
        "severityWeight": 4,
        "hardFloorTier": None,
        "description": "合成中心随访超窗率相对全研究均值的标准差倍数，属常规随访运营监测指标。",
        "hardFloorRationale": None,
        "tiers": {
            "wide": {
                "thresholdText": "> 3.0 SD",
                "reviewSignals": 2,
                "highRiskSignals": 1,
                "falsePositiveSignals": 1,
                "weightedCoverage": 10,
            },
            "medium": {
                "thresholdText": "> 2.0 SD",
                "reviewSignals": 8,
                "highRiskSignals": 3,
                "falsePositiveSignals": 5,
                "weightedCoverage": 24,
            },
            "strict": {
                "thresholdText": "> 1.2 SD",
                "reviewSignals": 13,
                "highRiskSignals": 4,
                "falsePositiveSignals": 9,
                "weightedCoverage": 32,
            },
        },
    },
)

_PRESET_SCENARIOS: tuple[dict[str, Any], ...] = (
    {
        "id": "infeasible_hard_floor",
        "label": "不可行保底阻断（18 条）",
        "shortLabel": "不可行保底阻断",
        "maxSignals": 18,
        "badge": "低于保底 26 条",
        "description": (
            "预算（18 条）低于 3 项核心安全/知情同意/研究级 QTL 保底中档叠加 3 项运营最低宽档所需的 26 条信号；"
            "系统失败关闭提示缺口 8 条，拒绝生成削减保底防线的妥协方案。"
        ),
    },
    {
        "id": "tight_budget_baseline_exceeded",
        "label": "紧预算基线超限（34 条）",
        "shortLabel": "紧预算基线超限",
        "maxSignals": 34,
        "badge": "常规全中档需 45 条",
        "description": (
            "固定全中档常规基线需消耗 45 条信号（超出预算 11 条）；寻优方案在守住全部核心保底前提下，"
            "将 SAE 迟报率收紧至严档并适度放宽 3 项常规运营指标，在 34 条预算内达成 271 分覆盖。"
        ),
    },
    {
        "id": "greedy_trap_local_search_jump",
        "label": "贪婪次优 vs 局部搜索改进（46 条）",
        "shortLabel": "贪婪次优 vs 局部搜索改进",
        "maxSignals": 46,
        "badge": "1 退 2 进净增 +20 分",
        "description": (
            "贪婪基线按单步边际性价比先升级数据录入延迟（+7 条/+33 分），导致剩余 5 条信号搁浅、停在 304 分；"
            "确定性局部搜索通过 1 退 2 进置换退回数据录入延迟至宽档，同时将知情同意与入排 QTL 双双收紧至严档，"
            "用满 46 条跃升至 324 分，追平 6×3 精确穷举基准。"
        ),
    },
    {
        "id": "ample_budget_diminishing_returns",
        "label": "充裕预算（65 条）",
        "shortLabel": "充裕预算",
        "maxSignals": 65,
        "badge": "覆盖 92.4% 边际递减",
        "description": (
            "3 项核心安全/知情同意/研究级 QTL 全部升至严档、3 项常规运营达中档（388/420 分，覆盖率 92.4%）；"
            "若继续追满全严档需额外增加 18 条信号（含大量非高危常规复核）仅换取 +32 分，直观体现边际收益递减。"
        ),
    },
)


def preset_max_signals() -> tuple[int, ...]:
    """Signal budgets of the approved demo presets, in catalog order."""
    return tuple(int(item["maxSignals"]) for item in _PRESET_SCENARIOS)


def _min_tier_index(indicator: dict[str, Any]) -> int:
    return 1 if indicator["hardFloorTier"] == "medium" else 0


def _tier_spec(indicator_idx: int, tier_idx: int) -> dict[str, Any]:
    tier_key = TIER_KEYS[tier_idx]
    return _BENCHMARK_INDICATORS[indicator_idx]["tiers"][tier_key]


def _combo_totals(combo: Sequence[int]) -> tuple[int, int, int, int]:
    signals = 0
    high_risk = 0
    false_pos = 0
    coverage = 0
    for idx, tier_idx in enumerate(combo):
        spec = _tier_spec(idx, tier_idx)
        signals += int(spec["reviewSignals"])
        high_risk += int(spec["highRiskSignals"])
        false_pos += int(spec["falsePositiveSignals"])
        coverage += int(spec["weightedCoverage"])
    return signals, high_risk, false_pos, coverage


def validate_study_id(raw_study_id: Sequence[str] | str | None) -> str:
    if isinstance(raw_study_id, Sequence) and not isinstance(raw_study_id, str):
        if len(raw_study_id) == 0:
            return SYNTHETIC_OPTIMIZER_STUDY_ID
        if len(raw_study_id) > 1:
            raise RbqmError(
                422,
                "SYNTHETIC_BENCHMARK_REQUIRED",
                "studyId 不允许重复传参，且仅支持合成规划基准 SYN-STUDY-OPT-001。",
            )
        candidate = raw_study_id[0]
    elif raw_study_id is None:
        return SYNTHETIC_OPTIMIZER_STUDY_ID
    else:
        candidate = raw_study_id

    if not isinstance(candidate, str):
        raise RbqmError(
            422,
            "SYNTHETIC_BENCHMARK_REQUIRED",
            "studyId 必须为已注册的 SYN-* 合成规划基准编号（SYN-STUDY-OPT-001）。",
        )
    cleaned = candidate.strip()
    if not cleaned.startswith("SYN-") or cleaned != SYNTHETIC_OPTIMIZER_STUDY_ID:
        raise RbqmError(
            422,
            "SYNTHETIC_BENCHMARK_REQUIRED",
            "资源约束阈值寻优仅支持只读合成规划基准 SYN-STUDY-OPT-001，拒绝非合成或未注册研究编号。",
        )
    return SYNTHETIC_OPTIMIZER_STUDY_ID


def validate_max_signals(raw_max_signals: Sequence[str] | str | int | None) -> int:
    if isinstance(raw_max_signals, Sequence) and not isinstance(raw_max_signals, str):
        if len(raw_max_signals) == 0:
            return DEFAULT_DEMO_MAX_SIGNALS
        if len(raw_max_signals) > 1:
            raise RbqmError(
                422,
                "INVALID_SIGNAL_BUDGET",
                f"最大可复核信号条数不接受重复传参，请传入 1 至 {MAX_DEMO_SIGNAL_BUDGET} 的正整数。",
            )
        value: object = raw_max_signals[0]
    elif raw_max_signals is None:
        return DEFAULT_DEMO_MAX_SIGNALS
    else:
        value = raw_max_signals

    if isinstance(value, bool):
        raise RbqmError(
            422,
            "INVALID_SIGNAL_BUDGET",
            f"最大可复核信号条数必须为 1 至 {MAX_DEMO_SIGNAL_BUDGET} 的正整数，不接受布尔值。",
        )

    if isinstance(value, int):
        if value < 1 or value > MAX_DEMO_SIGNAL_BUDGET:
            raise RbqmError(
                422,
                "INVALID_SIGNAL_BUDGET",
                f"最大可复核信号条数必须介于 1 至 {MAX_DEMO_SIGNAL_BUDGET} 条之间。",
            )
        return int(value)

    if isinstance(value, str):
        if len(value) == 0 or len(value) > MAX_SIGNAL_DIGITS or not _ASCII_UINT_RE.fullmatch(value):
            raise RbqmError(
                422,
                "INVALID_SIGNAL_BUDGET",
                f"最大可复核信号条数必须为 1 至 {MAX_DEMO_SIGNAL_BUDGET} 的纯正整数字符串。",
            )
        parsed = int(value)
        if parsed < 1 or parsed > MAX_DEMO_SIGNAL_BUDGET:
            raise RbqmError(
                422,
                "INVALID_SIGNAL_BUDGET",
                f"最大可复核信号条数必须介于 1 至 {MAX_DEMO_SIGNAL_BUDGET} 条之间。",
            )
        return parsed

    raise RbqmError(
        422,
        "INVALID_SIGNAL_BUDGET",
        f"最大可复核信号条数格式无效，必须为 1 至 {MAX_DEMO_SIGNAL_BUDGET} 的正整数。",
    )


def _serialize_indicators() -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    for ind in _BENCHMARK_INDICATORS:
        hard_protected = ind["hardFloorTier"] == "medium"
        allowed_tiers = ["medium", "strict"] if hard_protected else ["wide", "medium", "strict"]
        tiers_out: dict[str, dict[str, Any]] = {}
        for tier_key in TIER_KEYS:
            raw_tier = ind["tiers"][tier_key]
            tiers_out[tier_key] = {
                "tier": tier_key,
                "tierLabel": TIER_LABELS[tier_key],
                "thresholdText": raw_tier["thresholdText"],
                "reviewSignals": raw_tier["reviewSignals"],
                "highRiskSignals": raw_tier["highRiskSignals"],
                "falsePositiveSignals": raw_tier["falsePositiveSignals"],
                "weightedCoverage": raw_tier["weightedCoverage"],
                "allowed": tier_key in allowed_tiers,
            }
        rows.append({
            "id": ind["id"],
            "name": ind["name"],
            "scope": ind["scope"],
            "category": ind["category"],
            "unit": ind["unit"],
            "severityWeight": ind["severityWeight"],
            "hardFloorProtected": hard_protected,
            "hardFloorTier": ind["hardFloorTier"],
            "allowedTiers": allowed_tiers,
            "description": ind["description"],
            "tiers": tiers_out,
        })
    return rows


def _serialize_hard_constraints() -> list[dict[str, Any]]:
    constraints: list[dict[str, Any]] = []
    for ind in _BENCHMARK_INDICATORS:
        if ind["hardFloorTier"] != "medium":
            continue
        med = ind["tiers"]["medium"]
        constraints.append({
            "indicatorId": ind["id"],
            "name": ind["name"],
            "scope": ind["scope"],
            "category": ind["category"],
            "hardFloorTier": "medium",
            "hardFloorLabel": "保底硬约束：禁降宽档（最低中档）",
            "thresholdText": med["thresholdText"],
            "unit": ind["unit"],
            "minimumSignals": med["reviewSignals"],
            "highRiskSignals": med["highRiskSignals"],
            "falsePositiveSignals": med["falsePositiveSignals"],
            "weightedCoverage": med["weightedCoverage"],
            "rationale": ind["hardFloorRationale"],
        })
    return constraints


def _run_greedy(max_signals: int) -> list[int]:
    current = [_min_tier_index(ind) for ind in _BENCHMARK_INDICATORS]
    while True:
        cur_signals, _, _, cur_cov = _combo_totals(current)
        best_idx: int | None = None
        best_delta_cov = 0
        best_delta_sig = 1
        for idx in range(len(_BENCHMARK_INDICATORS)):
            if current[idx] >= 2:
                continue
            cand = list(current)
            cand[idx] += 1
            cand_signals, _, _, cand_cov = _combo_totals(cand)
            if cand_signals > max_signals:
                continue
            d_sig = cand_signals - cur_signals
            d_cov = cand_cov - cur_cov
            if best_idx is None:
                best_idx = idx
                best_delta_cov = d_cov
                best_delta_sig = d_sig
                continue
            # Exact cross-multiplication for d_cov / d_sig comparison;
            # ties broken by larger d_cov, then smaller indicator index.
            lhs = d_cov * best_delta_sig
            rhs = best_delta_cov * d_sig
            if lhs > rhs or (lhs == rhs and d_cov > best_delta_cov):
                best_idx = idx
                best_delta_cov = d_cov
                best_delta_sig = d_sig
        if best_idx is None:
            break
        current[best_idx] += 1
    return current


def _describe_transition(idx: int, from_tier: int, to_tier: int) -> dict[str, Any]:
    ind = _BENCHMARK_INDICATORS[idx]
    before = _tier_spec(idx, from_tier)
    after = _tier_spec(idx, to_tier)
    return {
        "indicatorId": ind["id"],
        "indicatorName": ind["name"],
        "fromTier": TIER_KEYS[from_tier],
        "toTier": TIER_KEYS[to_tier],
        "fromTierLabel": TIER_LABELS[TIER_KEYS[from_tier]],
        "toTierLabel": TIER_LABELS[TIER_KEYS[to_tier]],
        "signalDelta": int(after["reviewSignals"]) - int(before["reviewSignals"]),
        "coverageDelta": int(after["weightedCoverage"]) - int(before["weightedCoverage"]),
    }


def _generate_local_neighbors(current: Sequence[int]) -> list[tuple[str, tuple[int, ...], tuple[int, ...], list[int]]]:
    n = len(_BENCHMARK_INDICATORS)
    neighbors: list[tuple[str, tuple[int, ...], tuple[int, ...], list[int]]] = []

    # 1. Single indicator upgrade by 1 or 2 tiers
    for idx in range(n):
        for step in (1, 2):
            if current[idx] + step <= 2:
                cand = list(current)
                cand[idx] += step
                neighbors.append(("single_upgrade", (), (idx,), cand))

    # 2. 1-down-1-up and 1-down-2-up swaps respecting hard-floor constraints
    for down in range(n):
        min_t = _min_tier_index(_BENCHMARK_INDICATORS[down])
        if current[down] - 1 < min_t:
            continue
        for up1 in range(n):
            if up1 == down or current[up1] + 1 > 2:
                continue
            cand1 = list(current)
            cand1[down] -= 1
            cand1[up1] += 1
            neighbors.append(("swap_1_down_1_up", (down,), (up1,), cand1))
        for up1, up2 in itertools.combinations(range(n), 2):
            if down in (up1, up2) or current[up1] + 1 > 2 or current[up2] + 1 > 2:
                continue
            cand2 = list(current)
            cand2[down] -= 1
            cand2[up1] += 1
            cand2[up2] += 1
            neighbors.append(("swap_1_down_2_up", (down,), (up1, up2), cand2))

    return neighbors


def _is_better_combo(
    cand_cov: int,
    cand_sig: int,
    cand: Sequence[int],
    best_cov: int,
    best_sig: int,
    best: Sequence[int],
) -> bool:
    if cand_cov != best_cov:
        return cand_cov > best_cov
    if cand_sig != best_sig:
        return cand_sig < best_sig
    return tuple(cand) < tuple(best)


def _run_local_search(greedy_combo: Sequence[int], max_signals: int) -> tuple[list[int], list[dict[str, Any]]]:
    current = list(greedy_combo)
    steps: list[dict[str, Any]] = []
    step_index = 0

    while True:
        cur_sig, _, _, cur_cov = _combo_totals(current)
        best_choice: tuple[str, tuple[int, ...], tuple[int, ...], list[int], int, int] | None = None

        for move_type, relaxed_idxs, tightened_idxs, cand in _generate_local_neighbors(current):
            cand_sig, _, _, cand_cov = _combo_totals(cand)
            if cand_sig > max_signals or cand_cov <= cur_cov:
                continue
            if best_choice is None or _is_better_combo(
                cand_cov,
                cand_sig,
                cand,
                best_choice[5],
                best_choice[4],
                best_choice[3],
            ):
                best_choice = (move_type, relaxed_idxs, tightened_idxs, cand, cand_sig, cand_cov)

        if best_choice is None:
            break

        step_index += 1
        move_type, relaxed_idxs, tightened_idxs, next_combo, next_sig, next_cov = best_choice
        relaxed = [_describe_transition(i, current[i], next_combo[i]) for i in relaxed_idxs]
        tightened = [_describe_transition(i, current[i], next_combo[i]) for i in tightened_idxs]
        net_sig = next_sig - cur_sig
        net_cov = next_cov - cur_cov

        if move_type == "single_upgrade":
            move_label = "单指标直接上调"
            t = tightened[0]
            explanation = (
                f"第 {step_index} 步（{move_label}）：在剩余预算内将「{t['indicatorName']}」由"
                f"{t['fromTierLabel']}收紧至{t['toTierLabel']}（信号 {t['signalDelta']:+d} 条），"
                f"净增加权风险覆盖 +{net_cov} 分（总占用 {next_sig} 条，总得分 {next_cov} 分）。"
            )
        elif move_type == "swap_1_down_1_up":
            move_label = "1 退 1 进邻域置换"
            r = relaxed[0]
            t = tightened[0]
            explanation = (
                f"第 {step_index} 步（{move_label}）：将「{r['indicatorName']}」由{r['fromTierLabel']}放宽至"
                f"{r['toTierLabel']}（释放 {-r['signalDelta']} 条信号，覆盖 {r['coverageDelta']} 分），"
                f"腾出额度将「{t['indicatorName']}」由{t['fromTierLabel']}收紧至{t['toTierLabel']}"
                f"（信号 +{t['signalDelta']} 条，覆盖 +{t['coverageDelta']} 分）；"
                f"净信号变化 {net_sig:+d} 条，净覆盖增益 +{net_cov} 分（跃升至 {next_cov} 分）。"
            )
        else:
            move_label = "1 退 2 进邻域置换"
            r = relaxed[0]
            t1, t2 = tightened[0], tightened[1]
            explanation = (
                f"第 {step_index} 步（{move_label}）：将「{r['indicatorName']}」由{r['fromTierLabel']}放宽至"
                f"{r['toTierLabel']}（释放 {-r['signalDelta']} 条信号，覆盖 {r['coverageDelta']} 分），"
                f"换取「{t1['indicatorName']}」（{t1['fromTierLabel']}→{t1['toTierLabel']}，"
                f"+{t1['signalDelta']} 条/+{t1['coverageDelta']} 分）与「{t2['indicatorName']}」"
                f"（{t2['fromTierLabel']}→{t2['toTierLabel']}，+{t2['signalDelta']} 条/+{t2['coverageDelta']} 分）"
                f"同步升级；净信号变化 {net_sig:+d} 条，净覆盖增益 +{net_cov} 分（跃升至 {next_cov} 分）。"
            )

        steps.append({
            "stepIndex": step_index,
            "moveType": move_type,
            "moveLabel": move_label,
            "relaxed": relaxed,
            "tightened": tightened,
            "netSignalDelta": net_sig,
            "netCoverageGain": net_cov,
            "signalsAfter": next_sig,
            "coverageAfter": next_cov,
            "explanation": explanation,
        })
        current = next_combo

    return current, steps


def _run_exact_benchmark(max_signals: int) -> tuple[list[int], int, int]:
    min_tiers = [_min_tier_index(ind) for ind in _BENCHMARK_INDICATORS]
    hard_valid_count = 0
    feasible_count = 0
    best_combo: list[int] | None = None
    best_sig = 0
    best_cov = -1

    for combo_tuple in itertools.product(range(3), repeat=len(_BENCHMARK_INDICATORS)):
        if any(combo_tuple[i] < min_tiers[i] for i in range(len(_BENCHMARK_INDICATORS))):
            continue
        hard_valid_count += 1
        sig, _, _, cov = _combo_totals(combo_tuple)
        if sig > max_signals:
            continue
        feasible_count += 1
        if best_combo is None or _is_better_combo(cov, sig, combo_tuple, best_cov, best_sig, best_combo):
            best_combo = list(combo_tuple)
            best_sig = sig
            best_cov = cov

    if best_combo is None:
        raise AssertionError("Exact benchmark called on infeasible budget")
    return best_combo, hard_valid_count, feasible_count


def _build_method_plan(
    *,
    method_id: str,
    method_label: str,
    combo: Sequence[int],
    max_signals: int,
    max_possible_coverage: int,
    baseline_combo: Sequence[int],
    baseline_within_budget: bool,
    greedy_cov: int,
    exact_cov: int,
    improvement_steps: list[dict[str, Any]],
) -> dict[str, Any]:
    used_sig, high_sig, fp_sig, cov = _combo_totals(combo)
    base_sig, _, base_fp, base_cov = _combo_totals(baseline_combo)
    within_budget = used_sig <= max_signals
    over_budget = max(0, used_sig - max_signals)
    remaining_sig = max(0, max_signals - used_sig)
    uncovered_gap = max_possible_coverage - cov
    coverage_pct = round(cov / max_possible_coverage * 100.0, 1)

    gap_to_exact: int | None = (exact_cov - cov) if within_budget else None
    optimality_ratio: float | None = round(cov / exact_cov, 4) if (within_budget and exact_cov > 0) else None
    net_gain_vs_greedy = cov - greedy_cov

    selections: list[dict[str, Any]] = []
    uncovered_risks: list[dict[str, Any]] = []
    tighter_names: list[str] = []
    wider_names: list[str] = []

    for idx, tier_idx in enumerate(combo):
        ind = _BENCHMARK_INDICATORS[idx]
        tier_key = TIER_KEYS[tier_idx]
        spec = ind["tiers"][tier_key]
        strict_spec = ind["tiers"]["strict"]
        strict_cov = int(strict_spec["weightedCoverage"])
        item_cov = int(spec["weightedCoverage"])
        item_gap = strict_cov - item_cov
        base_tier_idx = baseline_combo[idx]

        if tier_idx > base_tier_idx:
            diff = "tighter"
            tighter_names.append(ind["name"])
        elif tier_idx < base_tier_idx:
            diff = "wider"
            wider_names.append(ind["name"])
        else:
            diff = "same"

        selections.append({
            "indicatorId": ind["id"],
            "indicatorName": ind["name"],
            "category": ind["category"],
            "scope": ind["scope"],
            "hardFloorProtected": ind["hardFloorTier"] == "medium",
            "hardFloorTier": ind["hardFloorTier"],
            "tier": tier_key,
            "tierLabel": TIER_LABELS[tier_key],
            "thresholdText": spec["thresholdText"],
            "unit": ind["unit"],
            "reviewSignals": spec["reviewSignals"],
            "highRiskSignals": spec["highRiskSignals"],
            "falsePositiveSignals": spec["falsePositiveSignals"],
            "weightedCoverage": item_cov,
            "strictCoverage": strict_cov,
            "uncoveredGap": item_gap,
            "diffFromBaseline": diff,
        })

        if tier_idx < 2:
            extra_sig = int(strict_spec["reviewSignals"]) - int(spec["reviewSignals"])
            uncovered_risks.append({
                "indicatorId": ind["id"],
                "indicatorName": ind["name"],
                "category": ind["category"],
                "hardFloorProtected": ind["hardFloorTier"] == "medium",
                "selectedTier": tier_key,
                "selectedTierLabel": TIER_LABELS[tier_key],
                "selectedThresholdText": spec["thresholdText"],
                "strictThresholdText": strict_spec["thresholdText"],
                "currentCoverage": item_cov,
                "strictCoverage": strict_cov,
                "uncoveredGap": item_gap,
                "additionalSignalsToStrict": extra_sig,
                "note": (
                    f"当前维持{TIER_LABELS[tier_key]}（{spec['thresholdText']}），距严档（{strict_spec['thresholdText']}）"
                    f"保留 {item_gap} 分未覆盖风险缺口；若继续收紧至严档需额外消耗 +{extra_sig} 条可复核信号。"
                ),
            })

    uncovered_risks.sort(key=lambda item: (-int(item["uncoveredGap"]), item["indicatorId"]))

    sig_delta = used_sig - base_sig
    cov_delta = cov - base_cov
    fp_delta = fp_sig - base_fp
    if not baseline_within_budget and within_budget:
        vs_base_summary = (
            f"常规全中档基线需 {base_sig} 条信号（超出预算 {base_sig - max_signals} 条，不可执行）；"
            f"本方案较常规基线节省 {-sig_delta} 条信号（误报复核信号 {fp_delta:+d} 条），确保在 {max_signals} 条预算内合规落地。"
        )
    elif sig_delta == 0 and cov_delta == 0:
        vs_base_summary = "与固定全中档常规基线档位及信号消耗完全一致。"
    else:
        tight_part = f"收紧「{'、'.join(tighter_names)}」" if tighter_names else "无指标额外收紧"
        wide_part = f"放宽「{'、'.join(wider_names)}」" if wider_names else "无指标放宽"
        vs_base_summary = (
            f"较固定全中档基线：{tight_part}，{wide_part}；"
            f"总信号变化 {sig_delta:+d} 条，严重度加权风险覆盖 {cov_delta:+d} 分，附带非高危复核信号 {fp_delta:+d} 条。"
        )

    if method_id == "baseline_medium":
        if within_budget:
            rec_summary = (
                f"固定全中档常规基线占用 {used_sig}/{max_signals} 条信号，加权覆盖 {cov} 分，"
                "未按指标严重度差异重分配边际信号额度，仅作常规静态对照。"
            )
        else:
            rec_summary = (
                f"固定全中档常规基线共需 {used_sig} 条信号，超出当前预算 {over_budget} 条，在当前资源约束下不可执行。"
            )
    elif method_id == "greedy":
        if gap_to_exact and gap_to_exact > 0:
            rec_summary = (
                f"贪婪基线按单步边际覆盖性价比推进至 {used_sig} 条信号（{cov} 分，余 {remaining_sig} 条），"
                f"因离散档位打包边界搁浅，距 6×3 精确基准仍差 {gap_to_exact} 分。"
            )
        else:
            rec_summary = (
                f"贪婪基线在 {used_sig}/{max_signals} 条信号下取得 {cov} 分加权风险覆盖（余 {remaining_sig} 条），"
                "当前预算下与精确穷举基准一致。"
            )
    elif method_id == "local_search":
        if improvement_steps:
            rec_summary = (
                f"推荐权衡方案：全部核心安全、知情同意与研究级 QTL 保底指标不低于中档；通过 {len(improvement_steps)} 步确定性邻域置换"
                f"跳出贪婪局部次优，较贪婪基线净增 +{net_gain_vs_greedy} 分（达 {cov}/{max_possible_coverage} 分，"
                f"占用 {used_sig}/{max_signals} 条信号，距 6×3 精确基准差距 {gap_to_exact} 分）。{vs_base_summary}"
            )
        else:
            rec_summary = (
                f"推荐权衡方案：全部核心安全、知情同意与研究级 QTL 保底指标不低于中档；在 {used_sig}/{max_signals} 条信号约束下"
                f"达成 {cov}/{max_possible_coverage} 分加权风险覆盖（距 6×3 精确基准差距 {gap_to_exact} 分）。{vs_base_summary}"
            )
    else:
        rec_summary = (
            f"小规模 6×3（729 组）合成网格穷举上界核验解：占用 {used_sig}/{max_signals} 条信号，加权覆盖 {cov} 分；"
            "仅用于核验近似方法差距，大规模场景不要求亦不宣称全局最优证明。"
        )

    return {
        "methodId": method_id,
        "methodLabel": method_label,
        "withinBudget": within_budget,
        "overBudgetSignals": over_budget,
        "hardConstraintsSatisfied": True,
        "usedSignals": used_sig,
        "remainingSignals": remaining_sig,
        "highRiskSignals": high_sig,
        "falsePositiveSignals": fp_sig,
        "weightedCoverage": cov,
        "maxPossibleCoverage": max_possible_coverage,
        "coveragePct": coverage_pct,
        "uncoveredRiskGap": uncovered_gap,
        "gapToExact": gap_to_exact,
        "optimalityRatio": optimality_ratio,
        "netGainVsGreedy": net_gain_vs_greedy,
        "vsBaseline": {
            "signalDelta": sig_delta,
            "coverageDelta": cov_delta,
            "falsePositiveDelta": fp_delta,
            "baselineWithinBudget": baseline_within_budget,
            "summary": vs_base_summary,
        },
        "selections": selections,
        "uncoveredRisks": uncovered_risks,
        "improvementSteps": improvement_steps,
        "recommendationSummary": rec_summary,
    }


def evaluate_resource_optimizer(
    study_id: Sequence[str] | str | None = SYNTHETIC_OPTIMIZER_STUDY_ID,
    max_signals: Sequence[str] | str | int | None = None,
) -> dict[str, Any]:
    checked_study = validate_study_id(study_id)
    budget = validate_max_signals(max_signals)

    min_combo = [_min_tier_index(ind) for ind in _BENCHMARK_INDICATORS]
    baseline_combo = [1 for _ in _BENCHMARK_INDICATORS]
    strict_combo = [2 for _ in _BENCHMARK_INDICATORS]

    min_required_signals, _, _, min_floor_coverage = _combo_totals(min_combo)
    baseline_medium_signals, _, _, _ = _combo_totals(baseline_combo)
    all_strict_signals, _, _, max_possible_coverage = _combo_totals(strict_combo)

    indicators_payload = _serialize_indicators()
    hard_constraints_payload = _serialize_hard_constraints()
    presets_payload = [dict(item) for item in _PRESET_SCENARIOS]

    if budget < min_required_signals:
        shortfall = min_required_signals - budget
        hard_floor_only_signals = sum(int(item["minimumSignals"]) for item in hard_constraints_payload)
        operational_floor_signals = min_required_signals - hard_floor_only_signals
        return {
            "isSynthetic": True,
            "readOnly": True,
            "studyId": checked_study,
            "studyTitle": SYNTHETIC_OPTIMIZER_STUDY_TITLE,
            "seed": SYNTHETIC_OPTIMIZER_SEED,
            "bannerDisclaimer": BANNER_DISCLAIMER,
            "exactBenchmarkDisclaimer": EXACT_BENCHMARK_DISCLAIMER,
            "budgetUnit": BUDGET_UNIT,
            "budgetUnitLabel": BUDGET_UNIT_LABEL,
            "defaultMaxSignals": DEFAULT_DEMO_MAX_SIGNALS,
            "maxAllowedSignals": MAX_DEMO_SIGNAL_BUDGET,
            "maxSignals": budget,
            "minimumRequiredSignals": min_required_signals,
            "hardFloorOnlySignals": hard_floor_only_signals,
            "operationalMinimumSignals": operational_floor_signals,
            "baselineMediumSignals": baseline_medium_signals,
            "allStrictSignals": all_strict_signals,
            "maxPossibleCoverage": max_possible_coverage,
            "minimumHardFloorCoverage": min_floor_coverage,
            "shortfallSignals": shortfall,
            "feasible": False,
            "infeasibleReasonCode": "BUDGET_BELOW_HARD_CONSTRAINTS",
            "infeasibleMessage": (
                f"当前最大可复核信号条数预算（{budget} 条）低于最低可行门槛 {min_required_signals} 条"
                f"（其中 3 项核心安全/知情同意/研究级 QTL 保底中档必查 {hard_floor_only_signals} 条 +"
                f" 3 项常规运营宽档最低 {operational_floor_signals} 条，预算缺口 {shortfall} 条）。"
                "系统严格保留安全与知情同意保底硬约束，不生成任何降档妥协推荐方案。"
            ),
            "totalGridCombinations": 3 ** len(_BENCHMARK_INDICATORS),
            "hardFloorValidCombinations": 216,
            "budgetFeasibleCombinations": 0,
            "hardConstraints": hard_constraints_payload,
            "indicators": indicators_payload,
            "presetScenarios": presets_payload,
            "baselineMedium": None,
            "greedy": None,
            "localSearch": None,
            "exactBenchmark": None,
        }

    greedy_combo = _run_greedy(budget)
    local_combo, improvement_steps = _run_local_search(greedy_combo, budget)
    exact_combo, hard_valid_count, feasible_count = _run_exact_benchmark(budget)

    _, _, _, greedy_cov = _combo_totals(greedy_combo)
    _, _, _, exact_cov = _combo_totals(exact_combo)
    baseline_within_budget = baseline_medium_signals <= budget

    baseline_plan = _build_method_plan(
        method_id="baseline_medium",
        method_label="固定常规基线（全中档）",
        combo=baseline_combo,
        max_signals=budget,
        max_possible_coverage=max_possible_coverage,
        baseline_combo=baseline_combo,
        baseline_within_budget=baseline_within_budget,
        greedy_cov=greedy_cov,
        exact_cov=exact_cov,
        improvement_steps=[],
    )
    greedy_plan = _build_method_plan(
        method_id="greedy",
        method_label="贪婪基线（边际性价比单步）",
        combo=greedy_combo,
        max_signals=budget,
        max_possible_coverage=max_possible_coverage,
        baseline_combo=baseline_combo,
        baseline_within_budget=baseline_within_budget,
        greedy_cov=greedy_cov,
        exact_cov=exact_cov,
        improvement_steps=[],
    )
    local_plan = _build_method_plan(
        method_id="local_search",
        method_label="确定性局部搜索（推荐权衡方案）",
        combo=local_combo,
        max_signals=budget,
        max_possible_coverage=max_possible_coverage,
        baseline_combo=baseline_combo,
        baseline_within_budget=baseline_within_budget,
        greedy_cov=greedy_cov,
        exact_cov=exact_cov,
        improvement_steps=improvement_steps,
    )
    exact_plan = _build_method_plan(
        method_id="exact_benchmark",
        method_label="6×3 精确穷举基准（729 组核验）",
        combo=exact_combo,
        max_signals=budget,
        max_possible_coverage=max_possible_coverage,
        baseline_combo=baseline_combo,
        baseline_within_budget=baseline_within_budget,
        greedy_cov=greedy_cov,
        exact_cov=exact_cov,
        improvement_steps=[],
    )

    hard_floor_only_signals = sum(int(item["minimumSignals"]) for item in hard_constraints_payload)
    operational_floor_signals = min_required_signals - hard_floor_only_signals

    return {
        "isSynthetic": True,
        "readOnly": True,
        "studyId": checked_study,
        "studyTitle": SYNTHETIC_OPTIMIZER_STUDY_TITLE,
        "seed": SYNTHETIC_OPTIMIZER_SEED,
        "bannerDisclaimer": BANNER_DISCLAIMER,
        "exactBenchmarkDisclaimer": EXACT_BENCHMARK_DISCLAIMER,
        "budgetUnit": BUDGET_UNIT,
        "budgetUnitLabel": BUDGET_UNIT_LABEL,
        "defaultMaxSignals": DEFAULT_DEMO_MAX_SIGNALS,
        "maxAllowedSignals": MAX_DEMO_SIGNAL_BUDGET,
        "maxSignals": budget,
        "minimumRequiredSignals": min_required_signals,
        "hardFloorOnlySignals": hard_floor_only_signals,
        "operationalMinimumSignals": operational_floor_signals,
        "baselineMediumSignals": baseline_medium_signals,
        "allStrictSignals": all_strict_signals,
        "maxPossibleCoverage": max_possible_coverage,
        "minimumHardFloorCoverage": min_floor_coverage,
        "shortfallSignals": 0,
        "feasible": True,
        "infeasibleReasonCode": None,
        "infeasibleMessage": None,
        "totalGridCombinations": 3 ** len(_BENCHMARK_INDICATORS),
        "hardFloorValidCombinations": hard_valid_count,
        "budgetFeasibleCombinations": feasible_count,
        "hardConstraints": hard_constraints_payload,
        "indicators": indicators_payload,
        "presetScenarios": presets_payload,
        "baselineMedium": baseline_plan,
        "greedy": greedy_plan,
        "localSearch": local_plan,
        "exactBenchmark": exact_plan,
    }

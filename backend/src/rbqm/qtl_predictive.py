"""Deterministic study-level QTL secondary warning limit & Beta-Binomial predictive monitor.

Pure Python standard-library implementation using ``math.lgamma``, ``math.exp``,
``math.fsum``, and ``decimal.Decimal`` (``ROUND_CEILING``) with zero Monte Carlo
randomness and zero third-party dependencies.

Governance invariants:
- Strictly synthetic ``SYN-*`` studies only.
- Strictly read-only: never mutates RBQM Store or ``var/ctq-monitoring-plan.json``.
- Dual-store physical isolation: ``sourceStore=rbqm`` reads RBQM Store only;
  ``sourceStore=ctq`` reads approved CtQ plan only and returns explicit
  ``hasApprovedProportionQtl=False`` when no approved proportion QTL exists
  (never falls back silently to RBQM Store).
- Confirmed prior configuration: per Qitong's 2027-01-02 19:19 selection
  (``msg_01MBB20C8W4EHN2EKTS9DJKF7P`` / ``msg_01MBB20CAP70JE5BCHD27KJJSC``),
  Jeffreys Beta(0.5, 0.5) is the confirmed default weakly-informative prior,
  always computed and returned side-by-side with Uniform Beta(1, 1) sensitivity
  while preserving read-only reference view switching.
"""

from __future__ import annotations

import copy
import json
import math
import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation, ROUND_CEILING
from pathlib import Path
from typing import Any

from src.ctq import service as ctq_service
from src.ctq.extractor import resolve_qtl_metric
from src.rbqm.service import RbqmError, get_store
from src.rbqm.synthetic import DISCLAIMER, STUDY_ID

DEFAULT_STUDY_ID = STUDY_ID
DEFAULT_SOURCE_STORE = "rbqm"
DEFAULT_SCENARIO_ID = "SYN-QTL-INTERIM-A"
DEFAULT_PRIOR_KEY = "jeffreys"

ALLOWED_SOURCE_STORES = frozenset({"rbqm", "ctq"})
ALLOWED_PRIOR_KEYS = frozenset({"jeffreys", "uniform"})
ALLOWED_EXPORT_FORMATS = frozenset({"json", "markdown"})

JEFFREYS_PRIOR: tuple[float, float] = (0.5, 0.5)
UNIFORM_PRIOR: tuple[float, float] = (1.0, 1.0)

SECONDARY_PROB_WARNING_CUTOFF = 0.20
ACTION_PROB_ALERT_CUTOFF = 0.50
TEMPORAL_DRIFT_Z_CUTOFF = 2.0
MAX_PLANNED_TOTAL_SUBJECTS = 100_000

SOURCE_STORE_LABELS: dict[str, str] = {
    "rbqm": "RBQM 阈值库",
    "ctq": "CtQ 已批计划",
}

PREDICTIVE_BAND_LABELS: dict[str, str] = {
    "action_prob_alert": "行动级预测告警",
    "secondary_prob_warning": "二级概率预警",
    "within_secondary_limit": "低于二级预测预警线",
}

OBSERVED_STATUS_LABELS: dict[str, str] = {
    "no_evaluated_subjects": "尚无已评价受试者（仅先验模式）",
    "action_limit_breached": "当前观测率已达/越过 QTL 行动限",
    "secondary_limit_breached": "当前观测率已达/越过二级预警限（未达行动限）",
    "within_secondary_limit": "当前观测率低于二级预警限",
}

EXCHANGEABILITY_DISCLAIMER = (
    "后验预测越界概率严格依赖可换性假设（Exchangeability）：剩余未评价受试者与已评价受试者服从"
    "同一独立同分布事件率，且不存在未校正的方案修订、中心结构突变或信息性删失。本输出仅用于期中"
    "人工复核参考，不构成因果疗效、临床最优或监管违规判定。"
)

PRIOR_SELECTION_STATUS = "confirmed_jeffreys_with_uniform_sensitivity"
PRIOR_SELECTION_DECISION_REF = "msg_01MBB20C8W4EHN2EKTS9DJKF7P / msg_01MBB20CAP70JE5BCHD27KJJSC"

PRIOR_SELECTION_NOTE = (
    "已按启曈 2027-01-02 19:19 选型（msg_01MBB20C8W4EHN2EKTS9DJKF7P / "
    "msg_01MBB20CAP70JE5BCHD27KJJSC）默认采用 Jeffreys Beta(0.5, 0.5) 弱信息先验，"
    "并同步并列展示 Uniform Beta(1, 1) 敏感度（保留只读参照视角切换）。"
)

DEMO_BAND_DISCLAIMER = (
    "演示预测分带线（0.20 二级概率预警 / 0.50 行动级预测告警）为完全合成演示配置，非监管法定值；"
    "所有处置必须由人工复核确认，本模块只读不自动修改阈值、不创建风险工单。"
)

ARCHIVE_WATERMARK = (
    "完全合成研究级 QTL 二级预警限与确定性 Beta-Binomial 后验预测越界监查归档"
    "（只读、双存储物理分离、Jeffreys 与 Uniform 双先验并列、可换性假设声明完备、零写回）"
)

_SYNTHETIC_STUDY_RE = re.compile(r"^SYN-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_METRIC_KEY_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$")
_INT_TOKEN_RE = re.compile(r"^-?[0-9]{1,9}$")
_FLOAT_TOKEN_RE = re.compile(r"^-?[0-9]{1,9}(?:\.[0-9]{1,12})?$")

_MONITOR_QUERY_KEYS = frozenset({
    "studyId",
    "sourceStore",
    "scenarioId",
    "defaultPrior",
    "metric",
    "observedEvents",
    "evaluatedSubjects",
    "plannedTotalSubjects",
    "priorAlpha",
    "priorBeta",
})
_EXPORT_QUERY_KEYS = _MONITOR_QUERY_KEYS | frozenset({"format"})


SYN_QTL_SCENARIOS: tuple[dict[str, Any], ...] = (
    {
        "scenarioId": "SYN-QTL-INTERIM-A",
        "label": "情景 A：期中预警（含后半程时间漂移）",
        "shortLabel": "情景 A · 期中预警",
        "description": (
            "期中已评价 100/200 例，重要方案偏离 11/100（11.0%），已跨过 6.25% 二级预警限"
            "但尚未跨过 12.5% QTL 行动限；前半程 2/50（4.0%）对比后半程 9/50（18.0%）触发显著时间漂移诊断。"
        ),
        "observedEvents": 11,
        "evaluatedSubjects": 100,
        "plannedTotalSubjects": 200,
        "stageHalves": {
            "earlyEvents": 2,
            "earlyEvaluated": 50,
            "lateEvents": 9,
            "lateEvaluated": 50,
        },
    },
    {
        "scenarioId": "SYN-QTL-EARLY-B",
        "label": "情景 B：早期小样本（双先验敏感度对照）",
        "shortLabel": "情景 B · 早期小样本",
        "description": (
            "早期已评价 40/200 例，重要方案偏离 4/40（10.0%）；小样本阶段 Jeffreys 与 Uniform "
            "终期越界概率存在 +0.0637 差异，透明揭示先验选择敏感度。"
        ),
        "observedEvents": 4,
        "evaluatedSubjects": 40,
        "plannedTotalSubjects": 200,
        "stageHalves": {
            "earlyEvents": 2,
            "earlyEvaluated": 20,
            "lateEvents": 2,
            "lateEvaluated": 20,
        },
    },
    {
        "scenarioId": "SYN-QTL-NEAR-C",
        "label": "情景 C：行动级预测告警",
        "shortLabel": "情景 C · 行动级告警",
        "description": (
            "期中已评价 120/200 例，重要方案偏离 16/120（13.33%），当前观测率已超过 12.5% QTL "
            "行动限且终期越界预测概率超过 0.50，触发行动级预测告警。"
        ),
        "observedEvents": 16,
        "evaluatedSubjects": 120,
        "plannedTotalSubjects": 200,
        "stageHalves": {
            "earlyEvents": 8,
            "earlyEvaluated": 60,
            "lateEvents": 8,
            "lateEvaluated": 60,
        },
    },
    {
        "scenarioId": "SYN-QTL-DONE-D",
        "label": "情景 D：锁库完结边界（N_rem = 0）",
        "shortLabel": "情景 D · 完结边界",
        "description": (
            "全部 200/200 例已评价完成（剩余未评价样本 N_rem = 0），重要方案偏离 25/200（12.5% ≥ 12.5%），"
            "终期越界预测概率退化为精确指示值 1.0000。"
        ),
        "observedEvents": 25,
        "evaluatedSubjects": 200,
        "plannedTotalSubjects": 200,
        "stageHalves": {
            "earlyEvents": 12,
            "earlyEvaluated": 100,
            "lateEvents": 13,
            "lateEvaluated": 100,
        },
    },
    {
        "scenarioId": "SYN-QTL-ZERO-E",
        "label": "情景 E：零事件边界（y = 0）",
        "shortLabel": "情景 E · 零事件边界",
        "description": (
            "已评价 50/200 例且暂未观察到重要方案偏离（0/50 = 0.0%），在弱信息共轭先验下后验均值仍严格为正，"
            "终期越界概率极低（0.0001）。"
        ),
        "observedEvents": 0,
        "evaluatedSubjects": 50,
        "plannedTotalSubjects": 200,
        "stageHalves": {
            "earlyEvents": 0,
            "earlyEvaluated": 25,
            "lateEvents": 0,
            "lateEvaluated": 25,
        },
    },
)

SCENARIOS_BY_ID: dict[str, dict[str, Any]] = {
    row["scenarioId"]: row for row in SYN_QTL_SCENARIOS
}


@dataclass(frozen=True)
class QtlMonitorQuery:
    study_id: str
    source_store: str
    scenario_id: str
    default_prior: str
    metric: str | None
    observed_events: int | None
    evaluated_subjects: int | None
    planned_total_subjects: int | None
    prior_alpha: float | None
    prior_beta: float | None
    export_format: str | None


def _reject_non_finite_constant(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant is not allowed: {token}")


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError(f"Duplicate JSON object key is not allowed: {key}")
        obj[key] = value
    return obj


def _is_real_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _is_finite_number(value: object) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return False
    return math.isfinite(float(value))


def _to_decimal(value: int | float | Decimal) -> Decimal:
    if isinstance(value, Decimal):
        if not value.is_finite():
            raise RbqmError(422, "INVALID_QTL_THRESHOLD", "QTL 阈值必须为有限数值，请求已拒绝。")
        return value
    if not _is_finite_number(value):
        raise RbqmError(422, "INVALID_QTL_THRESHOLD", "QTL 阈值必须为有限数值，请求已拒绝。")
    try:
        dec = Decimal(str(value))
    except InvalidOperation as error:
        raise RbqmError(422, "INVALID_QTL_THRESHOLD", "QTL 阈值无法精确解析为十进制数值，请求已拒绝。") from error
    if not dec.is_finite():
        raise RbqmError(422, "INVALID_QTL_THRESHOLD", "QTL 阈值必须为有限数值，请求已拒绝。")
    return dec


def _log_beta(a: float, b: float) -> float:
    return math.lgamma(a) + math.lgamma(b) - math.lgamma(a + b)


def _log_comb(n: int, k: int) -> float:
    return math.lgamma(n + 1) - math.lgamma(k + 1) - math.lgamma(n - k + 1)


def compute_min_breach_events(planned_total: int, action_threshold: float | Decimal) -> int:
    """Compute exact minimum total events M* = ceil(N_total * theta_QTL) via Decimal ROUND_CEILING."""
    if not _is_real_int(planned_total) or planned_total < 1 or planned_total > MAX_PLANNED_TOTAL_SUBJECTS:
        raise RbqmError(
            422,
            "INVALID_PLANNED_TOTAL",
            f"计划总受试者数 N_total 必须为 1 至 {MAX_PLANNED_TOTAL_SUBJECTS} 的整数，请求已拒绝。",
        )
    dec_theta = _to_decimal(action_threshold)
    if dec_theta <= Decimal("0") or dec_theta >= Decimal("1"):
        raise RbqmError(
            422,
            "INVALID_QTL_THRESHOLD",
            "比例型研究级 QTL 行动限 theta_QTL 必须严格位于 (0, 1) 开区间内，请求已拒绝。",
        )
    product = Decimal(planned_total) * dec_theta
    return int(product.to_integral_value(rounding=ROUND_CEILING))


def classify_predictive_band(prob: float) -> str:
    """Classify demo predictive probability band (non-regulatory)."""
    if prob >= ACTION_PROB_ALERT_CUTOFF:
        return "action_prob_alert"
    if prob >= SECONDARY_PROB_WARNING_CUTOFF:
        return "secondary_prob_warning"
    return "within_secondary_limit"


def compute_beta_binomial_prior_result(
    *,
    prior_key: str,
    label: str,
    alpha0: float,
    beta0: float,
    observed_events: int,
    evaluated_subjects: int,
    planned_total_subjects: int,
    min_breach_events: int,
) -> dict[str, Any]:
    """Compute exact closed-form Beta-Binomial posterior predictive breach probability."""
    if not _is_finite_number(alpha0) or not _is_finite_number(beta0) or float(alpha0) <= 0.0 or float(beta0) <= 0.0:
        raise RbqmError(
            422,
            "INVALID_PRIOR_PARAMETER",
            "Beta 共轭先验参数 alpha0 与 beta0 必须为严格大于 0 的有限数值，请求已拒绝。",
        )

    a0 = float(alpha0)
    b0 = float(beta0)
    y = observed_events
    n = evaluated_subjects
    n_rem = planned_total_subjects - n
    k_star = max(0, min_breach_events - y)

    a_post = a0 + y
    b_post = b0 + (n - y)
    post_sum = a_post + b_post
    post_mean = a_post / post_sum
    post_sd = math.sqrt((a_post * b_post) / ((post_sum * post_sum) * (post_sum + 1.0)))

    if n_rem == 0:
        exact_prob = 1.0 if y >= min_breach_events else 0.0
    elif k_star == 0:
        exact_prob = 1.0
    elif k_star > n_rem:
        exact_prob = 0.0
    else:
        log_denom = _log_beta(a_post, b_post)
        log_n_rem_fact = math.lgamma(n_rem + 1)
        log_terms: list[float] = []
        for k in range(k_star, n_rem + 1):
            log_choose = log_n_rem_fact - math.lgamma(k + 1) - math.lgamma(n_rem - k + 1)
            log_num = _log_beta(a_post + k, b_post + n_rem - k)
            log_terms.append(log_choose + log_num - log_denom)
        max_lp = max(log_terms)
        exact_prob = math.exp(max_lp) * math.fsum(math.exp(lp - max_lp) for lp in log_terms)
        exact_prob = min(1.0, max(0.0, exact_prob))

    band = classify_predictive_band(exact_prob)
    return {
        "priorKey": prior_key,
        "label": label,
        "alpha0": round(a0, 6),
        "beta0": round(b0, 6),
        "posteriorAlpha": round(a_post, 6),
        "posteriorBeta": round(b_post, 6),
        "posteriorMean": round(post_mean, 4),
        "posteriorSd": round(post_sd, 4),
        "breachProb": round(exact_prob, 4),
        "_exactBreachProb": exact_prob,
        "predictiveBand": band,
        "predictiveBandLabel": PREDICTIVE_BAND_LABELS[band],
    }


def compute_temporal_drift(
    *,
    observed_events: int,
    evaluated_subjects: int,
    stage_halves: dict[str, int] | None,
) -> dict[str, Any]:
    """Two-stage pooled-proportion z test for early-vs-late temporal drift."""
    if stage_halves is None or evaluated_subjects == 0:
        return {
            "available": False,
            "temporalDriftDetected": False,
            "driftZ": None,
            "zThreshold": TEMPORAL_DRIFT_Z_CUTOFF,
            "earlyEvents": None,
            "earlyEvaluated": None,
            "earlyRate": None,
            "lateEvents": None,
            "lateEvaluated": None,
            "lateRate": None,
            "interpretation": (
                "尚无已评价受试者或未提供前后半程分段计数，暂不进行时间漂移检验。"
            ),
        }

    required = ("earlyEvents", "earlyEvaluated", "lateEvents", "lateEvaluated")
    if not isinstance(stage_halves, dict) or any(key not in stage_halves for key in required):
        raise RbqmError(422, "INVALID_DRIFT_STAGES", "两阶段时间漂移计数缺少必需字段，请求已拒绝。")

    y1 = stage_halves["earlyEvents"]
    n1 = stage_halves["earlyEvaluated"]
    y2 = stage_halves["lateEvents"]
    n2 = stage_halves["lateEvaluated"]
    if not all(_is_real_int(v) for v in (y1, n1, y2, n2)):
        raise RbqmError(422, "INVALID_DRIFT_STAGES", "两阶段时间漂移计数必须为整数，请求已拒绝。")
    if n1 <= 0 or n2 <= 0 or y1 < 0 or y2 < 0 or y1 > n1 or y2 > n2:
        raise RbqmError(422, "INVALID_DRIFT_STAGES", "两阶段时间漂移计数越界，请求已拒绝。")
    if n1 + n2 != evaluated_subjects or y1 + y2 != observed_events:
        raise RbqmError(422, "INVALID_DRIFT_STAGES", "前后半程计数之和与累计 y/n 不一致，请求已拒绝。")

    p1 = y1 / n1
    p2 = y2 / n2
    p_pool = (y1 + y2) / (n1 + n2)
    se = math.sqrt(p_pool * (1.0 - p_pool) * (1.0 / n1 + 1.0 / n2))
    z_exact = 0.0 if se == 0.0 else (p2 - p1) / se
    detected = abs(z_exact) > TEMPORAL_DRIFT_Z_CUTOFF

    if detected:
        if z_exact > 0:
            direction = "后半程上升"
            follow_up = "提示可换性假设可能受损，请人工核查近期偏离恶化或方案变化。"
        else:
            direction = "后半程下降"
            follow_up = "提示可换性假设可能受损，请人工核查是否属实际改善、延迟上报/裁决积压或方案变化。"
        interpretation = (
            f"检出显著时间漂移（{direction}，z_drift = {z_exact:+.4f}，|z| > {TEMPORAL_DRIFT_Z_CUTOFF:.1f}）："
            f"前半程 {y1}/{n1}（{p1 * 100:.1f}%）对比后半程 {y2}/{n2}（{p2 * 100:.1f}%），"
            f"{follow_up}"
        )
    else:
        interpretation = (
            f"未检出显著两阶段时间漂移（z_drift = {z_exact:+.4f}，|z| ≤ {TEMPORAL_DRIFT_Z_CUTOFF:.1f}）："
            f"前半程 {y1}/{n1}（{p1 * 100:.1f}%）对比后半程 {y2}/{n2}（{p2 * 100:.1f}%）。"
        )

    return {
        "available": True,
        "temporalDriftDetected": detected,
        "driftZ": round(z_exact, 4),
        "zThreshold": TEMPORAL_DRIFT_Z_CUTOFF,
        "earlyEvents": y1,
        "earlyEvaluated": n1,
        "earlyRate": round(p1, 4),
        "lateEvents": y2,
        "lateEvaluated": n2,
        "lateRate": round(p2, 4),
        "interpretation": interpretation,
    }


def compute_qtl_predictive(
    *,
    observed_events: int,
    evaluated_subjects: int,
    planned_total_subjects: int,
    warning_threshold: float,
    action_threshold: float,
    unit: str,
    default_prior: str = DEFAULT_PRIOR_KEY,
    custom_prior: tuple[float, float] | None = None,
    stage_halves: dict[str, int] | None = None,
) -> dict[str, Any]:
    """Core deterministic Beta-Binomial QTL predictive calculation with strict fail-closed validation."""
    if not isinstance(unit, str) or unit != "proportion":
        raise RbqmError(
            422,
            "UNSUPPORTED_QTL_UNIT",
            "二项 Beta-Binomial 后验预测仅支持 unit=\"proportion\" 的比例型研究级 QTL，当前单位已拒绝且未自动换算。",
        )
    if default_prior not in ALLOWED_PRIOR_KEYS:
        raise RbqmError(
            422,
            "INVALID_PRIOR_SELECTION",
            "defaultPrior 仅支持字面量 jeffreys 或 uniform，非法先验参数已拒绝。",
        )

    dec_warn = _to_decimal(warning_threshold)
    dec_action = _to_decimal(action_threshold)
    if dec_action <= Decimal("0") or dec_action >= Decimal("1"):
        raise RbqmError(
            422,
            "INVALID_QTL_THRESHOLD",
            "比例型研究级 QTL 行动限 theta_QTL 必须严格位于 (0, 1) 开区间内，请求已拒绝。",
        )
    if dec_warn < Decimal("0") or dec_warn >= dec_action:
        raise RbqmError(
            422,
            "INVALID_QTL_THRESHOLD",
            "研究级 QTL 二级预警限 theta_warn 须满足 0 <= theta_warn < theta_QTL < 1，请求已拒绝。",
        )

    if not _is_real_int(planned_total_subjects):
        raise RbqmError(422, "INVALID_PLANNED_TOTAL", "计划总受试者数 N_total 必须为整数，请求已拒绝。")
    if planned_total_subjects < 1 or planned_total_subjects > MAX_PLANNED_TOTAL_SUBJECTS:
        raise RbqmError(
            422,
            "INVALID_PLANNED_TOTAL",
            f"计划总受试者数 N_total 必须为 1 至 {MAX_PLANNED_TOTAL_SUBJECTS} 的正整数，请求已拒绝。",
        )
    if not _is_real_int(evaluated_subjects) or not _is_real_int(observed_events):
        raise RbqmError(422, "INVALID_INTEGER_PARAM", "累计事件数 y 与已评价受试者数 n 必须为整数，请求已拒绝。")
    if evaluated_subjects < 0 or observed_events < 0:
        raise RbqmError(422, "NEGATIVE_COUNT", "累计事件数 y 与已评价受试者数 n 不能为负整数，请求已拒绝。")
    if evaluated_subjects > planned_total_subjects:
        raise RbqmError(422, "EVALUATED_EXCEEDS_PLANNED", "已评价受试者数 n 不能大于计划总数 N_total，请求已拒绝。")
    if observed_events > evaluated_subjects:
        raise RbqmError(422, "EVENTS_EXCEEDS_EVALUATED", "累计事件数 y 不能大于已评价受试者数 n，请求已拒绝。")

    m_star = compute_min_breach_events(planned_total_subjects, dec_action)
    n_rem = planned_total_subjects - evaluated_subjects
    k_star = max(0, m_star - observed_events)
    prior_only_mode = evaluated_subjects == 0

    jeffreys_raw = compute_beta_binomial_prior_result(
        prior_key="jeffreys",
        label="Jeffreys Beta(0.5, 0.5)",
        alpha0=JEFFREYS_PRIOR[0],
        beta0=JEFFREYS_PRIOR[1],
        observed_events=observed_events,
        evaluated_subjects=evaluated_subjects,
        planned_total_subjects=planned_total_subjects,
        min_breach_events=m_star,
    )
    uniform_raw = compute_beta_binomial_prior_result(
        prior_key="uniform",
        label="Uniform Beta(1, 1)",
        alpha0=UNIFORM_PRIOR[0],
        beta0=UNIFORM_PRIOR[1],
        observed_events=observed_events,
        evaluated_subjects=evaluated_subjects,
        planned_total_subjects=planned_total_subjects,
        min_breach_events=m_star,
    )

    custom_public: dict[str, Any] | None = None
    if custom_prior is not None:
        custom_raw = compute_beta_binomial_prior_result(
            prior_key="custom",
            label=f"自定义敏感度 Beta({custom_prior[0]:g}, {custom_prior[1]:g})",
            alpha0=custom_prior[0],
            beta0=custom_prior[1],
            observed_events=observed_events,
            evaluated_subjects=evaluated_subjects,
            planned_total_subjects=planned_total_subjects,
            min_breach_events=m_star,
        )
        custom_public = {k: v for k, v in custom_raw.items() if not k.startswith("_")}

    exact_delta = uniform_raw["_exactBreachProb"] - jeffreys_raw["_exactBreachProb"]
    jeffreys_public = {
        **{k: v for k, v in jeffreys_raw.items() if not k.startswith("_")},
        "isDefaultPrior": True,
        "isActiveReference": default_prior == "jeffreys",
        "selectionStatus": "confirmed_default_prior",
    }
    uniform_public = {
        **{k: v for k, v in uniform_raw.items() if not k.startswith("_")},
        "isDefaultPrior": False,
        "isActiveReference": default_prior == "uniform",
        "selectionStatus": "side_by_side_sensitivity_reference",
    }
    active_result = jeffreys_public if default_prior == "jeffreys" else uniform_public

    if prior_only_mode:
        observed_rate: float | None = None
        crossed_secondary = False
        crossed_action = False
        observed_status = "no_evaluated_subjects"
    else:
        observed_rate = round(observed_events / evaluated_subjects, 6)
        dec_y = Decimal(observed_events)
        dec_n = Decimal(evaluated_subjects)
        crossed_action = dec_y >= dec_n * dec_action
        crossed_secondary = dec_y >= dec_n * dec_warn
        if crossed_action:
            observed_status = "action_limit_breached"
        elif crossed_secondary:
            observed_status = "secondary_limit_breached"
        else:
            observed_status = "within_secondary_limit"

    drift = compute_temporal_drift(
        observed_events=observed_events,
        evaluated_subjects=evaluated_subjects,
        stage_halves=stage_halves,
    )

    priors_payload: dict[str, Any] = {
        "jeffreys": jeffreys_public,
        "uniform": uniform_public,
    }
    if custom_public is not None:
        priors_payload["custom"] = custom_public

    return {
        "minBreachEventsMStar": m_star,
        "remainingBreachThresholdKStar": k_star,
        "remainingSubjectsNRem": n_rem,
        "priorOnlyMode": prior_only_mode,
        "observedRate": observed_rate,
        "observedCrossedSecondaryLimit": crossed_secondary,
        "observedCrossedActionLimit": crossed_action,
        "observedThresholdStatus": observed_status,
        "observedThresholdStatusLabel": OBSERVED_STATUS_LABELS[observed_status],
        "posteriorMean": active_result["posteriorMean"],
        "posteriorSd": active_result["posteriorSd"],
        "posteriorMeanJeffreys": jeffreys_public["posteriorMean"],
        "posteriorSdJeffreys": jeffreys_public["posteriorSd"],
        "posteriorMeanUniform": uniform_public["posteriorMean"],
        "posteriorSdUniform": uniform_public["posteriorSd"],
        "breachProbJeffreys": jeffreys_public["breachProb"],
        "breachProbUniform": uniform_public["breachProb"],
        "priorSensitivityDelta": round(exact_delta, 4),
        "predictiveBand": active_result["predictiveBand"],
        "predictiveBandLabel": active_result["predictiveBandLabel"],
        "predictiveBandJeffreys": jeffreys_public["predictiveBand"],
        "predictiveBandJeffreysLabel": jeffreys_public["predictiveBandLabel"],
        "predictiveBandUniform": uniform_public["predictiveBand"],
        "predictiveBandUniformLabel": uniform_public["predictiveBandLabel"],
        "temporalDriftDetected": drift["temporalDriftDetected"],
        "driftZ": drift["driftZ"],
        "counts": {
            "observedEvents": observed_events,
            "evaluatedSubjects": evaluated_subjects,
            "plannedTotalSubjects": planned_total_subjects,
            "remainingSubjects": n_rem,
            "enrollmentProgressPct": round((evaluated_subjects / planned_total_subjects) * 100.0, 2),
            "observedRate": observed_rate,
            "minBreachEventsMStar": m_star,
            "remainingBreachThresholdKStar": k_star,
            "priorOnlyMode": prior_only_mode,
        },
        "priors": priors_payload,
        "drift": drift,
        "bandThresholds": {
            "secondaryProbWarning": SECONDARY_PROB_WARNING_CUTOFF,
            "actionProbAlert": ACTION_PROB_ALERT_CUTOFF,
            "nonRegulatory": True,
        },
    }


def _scenario_catalog() -> list[dict[str, Any]]:
    return [
        {
            "scenarioId": row["scenarioId"],
            "label": row["label"],
            "shortLabel": row["shortLabel"],
            "description": row["description"],
            "observedEvents": row["observedEvents"],
            "evaluatedSubjects": row["evaluatedSubjects"],
            "plannedTotalSubjects": row["plannedTotalSubjects"],
            "hasDriftAlertFixture": row["scenarioId"] == "SYN-QTL-INTERIM-A",
        }
        for row in SYN_QTL_SCENARIOS
    ]


def _parse_int_query(key: str, raw: str) -> int:
    if not _INT_TOKEN_RE.fullmatch(raw):
        raise RbqmError(422, "INVALID_INTEGER_PARAM", f"参数 {key} 必须为字面量整数，请求已拒绝。")
    return int(raw)


def _parse_float_query(key: str, raw: str) -> float:
    if not _FLOAT_TOKEN_RE.fullmatch(raw):
        raise RbqmError(422, "INVALID_PRIOR_PARAMETER", f"先验参数 {key} 必须为有限十进制实数，请求已拒绝。")
    value = float(raw)
    if not math.isfinite(value) or value <= 0.0:
        raise RbqmError(
            422,
            "INVALID_PRIOR_PARAMETER",
            f"先验参数 {key} 必须严格大于 0，请求已拒绝。",
        )
    return value


def parse_qtl_monitor_query(raw_query: bytes, *, export_route: bool) -> QtlMonitorQuery:
    """Validate raw ASCII query string before URL decoding. Fails closed with HTTP 422."""
    if not isinstance(raw_query, (bytes, bytearray)):
        raise RbqmError(422, "INVALID_QTL_MONITOR_QUERY", "QTL 预测监查查询参数格式非法，请求已拒绝。")
    try:
        text = bytes(raw_query).decode("ascii")
    except UnicodeDecodeError as error:
        raise RbqmError(422, "INVALID_QTL_MONITOR_QUERY", "QTL 预测监查仅接受 ASCII 字面量查询参数，请求已拒绝。") from error

    if any(ch in text for ch in "%+") or any(ch.isspace() for ch in text):
        raise RbqmError(422, "INVALID_QTL_MONITOR_QUERY", "QTL 预测监查不接受百分号编码、加号或空白字符，请求已拒绝。")

    allowed_keys = _EXPORT_QUERY_KEYS if export_route else _MONITOR_QUERY_KEYS
    seen: dict[str, str] = {}
    if text:
        for segment in text.split("&"):
            if not segment or "=" not in segment:
                raise RbqmError(422, "INVALID_QTL_MONITOR_QUERY", "QTL 预测监查查询参数格式非法，请求已拒绝。")
            key, value = segment.split("=", 1)
            if not key or not value:
                raise RbqmError(422, "INVALID_QTL_MONITOR_QUERY", "QTL 预测监查查询参数不能为空，请求已拒绝。")
            if key not in allowed_keys:
                raise RbqmError(422, "UNKNOWN_QUERY_PARAM", f"不支持的查询参数 {key}，请求已拒绝。")
            if key in seen:
                raise RbqmError(422, "DUPLICATE_QUERY_PARAM", f"不支持重复传入查询参数 {key}，请求已拒绝。")
            seen[key] = value

    study_id = seen.get("studyId", DEFAULT_STUDY_ID)
    if not _SYNTHETIC_STUDY_RE.fullmatch(study_id):
        raise RbqmError(422, "NON_SYNTHETIC_STUDY", "研究级 QTL 预测监查仅支持 SYN-* 完全合成研究编号，已拒绝请求。")

    source_store = seen.get("sourceStore", DEFAULT_SOURCE_STORE)
    if source_store not in ALLOWED_SOURCE_STORES:
        raise RbqmError(422, "INVALID_SOURCE_STORE", "sourceStore 仅支持字面量 rbqm 或 ctq，非法来源已拒绝。")

    scenario_id = seen.get("scenarioId", DEFAULT_SCENARIO_ID)
    if scenario_id not in SCENARIOS_BY_ID:
        raise RbqmError(422, "UNKNOWN_SCENARIO_ID", "未知的合成期中情景 scenarioId，请求已拒绝。")

    default_prior = seen.get("defaultPrior", DEFAULT_PRIOR_KEY)
    if default_prior not in ALLOWED_PRIOR_KEYS:
        raise RbqmError(422, "INVALID_PRIOR_SELECTION", "defaultPrior 仅支持字面量 jeffreys 或 uniform，请求已拒绝。")

    metric = seen.get("metric")
    if metric is not None and not _METRIC_KEY_RE.fullmatch(metric):
        raise RbqmError(422, "INVALID_QTL_METRIC", "metric 查询参数格式非法，请求已拒绝。")

    observed_events = _parse_int_query("observedEvents", seen["observedEvents"]) if "observedEvents" in seen else None
    evaluated_subjects = (
        _parse_int_query("evaluatedSubjects", seen["evaluatedSubjects"]) if "evaluatedSubjects" in seen else None
    )
    planned_total = (
        _parse_int_query("plannedTotalSubjects", seen["plannedTotalSubjects"])
        if "plannedTotalSubjects" in seen
        else None
    )

    prior_alpha = _parse_float_query("priorAlpha", seen["priorAlpha"]) if "priorAlpha" in seen else None
    prior_beta = _parse_float_query("priorBeta", seen["priorBeta"]) if "priorBeta" in seen else None
    if (prior_alpha is None) != (prior_beta is None):
        raise RbqmError(
            422,
            "INCOMPLETE_PRIOR_PAIR",
            "自定义先验参数 priorAlpha 与 priorBeta 必须成对传入，请求已拒绝。",
        )

    export_format: str | None = None
    if export_route:
        export_format = seen.get("format", "json")
        if export_format not in ALLOWED_EXPORT_FORMATS:
            raise RbqmError(422, "INVALID_EXPORT_FORMAT", "format 仅支持字面量 json 或 markdown，非法参数已拒绝。")

    return QtlMonitorQuery(
        study_id=study_id,
        source_store=source_store,
        scenario_id=scenario_id,
        default_prior=default_prior,
        metric=metric,
        observed_events=observed_events,
        evaluated_subjects=evaluated_subjects,
        planned_total_subjects=planned_total,
        prior_alpha=prior_alpha,
        prior_beta=prior_beta,
        export_format=export_format,
    )


def _resolve_rbqm_qtl_rule(study_id: str, metric: str | None) -> tuple[dict[str, Any], dict[str, Any]]:
    """Read-only lookup of the study's latest RBQM threshold version and study_qtl rule."""
    versions = get_store().thresholds().get("versions") or []
    matched_versions = [
        version
        for version in versions
        if isinstance(version, dict) and version.get("studyId") == study_id
    ]
    if not matched_versions:
        raise RbqmError(
            422,
            "NO_STUDY_QTL_RULE",
            f"RBQM 阈值库中未找到研究 {study_id} 的已配置阈值版本，请求已拒绝。",
        )
    latest = matched_versions[-1]
    rules = latest.get("rules")
    if not isinstance(rules, list):
        raise RbqmError(422, "CORRUPTED_RBQM_THRESHOLDS", "RBQM 阈值版本结构非法，请求已拒绝。")

    qtl_rules = [
        rule
        for rule in rules
        if isinstance(rule, dict) and rule.get("scope") == "study_qtl"
    ]
    if metric is not None:
        qtl_rules = [rule for rule in qtl_rules if rule.get("metric") == metric]
    if not qtl_rules:
        raise RbqmError(
            422,
            "NO_STUDY_QTL_RULE",
            f"RBQM 阈值库版本 {latest.get('configVersion')} 中未找到匹配的研究级 QTL 规则，请求已拒绝。",
        )
    if len(qtl_rules) > 1:
        raise RbqmError(
            422,
            "AMBIGUOUS_STUDY_QTL",
            "RBQM 阈值库中存在多条研究级 QTL 规则，请显式指定 metric 参数。",
        )
    rule = copy.deepcopy(qtl_rules[0])
    source_record = {
        "store": "rbqm",
        "storeLabel": SOURCE_STORE_LABELS["rbqm"],
        "configVersion": latest.get("configVersion"),
        "studyId": study_id,
        "operator": latest.get("operator"),
        "thresholdId": rule.get("thresholdId"),
        "ctqId": rule.get("ctqId"),
        "metric": rule.get("metric"),
        "dimension": rule.get("dimension"),
        "unit": rule.get("unit"),
        "warningThreshold": rule.get("warningThreshold"),
        "actionThreshold": rule.get("actionThreshold"),
        "rationale": rule.get("rationale"),
    }
    return rule, source_record


def _corrupted_ctq(detail: str) -> None:
    raise RbqmError(
        422,
        "CORRUPTED_CTQ_STORE",
        f"CtQ 监测计划存储损坏或结构非法（{detail}），已 fail-closed 拒绝读取且未回退 RBQM 阈值库。",
    )


def _resolved_ctq_qtl_metric(item: dict[str, Any]) -> str | None:
    if "metric" in item:
        return resolve_qtl_metric(None, item["metric"])
    return resolve_qtl_metric(item.get("title"))


def _validate_ctq_active_version(version: dict[str, Any], study_id: str) -> list[dict[str, Any]]:
    if version.get("studyCode") != study_id:
        _corrupted_ctq("studyCode mismatch")
    if version.get("status") != "approved" or version.get("approvalStatus") != "approved":
        _corrupted_ctq("approval status mismatch")
    version_id = version.get("versionId")
    if not isinstance(version_id, str) or not version_id.strip():
        _corrupted_ctq("missing versionId")
    study_qtls = version.get("studyQtls")
    if not isinstance(study_qtls, list):
        _corrupted_ctq("studyQtls must be a list")

    validated: list[dict[str, Any]] = []
    for item in study_qtls:
        if not isinstance(item, dict):
            _corrupted_ctq("studyQtls entry must be an object")
        resolved_metric = _resolved_ctq_qtl_metric(item)
        if resolved_metric is None:
            _corrupted_ctq("invalid QTL metric contract")
        unit = item.get("unit")
        if not isinstance(unit, str) or not unit.strip() or unit != unit.strip():
            _corrupted_ctq("missing or invalid QTL unit")
        warn = item.get("warningThreshold")
        act = item.get("actionThreshold")
        if not _is_finite_number(warn) or not _is_finite_number(act):
            _corrupted_ctq("non-finite QTL threshold")
        if float(warn) < 0.0 or float(act) <= 0.0 or float(warn) >= float(act):
            _corrupted_ctq("invalid QTL threshold ordering")
        validated.append({
            **copy.deepcopy(item),
            "metric": resolved_metric,
        })
    return validated


def _read_ctq_active_version_readonly(study_id: str) -> tuple[dict[str, Any] | None, list[dict[str, Any]]]:
    """Strictly read-only load of the active approved CtQ version for ``study_id``.

    Reads directly from disk when ``store_path()`` exists so corrupted or tampered
    files always fail closed with HTTP 422 without touching CtQ in-memory state or
    writing back to disk. Never touches RBQM Store.
    """
    path: Path = ctq_service.store_path()
    active_version: dict[str, Any] | None = None

    if path.exists():
        try:
            raw_text = path.read_text(encoding="utf-8")
            parsed = json.loads(
                raw_text,
                parse_constant=_reject_non_finite_constant,
                object_pairs_hook=_reject_duplicate_keys,
            )
        except (OSError, UnicodeDecodeError, ValueError, TypeError) as error:
            _corrupted_ctq(f"unreadable JSON: {error}")
            raise  # unreachable
        if not isinstance(parsed, dict):
            _corrupted_ctq("root payload must be a JSON object")
        versions = parsed.get("versions")
        version_order = parsed.get("version_order")
        if not isinstance(versions, dict) or not isinstance(version_order, list):
            _corrupted_ctq("versions or version_order has invalid type")
        if "drafts" in parsed and not isinstance(parsed["drafts"], dict):
            _corrupted_ctq("drafts must be an object")
        if "events" in parsed and not isinstance(parsed["events"], list):
            _corrupted_ctq("events must be a list")
        for vid in version_order:
            if not isinstance(vid, str) or vid not in versions or not isinstance(versions[vid], dict):
                _corrupted_ctq("version_order references missing or invalid version")
        for vid in reversed(version_order):
            candidate = versions[vid]
            if candidate.get("studyCode") == study_id and candidate.get("status") == "approved":
                active_version = copy.deepcopy(candidate)
                break
    else:
        snapshot = ctq_service.read_active_snapshot(study_id)
        if snapshot is not None:
            if not isinstance(snapshot, dict):
                _corrupted_ctq("in-memory snapshot is not an object")
            active_version = snapshot

    if active_version is None:
        return None, []
    validated_qtls = _validate_ctq_active_version(active_version, study_id)
    return active_version, validated_qtls


def _validate_counts_only(
    observed_events: int,
    evaluated_subjects: int,
    planned_total_subjects: int,
    custom_prior: tuple[float, float] | None,
) -> None:
    """Validate count and prior invariants even when sourceStore=ctq has an empty state."""
    if not _is_real_int(planned_total_subjects) or planned_total_subjects < 1 or planned_total_subjects > MAX_PLANNED_TOTAL_SUBJECTS:
        raise RbqmError(
            422,
            "INVALID_PLANNED_TOTAL",
            f"计划总受试者数 N_total 必须为 1 至 {MAX_PLANNED_TOTAL_SUBJECTS} 的正整数，请求已拒绝。",
        )
    if not _is_real_int(evaluated_subjects) or not _is_real_int(observed_events):
        raise RbqmError(422, "INVALID_INTEGER_PARAM", "累计事件数 y 与已评价受试者数 n 必须为整数，请求已拒绝。")
    if evaluated_subjects < 0 or observed_events < 0:
        raise RbqmError(422, "NEGATIVE_COUNT", "累计事件数 y 与已评价受试者数 n 不能为负整数，请求已拒绝。")
    if evaluated_subjects > planned_total_subjects:
        raise RbqmError(422, "EVALUATED_EXCEEDS_PLANNED", "已评价受试者数 n 不能大于计划总数 N_total，请求已拒绝。")
    if observed_events > evaluated_subjects:
        raise RbqmError(422, "EVENTS_EXCEEDS_EVALUATED", "累计事件数 y 不能大于已评价受试者数 n，请求已拒绝。")
    if custom_prior is not None:
        a0, b0 = custom_prior
        if not _is_finite_number(a0) or not _is_finite_number(b0) or float(a0) <= 0.0 or float(b0) <= 0.0:
            raise RbqmError(422, "INVALID_PRIOR_PARAMETER", "先验参数必须严格大于 0，请求已拒绝。")


def evaluate_qtl_monitor(query: QtlMonitorQuery) -> dict[str, Any]:
    """Build the complete read-only study-level QTL predictive monitor document."""
    scenario = SCENARIOS_BY_ID[query.scenario_id]
    has_count_override = (
        query.observed_events is not None
        or query.evaluated_subjects is not None
        or query.planned_total_subjects is not None
    )
    observed_events = scenario["observedEvents"] if query.observed_events is None else query.observed_events
    evaluated_subjects = scenario["evaluatedSubjects"] if query.evaluated_subjects is None else query.evaluated_subjects
    planned_total = (
        scenario["plannedTotalSubjects"]
        if query.planned_total_subjects is None
        else query.planned_total_subjects
    )
    stage_halves = None if has_count_override else scenario.get("stageHalves")
    custom_prior = (
        (query.prior_alpha, query.prior_beta)
        if query.prior_alpha is not None and query.prior_beta is not None
        else None
    )

    _validate_counts_only(observed_events, evaluated_subjects, planned_total, custom_prior)

    base_meta: dict[str, Any] = {
        "isSynthetic": True,
        "dataSourceMode": "synthetic",
        "readOnly": True,
        "writesThresholds": False,
        "autoCreateRiskDisabled": True,
        "physicalSeparationMaintained": True,
        "fellBackToRbqm": False,
        "studyId": query.study_id,
        "sourceStore": query.source_store,
        "sourceStoreLabel": SOURCE_STORE_LABELS[query.source_store],
        "scenarioId": query.scenario_id,
        "scenarioLabel": scenario["label"],
        "scenarioDescription": scenario["description"],
        "countsOverridden": has_count_override,
        "activePrior": query.default_prior,
        "priorSelectionStatus": PRIOR_SELECTION_STATUS,
        "priorSelectionDecisionRef": PRIOR_SELECTION_DECISION_REF,
        "readOnlyPriorViewSwitchEnabled": True,
        "priorSelectionNote": PRIOR_SELECTION_NOTE,
        "disclaimer": DISCLAIMER,
        "exchangeabilityDisclaimer": EXCHANGEABILITY_DISCLAIMER,
        "demoBandDisclaimer": DEMO_BAND_DISCLAIMER,
        "watermark": ARCHIVE_WATERMARK,
        "availableScenarios": _scenario_catalog(),
    }

    if query.source_store == "rbqm":
        rule, source_record = _resolve_rbqm_qtl_rule(query.study_id, query.metric)
        metric_name = str(rule.get("metric") or "")
        qtl_title = str(rule.get("dimension") or metric_name)
        unit = rule.get("unit")
        warning_threshold = rule.get("warningThreshold")
        action_threshold = rule.get("actionThreshold")
    else:
        active_version, study_qtls = _read_ctq_active_version_readonly(query.study_id)
        if query.metric is not None:
            matched_by_metric = [item for item in study_qtls if item["metric"] == query.metric]
            if matched_by_metric and matched_by_metric[0].get("unit") != "proportion":
                raise RbqmError(
                    422,
                    "UNSUPPORTED_QTL_UNIT",
                    "二项 Beta-Binomial 后验预测仅支持 unit=\"proportion\" 的比例型研究级 QTL，当前 CtQ QTL 单位不受支持。",
                )
            proportion_qtls = [item for item in matched_by_metric if item.get("unit") == "proportion"]
        else:
            proportion_qtls = [item for item in study_qtls if item.get("unit") == "proportion"]
        non_proportion_qtls = [item for item in study_qtls if item.get("unit") != "proportion"]

        if active_version is None or not proportion_qtls:
            if active_version is None:
                reason = "NO_APPROVED_CTQ_PLAN"
                message = (
                    f"研究 {query.study_id} 在 CtQ 计划文件中尚无已批准版本。"
                    "系统严格保持双存储物理分离，已返回显式空态，绝不静默回退到 RBQM 阈值库。"
                )
                source_record = None
            elif not study_qtls:
                reason = "NO_STUDY_QTL_IN_CTQ_PLAN"
                message = (
                    f"研究 {query.study_id} 的 CtQ 已批计划（{active_version['versionId']}）未包含研究级 QTL。"
                    "已返回显式空态，绝不静默回退到 RBQM 阈值库。"
                )
                source_record = {
                    "store": "ctq",
                    "storeLabel": SOURCE_STORE_LABELS["ctq"],
                    "versionId": active_version["versionId"],
                    "studyCode": active_version["studyCode"],
                    "studyTitle": active_version.get("studyTitle"),
                    "approvedBy": active_version.get("approvedBy"),
                    "approvedAt": active_version.get("approvedAt"),
                    "nonProportionQtlCount": 0,
                    "nonProportionQtls": [],
                }
            else:
                reason = "NO_PROPORTION_QTL_IN_CTQ_PLAN"
                message = (
                    f"研究 {query.study_id} 的 CtQ 已批计划（{active_version['versionId']}）"
                    "未包含 unit=\"proportion\" 的已批比例型研究级 QTL（仅含非 proportion 单位规则，"
                    "系统不自动换算且绝不静默回退到 RBQM 阈值库）。"
                )
                source_record = {
                    "store": "ctq",
                    "storeLabel": SOURCE_STORE_LABELS["ctq"],
                    "versionId": active_version["versionId"],
                    "studyCode": active_version["studyCode"],
                    "studyTitle": active_version.get("studyTitle"),
                    "approvedBy": active_version.get("approvedBy"),
                    "approvedAt": active_version.get("approvedAt"),
                    "nonProportionQtlCount": len(non_proportion_qtls),
                    "nonProportionQtls": [
                        {
                            "candidateId": item.get("candidateId"),
                            "metric": item["metric"],
                            "title": item.get("title"),
                            "unit": item.get("unit"),
                            "warningThreshold": item.get("warningThreshold"),
                            "actionThreshold": item.get("actionThreshold"),
                        }
                        for item in non_proportion_qtls
                    ],
                }
            return {
                **base_meta,
                "hasApprovedProportionQtl": False,
                "emptyStateReason": reason,
                "emptyStateMessage": message,
                "sourceRecord": source_record,
                "threshold": None,
                "minBreachEventsMStar": None,
                "remainingBreachThresholdKStar": None,
                "remainingSubjectsNRem": None,
                "priorOnlyMode": None,
                "observedRate": None,
                "observedCrossedSecondaryLimit": None,
                "observedCrossedActionLimit": None,
                "observedThresholdStatus": None,
                "observedThresholdStatusLabel": None,
                "posteriorMean": None,
                "posteriorSd": None,
                "posteriorMeanJeffreys": None,
                "posteriorSdJeffreys": None,
                "posteriorMeanUniform": None,
                "posteriorSdUniform": None,
                "breachProbJeffreys": None,
                "breachProbUniform": None,
                "priorSensitivityDelta": None,
                "predictiveBand": None,
                "predictiveBandLabel": None,
                "predictiveBandJeffreys": None,
                "predictiveBandJeffreysLabel": None,
                "predictiveBandUniform": None,
                "predictiveBandUniformLabel": None,
                "temporalDriftDetected": None,
                "driftZ": None,
                "counts": None,
                "priors": None,
                "drift": None,
                "bandThresholds": {
                    "secondaryProbWarning": SECONDARY_PROB_WARNING_CUTOFF,
                    "actionProbAlert": ACTION_PROB_ALERT_CUTOFF,
                    "nonRegulatory": True,
                },
            }

        if len(proportion_qtls) > 1:
            raise RbqmError(
                422,
                "AMBIGUOUS_STUDY_QTL",
                "CtQ 已批计划中存在多条比例型研究级 QTL，请显式指定 metric 参数。",
            )
        selected_ctq_qtl = proportion_qtls[0]
        metric_name = selected_ctq_qtl["metric"]
        qtl_title = str(selected_ctq_qtl.get("title") or metric_name)
        unit = selected_ctq_qtl.get("unit")
        warning_threshold = selected_ctq_qtl.get("warningThreshold")
        action_threshold = selected_ctq_qtl.get("actionThreshold")
        source_record = {
            "store": "ctq",
            "storeLabel": SOURCE_STORE_LABELS["ctq"],
            "versionId": active_version["versionId"],
            "studyCode": active_version["studyCode"],
            "studyTitle": active_version.get("studyTitle"),
            "approvedBy": active_version.get("approvedBy"),
            "approvedAt": active_version.get("approvedAt"),
            "candidateId": selected_ctq_qtl.get("candidateId"),
            "metric": metric_name,
            "title": qtl_title,
            "unit": unit,
            "warningThreshold": warning_threshold,
            "actionThreshold": action_threshold,
            "monitoringMethod": selected_ctq_qtl.get("monitoringMethod"),
        }

    computed = compute_qtl_predictive(
        observed_events=observed_events,
        evaluated_subjects=evaluated_subjects,
        planned_total_subjects=planned_total,
        warning_threshold=warning_threshold,
        action_threshold=action_threshold,
        unit=unit,
        default_prior=query.default_prior,
        custom_prior=custom_prior,
        stage_halves=stage_halves,
    )

    return {
        **base_meta,
        "hasApprovedProportionQtl": True,
        "emptyStateReason": None,
        "emptyStateMessage": None,
        "sourceRecord": source_record,
        "threshold": {
            "metric": metric_name,
            "title": qtl_title,
            "unit": unit,
            "warningThreshold": float(warning_threshold),
            "actionThreshold": float(action_threshold),
            "breachComparator": ">=",
            "sourceStore": query.source_store,
            "sourceStoreLabel": SOURCE_STORE_LABELS[query.source_store],
            "versionRef": (
                source_record.get("configVersion")
                if query.source_store == "rbqm"
                else source_record.get("versionId")
            ),
            "ruleId": (
                source_record.get("thresholdId")
                if query.source_store == "rbqm"
                else source_record.get("candidateId")
            ),
        },
        **computed,
    }


def qtl_monitor_export_filename(
    study_id: str,
    source_store: str,
    scenario_id: str,
    export_format: str,
) -> str:
    safe_study = re.sub(r"[^A-Za-z0-9._-]", "_", study_id)
    safe_source = re.sub(r"[^A-Za-z0-9._-]", "_", source_store)
    safe_scenario = re.sub(r"[^A-Za-z0-9._-]", "_", scenario_id)
    ext = "md" if export_format == "markdown" else "json"
    return f"rbm-synthetic-qtl-monitor-{safe_study}-{safe_source}-{safe_scenario}.{ext}"


def render_qtl_monitor_markdown(document: dict[str, Any], *, exported_at: str) -> str:
    """Render deterministic, self-contained Markdown archive matching the JSON document."""
    counts_overridden = bool(document.get("countsOverridden", False))
    scenario_line = (
        f"- scenarioId: {document['scenarioId']} ({document['scenarioLabel']}；"
        "已由自定义查询参数覆盖计数，非默认情景原始计数)"
        if counts_overridden
        else f"- scenarioId: {document['scenarioId']} ({document['scenarioLabel']})"
    )
    lines = [
        f"# 研究级 QTL 二级预警限与确定性 Beta-Binomial 后验预测越界监查归档（{document['studyId']}）",
        "",
        f"> **合成数据声明**：{document['disclaimer']}",
        f"> **归档水印**：{document['watermark']}",
        f"> **可换性假设声明**：{document['exchangeabilityDisclaimer']}",
        f"> **先验选型口径（已确认）**：{document['priorSelectionNote']}",
        f"> **演示分带与只读声明**：{document['demoBandDisclaimer']}",
        "",
        "## 1. 监查元数据与双存储隔离",
        f"- exportedAt: {exported_at}",
        f"- studyId: {document['studyId']}",
        f"- sourceStore: {document['sourceStore']} ({document['sourceStoreLabel']})",
        scenario_line,
        f"- countsOverridden: {'true' if counts_overridden else 'false'}",
        f"- hasApprovedProportionQtl: {'true' if document['hasApprovedProportionQtl'] else 'false'}",
        f"- physicalSeparationMaintained: {'true' if document['physicalSeparationMaintained'] else 'false'}",
        f"- fellBackToRbqm: {'true' if document['fellBackToRbqm'] else 'false'}",
        f"- readOnly: {'true' if document['readOnly'] else 'false'}",
        f"- writesThresholds: {'true' if document['writesThresholds'] else 'false'}",
        f"- activePrior: {document['activePrior']}",
        f"- priorSelectionStatus: {document['priorSelectionStatus']}",
        f"- priorSelectionDecisionRef: {document['priorSelectionDecisionRef']}",
        f"- readOnlyPriorViewSwitchEnabled: {'true' if document['readOnlyPriorViewSwitchEnabled'] else 'false'}",
    ]

    if not document["hasApprovedProportionQtl"]:
        lines.extend([
            "",
            "## 2. 显式空态说明（未回退 RBQM 阈值库）",
            f"- emptyStateReason: {document['emptyStateReason']}",
            f"- emptyStateMessage: {document['emptyStateMessage']}",
            "",
        ])
        return "\n".join(lines)

    threshold = document["threshold"]
    counts = document["counts"]
    jeffreys = document["priors"]["jeffreys"]
    uniform = document["priors"]["uniform"]
    drift = document["drift"]

    observed_rate_text = "null (priorOnlyMode=true)" if counts["observedRate"] is None else f"{counts['observedRate']:.4f}"
    drift_z_text = "null" if drift["driftZ"] is None else f"{drift['driftZ']:.4f}"

    lines.extend([
        "",
        "## 2. 研究级 QTL 阈值与期中进度",
        f"- metric: {threshold['metric']}",
        f"- title: {threshold['title']}",
        f"- unit: {threshold['unit']}",
        f"- versionRef: {threshold['versionRef']}",
        f"- ruleId: {threshold['ruleId']}",
        f"- warningThreshold (secondary limit): {threshold['warningThreshold']}",
        f"- actionThreshold (QTL action limit): {threshold['actionThreshold']}",
        f"- breachComparator: {threshold['breachComparator']}",
        f"- observedEvents (y): {counts['observedEvents']}",
        f"- evaluatedSubjects (n): {counts['evaluatedSubjects']}",
        f"- plannedTotalSubjects (N_total): {counts['plannedTotalSubjects']}",
        f"- remainingSubjectsNRem (N_rem): {counts['remainingSubjects']}",
        f"- enrollmentProgressPct: {counts['enrollmentProgressPct']}%",
        f"- observedRate: {observed_rate_text}",
        f"- priorOnlyMode: {'true' if document['priorOnlyMode'] else 'false'}",
        f"- minBreachEventsMStar (M*): {document['minBreachEventsMStar']}",
        f"- remainingBreachThresholdKStar (k*): {document['remainingBreachThresholdKStar']}",
        f"- observedThresholdStatus: {document['observedThresholdStatus']} ({document['observedThresholdStatusLabel']})",
        "",
        "## 3. 精确闭式 Beta-Binomial 后验预测结果（双先验并列）",
        "",
        "| 先验模型 | 先验参数 | 后验均值 | 后验标准差 | 终期越界概率 P_breach | 演示预测分带 | 状态说明 |",
        "| --- | --- | --- | --- | --- | --- | --- |",
        (
            f"| {jeffreys['label']} | Beta({jeffreys['alpha0']}, {jeffreys['beta0']}) "
            f"| {jeffreys['posteriorMean']:.4f} | {jeffreys['posteriorSd']:.4f} "
            f"| {jeffreys['breachProb']:.4f} | {jeffreys['predictiveBand']} ({jeffreys['predictiveBandLabel']}) "
            "| 默认弱信息先验（已确认选型） |"
        ),
        (
            f"| {uniform['label']} | Beta({uniform['alpha0']}, {uniform['beta0']}) "
            f"| {uniform['posteriorMean']:.4f} | {uniform['posteriorSd']:.4f} "
            f"| {uniform['breachProb']:.4f} | {uniform['predictiveBand']} ({uniform['predictiveBandLabel']}) "
            "| 敏感度并列参照 |"
        ),
        "",
        f"- breachProbJeffreys: {document['breachProbJeffreys']:.4f}",
        f"- breachProbUniform: {document['breachProbUniform']:.4f}",
        f"- priorSensitivityDelta (Uniform - Jeffreys): {document['priorSensitivityDelta']:+.4f}",
        f"- posteriorMean: {document['posteriorMean']:.4f}",
        f"- posteriorSd: {document['posteriorSd']:.4f}",
        f"- predictiveBand: {document['predictiveBand']}",
        f"- predictiveBandJeffreys: {document['predictiveBandJeffreys']}",
        f"- predictiveBandUniform: {document['predictiveBandUniform']}",
    ])

    custom = document["priors"].get("custom")
    if isinstance(custom, dict):
        lines.append(
            f"- customPrior ({custom['label']}): breachProb={custom['breachProb']:.4f}, "
            f"posteriorMean={custom['posteriorMean']:.4f}, posteriorSd={custom['posteriorSd']:.4f}, "
            f"predictiveBand={custom['predictiveBand']}"
        )

    lines.extend([
        "",
        "## 4. 两阶段时间漂移诊断（可换性核查）",
        f"- driftAvailable: {'true' if drift['available'] else 'false'}",
        f"- temporalDriftDetected: {'true' if drift['temporalDriftDetected'] else 'false'}",
        f"- driftZ: {drift_z_text}",
        f"- zThreshold: {drift['zThreshold']}",
    ])
    if drift["available"]:
        lines.extend([
            f"- earlyHalf: {drift['earlyEvents']}/{drift['earlyEvaluated']} ({drift['earlyRate']:.4f})",
            f"- lateHalf: {drift['lateEvents']}/{drift['lateEvaluated']} ({drift['lateRate']:.4f})",
        ])
    lines.extend([
        f"- interpretation: {drift['interpretation']}",
        "",
    ])
    return "\n".join(lines)

"""Read-only Central Statistical Monitoring (CSM) sample-size-adjusted funnel plot engine.

Pure Python standard-library deterministic implementation (zero third-party math
dependencies) over 100% synthetic ``SYN-*`` datasets.

Methodology note (selected default estimator):
Per owner selection on 2027-01-02 19:19 (msg_01MBB20C8W4EHN2EKTS9DJKF7P /
msg_01MBB20CAP70JE5BCHD27KJJSC), the default estimator uses Spiegelhalter 10%
Winsorized overdispersion (``phi_win``) with small-site-pool warnings (``m <= 5``).
Both ``phi_win`` and the un-Winsorized Pearson reference ``phi_raw``—together
with their respective adjusted z-scores and band classifications—are always
computed and exposed, and read-only comparison switching remains available via
``overdispersionMethod``.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from typing import Any, Mapping, Sequence

from src.rbqm.service import RbqmError
from src.rbqm.synthetic import DISCLAIMER

CSM_FUNNEL_BANNER_DISCLAIMER = (
    "完全合成中心化统计监查（CSM）样本量校正漏斗图演示（SYN-* 合成数据，非真实临床试验数据；"
    "仅作统计偏离信号筛选，不构成中心质量排名、欺诈认定或自动根因推断；纯只读零写回）"
)

CSM_FUNNEL_ARCHIVE_WATERMARK = (
    "完全合成中心化统计监查（CSM）样本量校正漏斗图归档"
    "（SYN-* 演示数据，非真实临床试验或患者记录，不含自动根因推断、自动风险工单或中心质量排名）"
)

METHOD_ASSUMPTION_STATUS = "owner_selected_default"
METHOD_ASSUMPTION_NOTE = (
    "已按启曈 2027-01-02 19:19 选型（msg_01MBB20C8W4EHN2EKTS9DJKF7P / "
    "msg_01MBB20CAP70JE5BCHD27KJJSC）默认采用 Spiegelhalter 10% Winsorized 过离散估计"
    "并附小中心池（m ≤ 5）提示，同时继续并列展示未 Winsorized φ̂_raw 并保留只读口径对照切换。"
)

DEFAULT_STUDY_ID = "SYN-STUDY-FUNNEL-001"
DEFAULT_OVERDISPERSION_METHOD = "winsorized_10"
REQUIRED_UNIT = "proportion"
SNAPSHOT_AT = "2026-12-27T00:00:00Z"

Z_WARNING_95 = 1.96
Z_ACTION_998 = 3.09
WINSOR_TAIL_PROPORTION = 0.10
SMALL_SAMPLE_MIN_EXPECTED = 5
FISHER_TOLERANCE = 1e-12

_SYNTHETIC_ID_RE = re.compile(r"^SYN-[A-Za-z0-9][A-Za-z0-9._-]{0,63}$")
_OVERDISPERSION_METHODS = frozenset({"winsorized_10", "raw_pearson"})
_EXPORT_FORMATS = frozenset({"json", "markdown"})
_FUNNEL_QUERY_KEYS = frozenset({"studyId", "metric", "overdispersionMethod"})
_EXPORT_QUERY_KEYS = frozenset({"studyId", "metric", "overdispersionMethod", "format"})

_METHOD_LABELS = {
    "winsorized_10": "Spiegelhalter 10% Winsorized φ̂_win（已选定默认口径）",
    "raw_pearson": "未 Winsorized Pearson φ̂_raw（只读参照口径）",
}

_BAND_LABELS = {
    "action_998": "99.8% 行动带",
    "warning_95_998": "95%–99.8% 预警带",
    "within_95": "95% 控制带内",
    "small_sample_exact_only": "小样本精确守卫",
}

_BAND_KEYS = (
    "action_998",
    "warning_95_998",
    "within_95",
    "small_sample_exact_only",
)


def _site(site_id: str, site_name: str, events: int, denominator: int) -> dict[str, Any]:
    return {
        "siteId": site_id,
        "siteName": site_name,
        "events": events,
        "denominator": denominator,
        "blindingSensitive": False,
    }


SYNTHETIC_FUNNEL_DATASETS: dict[str, dict[str, Any]] = {
    "SYN-STUDY-FUNNEL-001": {
        "studyId": "SYN-STUDY-FUNNEL-001",
        "studyTitle": "合成中心化统计监查基准研究（6 中心非均衡入组）",
        "defaultMetric": "important_pd_proportion",
        "metrics": {
            "important_pd_proportion": {
                "metric": "important_pd_proportion",
                "metricLabel": "重要方案偏离率",
                "metricDescription": "每中心发生至少一次重要方案偏离（Important PD）的受试者比例（纯合成算例）",
                "unit": "proportion",
                "sites": [
                    _site("SYN-SITE-101", "合成中心 101", 15, 50),
                    _site("SYN-SITE-102", "合成中心 102", 4, 50),
                    _site("SYN-SITE-103", "合成中心 103", 6, 60),
                    _site("SYN-SITE-104", "合成中心 104", 5, 50),
                    _site("SYN-SITE-105", "合成中心 105", 3, 45),
                    _site("SYN-SITE-106", "合成中心 106", 1, 5),
                ],
            },
            "overdue_consent_proportion": {
                "metric": "overdue_consent_proportion",
                "metricLabel": "逾期知情同意率",
                "metricDescription": "每中心发生逾期重签知情同意的受试者比例（纯合成对照算例）",
                "unit": "proportion",
                "sites": [
                    _site("SYN-SITE-101", "合成中心 101", 13, 50),
                    _site("SYN-SITE-102", "合成中心 102", 6, 50),
                    _site("SYN-SITE-103", "合成中心 103", 7, 60),
                    _site("SYN-SITE-104", "合成中心 104", 5, 50),
                    _site("SYN-SITE-105", "合成中心 105", 5, 45),
                    _site("SYN-SITE-106", "合成中心 106", 1, 5),
                ],
            },
        },
    },
    "SYN-STUDY-FUNNEL-SMALLPOOL": {
        "studyId": "SYN-STUDY-FUNNEL-SMALLPOOL",
        "studyTitle": "合成小中心池边界情景（m=4 附小池提醒，含 n_i=0 排除）",
        "defaultMetric": "important_pd_proportion",
        "metrics": {
            "important_pd_proportion": {
                "metric": "important_pd_proportion",
                "metricLabel": "重要方案偏离率",
                "metricDescription": "4 个有效中心加 1 个分母为零中心（展示 m=4 小中心池告警与 ERR_ZERO_DENOMINATOR 排除）",
                "unit": "proportion",
                "sites": [
                    _site("SYN-SITE-201", "合成中心 201", 14, 50),
                    _site("SYN-SITE-202", "合成中心 202", 6, 50),
                    _site("SYN-SITE-203", "合成中心 203", 7, 60),
                    _site("SYN-SITE-204", "合成中心 204", 6, 55),
                    _site("SYN-SITE-205", "合成中心 205（未入组）", 0, 0),
                ],
            },
        },
    },
    "SYN-STUDY-FUNNEL-EDGE": {
        "studyId": "SYN-STUDY-FUNNEL-EDGE",
        "studyTitle": "合成边界守卫验证研究（m=2 / 全零事件 / 低离散钳制）",
        "defaultMetric": "two_site_pool_proportion",
        "metrics": {
            "two_site_pool_proportion": {
                "metric": "two_site_pool_proportion",
                "metricLabel": "双中心池重要偏离率（m=2 跳过过离散）",
                "metricDescription": "仅 2 个有效中心，触发 overdispersionBypassed=true 且强制仅走 Fisher 精确检验",
                "unit": "proportion",
                "sites": [
                    _site("SYN-SITE-301", "合成中心 301", 10, 40),
                    _site("SYN-SITE-302", "合成中心 302", 4, 40),
                ],
            },
            "zero_event_proportion": {
                "metric": "zero_event_proportion",
                "metricLabel": "全零事件率（p̂=0 零方差守卫）",
                "metricDescription": "合并率 p̂=0，触发 zeroVarianceGuard=true 防止除零并全部走精确检验",
                "unit": "proportion",
                "sites": [
                    _site("SYN-SITE-301", "合成中心 301", 0, 40),
                    _site("SYN-SITE-302", "合成中心 302", 0, 35),
                    _site("SYN-SITE-303", "合成中心 303", 0, 30),
                    _site("SYN-SITE-304", "合成中心 304", 0, 25),
                ],
            },
            "underdispersed_proportion": {
                "metric": "underdispersed_proportion",
                "metricLabel": "低离散均衡偏离率（φ̂_win 钳制为 1.0）",
                "metricDescription": "中心间方差低于二项理论方差，验证 φ̂_win 下界钳制为 1.0 不收缩控制带",
                "unit": "proportion",
                "sites": [
                    _site("SYN-SITE-301", "合成中心 301", 8, 50),
                    _site("SYN-SITE-302", "合成中心 302", 7, 50),
                    _site("SYN-SITE-303", "合成中心 303", 9, 60),
                    _site("SYN-SITE-304", "合成中心 304", 8, 55),
                    _site("SYN-SITE-305", "合成中心 305", 7, 45),
                    _site("SYN-SITE-306", "合成中心 306", 8, 50),
                ],
            },
        },
    },
}


def _round4(value: float) -> float:
    rounded = round(float(value), 4)
    return 0.0 if rounded == 0.0 else rounded


def _is_valid_syn_id(value: object) -> bool:
    return isinstance(value, str) and bool(_SYNTHETIC_ID_RE.fullmatch(value))


def _is_exact_int(value: object) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _linear_quantile(values: Sequence[float], q: float) -> float:
    """Linear-interpolated empirical quantile matching Type 7 / NumPy default."""
    ordered = sorted(values)
    if not ordered:
        raise ValueError("cannot compute quantile of empty sequence")
    pos = (len(ordered) - 1) * q
    lo = math.floor(pos)
    hi = math.ceil(pos)
    if lo == hi:
        return ordered[lo]
    return ordered[lo] + (ordered[hi] - ordered[lo]) * (pos - lo)


def _hypergeom_prob(n_site: int, n_total: int, y_total: int, k: int) -> float:
    """Exact hypergeometric probability mass P(X = k) using stdlib math.comb."""
    num = math.comb(n_site, k) * math.comb(n_total - n_site, y_total - k)
    denom = math.comb(n_total, y_total)
    if num == 0:
        return 0.0
    if n_total <= 1000:
        return num / denom
    return math.exp(math.log(num) - math.log(denom))


def fisher_exact_two_sided(
    site_events: int,
    site_n: int,
    total_events: int,
    total_n: int,
    *,
    tol: float = FISHER_TOLERANCE,
) -> float:
    """Two-sided hypergeometric Fisher exact p-value for site i vs rest of pool.

    2x2 table:
      Site i : [y_i,         n_i - y_i]
      Others : [Y - y_i, (N - n_i) - (Y - y_i)]
    Sums P(X = k) over all k in support with P(X = k) <= P(X = y_i) + tol.
    """
    k_min = max(0, total_events - (total_n - site_n))
    k_max = min(site_n, total_events)
    p_obs = _hypergeom_prob(site_n, total_n, total_events, site_events)
    threshold = p_obs + tol
    p_sum = 0.0
    for k in range(k_min, k_max + 1):
        pk = _hypergeom_prob(site_n, total_n, total_events, k)
        if pk <= threshold:
            p_sum += pk
    return min(1.0, p_sum)


def compute_input_batch_hash(
    study_id: str,
    metric: str,
    unit: str,
    sites: Sequence[Mapping[str, Any]],
) -> str:
    """Deterministic SHA-256 hash of the canonical synthetic CSM input batch."""
    canonical_rows = [
        {
            "siteId": str(row["siteId"]),
            "events": int(row["events"]),
            "denominator": int(row["denominator"]),
        }
        for row in sites
    ]
    payload = {
        "studyId": study_id,
        "metric": metric,
        "unit": unit,
        "sites": canonical_rows,
    }
    encoded = json.dumps(payload, ensure_ascii=True, separators=(",", ":"), sort_keys=False).encode("utf-8")
    return f"csm-syn-{hashlib.sha256(encoded).hexdigest()[:16]}"


def available_studies_catalog(
    datasets: Mapping[str, Mapping[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    source = SYNTHETIC_FUNNEL_DATASETS if datasets is None else datasets
    catalog: list[dict[str, Any]] = []
    for study_id, study in source.items():
        metrics = [
            {
                "metric": metric_id,
                "metricLabel": str(metric_spec["metricLabel"]),
                "unit": str(metric_spec["unit"]),
            }
            for metric_id, metric_spec in study["metrics"].items()
        ]
        catalog.append(
            {
                "studyId": study_id,
                "studyTitle": str(study["studyTitle"]),
                "defaultMetric": str(study["defaultMetric"]),
                "metrics": metrics,
            }
        )
    return catalog


def parse_csm_funnel_query(
    raw_query: bytes | str,
    *,
    export_route: bool,
    datasets: Mapping[str, Mapping[str, Any]] | None = None,
) -> dict[str, str]:
    """Fail-closed literal query parser for CSM funnel routes.

    Rejects percent-encoded keys/values, '+' substitution, empty assignments,
    duplicate keys, unknown override parameters (e.g. ``override_p``), non-SYN
    study IDs, unknown studies/metrics, and unsupported export formats with HTTP 422.
    """
    if isinstance(raw_query, (bytes, bytearray)):
        try:
            query_str = bytes(raw_query).decode("ascii")
        except UnicodeDecodeError as exc:
            raise RbqmError(
                422,
                "INVALID_CSM_FUNNEL_QUERY",
                "CSM 漏斗图查询参数包含非 ASCII 字符，请求已拒绝。",
            ) from exc
    elif isinstance(raw_query, str):
        query_str = raw_query
    else:
        raise RbqmError(422, "INVALID_CSM_FUNNEL_QUERY", "CSM 漏斗图查询参数格式非法，请求已拒绝。")

    allowed_keys = _EXPORT_QUERY_KEYS if export_route else _FUNNEL_QUERY_KEYS
    seen: dict[str, str] = {}
    if query_str != "":
        segments = query_str.split("&")
        if any(not segment or "=" not in segment for segment in segments):
            raise RbqmError(
                422,
                "INVALID_CSM_FUNNEL_QUERY",
                "CSM 漏斗图查询参数格式非法（存在空段或缺少等号），请求已拒绝。",
            )
        for segment in segments:
            key, value = segment.split("=", 1)
            if "%" in key or "+" in key or key not in allowed_keys:
                raise RbqmError(
                    422,
                    "UNKNOWN_QUERY_PARAM",
                    f"CSM 漏斗图不接受未知、编码或覆盖类查询参数（{key}），请求已拒绝。",
                )
            if key in seen:
                raise RbqmError(
                    422,
                    "DUPLICATE_QUERY_PARAM",
                    f"CSM 漏斗图不支持重复传入多个 {key} 参数，请求已拒绝。",
                )
            if "%" in value or "+" in value or value == "":
                raise RbqmError(
                    422,
                    "INVALID_CSM_FUNNEL_QUERY",
                    f"查询参数 {key} 为空或包含禁止的编码字符，请求已拒绝。",
                )
            seen[key] = value

    source = SYNTHETIC_FUNNEL_DATASETS if datasets is None else datasets

    study_id = seen.get("studyId", DEFAULT_STUDY_ID)
    if not _is_valid_syn_id(study_id):
        raise RbqmError(
            422,
            "SYNTHETIC_STUDY_REQUIRED",
            f"CSM 漏斗图仅接受纯合成 SYN-* 研究编号，拒绝研究号 {study_id}。",
        )
    if study_id not in source:
        raise RbqmError(
            422,
            "UNKNOWN_FUNNEL_STUDY",
            f"未注册的合成 CSM 漏斗图研究编号：{study_id}。",
        )

    study_spec = source[study_id]
    metric_id = seen.get("metric", str(study_spec["defaultMetric"]))
    if metric_id not in study_spec["metrics"]:
        raise RbqmError(
            422,
            "UNKNOWN_FUNNEL_METRIC",
            f"研究 {study_id} 不包含指标 {metric_id}，请求已拒绝。",
        )

    overdispersion_method = seen.get("overdispersionMethod", DEFAULT_OVERDISPERSION_METHOD)
    if overdispersion_method not in _OVERDISPERSION_METHODS:
        raise RbqmError(
            422,
            "INVALID_OVERDISPERSION_METHOD",
            f"过离散估计方法仅支持 winsorized_10 或 raw_pearson，拒绝参数：{overdispersion_method}。",
        )

    result = {
        "studyId": study_id,
        "metric": metric_id,
        "overdispersionMethod": overdispersion_method,
    }
    if export_route:
        export_format = seen.get("format", "json")
        if export_format not in _EXPORT_FORMATS:
            raise RbqmError(
                422,
                "INVALID_EXPORT_FORMAT",
                f"导出格式仅支持字面量 json 或 markdown，拒绝参数：{export_format}。",
            )
        result["format"] = export_format
    return result


def _classify_band(
    z_adj: float | None,
    *,
    asymptotic_eligible: bool,
) -> str:
    if not asymptotic_eligible or z_adj is None:
        return "small_sample_exact_only"
    abs_z = abs(z_adj)
    if abs_z > Z_ACTION_998:
        return "action_998"
    if abs_z > Z_WARNING_95:
        return "warning_95_998"
    return "within_95"


def _control_limits_at(n: int, p_hat: float, active_phi: float, *, zero_variance_guard: bool) -> dict[str, float]:
    if zero_variance_guard:
        p_r = _round4(p_hat)
        return {"lcl95": p_r, "ucl95": p_r, "lcl998": p_r, "ucl998": p_r}
    se_adj = math.sqrt(active_phi * p_hat * (1.0 - p_hat) / n)
    return {
        "lcl95": _round4(max(0.0, p_hat - Z_WARNING_95 * se_adj)),
        "ucl95": _round4(min(1.0, p_hat + Z_WARNING_95 * se_adj)),
        "lcl998": _round4(max(0.0, p_hat - Z_ACTION_998 * se_adj)),
        "ucl998": _round4(min(1.0, p_hat + Z_ACTION_998 * se_adj)),
    }


def _build_funnel_curves(
    valid_denominators: Sequence[int],
    p_hat: float,
    active_phi: float,
    *,
    zero_variance_guard: bool,
) -> list[dict[str, Any]]:
    max_n = max(max(valid_denominators), 10)
    upper_n = max(max_n, int(math.ceil(max_n * 1.15)))
    grid: set[int] = set(valid_denominators)
    grid.add(1)
    grid.add(upper_n)
    # Include dense low-n points for crisp curvature near small sample sizes
    for n_val in range(1, min(upper_n, 20) + 1):
        grid.add(n_val)
    step = max(1, (upper_n - 1) // 40)
    for n_val in range(1, upper_n + 1, step):
        grid.add(n_val)
    curves: list[dict[str, Any]] = []
    for n_val in sorted(grid):
        limits = _control_limits_at(n_val, p_hat, active_phi, zero_variance_guard=zero_variance_guard)
        curves.append({"n": n_val, **limits})
    return curves


def evaluate_csm_funnel(
    *,
    study_id: str,
    study_title: str,
    metric: str,
    metric_label: str,
    metric_description: str,
    unit: str,
    sites: Sequence[Mapping[str, Any]],
    overdispersion_method: str = DEFAULT_OVERDISPERSION_METHOD,
    available_studies: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Deterministically evaluate a binomial proportion CSM funnel plot."""
    if not _is_valid_syn_id(study_id):
        raise RbqmError(
            422,
            "SYNTHETIC_STUDY_REQUIRED",
            f"CSM 漏斗图仅允许纯合成 SYN-* 研究编号，拒绝：{study_id}。",
        )
    if unit != REQUIRED_UNIT:
        raise RbqmError(
            422,
            "UNSUPPORTED_METRIC_UNIT",
            f"CSM 二项比例漏斗图仅支持 unit='proportion'，拒绝单位：{unit}。",
        )
    if overdispersion_method not in _OVERDISPERSION_METHODS:
        raise RbqmError(
            422,
            "INVALID_OVERDISPERSION_METHOD",
            f"过离散估计方法仅支持 winsorized_10 或 raw_pearson，拒绝：{overdispersion_method}。",
        )
    if not isinstance(sites, Sequence) or isinstance(sites, (str, bytes)) or len(sites) == 0:
        raise RbqmError(422, "EMPTY_SITE_LIST", "中心数据列表为空，无法构建 CSM 漏斗图。")

    seen_sites: set[str] = set()
    valid_sites: list[dict[str, Any]] = []
    excluded_zero_denom: list[dict[str, Any]] = []

    for idx, row in enumerate(sites):
        if not isinstance(row, Mapping):
            raise RbqmError(422, "INVALID_SITE_ROW", f"第 {idx + 1} 条中心记录格式非法。")
        site_id = row.get("siteId")
        if not _is_valid_syn_id(site_id):
            raise RbqmError(
                422,
                "SYNTHETIC_SITE_REQUIRED",
                f"中心编号必须符合 SYN-* 合成前缀，拒绝：{site_id}。",
            )
        if site_id in seen_sites:
            raise RbqmError(422, "DUPLICATE_SITE_ID", f"检测到重复中心编号：{site_id}。")
        seen_sites.add(site_id)

        if bool(row.get("blindingSensitive", False)):
            raise RbqmError(
                422,
                "BLINDING_SENSITIVE_REJECTED",
                f"中心 {site_id} 标记为 blindingSensitive=true，为防止破盲风险已拒绝处理。",
            )

        events = row.get("events")
        denominator = row.get("denominator")
        if not _is_exact_int(denominator):
            raise RbqmError(
                422,
                "INVALID_SITE_COUNTS",
                f"中心 {site_id} 分母 n_i 必须为非负整数。",
            )
        if denominator < 0:
            raise RbqmError(
                422,
                "NEGATIVE_DENOMINATOR",
                f"中心 {site_id} 分母 n_i={denominator} 为负数，请求已拒绝。",
            )
        if not _is_exact_int(events):
            raise RbqmError(
                422,
                "INVALID_SITE_COUNTS",
                f"中心 {site_id} 事件数 y_i 必须为非负整数。",
            )
        if events < 0:
            raise RbqmError(
                422,
                "NEGATIVE_EVENTS",
                f"中心 {site_id} 事件数 y_i={events} 为负数，请求已拒绝。",
            )
        if events > denominator:
            raise RbqmError(
                422,
                "EVENTS_EXCEED_DENOMINATOR",
                f"中心 {site_id} 事件数 y_i={events} 大于分母 n_i={denominator}，违反二项比例前提。",
            )

        site_name = str(row.get("siteName") or site_id)
        if denominator == 0:
            excluded_zero_denom.append(
                {
                    "siteId": site_id,
                    "siteName": site_name,
                    "events": 0,
                    "denominator": 0,
                    "errorCode": "ERR_ZERO_DENOMINATOR",
                    "reason": "中心分母 n_i = 0，已移出合并率与漏斗控制限计算（ERR_ZERO_DENOMINATOR）。",
                }
            )
        else:
            valid_sites.append(
                {
                    "siteId": site_id,
                    "siteName": site_name,
                    "events": events,
                    "denominator": denominator,
                }
            )

    m = len(valid_sites)
    if m == 0:
        raise RbqmError(
            422,
            "ERR_ZERO_DENOMINATOR",
            "全部中心分母均为 0，无有效中心可计算合并比例与漏斗控制带。",
        )

    total_events = sum(item["events"] for item in valid_sites)
    total_denominator = sum(item["denominator"] for item in valid_sites)
    p_hat = total_events / total_denominator

    zero_variance_guard = (total_events == 0) or (total_events == total_denominator)
    small_site_pool_warning = 3 <= m <= 5
    overdispersion_bypassed = (m <= 2) or zero_variance_guard

    overdispersion_bypass_reason: str | None = None
    if zero_variance_guard:
        overdispersion_bypass_reason = "合并率 p̂ 为 0 或 1（零方差守卫），跳过过离散缩放并强制 φ̂=1.0。"
    elif m <= 2:
        overdispersion_bypass_reason = f"有效中心数 m={m} ≤ 2，跳过过离散缩放并强制 φ̂=1.0，全部中心仅走 Fisher 精确检验。"

    zero_variance_guard_message = (
        f"合并率 p̂={_round4(p_hat):.4f} 位于边界 {{0, 1}}，二项标准误为零；已启用零方差守卫（不除零），全部中心强制走精确检验。"
        if zero_variance_guard
        else None
    )
    small_site_pool_warning_message = (
        f"当前有效中心数 m={m}（处于 3–5 小中心池区间），Winsorized 过离散估计仍存在小样本波动风险，请结合双侧 Fisher 精确检验与人工复核。"
        if small_site_pool_warning
        else None
    )

    z_raw_list: list[float | None] = []
    if zero_variance_guard:
        z_raw_list = [None for _ in valid_sites]
        phi_raw_val: float | None = None
        q10_val: float | None = None
        q90_val: float | None = None
        z_win_list: list[float | None] = [None for _ in valid_sites]
        phi_win_unclamped_val: float | None = None
        phi_win_val = 1.0
        phi_clamped_to_one = False
        phi_raw_effective = 1.0
    else:
        raw_floats: list[float] = []
        for item in valid_sites:
            p_i = item["events"] / item["denominator"]
            se_i = math.sqrt(p_hat * (1.0 - p_hat) / item["denominator"])
            raw_floats.append((p_i - p_hat) / se_i)
        z_raw_list = list(raw_floats)
        phi_raw_val = sum(z * z for z in raw_floats) / (m - 1) if m >= 2 else None
        phi_raw_effective = max(1.0, phi_raw_val) if (phi_raw_val is not None and m >= 3) else 1.0

        if m <= 2:
            q10_val = None
            q90_val = None
            z_win_list = [None for _ in valid_sites]
            phi_win_unclamped_val = None
            phi_win_val = 1.0
            phi_clamped_to_one = False
        else:
            q10_val = _linear_quantile(raw_floats, WINSOR_TAIL_PROPORTION)
            q90_val = _linear_quantile(raw_floats, 1.0 - WINSOR_TAIL_PROPORTION)
            z_win_floats = [min(max(z, q10_val), q90_val) for z in raw_floats]
            z_win_list = list(z_win_floats)
            phi_win_unclamped_val = sum(z * z for z in z_win_floats) / m
            phi_clamped_to_one = phi_win_unclamped_val < 1.0
            phi_win_val = max(1.0, phi_win_unclamped_val)

    active_phi_val = 1.0 if overdispersion_bypassed else (
        phi_win_val if overdispersion_method == "winsorized_10" else phi_raw_effective
    )

    site_rows: list[dict[str, Any]] = []
    band_counts_active = {key: 0 for key in _BAND_KEYS}
    band_counts_win = {key: 0 for key in _BAND_KEYS}
    band_counts_raw = {key: 0 for key in _BAND_KEYS}
    self_masking_delta_sites: list[str] = []

    for idx, item in enumerate(valid_sites):
        y_i = item["events"]
        n_i = item["denominator"]
        p_i = y_i / n_i
        expected_events = n_i * p_hat
        expected_non_events = n_i * (1.0 - p_hat)

        guard_codes: list[str] = []
        guard_reasons: list[str] = []
        if zero_variance_guard:
            guard_codes.append("ZERO_VARIANCE_GUARD")
            guard_reasons.append("合并率 p̂ 为 0 或 1（零方差），跳过渐近 z 分数与控制限，仅走 Fisher 精确检验。")
        if m <= 2:
            guard_codes.append("SMALL_SITE_POOL_BYPASS")
            guard_reasons.append(f"有效中心数 m={m} ≤ 2，跳过过离散缩放（φ 强制为 1.0），仅走 Fisher 精确检验。")
        if not zero_variance_guard and expected_events < SMALL_SAMPLE_MIN_EXPECTED:
            guard_codes.append("EXPECTED_EVENTS_BELOW_5")
            guard_reasons.append(
                f"期望事件数 n_i·p̂ = {expected_events:.2f} < 5，不满足正态近似前提，强制走双侧 Fisher 精确检验。"
            )
        if not zero_variance_guard and expected_non_events < SMALL_SAMPLE_MIN_EXPECTED:
            guard_codes.append("EXPECTED_NON_EVENTS_BELOW_5")
            guard_reasons.append(
                f"期望非事件数 n_i·(1-p̂) = {expected_non_events:.2f} < 5，不满足正态近似前提，强制走双侧 Fisher 精确检验。"
            )

        asymptotic_eligible = len(guard_codes) == 0
        z_raw = z_raw_list[idx]
        z_win = z_win_list[idx]

        if z_raw is None:
            z_adj_win: float | None = None
            z_adj_raw: float | None = None
            z_adj_active: float | None = None
        else:
            z_adj_win = z_raw / math.sqrt(phi_win_val)
            z_adj_raw = z_raw / math.sqrt(max(1.0, phi_raw_val)) if phi_raw_val is not None else None
            z_adj_active = z_raw / math.sqrt(active_phi_val)

        band_win = _classify_band(z_adj_win, asymptotic_eligible=asymptotic_eligible)
        band_raw = _classify_band(z_adj_raw, asymptotic_eligible=asymptotic_eligible)
        band_active = _classify_band(z_adj_active, asymptotic_eligible=asymptotic_eligible)
        method_divergence = band_win != band_raw

        band_counts_active[band_active] += 1
        band_counts_win[band_win] += 1
        band_counts_raw[band_raw] += 1
        if method_divergence:
            self_masking_delta_sites.append(item["siteId"])

        fisher_p = fisher_exact_two_sided(y_i, n_i, total_events, total_denominator)
        limits = _control_limits_at(n_i, p_hat, active_phi_val, zero_variance_guard=zero_variance_guard)

        site_rows.append(
            {
                "siteId": item["siteId"],
                "siteName": item["siteName"],
                "events": y_i,
                "denominator": n_i,
                "observedRate": _round4(p_i),
                "expectedEvents": _round4(expected_events),
                "expectedNonEvents": _round4(expected_non_events),
                "zRaw": None if z_raw is None else _round4(z_raw),
                "zWinsorized": None if z_win is None else _round4(z_win),
                "zAdj": None if z_adj_active is None else _round4(z_adj_active),
                "zAdjWinsorized": None if z_adj_win is None else _round4(z_adj_win),
                "zAdjRawPhi": None if z_adj_raw is None else _round4(z_adj_raw),
                "fisherExactP": _round4(fisher_p),
                "lcl95": limits["lcl95"],
                "ucl95": limits["ucl95"],
                "lcl998": limits["lcl998"],
                "ucl998": limits["ucl998"],
                "band": band_active,
                "bandLabel": _BAND_LABELS[band_active],
                "bandWinsorized": band_win,
                "bandWinsorizedLabel": _BAND_LABELS[band_win],
                "bandRawPhi": band_raw,
                "bandRawPhiLabel": _BAND_LABELS[band_raw],
                "methodDivergence": method_divergence,
                "asymptoticEligible": asymptotic_eligible,
                "guardCodes": guard_codes,
                "guardReasons": guard_reasons,
            }
        )

    curves = _build_funnel_curves(
        [item["denominator"] for item in valid_sites],
        p_hat,
        active_phi_val,
        zero_variance_guard=zero_variance_guard,
    )
    input_batch_hash = compute_input_batch_hash(study_id, metric, unit, sites)

    return {
        "schemaVersion": "1.0",
        "isSynthetic": True,
        "readOnly": True,
        "writesStore": False,
        "writesCtqPlan": False,
        "generatesRiskTickets": False,
        "ranksSites": False,
        "disclaimer": DISCLAIMER,
        "bannerDisclaimer": CSM_FUNNEL_BANNER_DISCLAIMER,
        "archiveWatermark": CSM_FUNNEL_ARCHIVE_WATERMARK,
        "studyId": study_id,
        "studyTitle": study_title,
        "metric": metric,
        "metricLabel": metric_label,
        "metricDescription": metric_description,
        "unit": unit,
        "snapshotAt": SNAPSHOT_AT,
        "inputBatchHash": input_batch_hash,
        "methodAssumptionStatus": METHOD_ASSUMPTION_STATUS,
        "methodAssumptionNote": METHOD_ASSUMPTION_NOTE,
        "overdispersionMethod": overdispersion_method,
        "overdispersionMethodLabel": _METHOD_LABELS[overdispersion_method],
        "availableOverdispersionMethods": [
            {
                "id": "winsorized_10",
                "label": _METHOD_LABELS["winsorized_10"],
                "isDefault": True,
            },
            {
                "id": "raw_pearson",
                "label": _METHOD_LABELS["raw_pearson"],
                "isDefault": False,
            },
        ],
        "formulaSummary": {
            "pooledRate": "p̂ = Σy_i / Σn_i",
            "rawZ": "z_{i,raw} = (p_i - p̂) / sqrt(p̂(1 - p̂) / n_i)",
            "phiRaw": "φ̂_raw = (1 / (m - 1)) Σ z_{i,raw}^2 (m ≥ 2)",
            "phiWinsorized": "φ̂_win = max(1.0, (1 / m) Σ clip(z_{i,raw}, q_10, q_90)^2) (m ≥ 3，线性分位 10%/90%)",
            "adjustedZ": "z_{i,adj} = z_{i,raw} / sqrt(φ̂_active)",
            "controlLimits": "LCL/UCL = clip([0, 1], p̂ ± z_α · sqrt(φ̂_active · p̂(1 - p̂) / n_i))，z_95%=1.96、z_99.8%=3.09",
            "fisherExact": "双侧超几何 Fisher 精确检验（中心 i vs 其余合并中心 2×2 表，P(X) ≤ P(y_i) + 1e-12 概率求和）",
            "smallSampleGuard": "若 n_i·p̂ < 5 或 n_i·(1 - p̂) < 5 或 m ≤ 2 或 p̂ ∈ {0, 1}，强制进入 small_sample_exact_only",
        },
        "parameters": {
            "zWarning95": Z_WARNING_95,
            "zAction998": Z_ACTION_998,
            "winsorTailProportion": WINSOR_TAIL_PROPORTION,
            "smallSampleMinExpected": SMALL_SAMPLE_MIN_EXPECTED,
            "fisherTolerance": FISHER_TOLERANCE,
        },
        "summary": {
            "totalInputSites": len(sites),
            "validSiteCount": m,
            "excludedZeroDenominatorCount": len(excluded_zero_denom),
            "totalEvents": total_events,
            "totalDenominator": total_denominator,
            "bandCounts": band_counts_active,
            "bandCountsWinsorized": band_counts_win,
            "bandCountsRawPhi": band_counts_raw,
            "selfMaskingDeltaSiteIds": self_masking_delta_sites,
        },
        "validSiteCount": m,
        "pooledRate": _round4(p_hat),
        "phiRaw": None if phi_raw_val is None else _round4(phi_raw_val),
        "phiWinsorized": _round4(phi_win_val),
        "phiWinsorizedUnclamped": None if phi_win_unclamped_val is None else _round4(phi_win_unclamped_val),
        "phiClampedToOne": phi_clamped_to_one,
        "activePhi": _round4(active_phi_val),
        "q10": None if q10_val is None else _round4(q10_val),
        "q90": None if q90_val is None else _round4(q90_val),
        "overdispersionBypassed": overdispersion_bypassed,
        "overdispersionBypassReason": overdispersion_bypass_reason,
        "smallSitePoolWarning": small_site_pool_warning,
        "smallSitePoolWarningMessage": small_site_pool_warning_message,
        "zeroVarianceGuard": zero_variance_guard,
        "zeroVarianceGuardMessage": zero_variance_guard_message,
        "availableStudies": available_studies if available_studies is not None else available_studies_catalog(),
        "excludedZeroDenominatorSites": excluded_zero_denom,
        "curves": curves,
        "sites": site_rows,
    }


def evaluate_registered_csm_funnel(
    study_id: str,
    metric: str,
    *,
    overdispersion_method: str = DEFAULT_OVERDISPERSION_METHOD,
    datasets: Mapping[str, Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Evaluate a registered synthetic CSM study + metric from the catalog."""
    source = SYNTHETIC_FUNNEL_DATASETS if datasets is None else datasets
    if not _is_valid_syn_id(study_id):
        raise RbqmError(
            422,
            "SYNTHETIC_STUDY_REQUIRED",
            f"CSM 漏斗图仅允许纯合成 SYN-* 研究编号，拒绝：{study_id}。",
        )
    if study_id not in source:
        raise RbqmError(422, "UNKNOWN_FUNNEL_STUDY", f"未注册的合成 CSM 漏斗图研究编号：{study_id}。")
    study_spec = source[study_id]
    metrics_map = study_spec["metrics"]
    if metric not in metrics_map:
        raise RbqmError(422, "UNKNOWN_FUNNEL_METRIC", f"研究 {study_id} 不包含指标 {metric}。")
    metric_spec = metrics_map[metric]
    return evaluate_csm_funnel(
        study_id=study_id,
        study_title=str(study_spec["studyTitle"]),
        metric=metric,
        metric_label=str(metric_spec["metricLabel"]),
        metric_description=str(metric_spec["metricDescription"]),
        unit=str(metric_spec["unit"]),
        sites=metric_spec["sites"],
        overdispersion_method=overdispersion_method,
        available_studies=available_studies_catalog(source),
    )


def csm_funnel_export_filename(study_id: str, metric: str, export_format: str) -> str:
    ext = "md" if export_format == "markdown" else "json"
    return f"rbm-synthetic-csm-funnel-{study_id}-{metric}.{ext}"


def _fmt_num(value: float | None, digits: int = 4) -> str:
    if value is None:
        return "—"
    return f"{value:.{digits}f}"


def _fmt_pct(value: float) -> str:
    return f"{value * 100:.2f}%"


def _fmt_bool(value: bool) -> str:
    return "true" if value else "false"


def render_csm_funnel_markdown(document: Mapping[str, Any]) -> str:
    """Render a deterministic, human-auditable Markdown archive matching the JSON payload."""
    summary = document["summary"]
    formula = document["formulaSummary"]
    params = document["parameters"]
    band_counts = summary["bandCounts"]
    delta_sites = summary["selfMaskingDeltaSiteIds"]

    lines: list[str] = [
        f"# {document['archiveWatermark']}",
        "",
        f"> {document['bannerDisclaimer']}",
        f"> 口径状态（{document['methodAssumptionStatus']}）：{document['methodAssumptionNote']}",
        "",
        "## 1. 批次与统计摘要",
        "",
        f"- studyId: {document['studyId']}",
        f"- studyTitle: {document['studyTitle']}",
        f"- metric: {document['metric']}",
        f"- metricLabel: {document['metricLabel']}",
        f"- unit: {document['unit']}",
        f"- snapshotAt: {document['snapshotAt']}",
        f"- inputBatchHash: {document['inputBatchHash']}",
        f"- isSynthetic: {_fmt_bool(bool(document['isSynthetic']))}",
        f"- readOnly: {_fmt_bool(bool(document['readOnly']))}",
        f"- writesStore: {_fmt_bool(bool(document['writesStore']))}",
        f"- writesCtqPlan: {_fmt_bool(bool(document['writesCtqPlan']))}",
        f"- methodAssumptionStatus: {document['methodAssumptionStatus']}",
        f"- overdispersionMethod: {document['overdispersionMethod']} ({document['overdispersionMethodLabel']})",
        f"- validSiteCount (m): {document['validSiteCount']}",
        f"- excludedZeroDenominatorCount: {summary['excludedZeroDenominatorCount']}",
        f"- totalEvents / totalDenominator: {summary['totalEvents']} / {summary['totalDenominator']}",
        f"- pooledRate (p̂): {_fmt_num(document['pooledRate'])} ({_fmt_pct(document['pooledRate'])})",
        f"- activePhi (φ̂_active): {_fmt_num(document['activePhi'])}",
        f"- phiWinsorized (φ̂_win): {_fmt_num(document['phiWinsorized'])}",
        f"- phiRaw (φ̂_raw): {_fmt_num(document['phiRaw'])}",
        f"- q10 / q90: {_fmt_num(document['q10'])} / {_fmt_num(document['q90'])}",
        f"- phiClampedToOne: {_fmt_bool(bool(document['phiClampedToOne']))}",
        f"- overdispersionBypassed: {_fmt_bool(bool(document['overdispersionBypassed']))}",
    ]

    if document.get("overdispersionBypassReason"):
        lines.append(f"- overdispersionBypassReason: {document['overdispersionBypassReason']}")
    lines.append(f"- smallSitePoolWarning: {_fmt_bool(bool(document['smallSitePoolWarning']))}")
    if document.get("smallSitePoolWarningMessage"):
        lines.append(f"- smallSitePoolWarningMessage: {document['smallSitePoolWarningMessage']}")
    lines.append(f"- zeroVarianceGuard: {_fmt_bool(bool(document['zeroVarianceGuard']))}")
    if document.get("zeroVarianceGuardMessage"):
        lines.append(f"- zeroVarianceGuardMessage: {document['zeroVarianceGuardMessage']}")

    lines.extend(
        [
            (
                f"- bandCounts (active): action_998={band_counts['action_998']}, "
                f"warning_95_998={band_counts['warning_95_998']}, "
                f"within_95={band_counts['within_95']}, "
                f"small_sample_exact_only={band_counts['small_sample_exact_only']}"
            ),
            f"- selfMaskingDeltaSiteIds (win vs raw): {', '.join(delta_sites) if delta_sites else '无'}",
            "",
            "## 2. 参数与统计公式说明",
            "",
            f"- z_95%: {params['zWarning95']} ｜ z_99.8%: {params['zAction998']} ｜ winsorTailProportion: {params['winsorTailProportion']} ｜ smallSampleMinExpected: {params['smallSampleMinExpected']} ｜ fisherTolerance: {params['fisherTolerance']}",
            f"- pooledRate: {formula['pooledRate']}",
            f"- rawZ: {formula['rawZ']}",
            f"- phiRaw: {formula['phiRaw']}",
            f"- phiWinsorized: {formula['phiWinsorized']}",
            f"- adjustedZ: {formula['adjustedZ']}",
            f"- controlLimits: {formula['controlLimits']}",
            f"- fisherExact: {formula['fisherExact']}",
            f"- smallSampleGuard: {formula['smallSampleGuard']}",
            "",
            "## 3. 逐中心明细表",
            "",
            "| siteId | y_i / n_i | p_i | n_i·p̂ | z_raw | z_adj(当前) | z_adj(φ̂_win) | z_adj(φ̂_raw) | Fisher 精确 p | 当前分带 | 参照对照(win / raw) | 守卫原因 |",
            "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
        ]
    )

    for row in document["sites"]:
        reasons = "；".join(row["guardReasons"]) if row["guardReasons"] else "满足正态近似前提"
        compare = f"{row['bandWinsorized']} / {row['bandRawPhi']}"
        lines.append(
            f"| {row['siteId']} | {row['events']}/{row['denominator']} | "
            f"{_fmt_num(row['observedRate'])} ({_fmt_pct(row['observedRate'])}) | "
            f"{row['expectedEvents']:.2f} | "
            f"{_fmt_num(row['zRaw'])} | {_fmt_num(row['zAdj'])} | "
            f"{_fmt_num(row['zAdjWinsorized'])} | {_fmt_num(row['zAdjRawPhi'])} | "
            f"{_fmt_num(row['fisherExactP'])} | {row['band']} | {compare} | {reasons} |"
        )

    lines.extend(["", "## 4. 分母为零排除中心（ERR_ZERO_DENOMINATOR）", ""])
    excluded = document["excludedZeroDenominatorSites"]
    if not excluded:
        lines.append("- 无分母为零的排除中心。")
    else:
        for item in excluded:
            lines.append(
                f"- {item['siteId']} ({item['siteName']}): {item['events']}/{item['denominator']} "
                f"[{item['errorCode']}] {item['reason']}"
            )

    lines.extend(
        [
            "",
            "## 5. 合规与使用边界声明",
            "",
            f"- {document['disclaimer']}",
            "- 漏斗图分带仅反映经样本量与过离散校正后的统计偏离度，不构成中心质量排名、临床合规结论、欺诈判定或自动根因推断。",
            "- 本归档为只读导出产物，未对 RBQM Store 或监测计划文件执行任何写入。",
            "",
        ]
    )
    return "\n".join(lines)

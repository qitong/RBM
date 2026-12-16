"""Read-only version impact preview for synthetic CtQ monitoring plans.

Scope (RBM-1221-F2, Option A):
- Supports ONLY the fixed 3 authorized synthetic percentage rules:
  1. KRI-01 / overdue_consent_rate (逾期签署比例 / 逾期同意率, %, INFORMED CONSENT)
  2. KRI-02 / query_overdue_pct (质疑逾期未答率, %, OTHER / PROCEDURES TESTS)
  3. KRI-03 / visit_out_of_window_pct (访视超窗率, %, VISIT SCHEDULE)
  alongside existing SD KRI rules under SYN-* synthetic studies.
- Never opens an arbitrary custom percentage rule registry (4th/unknown % rules fail closed 422).
- Enforces 0 <= value <= 100 and 0 <= warning < action <= 100 for percentage rules (inclusive >= grading).
- Fails closed with "无法对比（单位或研究不匹配）" (HTTP 422) on missing/padded/mismatched unit,
  SD/% mixing, unsupported percentage rules, study mismatch, non-SYN-* or whitespace-padded IDs,
  non-direct-predecessor rollback targets, or invalid/overflowing bounds and values.
- KRI-01, KRI-02, and KRI-03 are reserved percentage candidate ids in every SYN-* study.
  SD exceptions are exact: KRI-02 under SAFETY REPORTING on SYN-FICTION-SD-001 and
  SYN-FICTION-SD-002, and KRI-03 under VISIT SCHEDULE on SYN-FICTION-SD-002, each with
  the trusted SD title or a bare candidate id and, when metric is present, the trusted
  SD metric. A forged title, metric, or category cannot enter the generic SD branch.
- Never mutates CtQ active pointers, version history, on-disk plan store, or RBQM state.
"""

from __future__ import annotations

import copy
from decimal import Decimal
import math
import re
from typing import Any

from src.ctq.extractor import DISCLAIMER, RBM_CATEGORY_IDS
from src.ctq.service import (
    PlanError,
    read_active_snapshot,
    read_draft_snapshot,
    read_version_snapshot,
)

BLOCKING_LABEL = "无法对比（单位或研究不匹配）"
SYNTHETIC_PREVIEW_BANNER = (
    "完全合成数据（SYN-*）只读版本影响预演 · 预演不自动生效（不自动批准或回滚）"
)

SUPPORTED_PERCENT_STUDY = "SYN-FICTION-MIST-001"
SUPPORTED_PERCENT_CANDIDATE = "KRI-01"
SUPPORTED_PERCENT_METRIC = "overdue_consent_rate"
SUPPORTED_PERCENT_CATEGORY = "INFORMED CONSENT"

QUERY_OVERDUE_CANDIDATE = "KRI-02"
QUERY_OVERDUE_METRIC = "query_overdue_pct"
QUERY_OVERDUE_CATEGORY = "OTHER"

VISIT_OUT_OF_WINDOW_CANDIDATE = "KRI-03"
VISIT_OUT_OF_WINDOW_METRIC = "visit_out_of_window_pct"
VISIT_OUT_OF_WINDOW_CATEGORY = "VISIT SCHEDULE"

_PERCENT_UNIT_TOKENS = frozenset({"%", "百分比"})

AUTHORIZED_PERCENT_RULES: dict[str, dict[str, Any]] = {
    SUPPORTED_PERCENT_CANDIDATE: {
        "candidateId": SUPPORTED_PERCENT_CANDIDATE,
        "metric": SUPPORTED_PERCENT_METRIC,
        "defaultTitle": "逾期签署比例",
        "titles": frozenset({"逾期签署比例", "逾期同意率"}),
        "defaultCategory": SUPPORTED_PERCENT_CATEGORY,
        "allowedCategories": frozenset({SUPPORTED_PERCENT_CATEGORY}),
        "defaultSamples": (
            ("SYN-SITE-01", "合成中心 SYN-SITE-01", 1.5),
            ("SYN-SITE-02", "合成中心 SYN-SITE-02", 4.0),
            ("SYN-SITE-03", "合成中心 SYN-SITE-03", 9.0),
        ),
    },
    QUERY_OVERDUE_CANDIDATE: {
        "candidateId": QUERY_OVERDUE_CANDIDATE,
        "metric": QUERY_OVERDUE_METRIC,
        "defaultTitle": "质疑逾期未答率",
        "titles": frozenset({"质疑逾期未答率", "质疑逾期率"}),
        "defaultCategory": QUERY_OVERDUE_CATEGORY,
        "allowedCategories": frozenset({QUERY_OVERDUE_CATEGORY, "PROCEDURES TESTS"}),
        "defaultSamples": (
            ("SYN-SITE-01", "合成中心 SYN-SITE-01", 8.0),
            ("SYN-SITE-02", "合成中心 SYN-SITE-02", 15.0),
            ("SYN-SITE-03", "合成中心 SYN-SITE-03", 5.0),
        ),
    },
    VISIT_OUT_OF_WINDOW_CANDIDATE: {
        "candidateId": VISIT_OUT_OF_WINDOW_CANDIDATE,
        "metric": VISIT_OUT_OF_WINDOW_METRIC,
        "defaultTitle": "访视超窗率",
        "titles": frozenset({"访视超窗率", "访视超窗比例"}),
        "defaultCategory": VISIT_OUT_OF_WINDOW_CATEGORY,
        "allowedCategories": frozenset({VISIT_OUT_OF_WINDOW_CATEGORY}),
        "defaultSamples": (
            ("SYN-SITE-01", "合成中心 SYN-SITE-01", 5.0),
            ("SYN-SITE-02", "合成中心 SYN-SITE-02", 12.0),
            ("SYN-SITE-03", "合成中心 SYN-SITE-03", 15.0),
        ),
    },
}

_PERCENT_SPEC_BY_METRIC: dict[str, dict[str, Any]] = {
    spec["metric"]: spec for spec in AUTHORIZED_PERCENT_RULES.values()
}
_PERCENT_SPEC_BY_TITLE: dict[str, dict[str, Any]] = {
    title: spec
    for spec in AUTHORIZED_PERCENT_RULES.values()
    for title in spec["titles"]
}

_SYN_ID_RE = re.compile(r"^SYN-[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$")

_LEVEL_RANK = {"normal": 0, "warning": 1, "action": 2}
_LEVEL_LABEL = {"normal": "正常", "warning": "预警", "action": "行动"}

_ALLOWED_PAYLOAD_KEYS = frozenset({
    "mode",
    "scenarioId",
    "studyId",
    "baseVersionId",
    "targetVersionId",
    "targetDraftId",
    "draftId",
    "draftDecisions",
    "baseVersion",
    "targetVersion",
    "observations",
})


class PreviewBlockedError(Exception):
    """Fail-closed error when versions or observations cannot be safely compared."""

    def __init__(self, code: str, detail: str, status: int = 422):
        self.status = status
        self.code = code
        self.detail = detail
        self.blocking_label = BLOCKING_LABEL
        self.message = f"{BLOCKING_LABEL}：{detail}"
        super().__init__(self.message)


_BUILTIN_VERSIONS: dict[str, dict[str, Any]] = {
    "v-mist-1": {
        "versionId": "v-mist-1",
        "label": "已批准版本 v-mist-1",
        "status": "approved",
        "studyId": SUPPORTED_PERCENT_STUDY,
        "rules": [
            {
                "candidateId": SUPPORTED_PERCENT_CANDIDATE,
                "kind": "kri",
                "metric": SUPPORTED_PERCENT_METRIC,
                "title": "逾期签署比例",
                "rbmCategoryId": SUPPORTED_PERCENT_CATEGORY,
                "warningThreshold": 4.0,
                "actionThreshold": 9.0,
                "unit": "%",
            },
            {
                "candidateId": QUERY_OVERDUE_CANDIDATE,
                "kind": "kri",
                "metric": QUERY_OVERDUE_METRIC,
                "title": "质疑逾期未答率",
                "rbmCategoryId": QUERY_OVERDUE_CATEGORY,
                "warningThreshold": 10.0,
                "actionThreshold": 20.0,
                "unit": "%",
            },
            {
                "candidateId": VISIT_OUT_OF_WINDOW_CANDIDATE,
                "kind": "kri",
                "metric": VISIT_OUT_OF_WINDOW_METRIC,
                "title": "访视超窗率",
                "rbmCategoryId": VISIT_OUT_OF_WINDOW_CATEGORY,
                "warningThreshold": 5.0,
                "actionThreshold": 12.0,
                "unit": "%",
            },
            {
                "candidateId": "KRI-04",
                "kind": "kri",
                "metric": "safety_reporting_zscore",
                "title": "安全性报告偏离 Z 分数",
                "rbmCategoryId": "SAFETY REPORTING",
                "warningThreshold": 2.0,
                "actionThreshold": 3.0,
                "unit": "SD",
            },
        ],
    },
    "v-mist-2": {
        "versionId": "v-mist-2",
        "label": "待批准草稿 v-mist-2",
        "status": "draft",
        "studyId": SUPPORTED_PERCENT_STUDY,
        "rules": [
            {
                "candidateId": SUPPORTED_PERCENT_CANDIDATE,
                "kind": "kri",
                "metric": SUPPORTED_PERCENT_METRIC,
                "title": "逾期签署比例",
                "rbmCategoryId": SUPPORTED_PERCENT_CATEGORY,
                "warningThreshold": 1.0,
                "actionThreshold": 2.0,
                "unit": "%",
            },
            {
                "candidateId": QUERY_OVERDUE_CANDIDATE,
                "kind": "kri",
                "metric": QUERY_OVERDUE_METRIC,
                "title": "质疑逾期未答率",
                "rbmCategoryId": QUERY_OVERDUE_CATEGORY,
                "warningThreshold": 8.0,
                "actionThreshold": 15.0,
                "unit": "%",
            },
            {
                "candidateId": VISIT_OUT_OF_WINDOW_CANDIDATE,
                "kind": "kri",
                "metric": VISIT_OUT_OF_WINDOW_METRIC,
                "title": "访视超窗率",
                "rbmCategoryId": VISIT_OUT_OF_WINDOW_CATEGORY,
                "warningThreshold": 6.0,
                "actionThreshold": 15.0,
                "unit": "%",
            },
            {
                "candidateId": "KRI-04",
                "kind": "kri",
                "metric": "safety_reporting_zscore",
                "title": "安全性报告偏离 Z 分数",
                "rbmCategoryId": "SAFETY REPORTING",
                "warningThreshold": 1.5,
                "actionThreshold": 2.5,
                "unit": "SD",
            },
        ],
    },
    "v-sd-1": {
        "versionId": "v-sd-1",
        "label": "已批准版本 v-sd-1",
        "status": "approved",
        "studyId": "SYN-FICTION-SD-001",
        "rules": [
            {
                "candidateId": "KRI-02",
                "kind": "kri",
                "metric": "safety_reporting_zscore",
                "title": "安全性报告偏离 Z 分数",
                "rbmCategoryId": "SAFETY REPORTING",
                "warningThreshold": 2.0,
                "actionThreshold": 3.0,
                "unit": "SD",
            }
        ],
    },
    "v-sd-2": {
        "versionId": "v-sd-2",
        "label": "待批准草稿 v-sd-2",
        "status": "draft",
        "studyId": "SYN-FICTION-SD-001",
        "rules": [
            {
                "candidateId": "KRI-02",
                "kind": "kri",
                "metric": "safety_reporting_zscore",
                "title": "安全性报告偏离 Z 分数",
                "rbmCategoryId": "SAFETY REPORTING",
                "warningThreshold": 1.5,
                "actionThreshold": 2.5,
                "unit": "SD",
            }
        ],
    },
}

_BUILTIN_SCENARIOS: dict[str, dict[str, Any]] = {
    "mist-v1-to-v2": {
        "scenarioId": "mist-v1-to-v2",
        "title": "SYN-FICTION-MIST-001：v-mist-1 → 草稿 v-mist-2（3 条合成百分比规则 + SD 规则同屏对比）",
        "studyId": SUPPORTED_PERCENT_STUDY,
        "baseVersion": _BUILTIN_VERSIONS["v-mist-1"],
        "targetVersion": _BUILTIN_VERSIONS["v-mist-2"],
        "observations": [
            {
                "siteId": "SYN-SITE-01",
                "siteName": "合成中心 SYN-SITE-01",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": SUPPORTED_PERCENT_CANDIDATE,
                "metric": SUPPORTED_PERCENT_METRIC,
                "value": 1.5,
                "unit": "%",
            },
            {
                "siteId": "SYN-SITE-02",
                "siteName": "合成中心 SYN-SITE-02",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": SUPPORTED_PERCENT_CANDIDATE,
                "metric": SUPPORTED_PERCENT_METRIC,
                "value": 4.0,
                "unit": "%",
            },
            {
                "siteId": "SYN-SITE-03",
                "siteName": "合成中心 SYN-SITE-03",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": SUPPORTED_PERCENT_CANDIDATE,
                "metric": SUPPORTED_PERCENT_METRIC,
                "value": 9.0,
                "unit": "%",
            },
            {
                "siteId": "SYN-SITE-01",
                "siteName": "合成中心 SYN-SITE-01",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": QUERY_OVERDUE_CANDIDATE,
                "metric": QUERY_OVERDUE_METRIC,
                "value": 8.0,
                "unit": "%",
            },
            {
                "siteId": "SYN-SITE-02",
                "siteName": "合成中心 SYN-SITE-02",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": QUERY_OVERDUE_CANDIDATE,
                "metric": QUERY_OVERDUE_METRIC,
                "value": 15.0,
                "unit": "%",
            },
            {
                "siteId": "SYN-SITE-03",
                "siteName": "合成中心 SYN-SITE-03",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": QUERY_OVERDUE_CANDIDATE,
                "metric": QUERY_OVERDUE_METRIC,
                "value": 5.0,
                "unit": "%",
            },
            {
                "siteId": "SYN-SITE-01",
                "siteName": "合成中心 SYN-SITE-01",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": VISIT_OUT_OF_WINDOW_CANDIDATE,
                "metric": VISIT_OUT_OF_WINDOW_METRIC,
                "value": 5.0,
                "unit": "%",
            },
            {
                "siteId": "SYN-SITE-02",
                "siteName": "合成中心 SYN-SITE-02",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": VISIT_OUT_OF_WINDOW_CANDIDATE,
                "metric": VISIT_OUT_OF_WINDOW_METRIC,
                "value": 12.0,
                "unit": "%",
            },
            {
                "siteId": "SYN-SITE-03",
                "siteName": "合成中心 SYN-SITE-03",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": VISIT_OUT_OF_WINDOW_CANDIDATE,
                "metric": VISIT_OUT_OF_WINDOW_METRIC,
                "value": 15.0,
                "unit": "%",
            },
            {
                "siteId": "SYN-SITE-01",
                "siteName": "合成中心 SYN-SITE-01",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": "KRI-04",
                "metric": "safety_reporting_zscore",
                "value": 1.6,
                "unit": "SD",
            },
            {
                "siteId": "SYN-SITE-02",
                "siteName": "合成中心 SYN-SITE-02",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": "KRI-04",
                "metric": "safety_reporting_zscore",
                "value": -2.5,
                "unit": "SD",
            },
            {
                "siteId": "SYN-SITE-03",
                "siteName": "合成中心 SYN-SITE-03",
                "studyId": SUPPORTED_PERCENT_STUDY,
                "candidateId": "KRI-04",
                "metric": "safety_reporting_zscore",
                "value": 3.0,
                "unit": "SD",
            },
        ],
    },
    "sd-v1-to-v2": {
        "scenarioId": "sd-v1-to-v2",
        "title": "SYN-FICTION-SD-001：v-sd-1（2 SD / 3 SD）→ 草稿 v-sd-2（1.5 SD / 2.5 SD）",
        "studyId": "SYN-FICTION-SD-001",
        "baseVersion": _BUILTIN_VERSIONS["v-sd-1"],
        "targetVersion": _BUILTIN_VERSIONS["v-sd-2"],
        "observations": [
            {
                "siteId": "SYN-SITE-SD-01",
                "siteName": "合成中心 SYN-SITE-SD-01",
                "studyId": "SYN-FICTION-SD-001",
                "candidateId": "KRI-02",
                "metric": "safety_reporting_zscore",
                "value": 1.6,
                "unit": "SD",
            },
            {
                "siteId": "SYN-SITE-SD-02",
                "siteName": "合成中心 SYN-SITE-SD-02",
                "studyId": "SYN-FICTION-SD-001",
                "candidateId": "KRI-02",
                "metric": "safety_reporting_zscore",
                "value": -2.5,
                "unit": "SD",
            },
            {
                "siteId": "SYN-SITE-SD-03",
                "siteName": "合成中心 SYN-SITE-SD-03",
                "studyId": "SYN-FICTION-SD-001",
                "candidateId": "KRI-02",
                "metric": "safety_reporting_zscore",
                "value": 3.0,
                "unit": "SD",
            },
        ],
    },
}


def list_preview_scenarios(study_id: str | None = None) -> dict[str, Any]:
    """Return built-in synthetic preview scenarios without touching the plan store."""
    normalized_study: str | None = None
    if study_id is not None:
        normalized_study = _require_syn_study(study_id, "场景筛选研究号")

    items = [
        item
        for item in _BUILTIN_SCENARIOS.values()
        if normalized_study is None or item["studyId"] == normalized_study
    ]
    return {
        "ok": True,
        "isSynthetic": True,
        "dataSourceMode": "synthetic",
        "readOnly": True,
        "autoApplied": False,
        "banner": SYNTHETIC_PREVIEW_BANNER,
        "disclaimer": DISCLAIMER,
        "scenarios": [
            {
                "scenarioId": item["scenarioId"],
                "title": item["title"],
                "studyId": item["studyId"],
                "baseVersionId": item["baseVersion"]["versionId"],
                "targetVersionId": item["targetVersion"]["versionId"],
            }
            for item in items
        ],
    }


def preview_version_impact(payload: Any) -> dict[str, Any]:
    """Compute a read-only grade-migration preview between base and target CtQ versions."""
    if not isinstance(payload, dict):
        raise PreviewBlockedError("INVALID_PAYLOAD", "预演请求体格式无效")

    unknown_keys = set(payload.keys()) - _ALLOWED_PAYLOAD_KEYS
    if unknown_keys:
        raise PreviewBlockedError(
            "INVALID_PAYLOAD",
            f"预演请求包含不受支持的字段：{', '.join(sorted(unknown_keys))}",
        )

    effective_mode, scenario, base_spec, target_spec = _validate_and_resolve_mode_specs(payload)

    # Unconditional defense-in-depth gate: any request referencing targetVersionId
    # must strictly satisfy active + active.previousVersionId + same SYN-* study, regardless of mode.
    if "targetVersionId" in payload or effective_mode == "rollback":
        _assert_stored_target_rollback_reachable(payload, base_spec, target_spec)

    if effective_mode == "inline":
        _assert_inline_lineage_valid(base_spec, target_spec)

    base_study = _require_syn_study(base_spec.get("studyId"), "基线版本研究号")
    target_study = _require_syn_study(target_spec.get("studyId"), "目标版本研究号")
    if base_study != target_study:
        raise PreviewBlockedError("STUDY_MISMATCH", "基线版本与目标版本研究号不一致")

    if "studyId" in payload and payload.get("studyId") is not None:
        requested_study = _require_syn_study(payload.get("studyId"), "请求研究号")
        if requested_study != base_study:
            raise PreviewBlockedError("STUDY_MISMATCH", "请求研究号与对比版本研究号不一致")
    elif "studyId" in payload and payload.get("studyId") is None:
        raise PreviewBlockedError("MISSING_STUDY", "请求研究号为空")

    study_id = base_study

    base_rules = _validate_version_rules(base_spec.get("rules"), study_id, "基线版本")
    target_rules = _validate_version_rules(target_spec.get("rules"), study_id, "目标版本")

    if set(base_rules.keys()) != set(target_rules.keys()):
        raise PreviewBlockedError("RULE_SET_MISMATCH", "基线版本与目标版本的对比指标集合不一致")

    paired_rules: list[tuple[dict[str, Any], dict[str, Any]]] = []
    for candidate_id, base_rule in base_rules.items():
        target_rule = target_rules[candidate_id]
        if base_rule["unit"] != target_rule["unit"]:
            raise PreviewBlockedError("UNIT_MISMATCH", f"指标 {candidate_id} 在新旧版本中的单位不一致")
        if base_rule["rbmCategoryId"] != target_rule["rbmCategoryId"]:
            raise PreviewBlockedError("CATEGORY_MISMATCH", f"指标 {candidate_id} 的阈值类别不一致")
        if base_rule["metric"] != target_rule["metric"]:
            raise PreviewBlockedError("METRIC_MISMATCH", f"指标 {candidate_id} 的指标标识不一致")
        paired_rules.append((base_rule, target_rule))

    if "observations" in payload and payload.get("observations") is not None:
        raw_observations = payload.get("observations")
    elif "observations" in payload and payload.get("observations") is None:
        raise PreviewBlockedError("MISSING_OBSERVATIONS", "合成中心观测为空")
    elif scenario is not None:
        raw_observations = scenario["observations"]
    else:
        raw_observations = _default_synthetic_observations(study_id, [pair[0] for pair in paired_rules])

    observations_by_rule = _validate_observations(raw_observations, study_id, base_rules)

    rule_comparisons: list[dict[str, Any]] = []
    total_evals = 0
    changed_evals = 0
    escalated_evals = 0
    deescalated_evals = 0
    unchanged_evals = 0

    for base_rule, target_rule in paired_rules:
        candidate_id = base_rule["candidateId"]
        unit = base_rule["unit"]
        obs_list = observations_by_rule.get(candidate_id) or []
        if not obs_list:
            raise PreviewBlockedError("MISSING_OBSERVATIONS", f"指标 {candidate_id} 缺少合成中心观测数据")

        site_impacts: list[dict[str, Any]] = []
        base_counts = {"normal": 0, "warning": 0, "action": 0}
        target_counts = {"normal": 0, "warning": 0, "action": 0}
        rule_changed = 0
        rule_escalated = 0
        rule_deescalated = 0
        rule_unchanged = 0

        for obs in obs_list:
            base_level = _grade_observation(obs["value"], base_rule)
            target_level = _grade_observation(obs["value"], target_rule)
            base_counts[base_level] += 1
            target_counts[target_level] += 1

            base_rank = _LEVEL_RANK[base_level]
            target_rank = _LEVEL_RANK[target_level]
            if target_rank > base_rank:
                changed = True
                direction = "escalated"
                direction_label = "收紧升级"
                rule_changed += 1
                rule_escalated += 1
            elif target_rank < base_rank:
                changed = True
                direction = "deescalated"
                direction_label = "放宽降级"
                rule_changed += 1
                rule_deescalated += 1
            else:
                changed = False
                direction = "unchanged"
                direction_label = "不变"
                rule_unchanged += 1

            base_label = _LEVEL_LABEL[base_level]
            target_label = _LEVEL_LABEL[target_level]
            site_impacts.append({
                "siteId": obs["siteId"],
                "siteName": obs["siteName"],
                "studyId": study_id,
                "value": obs["value"],
                "unit": unit,
                "formattedValue": _format_observation_value(obs["value"], unit),
                "baseLevel": base_level,
                "baseLevelLabel": base_label,
                "targetLevel": target_level,
                "targetLevelLabel": target_label,
                "changed": changed,
                "direction": direction,
                "directionLabel": direction_label,
                "transitionLabel": f"{base_label} -> {target_label}",
            })

        total_sites = len(site_impacts)
        total_evals += total_sites
        changed_evals += rule_changed
        escalated_evals += rule_escalated
        deescalated_evals += rule_deescalated
        unchanged_evals += rule_unchanged

        rule_comparisons.append({
            "candidateId": candidate_id,
            "metric": base_rule["metric"],
            "title": base_rule["title"],
            "rbmCategoryId": base_rule["rbmCategoryId"],
            "unit": unit,
            "baseBounds": {
                "warningThreshold": base_rule["warningThreshold"],
                "actionThreshold": base_rule["actionThreshold"],
                "unit": unit,
                "formattedWarning": _format_bound_value(base_rule["warningThreshold"], unit),
                "formattedAction": _format_bound_value(base_rule["actionThreshold"], unit),
            },
            "targetBounds": {
                "warningThreshold": target_rule["warningThreshold"],
                "actionThreshold": target_rule["actionThreshold"],
                "unit": unit,
                "formattedWarning": _format_bound_value(target_rule["warningThreshold"], unit),
                "formattedAction": _format_bound_value(target_rule["actionThreshold"], unit),
            },
            "siteImpacts": site_impacts,
            "summary": {
                "totalSites": total_sites,
                "changedSites": rule_changed,
                "escalatedSites": rule_escalated,
                "deescalatedSites": rule_deescalated,
                "unchangedSites": rule_unchanged,
                "baseCounts": base_counts,
                "targetCounts": target_counts,
            },
        })

    return {
        "ok": True,
        "isSynthetic": True,
        "dataSourceMode": "synthetic",
        "readOnly": True,
        "autoApplied": False,
        "comparable": True,
        "banner": SYNTHETIC_PREVIEW_BANNER,
        "disclaimer": DISCLAIMER,
        "studyId": study_id,
        "baseVersion": {
            "versionId": base_spec["versionId"],
            "label": base_spec["label"],
            "status": base_spec["status"],
            "studyId": study_id,
        },
        "targetVersion": {
            "versionId": target_spec["versionId"],
            "label": target_spec["label"],
            "status": target_spec["status"],
            "studyId": study_id,
        },
        "ruleComparisons": rule_comparisons,
        "overallSummary": {
            "totalRules": len(rule_comparisons),
            "totalSiteEvaluations": total_evals,
            "changedEvaluations": changed_evals,
            "escalatedEvaluations": escalated_evals,
            "deescalatedEvaluations": deescalated_evals,
            "unchangedEvaluations": unchanged_evals,
        },
    }


def _require_clean_token(value: Any, code: str, missing_detail: str, padded_detail: str | None = None) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PreviewBlockedError(code, missing_detail)
    if value != value.strip():
        raise PreviewBlockedError(code, padded_detail or f"{missing_detail}（不能包含首尾空白字符）")
    return value


def _validate_and_resolve_mode_specs(
    payload: dict[str, Any],
) -> tuple[str, dict[str, Any] | None, dict[str, Any], dict[str, Any]]:
    raw_mode = payload.get("mode")
    if raw_mode is not None:
        if not isinstance(raw_mode, str) or raw_mode not in ("scenario", "draft", "rollback", "inline"):
            raise PreviewBlockedError("INVALID_MODE", "未知的预演对比模式")
        effective_mode = raw_mode
    else:
        inferred_modes: list[str] = []
        if "scenarioId" in payload:
            inferred_modes.append("scenario")
        if "baseVersion" in payload or "targetVersion" in payload:
            inferred_modes.append("inline")
        if "targetDraftId" in payload or "draftId" in payload or "draftDecisions" in payload:
            inferred_modes.append("draft")
        if "targetVersionId" in payload:
            inferred_modes.append("rollback")
        if len(inferred_modes) == 0:
            raise PreviewBlockedError("MISSING_VERSION", "缺少预演对比模式或目标对比版本")
        if len(inferred_modes) > 1:
            raise PreviewBlockedError("INVALID_MODE_PAYLOAD", "预演请求混传了多种对比模式的参数")
        effective_mode = inferred_modes[0]

    if effective_mode == "scenario":
        forbidden = (
            "baseVersionId",
            "targetVersionId",
            "baseVersion",
            "targetVersion",
            "targetDraftId",
            "draftId",
            "draftDecisions",
        )
        if any(key in payload for key in forbidden):
            raise PreviewBlockedError(
                "INVALID_MODE_PAYLOAD",
                "场景预演模式严禁混传版本编号、内联版本或草稿参数",
            )
        scenario_id = _require_clean_token(
            payload.get("scenarioId"),
            "MISSING_SCENARIO_ID",
            "场景预演模式必须提供非空 scenarioId",
            "scenarioId 不能包含首尾空白字符",
        )
        if scenario_id not in _BUILTIN_SCENARIOS:
            raise PreviewBlockedError("UNKNOWN_SCENARIO", "未知的合成预演场景")
        scenario = copy.deepcopy(_BUILTIN_SCENARIOS[scenario_id])
        base_spec = _resolve_inline_version_spec(scenario["baseVersion"], "基线版本")
        target_spec = _resolve_inline_version_spec(scenario["targetVersion"], "目标版本")
        return effective_mode, scenario, base_spec, target_spec

    if effective_mode == "inline":
        forbidden = (
            "baseVersionId",
            "targetVersionId",
            "targetDraftId",
            "draftId",
            "draftDecisions",
            "scenarioId",
        )
        if any(key in payload for key in forbidden):
            raise PreviewBlockedError(
                "INVALID_MODE_PAYLOAD",
                "内联预演模式严禁混传已存版本编号、草稿参数或场景编号",
            )
        if "baseVersion" not in payload or "targetVersion" not in payload:
            raise PreviewBlockedError(
                "INVALID_MODE_PAYLOAD",
                "内联预演模式必须同时提供 baseVersion 与 targetVersion 对象",
            )
        base_spec = _resolve_inline_version_spec(payload.get("baseVersion"), "基线版本")
        target_spec = _resolve_inline_version_spec(payload.get("targetVersion"), "目标版本")
        return effective_mode, None, base_spec, target_spec

    if effective_mode == "draft":
        forbidden = ("targetVersionId", "targetVersion", "baseVersion", "scenarioId")
        if any(key in payload for key in forbidden):
            raise PreviewBlockedError(
                "INVALID_MODE_PAYLOAD",
                "草稿预演模式严禁混传目标版本编号、内联版本或场景编号",
            )
        if "targetDraftId" in payload and "draftId" in payload:
            raise PreviewBlockedError("AMBIGUOUS_VERSION_SPEC", "草稿预演不能同时指定 targetDraftId 与 draftId")
        raw_draft_id = payload.get("targetDraftId") if "targetDraftId" in payload else payload.get("draftId")
        draft_key = _require_clean_token(
            raw_draft_id,
            "MISSING_DRAFT_ID",
            "草稿预演模式必须指定待审草稿编号",
            "草稿编号不能包含首尾空白字符",
        )
        if "draftDecisions" not in payload or payload.get("draftDecisions") is None:
            raise PreviewBlockedError(
                "NO_ACCEPTED_KRI",
                "待审草稿尚无已勾选接受的可对比 KRI 规则，请先勾选拟批准接受的规则",
            )
        if not isinstance(payload.get("draftDecisions"), list):
            raise PreviewBlockedError("INVALID_DECISIONS", "草稿预演决定列表格式无效")

        draft_snap = read_draft_snapshot(draft_key)
        if draft_snap is None:
            raise PreviewBlockedError("DRAFT_NOT_FOUND", f"草稿 {draft_key} 不存在")
        draft_study = _require_syn_study(draft_snap.get("studyCode"), "目标版本研究号")

        if "baseVersionId" in payload:
            base_vid = _require_clean_token(
                payload.get("baseVersionId"),
                "MISSING_VERSION_ID",
                "草稿预演基线版本编号无效",
                "草稿预演基线版本编号不能包含首尾空白字符",
            )
            if base_vid in _BUILTIN_VERSIONS:
                raise PreviewBlockedError("DRAFT_BASE_NOT_ACTIVE", "内置演示版本不是当前已批准生效版本")
            stored_base = read_version_snapshot(base_vid)
            if stored_base is None:
                raise PreviewBlockedError("VERSION_NOT_FOUND", f"基线版本 {base_vid} 不存在")
            base_study_code = _require_syn_study(stored_base.get("studyCode"), "基线版本研究号")
            try:
                active_snap = read_active_snapshot(base_study_code)
            except PlanError as error:
                raise PreviewBlockedError(error.code, error.message) from error
            if active_snap is None or active_snap.get("versionId") != base_vid:
                raise PreviewBlockedError(
                    "DRAFT_BASE_NOT_ACTIVE",
                    f"草稿预演基线版本 {base_vid} 不是研究 {base_study_code} 的当前生效版本",
                )
            if base_study_code != draft_study:
                raise PreviewBlockedError("STUDY_MISMATCH", "基线版本与目标版本研究号不一致")
        else:
            try:
                active_snap = read_active_snapshot(draft_study)
            except PlanError as error:
                raise PreviewBlockedError(error.code, error.message) from error
            if active_snap is None:
                raise PreviewBlockedError("NO_ACTIVE_PLAN", f"研究 {draft_study} 尚无已批准的当前生效版本")

        base_spec = _stored_version_to_spec(active_snap)
        target_spec = _draft_to_spec(draft_snap, payload.get("draftDecisions"))
        return effective_mode, None, base_spec, target_spec

    # effective_mode == "rollback"
    forbidden = ("scenarioId", "targetDraftId", "draftId", "draftDecisions", "baseVersion", "targetVersion")
    if any(key in payload for key in forbidden):
        raise PreviewBlockedError(
            "INVALID_ROLLBACK_REQUEST",
            "回滚预演必须通过当前生效版本与直接前驱版本编号进行对比，严禁混传其他模式参数",
        )
    base_spec, target_spec = _resolve_rollback_specs(payload)
    return effective_mode, None, base_spec, target_spec


def _resolve_active_for_rollback(payload: dict[str, Any]) -> dict[str, Any]:
    if "baseVersionId" in payload:
        base_vid = _require_clean_token(
            payload.get("baseVersionId"),
            "MISSING_VERSION_ID",
            "回滚预演缺少当前生效基线版本编号",
            "回滚预演基线版本编号不能包含首尾空白字符",
        )
        if base_vid in _BUILTIN_VERSIONS:
            raise PreviewBlockedError("ROLLBACK_BASE_NOT_ACTIVE", "内置演示版本不是当前已批准生效版本")
        stored_base = read_version_snapshot(base_vid)
        if stored_base is None:
            raise PreviewBlockedError("VERSION_NOT_FOUND", f"基线版本 {base_vid} 不存在")
        base_study_code = _require_syn_study(stored_base.get("studyCode"), "基线版本研究号")
        try:
            active_snap = read_active_snapshot(base_study_code)
        except PlanError as error:
            raise PreviewBlockedError(error.code, error.message) from error
        if active_snap is None or active_snap.get("versionId") != base_vid:
            raise PreviewBlockedError(
                "ROLLBACK_BASE_NOT_ACTIVE",
                f"回滚预演基线版本 {base_vid} 不是研究 {base_study_code} 的当前生效版本",
            )
        return active_snap

    if "studyId" in payload:
        if payload.get("studyId") is None:
            raise PreviewBlockedError("MISSING_STUDY", "请求研究号为空")
        hint_study = _require_syn_study(payload.get("studyId"), "请求研究号")
        try:
            active_snap = read_active_snapshot(hint_study)
        except PlanError as error:
            raise PreviewBlockedError(error.code, error.message) from error
    else:
        try:
            active_snap = read_active_snapshot(None)
        except PlanError as error:
            raise PreviewBlockedError(error.code, error.message) from error

    if active_snap is None:
        raise PreviewBlockedError("NO_ACTIVE_PLAN", "尚无已批准的当前生效监测计划")
    return active_snap


def _resolve_rollback_specs(payload: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    target_vid = _require_clean_token(
        payload.get("targetVersionId"),
        "MISSING_VERSION_ID",
        "回滚预演缺少回滚目标版本编号",
        "回滚目标版本编号不能包含首尾空白字符",
    )
    if target_vid in _BUILTIN_VERSIONS:
        raise PreviewBlockedError(
            "UNREACHABLE_ROLLBACK_TARGET",
            "内置演示版本不是生效计划的可回滚直接前驱版本",
        )

    active_snap = _resolve_active_for_rollback(payload)
    active_study = _require_syn_study(active_snap.get("studyCode"), "当前生效版本研究号")

    reachable_prev_id = active_snap.get("previousVersionId")
    if not isinstance(reachable_prev_id, str) or not reachable_prev_id.strip():
        raise PreviewBlockedError(
            "NO_ROLLBACK_PREDECESSOR",
            f"当前生效版本 {active_snap['versionId']} 没有可回滚的直接前驱版本",
        )
    reachable_prev_id = reachable_prev_id.strip()
    if reachable_prev_id == active_snap["versionId"]:
        raise PreviewBlockedError("UNREACHABLE_ROLLBACK_TARGET", "回滚目标版本不能指向当前生效版本自身")
    if target_vid != reachable_prev_id:
        raise PreviewBlockedError(
            "UNREACHABLE_ROLLBACK_TARGET",
            f"真实回滚仅支持回滚至当前生效版本的直接前驱 {reachable_prev_id}，拒绝不可达回滚目标 {target_vid}",
        )

    stored_target = read_version_snapshot(target_vid)
    if stored_target is None:
        raise PreviewBlockedError("VERSION_NOT_FOUND", f"目标版本 {target_vid} 不存在")
    target_study = _require_syn_study(stored_target.get("studyCode"), "目标版本研究号")
    if target_study != active_study:
        raise PreviewBlockedError(
            "STUDY_MISMATCH",
            f"直接前驱版本 {target_vid} 与当前生效版本 {active_snap['versionId']} 研究号不一致",
        )

    return _stored_version_to_spec(active_snap), _stored_version_to_spec(stored_target)


def _assert_stored_target_rollback_reachable(
    payload: dict[str, Any],
    base_spec: dict[str, Any],
    target_spec: dict[str, Any],
) -> None:
    expected_base, expected_target = _resolve_rollback_specs(payload)
    if (
        base_spec.get("versionId") != expected_base["versionId"]
        or target_spec.get("versionId") != expected_target["versionId"]
        or base_spec.get("studyId") != expected_base["studyId"]
        or target_spec.get("studyId") != expected_target["studyId"]
    ):
        raise PreviewBlockedError("UNREACHABLE_ROLLBACK_TARGET", "回滚目标版本与当前生效版本直接前驱不一致")


def _assert_inline_lineage_valid(base_spec: dict[str, Any], target_spec: dict[str, Any]) -> None:
    """Enforce direct-predecessor relationship when inline version lineage is explicitly provided."""
    base_has_prev = bool(base_spec.get("hasPreviousVersionKey"))
    target_has_prev = bool(target_spec.get("hasPreviousVersionKey"))
    base_prev = base_spec.get("previousVersionId")
    target_prev = target_spec.get("previousVersionId")

    if base_has_prev and base_prev is not None:
        _require_clean_token(
            base_prev,
            "INVALID_VERSION_LINEAGE",
            "基线版本 previousVersionId 无效",
            "基线版本 previousVersionId 不能包含首尾空白字符",
        )
        if base_prev == base_spec["versionId"]:
            raise PreviewBlockedError("UNREACHABLE_ROLLBACK_TARGET", "基线版本前驱不能指向自身")

    if target_has_prev and target_prev is not None:
        _require_clean_token(
            target_prev,
            "INVALID_VERSION_LINEAGE",
            "目标版本 previousVersionId 无效",
            "目标版本 previousVersionId 不能包含首尾空白字符",
        )
        if target_prev == target_spec["versionId"]:
            raise PreviewBlockedError("INVALID_VERSION_LINEAGE", "目标版本前驱不能指向自身")

    if (base_has_prev or target_has_prev) and base_spec["versionId"] == target_spec["versionId"]:
        raise PreviewBlockedError("UNREACHABLE_ROLLBACK_TARGET", "版本对比目标不能指向同一版本自身")

    # Forward lineage explicitly linking target -> base is valid
    if target_has_prev and target_prev == base_spec["versionId"]:
        return

    # If base explicitly provides previousVersionId and target is a historical/non-draft version,
    # target must be base's direct predecessor.
    if base_has_prev and target_spec["status"] in ("approved", "superseded", "rolled_back"):
        if not base_prev:
            raise PreviewBlockedError(
                "NO_ROLLBACK_PREDECESSOR",
                f"基线版本 {base_spec['versionId']} 没有可回滚的直接前驱版本",
            )
        if target_spec["versionId"] != base_prev:
            raise PreviewBlockedError(
                "UNREACHABLE_ROLLBACK_TARGET",
                f"回滚预演仅支持直接前驱版本 {base_prev}，拒绝非直接前驱目标 {target_spec['versionId']}",
            )


def _resolve_inline_version_spec(inline: Any, role_label: str) -> dict[str, Any]:
    if not isinstance(inline, dict):
        raise PreviewBlockedError("INVALID_VERSION", f"{role_label}结构无效")
    raw_vid = inline.get("versionId") if "versionId" in inline and inline.get("versionId") is not None else inline.get("draftId")
    vid = _require_clean_token(
        raw_vid,
        "MISSING_VERSION_ID",
        f"{role_label}缺少版本编号",
        f"{role_label}版本编号不能包含首尾空白字符",
    )
    study = inline.get("studyId") if "studyId" in inline else inline.get("studyCode")
    status = inline.get("status") or inline.get("approvalStatus") or "draft"
    if not isinstance(status, str) or not status.strip() or status != status.strip():
        raise PreviewBlockedError("INVALID_VERSION", f"{role_label}状态字段无效")
    label = inline.get("label") if inline.get("label") is not None else vid
    if not isinstance(label, str) or not label.strip():
        raise PreviewBlockedError("INVALID_VERSION", f"{role_label}名称标签无效")
    raw_rules = _extract_kri_rules_from_version_dict(inline)
    return {
        "versionId": vid,
        "label": label,
        "status": status,
        "studyId": study,
        "previousVersionId": inline.get("previousVersionId"),
        "hasPreviousVersionKey": "previousVersionId" in inline,
        "rules": raw_rules,
    }


def _stored_version_to_spec(stored: dict[str, Any]) -> dict[str, Any]:
    return {
        "versionId": stored["versionId"],
        "label": f"版本 {stored['versionId']}",
        "status": stored.get("status") or "approved",
        "studyId": stored.get("studyCode"),
        "previousVersionId": stored.get("previousVersionId"),
        "hasPreviousVersionKey": True,
        "rules": _extract_kri_rules_from_version_dict(stored),
    }


def _draft_to_spec(draft: dict[str, Any], draft_decisions: Any) -> dict[str, Any]:
    return {
        "versionId": draft["draftId"],
        "label": f"待审草稿 {draft['draftId']}",
        "status": draft.get("approvalStatus") or "unapproved",
        "studyId": draft.get("studyCode"),
        "previousVersionId": None,
        "hasPreviousVersionKey": False,
        "rules": _extract_kri_rules_from_draft(draft, draft_decisions),
    }


def _extract_kri_rules_from_version_dict(version: dict[str, Any]) -> list[dict[str, Any]]:
    raw_rules = version.get("rules")
    legacy_map = version.get("legacyThresholdMap")
    legacy_units: dict[str, Any] = {}
    if isinstance(legacy_map, list):
        for item in legacy_map:
            if isinstance(item, dict) and isinstance(item.get("candidateId"), str):
                legacy_units[item["candidateId"]] = item.get("unit")

    if isinstance(raw_rules, list) and len(raw_rules) > 0:
        kri_rules: list[dict[str, Any]] = []
        for item in raw_rules:
            if not isinstance(item, dict):
                raise PreviewBlockedError("INVALID_RULE", "规则条目格式无效")
            kind = item.get("kind", "kri")
            if kind != "kri":
                continue
            merged = dict(item)
            if "unit" not in merged and isinstance(merged.get("candidateId"), str) and merged.get("candidateId") in legacy_units:
                merged["unit"] = legacy_units[merged["candidateId"]]
            kri_rules.append(merged)
        if kri_rules:
            return kri_rules

    if isinstance(legacy_map, list) and len(legacy_map) > 0:
        mapped_rules: list[dict[str, Any]] = []
        for item in legacy_map:
            if not isinstance(item, dict):
                raise PreviewBlockedError("INVALID_RULE", "阈值映射条目格式无效")
            if item.get("source", "approved_kri") != "approved_kri":
                continue
            mapped_rules.append({
                "candidateId": item.get("candidateId"),
                "kind": "kri",
                "title": item.get("title") or item.get("rbmCategoryId") or item.get("candidateId"),
                "metric": item.get("metric"),
                "rbmCategoryId": item.get("rbmCategoryId"),
                "warningThreshold": item.get("warningThreshold"),
                "actionThreshold": item.get("actionThreshold"),
                "unit": item.get("unit"),
            })
        return mapped_rules

    return []


def _extract_kri_rules_from_draft(draft: dict[str, Any], decisions_raw: Any) -> list[dict[str, Any]]:
    all_candidates = [
        c for c in (draft.get("candidates") or [])
        if isinstance(c, dict) and isinstance(c.get("id"), str) and c["id"].strip()
    ]
    all_by_id = {c["id"].strip(): c for c in all_candidates}
    kri_candidates = [c for c in all_candidates if c.get("kind") == "kri"]
    if not kri_candidates:
        raise PreviewBlockedError("EMPTY_RULES", "待审草稿没有可对比的 KRI 候选")

    if decisions_raw is None:
        raise PreviewBlockedError(
            "NO_ACCEPTED_KRI",
            "待审草稿尚无已勾选接受的可对比 KRI 规则，请先勾选拟批准接受的规则",
        )
    if not isinstance(decisions_raw, list):
        raise PreviewBlockedError("INVALID_DECISIONS", "草稿预演决定列表格式无效")

    decisions_by_id: dict[str, dict[str, Any]] = {}
    for item in decisions_raw:
        if not isinstance(item, dict):
            raise PreviewBlockedError("INVALID_DECISIONS", "草稿预演决定项格式无效")
        cid = _require_clean_token(
            item.get("candidateId"),
            "INVALID_DECISIONS",
            "草稿预演决定项格式无效",
            "草稿预演决定候选编号不能包含首尾空白字符",
        )
        if cid not in all_by_id:
            raise PreviewBlockedError("UNKNOWN_CANDIDATE", f"草稿预演决定引用了草稿中不存在的候选 {cid}")
        if cid in decisions_by_id:
            raise PreviewBlockedError("DUPLICATE_DECISION", f"草稿同一候选 {cid} 不能重复决定")
        if not isinstance(item.get("accept"), bool):
            raise PreviewBlockedError("INVALID_DECISIONS", f"草稿候选 {cid} 的 accept 字段必须为布尔值")
        decisions_by_id[cid] = item

    extracted: list[dict[str, Any]] = []
    for candidate in kri_candidates:
        cid = candidate["id"].strip()
        decision = decisions_by_id.get(cid)
        if decision is None or decision.get("accept") is not True:
            continue

        server_unit_token = _require_unit_token(candidate.get("unit"), f"草稿候选 {cid}")
        if server_unit_token not in _PERCENT_UNIT_TOKENS and server_unit_token != "SD":
            raise PreviewBlockedError("UNIT_MISMATCH", f"草稿候选 {cid} 的服务端原始单位 {server_unit_token} 不受支持")

        if decision.get("unit") is not None:
            client_unit = decision.get("unit")
            if (
                not isinstance(client_unit, str)
                or not client_unit.strip()
                or client_unit != client_unit.strip()
                or client_unit != server_unit_token
            ):
                raise PreviewBlockedError(
                    "UNIT_MISMATCH",
                    f"草稿候选 {cid} 的请求单位与服务端草稿原始单位（{server_unit_token}）不一致",
                )

        extracted.append({
            "candidateId": cid,
            "kind": "kri",
            "title": candidate.get("title") or cid,
            "metric": candidate.get("metric"),
            "rbmCategoryId": candidate.get("rbmCategoryId"),
            "warningThreshold": decision.get("warningThreshold"),
            "actionThreshold": decision.get("actionThreshold"),
            "unit": server_unit_token,
        })

    if not extracted:
        raise PreviewBlockedError(
            "NO_ACCEPTED_KRI",
            "待审草稿尚无已勾选接受的可对比 KRI 规则，请先勾选拟批准接受的规则",
        )
    return extracted


def _require_syn_study(value: Any, label: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PreviewBlockedError("MISSING_STUDY", f"{label}缺失")
    if value != value.strip():
        raise PreviewBlockedError("NON_SYNTHETIC_STUDY", f"{label}不能包含首尾空白字符")
    if not _SYN_ID_RE.match(value):
        raise PreviewBlockedError("NON_SYNTHETIC_STUDY", f"{label} {value} 不是 SYN-* 合成研究编号")
    return value


def _require_syn_site(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PreviewBlockedError("MISSING_SITE", "合成中心编号缺失")
    if value != value.strip():
        raise PreviewBlockedError("NON_SYNTHETIC_SITE", "合成中心编号不能包含首尾空白字符")
    if not _SYN_ID_RE.match(value):
        raise PreviewBlockedError("NON_SYNTHETIC_SITE", f"中心编号 {value} 不是 SYN-* 合成中心编号")
    return value


def _require_unit_token(raw_unit: Any, context_label: str) -> str:
    if not isinstance(raw_unit, str) or not raw_unit.strip():
        raise PreviewBlockedError("MISSING_UNIT", f"{context_label}缺少单位")
    if raw_unit != raw_unit.strip():
        raise PreviewBlockedError("UNIT_MISMATCH", f"{context_label}单位包含首尾空白字符")
    return raw_unit


def _finite_number(value: Any) -> float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    try:
        val = float(value)
    except (OverflowError, ValueError, TypeError):
        return None
    if not math.isfinite(val):
        return None
    return 0.0 if val == 0.0 else val


_SD_KRI02_STUDY = "SYN-FICTION-SD-001"
_SD_KRI02_CATEGORY = "SAFETY REPORTING"
_SD_KRI02_METRIC = "safety_reporting_zscore"
_SD_KRI02_TITLE = "安全性报告偏离 Z 分数"

_SD_KRI03_STUDY = "SYN-FICTION-SD-002"
_SD_KRI03_CATEGORY = "VISIT SCHEDULE"
_SD_KRI03_TITLE = "访视超窗偏离 Z 分数"


def _synthesized_sd_metric(category: str) -> str:
    return f"sd_{category.lower().replace(' ', '_')}"


def _matches_trusted_sd_exception(
    candidate_id: str,
    study_id: str,
    category: str | None,
    metric: str | None,
    title: str | None,
    *,
    allow_synthesized_metric: bool,
) -> bool:
    """True only for built-in SD rules that reuse a percentage candidate id.

    KRI-01 has no SD exception. KRI-02 is trusted on SYN-FICTION-SD-001 and
    SYN-FICTION-SD-002 when the category, title, and metric match the safety SD
    rule. Any other study, category, forged title, or forged metric stays on the
    percentage-identity path.
    """
    if category is None:
        return False
    if candidate_id == QUERY_OVERDUE_CANDIDATE and study_id in {_SD_KRI02_STUDY, _SD_KRI03_STUDY}:
        source_metric: str | None = _SD_KRI02_METRIC
        allowed_titles = {_SD_KRI02_TITLE, candidate_id}
        expected_category = _SD_KRI02_CATEGORY
    elif candidate_id == VISIT_OUT_OF_WINDOW_CANDIDATE and study_id == _SD_KRI03_STUDY:
        source_metric = None
        allowed_titles = {_SD_KRI03_TITLE, candidate_id}
        expected_category = _SD_KRI03_CATEGORY
    else:
        return False
    if category != expected_category:
        return False
    if title is not None and title not in allowed_titles:
        return False
    if metric is None:
        return not allow_synthesized_metric
    if source_metric is not None and metric == source_metric:
        return True
    return allow_synthesized_metric and metric == _synthesized_sd_metric(category)


def _is_fixed_percent_candidate(
    candidate_id: str,
    study_id: str,
    category: str | None,
    metric: str | None,
    title: str,
    *,
    unit_token: str,
    allow_synthesized_metric: bool = False,
) -> bool:
    """Reserved percentage ids stay percentage rules unless they match a trusted SD exception."""
    if candidate_id not in AUTHORIZED_PERCENT_RULES:
        return False
    if unit_token == "SD" and _matches_trusted_sd_exception(
        candidate_id,
        study_id,
        category,
        metric,
        title,
        allow_synthesized_metric=allow_synthesized_metric,
    ):
        return False
    return True


def _validate_version_rules(raw_rules: Any, study_id: str, role_label: str) -> dict[str, dict[str, Any]]:
    if not isinstance(raw_rules, list) or len(raw_rules) == 0:
        raise PreviewBlockedError("EMPTY_RULES", f"{role_label}没有可对比的 KRI 规则")

    validated: dict[str, dict[str, Any]] = {}
    seen_categories: set[str] = set()

    for item in raw_rules:
        if not isinstance(item, dict):
            raise PreviewBlockedError("INVALID_RULE", f"{role_label}包含格式无效的规则")
        candidate_id_raw = item.get("candidateId") if "candidateId" in item and item.get("candidateId") is not None else item.get("id")
        candidate_id = _require_clean_token(
            candidate_id_raw,
            "MISSING_CANDIDATE_ID",
            f"{role_label}规则缺少候选编号",
            f"{role_label}规则候选编号不能包含首尾空白字符",
        )
        if candidate_id in validated:
            raise PreviewBlockedError("DUPLICATE_RULE", f"{role_label}重复包含规则 {candidate_id}")

        unit_token = _require_unit_token(item.get("unit"), f"{role_label}规则 {candidate_id}")
        raw_metric = item.get("metric")
        if raw_metric is not None:
            if not isinstance(raw_metric, str) or not raw_metric.strip() or raw_metric != raw_metric.strip():
                raise PreviewBlockedError("METRIC_MISMATCH", f"{role_label}规则 {candidate_id} 指标标识格式无效")
            metric_str: str | None = raw_metric
        else:
            metric_str = None

        raw_title = item.get("title")
        title_str = raw_title.strip() if isinstance(raw_title, str) and raw_title.strip() else candidate_id
        raw_cat = item.get("rbmCategoryId")
        if raw_cat is not None:
            if not isinstance(raw_cat, str) or not raw_cat.strip() or raw_cat != raw_cat.strip():
                raise PreviewBlockedError("UNKNOWN_CATEGORY", f"{role_label}规则 {candidate_id} 阈值类别格式无效")
            cat_str: str | None = raw_cat
        else:
            cat_str = None

        unit_is_percent = unit_token in _PERCENT_UNIT_TOKENS or unit_token.lower() in ("percent", "pct")
        metric_spec = _PERCENT_SPEC_BY_METRIC.get(metric_str) if metric_str is not None else None
        title_spec = _PERCENT_SPEC_BY_TITLE.get(title_str)
        is_percent_attempt = (
            unit_is_percent
            or metric_spec is not None
            or title_spec is not None
            or _is_fixed_percent_candidate(
                candidate_id,
                study_id,
                cat_str,
                metric_str,
                title_str,
                unit_token=unit_token,
            )
        )

        if is_percent_attempt:
            spec = AUTHORIZED_PERCENT_RULES.get(candidate_id)
            if spec is None:
                raise PreviewBlockedError(
                    "UNSUPPORTED_PERCENT_RULE",
                    f"仅支持固定 3 条获批合成百分比规则（overdue_consent_rate / query_overdue_pct / visit_out_of_window_pct），拒绝未授权百分比或混用指标 {candidate_id}",
                )
            if metric_str is not None and metric_str != spec["metric"]:
                err_code = "METRIC_MISMATCH" if metric_str in _PERCENT_SPEC_BY_METRIC else "UNSUPPORTED_PERCENT_RULE"
                raise PreviewBlockedError(
                    err_code,
                    f"指标 {candidate_id} 标识须为 {spec['metric']}，拒绝 {metric_str}",
                )
            allowed_titles = set(spec["titles"]) | {candidate_id} | set(spec["allowedCategories"])
            if title_str not in allowed_titles:
                raise PreviewBlockedError(
                    "UNSUPPORTED_PERCENT_RULE",
                    f"百分比指标 {candidate_id}（{spec['metric']}）标题与固定授权定义不匹配：{title_str}",
                )
            if unit_token not in _PERCENT_UNIT_TOKENS:
                raise PreviewBlockedError(
                    "UNIT_MISMATCH",
                    f"百分比指标 {candidate_id}（{spec['metric']}）不能使用单位 {unit_token}",
                )
            if cat_str is not None and cat_str not in spec["allowedCategories"]:
                raise PreviewBlockedError(
                    "CATEGORY_MISMATCH",
                    f"百分比指标 {candidate_id}（{spec['metric']}）与阈值类别 {cat_str} 不匹配",
                )
            canonical_unit = "%"
            canonical_metric = spec["metric"]
            canonical_category = cat_str if cat_str is not None else spec["defaultCategory"]
            canonical_title = title_str if title_str in spec["titles"] else spec["defaultTitle"]
        else:
            if unit_token != "SD":
                raise PreviewBlockedError(
                    "UNIT_MISMATCH",
                    f"规则 {candidate_id} 单位 {unit_token} 不受支持或与指标类型不匹配",
                )
            if cat_str is None or cat_str not in RBM_CATEGORY_IDS:
                raise PreviewBlockedError(
                    "UNKNOWN_CATEGORY",
                    f"SD 规则 {candidate_id} 缺少有效的既有阈值类别",
                )
            canonical_unit = "SD"
            canonical_metric = metric_str or f"sd_{cat_str.lower().replace(' ', '_')}"
            canonical_category = cat_str
            canonical_title = title_str

        if canonical_category in seen_categories:
            raise PreviewBlockedError("DUPLICATE_CATEGORY", f"{role_label}在同一类别 {canonical_category} 下重复定义规则")
        seen_categories.add(canonical_category)

        warning = _finite_number(item.get("warningThreshold"))
        action = _finite_number(item.get("actionThreshold"))
        if warning is None or action is None or warning < 0 or action < 0 or warning >= action:
            raise PreviewBlockedError(
                "INVALID_BOUNDS",
                f"{role_label}规则 {candidate_id} 阈值界限非法（预警界限须大于等于 0 且严格小于行动界限）",
            )
        if canonical_unit == "%" and (warning > 100.0 or action > 100.0):
            raise PreviewBlockedError(
                "INVALID_BOUNDS",
                f"{role_label}百分比规则 {candidate_id} 阈值界限须满足 0 <= warning < action <= 100",
            )

        validated[candidate_id] = {
            "candidateId": candidate_id,
            "metric": canonical_metric,
            "title": canonical_title,
            "rbmCategoryId": canonical_category,
            "warningThreshold": warning,
            "actionThreshold": action,
            "unit": canonical_unit,
        }

    return validated


def _validate_observations(
    raw_observations: Any,
    study_id: str,
    rules_by_id: dict[str, dict[str, Any]],
) -> dict[str, list[dict[str, Any]]]:
    if not isinstance(raw_observations, list) or len(raw_observations) == 0:
        raise PreviewBlockedError("EMPTY_OBSERVATIONS", "缺少 SYN-* 合成中心观测数据")

    single_rule = next(iter(rules_by_id.values())) if len(rules_by_id) == 1 else None
    grouped: dict[str, list[dict[str, Any]]] = {cid: [] for cid in rules_by_id}
    seen_site_per_rule: dict[str, set[str]] = {cid: set() for cid in rules_by_id}

    for item in raw_observations:
        if not isinstance(item, dict):
            raise PreviewBlockedError("INVALID_OBSERVATION", "中心观测条目格式无效")

        site_id = _require_syn_site(item.get("siteId"))
        if "studyId" in item or "studyCode" in item:
            raw_obs_study = item.get("studyId") if "studyId" in item else item.get("studyCode")
            obs_study = _require_syn_study(raw_obs_study, f"中心 {site_id} 观测研究号")
            if obs_study != study_id:
                raise PreviewBlockedError("STUDY_MISMATCH", f"中心 {site_id} 的研究号与对比版本不一致")

        raw_cid = item.get("candidateId")
        raw_metric = item.get("metric")
        if raw_cid is not None and (not isinstance(raw_cid, str) or not raw_cid.strip() or raw_cid != raw_cid.strip()):
            raise PreviewBlockedError("UNKNOWN_OBSERVATION_RULE", f"中心 {site_id} 指标候选编号格式无效")
        if raw_metric is not None and (not isinstance(raw_metric, str) or not raw_metric.strip() or raw_metric != raw_metric.strip()):
            raise PreviewBlockedError("METRIC_MISMATCH", f"中心 {site_id} 指标标识格式无效")

        rule: dict[str, Any] | None = None
        if isinstance(raw_cid, str):
            rule = rules_by_id.get(raw_cid)
            if rule is None:
                raise PreviewBlockedError("UNKNOWN_OBSERVATION_RULE", f"中心 {site_id} 引用了未纳入对比的指标 {raw_cid}")
            if isinstance(raw_metric, str) and raw_metric != rule["metric"]:
                raise PreviewBlockedError("METRIC_MISMATCH", f"中心 {site_id} 的指标标识与规则 {rule['candidateId']} 不一致")
        elif isinstance(raw_metric, str):
            matches = [r for r in rules_by_id.values() if r["metric"] == raw_metric]
            if len(matches) != 1:
                raise PreviewBlockedError("UNKNOWN_OBSERVATION_RULE", f"中心 {site_id} 的指标 {raw_metric} 无法唯一匹配")
            rule = matches[0]
        elif single_rule is not None:
            rule = single_rule
        else:
            raise PreviewBlockedError("AMBIGUOUS_OBSERVATION_RULE", f"多指标对比时中心 {site_id} 必须指明指标编号")

        obs_unit_token = _require_unit_token(item.get("unit"), f"中心 {site_id} 观测值")
        if rule["unit"] == "%":
            if obs_unit_token not in _PERCENT_UNIT_TOKENS:
                raise PreviewBlockedError("UNIT_MISMATCH", f"中心 {site_id} 观测单位 {obs_unit_token} 与百分比规则不匹配")
        else:
            if obs_unit_token != "SD":
                raise PreviewBlockedError("UNIT_MISMATCH", f"中心 {site_id} 观测单位 {obs_unit_token} 与 SD 规则不匹配")

        val = _finite_number(item.get("value"))
        if val is None:
            raise PreviewBlockedError("INVALID_OBSERVATION_VALUE", f"中心 {site_id} 观测数值无效")
        if rule["unit"] == "%" and (val < 0.0 or val > 100.0):
            raise PreviewBlockedError("INVALID_OBSERVATION_VALUE", f"中心 {site_id} 百分比观测值须位于 0 至 100 区间内")

        cid = rule["candidateId"]
        if site_id in seen_site_per_rule[cid]:
            raise PreviewBlockedError("DUPLICATE_SITE_OBSERVATION", f"指标 {cid} 下中心 {site_id} 重复出现")
        seen_site_per_rule[cid].add(site_id)

        site_name_raw = item.get("siteName")
        site_name = site_name_raw.strip() if isinstance(site_name_raw, str) and site_name_raw.strip() else f"合成中心 {site_id}"
        grouped[cid].append({
            "siteId": site_id,
            "siteName": site_name,
            "value": val,
        })

    return grouped


def _default_synthetic_observations(study_id: str, rules: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Deterministic SYN-* synthetic center observations for live /ctq-plan previews."""
    generated: list[dict[str, Any]] = []
    for rule in rules:
        if rule["unit"] == "%":
            spec = _PERCENT_SPEC_BY_METRIC[rule["metric"]]
            for site_id, site_name, val in spec["defaultSamples"]:
                generated.append({
                    "siteId": site_id,
                    "siteName": site_name,
                    "studyId": study_id,
                    "candidateId": rule["candidateId"],
                    "metric": rule["metric"],
                    "value": val,
                    "unit": "%",
                })
        else:
            if study_id == SUPPORTED_PERCENT_STUDY:
                samples = (
                    ("SYN-SITE-01", "合成中心 SYN-SITE-01", 1.6),
                    ("SYN-SITE-02", "合成中心 SYN-SITE-02", -2.5),
                    ("SYN-SITE-03", "合成中心 SYN-SITE-03", 3.0),
                )
            else:
                samples = (
                    ("SYN-SITE-SD-01", "合成中心 SYN-SITE-SD-01", 1.6),
                    ("SYN-SITE-SD-02", "合成中心 SYN-SITE-SD-02", -2.5),
                    ("SYN-SITE-SD-03", "合成中心 SYN-SITE-SD-03", 3.0),
                )
            for site_id, site_name, val in samples:
                generated.append({
                    "siteId": site_id,
                    "siteName": site_name,
                    "studyId": study_id,
                    "candidateId": rule["candidateId"],
                    "metric": rule["metric"],
                    "value": val,
                    "unit": "SD",
                })
    return generated


def _grade_observation(value: float, rule: dict[str, Any]) -> str:
    """100% same-source grading as judgeCtqPercentageRule (%) and checkOutlier (SD)."""
    compared = value if rule["unit"] == "%" else abs(value)
    if compared >= rule["actionThreshold"]:
        return "action"
    if compared >= rule["warningThreshold"]:
        return "warning"
    return "normal"


def _format_js_number(value: int | float) -> str:
    """Format an IEEE-754 double identically to ECMAScript String(Number(x))."""
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("non-finite number")
    try:
        f = float(value)
    except (OverflowError, ValueError, TypeError) as error:
        raise ValueError("non-finite number") from error
    if not math.isfinite(f):
        raise ValueError("non-finite number")
    if f == 0.0:
        return "0"
    sign = "-" if f < 0 else ""
    # Python 3 str(abs(f)) produces David Gay shortest round-trip decimal representation
    d = Decimal(str(abs(f))).normalize()
    _, digits_tuple, exp = d.as_tuple()
    digits = "".join(str(x) for x in digits_tuple)
    # Decimal value is 0.<digits> * 10^n where n = len(digits) + exp
    k = len(digits)
    n = k + int(exp)
    if -5 <= n <= 0:
        body = "0." + ("0" * (-n)) + digits
    elif 0 < n <= 21:
        if k <= n:
            body = digits + ("0" * (n - k))
        else:
            body = digits[:n] + "." + digits[n:]
    else:
        mantissa = digits[0] if k == 1 else f"{digits[0]}.{digits[1:]}"
        e = n - 1
        exp_sign = "+" if e >= 0 else "-"
        body = f"{mantissa}e{exp_sign}{abs(e)}"
    return f"{sign}{body}"


def _format_bound_value(value: float, unit: str) -> str:
    num_text = _format_js_number(value)
    return f"{num_text}%" if unit == "%" else f"{num_text} SD"


def _format_observation_value(value: float, unit: str) -> str:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError("non-finite number")
    try:
        f = float(value)
    except (OverflowError, ValueError, TypeError) as error:
        raise ValueError("non-finite number") from error
    if not math.isfinite(f):
        raise ValueError("non-finite number")
    normalized = 0.0 if f == 0.0 else f
    base_text = _format_js_number(normalized)
    num_text = f"{base_text}.0" if normalized.is_integer() and "e" not in base_text else base_text
    return f"{num_text}%" if unit == "%" else f"{num_text} SD"

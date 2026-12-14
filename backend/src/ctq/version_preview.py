"""Read-only version impact preview for synthetic CtQ monitoring plans.

Scope (RBM-1214-F2, strict intersection A ∩ B = B):
- Supports ONLY the existing single percentage rule (KRI-01 / overdue_consent_rate)
  under SYN-FICTION-MIST-001 and existing SD KRI rules under SYN-* studies.
- Never introduces a 2nd or 3rd synthetic percentage rule.
- Fails closed with "无法对比（单位或研究不匹配）" on missing unit, SD/% mixing,
  unsupported percentage rules, study mismatch, non-SYN-* IDs, or invalid bounds.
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
_PERCENT_UNIT_TOKENS = frozenset({"%", "百分比"})
_PERCENT_TITLES = frozenset({"逾期签署比例", "逾期同意率"})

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
            }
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
            }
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
        "title": "SYN-FICTION-MIST-001：v-mist-1（4% / 9%）→ 草稿 v-mist-2（1% / 2%）",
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


def list_preview_scenarios() -> dict[str, Any]:
    """Return built-in synthetic preview scenarios without touching the plan store."""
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
            for item in _BUILTIN_SCENARIOS.values()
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
        scenario_id = payload.get("scenarioId")
        if not isinstance(scenario_id, str) or not scenario_id.strip():
            raise PreviewBlockedError("MISSING_SCENARIO_ID", "场景预演模式必须提供非空 scenarioId")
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
        if not isinstance(raw_draft_id, str) or not raw_draft_id.strip():
            raise PreviewBlockedError("MISSING_DRAFT_ID", "草稿预演模式必须指定待审草稿编号")
        if "draftDecisions" not in payload or payload.get("draftDecisions") is None:
            raise PreviewBlockedError(
                "NO_ACCEPTED_KRI",
                "待审草稿尚无已勾选接受的可对比 KRI 规则，请先勾选拟批准接受的规则",
            )
        if not isinstance(payload.get("draftDecisions"), list):
            raise PreviewBlockedError("INVALID_DECISIONS", "草稿预演决定列表格式无效")

        draft_key = raw_draft_id.strip()
        draft_snap = read_draft_snapshot(draft_key)
        if draft_snap is None:
            raise PreviewBlockedError("DRAFT_NOT_FOUND", f"草稿 {draft_key} 不存在")
        draft_study = _require_syn_study(draft_snap.get("studyCode"), "目标版本研究号")

        if "baseVersionId" in payload:
            raw_base_vid = payload.get("baseVersionId")
            if not isinstance(raw_base_vid, str) or not raw_base_vid.strip():
                raise PreviewBlockedError("MISSING_VERSION_ID", "草稿预演基线版本编号无效")
            base_vid = raw_base_vid.strip()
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
        raw_base_vid = payload.get("baseVersionId")
        if not isinstance(raw_base_vid, str) or not raw_base_vid.strip():
            raise PreviewBlockedError("MISSING_VERSION_ID", "回滚预演缺少当前生效基线版本编号")
        base_vid = raw_base_vid.strip()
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
    raw_target_vid = payload.get("targetVersionId")
    if not isinstance(raw_target_vid, str) or not raw_target_vid.strip():
        raise PreviewBlockedError("MISSING_VERSION_ID", "回滚预演缺少回滚目标版本编号")
    target_vid = raw_target_vid.strip()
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


def _resolve_inline_version_spec(inline: Any, role_label: str) -> dict[str, Any]:
    if not isinstance(inline, dict):
        raise PreviewBlockedError("INVALID_VERSION", f"{role_label}结构无效")
    vid = inline.get("versionId") or inline.get("draftId")
    if not isinstance(vid, str) or not vid.strip():
        raise PreviewBlockedError("MISSING_VERSION_ID", f"{role_label}缺少版本编号")
    study = inline.get("studyId") if "studyId" in inline else inline.get("studyCode")
    status = inline.get("status") or inline.get("approvalStatus") or "draft"
    label = inline.get("label") or f"{vid.strip()}"
    raw_rules = _extract_kri_rules_from_version_dict(inline)
    return {
        "versionId": vid.strip(),
        "label": str(label),
        "status": str(status),
        "studyId": study,
        "rules": raw_rules,
    }


def _stored_version_to_spec(stored: dict[str, Any]) -> dict[str, Any]:
    return {
        "versionId": stored["versionId"],
        "label": f"版本 {stored['versionId']}",
        "status": stored.get("status") or "approved",
        "studyId": stored.get("studyCode"),
        "rules": _extract_kri_rules_from_version_dict(stored),
    }


def _draft_to_spec(draft: dict[str, Any], draft_decisions: Any) -> dict[str, Any]:
    return {
        "versionId": draft["draftId"],
        "label": f"待审草稿 {draft['draftId']}",
        "status": draft.get("approvalStatus") or "unapproved",
        "studyId": draft.get("studyCode"),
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
        if not isinstance(item, dict) or not isinstance(item.get("candidateId"), str) or not item["candidateId"].strip():
            raise PreviewBlockedError("INVALID_DECISIONS", "草稿预演决定项格式无效")
        cid = item["candidateId"].strip()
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
            if not isinstance(client_unit, str) or not client_unit.strip() or client_unit.strip() != server_unit_token:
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
    cleaned = value.strip()
    if not _SYN_ID_RE.match(cleaned):
        raise PreviewBlockedError("NON_SYNTHETIC_STUDY", f"{label} {cleaned} 不是 SYN-* 合成研究编号")
    return cleaned


def _require_syn_site(value: Any) -> str:
    if not isinstance(value, str) or not value.strip():
        raise PreviewBlockedError("MISSING_SITE", "合成中心编号缺失")
    cleaned = value.strip()
    if not _SYN_ID_RE.match(cleaned):
        raise PreviewBlockedError("NON_SYNTHETIC_SITE", f"中心编号 {cleaned} 不是 SYN-* 合成中心编号")
    return cleaned


def _require_unit_token(raw_unit: Any, context_label: str) -> str:
    if not isinstance(raw_unit, str) or not raw_unit.strip():
        raise PreviewBlockedError("MISSING_UNIT", f"{context_label}缺少单位")
    return raw_unit.strip()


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


def _validate_version_rules(raw_rules: Any, study_id: str, role_label: str) -> dict[str, dict[str, Any]]:
    if not isinstance(raw_rules, list) or len(raw_rules) == 0:
        raise PreviewBlockedError("EMPTY_RULES", f"{role_label}没有可对比的 KRI 规则")

    validated: dict[str, dict[str, Any]] = {}
    seen_categories: set[str] = set()

    for item in raw_rules:
        if not isinstance(item, dict):
            raise PreviewBlockedError("INVALID_RULE", f"{role_label}包含格式无效的规则")
        candidate_id_raw = item.get("candidateId") or item.get("id")
        if not isinstance(candidate_id_raw, str) or not candidate_id_raw.strip():
            raise PreviewBlockedError("MISSING_CANDIDATE_ID", f"{role_label}规则缺少候选编号")
        candidate_id = candidate_id_raw.strip()
        if candidate_id in validated:
            raise PreviewBlockedError("DUPLICATE_RULE", f"{role_label}重复包含规则 {candidate_id}")

        unit_token = _require_unit_token(item.get("unit"), f"{role_label}规则 {candidate_id}")
        raw_metric = item.get("metric")
        metric_str = raw_metric.strip() if isinstance(raw_metric, str) and raw_metric.strip() else None
        raw_title = item.get("title")
        title_str = raw_title.strip() if isinstance(raw_title, str) and raw_title.strip() else candidate_id
        raw_cat = item.get("rbmCategoryId")
        cat_str = raw_cat.strip() if isinstance(raw_cat, str) and raw_cat.strip() else None

        is_overdue_percent_metric = (
            candidate_id == SUPPORTED_PERCENT_CANDIDATE
            or metric_str == SUPPORTED_PERCENT_METRIC
            or title_str in _PERCENT_TITLES
        )

        if is_overdue_percent_metric or unit_token in _PERCENT_UNIT_TOKENS or unit_token.lower() == "percent":
            if candidate_id != SUPPORTED_PERCENT_CANDIDATE:
                raise PreviewBlockedError(
                    "UNSUPPORTED_PERCENT_RULE",
                    f"仅支持既有单一百分比规则 KRI-01（overdue_consent_rate），拒绝未获批百分比或混用指标 {candidate_id}",
                )
            if metric_str is not None and metric_str != SUPPORTED_PERCENT_METRIC:
                raise PreviewBlockedError(
                    "METRIC_MISMATCH",
                    f"KRI-01 指标标识须为 {SUPPORTED_PERCENT_METRIC}",
                )
            if unit_token not in _PERCENT_UNIT_TOKENS:
                raise PreviewBlockedError(
                    "UNIT_MISMATCH",
                    f"百分比指标 KRI-01（overdue_consent_rate）不能使用单位 {unit_token}",
                )
            if study_id != SUPPORTED_PERCENT_STUDY:
                raise PreviewBlockedError(
                    "STUDY_MISMATCH",
                    f"百分比指标 KRI-01 仅适用于合成研究 {SUPPORTED_PERCENT_STUDY}",
                )
            if cat_str is not None and cat_str != SUPPORTED_PERCENT_CATEGORY:
                raise PreviewBlockedError(
                    "CATEGORY_MISMATCH",
                    f"KRI-01 须对应类别 {SUPPORTED_PERCENT_CATEGORY}",
                )
            canonical_unit = "%"
            canonical_metric = SUPPORTED_PERCENT_METRIC
            canonical_category = SUPPORTED_PERCENT_CATEGORY
            canonical_title = title_str if title_str != candidate_id else "逾期签署比例"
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
        rule: dict[str, Any] | None = None
        if isinstance(raw_cid, str) and raw_cid.strip():
            rule = rules_by_id.get(raw_cid.strip())
            if rule is None:
                raise PreviewBlockedError("UNKNOWN_OBSERVATION_RULE", f"中心 {site_id} 引用了未纳入对比的指标 {raw_cid.strip()}")
            if isinstance(raw_metric, str) and raw_metric.strip() and raw_metric.strip() != rule["metric"]:
                raise PreviewBlockedError("METRIC_MISMATCH", f"中心 {site_id} 的指标标识与规则 {rule['candidateId']} 不一致")
        elif isinstance(raw_metric, str) and raw_metric.strip():
            matches = [r for r in rules_by_id.values() if r["metric"] == raw_metric.strip()]
            if len(matches) != 1:
                raise PreviewBlockedError("UNKNOWN_OBSERVATION_RULE", f"中心 {site_id} 的指标 {raw_metric.strip()} 无法唯一匹配")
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
        if rule["unit"] == "%" and val < 0:
            raise PreviewBlockedError("INVALID_OBSERVATION_VALUE", f"中心 {site_id} 百分比观测值不能为负数")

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
            for obs in _BUILTIN_SCENARIOS["mist-v1-to-v2"]["observations"]:
                generated.append(copy.deepcopy(obs))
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
    """100% same-source grading as judgeOverdueConsentRate (%) and checkOutlier (SD)."""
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

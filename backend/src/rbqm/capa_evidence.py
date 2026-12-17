"""Read-only synthetic CAPA closed-loop evidence readiness board.

Classification reuses ``Store._missing_close_fields`` (the same three fields
PR #6 requires before a human may close a risk). This module never closes a
risk, never fills a root cause, never scores a site, and never writes the
RBQM store or the CtQ plan file.
"""

from __future__ import annotations

import re
from copy import deepcopy
from typing import Any, Callable

from src.rbqm.review_pack import (
    collect_known_synthetic_studies,
    is_synthetic_id,
    is_synthetic_record,
    markdown_scalar,
)
from src.rbqm.service import CLOSE_FIELDS, RbqmError

CAPA_EVIDENCE_WATERMARK = (
    "完全合成 CAPA 闭环证据完备度演示 · 不含自动关闭、自动根因推断或中心质量评分 · 只读不写回"
)
CAPA_EVIDENCE_ARCHIVE_WATERMARK = (
    "完全合成 CAPA 闭环待办清单归档（SYN-* 演示数据，非真实临床或患者记录，"
    "不含自动关闭、自动根因推断或中心质量评分）"
)

# code, label. Presence is decided only by CLOSE_FIELDS via the injected gate.
READINESS_CATALOG: tuple[tuple[str, str, str], ...] = (
    ("ready_for_human_close", "三项闭环证据齐备待人工复核关闭", "rootCause、assignee、effectivenessNote 均已录入，仍须人工决定是否关闭。"),
    ("missing_root_cause", "缺人工根因", "关闭门禁要求的 rootCause 未录入。"),
    ("missing_owner_capa", "缺责任人/CAPA", "关闭门禁要求的 assignee 未录入。"),
    ("missing_effectiveness", "缺有效性验证", "关闭门禁要求的 effectivenessNote 未录入。"),
)
READINESS_CODES = frozenset(code for code, _label, _detail in READINESS_CATALOG)
_FIELD_TO_CODE = {
    "rootCause": "missing_root_cause",
    "assignee": "missing_owner_capa",
    "effectivenessNote": "missing_effectiveness",
}
_UTC_SECOND_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
_DEFAULT_GENERATED_AT = "2026-11-18T03:00:00Z"
_ACTION_KEYS = (
    "id",
    "riskId",
    "siteId",
    "category",
    "status",
    "assignee",
    "summary",
    "openDate",
    "closeDate",
    "cycleTimeDays",
)
_TASK_KEYS = (
    "taskId",
    "title",
    "relatedAlertId",
    "siteId",
    "siteName",
    "assignee",
    "category",
    "status",
    "priority",
    "createdAt",
    "dueDate",
)

MissingCloseFields = Callable[[dict[str, Any], dict[str, Any]], list[str]]


def capa_evidence_filename(study_filter: str, readiness: str | None, extension: str) -> str:
    scope = re.sub(r"[^A-Za-z0-9._-]", "_", study_filter)
    if readiness:
        token = re.sub(r"[^A-Za-z0-9._-]", "_", readiness)
        return f"rbm-synthetic-capa-evidence-{scope}-{token}.{extension}"
    return f"rbm-synthetic-capa-evidence-{scope}.{extension}"


def _generated_at(risks: list[dict[str, Any]]) -> str:
    stamps = [
        risk["generatedAt"]
        for risk in risks
        if isinstance(risk, dict)
        and isinstance(risk.get("generatedAt"), str)
        and _UTC_SECOND_RE.fullmatch(risk["generatedAt"])
    ]
    return max(stamps) if stamps else _DEFAULT_GENERATED_AT


def readiness_codes_for_missing(missing: list[str]) -> list[str]:
    """Map a close-gate missing list onto board categories.

    An empty missing list is the single ready category. Otherwise each missing
    close field contributes its category, so one risk can be counted in several
    gap categories at once. The ready category is never combined with a gap.
    """
    if not missing:
        return ["ready_for_human_close"]
    codes = [_FIELD_TO_CODE[key] for key in CLOSE_FIELDS if key in missing and key in _FIELD_TO_CODE]
    return codes


def _copy_fields(record: dict[str, Any], keys: tuple[str, ...]) -> dict[str, Any]:
    return {key: deepcopy(record.get(key)) for key in keys}


def _linked_actions(risk: dict[str, Any], actions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    risk_id = risk.get("id")
    capa_id = risk.get("capaId")
    linked: list[dict[str, Any]] = []
    seen: set[str] = set()
    for action in actions:
        if not isinstance(action, dict):
            continue
        site_id = action.get("siteId")
        if site_id is not None and not is_synthetic_id(site_id):
            continue
        action_id = action.get("id")
        matched = action.get("riskId") == risk_id or (capa_id not in (None, "") and action_id == capa_id)
        if not matched or not isinstance(action_id, str) or action_id in seen:
            continue
        seen.add(action_id)
        linked.append(_copy_fields(action, _ACTION_KEYS))
    linked.sort(key=lambda item: item["id"])
    return linked


def _linked_tasks(risk: dict[str, Any], tasks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    risk_id = risk.get("id")
    task_id = risk.get("taskId")
    linked: list[dict[str, Any]] = []
    seen: set[str] = set()
    for task in tasks:
        if not isinstance(task, dict):
            continue
        site_id = task.get("siteId")
        if site_id is not None and not is_synthetic_id(site_id):
            continue
        current_id = task.get("taskId")
        matched = task.get("relatedAlertId") == risk_id or (task_id not in (None, "") and current_id == task_id)
        if not matched or not isinstance(current_id, str) or current_id in seen:
            continue
        seen.add(current_id)
        linked.append(_copy_fields(task, _TASK_KEYS))
    linked.sort(key=lambda item: item["taskId"])
    return linked


def _open_item(
    risk: dict[str, Any],
    actions: list[dict[str, Any]],
    tasks: list[dict[str, Any]],
    missing_close_fields: MissingCloseFields,
) -> dict[str, Any]:
    missing = list(missing_close_fields(risk, {}))
    codes = readiness_codes_for_missing(missing)
    labels = [label for code, label, _detail in READINESS_CATALOG if code in codes]
    return {
        "riskId": risk.get("id"),
        "studyId": risk.get("studyId"),
        "siteId": risk.get("siteId"),
        "scope": risk.get("scope"),
        "title": risk.get("title"),
        "status": risk.get("status"),
        "metric": risk.get("metric"),
        "metricValue": deepcopy(risk.get("metricValue")),
        "rootCause": deepcopy(risk.get("rootCause")),
        "assignee": deepcopy(risk.get("assignee")),
        "effectivenessNote": deepcopy(risk.get("effectivenessNote")),
        "taskId": deepcopy(risk.get("taskId")),
        "capaId": deepcopy(risk.get("capaId")),
        "missingCloseFields": missing,
        "readinessCodes": codes,
        "readinessLabels": labels,
        "humanCloseRequired": True,
        "actions": _linked_actions(risk, actions),
        "tasks": _linked_tasks(risk, tasks),
    }


def build_capa_evidence_readiness(
    *,
    study: dict[str, Any] | None,
    risks: list[dict[str, Any]],
    actions: list[dict[str, Any]],
    tasks: list[dict[str, Any]],
    candidates: list[dict[str, Any]],
    missing_close_fields: MissingCloseFields,
    study_filter: str | None = None,
    readiness_filter: str | None = None,
) -> dict[str, Any]:
    """Aggregate open synthetic risks by the close-gate evidence check."""
    available = collect_known_synthetic_studies(study, risks, candidates)
    selected: str | None = None
    if study_filter is not None and study_filter != "ALL":
        if not is_synthetic_id(study_filter):
            raise RbqmError(
                422,
                "NON_SYNTHETIC_STUDY",
                "仅允许核查 SYN-* 完全合成研究或字面量 ALL，非合成或格式非法研究号已拒绝。",
            )
        if study_filter not in available:
            raise RbqmError(
                422,
                "UNKNOWN_SYNTHETIC_STUDY",
                "当前合成数据集中不存在该 SYN-* 研究记录，已拒绝返回空看板。",
            )
        selected = study_filter
    if readiness_filter is not None and readiness_filter not in READINESS_CODES:
        raise RbqmError(
            422,
            "INVALID_READINESS_FILTER",
            "readiness 仅支持字面量就绪枚举，未知筛选已拒绝。",
        )

    scoped: list[dict[str, Any]] = []
    for risk in risks:
        if not isinstance(risk, dict) or not is_synthetic_record(risk):
            continue
        if risk.get("status") == "Closed":
            continue
        if selected is not None and risk.get("studyId") != selected:
            continue
        scoped.append(
            _open_item(risk, actions, tasks, missing_close_fields),
        )
    scoped.sort(key=lambda item: (str(item["studyId"]), str(item["riskId"])))

    buckets: dict[str, list[str]] = {code: [] for code, _label, _detail in READINESS_CATALOG}
    multi_gap = 0
    linked_actions = 0
    linked_tasks = 0
    for item in scoped:
        linked_actions += len(item["actions"])
        linked_tasks += len(item["tasks"])
        if len(item["missingCloseFields"]) >= 2:
            multi_gap += 1
        for code in item["readinessCodes"]:
            buckets[code].append(str(item["riskId"]))

    categories = [
        {
            "code": code,
            "label": label,
            "detail": detail,
            "riskCount": len(buckets[code]),
            "riskIds": list(buckets[code]),
        }
        for code, label, detail in READINESS_CATALOG
    ]
    visible = scoped
    if readiness_filter is not None:
        visible = [item for item in scoped if readiness_filter in item["readinessCodes"]]

    return deepcopy({
        "isSynthetic": True,
        "dataSourceMode": "synthetic",
        "readOnly": True,
        "autoCloseDisabled": True,
        "autoInferenceDisabled": True,
        "siteScoringDisabled": True,
        "watermark": CAPA_EVIDENCE_WATERMARK,
        "disclaimer": CAPA_EVIDENCE_WATERMARK,
        "humanDecisionRetained": True,
        "studyFilter": selected if selected is not None else "ALL",
        "readinessFilter": readiness_filter,
        "availableStudies": available,
        "generatedAt": _generated_at(risks),
        "totals": {
            "openRiskCount": len(scoped),
            "readyForHumanCloseCount": len(buckets["ready_for_human_close"]),
            "missingRootCauseCount": len(buckets["missing_root_cause"]),
            "missingOwnerCapaCount": len(buckets["missing_owner_capa"]),
            "missingEffectivenessCount": len(buckets["missing_effectiveness"]),
            "multiGapCount": multi_gap,
            "linkedActionCount": linked_actions,
            "linkedTaskCount": linked_tasks,
        },
        "categories": categories,
        "matchedCount": len(visible),
        "items": visible,
    })


def render_capa_evidence_markdown(document: dict[str, Any], *, exported_at: str) -> str:
    """Deterministic JSON-equivalent Markdown archive for one board snapshot."""
    totals = document["totals"]
    readiness = document.get("readinessFilter") or "ALL"
    lines = [
        f"# {CAPA_EVIDENCE_ARCHIVE_WATERMARK}",
        "",
        "## 归档元数据",
        "- isSynthetic: true",
        "- readOnly: true",
        "- autoCloseDisabled: true",
        "- autoInferenceDisabled: true",
        "- siteScoringDisabled: true",
        "- humanDecisionRetained: true",
        f"- exportedAt: {exported_at}",
        f"- generatedAt: {document.get('generatedAt')}",
        f"- studyFilter: {document.get('studyFilter')}",
        f"- readinessFilter: {readiness}",
        "",
        "## 汇总计数",
        f"- openRiskCount: {totals['openRiskCount']}",
        f"- readyForHumanCloseCount: {totals['readyForHumanCloseCount']}",
        f"- missingRootCauseCount: {totals['missingRootCauseCount']}",
        f"- missingOwnerCapaCount: {totals['missingOwnerCapaCount']}",
        f"- missingEffectivenessCount: {totals['missingEffectivenessCount']}",
        f"- multiGapCount: {totals['multiGapCount']}",
        f"- linkedActionCount: {totals['linkedActionCount']}",
        f"- linkedTaskCount: {totals['linkedTaskCount']}",
        f"- matchedCount: {document['matchedCount']}",
        "",
        "## 就绪分类",
    ]
    for row in document["categories"]:
        risk_ids = ", ".join(row["riskIds"])
        lines.append(
            "- category: "
            f"code={row['code']} · "
            f"label={row['label']} · "
            f"riskCount={row['riskCount']} · "
            f"riskIds={risk_ids}"
        )
    lines.extend(["", "## 闭环待办清单"])
    items = document["items"]
    if not items:
        lines.append("- itemCount: 0")
    for item in items:
        capa_ids = ", ".join(action["id"] for action in item["actions"]) or "none"
        task_ids = ", ".join(task["taskId"] for task in item["tasks"]) or "none"
        missing = ", ".join(item["missingCloseFields"]) or "none"
        codes = ", ".join(item["readinessCodes"])
        lines.extend([
            f"### {item['riskId']}",
            f"- riskId: {item['riskId']}",
            f"- studyId: {item['studyId']}",
            f"- siteId: {markdown_scalar(item['siteId'])}",
            f"- status: {markdown_scalar(item['status'])}",
            f"- title: {markdown_scalar(item['title'])}",
            f"- missingCloseFields: {missing}",
            f"- readinessCodes: {codes}",
            f"- capaIds: {capa_ids}",
            f"- taskIds: {task_ids}",
            "- humanCloseRequired: true",
        ])
    lines.extend([
        "",
        "## 人工决定",
        "- decision: 关闭、根因与责任分派保留人工决定。本清单只读，不自动关闭，不自动补根因，不对中心打分。",
        "",
    ])
    return "\n".join(lines)

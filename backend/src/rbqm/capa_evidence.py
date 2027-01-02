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
    ("evidence_complete", "三项闭环证据齐备", "rootCause、assignee、effectivenessNote 均已录入。这不表示当前状态允许关闭。"),
    ("close_allowed", "当前状态允许人工关闭", "关闭字段已齐，且当前状态按既有门禁可以进入 Closed。仍须人工决定。"),
    ("missing_root_cause", "缺人工根因", "关闭门禁要求的 rootCause 未录入。"),
    ("missing_owner_capa", "缺责任人/CAPA", "关闭门禁要求的 assignee 未录入。"),
    ("missing_effectiveness", "缺有效性验证", "关闭门禁要求的 effectivenessNote 未录入。"),
)
READINESS_CODES = frozenset(code for code, _label, _detail in READINESS_CATALOG)
GAP_READINESS_CODES = frozenset({
    "missing_root_cause",
    "missing_owner_capa",
    "missing_effectiveness",
})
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
    "studyId",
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
    "studyId",
    "siteId",
    "siteName",
    "assignee",
    "category",
    "status",
    "priority",
    "createdAt",
    "dueDate",
)

AssessClose = Callable[[dict[str, Any], dict[str, Any]], tuple[list[str], bool]]


def parse_readiness_filters(readiness_filter: str | None) -> list[str]:
    """Accept one literal status or a catalog-ordered intersection of gaps."""
    if readiness_filter is None:
        return []
    if not isinstance(readiness_filter, str) or readiness_filter == "":
        raise RbqmError(
            422,
            "INVALID_READINESS_FILTER",
            "readiness 仅支持字面量就绪枚举，未知筛选已拒绝。",
        )
    parts = readiness_filter.split(",")
    if any(part == "" or part not in READINESS_CODES for part in parts):
        raise RbqmError(
            422,
            "INVALID_READINESS_FILTER",
            "readiness 仅支持字面量就绪枚举，未知筛选已拒绝。",
        )
    if len(parts) != len(set(parts)):
        raise RbqmError(
            422,
            "DUPLICATE_READINESS",
            "CAPA 闭环证据不支持重复传入同一 readiness 条件，请求已拒绝。",
        )
    if len(parts) > 1 and not set(parts).issubset(GAP_READINESS_CODES):
        raise RbqmError(
            422,
            "INVALID_READINESS_FILTER",
            "多选仅支持客观 CAPA 证据缺口，非缺口就绪状态只能单选。",
        )
    selected = set(parts)
    return [code for code, _label, _detail in READINESS_CATALOG if code in selected]


def encode_readiness_filter(codes: list[str]) -> str | None:
    ordered = parse_readiness_filters(",".join(codes) if codes else None)
    if not ordered:
        return None
    if len(ordered) == 1:
        return ordered[0]
    return ",".join(ordered)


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


def readiness_codes_for_close(missing: list[str], close_allowed: bool) -> list[str]:
    """Map the shared close gate onto board categories.

    Empty missing fields mean the three evidence values are present. close_allowed
    is true only when closed_transition_block would accept Closed. A complete
    record that is not yet Effectiveness_Check stays evidence_complete and is
    not counted as currently closable. Gap categories can overlap.
    """
    if not missing:
        codes = ["evidence_complete"]
        if close_allowed:
            codes.append("close_allowed")
        return codes
    return [_FIELD_TO_CODE[key] for key in CLOSE_FIELDS if key in missing and key in _FIELD_TO_CODE]


def _attributed(value: object) -> str | None:
    if isinstance(value, str) and value.strip():
        return value
    return None


def _link_consistent(risk: dict[str, Any], record: dict[str, Any], *, reverse_key: str) -> bool:
    """Keep a CAPA or task only when study, site, and reverse id do not conflict."""
    reverse = _attributed(record.get(reverse_key))
    if reverse is not None and reverse != risk.get("id"):
        return False
    study_id = record.get("studyId")
    if study_id is not None and (not is_synthetic_id(study_id) or study_id != risk.get("studyId")):
        return False
    site_id = record.get("siteId")
    if site_id is not None:
        if not is_synthetic_id(site_id):
            return False
        risk_site = risk.get("siteId")
        if risk_site is not None and site_id != risk_site:
            return False
    return True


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
        action_id = action.get("id")
        reverse = _attributed(action.get("riskId"))
        pointed = _attributed(capa_id) is not None and action_id == capa_id
        matched = (reverse is not None and reverse == risk_id) or pointed
        if not matched or not isinstance(action_id, str) or action_id in seen:
            continue
        if not _link_consistent(risk, action, reverse_key="riskId"):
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
        current_id = task.get("taskId")
        reverse = _attributed(task.get("relatedAlertId"))
        pointed = _attributed(task_id) is not None and current_id == task_id
        matched = (reverse is not None and reverse == risk_id) or pointed
        if not matched or not isinstance(current_id, str) or current_id in seen:
            continue
        if not _link_consistent(risk, task, reverse_key="relatedAlertId"):
            continue
        seen.add(current_id)
        linked.append(_copy_fields(task, _TASK_KEYS))
    linked.sort(key=lambda item: item["taskId"])
    return linked


def _open_item(
    risk: dict[str, Any],
    actions: list[dict[str, Any]],
    tasks: list[dict[str, Any]],
    assess_close: AssessClose,
) -> dict[str, Any]:
    missing, close_allowed = assess_close(risk, {})
    missing = list(missing)
    codes = readiness_codes_for_close(missing, close_allowed)
    labels = [label for code, label, _detail in READINESS_CATALOG if code in codes]
    return {
        "riskId": risk.get("id"),
        "exceedanceCount": deepcopy(risk.get("exceedanceCount")),
        "generatedAt": deepcopy(risk.get("generatedAt")),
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
        "evidenceComplete": not missing,
        "closeAllowed": close_allowed,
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
    assess_close: AssessClose,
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
    selected_readiness = parse_readiness_filters(readiness_filter)
    encoded_readiness = encode_readiness_filter(selected_readiness)

    scoped: list[dict[str, Any]] = []
    for risk in risks:
        if not isinstance(risk, dict) or not is_synthetic_record(risk):
            continue
        if risk.get("status") == "Closed":
            continue
        if selected is not None and risk.get("studyId") != selected:
            continue
        scoped.append(
            _open_item(risk, actions, tasks, assess_close),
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
    if selected_readiness:
        visible = [
            item for item in scoped
            if all(code in item["readinessCodes"] for code in selected_readiness)
        ]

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
        "readinessFilter": encoded_readiness,
        "availableStudies": available,
        "generatedAt": _generated_at(risks),
        "totals": {
            "openRiskCount": len(scoped),
            "evidenceCompleteCount": len(buckets["evidence_complete"]),
            "closeAllowedCount": len(buckets["close_allowed"]),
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


_RISK_MARKDOWN_KEYS = (
    "riskId",
    "exceedanceCount",
    "generatedAt",
    "studyId",
    "siteId",
    "scope",
    "title",
    "status",
    "metric",
    "metricValue",
    "rootCause",
    "assignee",
    "effectivenessNote",
    "taskId",
    "capaId",
    "missingCloseFields",
    "readinessCodes",
    "readinessLabels",
    "evidenceComplete",
    "closeAllowed",
    "humanCloseRequired",
)


def format_markdown_field(value: object) -> str:
    """Render one public JSON value without adding or dropping it."""
    if isinstance(value, list):
        if not value:
            return "[]"
        return ", ".join(markdown_scalar(item) for item in value)
    return markdown_scalar(value)


def _labeled_fields(record: dict[str, Any], keys: tuple[str, ...]) -> str:
    return " · ".join(f"{key}={format_markdown_field(record.get(key))}" for key in keys)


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
        f"- evidenceCompleteCount: {totals['evidenceCompleteCount']}",
        f"- closeAllowedCount: {totals['closeAllowedCount']}",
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
            f"detail={format_markdown_field(row.get('detail'))} · "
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
        lines.append(f"### {item['riskId']}")
        for key in _RISK_MARKDOWN_KEYS:
            lines.append(f"- {key}: {format_markdown_field(item.get(key))}")
        lines.extend([
            f"- capaIds: {capa_ids}",
            f"- taskIds: {task_ids}",
        ])
        if item["actions"]:
            for action in item["actions"]:
                lines.append(f"- action: {_labeled_fields(action, _ACTION_KEYS)}")
        else:
            lines.append("- actionCount: 0")
        if item["tasks"]:
            for task in item["tasks"]:
                lines.append(f"- task: {_labeled_fields(task, _TASK_KEYS)}")
        else:
            lines.append("- taskCount: 0")
    lines.extend([
        "",
        "## 人工决定",
        "- decision: 关闭、根因与责任分派保留人工决定。本清单只读，不自动关闭，不自动补根因，不对中心打分。",
        "",
    ])
    return "\n".join(lines)

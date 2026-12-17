"""Read-only archive for one already-approved synthetic CtQ monitoring plan.

The document is built from deep-copied plan records. It does not approve a
draft, move the active pointer, or write either threshold store.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from typing import Any

from src.ctq.extractor import DISCLAIMER
from src.ctq.service import PlanError, archive_target_kind, read_archive_context

CTQ_PLAN_ARCHIVE_WATERMARK = (
    "完全合成 CtQ 监测计划归档（SYN-* 演示数据，非真实临床或患者记录，只读不写回监测计划或 RBQM 阈值）"
)
SYN_ARTIFACT = "SYN-*"
_ARCHIVE_QUERY_KEYS = frozenset({"format", "studyCode"})
_ARCHIVE_FORMATS = frozenset({"json", "markdown"})
_APPROVED_STATUSES = frozenset({"approved", "superseded", "rolled_back"})
_EVENT_KEYS = (
    "eventId",
    "type",
    "at",
    "operator",
    "studyCode",
    "draftId",
    "versionId",
    "previousVersionId",
    "fromVersionId",
    "toVersionId",
    "activeVersionId",
    "reason",
    "sourceHash",
)
_FILENAME_SAFE = re.compile(r"[^A-Za-z0-9._-]")


def utc_export_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def is_synthetic_study_code(value: object) -> bool:
    return (
        isinstance(value, str)
        and value != ""
        and value == value.strip()
        and not any(ch.isspace() for ch in value)
        and "," not in value
        and "%" not in value
        and "+" not in value
        and value.startswith("SYN-")
        and bool(value[4:])
    )


def parse_archive_query(raw_query: str) -> tuple[str, str | None]:
    """Accept only unencoded literal format and studyCode values.

    Starlette decodes ``request.query_params`` before the handler runs, so
    this parser reads the raw query string and rejects percent-encoding.
    """
    if raw_query == "":
        return "json", None
    segments = raw_query.split("&")
    if any(not segment or "=" not in segment for segment in segments):
        raise PlanError(422, "INVALID_CTQ_ARCHIVE_QUERY", "监测计划归档查询参数格式非法，已拒绝请求。")
    seen: dict[str, str] = {}
    for segment in segments:
        key, value = segment.split("=", 1)
        if "%" in key or "+" in key or key not in _ARCHIVE_QUERY_KEYS:
            raise PlanError(
                422,
                "UNKNOWN_QUERY_PARAM",
                "监测计划归档仅支持可选单值 format 与可选单值 studyCode，未知查询参数已拒绝。",
            )
        if key in seen:
            if key == "format":
                raise PlanError(422, "DUPLICATE_FORMAT", "不支持重复传入多个 format 参数，请求已拒绝。")
            raise PlanError(422, "DUPLICATE_QUERY_PARAM", "不支持重复传入多个 studyCode 参数，请求已拒绝。")
        if key == "format" and value not in _ARCHIVE_FORMATS:
            raise PlanError(
                422,
                "INVALID_EXPORT_FORMAT",
                "format 仅支持字面量 json 或 markdown，非法参数已拒绝。",
            )
        if key == "studyCode" and (not is_synthetic_study_code(value) or "%" in value or "+" in value):
            raise PlanError(
                422,
                "NON_SYNTHETIC_STUDY",
                "仅允许归档 SYN-* 完全合成研究的已批准监测计划，非合成或格式非法研究号已拒绝。",
            )
        seen[key] = value
    return seen.get("format", "json"), seen.get("studyCode")


def dirty_version_id(version_id: object) -> bool:
    return (
        not isinstance(version_id, str)
        or version_id == ""
        or version_id != version_id.strip()
        or any(char.isspace() for char in version_id)
        or any(token in version_id for token in ("/", "%", "+", "?", "&", "#"))
    )


def build_ctq_archive(version_id: str, study_code: str | None) -> dict[str, Any]:
    if dirty_version_id(version_id):
        raise PlanError(422, "INVALID_VERSION_ID", "监测计划归档版本号含空白或编码，已拒绝请求。")
    kind = archive_target_kind(version_id)
    if kind == "draft":
        raise PlanError(422, "DRAFT_NOT_EXPORTABLE", "未批准草稿不能归档导出，已拒绝请求。")
    if kind != "version":
        raise PlanError(422, "VERSION_NOT_FOUND", "不存在的监测计划版本不能归档导出，已拒绝请求。")
    context = read_archive_context(version_id)
    if context is None:
        raise PlanError(422, "VERSION_NOT_FOUND", "不存在的监测计划版本不能归档导出，已拒绝请求。")
    version = context["version"]
    if version.get("approvalStatus") != "approved" or version.get("status") not in _APPROVED_STATUSES:
        raise PlanError(422, "NOT_APPROVED", "只有已批准的监测计划版本可以归档导出，已拒绝请求。")
    stored_study = version.get("studyCode")
    if not is_synthetic_study_code(stored_study):
        raise PlanError(
            422,
            "NON_SYNTHETIC_STUDY",
            "仅允许归档 SYN-* 完全合成研究的已批准监测计划，非合成或格式非法研究号已拒绝。",
        )
    if study_code is not None and study_code != stored_study:
        raise PlanError(422, "STUDY_MISMATCH", "归档请求的研究编号与该已批准版本不一致，已拒绝请求。")
    if context.get("draft") is None:
        raise PlanError(
            422,
            "ARCHIVE_SOURCE_DRAFT_MISSING",
            "该已批准版本缺少来源草稿，无法呈现采纳与驳回轨迹，已拒绝请求。",
        )
    document = _document(context, utc_export_stamp())
    document["markdown"] = render_ctq_archive_markdown(document)
    return document


def render_ctq_archive_markdown(document: dict[str, Any]) -> str:
    """Deterministic Markdown twin of one archive document, ignoring its own markdown field."""
    lines = [
        f"# {CTQ_PLAN_ARCHIVE_WATERMARK}",
        "",
        "## 归档元数据",
        _md_line("isSynthetic", document.get("isSynthetic")),
        _md_line("synArtifact", document.get("synArtifact")),
        _md_line("dataSourceMode", document.get("dataSourceMode")),
        _md_line("readOnly", document.get("readOnly")),
        _md_line("writesBack", document.get("writesBack")),
        _md_line("fallbackActive", document.get("fallbackActive")),
        _md_line("exportedAt", document.get("exportedAt")),
        _md_line("versionId", document.get("versionId")),
        _md_line("lineageRole", document.get("lineageRole")),
        _md_line("status", document.get("status")),
        _md_line("approvalStatus", document.get("approvalStatus")),
        _md_line("studyCode", document.get("studyCode")),
        _md_line("studyTitle", document.get("studyTitle")),
        _md_line("approvedBy", document.get("approvedBy")),
        _md_line("approvedAt", document.get("approvedAt")),
        _md_line("previousVersionId", document.get("previousVersionId")),
        _md_line("activeVersionId", document.get("activeVersionId")),
        _md_line("sourceDraftId", document.get("sourceDraftId")),
        _md_line("sourceHash", document.get("sourceHash")),
        "",
        "## 版本谱系",
    ]
    lineage = document.get("lineage") or []
    if lineage:
        for item in lineage:
            lines.append(
                "- lineage: "
                f"{_scalar(item.get('versionId'))} · "
                f"{_scalar(item.get('lineageRole'))} · "
                f"{_scalar(item.get('status'))} · "
                f"{_scalar(item.get('approvedBy'))} · "
                f"{_scalar(item.get('approvedAt'))}"
            )
    else:
        lines.append("- lineageCount: 0")
    lines.extend(["", "## 候选采纳与驳回"])
    decisions = document.get("decisions") or []
    if decisions:
        for item in decisions:
            lines.append(
                "- decision: "
                f"{_scalar(item.get('candidateId'))} · "
                f"{_scalar(item.get('decision'))} · "
                f"{_scalar(item.get('decisionLabel'))} · "
                f"unit {_scalar(item.get('unit'))} · "
                f"warning {_scalar(item.get('warningThreshold'))} · "
                f"action {_scalar(item.get('actionThreshold'))} · "
                f"appliesToSdPreset {_scalar(item.get('appliesToSdPreset'))} · "
                f"{_scalar(item.get('sdPresetLabel'))}"
            )
    else:
        lines.append("- decisionCount: 0")
    lines.extend(["", "## 审批事件轨迹"])
    events = document.get("approvalEvents") or []
    if events:
        for event in events:
            lines.append(_event_markdown(event))
    else:
        lines.append("- eventCount: 0")
    return "\n".join(lines) + "\n"


def safe_archive_token(value: str) -> str:
    return _FILENAME_SAFE.sub("_", value)


def _document(context: dict[str, Any], exported_at: str) -> dict[str, Any]:
    version = context["version"]
    version_id = version["versionId"]
    lineage = [_lineage_row(item) for item in context["lineage"] if _keeps_lineage(item)]
    decisions = _decisions(version, context["draft"])
    events = [_event_row(event) for event in context["events"]]
    role = _lineage_role(version.get("status"))
    filename = f"ctq-plan-{safe_archive_token(str(version_id))}.json"
    return {
        "ok": True,
        "isSynthetic": True,
        "synArtifact": SYN_ARTIFACT,
        "dataSourceMode": "synthetic",
        "readOnly": True,
        "writesBack": False,
        "fallbackActive": False,
        "watermark": CTQ_PLAN_ARCHIVE_WATERMARK,
        "disclaimer": DISCLAIMER,
        "format": "json",
        "filename": filename,
        "contentType": "application/json; charset=utf-8",
        "exportedAt": exported_at,
        "versionId": version_id,
        "lineageRole": role,
        "status": version.get("status"),
        "approvalStatus": version.get("approvalStatus"),
        "studyCode": version.get("studyCode"),
        "studyTitle": version.get("studyTitle"),
        "approvedBy": version.get("approvedBy"),
        "approvedAt": version.get("approvedAt"),
        "previousVersionId": version.get("previousVersionId"),
        "activeVersionId": context.get("activeVersionId"),
        "sourceDraftId": version.get("sourceDraftId"),
        "sourceHash": version.get("sourceHash"),
        "lineage": lineage,
        "decisions": decisions,
        "approvalEvents": events,
    }


def _keeps_lineage(version: dict[str, Any]) -> bool:
    return version.get("approvalStatus") == "approved" and version.get("status") in _APPROVED_STATUSES


def _lineage_role(status: object) -> str:
    return "current" if status == "approved" else "historical"


def _lineage_row(version: dict[str, Any]) -> dict[str, Any]:
    return {
        "versionId": version.get("versionId"),
        "status": version.get("status"),
        "lineageRole": _lineage_role(version.get("status")),
        "approvalStatus": version.get("approvalStatus"),
        "approvedBy": version.get("approvedBy"),
        "approvedAt": version.get("approvedAt"),
        "previousVersionId": version.get("previousVersionId"),
    }


def _sd_preset_ids(version: dict[str, Any]) -> set[str]:
    preset_ids: set[str] = set()
    for item in version.get("legacyThresholdMap") or []:
        if item.get("source") == "approved_kri" and item.get("unit") == "SD":
            candidate_id = item.get("candidateId")
            if isinstance(candidate_id, str):
                preset_ids.add(candidate_id)
    return preset_ids


_DECISION_LABELS = {
    "adopted": "采纳",
    "rejected": "驳回",
    "undecided": "未决定",
    "unrecorded": "未记录",
}


def _recorded_decisions(version: dict[str, Any]) -> dict[str, str] | None:
    records = version.get("candidateDecisions")
    if not isinstance(records, list):
        return None
    recorded: dict[str, str] = {}
    for item in records:
        if not isinstance(item, dict):
            continue
        candidate_id = item.get("candidateId")
        decision = item.get("decision")
        if isinstance(candidate_id, str) and decision in ("adopted", "rejected"):
            recorded[candidate_id] = decision
    return recorded


def _decision_status(candidate_id: str, rule: dict[str, Any] | None, recorded: dict[str, str] | None) -> tuple[str, dict[str, Any] | None]:
    if recorded is None:
        if rule is not None:
            return "adopted", rule
        return "unrecorded", None
    status = recorded.get(candidate_id)
    if status == "rejected":
        return "rejected", None
    if status == "adopted" and rule is not None:
        return "adopted", rule
    if rule is not None:
        return "adopted", rule
    if status is None:
        return "undecided", None
    return "unrecorded", None


def _decision_row(
    candidate_id: str,
    status: str,
    adopted: dict[str, Any] | None,
    source: dict[str, Any],
    preset: bool,
) -> dict[str, Any]:
    applies = bool(status == "adopted" and preset)
    unit = adopted.get("unit") if adopted is not None else source.get("unit")
    shown = adopted if adopted is not None else source
    return {
        "candidateId": candidate_id,
        "decision": status,
        "decisionLabel": _DECISION_LABELS[status],
        "kind": shown.get("kind"),
        "title": shown.get("title"),
        "unit": unit,
        "warningThreshold": None if adopted is None else adopted.get("warningThreshold"),
        "actionThreshold": None if adopted is None else adopted.get("actionThreshold"),
        "monitoringMethod": None if adopted is None else adopted.get("monitoringMethod"),
        "appliesToSdPreset": applies,
        "sdPresetLabel": "写入 SD 预设" if applies else "不写入 SD 预设",
        "quote": shown.get("quote"),
        "line": shown.get("line"),
        "rbmCategoryId": shown.get("rbmCategoryId"),
    }


def _decisions(version: dict[str, Any], draft: dict[str, Any]) -> list[dict[str, Any]]:
    rules = {rule.get("candidateId"): rule for rule in version.get("rules") or []}
    preset_ids = _sd_preset_ids(version)
    recorded = _recorded_decisions(version)
    rows: list[dict[str, Any]] = []
    seen: set[str] = set()
    for candidate in draft.get("candidates") or []:
        candidate_id = candidate.get("id")
        if not isinstance(candidate_id, str):
            continue
        seen.add(candidate_id)
        status, adopted = _decision_status(candidate_id, rules.get(candidate_id), recorded)
        rows.append(_decision_row(candidate_id, status, adopted, candidate, candidate_id in preset_ids))
    for candidate_id, rule in rules.items():
        if not isinstance(candidate_id, str) or candidate_id in seen:
            continue
        status, adopted = _decision_status(candidate_id, rule, recorded)
        rows.append(_decision_row(candidate_id, status, adopted, rule, candidate_id in preset_ids))
    return rows


def _event_row(event: dict[str, Any]) -> dict[str, Any]:
    return {key: event.get(key) for key in _EVENT_KEYS}


def _event_markdown(event: dict[str, Any]) -> str:
    fields = " · ".join(f"{key} {_scalar(event.get(key))}" for key in _EVENT_KEYS if key not in {"eventId", "type", "at", "operator"})
    return (
        "- event: "
        f"{_scalar(event.get('eventId'))} · "
        f"{_scalar(event.get('type'))} · "
        f"{_scalar(event.get('at'))} · "
        f"{_scalar(event.get('operator'))} · "
        f"{fields}"
    )


def _scalar(value: object) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return "null"
    if isinstance(value, int) and not isinstance(value, bool):
        return str(value)
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, str):
        return value.replace("\r", " ").replace("\n", " ")
    return json.dumps(value, ensure_ascii=False)


def _md_line(key: str, value: object) -> str:
    return f"- {key}: {_scalar(value)}"

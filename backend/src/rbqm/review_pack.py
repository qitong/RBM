"""Read-only review of one synthetic risk or one study candidate.

The limits are copied from the RBQM threshold version that record is already
bound to. This module does not read the CtQ plan store, does not confirm a
candidate, and does not re-judge the metric.
"""

from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
from typing import Any

from src.rbqm.bound_threshold import UNTRACEABLE, resolve_bound_threshold

UNCONFIRMED = "未确认"
PENDING = "待确认"
CONFIRMED = "已确认"
SYNTHETIC_REVIEW_WATERMARK = (
    "完全合成数据只读复盘包（SYN-*）· 仅供 RBQM 方法学演示与复盘归档，非临床或监管系统记录"
)


def is_synthetic_id(value: object) -> bool:
    return isinstance(value, str) and value.startswith("SYN-") and bool(value[4:].strip())


def is_synthetic_record(record: dict[str, Any]) -> bool:
    study_id = record.get("studyId")
    site_id = record.get("siteId")
    if not is_synthetic_id(study_id):
        return False
    if site_id is not None and not is_synthetic_id(site_id):
        return False
    return True


def _count(value: object) -> int | None:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def has_reading(record: dict[str, Any], candidate: dict[str, Any] | None, subject_kind: str) -> bool:
    """A review can open only when this record already stored both fields."""
    source = candidate if subject_kind == "candidate" and candidate is not None else record
    return _count(source.get("exceedanceCount")) is not None and isinstance(source.get("generatedAt"), str) and bool(source.get("generatedAt"))


def _binding_subject(record: dict[str, Any]) -> dict[str, Any]:
    scope = record.get("scope")
    if scope == "study_candidate":
        scope = "site_kri"
    return {
        "configVersion": record.get("configVersion"),
        "studyId": record.get("studyId"),
        "metric": record.get("metric"),
        "scope": scope,
    }


def _status_label(candidate: dict[str, Any] | None) -> str:
    if candidate and candidate.get("status") == "pending_confirmation":
        return PENDING
    if candidate and candidate.get("status") == "confirmed":
        return CONFIRMED
    return UNCONFIRMED


def _decision(candidate: dict[str, Any] | None) -> str:
    if candidate and candidate.get("status") == "confirmed":
        name = candidate.get("confirmedBy")
        if isinstance(name, str) and name.strip():
            return name.strip()
    return UNCONFIRMED


def _generated_at(record: dict[str, Any], candidate: dict[str, Any] | None) -> str | None:
    source = candidate if candidate is not None else record
    value = source.get("generatedAt")
    if isinstance(value, str) and value:
        return value
    return None


def _candidate_id(record: dict[str, Any], subject_kind: str) -> str | None:
    explicit = record.get("candidateId")
    if isinstance(explicit, str) and explicit:
        return explicit
    if subject_kind == "candidate" and isinstance(record.get("id"), str):
        return record["id"]
    return None


def build_review(
    record: dict[str, Any],
    versions: list[dict[str, Any]],
    *,
    candidate: dict[str, Any] | None,
    risks: list[dict[str, Any]],
    subject_kind: str,
    events: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Copy the bound historical version. A miss stays untraceable.

    Numbers stored on the candidate, a newer RBQM version, or any other
    store are not substitutes for the bound version.
    """
    count_source = candidate if candidate is not None else record
    payload: dict[str, Any] = {
        "subjectId": record.get("id"),
        "subjectKind": subject_kind,
        "studyId": record.get("studyId") if isinstance(record.get("studyId"), str) else None,
        "candidateId": _candidate_id(record, subject_kind),
        "readOnly": True,
        "exceedanceCount": _count(count_source.get("exceedanceCount")),
        "candidateStatus": _status_label(candidate if subject_kind == "candidate" else None),
        "humanDecision": _decision(candidate if subject_kind == "candidate" else None),
        "generatedAt": _generated_at(record, candidate if subject_kind == "candidate" else None),
        "studyQtlIds": [
            item["id"]
            for item in risks
            if item.get("scope") == "study_qtl" and item.get("studyId") == record.get("studyId")
        ],
    }
    study_id = record.get("studyId")
    bound = (
        resolve_bound_threshold(_binding_subject(record), versions)
        if isinstance(study_id, str) and study_id.startswith("SYN-")
        else {"traceable": False}
    )
    if not bound.get("traceable"):
        payload["traceable"] = False
        payload["label"] = UNTRACEABLE
    else:
        payload["traceable"] = True
        for key in ("configVersion", "unit", "warningThreshold", "actionThreshold"):
            payload[key] = bound[key]
        if bound.get("thresholdId"):
            payload["thresholdId"] = bound["thresholdId"]

    observations = (
        [
            {"value": item.get("value"), "observedAt": item.get("observedAt")}
            for item in record.get("exceedanceObservations", [])
            if isinstance(item, dict)
        ]
        if subject_kind == "candidate" and isinstance(record.get("exceedanceObservations"), list)
        else []
    )
    candidate_id = _candidate_id(record, subject_kind)
    audit_trail = []
    for event in events or []:
        if subject_kind == "risk":
            matched = event.get("riskId") == record.get("id")
        else:
            after = event.get("after")
            matched = isinstance(after, dict) and (
                after.get("candidateId") == candidate_id
                or (isinstance(after.get("created"), list) and candidate_id in after["created"])
            )
        if matched:
            audit_trail.append({
                "id": event.get("eventId"),
                "eventType": event.get("type"),
                "actor": event.get("actorName"),
                "timestamp": event.get("at"),
                "fromStatus": event.get("fromStatus"),
                "toStatus": event.get("toStatus"),
                "note": event.get("note"),
            })

    assessment = {}
    gaps = []
    if not payload["traceable"]:
        gaps.append({"code": "HISTORICAL_THRESHOLD_UNTRACEABLE", "label": "历史阈值无法溯源", "detail": "绑定版本或研究号无法溯源。"})
    for key, label, code in (
        ("rootCause", "根因", "ROOT_CAUSE_MISSING"),
        ("actionSummary", "处置摘要", "ACTION_SUMMARY_MISSING"),
        ("effectivenessNote", "有效性验证说明", "EFFECTIVENESS_NOTE_MISSING"),
    ):
        value = record.get(key) if subject_kind == "risk" else None
        entered = isinstance(value, str) and bool(value.strip())
        assessment[key] = {
            "entered": entered,
            "value": value if entered else None,
            "displayText": f"人工录入研判：{value}" if entered else "未录入（证据缺口）",
        }
        if not entered:
            gaps.append({"code": code, "label": f"{label}未录入（证据缺口）", "detail": f"{label}未录入（证据缺口）。"})
    if not audit_trail:
        gaps.append({"code": "AUDIT_TRAIL_MISSING", "label": "关联审计留痕未录入（证据缺口）", "detail": "当前主体的关联审计留痕未录入（证据缺口）。"})
    if subject_kind == "candidate" and not observations:
        gaps.append({"code": "CANDIDATE_OBSERVATIONS_MISSING", "label": "候选观测明细未录入（证据缺口）", "detail": "候选越界观测明细未录入（证据缺口）。"})

    trigger_fact: dict[str, Any] = {
        "metric": record.get("metric"),
        "metricValue": record.get("metricValue") if subject_kind == "risk" else None,
        "level": record.get("level"),
        "scope": record.get("scope"),
        "siteId": record.get("siteId"),
        "observations": observations,
        "configVersion": bound.get("configVersion") if payload["traceable"] else None,
        "unit": bound.get("unit") if payload["traceable"] else None,
        "warningThreshold": bound.get("warningThreshold") if payload["traceable"] else None,
        "actionThreshold": bound.get("actionThreshold") if payload["traceable"] else None,
        "thresholdId": bound.get("thresholdId") if payload["traceable"] else None,
    }
    payload["rcaEvidence"] = {
        "autoInferenceDisabled": True,
        "disclaimer": "不含自动根因推断，规则触发不等同于已证实根因",
        "triggerFact": trigger_fact,
        "auditTrail": audit_trail,
        "humanAssessment": {"sourceLabel": "人工录入研判", **assessment},
        "evidenceGaps": gaps,
    }
    return payload


def summarize_review(review: dict[str, Any]) -> dict[str, Any]:
    """Project one already-built review into a read-only filter summary row."""
    fact = review["rcaEvidence"]["triggerFact"]
    gaps = [dict(gap) for gap in review["rcaEvidence"]["evidenceGaps"]]
    summary: dict[str, Any] = {
        "subjectId": review["subjectId"],
        "subjectKind": review["subjectKind"],
        "studyId": review["studyId"],
        "candidateId": review["candidateId"],
        "siteId": fact["siteId"],
        "metric": fact["metric"],
        "level": fact["level"],
        "exceedanceCount": review["exceedanceCount"],
        "traceable": review["traceable"],
        "candidateStatus": review["candidateStatus"],
        "humanDecision": review["humanDecision"],
        "generatedAt": review["generatedAt"],
        "hasEvidenceGap": len(gaps) > 0,
        "evidenceGapCount": len(gaps),
        "evidenceGapCodes": [gap["code"] for gap in gaps],
        "evidenceGaps": gaps,
        "isSynthetic": True,
        "readOnly": True,
        "autoInferenceDisabled": True,
    }
    if review["traceable"]:
        for key in ("configVersion", "unit", "warningThreshold", "actionThreshold"):
            summary[key] = review[key]
        if "thresholdId" in review:
            summary["thresholdId"] = review["thresholdId"]
    else:
        summary["label"] = review["label"]
    return summary


def build_review_export(review: dict[str, Any], *, exported_at: str | None = None) -> dict[str, Any]:
    """Build a standalone read-only synthetic review export package from build_review."""
    timestamp = exported_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return {
        "isSynthetic": True,
        "dataSourceMode": "synthetic",
        "syntheticWatermark": SYNTHETIC_REVIEW_WATERMARK,
        "exportedAt": timestamp,
        "readOnly": True,
        "autoInferenceDisabled": True,
        **deepcopy(review),
    }

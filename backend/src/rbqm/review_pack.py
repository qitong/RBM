"""Read-only review of one synthetic risk or one study candidate.

The limits are copied from the RBQM threshold version that record is already
bound to. This module does not read the CtQ plan store, does not confirm a
candidate, and does not re-judge the metric.
"""

from __future__ import annotations

import json
from copy import deepcopy
from datetime import datetime, timezone
from typing import Any

from src.rbqm.bound_threshold import UNTRACEABLE, resolve_bound_threshold

UNCONFIRMED = "未确认"
PENDING = "待确认"
CONFIRMED = "已确认"
REVIEW_CANDIDATE_STATUSES: tuple[str, ...] = ("pending_confirmation",)
SYNTHETIC_REVIEW_WATERMARK = (
    "完全合成数据只读复盘包（SYN-*）· 仅供 RBQM 方法学演示与复盘归档，非临床或监管系统记录"
)
REVIEW_SUMMARY_WATERMARK = (
    "完全合成复盘汇总演示 · 不含自动根因推断或中心质量评分排名 · 只读不写回任何阈值或状态"
)
UNOPENABLE_REASON_CODE = "REVIEW_NOT_OPENABLE"
UNOPENABLE_REASON_LABEL = "没有记下越界次数和生成时间，不能打开复盘。"
SINGLE_REVIEW_ARCHIVE_WATERMARK = (
    "完全合成监查复盘归档摘要（SYN-* 演示数据，非真实临床或患者记录，不含自动根因推断或中心质量评分排名）"
)
SUMMARY_ARCHIVE_WATERMARK = (
    "完全合成复盘汇总与未闭环 RCA 证据缺口清单（SYN-* 演示数据，非真实临床或患者记录，不含自动根因推断或中心质量评分排名）"
)

EVIDENCE_GAP_CATALOG: tuple[tuple[str, str, str], ...] = (
    ("HISTORICAL_THRESHOLD_UNTRACEABLE", "历史阈值无法溯源", "绑定版本或研究号无法溯源。"),
    ("ROOT_CAUSE_MISSING", "根因未录入（证据缺口）", "根因未录入（证据缺口）。"),
    ("ACTION_SUMMARY_MISSING", "处置摘要未录入（证据缺口）", "处置摘要未录入（证据缺口）。"),
    ("EFFECTIVENESS_NOTE_MISSING", "有效性验证说明未录入（证据缺口）", "有效性验证说明未录入（证据缺口）。"),
    ("AUDIT_TRAIL_MISSING", "关联审计留痕未录入（证据缺口）", "当前主体的关联审计留痕未录入（证据缺口）。"),
    ("CANDIDATE_OBSERVATIONS_MISSING", "候选观测明细未录入（证据缺口）", "候选越界观测明细未录入（证据缺口）。"),
)
_GAP_BY_CODE: dict[str, dict[str, str]] = {
    code: {"code": code, "label": label, "detail": detail}
    for code, label, detail in EVIDENCE_GAP_CATALOG
}


def is_synthetic_id(value: object) -> bool:
    return (
        isinstance(value, str)
        and value == value.strip()
        and not any(ch.isspace() for ch in value)
        and "," not in value
        and value.startswith("SYN-")
        and bool(value[4:])
    )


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
        gaps.append(dict(_GAP_BY_CODE["HISTORICAL_THRESHOLD_UNTRACEABLE"]))
    for key, code in (
        ("rootCause", "ROOT_CAUSE_MISSING"),
        ("actionSummary", "ACTION_SUMMARY_MISSING"),
        ("effectivenessNote", "EFFECTIVENESS_NOTE_MISSING"),
    ):
        value = record.get(key) if subject_kind == "risk" else None
        entered = isinstance(value, str) and bool(value.strip())
        assessment[key] = {
            "entered": entered,
            "value": value if entered else None,
            "displayText": f"人工录入研判：{value}" if entered else "未录入（证据缺口）",
        }
        if not entered:
            gaps.append(dict(_GAP_BY_CODE[code]))
    if not audit_trail:
        gaps.append(dict(_GAP_BY_CODE["AUDIT_TRAIL_MISSING"]))
    if subject_kind == "candidate" and not observations:
        gaps.append(dict(_GAP_BY_CODE["CANDIDATE_OBSERVATIONS_MISSING"]))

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


def collect_known_synthetic_studies(
    study: dict[str, Any] | None,
    risks: list[dict[str, Any]],
    candidates: list[dict[str, Any]],
) -> list[str]:
    """Return deterministically sorted SYN-* study IDs present in study, risks, or candidates."""
    known: set[str] = set()
    if isinstance(study, dict) and is_synthetic_id(study.get("studyId")):
        known.add(str(study["studyId"]))
    for risk in risks:
        if isinstance(risk, dict) and is_synthetic_record(risk):
            known.add(str(risk["studyId"]))
    for candidate in candidates:
        if (
            isinstance(candidate, dict)
            and candidate.get("status") in REVIEW_CANDIDATE_STATUSES
            and is_synthetic_record(candidate)
        ):
            known.add(str(candidate["studyId"]))
    return sorted(known)


def collect_synthetic_review_entries(
    risks: list[dict[str, Any]],
    candidates: list[dict[str, Any]],
    versions: list[dict[str, Any]],
    events: list[dict[str, Any]] | None,
    *,
    allowed_studies: set[str] | None = None,
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Single read-only source of truth partitioning SYN-* subjects into openable reviews and unopenable items."""
    openable_reviews: list[dict[str, Any]] = []
    unopenable_items: list[dict[str, Any]] = []

    def _collect_one(record: dict[str, Any], candidate: dict[str, Any] | None, subject_kind: str) -> None:
        if not isinstance(record, dict) or not is_synthetic_record(record):
            return
        study_id = str(record["studyId"])
        if allowed_studies is not None and study_id not in allowed_studies:
            return
        if not has_reading(record, candidate, subject_kind):
            unopenable_items.append({
                "subjectId": str(record.get("id") or ""),
                "subjectKind": subject_kind,
                "studyId": study_id,
                "siteId": record.get("siteId") if isinstance(record.get("siteId"), str) else None,
                "scope": record.get("scope") if isinstance(record.get("scope"), str) else None,
                "metric": record.get("metric") if isinstance(record.get("metric"), str) else None,
                "reasonCode": UNOPENABLE_REASON_CODE,
                "reasonLabel": UNOPENABLE_REASON_LABEL,
            })
            return
        openable_reviews.append(
            build_review(
                record,
                versions,
                candidate=candidate,
                risks=risks,
                subject_kind=subject_kind,
                events=events,
            )
        )

    for risk in risks:
        _collect_one(risk, None, "risk")

    for candidate in candidates:
        if not isinstance(candidate, dict) or candidate.get("status") not in REVIEW_CANDIDATE_STATUSES:
            continue
        _collect_one(candidate, candidate, "candidate")

    return openable_reviews, unopenable_items


def markdown_scalar(value: object) -> str:
    """Format one metadata value the same way JSON.stringify would for numbers."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if value is None:
        return "null"
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, str):
        return value.replace("\r", " ").replace("\n", " ")
    return json.dumps(value, ensure_ascii=False)


def _md_line(key: str, value: object) -> str:
    return f"- {key}: {markdown_scalar(value)}"


def render_review_markdown(exported: dict[str, Any]) -> str:
    """Deterministic read-only Markdown archive for one synthetic review export."""
    fact = exported["rcaEvidence"]["triggerFact"]
    assessment = exported["rcaEvidence"]["humanAssessment"]
    gaps = exported["rcaEvidence"]["evidenceGaps"]
    audits = exported["rcaEvidence"]["auditTrail"]
    observations = fact.get("observations") or []
    lines: list[str] = [
        f"# {SINGLE_REVIEW_ARCHIVE_WATERMARK}",
        "",
        "## 归档元数据",
        _md_line("isSynthetic", exported.get("isSynthetic", True)),
        _md_line("autoInferenceDisabled", exported.get("autoInferenceDisabled", True)),
        _md_line("siteScoringDisabled", True),
        _md_line("exportedAt", exported.get("exportedAt")),
        _md_line("subjectId", exported.get("subjectId")),
        _md_line("subjectType", exported.get("subjectKind")),
        _md_line("studyId", exported.get("studyId")),
        _md_line("siteId", fact.get("siteId")),
        _md_line("metricId", fact.get("metric")),
        _md_line("category", fact.get("scope")),
        _md_line(
            "status",
            f"{exported.get('candidateStatus')} / {exported.get('humanDecision')}",
        ),
        "",
        "## 历史绑定阈值",
    ]
    if exported.get("traceable") is True:
        lines.append(_md_line("traceable", True))
        if exported.get("thresholdId"):
            lines.append(_md_line("thresholdId", exported.get("thresholdId")))
        lines.extend([
            _md_line("configVersion", exported.get("configVersion")),
            _md_line("unit", exported.get("unit")),
            _md_line("warningThreshold", exported.get("warningThreshold")),
            _md_line("actionThreshold", exported.get("actionThreshold")),
        ])
    else:
        lines.extend([
            _md_line("traceable", False),
            "- 无法溯源",
        ])
    lines.extend([
        "",
        "## 四栏 RCA 证据链",
        "### 触发与历史阈值溯源",
        _md_line("metricId", fact.get("metric")),
        _md_line("category", fact.get("scope")),
        _md_line("level", fact.get("level")),
        _md_line("siteId", fact.get("siteId")),
        _md_line("metricValue", fact.get("metricValue")),
        _md_line("traceable", exported.get("traceable") is True),
    ])
    if exported.get("traceable") is True:
        if exported.get("thresholdId"):
            lines.append(_md_line("thresholdId", exported.get("thresholdId")))
        lines.extend([
            _md_line("configVersion", exported.get("configVersion")),
            _md_line("unit", exported.get("unit")),
            _md_line("warningThreshold", exported.get("warningThreshold")),
            _md_line("actionThreshold", exported.get("actionThreshold")),
        ])
    else:
        lines.append("- 无法溯源")
    if observations:
        for item in observations:
            lines.append(
                f"- observation: {markdown_scalar(item.get('value'))} · {markdown_scalar(item.get('observedAt'))}"
            )
    else:
        lines.append("- observationCount: 0")
    lines.extend([
        "",
        "### 人工根因记录",
        _md_line("rootCause", assessment["rootCause"]["displayText"]),
        "",
        "### CAPA / 处置与任务",
        _md_line("actionSummary", assessment["actionSummary"]["displayText"]),
        "",
        "### 有效性验证与审计留痕",
        _md_line("effectivenessNote", assessment["effectivenessNote"]["displayText"]),
    ])
    if audits:
        for event in audits:
            lines.append(
                "- audit: "
                f"{markdown_scalar(event.get('id'))} · "
                f"{markdown_scalar(event.get('eventType'))} · "
                f"{markdown_scalar(event.get('timestamp'))} · "
                f"{markdown_scalar(event.get('fromStatus'))} → {markdown_scalar(event.get('toStatus'))} · "
                f"{markdown_scalar(event.get('actor'))} · "
                f"{markdown_scalar(event.get('note'))}"
            )
    else:
        lines.append("- auditTrailCount: 0")
    lines.extend(["", "## 未闭环证据缺口"])
    if gaps:
        lines.append(_md_line("evidenceGapCount", len(gaps)))
        for gap in gaps:
            lines.append(f"- gap: {gap['code']} · {gap['label']}")
    else:
        lines.append("- evidenceGapCount: 0")
    return "\n".join(lines) + "\n"

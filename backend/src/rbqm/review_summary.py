"""Read-only study-level synthetic review summary and open RCA evidence-gap checklist.

Strictly reuses `src.rbqm.review_pack` openable / traceable / evidence-gap builders
so aggregate counts, gap distributions, site breakdown rows, and open gap checklist
entries stay 100% consistent with single-record review filtering and detail views.
Never performs automatic root-cause inference, never computes site quality rankings,
and never writes back to RBQM Store or CtQ plan storage.
"""

from __future__ import annotations

import re
from copy import deepcopy
from datetime import datetime, timezone
from typing import Any

from src.rbqm.review_pack import (
    EVIDENCE_GAP_CATALOG,
    REVIEW_CANDIDATE_STATUSES,
    REVIEW_SUMMARY_WATERMARK,
    SUMMARY_ARCHIVE_WATERMARK,
    collect_known_synthetic_studies,
    collect_synthetic_review_entries,
    is_synthetic_id,
    is_synthetic_record,
    markdown_scalar,
)
from src.rbqm.service import RbqmError

_UTC_SECOND_RE = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")
_DEFAULT_GENERATED_AT = "2026-11-18T03:00:00Z"


def _resolve_deterministic_generated_at(
    risks: list[dict[str, Any]],
    candidates: list[dict[str, Any]],
    events: list[dict[str, Any]] | None,
) -> str:
    stamps: list[str] = []
    for risk in risks:
        if isinstance(risk, dict) and is_synthetic_record(risk):
            stamp = risk.get("generatedAt")
            if isinstance(stamp, str) and _UTC_SECOND_RE.fullmatch(stamp):
                stamps.append(stamp)
    for candidate in candidates:
        if (
            isinstance(candidate, dict)
            and candidate.get("status") in REVIEW_CANDIDATE_STATUSES
            and is_synthetic_record(candidate)
        ):
            stamp = candidate.get("generatedAt")
            if isinstance(stamp, str) and _UTC_SECOND_RE.fullmatch(stamp):
                stamps.append(stamp)
    for event in events or []:
        if isinstance(event, dict):
            stamp = event.get("at")
            if isinstance(stamp, str) and _UTC_SECOND_RE.fullmatch(stamp):
                stamps.append(stamp)
    return max(stamps) if stamps else _DEFAULT_GENERATED_AT


def _build_checklist_item(review: dict[str, Any]) -> dict[str, Any]:
    fact = review["rcaEvidence"]["triggerFact"]
    gaps = [dict(gap) for gap in review["rcaEvidence"]["evidenceGaps"]]
    item: dict[str, Any] = {
        "subjectId": review["subjectId"],
        "candidateId": review["candidateId"],
        "subjectKind": review["subjectKind"],
        "studyId": review["studyId"],
        "siteId": fact["siteId"],
        "scope": fact["scope"],
        "metric": fact["metric"],
        "exceedanceCount": review["exceedanceCount"],
        "generatedAt": review["generatedAt"],
        "traceable": review["traceable"],
        "candidateStatus": review["candidateStatus"],
        "humanDecision": review["humanDecision"],
        "gapCount": len(gaps),
        "evidenceGapCodes": [gap["code"] for gap in gaps],
        "evidenceGaps": gaps,
    }
    if review["traceable"]:
        for key in ("configVersion", "unit", "warningThreshold", "actionThreshold"):
            item[key] = review[key]
        if "thresholdId" in review:
            item["thresholdId"] = review["thresholdId"]
    else:
        item["label"] = review["label"]
    return item


def build_review_summary(
    *,
    study: dict[str, Any] | None,
    risks: list[dict[str, Any]],
    candidates: list[dict[str, Any]],
    versions: list[dict[str, Any]],
    events: list[dict[str, Any]] | None = None,
    study_filter: str | None = None,
) -> dict[str, Any]:
    """Build a read-only study review summary and open RCA evidence-gap checklist."""
    available_studies = collect_known_synthetic_studies(study, risks, candidates)

    if study_filter is not None:
        if not is_synthetic_id(study_filter):
            raise RbqmError(
                422,
                "NON_SYNTHETIC_STUDY",
                "仅允许汇总 SYN-* 完全合成研究复盘，非合成或格式非法研究号已拒绝。",
            )
        if study_filter not in available_studies:
            raise RbqmError(
                422,
                "UNKNOWN_SYNTHETIC_STUDY",
                "当前合成数据集中不存在该 SYN-* 研究记录，已拒绝返回空汇总。",
            )

    allowed_studies = {study_filter} if study_filter is not None else None
    openable_reviews, unopenable_items = collect_synthetic_review_entries(
        risks,
        candidates,
        versions,
        events,
        allowed_studies=allowed_studies,
    )

    complete_count = 0
    with_gaps_count = 0
    untraceable_count = 0
    open_gap_checklist: list[dict[str, Any]] = []
    gap_buckets: dict[str, list[str]] = {code: [] for code, _label, _detail in EVIDENCE_GAP_CATALOG}
    site_buckets: dict[tuple[str, str | None], dict[str, int]] = {}

    def _ensure_site_bucket(study_id: str, site_id: str | None) -> dict[str, int]:
        key = (study_id, site_id)
        if key not in site_buckets:
            site_buckets[key] = {
                "openableCount": 0,
                "completeEvidenceCount": 0,
                "withEvidenceGapsCount": 0,
                "untraceableThresholdCount": 0,
                "unopenableCount": 0,
            }
        return site_buckets[key]

    for review in openable_reviews:
        study_id = str(review["studyId"])
        site_id = review["rcaEvidence"]["triggerFact"]["siteId"]
        gaps = review["rcaEvidence"]["evidenceGaps"]
        bucket = _ensure_site_bucket(study_id, site_id)
        bucket["openableCount"] += 1

        if not review["traceable"]:
            untraceable_count += 1
            bucket["untraceableThresholdCount"] += 1

        if len(gaps) == 0:
            complete_count += 1
            bucket["completeEvidenceCount"] += 1
        else:
            with_gaps_count += 1
            bucket["withEvidenceGapsCount"] += 1
            open_gap_checklist.append(_build_checklist_item(review))
            seen_codes: set[str] = set()
            for gap in gaps:
                code = gap["code"]
                if code in gap_buckets and code not in seen_codes:
                    gap_buckets[code].append(str(review["subjectId"]))
                    seen_codes.add(code)

    for unopenable in unopenable_items:
        bucket = _ensure_site_bucket(str(unopenable["studyId"]), unopenable["siteId"])
        bucket["unopenableCount"] += 1

    openable_count = len(openable_reviews)
    gap_distribution = [
        {
            "code": code,
            "label": label,
            "subjectCount": len(gap_buckets[code]),
            "subjectIds": list(gap_buckets[code]),
        }
        for code, label, _detail in EVIDENCE_GAP_CATALOG
    ]

    site_breakdown: list[dict[str, Any]] = []
    for (study_id, site_id), counts in sorted(
        site_buckets.items(),
        key=lambda entry: (entry[0][0], entry[0][1] or "STUDY_LEVEL"),
    ):
        scope_label = f"中心级 · {site_id}" if site_id is not None else "研究级 · 全研究"
        site_breakdown.append({
            "studyId": study_id,
            "siteId": site_id,
            "scopeLabel": scope_label,
            "openableCount": counts["openableCount"],
            "completeEvidenceCount": counts["completeEvidenceCount"],
            "withEvidenceGapsCount": counts["withEvidenceGapsCount"],
            "untraceableThresholdCount": counts["untraceableThresholdCount"],
            "unopenableCount": counts["unopenableCount"],
        })

    generated_at = _resolve_deterministic_generated_at(risks, candidates, events)

    return deepcopy({
        "isSynthetic": True,
        "dataSourceMode": "synthetic",
        "readOnly": True,
        "autoInferenceDisabled": True,
        "siteScoringDisabled": True,
        "watermark": REVIEW_SUMMARY_WATERMARK,
        "disclaimer": REVIEW_SUMMARY_WATERMARK,
        "studyFilter": study_filter,
        "availableStudies": available_studies,
        "generatedAt": generated_at,
        "totals": {
            "openableCount": openable_count,
            "completeEvidenceCount": complete_count,
            "withEvidenceGapsCount": with_gaps_count,
            "untraceableThresholdCount": untraceable_count,
            "unopenableCount": len(unopenable_items),
        },
        "gapDistribution": gap_distribution,
        "siteBreakdown": site_breakdown,
        "openGapChecklist": open_gap_checklist,
        "unopenableItems": unopenable_items,
    })


def _md_line(key: str, value: object) -> str:
    return f"- {key}: {markdown_scalar(value)}"


def render_review_summary_markdown(summary: dict[str, Any], *, exported_at: str | None = None) -> str:
    """Deterministic study-level unresolved evidence-gap checklist Markdown archive."""
    timestamp = exported_at or datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    totals = summary["totals"]
    study_filter = summary.get("studyFilter")
    lines: list[str] = [
        f"# {SUMMARY_ARCHIVE_WATERMARK}",
        "",
        "## 归档元数据",
        _md_line("isSynthetic", summary.get("isSynthetic", True)),
        _md_line("autoInferenceDisabled", summary.get("autoInferenceDisabled", True)),
        _md_line("siteScoringDisabled", summary.get("siteScoringDisabled", True)),
        _md_line("exportedAt", timestamp),
        _md_line("generatedAt", summary.get("generatedAt")),
        _md_line("studyFilter", study_filter if study_filter else "ALL"),
        "",
        "## 汇总计数",
        _md_line("openableCount", totals["openableCount"]),
        _md_line("completeCount", totals["completeEvidenceCount"]),
        _md_line("withGapCount", totals["withEvidenceGapsCount"]),
        _md_line("untraceableCount", totals["untraceableThresholdCount"]),
        _md_line("unopenableCount", totals["unopenableCount"]),
        "",
        "## 缺口类别分布",
    ]
    for row in summary["gapDistribution"]:
        subject_ids = ", ".join(row["subjectIds"])
        lines.append(
            "- gap: "
            f"code={row['code']} · "
            f"label={row['label']} · "
            f"subjectCount={row['subjectCount']} · "
            f"subjectIds={subject_ids}"
        )
    lines.extend(["", "## 中心客观计数"])
    if summary["siteBreakdown"]:
        for row in summary["siteBreakdown"]:
            lines.append(
                "- site: "
                f"studyId={markdown_scalar(row['studyId'])} · "
                f"siteId={markdown_scalar(row['siteId'])} · "
                f"scopeLabel={markdown_scalar(row['scopeLabel'])} · "
                f"openableCount={row['openableCount']} · "
                f"completeCount={row['completeEvidenceCount']} · "
                f"withGapCount={row['withEvidenceGapsCount']} · "
                f"untraceableCount={row['untraceableThresholdCount']} · "
                f"unopenableCount={row['unopenableCount']}"
            )
    else:
        lines.append("- siteCount: 0")
    lines.extend(["", "## 未闭环证据缺口清单"])
    checklist = summary["openGapChecklist"]
    if not checklist:
        lines.append("- openGapChecklistCount: 0")
    for item in checklist:
        lines.extend([
            f"### {item['subjectId']}",
            _md_line("subjectId", item["subjectId"]),
            _md_line("subjectType", item["subjectKind"]),
            _md_line("studyId", item["studyId"]),
            _md_line("siteId", item["siteId"]),
            _md_line("metricId", item["metric"]),
            _md_line("category", item["scope"]),
            _md_line("traceable", item["traceable"] is True),
        ])
        if item.get("traceable") is True:
            if item.get("thresholdId"):
                lines.append(_md_line("thresholdId", item.get("thresholdId")))
            lines.extend([
                _md_line("configVersion", item.get("configVersion")),
                _md_line("unit", item.get("unit")),
                _md_line("warningThreshold", item.get("warningThreshold")),
                _md_line("actionThreshold", item.get("actionThreshold")),
            ])
        else:
            lines.append("- 无法溯源")
        lines.append(
            _md_line("status", f"{item.get('candidateStatus')} / {item.get('humanDecision')}")
        )
        gaps = item["evidenceGaps"]
        lines.append(_md_line("evidenceGapCount", len(gaps)))
        for gap in gaps:
            lines.append(f"- gap: {gap['code']} · {gap['label']}")
    lines.extend(["", "## 不可打开复盘提示"])
    unopenable = summary["unopenableItems"]
    if not unopenable:
        lines.append("- unopenableItemCount: 0")
    for item in unopenable:
        lines.extend([
            f"### {item['subjectId']}",
            _md_line("subjectId", item["subjectId"]),
            _md_line("subjectType", item["subjectKind"]),
            _md_line("studyId", item["studyId"]),
            _md_line("siteId", item["siteId"]),
            _md_line("reasonCode", item["reasonCode"]),
            _md_line("reasonLabel", item["reasonLabel"]),
        ])
    return "\n".join(lines) + "\n"

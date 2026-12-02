"""Read-only review of one synthetic risk or one study candidate.

The limits are copied from the RBQM threshold version that record is already
bound to. This module does not read the CtQ plan store, does not confirm a
candidate, and does not re-judge the metric.
"""

from __future__ import annotations

from typing import Any

from src.rbqm.bound_threshold import UNTRACEABLE, resolve_bound_threshold

UNCONFIRMED = "未确认"
PENDING = "待确认"
CONFIRMED = "已确认"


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
    if not isinstance(study_id, str) or not study_id.startswith("SYN-"):
        payload["traceable"] = False
        payload["label"] = UNTRACEABLE
        return payload
    bound = resolve_bound_threshold(_binding_subject(record), versions)
    if not bound.get("traceable"):
        payload["traceable"] = False
        payload["label"] = UNTRACEABLE
        return payload
    payload["traceable"] = True
    payload["configVersion"] = bound["configVersion"]
    payload["unit"] = bound["unit"]
    payload["warningThreshold"] = bound["warningThreshold"]
    payload["actionThreshold"] = bound["actionThreshold"]
    if bound.get("thresholdId"):
        payload["thresholdId"] = bound["thresholdId"]
    return payload

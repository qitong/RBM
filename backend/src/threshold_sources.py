"""Read-only side-by-side of the two threshold stores for one synthetic risk.

The CtQ plan file and the RBQM threshold versions are read separately. Nothing
is written, nothing is chosen, and a missing side is a gap. A number from one
store is never copied into the other.
"""

from __future__ import annotations

from typing import Any

from src.rbqm.bound_threshold import resolve_bound_threshold

CTQ_SOURCE = "CtQ 计划文件"
RBQM_SOURCE = "RBQM 阈值版本"
GAP_LABEL = "缺口"
NO_SELECTION = "没有自动选择"


def _number(value: object) -> int | float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return None
    return value


def _gap(source_label: str) -> dict[str, Any]:
    return {"present": False, "sourceLabel": source_label, "gap": GAP_LABEL}


def _present(
    source_label: str,
    record_id: str,
    unit: str,
    warning: int | float,
    action: int | float,
) -> dict[str, Any]:
    return {
        "present": True,
        "sourceLabel": source_label,
        "recordId": record_id,
        "unit": unit,
        "warningThreshold": warning,
        "actionThreshold": action,
    }


def _complete(item: dict[str, Any]) -> tuple[int | float, int | float, str] | None:
    warning = _number(item.get("warningThreshold"))
    action = _number(item.get("actionThreshold"))
    unit = item.get("unit")
    if warning is None or action is None or not isinstance(unit, str) or not unit:
        return None
    return warning, action, unit


def _approved(version: dict[str, Any]) -> str | None:
    if version.get("status") != "approved" or version.get("approvalStatus") != "approved":
        return None
    version_id = version.get("versionId")
    if not isinstance(version_id, str) or not version_id:
        return None
    return version_id


def ctq_plan_column(risk: dict[str, Any], versions: list[dict[str, Any]]) -> dict[str, Any]:
    """Limits stored on this risk's approved CtQ plan, or a gap.

    The plan's studyCode must equal the risk's studyId. Another study's plan
    is not this risk's source. A site risk then uses the plan's existing
    category join. A study risk uses a stored metric only when that field is
    already on the plan rule. Zero or several rows is a gap, so this does not
    pick one.
    """
    found: list[dict[str, Any]] = []
    study_id = risk.get("studyId")
    if not isinstance(study_id, str) or not study_id:
        return _gap(CTQ_SOURCE)
    scope = risk.get("scope")
    for version in versions:
        if version.get("studyCode") != study_id:
            continue
        version_id = _approved(version)
        if version_id is None:
            continue
        if scope == "site_kri":
            dimension = risk.get("dimension")
            if not isinstance(dimension, str) or not dimension:
                continue
            rows = version.get("legacyThresholdMap") or []
            for item in rows:
                if item.get("source") != "approved_kri" or item.get("rbmCategoryId") != dimension:
                    continue
                parsed = _complete(item)
                if parsed is None:
                    continue
                warning, action, unit = parsed
                found.append(_present(CTQ_SOURCE, version_id, unit, warning, action))
        elif scope == "study_qtl":
            metric = risk.get("metric")
            if not isinstance(metric, str) or not metric:
                continue
            for item in version.get("studyQtls") or []:
                if item.get("metric") != metric:
                    continue
                parsed = _complete(item)
                if parsed is None:
                    continue
                warning, action, unit = parsed
                found.append(_present(CTQ_SOURCE, version_id, unit, warning, action))
    if len(found) != 1:
        return _gap(CTQ_SOURCE)
    return found[0]


def rbqm_version_column(risk: dict[str, Any], versions: list[dict[str, Any]]) -> dict[str, Any]:
    """The risk's already-bound RBQM version, or a gap. No other version is used."""
    bound = resolve_bound_threshold(risk, versions)
    if bound.get("traceable") is not True:
        return _gap(RBQM_SOURCE)
    parsed = _complete(bound)
    record_id = bound.get("configVersion")
    if parsed is None or not isinstance(record_id, str) or not record_id:
        return _gap(RBQM_SOURCE)
    warning, action, unit = parsed
    return _present(RBQM_SOURCE, record_id, unit, warning, action)


def read_threshold_sources(
    risk: dict[str, Any],
    rbqm_versions: list[dict[str, Any]],
    ctq_versions: list[dict[str, Any]],
) -> dict[str, Any]:
    """Return both columns. Each column is built only from its own store."""
    return {
        "riskId": risk.get("id"),
        "autoSelected": False,
        "statement": NO_SELECTION,
        "ctqPlanFile": ctq_plan_column(risk, ctq_versions),
        "rbqmThresholdVersion": rbqm_version_column(risk, rbqm_versions),
    }

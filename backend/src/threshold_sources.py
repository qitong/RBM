"""Read-only side-by-side of the two threshold stores for one synthetic risk.

The CtQ plan file and the RBQM threshold versions are read separately. Nothing
is written, nothing is chosen, and a missing side is a gap. A number from one
store is never copied into the other.
"""

from __future__ import annotations

import json
import math
import re
from dataclasses import dataclass
from typing import Any

from src.ctq.extractor import resolve_qtl_metric
from src.rbqm.bound_threshold import resolve_bound_threshold
from src.rbqm.service import RbqmError
from src.rbqm.synthetic import initial_state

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


def _stored_qtl_metric(item: dict[str, Any]) -> str | None:
    """Resolve the metric key on one persisted CtQ studyQtls entry.

    Explicit ``metric`` keys are validated strictly (blank, null, padded, or
    non-string values fail closed without fallback). Only legacy persisted
    entries that omit the ``metric`` key entirely fall back deterministically
    to their non-empty ``title`` field via ``resolve_qtl_metric``.
    """
    if "metric" in item:
        return resolve_qtl_metric(None, item["metric"])
    return resolve_qtl_metric(item.get("title"))


def ctq_plan_column(risk: dict[str, Any], versions: list[dict[str, Any]]) -> dict[str, Any]:
    """Limits stored on this risk's approved CtQ plan, or a gap.

    The plan's studyCode must equal the risk's studyId. Another study's plan
    is not this risk's source. A site risk then uses the plan's existing
    category join. A study risk matches a studyQtls rule by its resolved metric
    contract. Zero or several rows is a gap, so this does not pick one.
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
                if not isinstance(item, dict):
                    _incomplete("studyQtls")
                stored_metric = _stored_qtl_metric(item)
                if stored_metric is None:
                    _incomplete("metric")
                if stored_metric != metric:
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


# Units are compared as raw strings. "百分比" and "%" are different units and
# classify as UNIT_MISMATCH. Numbers are never compared across unequal units,
# and numeric strings are not coerced into numbers.
AUDIT_WATERMARK = "完全合成跨源阈值只读核对清单（CtQ 计划文件与 RBQM 阈值版本物理分离、不合并、不自动择一、不写回）"
UNIT_MATCH_POLICY = "literal"
DIFF_CATEGORIES = (
    "MATCHED",
    "THRESHOLD_MISMATCH",
    "UNIT_MISMATCH",
    "CTQ_ONLY",
    "RBQM_ONLY",
)
DIFF_LABELS = {
    "MATCHED": "数值与单位一致",
    "THRESHOLD_MISMATCH": "界限数值不一致",
    "UNIT_MISMATCH": "单位不一致",
    "CTQ_ONLY": "仅 CtQ 存在",
    "RBQM_ONLY": "仅 RBQM 存在",
}
DIFF_FILTERS = frozenset({*DIFF_CATEGORIES, "ALL"})
AUDIT_QUERY_KEYS = frozenset({"studyId", "diffCategory", "export", "format"})
_STUDY_ID = re.compile(r"^SYN-[A-Z0-9]+(?:-[A-Z0-9]+)+$")


class AuditQueryError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


@dataclass(frozen=True)
class AuditQuery:
    study_id: str
    diff_category: str
    export: bool
    format: str


def _collect_recognized(state: dict[str, Any]) -> tuple[str, ...]:
    found: set[str] = set()

    def add(value: object) -> None:
        if isinstance(value, str) and _STUDY_ID.fullmatch(value):
            found.add(value)

    study = state.get("study")
    if isinstance(study, dict):
        add(study.get("studyId"))
    for key in ("risks", "versions", "studyCandidates"):
        rows = state.get(key) or []
        if not isinstance(rows, list):
            continue
        for row in rows:
            if isinstance(row, dict):
                add(row.get("studyId"))
    return tuple(sorted(found))


RECOGNIZED_SYNTHETIC_STUDIES = _collect_recognized(initial_state())


def parse_audit_query(raw: bytes, *, export_route: bool) -> AuditQuery:
    """Validate the raw query string before any URL decoding.

    Percent-encoding and '+' stay illegal. Unknown keys, duplicate keys,
    blank values, a non-SYN study, an unregistered SYN study, and a
    diffCategory outside the literal set all fail closed.
    """
    if not isinstance(raw, (bytes, bytearray)):
        raise AuditQueryError("INVALID_AUDIT_QUERY", "跨源核对查询参数格式非法，已拒绝请求。")
    try:
        text = bytes(raw).decode("ascii")
    except UnicodeDecodeError:
        raise AuditQueryError("INVALID_AUDIT_QUERY", "跨源核对查询参数格式非法，已拒绝请求。") from None
    if any(char in text for char in "%+") or any(char.isspace() for char in text):
        raise AuditQueryError("INVALID_AUDIT_QUERY", "跨源核对查询参数格式非法，已拒绝请求。")

    values: dict[str, str] = {}
    if text:
        for part in text.split("&"):
            if not part or "=" not in part:
                raise AuditQueryError("INVALID_AUDIT_QUERY", "跨源核对查询参数格式非法，已拒绝请求。")
            key, value = part.split("=", 1)
            if not key or not value:
                raise AuditQueryError("INVALID_AUDIT_QUERY", "跨源核对查询参数格式非法，已拒绝请求。")
            if key in values:
                raise AuditQueryError("DUPLICATE_QUERY_PARAM", "跨源核对查询参数不允许重复，已拒绝请求。")
            if key not in AUDIT_QUERY_KEYS:
                raise AuditQueryError("UNKNOWN_QUERY_PARAM", "跨源核对查询包含未知参数，已拒绝请求。")
            values[key] = value

    if "studyId" not in values:
        raise AuditQueryError("MISSING_STUDY_ID", "跨源核对必须提供单个 studyId，已拒绝请求。")
    study_id = values["studyId"]
    if _STUDY_ID.fullmatch(study_id) is None:
        raise AuditQueryError("INVALID_STUDY_ID", "studyId 必须是 SYN-* 合成研究编号，已拒绝请求。")
    if study_id not in RECOGNIZED_SYNTHETIC_STUDIES:
        raise AuditQueryError("UNKNOWN_SYNTHETIC_STUDY", "studyId 不在已登记的合成研究集合中，已拒绝请求。")

    if "diffCategory" in values:
        diff_category = values["diffCategory"]
        if diff_category not in DIFF_FILTERS:
            raise AuditQueryError(
                "INVALID_DIFF_CATEGORY",
                "diffCategory 必须是 ALL、MATCHED、THRESHOLD_MISMATCH、UNIT_MISMATCH、CTQ_ONLY 或 RBQM_ONLY，已拒绝请求。",
            )
    else:
        diff_category = "ALL"

    export_value = values.get("export")
    if export_route:
        if export_value is not None and export_value != "true":
            raise AuditQueryError("INVALID_EXPORT_FLAG", "export 只允许字面量 true，已拒绝请求。")
        exporting = True
    elif export_value is None:
        exporting = False
    elif export_value == "true":
        exporting = True
    else:
        raise AuditQueryError("INVALID_EXPORT_FLAG", "export 只允许字面量 true，已拒绝请求。")
    export_format = values.get("format", "json")
    if export_format not in {"json", "markdown"}:
        raise AuditQueryError("INVALID_EXPORT_FORMAT", "format 只允许字面量 json 或 markdown，已拒绝请求。")
    if "format" in values and not exporting:
        raise AuditQueryError("FORMAT_REQUIRES_EXPORT", "format 仅用于跨源核对导出，已拒绝请求。")
    return AuditQuery(study_id, diff_category, exporting, export_format)


def _incomplete(detail: str) -> None:
    raise RbqmError(
        422,
        "INCOMPLETE_THRESHOLD_SOURCE_RULE",
        f"活动阈值规则不完整，无法只读核对：{detail}",
    )


def _require_number(item: dict[str, Any], field: str) -> int | float:
    if field not in item:
        _incomplete(field)
    value = item[field]
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        _incomplete(field)
    if isinstance(value, float) and not math.isfinite(value):
        _incomplete(field)
    return value


def _require_unit(item: dict[str, Any]) -> str:
    unit = item.get("unit")
    if not isinstance(unit, str) or unit.strip() == "":
        _incomplete("unit")
    return unit


def _require_key(value: object, field: str) -> str:
    if not isinstance(value, str) or value.strip() == "":
        _incomplete(field)
    return value


def _optional_text(value: object) -> str | None:
    if isinstance(value, str) and value:
        return value
    return None


def _ctq_rows(plan: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not isinstance(plan, dict):
        return []
    rows: list[dict[str, Any]] = []
    for item in plan.get("legacyThresholdMap") or []:
        if not isinstance(item, dict) or item.get("source") != "approved_kri":
            continue
        rows.append({
            "scope": "site_kri",
            "category": _require_key(item.get("rbmCategoryId"), "rbmCategoryId"),
            "metric": _optional_text(item.get("metric")),
            "candidateId": _optional_text(item.get("candidateId")),
            "thresholdId": None,
            "unit": _require_unit(item),
            "warning": _require_number(item, "warningThreshold"),
            "action": _require_number(item, "actionThreshold"),
        })
    for item in plan.get("studyQtls") or []:
        if not isinstance(item, dict):
            _incomplete("studyQtls")
        metric = _stored_qtl_metric(item)
        if metric is None:
            _incomplete("metric")
        rows.append({
            "scope": "study_qtl",
            "category": _optional_text(item.get("rbmCategoryId")),
            "metric": metric,
            "candidateId": _optional_text(item.get("candidateId")),
            "thresholdId": None,
            "unit": _require_unit(item),
            "warning": _require_number(item, "warningThreshold"),
            "action": _require_number(item, "actionThreshold"),
        })
    return rows


def _rbqm_rows(version: dict[str, Any] | None) -> list[dict[str, Any]]:
    if not isinstance(version, dict):
        return []
    rows: list[dict[str, Any]] = []
    for item in version.get("rules") or []:
        if not isinstance(item, dict):
            _incomplete("rules")
        scope = item.get("scope")
        if scope == "site_kri":
            category = _require_key(item.get("dimension"), "dimension")
            metric = _optional_text(item.get("metric"))
        elif scope == "study_qtl":
            category = _optional_text(item.get("dimension"))
            metric = _require_key(item.get("metric"), "metric")
        else:
            _incomplete("scope")
        rows.append({
            "scope": scope,
            "category": category,
            "metric": metric,
            "candidateId": _optional_text(item.get("candidateId")),
            "thresholdId": _optional_text(item.get("thresholdId")),
            "unit": _require_unit(item),
            "warning": _require_number(item, "warningThreshold"),
            "action": _require_number(item, "actionThreshold"),
        })
    return rows


def _canonical_key(row: dict[str, Any]) -> str:
    if row["scope"] == "site_kri":
        return f"site_kri|{row['category']}"
    return f"study_qtl|{row['metric']}"


def _index_rows(rows: list[dict[str, Any]]) -> dict[str, dict[str, Any]]:
    """One row per join key. A repeated key is ambiguous and is not paired."""
    indexed: dict[str, dict[str, Any]] = {}
    for row in rows:
        key = _canonical_key(row)
        if key in indexed:
            raise RbqmError(
                422,
                "AMBIGUOUS_THRESHOLD_SOURCE_KEY",
                f"同一来源内指标 {key} 重复，无法只读核对。",
            )
        indexed[key] = row
    return indexed


def _audit_gap() -> dict[str, Any]:
    return {"present": False, "gap": GAP_LABEL}


def _ctq_side(plan: dict[str, Any] | None, row: dict[str, Any] | None) -> dict[str, Any]:
    if row is None or plan is None:
        return _audit_gap()
    return {
        "present": True,
        "versionId": plan.get("versionId"),
        "studyCode": plan.get("studyCode"),
        "unit": row["unit"],
        "warningThreshold": row["warning"],
        "actionThreshold": row["action"],
        "rbmCategoryId": row["category"],
        "metric": row["metric"],
        "candidateId": row["candidateId"],
    }


def _rbqm_side(version: dict[str, Any] | None, row: dict[str, Any] | None) -> dict[str, Any]:
    if row is None or version is None:
        return _audit_gap()
    return {
        "present": True,
        "configVersion": version.get("configVersion"),
        "studyId": version.get("studyId"),
        "unit": row["unit"],
        "warningThreshold": row["warning"],
        "actionThreshold": row["action"],
        "dimension": row["category"],
        "metric": row["metric"],
        "thresholdId": row["thresholdId"],
        "candidateId": row["candidateId"],
    }


def _classify(ctq_row: dict[str, Any] | None, rbqm_row: dict[str, Any] | None) -> str:
    if ctq_row is not None and rbqm_row is not None:
        if ctq_row["unit"] != rbqm_row["unit"]:
            return "UNIT_MISMATCH"
        if ctq_row["warning"] == rbqm_row["warning"] and ctq_row["action"] == rbqm_row["action"]:
            return "MATCHED"
        return "THRESHOLD_MISMATCH"
    if ctq_row is not None:
        return "CTQ_ONLY"
    return "RBQM_ONLY"


def _summary(items: list[dict[str, Any]]) -> dict[str, int]:
    counts = {category: 0 for category in DIFF_CATEGORIES}
    for item in items:
        counts[item["diffCategory"]] += 1
    return {
        "totalItems": len(items),
        "matchedCount": counts["MATCHED"],
        "thresholdMismatchCount": counts["THRESHOLD_MISMATCH"],
        "unitMismatchCount": counts["UNIT_MISMATCH"],
        "ctqOnlyCount": counts["CTQ_ONLY"],
        "rbqmOnlyCount": counts["RBQM_ONLY"],
    }


def build_threshold_source_audit(
    study_id: str,
    ctq_plan: dict[str, Any] | None,
    rbqm_version: dict[str, Any] | None,
    *,
    diff_category: str = "ALL",
    exported_at: str | None = None,
) -> dict[str, Any]:
    """Classify one study's active CtQ plan against its latest RBQM version.

    A missing side stays a gap. Another study's plan or version is not a
    substitute, and nothing is merged or chosen.
    """
    if diff_category not in DIFF_FILTERS:
        raise AuditQueryError(
            "INVALID_DIFF_CATEGORY",
            "diffCategory 必须是 ALL、MATCHED、THRESHOLD_MISMATCH、UNIT_MISMATCH、CTQ_ONLY 或 RBQM_ONLY，已拒绝请求。",
        )
    plan = ctq_plan if isinstance(ctq_plan, dict) and ctq_plan.get("studyCode") == study_id else None
    if plan is not None and (plan.get("status") != "approved" or plan.get("approvalStatus") != "approved"):
        plan = None
    version = rbqm_version if isinstance(rbqm_version, dict) and rbqm_version.get("studyId") == study_id else None
    ctq_indexed = _index_rows(_ctq_rows(plan))
    rbqm_indexed = _index_rows(_rbqm_rows(version))
    items: list[dict[str, Any]] = []
    for key in sorted(set(ctq_indexed) | set(rbqm_indexed)):
        ctq_row = ctq_indexed.get(key)
        rbqm_row = rbqm_indexed.get(key)
        category = _classify(ctq_row, rbqm_row)
        indicator = key.split("|", 1)[1] if "|" in key else key
        items.append({
            "canonicalKey": key,
            "indicator": indicator,
            "diffCategory": category,
            "diffLabel": DIFF_LABELS[category],
            "ctq": _ctq_side(plan, ctq_row),
            "rbqm": _rbqm_side(version, rbqm_row),
        })
    summary = _summary(items)
    filtered = items if diff_category == "ALL" else [item for item in items if item["diffCategory"] == diff_category]
    document: dict[str, Any] = {
        "isSynthetic": True,
        "dataSourceMode": "synthetic",
        "readOnly": True,
        "physicalSeparationMaintained": True,
        "autoSelected": False,
        "autoReconcileDisabled": True,
        "fallbackActive": False,
        "unitMatchPolicy": UNIT_MATCH_POLICY,
        "watermark": AUDIT_WATERMARK,
        "studyId": study_id,
        "availableStudies": list(RECOGNIZED_SYNTHETIC_STUDIES),
        "diffCategory": diff_category,
        "ctqSourceMeta": {
            "present": plan is not None,
            "versionId": None if plan is None else plan.get("versionId"),
            "studyCode": None if plan is None else plan.get("studyCode"),
            "ruleCount": 0 if plan is None else len(ctq_indexed),
        },
        "rbqmSourceMeta": {
            "present": version is not None,
            "configVersion": None if version is None else version.get("configVersion"),
            "studyId": None if version is None else version.get("studyId"),
            "ruleCount": 0 if version is None else len(rbqm_indexed),
        },
        "summaryCounts": summary,
        "filteredCount": len(filtered),
        "items": filtered,
    }
    if exported_at is not None:
        document["exportedAt"] = exported_at
    return document


def render_threshold_source_audit_markdown(document: dict[str, Any]) -> str:
    """Render an exported checklist without reading either threshold store again."""
    if "exportedAt" not in document:
        raise ValueError("exported checklist requires exportedAt")

    def scalar(value: object) -> str:
        return json.dumps(value, ensure_ascii=False, allow_nan=False)

    def field(key: str, value: object) -> str:
        return f"- {key}: {scalar(value)}"

    lines = [
        f"# {AUDIT_WATERMARK}",
        "",
        "## 导出上下文",
    ]
    for key in (
        "studyId", "diffCategory", "exportedAt", "isSynthetic", "dataSourceMode",
        "readOnly", "physicalSeparationMaintained", "autoSelected",
        "autoReconcileDisabled", "fallbackActive", "unitMatchPolicy",
    ):
        lines.append(field(key, document[key]))
    lines += ["", "## 双侧来源", "", "### CtQ 计划文件"]
    for key, value in document["ctqSourceMeta"].items():
        lines.append(field(key, value))
    lines += ["", "### RBQM 阈值版本"]
    for key, value in document["rbqmSourceMeta"].items():
        lines.append(field(key, value))
    lines += ["", "## 分类计数"]
    for key, value in document["summaryCounts"].items():
        lines.append(field(key, value))
    lines.append(field("filteredCount", document["filteredCount"]))
    lines += ["", "## 当前筛选明细"]
    for index, item in enumerate(document["items"], start=1):
        lines += ["", f"### {index}"]
        for key in ("canonicalKey", "indicator", "diffCategory", "diffLabel"):
            lines.append(field(key, item[key]))
        for side_key, title in (("ctq", "CtQ 计划文件"), ("rbqm", "RBQM 阈值版本")):
            lines += ["", f"#### {title}"]
            for key, value in item[side_key].items():
                lines.append(field(key, value))
    lines.append("")
    return "\n".join(lines)

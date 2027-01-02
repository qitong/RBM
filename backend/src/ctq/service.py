"""In-memory drafts and approved monitoring-plan versions.

Candidates stay unapproved until a separate human approve call records the
operator, time, and source hash. Rollback moves the active pointer and keeps
every prior version.
"""

from __future__ import annotations

import copy
import json
import math
import os
from datetime import datetime, timezone
from pathlib import Path

from src.ctq.adapter import PENDING_CAPABILITIES, effective_thresholds
from src.ctq.extractor import DISCLAIMER, resolve_qtl_metric

MONITORING_METHODS = ("SDV", "SDR", "CENTRAL_REVIEW", "SYSTEM_CHECK")

RISK_FIELD_MAP = [
    {
        "rbmField": "CategoryConfig.warningThreshold",
        "joinsOn": "rbmCategoryId",
        "source": "legacyThresholdMap.warningThreshold",
    },
    {
        "rbmField": "CategoryConfig.actionThreshold",
        "joinsOn": "rbmCategoryId",
        "source": "legacyThresholdMap.actionThreshold",
    },
    {
        "rbmField": "benchmark.pdZScore",
        "note": "既有中心 PD 的 z 分数仍由演示接口计算；本计划只提供可对照的阈值，不改写该分数。",
    },
    {
        "rbmField": "CategoryConfig.weight",
        "note": "权重仍留在预警阈值页的本地默认值，本批准不覆盖。",
    },
]


class PlanError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class _Store:
    def __init__(self) -> None:
        self.drafts: dict[str, dict] = {}
        self.versions: dict[str, dict] = {}
        self.version_order: list[str] = []
        self.events: list[dict] = []
        self._seq = {"DR": 0, "MP": 0, "EV": 0}

    def _next(self, prefix: str) -> str:
        self._seq[prefix] += 1
        return f"{prefix}-{self._seq[prefix]:04d}"


_STORE = _Store()
_DEFAULT_STORE = Path(__file__).resolve().parents[3] / "var" / "ctq-monitoring-plan.json"


def store_path() -> Path:
    raw = os.environ.get("RBM_CTQ_STORE")
    if raw:
        return Path(raw)
    return _DEFAULT_STORE


def reset_store() -> None:
    """Drop memory and the current store file. Tests use this for isolation."""
    global _STORE
    _STORE = _Store()
    path = store_path()
    if path.exists():
        path.unlink()


def reload_store() -> None:
    """Replace memory with the on-disk plan. This is what a process restart does."""
    global _STORE
    _STORE = _Store()
    _load()


def _load() -> None:
    path = store_path()
    if not path.exists():
        return
    data = json.loads(path.read_text(encoding="utf-8"))
    _STORE.drafts = data.get("drafts") or {}
    _STORE.versions = data.get("versions") or {}
    _STORE.version_order = list(data.get("version_order") or [])
    _STORE.events = list(data.get("events") or [])
    seq = data.get("seq") or {}
    for key in ("DR", "MP", "EV"):
        _STORE._seq[key] = int(seq.get(key) or 0)


def _save() -> None:
    path = store_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = {
        "drafts": _STORE.drafts,
        "versions": _STORE.versions,
        "version_order": _STORE.version_order,
        "events": _STORE.events,
        "seq": _STORE._seq,
        "note": "本机监测计划文件，不是正式临床库。",
    }
    path.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")


def create_draft(parsed: dict) -> dict:
    draft_id = _STORE._next("DR")
    draft = {
        "draftId": draft_id,
        "approvalStatus": "unapproved",
        "studyCode": parsed["studyCode"],
        "studyTitle": parsed["studyTitle"],
        "sourceHash": parsed["sourceHash"],
        "candidates": [dict(item) for item in parsed["candidates"]],
        "unlinkedCriticalData": list(parsed["unlinkedCriticalData"]),
        "decided": False,
    }
    _STORE.drafts[draft_id] = draft
    _event("extract", None, {"draftId": draft_id, "sourceHash": draft["sourceHash"], "studyCode": draft["studyCode"]})
    _save()
    return _public_draft(draft)


def approve_draft(draft_id: str, operator: str, decisions: list[dict]) -> dict:
    draft = _require_open_draft(draft_id)
    actor = _operator(operator)
    by_id = {item["id"]: item for item in draft["candidates"]}
    seen: set[str] = set()
    accepted_rules: list[dict] = []
    recorded_decisions: list[dict] = []
    categories: set[str] = set()
    qtl_metrics: set[str] = set()

    for decision in decisions:
        candidate_id = decision.get("candidateId")
        if candidate_id in seen:
            raise PlanError(422, "DUPLICATE_DECISION", "同一候选不能重复决定")
        seen.add(candidate_id)
        candidate = by_id.get(candidate_id)
        if candidate is None:
            raise PlanError(422, "UNKNOWN_CANDIDATE", "决定引用了草稿中不存在的候选")
        accepted = bool(decision.get("accept"))
        recorded_decisions.append({
            "candidateId": candidate_id,
            "decision": "adopted" if accepted else "rejected",
        })
        if not accepted:
            continue
        accepted_rules.append(_accepted_rule(candidate, decision, categories, qtl_metrics))

    if not any(rule["kind"] in ("kri", "qtl") for rule in accepted_rules):
        raise PlanError(422, "NO_MONITORING_RULE", "至少批准一条 KRI 或 QTL，候选本身不会生效")

    previous_id = _active_id(draft["studyCode"])
    version_id = _STORE._next("MP")
    now = _now()
    version = {
        "versionId": version_id,
        "status": "approved",
        "approvalStatus": "approved",
        "studyCode": draft["studyCode"],
        "studyTitle": draft["studyTitle"],
        "sourceHash": draft["sourceHash"],
        "sourceDraftId": draft_id,
        "approvedBy": actor,
        "approvedAt": now,
        "previousVersionId": previous_id,
        "rules": accepted_rules,
        "candidateDecisions": recorded_decisions,
        "legacyThresholdMap": [
            {
                "rbmCategoryId": rule["rbmCategoryId"],
                "warningThreshold": rule["warningThreshold"],
                "actionThreshold": rule["actionThreshold"],
                "monitoringMethod": rule["monitoringMethod"],
                "candidateId": rule["candidateId"],
                "unit": rule.get("unit"),
                "source": "approved_kri",
            }
            for rule in accepted_rules
            if rule["kind"] == "kri" and rule["rbmCategoryId"]
        ],
        "studyQtls": [rule for rule in accepted_rules if rule["kind"] == "qtl"],
    }
    if previous_id:
        _STORE.versions[previous_id]["status"] = "superseded"
    _STORE.versions[version_id] = version
    _STORE.version_order.append(version_id)
    draft["decided"] = True
    draft["approvalStatus"] = "approved"
    draft["approvedVersionId"] = version_id
    _event("approve", actor, {
        "draftId": draft_id,
        "versionId": version_id,
        "sourceHash": draft["sourceHash"],
        "studyCode": draft["studyCode"],
        "previousVersionId": previous_id,
    })
    _save()
    return {
        "ok": True,
        "dataSourceMode": "synthetic",
        "disclaimer": DISCLAIMER,
        "version": _public_version(version),
        "activeVersionId": version_id,
    }


def reject_draft(draft_id: str, operator: str, reason: str) -> dict:
    draft = _require_open_draft(draft_id)
    actor = _operator(operator)
    why = _reason(reason)
    draft["decided"] = True
    draft["approvalStatus"] = "rejected"
    draft["rejectedBy"] = actor
    draft["rejectedAt"] = _now()
    draft["rejectReason"] = why
    active = _active_version(draft["studyCode"])
    _event("reject", actor, {
        "draftId": draft_id,
        "reason": why,
        "studyCode": draft["studyCode"],
        "activeVersionId": None if active is None else active["versionId"],
        "sourceHash": draft["sourceHash"],
    })
    _save()
    return {
        "ok": True,
        "dataSourceMode": "synthetic",
        "disclaimer": DISCLAIMER,
        "draftId": draft_id,
        "approvalStatus": "rejected",
        "activeVersionId": None if active is None else active["versionId"],
    }


def rollback_active(operator: str, reason: str, study_code: str | None) -> dict:
    actor = _operator(operator)
    why = _reason(reason)
    current = _resolve_active(study_code)
    if current is None:
        raise PlanError(409, "NO_APPROVED_PLAN", "没有已批准版本可回滚")
    previous_id = current["previousVersionId"]
    if not previous_id or previous_id not in _STORE.versions:
        raise PlanError(409, "NO_PREVIOUS_APPROVED_VERSION", "没有上一已批准版本，生效指针保持不变")
    previous = _STORE.versions[previous_id]
    current["status"] = "rolled_back"
    previous["status"] = "approved"
    _event("rollback", actor, {
        "fromVersionId": current["versionId"],
        "toVersionId": previous["versionId"],
        "reason": why,
        "studyCode": current["studyCode"],
        "sourceHash": previous["sourceHash"],
    })
    _save()
    return {
        "ok": True,
        "dataSourceMode": "synthetic",
        "disclaimer": DISCLAIMER,
        "rolledBackVersionId": current["versionId"],
        "activeVersionId": previous["versionId"],
        "active": _public_version(previous),
    }


def get_active(study_code: str | None) -> dict:
    version = _resolve_active(study_code)
    active = None if version is None else _public_version(version)
    return {
        "ok": True,
        "dataSourceMode": "synthetic",
        "disclaimer": DISCLAIMER,
        "riskFieldMap": RISK_FIELD_MAP,
        "readEntry": {
            "page": "/thresholds",
            "appliesTo": ["CategoryConfig.warningThreshold", "CategoryConfig.actionThreshold"],
            "presetSource": "local-plan-file",
            "doesNotOverwrite": ["benchmark.pdZScore", "CategoryConfig.weight"],
        },
        "pendingCapabilities": PENDING_CAPABILITIES,
        "active": active,
        "effectiveThresholds": effective_thresholds(active),
    }


def list_versions(study_code: str | None) -> dict:
    versions = [
        _public_version(_STORE.versions[version_id])
        for version_id in _STORE.version_order
        if study_code is None or _STORE.versions[version_id]["studyCode"] == study_code
    ]
    events = [
        event for event in _STORE.events
        if study_code is None or event.get("studyCode") == study_code
    ]
    return {
        "ok": True,
        "dataSourceMode": "synthetic",
        "disclaimer": DISCLAIMER,
        "versions": versions,
        "events": events,
    }


def read_version_snapshot(version_id: str) -> dict | None:
    """Return a deep-copied snapshot of a stored version without side effects."""
    if not isinstance(version_id, str) or version_id not in _STORE.versions:
        return None
    return copy.deepcopy(_public_version(_STORE.versions[version_id]))


def read_active_snapshot(study_code: str | None = None) -> dict | None:
    """Return a deep-copied snapshot of the active version for a study without side effects."""
    version = _resolve_active(study_code)
    if version is None:
        return None
    return copy.deepcopy(_public_version(version))


def read_draft_snapshot(draft_id: str) -> dict | None:
    """Return a deep-copied snapshot of a stored draft without side effects."""
    if not isinstance(draft_id, str) or draft_id not in _STORE.drafts:
        return None
    return copy.deepcopy(_STORE.drafts[draft_id])


def _accepted_rule(
    candidate: dict,
    decision: dict,
    categories: set[str],
    qtl_metrics: set[str],
) -> dict:
    method = decision.get("monitoringMethod")
    if method not in MONITORING_METHODS:
        raise PlanError(422, "INVALID_MONITORING_METHOD", "接受候选时必须单独指定监测方式")
    warning = decision.get("warningThreshold")
    action = decision.get("actionThreshold")
    qtl_metric: str | None = None
    if candidate["kind"] in ("kri", "qtl"):
        if (
            isinstance(warning, bool)
            or isinstance(action, bool)
            or not isinstance(warning, (int, float))
            or not isinstance(action, (int, float))
        ):
            raise PlanError(422, "INVALID_THRESHOLD", "KRI 与 QTL 的预警阈值和行动阈值都要由审阅人给出")
        try:
            warn_f = float(warning)
            act_f = float(action)
        except (OverflowError, ValueError, TypeError) as error:
            raise PlanError(422, "INVALID_THRESHOLD", "阈值数值超出可表示范围") from error
        if not math.isfinite(warn_f) or not math.isfinite(act_f) or warn_f < 0 or act_f < 0 or warn_f >= act_f:
            raise PlanError(422, "INVALID_THRESHOLD", "预警阈值须大于等于 0 且小于行动阈值")
        if candidate.get("unit") in ("%", "百分比") and (warn_f > 100.0 or act_f > 100.0):
            raise PlanError(422, "INVALID_THRESHOLD", "百分比阈值须位于 0 至 100 区间内")
        if candidate["kind"] == "kri" and candidate["rbmCategoryId"]:
            if candidate["rbmCategoryId"] in categories:
                raise PlanError(422, "DUPLICATE_CATEGORY", "同一现有阈值类别不能批准两条 KRI")
            categories.add(candidate["rbmCategoryId"])
        if candidate["kind"] == "qtl":
            if "metric" in candidate:
                qtl_metric = resolve_qtl_metric(None, candidate["metric"])
            else:
                qtl_metric = resolve_qtl_metric(candidate.get("title"))
            if qtl_metric is None:
                raise PlanError(422, "INVALID_QTL_METRIC", "QTL 缺少有效的指标标识")
            if qtl_metric in qtl_metrics:
                raise PlanError(422, "DUPLICATE_QTL_METRIC", "同一指标标识不能批准两条 QTL")
            qtl_metrics.add(qtl_metric)
    elif warning is not None or action is not None:
        raise PlanError(422, "INVALID_THRESHOLD", "关键数据和 CtQ 的批准不写入数值阈值")
    rule = {
        "candidateId": candidate["id"],
        "kind": candidate["kind"],
        "title": candidate["title"],
        "rbmCategoryId": candidate["rbmCategoryId"],
        "warningThreshold": warning,
        "actionThreshold": action,
        "monitoringMethod": method,
        "unit": candidate.get("unit"),
        "quote": candidate["quote"],
        "line": candidate["line"],
    }
    if candidate["kind"] == "qtl":
        rule["metric"] = qtl_metric
    return rule


def _require_open_draft(draft_id: str) -> dict:
    draft = _STORE.drafts.get(draft_id)
    if draft is None:
        raise PlanError(404, "DRAFT_NOT_FOUND", "草稿不存在")
    if draft["decided"]:
        raise PlanError(409, "ALREADY_DECIDED", "该草稿已经批准或驳回，不能再次决定")
    return draft


def _operator(operator: str) -> str:
    actor = (operator or "").strip()
    if not actor or len(actor) > 80:
        raise PlanError(422, "EMPTY_OPERATOR", "批准、驳回和回滚必须记下操作者")
    return actor


def _reason(reason: str) -> str:
    why = (reason or "").strip()
    if not why or len(why) > 200:
        raise PlanError(422, "EMPTY_REASON", "驳回和回滚必须写下原因")
    return why


def _active_id(study_code: str) -> str | None:
    version = _active_version(study_code)
    return None if version is None else version["versionId"]


def _active_version(study_code: str) -> dict | None:
    for version_id in reversed(_STORE.version_order):
        version = _STORE.versions[version_id]
        if version["studyCode"] == study_code and version["status"] == "approved":
            return version
    return None


def _resolve_active(study_code: str | None) -> dict | None:
    if study_code:
        return _active_version(study_code)
    approved = []
    seen: set[str] = set()
    for version_id in reversed(_STORE.version_order):
        version = _STORE.versions[version_id]
        if version["status"] != "approved" or version["studyCode"] in seen:
            continue
        seen.add(version["studyCode"])
        approved.append(version)
    if len(approved) > 1:
        raise PlanError(409, "AMBIGUOUS_ACTIVE_STUDY", "有多份生效计划，读取时必须带研究编号")
    return approved[0] if approved else None


def _public_draft(draft: dict) -> dict:
    return {
        "ok": True,
        "dataSourceMode": "synthetic",
        "disclaimer": DISCLAIMER,
        "draftId": draft["draftId"],
        "approvalStatus": "unapproved",
        "studyCode": draft["studyCode"],
        "studyTitle": draft["studyTitle"],
        "sourceHash": draft["sourceHash"],
        "unlinkedCriticalData": draft["unlinkedCriticalData"],
        "candidates": [_public_candidate(item) for item in draft["candidates"]],
    }


def _public_candidate(item: dict) -> dict:
    payload = {
        "id": item["id"],
        "kind": item["kind"],
        "approvalStatus": "candidate",
        "title": item["title"],
        "quote": item["quote"],
        "line": item["line"],
        "rbmCategoryId": item["rbmCategoryId"],
        "linkedProcess": item["linkedProcess"],
        "suggestedWarning": item["suggestedWarning"],
        "suggestedAction": item["suggestedAction"],
        "unit": item["unit"],
    }
    if item["kind"] == "qtl":
        if "metric" in item:
            payload["metric"] = resolve_qtl_metric(None, item["metric"])
        else:
            payload["metric"] = resolve_qtl_metric(item.get("title"))
    elif item.get("metric") is not None:
        payload["metric"] = item["metric"]
    return payload


def _public_version(version: dict) -> dict:
    hidden = {"studyCode", "studyTitle", "candidateDecisions"}
    return {key: value for key, value in version.items() if key not in hidden} | {
        "studyCode": version["studyCode"],
        "studyTitle": version["studyTitle"],
    }


def _event(event_type: str, operator: str | None, detail: dict) -> None:
    event = {
        "eventId": _STORE._next("EV"),
        "type": event_type,
        "at": _now(),
        "operator": operator,
        **detail,
    }
    _STORE.events.append(event)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def archive_target_kind(version_id: str) -> str:
    """Classify an export id without creating or saving anything."""
    if not isinstance(version_id, str):
        return "missing"
    if version_id in _STORE.versions:
        return "version"
    if version_id in _STORE.drafts:
        return "draft"
    return "missing"


def read_archive_context(version_id: str) -> dict | None:
    """Deep-copy one approved version, its draft, lineage, and related events.

    This read does not advance ids, does not change the active pointer, and
    does not write the plan file.
    """
    if not isinstance(version_id, str) or version_id not in _STORE.versions:
        return None
    version = copy.deepcopy(_STORE.versions[version_id])
    source_draft_id = version.get("sourceDraftId")
    draft = None
    if isinstance(source_draft_id, str) and source_draft_id in _STORE.drafts:
        draft = copy.deepcopy(_STORE.drafts[source_draft_id])
    study_code = version.get("studyCode")
    lineage = [
        copy.deepcopy(_STORE.versions[item_id])
        for item_id in _STORE.version_order
        if _STORE.versions[item_id].get("studyCode") == study_code
    ]
    events = [
        copy.deepcopy(event)
        for event in _STORE.events
        if event.get("versionId") == version_id
        or event.get("draftId") == source_draft_id
        or event.get("fromVersionId") == version_id
        or event.get("toVersionId") == version_id
    ]
    active = _active_version(study_code) if isinstance(study_code, str) else None
    return {
        "version": version,
        "draft": draft,
        "lineage": lineage,
        "events": events,
        "activeVersionId": None if active is None else active["versionId"],
    }


_load()

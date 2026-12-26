"""Read-only combined audit view and deterministic JSON/Markdown archive.

Reads the in-memory RBQM Store and the persisted CtQ monitoring-plan file as
two physically independent stores, normalizes synthetic (SYN-*) audit events,
and assembles a deterministic read-only timeline with zero writeback.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from typing import Any

from src.ctq.service import store_path as ctq_store_path
from src.rbqm.service import RbqmError, Store
from src.rbqm.synthetic import DISCLAIMER

COMBINED_AUDIT_WATERMARK = (
    "完全合成双存储只读审计归档（SYN-* 演示数据，RBQM 风险库与 CtQ 监测计划物理独立存储，"
    "非真实临床记录，非 21 CFR Part 11 生产认证系统，只读零写回）"
)
NON_PART11_NOTICE = (
    "追加式双存储只读联合视图，仅供合成研究方法学核对；RBQM 风险库与 CtQ 监测计划保持物理独立存储，"
    "不合并存储、不含 AI 摘要、不构成 21 CFR Part 11 生产电子记录认证。"
)
CTQ_EMPTY_NOTICE = (
    "当前 CtQ 监测计划存储中无持久化审计事件（ctqEventCount = 0）；系统不会伪造或补全 CtQ 事件。"
)

SOURCE_STORE_LABELS: dict[str, str] = {
    "rbqm": "RBQM 风险库",
    "ctq": "CtQ 监测计划",
}
ALLOWED_SOURCE_STORES: frozenset[str] = frozenset({"all", "rbqm", "ctq"})
RBQM_ACTIONS: tuple[str, ...] = (
    "UPDATE_THRESHOLD",
    "RISK_DETECTED",
    "STATE_TRANSITION",
    "CREATE_TASK",
    "RESOLVE_TASK",
    "CLOSE_ALERT",
    "CANDIDATE_RECORDED",
    "CANDIDATE_CONFIRMED",
)
CTQ_ACTIONS: tuple[str, ...] = (
    "extract",
    "approve",
    "reject",
    "rollback",
)
ALLOWED_AUDIT_ACTIONS: frozenset[str] = frozenset((*RBQM_ACTIONS, *CTQ_ACTIONS))
_ALLOWED_QUERY_KEYS: frozenset[str] = frozenset({"studyId", "sourceStore", "action", "entityId"})
_SYNTHETIC_STUDY_RE = re.compile(r"^SYN-[A-Za-z0-9][A-Za-z0-9._-]*$")
_SAFE_ENTITY_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_FILENAME_SAFE_RE = re.compile(r"[^A-Za-z0-9._-]")
_STORE_SORT_RANK: dict[str, int] = {"rbqm": 1, "ctq": 0}


def is_synthetic_study_id(value: object) -> bool:
    return (
        isinstance(value, str)
        and len(value) <= 80
        and _SYNTHETIC_STUDY_RE.fullmatch(value) is not None
    )


def utc_export_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def safe_filename_token(value: str) -> str:
    return _FILENAME_SAFE_RE.sub("_", value)


def combined_audit_filename(
    *,
    study_id: str | None,
    source_store: str,
    extension: str,
) -> str:
    scope = safe_filename_token(study_id) if study_id else "ALL"
    store_token = safe_filename_token(source_store)
    return f"rbm-synthetic-combined-audit-{scope}-{store_token}.{extension}"


def parse_combined_audit_query(raw_query: str) -> dict[str, str | None]:
    """Parse raw ASGI query string strictly without percent-decoding bypasses."""
    seen: dict[str, str] = {}
    if raw_query != "":
        segments = raw_query.split("&")
        if any(not segment or "=" not in segment for segment in segments):
            raise RbqmError(
                422,
                "INVALID_AUDIT_QUERY",
                "联合审计查询参数格式非法，请求已拒绝。",
            )
        for segment in segments:
            key, value = segment.split("=", 1)
            if "%" in key or "+" in key or key not in _ALLOWED_QUERY_KEYS:
                raise RbqmError(
                    422,
                    "UNKNOWN_QUERY_PARAM",
                    "联合审计仅支持可选单值 studyId、sourceStore、action 与 entityId，未知或编码参数已拒绝。",
                )
            if key in seen:
                raise RbqmError(
                    422,
                    "DUPLICATE_QUERY_PARAM",
                    f"联合审计不支持重复或冲突传入多个 {key} 参数，请求已拒绝。",
                )
            if "%" in value or "+" in value:
                if key == "studyId":
                    raise RbqmError(
                        422,
                        "NON_SYNTHETIC_STUDY",
                        "仅允许查询 SYN-* 完全合成研究审计轨迹，非合成或编码研究号已拒绝。",
                    )
                if key == "sourceStore":
                    raise RbqmError(
                        422,
                        "INVALID_SOURCE_STORE",
                        "sourceStore 仅支持字面量 all、rbqm 或 ctq，非法或编码参数已拒绝。",
                    )
                if key == "action":
                    raise RbqmError(
                        422,
                        "INVALID_AUDIT_ACTION",
                        "action 仅支持已注册的 RBQM/CtQ 操作枚举，非法或编码参数已拒绝。",
                    )
                raise RbqmError(
                    422,
                    "INVALID_ENTITY_ID",
                    "entityId 仅支持非空字面量标识符，含空白或编码字符的参数已拒绝。",
                )
            seen[key] = value

    study_id = seen.get("studyId")
    if study_id is not None and not is_synthetic_study_id(study_id):
        raise RbqmError(
            422,
            "NON_SYNTHETIC_STUDY",
            "仅允许查询 SYN-* 完全合成研究审计轨迹，非合成或格式非法研究号已拒绝。",
        )

    source_store = seen.get("sourceStore", "all")
    if source_store not in ALLOWED_SOURCE_STORES:
        raise RbqmError(
            422,
            "INVALID_SOURCE_STORE",
            "sourceStore 仅支持字面量 all、rbqm 或 ctq，非法参数已拒绝。",
        )

    action = seen.get("action")
    if action is not None and action not in ALLOWED_AUDIT_ACTIONS:
        raise RbqmError(
            422,
            "INVALID_AUDIT_ACTION",
            "action 仅支持已注册的 RBQM/CtQ 操作枚举，非法参数已拒绝。",
        )

    entity_id = seen.get("entityId")
    if entity_id is not None:
        if (
            not entity_id
            or len(entity_id) > 120
            or entity_id != entity_id.strip()
            or _SAFE_ENTITY_RE.fullmatch(entity_id) is None
        ):
            raise RbqmError(
                422,
                "INVALID_ENTITY_ID",
                "entityId 仅支持非空字母数字及 ._- 标识符，非法参数已拒绝。",
            )

    return {
        "studyId": study_id,
        "sourceStore": source_store,
        "action": action,
        "entityId": entity_id,
    }


def _parse_utc_timestamp(value: object) -> datetime:
    if not isinstance(value, str) or not value.strip():
        return datetime(1970, 1, 1, tzinfo=timezone.utc)
    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        parsed = datetime.fromisoformat(raw)
    except ValueError:
        return datetime(1970, 1, 1, tzinfo=timezone.utc)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _rbqm_action(event: dict[str, Any]) -> str:
    event_type = event.get("type")
    to_status = event.get("toStatus")
    if event_type == "THRESHOLD_SET":
        return "UPDATE_THRESHOLD"
    if event_type == "RISK_DETECTED":
        return "RISK_DETECTED"
    if event_type == "CANDIDATE_RECORDED":
        return "CANDIDATE_RECORDED"
    if event_type == "CANDIDATE_CONFIRMED":
        return "CANDIDATE_CONFIRMED"
    if to_status == "Closed":
        return "CLOSE_ALERT"
    if event_type == "TRANSITION" and to_status == "Action_In_Progress":
        return "CREATE_TASK"
    if to_status == "Effectiveness_Check":
        return "RESOLVE_TASK"
    return "STATE_TRANSITION"


def _resolve_rbqm_study_id(
    event: dict[str, Any],
    risk_study: dict[str, str],
    candidate_study: dict[str, str],
    default_study_id: str | None,
) -> str | None:
    explicit = event.get("studyId")
    if is_synthetic_study_id(explicit):
        return str(explicit)
    risk_id = event.get("riskId")
    if isinstance(risk_id, str) and risk_id in risk_study:
        return risk_study[risk_id]
    after = event.get("after")
    if isinstance(after, dict):
        cand_id = after.get("candidateId")
        if isinstance(cand_id, str) and cand_id in candidate_study:
            return candidate_study[cand_id]
        created = after.get("created")
        if isinstance(created, list):
            for item in created:
                if isinstance(item, str) and item in candidate_study:
                    return candidate_study[item]
    if is_synthetic_study_id(default_study_id):
        return str(default_study_id)
    return None


def _collect_rbqm_events(store: Store) -> tuple[list[dict[str, Any]], set[str]]:
    snap = store.audit_source_snapshot()
    study = snap.get("study") or {}
    default_study = study.get("studyId") if isinstance(study, dict) else None

    risk_study: dict[str, str] = {}
    for risk in snap.get("risks") or []:
        if isinstance(risk, dict) and isinstance(risk.get("id"), str) and is_synthetic_study_id(risk.get("studyId")):
            risk_study[risk["id"]] = str(risk["studyId"])

    candidate_study: dict[str, str] = {}
    for candidate in snap.get("studyCandidates") or []:
        if (
            isinstance(candidate, dict)
            and isinstance(candidate.get("id"), str)
            and is_synthetic_study_id(candidate.get("studyId"))
        ):
            candidate_study[candidate["id"]] = str(candidate["studyId"])

    studies: set[str] = set()
    if is_synthetic_study_id(default_study):
        studies.add(str(default_study))

    records: list[dict[str, Any]] = []
    for event in snap.get("events") or []:
        if not isinstance(event, dict):
            continue
        study_id = _resolve_rbqm_study_id(event, risk_study, candidate_study, default_study)
        if not is_synthetic_study_id(study_id):
            continue
        assert study_id is not None
        studies.add(study_id)

        after = event.get("after") if isinstance(event.get("after"), dict) else {}
        before = event.get("before") if isinstance(event.get("before"), dict) else {}
        risk_id = event.get("riskId") if isinstance(event.get("riskId"), str) else None
        task_id = event.get("taskId") if isinstance(event.get("taskId"), str) else None
        capa_id = event.get("capaId") if isinstance(event.get("capaId"), str) else None
        config_version = event.get("configVersion") if isinstance(event.get("configVersion"), str) else None
        input_batch_hash = event.get("inputBatchHash") if isinstance(event.get("inputBatchHash"), str) else None
        candidate_id = after.get("candidateId") if isinstance(after.get("candidateId"), str) else None
        created_ids = (
            [item for item in after.get("created", []) if isinstance(item, str)]
            if isinstance(after.get("created"), list)
            else []
        )

        event_id = str(event.get("eventId") or "")
        entity_id = (
            risk_id
            or candidate_id
            or (created_ids[0] if created_ids else None)
            or config_version
            or event_id
        )

        related_ids = [
            item
            for item in (event_id, entity_id, risk_id, task_id, capa_id, candidate_id, config_version, *created_ids)
            if isinstance(item, str) and item
        ]

        details = {
            "riskId": risk_id,
            "taskId": task_id,
            "capaId": capa_id,
            "candidateId": candidate_id,
            "createdCandidateIds": created_ids if created_ids else None,
            "fromStatus": event.get("fromStatus"),
            "toStatus": event.get("toStatus"),
            "configVersion": config_version,
            "inputBatchHash": input_batch_hash,
        }

        records.append({
            "eventId": event_id,
            "sourceStore": "rbqm",
            "sourceStoreLabel": SOURCE_STORE_LABELS["rbqm"],
            "rawEventType": str(event.get("type") or ""),
            "action": _rbqm_action(event),
            "timestamp": str(event.get("at") or ""),
            "studyId": study_id,
            "entityId": entity_id,
            "versionId": None,
            "actorName": str(event.get("actorName") or ""),
            "actorRole": str(event.get("actorRole") or ""),
            "description": str(event.get("note") or ""),
            "before": before,
            "after": after,
            "configVersion": config_version,
            "inputBatchHash": input_batch_hash,
            "sourceHash": None,
            "details": details,
            "_relatedEntityIds": related_ids,
        })

    return records, studies


def _ctq_description_and_diff(event: dict[str, Any]) -> tuple[str, dict[str, Any], dict[str, Any]]:
    event_type = event.get("type")
    draft_id = event.get("draftId")
    version_id = event.get("versionId")
    prev_version_id = event.get("previousVersionId")
    from_version_id = event.get("fromVersionId")
    to_version_id = event.get("toVersionId")
    active_version_id = event.get("activeVersionId")
    reason = event.get("reason")
    study_code = event.get("studyCode")

    if event_type == "extract":
        desc = f"提取合成方案 CtQ/KRI 候选草稿 {draft_id or '-'}（研究 {study_code or '-'}）。"
        before: dict[str, Any] = {}
        after: dict[str, Any] = {
            "draftId": draft_id,
            "approvalStatus": "unapproved",
            "sourceHash": event.get("sourceHash"),
        }
        return desc, before, after

    if event_type == "approve":
        desc = f"人工批准草稿 {draft_id or '-'}，生成监测计划版本 {version_id or '-'}。"
        before = {
            "draftId": draft_id,
            "approvalStatus": "unapproved",
            "previousVersionId": prev_version_id,
        }
        after = {
            "versionId": version_id,
            "approvalStatus": "approved",
            "sourceHash": event.get("sourceHash"),
        }
        return desc, before, after

    if event_type == "reject":
        desc = f"人工驳回草稿 {draft_id or '-'}：{reason or '未说明原因'}。"
        before = {
            "draftId": draft_id,
            "approvalStatus": "unapproved",
            "activeVersionId": active_version_id,
        }
        after = {
            "draftId": draft_id,
            "approvalStatus": "rejected",
            "activeVersionId": active_version_id,
            "reason": reason,
        }
        return desc, before, after

    desc = f"监测计划从 {from_version_id or '-'} 回滚至 {to_version_id or '-'}：{reason or '未说明原因'}。"
    before = {"activeVersionId": from_version_id, "status": "approved"}
    after = {
        "activeVersionId": to_version_id,
        "rolledBackVersionId": from_version_id,
        "status": "approved",
        "reason": reason,
    }
    return desc, before, after


def _parse_required_iso_utc(value: object) -> bool:
    if not isinstance(value, str) or not value.strip():
        return False
    raw = value.strip()
    if raw.endswith("Z"):
        raw = raw[:-1] + "+00:00"
    try:
        datetime.fromisoformat(raw)
    except ValueError:
        return False
    return True


def _non_empty_str(value: object) -> str | None:
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _collect_ctq_events() -> tuple[list[dict[str, Any]], set[str], str]:
    """Read persisted CtQ events directly from disk with zero writeback or _STORE mutation.

    Missing or empty initial files ({} or {"events": []}) return an empty list (200, ctqEventCount=0).
    Unreadable (including stat/exists OSError), corrupted JSON, or structurally invalid files/entries fail closed.
    """
    path = ctq_store_path()
    try:
        if not path.exists():
            return [], set(), "missing_file"
        raw_text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return [], set(), "missing_file"
    except UnicodeDecodeError as error:
        raise RbqmError(
            422,
            "CTQ_STORE_CORRUPTED",
            "CtQ 监测计划存储文件编码损坏，联合审计与归档已按 fail-closed 拒绝。",
        ) from error
    except OSError as error:
        raise RbqmError(
            500,
            "CTQ_STORE_UNREADABLE",
            "CtQ 监测计划存储文件不可读，联合审计与归档已按 fail-closed 拒绝。",
        ) from error
    if not raw_text.strip():
        return [], set(), "empty_file"
    try:
        payload = json.loads(raw_text)
    except json.JSONDecodeError as error:
        raise RbqmError(
            422,
            "CTQ_STORE_CORRUPTED",
            "CtQ 监测计划存储文件 JSON 损坏，联合审计与归档已按 fail-closed 拒绝。",
        ) from error
    if not isinstance(payload, dict):
        raise RbqmError(
            422,
            "CTQ_STORE_INVALID_SCHEMA",
            "CtQ 监测计划存储文件顶层结构非法（须为 JSON 对象），联合审计与归档已按 fail-closed 拒绝。",
        )

    if "events" not in payload:
        return [], set(), "empty_events"
    raw_events = payload["events"]
    if not isinstance(raw_events, list):
        raise RbqmError(
            422,
            "CTQ_STORE_INVALID_SCHEMA",
            "CtQ 监测计划存储文件 events 字段结构非法（须为数组），联合审计与归档已按 fail-closed 拒绝。",
        )
    if len(raw_events) == 0:
        return [], set(), "empty_events"

    studies: set[str] = set()
    records: list[dict[str, Any]] = []
    for event in raw_events:
        if not isinstance(event, dict) or not event:
            raise RbqmError(
                422,
                "CTQ_STORE_INVALID_SCHEMA",
                "CtQ 监测计划存储文件包含非对象或空事件条目，联合审计与归档已按 fail-closed 拒绝。",
            )
        event_id = _non_empty_str(event.get("eventId"))
        event_type = event.get("type")
        at_raw = event.get("at")
        study_code = event.get("studyCode")
        if (
            event_id is None
            or not isinstance(event_type, str)
            or event_type not in CTQ_ACTIONS
            or not _parse_required_iso_utc(at_raw)
            or not is_synthetic_study_id(study_code)
        ):
            raise RbqmError(
                422,
                "CTQ_STORE_INVALID_SCHEMA",
                "CtQ 监测计划存储文件事件条目缺少必填核心字段或字段非法，联合审计与归档已按 fail-closed 拒绝。",
            )
        assert isinstance(study_code, str)
        assert isinstance(at_raw, str)

        draft_id = _non_empty_str(event.get("draftId"))
        version_id = _non_empty_str(event.get("versionId"))
        prev_version_id = _non_empty_str(event.get("previousVersionId"))
        from_version_id = _non_empty_str(event.get("fromVersionId"))
        to_version_id = _non_empty_str(event.get("toVersionId"))
        active_version_id = _non_empty_str(event.get("activeVersionId"))
        source_hash = _non_empty_str(event.get("sourceHash"))
        raw_reason = event.get("reason")
        reason = raw_reason if isinstance(raw_reason, str) and raw_reason.strip() else None
        raw_operator = event.get("operator")
        operator = _non_empty_str(raw_operator)

        if source_hash is None:
            raise RbqmError(
                422,
                "CTQ_STORE_INVALID_SCHEMA",
                "CtQ 监测计划存储文件事件条目缺少非空 sourceHash，联合审计与归档已按 fail-closed 拒绝。",
            )
        if event_type == "extract":
            if draft_id is None or (raw_operator is not None and operator is None):
                raise RbqmError(
                    422,
                    "CTQ_STORE_INVALID_SCHEMA",
                    "CtQ 监测计划存储文件提取事件缺少 draftId 或 operator 非法，联合审计与归档已按 fail-closed 拒绝。",
                )
        elif event_type == "approve":
            if (
                operator is None
                or draft_id is None
                or version_id is None
                or (event.get("previousVersionId") is not None and prev_version_id is None)
            ):
                raise RbqmError(
                    422,
                    "CTQ_STORE_INVALID_SCHEMA",
                    "CtQ 监测计划存储文件批准事件缺少 operator、draftId 或 versionId，联合审计与归档已按 fail-closed 拒绝。",
                )
        elif event_type == "reject":
            if (
                operator is None
                or draft_id is None
                or reason is None
                or (event.get("activeVersionId") is not None and active_version_id is None)
            ):
                raise RbqmError(
                    422,
                    "CTQ_STORE_INVALID_SCHEMA",
                    "CtQ 监测计划存储文件驳回事件缺少 operator、draftId 或 reason，联合审计与归档已按 fail-closed 拒绝。",
                )
        else:
            if operator is None or from_version_id is None or to_version_id is None or reason is None:
                raise RbqmError(
                    422,
                    "CTQ_STORE_INVALID_SCHEMA",
                    "CtQ 监测计划存储文件回滚事件缺少 operator、fromVersionId、toVersionId 或 reason，联合审计与归档已按 fail-closed 拒绝。",
                )

        studies.add(study_code)

        effective_version_id = version_id or to_version_id or from_version_id
        entity_id = effective_version_id or draft_id or event_id
        description, before, after = _ctq_description_and_diff(event)

        if event_type == "extract":
            direct_ids = (event_id, entity_id, draft_id)
        elif event_type == "approve":
            direct_ids = (event_id, entity_id, version_id, draft_id)
        elif event_type == "reject":
            direct_ids = (event_id, entity_id, draft_id)
        else:
            direct_ids = (event_id, entity_id, from_version_id, to_version_id)

        related_ids = [
            item
            for item in direct_ids
            if isinstance(item, str) and item
        ]

        details = {
            "draftId": draft_id,
            "versionId": version_id,
            "previousVersionId": prev_version_id,
            "fromVersionId": from_version_id,
            "toVersionId": to_version_id,
            "activeVersionId": active_version_id,
            "reason": reason,
            "sourceHash": source_hash,
        }

        records.append({
            "eventId": event_id,
            "sourceStore": "ctq",
            "sourceStoreLabel": SOURCE_STORE_LABELS["ctq"],
            "rawEventType": str(event_type),
            "action": str(event_type),
            "timestamp": str(event.get("at") or ""),
            "studyId": study_code,
            "entityId": entity_id,
            "versionId": effective_version_id,
            "actorName": operator or "系统提取",
            "actorRole": "ctq_reviewer" if operator else "system",
            "description": description,
            "before": before,
            "after": after,
            "configVersion": None,
            "inputBatchHash": None,
            "sourceHash": source_hash,
            "details": details,
            "_relatedEntityIds": related_ids,
        })

    status = "ok" if records else "empty_events"
    return records, studies, status


def _sort_key(record: dict[str, Any]) -> tuple[datetime, str, int]:
    return (
        _parse_utc_timestamp(record.get("timestamp")),
        str(record.get("eventId") or ""),
        _STORE_SORT_RANK.get(str(record.get("sourceStore") or ""), 0),
    )


def build_combined_audit(
    store: Store,
    *,
    study_id: str | None = None,
    source_store: str = "all",
    action: str | None = None,
    entity_id: str | None = None,
) -> dict[str, Any]:
    """Build deterministic read-only combined audit view from RBQM and CtQ stores."""
    rbqm_records, rbqm_studies = _collect_rbqm_events(store)
    ctq_records, ctq_studies, ctq_status = _collect_ctq_events()

    all_records = [*rbqm_records, *ctq_records]
    all_records.sort(key=_sort_key, reverse=True)

    filtered: list[dict[str, Any]] = []
    for record in all_records:
        if study_id is not None and record["studyId"] != study_id:
            continue
        if source_store != "all" and record["sourceStore"] != source_store:
            continue
        if action is not None and record["action"] != action:
            continue
        if entity_id is not None and entity_id not in record["_relatedEntityIds"]:
            continue
        filtered.append({k: v for k, v in record.items() if k != "_relatedEntityIds"})

    rbqm_count = sum(1 for item in filtered if item["sourceStore"] == "rbqm")
    ctq_count = sum(1 for item in filtered if item["sourceStore"] == "ctq")
    ctq_empty = len(ctq_records) == 0

    return {
        "isSynthetic": True,
        "dataSourceMode": "synthetic",
        "readOnly": True,
        "writesBack": False,
        "physicalSeparationMaintained": True,
        "part11Certified": False,
        "aiSummaryDisabled": True,
        "watermark": COMBINED_AUDIT_WATERMARK,
        "disclaimer": DISCLAIMER,
        "nonPart11Notice": NON_PART11_NOTICE,
        "filters": {
            "studyId": study_id,
            "sourceStore": source_store,
            "action": action,
            "entityId": entity_id,
        },
        "availableStudies": sorted(rbqm_studies | ctq_studies),
        "stores": {
            "rbqm": {
                "sourceStore": "rbqm",
                "label": SOURCE_STORE_LABELS["rbqm"],
                "storageKind": "in_memory_synthetic_store",
                "eventCount": rbqm_count,
                "totalStoreEvents": len(rbqm_records),
            },
            "ctq": {
                "sourceStore": "ctq",
                "label": SOURCE_STORE_LABELS["ctq"],
                "storageKind": "local_persisted_plan_json",
                "eventCount": ctq_count,
                "totalStoreEvents": len(ctq_records),
                "storeStatus": ctq_status,
                "empty": ctq_empty,
            },
        },
        "totalCount": len(filtered),
        "rbqmEventCount": rbqm_count,
        "ctqEventCount": ctq_count,
        "ctqStoreEmpty": ctq_empty,
        "ctqEmptyNotice": CTQ_EMPTY_NOTICE if ctq_empty else None,
        "events": filtered,
    }


def build_combined_audit_export_json(
    document: dict[str, Any],
    *,
    exported_at: str | None = None,
) -> dict[str, Any]:
    stamp = exported_at or utc_export_stamp()
    filters = document["filters"]
    filename = combined_audit_filename(
        study_id=filters.get("studyId"),
        source_store=str(filters.get("sourceStore") or "all"),
        extension="json",
    )
    return {
        "ok": True,
        "format": "json",
        "filename": filename,
        "contentType": "application/json; charset=utf-8",
        "exportedAt": stamp,
        "fallbackActive": False,
        **document,
    }


def _escape_markdown_segment(segment: str) -> str:
    escaped = segment
    for ch in ("\\", "|", "`", "*", "_", "[", "]", "<", ">", "#"):
        escaped = escaped.replace(ch, f"\\{ch}")
    return escaped


def escape_markdown_inline(value: object) -> str:
    """Escape Markdown syntax while preserving line breaks via <br> for table cells."""
    if isinstance(value, bool):
        text = "true" if value else "false"
    elif value is None:
        text = "null"
    elif isinstance(value, (int, float)):
        if isinstance(value, float) and value.is_integer():
            text = str(int(value))
        else:
            text = json.dumps(value, ensure_ascii=False)
    elif isinstance(value, str):
        text = value
    else:
        text = json.dumps(value, ensure_ascii=False, sort_keys=True)

    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    return "<br>".join(_escape_markdown_segment(part) for part in normalized.split("\n"))


def _safe_fence(rendered: str, info: str) -> list[str]:
    longest_run = 0
    current = 0
    for ch in rendered:
        if ch == "`":
            current += 1
            if current > longest_run:
                longest_run = current
        else:
            current = 0
    fence = "`" * max(3, longest_run + 1)
    return [f"{fence}{info}", rendered, fence]


def _safe_json_fence(payload: object) -> list[str]:
    rendered = json.dumps(payload, ensure_ascii=False, indent=2, sort_keys=True)
    return _safe_fence(rendered, "json")


def _safe_text_fence(text: str) -> list[str]:
    normalized = text.replace("\r\n", "\n").replace("\r", "\n")
    return _safe_fence(normalized, "text")


def render_combined_audit_markdown(
    document: dict[str, Any],
    *,
    exported_at: str,
) -> str:
    """Render deterministic, fully-escaped Markdown twin of the combined audit."""
    filters = document["filters"]
    events = document["events"]
    lines: list[str] = [
        f"# {COMBINED_AUDIT_WATERMARK}",
        "",
        "## 归档元数据",
        f"- isSynthetic: {escape_markdown_inline(document['isSynthetic'])}",
        f"- dataSourceMode: {escape_markdown_inline(document['dataSourceMode'])}",
        f"- readOnly: {escape_markdown_inline(document['readOnly'])}",
        f"- writesBack: {escape_markdown_inline(document['writesBack'])}",
        f"- physicalSeparationMaintained: {escape_markdown_inline(document['physicalSeparationMaintained'])}",
        f"- part11Certified: {escape_markdown_inline(document['part11Certified'])}",
        f"- aiSummaryDisabled: {escape_markdown_inline(document['aiSummaryDisabled'])}",
        f"- exportedAt: {escape_markdown_inline(exported_at)}",
        f"- disclaimer: {escape_markdown_inline(document['disclaimer'])}",
        f"- nonPart11Notice: {escape_markdown_inline(document['nonPart11Notice'])}",
        "",
        "## 筛选条件与双存储计数",
        f"- filter.studyId: {escape_markdown_inline(filters.get('studyId'))}",
        f"- filter.sourceStore: {escape_markdown_inline(filters.get('sourceStore'))}",
        f"- filter.action: {escape_markdown_inline(filters.get('action'))}",
        f"- filter.entityId: {escape_markdown_inline(filters.get('entityId'))}",
        f"- totalCount: {document['totalCount']}",
        f"- rbqmEventCount: {document['rbqmEventCount']}",
        f"- ctqEventCount: {document['ctqEventCount']}",
        f"- ctqStoreEmpty: {escape_markdown_inline(document['ctqStoreEmpty'])}",
        f"- ctqStoreStatus: {escape_markdown_inline(document['stores']['ctq']['storeStatus'])}",
    ]
    if document.get("ctqEmptyNotice"):
        lines.append(f"- ctqEmptyNotice: {escape_markdown_inline(document['ctqEmptyNotice'])}")

    lines.extend(["", "## 联合审计时间线（只读）"])
    if not events:
        lines.append("")
        lines.append("当前筛选条件下匹配 0 条审计事件（确定性空归档）。")
        lines.append("")
        return "\n".join(lines)

    lines.extend([
        "",
        "| 时间 (UTC) | 来源存储 | 事件 ID | 研究号 | 主体 / 版本 ID | 操作类型 | 操作者 | 说明 |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ])
    for item in events:
        entity_col = item["entityId"]
        if item.get("versionId") and item["versionId"] != entity_col:
            entity_col = f"{entity_col} / {item['versionId']}"
        lines.append(
            "| "
            + " | ".join([
                escape_markdown_inline(item["timestamp"]),
                f"{escape_markdown_inline(item['sourceStoreLabel'])} ({escape_markdown_inline(item['sourceStore'])})",
                escape_markdown_inline(item["eventId"]),
                escape_markdown_inline(item["studyId"]),
                escape_markdown_inline(entity_col),
                escape_markdown_inline(item["action"]),
                escape_markdown_inline(item["actorName"]),
                escape_markdown_inline(item["description"]),
            ])
            + " |"
        )

    lines.extend(["", "## 事件完整溯源明细"])
    for index, item in enumerate(events, start=1):
        lines.extend([
            "",
            f"### {index}. {escape_markdown_inline(item['eventId'])} ({escape_markdown_inline(item['sourceStore'])})",
            f"- sourceStore: {escape_markdown_inline(item['sourceStore'])}",
            f"- sourceStoreLabel: {escape_markdown_inline(item['sourceStoreLabel'])}",
            f"- timestamp: {escape_markdown_inline(item['timestamp'])}",
            f"- studyId: {escape_markdown_inline(item['studyId'])}",
            f"- entityId: {escape_markdown_inline(item['entityId'])}",
            f"- versionId: {escape_markdown_inline(item.get('versionId'))}",
            f"- action: {escape_markdown_inline(item['action'])}",
            f"- rawEventType: {escape_markdown_inline(item['rawEventType'])}",
            f"- actorName: {escape_markdown_inline(item['actorName'])}",
            f"- actorRole: {escape_markdown_inline(item['actorRole'])}",
            f"- configVersion: {escape_markdown_inline(item.get('configVersion'))}",
            f"- inputBatchHash: {escape_markdown_inline(item.get('inputBatchHash'))}",
            f"- sourceHash: {escape_markdown_inline(item.get('sourceHash'))}",
            *(
                ["- description:", *_safe_text_fence(item["description"])]
                if ("\n" in item["description"] or "\r" in item["description"])
                else [f"- description: {escape_markdown_inline(item['description'])}"]
            ),
            "- before:",
            *_safe_json_fence(item.get("before") or {}),
            "- after:",
            *_safe_json_fence(item.get("after") or {}),
            "- details:",
            *_safe_json_fence(item.get("details") or {}),
        ])

    lines.append("")
    return "\n".join(lines)

"""Read-only entry that shows the two threshold stores side by side."""

from datetime import datetime, timezone

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from src.api.http_contracts import query_bytes

from src.ctq.service import PlanError, get_active, list_versions
from src.rbqm.service import RbqmError, envelope, get_store
from src.rbqm.synthetic import DISCLAIMER
from src.threshold_sources import (
    AuditQueryError,
    build_threshold_source_audit,
    parse_audit_query,
    read_threshold_sources,
    render_threshold_source_audit_markdown,
)

router = APIRouter()


def _fail(error: RbqmError) -> JSONResponse:
    return JSONResponse(status_code=error.status, content={
        "ok": False,
        "code": error.code,
        "message": error.message,
        "missing": error.missing,
        "fieldErrors": error.field_errors,
        "status": error.current_status,
        "dataSourceMode": "synthetic",
        "isSynthetic": True,
        "disclaimer": DISCLAIMER,
        "fallbackActive": False,
        "configVersion": get_store().config_version,
        "inputBatchHash": get_store().input_batch_hash,
    })


@router.get("/api/rbqm/risks/{risk_id}/threshold-sources")
def threshold_sources(risk_id: str):
    try:
        detail = get_store().risk_detail(risk_id)
        versions = get_store().thresholds()["versions"]
        risk = detail["risk"]
        study_id = risk.get("studyId")
        plans = list_versions(study_id)["versions"] if isinstance(study_id, str) and study_id else []
        payload = read_threshold_sources(risk, versions, plans)
    except RbqmError as error:
        return _fail(error)
    return envelope(payload)


def _audit_error(error: AuditQueryError) -> JSONResponse:
    return _fail(RbqmError(422, error.code, error.message))


def _active_plan_for(study_id: str) -> dict | None:
    """Active approved CtQ plan for this study only. Another study's plan is ignored."""
    try:
        payload = get_active(study_id)
    except PlanError:
        return None
    active = payload.get("active") if isinstance(payload, dict) else None
    if not isinstance(active, dict):
        return None
    if active.get("studyCode") != study_id:
        return None
    if active.get("status") != "approved" or active.get("approvalStatus") != "approved":
        return None
    return active


def _latest_rbqm_version(study_id: str) -> dict | None:
    """Last stored threshold version whose studyId is exactly this study."""
    versions = get_store().thresholds()["versions"]
    matched = [
        version
        for version in versions
        if isinstance(version, dict) and version.get("studyId") == study_id
    ]
    if not matched:
        return None
    latest = matched[-1]
    if latest.get("studyId") != study_id:
        return None
    return latest


def _audit_document(query):
    exported_at = None
    if query.export:
        exported_at = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return build_threshold_source_audit(
        query.study_id,
        _active_plan_for(query.study_id),
        _latest_rbqm_version(query.study_id),
        diff_category=query.diff_category,
        exported_at=exported_at,
    )


def _audit_response(request: Request, *, export_route: bool):
    raw = query_bytes(request)
    try:
        if raw is None:
            raise AuditQueryError("INVALID_AUDIT_QUERY", "跨源核对查询参数格式非法，已拒绝请求。")
        query = parse_audit_query(bytes(raw), export_route=export_route)
        document = _audit_document(query)
    except AuditQueryError as error:
        return _audit_error(error)
    except RbqmError as error:
        return _fail(error)
    except PlanError as error:
        return _fail(RbqmError(422, error.code, error.message))
    if query.export:
        if query.format == "markdown":
            return Response(
                status_code=200,
                content=render_threshold_source_audit_markdown(document),
                media_type="text/markdown; charset=utf-8",
                headers={
                    "Content-Disposition": f'attachment; filename="rbqm-threshold-source-audit-{query.study_id}.md"',
                },
            )
        return JSONResponse(
            status_code=200,
            content=document,
            headers={
                "Content-Disposition": f'attachment; filename="rbqm-threshold-source-audit-{query.study_id}.json"',
            },
        )
    return envelope(document)


@router.get("/api/rbqm/threshold-sources/audit-checklist/export")
def export_threshold_source_audit(request: Request):
    return _audit_response(request, export_route=True)


@router.get("/api/rbqm/threshold-sources/audit-checklist")
def threshold_source_audit(request: Request):
    return _audit_response(request, export_route=False)

"""Read-only API routes for study-level QTL predictive breach monitoring."""

from __future__ import annotations

from datetime import datetime, timezone

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response

from src.rbqm.qtl_predictive import (
    evaluate_qtl_monitor,
    parse_qtl_monitor_query,
    qtl_monitor_export_filename,
    render_qtl_monitor_markdown,
)
from src.rbqm.service import RbqmError, envelope, get_store
from src.rbqm.synthetic import DISCLAIMER

router = APIRouter()


def _utc_export_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _fail(error: RbqmError) -> JSONResponse:
    config_version, input_batch_hash = get_store().metadata()
    return JSONResponse(
        status_code=error.status,
        content={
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
            "configVersion": config_version,
            "inputBatchHash": input_batch_hash,
        },
    )


@router.get("/api/rbqm/qtl-monitor")
def qtl_monitor(request: Request):
    raw_query = request.scope.get("query_string", b"")
    try:
        query = parse_qtl_monitor_query(raw_query, export_route=False)
        document = evaluate_qtl_monitor(query)
    except RbqmError as error:
        return _fail(error)
    return envelope(document)


@router.get("/api/rbqm/qtl-monitor/export")
def qtl_monitor_export(request: Request):
    raw_query = request.scope.get("query_string", b"")
    try:
        query = parse_qtl_monitor_query(raw_query, export_route=True)
        document = evaluate_qtl_monitor(query)
    except RbqmError as error:
        return _fail(error)

    exported_at = _utc_export_stamp()
    export_format = query.export_format or "json"
    filename = qtl_monitor_export_filename(
        query.study_id,
        query.source_store,
        query.scenario_id,
        export_format,
    )
    if export_format == "markdown":
        markdown = render_qtl_monitor_markdown(document, exported_at=exported_at)
        return Response(
            status_code=200,
            content=markdown,
            media_type="text/markdown; charset=utf-8",
            headers={
                "Content-Disposition": f'attachment; filename="{filename}"',
            },
        )

    config_version, input_batch_hash = get_store().metadata()
    payload = {
        "ok": True,
        "format": "json",
        "exportedAt": exported_at,
        "fallbackActive": False,
        "configVersion": config_version,
        "inputBatchHash": input_batch_hash,
        **document,
    }
    return JSONResponse(
        status_code=200,
        content=payload,
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
        },
    )

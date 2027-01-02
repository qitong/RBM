"""Read-only API routes for the synthetic CSM sample-size-adjusted funnel plot."""

from __future__ import annotations

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response

from src.rbqm.csm_funnel import (
    csm_funnel_export_filename,
    evaluate_registered_csm_funnel,
    parse_csm_funnel_query,
    render_csm_funnel_markdown,
)
from src.rbqm.service import RbqmError, envelope, get_store
from src.rbqm.synthetic import DISCLAIMER

router = APIRouter()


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


def _handle_funnel(request: Request, *, export_route: bool):
    raw_query = request.scope.get("query_string", b"")
    try:
        query = parse_csm_funnel_query(raw_query, export_route=export_route)
        document = evaluate_registered_csm_funnel(
            query["studyId"],
            query["metric"],
            overdispersion_method=query["overdispersionMethod"],
        )
    except RbqmError as error:
        return _fail(error)

    if export_route:
        export_format = query["format"]
        filename = csm_funnel_export_filename(query["studyId"], query["metric"], export_format)
        if export_format == "markdown":
            return Response(
                status_code=200,
                content=render_csm_funnel_markdown(document),
                media_type="text/markdown; charset=utf-8",
                headers={"Content-Disposition": f'attachment; filename="{filename}"'},
            )
        return JSONResponse(
            status_code=200,
            content=document,
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )

    return envelope(document)


@router.get("/api/rbqm/csm/funnel")
def get_csm_funnel(request: Request):
    return _handle_funnel(request, export_route=False)


@router.get("/api/rbqm/csm/funnel/export")
def export_csm_funnel(request: Request):
    return _handle_funnel(request, export_route=True)

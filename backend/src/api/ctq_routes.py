import re

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field

from src.ctq.archive import (
    build_ctq_archive,
    parse_archive_query,
    safe_archive_token,
)
from src.ctq.extractor import DISCLAIMER, ExtractionError, extract_protocol
from src.ctq.service import (
    PlanError,
    approve_draft,
    create_draft,
    get_active,
    list_versions,
    reject_draft,
    rollback_active,
)
from src.ctq.usdm_preview import (
    PROTOTYPE_DISCLAIMER,
    UsdmValidationError,
    parse_usdm_bytes_for_draft,
    preview_usdm_bytes,
)
from src.ctq.version_preview import (
    BLOCKING_LABEL,
    PreviewBlockedError,
    list_preview_scenarios,
    preview_version_impact,
)

router = APIRouter()


class ExtractIn(BaseModel):
    protocolText: str


class DecisionIn(BaseModel):
    candidateId: str
    accept: bool
    warningThreshold: float | None = None
    actionThreshold: float | None = None
    monitoringMethod: str | None = None


class ApproveIn(BaseModel):
    operator: str
    decisions: list[DecisionIn] = Field(default_factory=list)


class RejectIn(BaseModel):
    operator: str
    reason: str


class RollbackIn(BaseModel):
    operator: str
    reason: str
    studyCode: str | None = None


def _fail(status: int, code: str, message: str) -> JSONResponse:
    return JSONResponse(status_code=status, content={
        "ok": False,
        "code": code,
        "message": message,
        "dataSourceMode": "synthetic",
        "disclaimer": DISCLAIMER,
    })


def _from_plan_error(error: PlanError) -> JSONResponse:
    return _fail(error.status, error.code, error.message)


def _archive_fail(error: PlanError) -> JSONResponse:
    return JSONResponse(status_code=error.status, content={
        "ok": False,
        "code": error.code,
        "message": error.message,
        "dataSourceMode": "synthetic",
        "isSynthetic": True,
        "readOnly": True,
        "writesBack": False,
        "fallbackActive": False,
        "disclaimer": DISCLAIMER,
    })


def _raw_query_string(request: Request) -> str:
    raw = request.scope.get("query_string", b"")
    if isinstance(raw, bytes):
        return raw.decode("latin-1")
    return "" if raw is None else str(raw)


def _reject_encoded_archive_version(request: Request, version_id: str) -> None:
    raw = request.scope.get("raw_path", b"")
    text = raw.decode("latin-1") if isinstance(raw, bytes) else ""
    matched = re.fullmatch(r"/api/ctq/versions/([^?]*)/export", text)
    if matched is None:
        raise PlanError(422, "INVALID_VERSION_ID", "监测计划归档版本号含空白或编码，已拒绝请求。")
    segment = matched.group(1)
    if (
        segment != version_id
        or "%" in segment
        or "+" in segment
        or segment == ""
        or any(char.isspace() for char in segment)
    ):
        raise PlanError(422, "INVALID_VERSION_ID", "监测计划归档版本号含空白或编码，已拒绝请求。")


@router.post("/api/ctq/extract")
def extract(body: ExtractIn):
    try:
        parsed = extract_protocol(body.protocolText)
    except ExtractionError as error:
        return _fail(422, error.code, error.message)
    except Exception:
        return _fail(500, "EXTRACT_FAILED", "提取失败，未生成候选或监测计划")
    return create_draft(parsed)


@router.post("/api/ctq/drafts/{draft_id}/approve")
def approve(draft_id: str, body: ApproveIn):
    try:
        return approve_draft(
            draft_id,
            body.operator,
            [item.model_dump() for item in body.decisions],
        )
    except PlanError as error:
        return _from_plan_error(error)


@router.post("/api/ctq/drafts/{draft_id}/reject")
def reject(draft_id: str, body: RejectIn):
    try:
        return reject_draft(draft_id, body.operator, body.reason)
    except PlanError as error:
        return _from_plan_error(error)


@router.post("/api/ctq/active/rollback")
def rollback(body: RollbackIn):
    try:
        return rollback_active(body.operator, body.reason, body.studyCode)
    except PlanError as error:
        return _from_plan_error(error)


@router.get("/api/ctq/active")
def active(studyCode: str | None = None):
    try:
        return get_active(studyCode)
    except PlanError as error:
        return _from_plan_error(error)


@router.get("/api/ctq/versions")
def versions(studyCode: str | None = None):
    return list_versions(studyCode)


@router.get("/api/ctq/versions/{version_id}/export")
def export_approved_plan(version_id: str, request: Request):
    try:
        selected_format, study_code = parse_archive_query(_raw_query_string(request))
        _reject_encoded_archive_version(request, version_id)
        document = build_ctq_archive(version_id, study_code)
    except PlanError as error:
        return _archive_fail(error)
    token = safe_archive_token(str(document["versionId"]))
    if selected_format == "json":
        filename = f"ctq-plan-{token}.json"
        return JSONResponse(
            status_code=200,
            content=document,
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    filename = f"ctq-plan-{token}.md"
    return Response(
        content=document["markdown"],
        media_type="text/markdown; charset=utf-8",
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


def _from_preview_blocked(error: PreviewBlockedError) -> JSONResponse:
    return JSONResponse(status_code=error.status, content={
        "ok": False,
        "isSynthetic": True,
        "dataSourceMode": "synthetic",
        "readOnly": True,
        "autoApplied": False,
        "comparable": False,
        "code": error.code,
        "blockingLabel": BLOCKING_LABEL,
        "message": error.message,
        "disclaimer": DISCLAIMER,
    })


@router.get("/api/ctq/version-preview/scenarios")
def preview_scenarios(request: Request):
    raw_query = request.url.query
    items = list(request.query_params.multi_items())
    try:
        if raw_query:
            segments = raw_query.split("&")
            if any(not seg or "=" not in seg for seg in segments) or len(segments) != len(items):
                raise PreviewBlockedError("INVALID_QUERY_PARAM", "场景查询参数格式无效")
        seen_keys: set[str] = set()
        study_filter: str | None = None
        for key, value in items:
            if key != "studyId":
                raise PreviewBlockedError("UNKNOWN_QUERY_PARAM", f"场景查询包含未知参数：{key}")
            if key in seen_keys:
                raise PreviewBlockedError("DUPLICATE_QUERY_PARAM", f"场景查询不能重复传入参数：{key}")
            seen_keys.add(key)
            study_filter = value
        return list_preview_scenarios(study_id=study_filter)
    except PreviewBlockedError as error:
        return _from_preview_blocked(error)


@router.post("/api/ctq/version-preview")
async def version_preview(request: Request):
    try:
        if request.url.query:
            raise PreviewBlockedError("UNKNOWN_QUERY_PARAM", "版本影响预演请求不支持 URL 查询参数")
        try:
            payload = await request.json()
        except Exception:
            payload = None
        return preview_version_impact(payload)
    except PreviewBlockedError as error:
        return _from_preview_blocked(error)


def _from_usdm_error(error: UsdmValidationError) -> JSONResponse:
    return JSONResponse(status_code=error.status, content={
        "ok": False,
        "valid": False,
        "code": error.code,
        "message": error.message,
        "experimental": True,
        "prototypeDisclaimer": PROTOTYPE_DISCLAIMER,
        "dataSourceMode": "synthetic",
        "isSynthetic": True,
        "readOnly": True,
        "writesBack": False,
        "autoApplied": False,
        "disclaimer": DISCLAIMER,
    })


@router.post("/api/ctq/usdm/preview")
async def usdm_preview(request: Request):
    try:
        if request.url.query:
            raise UsdmValidationError("UNKNOWN_QUERY_PARAM", "USDM 只读预检请求不支持 URL 查询参数")
        raw_bytes = await request.body()
        return preview_usdm_bytes(raw_bytes)
    except UsdmValidationError as error:
        return _from_usdm_error(error)


@router.post("/api/ctq/usdm/drafts")
async def usdm_create_draft(request: Request):
    try:
        if request.url.query:
            raise UsdmValidationError("UNKNOWN_QUERY_PARAM", "USDM 转草稿请求不支持 URL 查询参数")
        raw_bytes = await request.body()
        parsed = parse_usdm_bytes_for_draft(raw_bytes)
    except UsdmValidationError as error:
        return _from_usdm_error(error)

    draft = create_draft(parsed)
    explicit_metrics = {
        item["id"]: item["metric"]
        for item in parsed["candidates"]
        if "metric" in item
    }
    if explicit_metrics:
        draft = {
            **draft,
            "candidates": [
                {**candidate, "metric": explicit_metrics[candidate["id"]]}
                if candidate["id"] in explicit_metrics
                else candidate
                for candidate in draft["candidates"]
            ],
        }
    return {
        **draft,
        "experimental": True,
        "prototypeDisclaimer": PROTOTYPE_DISCLAIMER,
        "usdmVersion": parsed["usdmVersion"],
        "sourceFormat": "usdm_v4_minimal_subset",
        "autoApplied": False,
        "unmappedFields": parsed["unmappedFields"],
    }

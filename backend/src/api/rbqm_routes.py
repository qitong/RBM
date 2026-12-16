import re
from datetime import datetime, timezone
from typing import Annotated

from fastapi import APIRouter, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from src.rbqm.resource_optimizer import evaluate_resource_optimizer
from src.rbqm.review_pack import render_review_markdown
from src.rbqm.review_summary import render_review_summary_markdown
from src.rbqm.service import RbqmError, envelope, get_store
from src.rbqm.synthetic import DISCLAIMER

_EXPORT_FORMATS = frozenset({"json", "markdown"})
_SUMMARY_QUERY_KEYS = frozenset({"studyId", "format"})
_EXPORT_QUERY_KEYS = frozenset({"format"})

router = APIRouter()


class TransitionIn(BaseModel):
    toStatus: str
    operator: str
    operatorRole: str = "central_monitor"
    rootCause: str | None = None
    assignee: str | None = None
    dueDate: str | None = None
    actionSummary: str | None = None
    effectivenessNote: str | None = None


class ThresholdRuleIn(BaseModel):
    scope: str
    ctqId: str
    metric: str
    dimension: str
    unit: str
    warningThreshold: float
    actionThreshold: float
    weight: float
    rationale: str = ""


class ThresholdVersionIn(BaseModel):
    operator: str
    operatorRole: str = "rbqm_lead"
    rules: list[ThresholdRuleIn] = Field(default_factory=list)


class ObservationIn(BaseModel):
    studyId: str
    siteId: str
    metric: str
    value: float
    observedAt: str
    blindingSensitive: bool = False


class ExceedancesIn(BaseModel):
    operator: str
    observations: list[ObservationIn] = Field(default_factory=list)


class ConfirmCandidateIn(BaseModel):
    operator: str


def _raw_query_items(request: Request, *, code: str, message: str) -> list[tuple[str, str]]:
    raw_query = request.url.query
    items = list(request.query_params.multi_items())
    if raw_query:
        segments = raw_query.split("&")
        if any(not seg or "=" not in seg for seg in segments) or len(segments) != len(items):
            raise RbqmError(422, code, message)
    return items


def _reject_unknown_query_keys(items: list[tuple[str, str]], allowed: frozenset[str], message: str) -> None:
    for key, _val in items:
        if key not in allowed:
            raise RbqmError(422, "UNKNOWN_QUERY_PARAM", message)


def _selected_export_format(request: Request) -> str:
    formats = request.query_params.getlist("format")
    if len(formats) > 1:
        raise RbqmError(422, "DUPLICATE_FORMAT", "不支持重复传入多个 format 参数，请求已拒绝。")
    if len(formats) == 0:
        return "json"
    selected = formats[0]
    if selected not in _EXPORT_FORMATS:
        raise RbqmError(
            422,
            "INVALID_EXPORT_FORMAT",
            "format 仅支持字面量 json 或 markdown，非法参数已拒绝。",
        )
    return selected


def _reject_dirty_subject_id(subject_id: str) -> None:
    if (
        not isinstance(subject_id, str)
        or subject_id == ""
        or subject_id != subject_id.strip()
        or any(ch.isspace() for ch in subject_id)
    ):
        raise RbqmError(422, "INVALID_SUBJECT_ID", "复盘导出主体编号含空白或为空，请求已拒绝。")


def _safe_export_token(value: str) -> str:
    return re.sub(r"[^A-Za-z0-9._-]", "_", value)


def _utc_export_stamp() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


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


@router.get("/api/rbqm/study")
def study():
    return envelope(get_store().study_view())


@router.get("/api/rbqm/risks")
def risks():
    return envelope(get_store().risks())


@router.get("/api/rbqm/risks/{risk_id}")
def risk_detail(risk_id: str):
    try:
        return envelope(get_store().risk_detail(risk_id))
    except RbqmError as error:
        return _fail(error)


@router.post("/api/rbqm/risks/{risk_id}/transitions")
def transition(risk_id: str, body: TransitionIn):
    try:
        return envelope(get_store().transition(risk_id, body.model_dump()))
    except RbqmError as error:
        return _fail(error)


@router.get("/api/rbqm/tasks")
def tasks():
    return envelope(get_store().tasks())


@router.get("/api/rbqm/actions")
def actions():
    return envelope(get_store().actions())


@router.get("/api/rbqm/capa/efficiency")
def efficiency():
    return envelope(get_store().efficiency())


@router.get("/api/rbqm/audit")
def audit():
    return envelope(get_store().audits())


@router.get("/api/rbqm/thresholds")
def thresholds():
    return envelope(get_store().thresholds())


@router.post("/api/rbqm/thresholds")
def save_thresholds(body: ThresholdVersionIn):
    try:
        saved = get_store().save_thresholds(
            body.operator,
            body.operatorRole,
            [rule.model_dump() for rule in body.rules],
        )
    except RbqmError as error:
        return _fail(error)
    return envelope(saved)


@router.get("/api/rbqm/sites/comparison")
def comparison():
    return envelope(get_store().comparison())


@router.get("/api/rbqm/review-summary")
def review_summary(request: Request, studyId: str | None = None):
    _ = studyId
    try:
        items = _raw_query_items(
            request,
            code="INVALID_REVIEW_SUMMARY_QUERY",
            message="复盘汇总查询参数格式非法，已拒绝请求。",
        )
        _reject_unknown_query_keys(
            items,
            _SUMMARY_QUERY_KEYS,
            "复盘汇总仅支持可选单值 studyId 与可选单值 format 参数，未知查询参数已拒绝。",
        )
        selected_format = _selected_export_format(request)
        study_values = request.query_params.getlist("studyId")
        if len(study_values) > 1:
            raise RbqmError(
                422,
                "MULTIPLE_STUDY_FILTERS",
                "复盘汇总不支持重复传入多个 studyId 参数，请求已拒绝。",
            )
        selected_study = study_values[0] if len(study_values) == 1 else None
        summary = get_store().review_summary(study_id=selected_study)
        if selected_format == "json":
            return envelope(summary)
        exported_at = _utc_export_stamp()
        scope = summary.get("studyFilter") or "ALL"
        filename = f"rbm-synthetic-review-gap-checklist-{_safe_export_token(str(scope))}.md"
        markdown = render_review_summary_markdown(summary, exported_at=exported_at)
        return JSONResponse(
            status_code=200,
            content={
                "ok": True,
                "isSynthetic": True,
                "dataSourceMode": "synthetic",
                "readOnly": True,
                "autoInferenceDisabled": True,
                "siteScoringDisabled": True,
                "format": "markdown",
                "filename": filename,
                "contentType": "text/markdown; charset=utf-8",
                "exportedAt": exported_at,
                "studyFilter": scope,
                "markdown": markdown,
            },
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except RbqmError as error:
        return _fail(error)


_REVIEW_LIST_ALLOWED_PARAMS: frozenset[str] = frozenset({
    "studyId",
    "siteId",
    "hasEvidenceGap",
    "evidenceGapCode",
})


@router.get("/api/rbqm/reviews")
def list_reviews(
    request: Request,
    studyId: Annotated[list[str] | None, Query()] = None,
    siteId: Annotated[list[str] | None, Query()] = None,
    hasEvidenceGap: str | None = None,
    evidenceGapCode: str | None = None,
):
    _ = (studyId, siteId, hasEvidenceGap, evidenceGapCode)
    raw_query = request.url.query
    items = list(request.query_params.multi_items())
    try:
        if raw_query:
            segments = raw_query.split("&")
            if any(not seg or "=" not in seg for seg in segments) or len(segments) != len(items):
                raise RbqmError(
                    422,
                    "INVALID_REVIEW_LIST_QUERY",
                    "复盘筛选查询参数格式非法，已拒绝请求。",
                )
        for key, _val in items:
            if key not in _REVIEW_LIST_ALLOWED_PARAMS:
                raise RbqmError(
                    422,
                    "UNKNOWN_QUERY_PARAM",
                    "复盘筛选包含未知查询参数，请求已拒绝。",
                )
        raw_gap_flags = request.query_params.getlist("hasEvidenceGap")
        if len(raw_gap_flags) > 1:
            raise RbqmError(
                422,
                "MULTIPLE_EVIDENCE_GAP_FLAGS",
                "复盘筛选不支持重复传入多个 hasEvidenceGap 参数，请求已拒绝。",
            )
        if len(raw_gap_flags) == 1:
            if raw_gap_flags[0] == "true":
                parsed_has_gap: bool | None = True
            elif raw_gap_flags[0] == "false":
                parsed_has_gap = False
            else:
                raise RbqmError(
                    422,
                    "INVALID_EVIDENCE_GAP_FLAG",
                    "复盘筛选 hasEvidenceGap 仅支持字面量 true 或 false，非法参数已拒绝。",
                )
        else:
            parsed_has_gap = None
        gap_code_values = request.query_params.getlist("evidenceGapCode")
        if len(gap_code_values) > 1:
            raise RbqmError(
                422,
                "MULTIPLE_EVIDENCE_GAP_CODES",
                "复盘筛选不支持重复传入多个 evidenceGapCode 参数，请求已拒绝。",
            )
        selected_gap_code = gap_code_values[0] if len(gap_code_values) == 1 else None
        study_values = request.query_params.getlist("studyId")
        site_values = request.query_params.getlist("siteId")
        return envelope(
            get_store().list_reviews(
                study_ids=study_values or None,
                site_ids=site_values or None,
                has_evidence_gap=parsed_has_gap,
                evidence_gap_code=selected_gap_code,
            )
        )
    except RbqmError as error:
        return _fail(error)


@router.get("/api/rbqm/reviews/{subject_id}/export")
def export_review_pack(subject_id: str, request: Request):
    try:
        items = _raw_query_items(
            request,
            code="INVALID_REVIEW_EXPORT_QUERY",
            message="复盘导出查询参数格式非法，已拒绝请求。",
        )
        _reject_unknown_query_keys(
            items,
            _EXPORT_QUERY_KEYS,
            "复盘导出仅支持可选单值 format 参数，未知查询参数已拒绝。",
        )
        selected_format = _selected_export_format(request)
        _reject_dirty_subject_id(subject_id)
        exported = get_store().export_review_pack(subject_id)
    except RbqmError as error:
        return _fail(error)
    safe_name = _safe_export_token(str(exported["subjectId"]))
    if selected_format == "json":
        return JSONResponse(
            status_code=200,
            content=exported,
            headers={
                "Content-Disposition": f'attachment; filename="rbqm-review-{safe_name}.json"',
            },
        )
    filename = f"rbqm-review-{safe_name}.md"
    markdown = render_review_markdown(exported)
    return JSONResponse(
        status_code=200,
        content={
            "ok": True,
            "isSynthetic": True,
            "dataSourceMode": "synthetic",
            "readOnly": True,
            "autoInferenceDisabled": True,
            "siteScoringDisabled": True,
            "format": "markdown",
            "filename": filename,
            "contentType": "text/markdown; charset=utf-8",
            "exportedAt": exported["exportedAt"],
            "subjectId": exported["subjectId"],
            "markdown": markdown,
        },
        headers={"Content-Disposition": f'attachment; filename="{filename}"'},
    )


@router.get("/api/rbqm/reviews/{subject_id}")
def review_pack(subject_id: str):
    try:
        return envelope(get_store().review_pack(subject_id))
    except RbqmError as error:
        return _fail(error)


@router.get("/api/rbqm/study-candidates")
def study_candidates():
    return envelope(get_store().study_candidate_view())


@router.post("/api/rbqm/site-exceedances")
def site_exceedances(body: ExceedancesIn):
    try:
        recorded = get_store().record_site_exceedances(
            body.operator,
            [row.model_dump() for row in body.observations],
        )
    except RbqmError as error:
        return _fail(error)
    return envelope(recorded)


@router.post("/api/rbqm/study-candidates/{candidate_id}/confirm")
def confirm_study_candidate(candidate_id: str, body: ConfirmCandidateIn):
    try:
        confirmed = get_store().confirm_study_candidate(candidate_id, body.operator)
    except RbqmError as error:
        return _fail(error)
    return envelope(confirmed)


@router.get("/api/rbqm/resource-optimizer")
def resource_optimizer(
    request: Request,
    studyId: str = "SYN-STUDY-OPT-001",
    maxSignals: str | None = None,
):
    raw_studies = request.query_params.getlist("studyId")
    raw_signals = request.query_params.getlist("maxSignals")
    try:
        evaluated = evaluate_resource_optimizer(
            study_id=raw_studies if raw_studies else studyId,
            max_signals=raw_signals if raw_signals else maxSignals,
        )
    except RbqmError as error:
        return _fail(error)
    return envelope(evaluated)

import json
import re
from datetime import datetime, timezone
from typing import Annotated, Any

from fastapi import APIRouter, Query, Request
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, Field
from src.api.http_contracts import accepts_markdown, query_segments, raw_query

from src.rbqm.budget_brief import (
    budget_brief_filename,
    build_budget_brief,
    parse_budget_brief_query,
    render_budget_brief_markdown,
)
from src.rbqm.capa_evidence import (
    READINESS_CODES,
    capa_evidence_filename,
    encode_readiness_filter,
    render_capa_evidence_markdown,
)
from src.rbqm.combined_audit import (
    build_combined_audit,
    build_combined_audit_export_json,
    combined_audit_filename,
    parse_combined_audit_query,
    render_combined_audit_markdown,
)
from src.rbqm.resource_optimizer import evaluate_resource_optimizer
from src.rbqm.review_pack import render_review_markdown
from src.rbqm.review_summary import render_review_summary_markdown
from src.rbqm.service import RbqmError, envelope, get_store
from src.rbqm.synthetic import DISCLAIMER

_EXPORT_FORMATS = frozenset({"json", "markdown"})
_SUMMARY_QUERY_KEYS = frozenset({"studyId", "format", "raw"})
_EXPORT_QUERY_KEYS = frozenset({"format", "raw"})
_CAPA_EVIDENCE_QUERY_KEYS = frozenset({"studyId", "readiness", "format"})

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
    studyId: str | None = None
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


def _scope_query_string(request: Request) -> str:
    return raw_query(request)


def _parse_literal_export_query(
    request: Request,
    *,
    allowed: frozenset[str],
    malformed_code: str,
    malformed_message: str,
    unknown_message: str,
) -> tuple[str | None, str | None]:
    """Accept only unencoded literal keys and literal format values.

    Starlette decodes ``request.query_params`` before the handler runs, so a
    check on the decoded map treats ``%6darkdown`` as ``markdown``. This reads
    ``scope["query_string"]`` before that decoding.
    """
    segments = query_segments(request)
    if segments == []:
        return None, None
    if segments is None:
        raise RbqmError(422, malformed_code, malformed_message)
    seen: dict[str, str] = {}
    for key, value in segments:
        if "%" in key or "+" in key or key not in allowed:
            raise RbqmError(422, "UNKNOWN_QUERY_PARAM", unknown_message)
        if key in seen:
            if key == "format":
                raise RbqmError(422, "DUPLICATE_FORMAT", "不支持重复传入多个 format 参数，请求已拒绝。")
            if key == "raw":
                raise RbqmError(422, "DUPLICATE_RAW", "不支持重复传入多个 raw 参数，请求已拒绝。")
            raise RbqmError(
                422,
                "MULTIPLE_STUDY_FILTERS",
                "复盘汇总不支持重复传入多个 studyId 参数，请求已拒绝。",
            )
        if key == "format" and value not in _EXPORT_FORMATS:
            raise RbqmError(
                422,
                "INVALID_EXPORT_FORMAT",
                "format 仅支持字面量 json 或 markdown，非法参数已拒绝。",
            )
        if key == "raw" and value not in {"0", "1"}:
            raise RbqmError(422, "INVALID_RAW", "raw 仅支持字面量 0 或 1，非法参数已拒绝。")
        if key == "studyId" and ("%" in value or "+" in value):
            raise RbqmError(
                422,
                "NON_SYNTHETIC_STUDY",
                "仅允许汇总 SYN-* 完全合成研究复盘，非合成或格式非法研究号已拒绝。",
            )
        seen[key] = value
    if seen.get("format") == "json" and seen.get("raw") == "1":
        raise RbqmError(422, "CONFLICTING_EXPORT_FORMAT", "format=json 与 raw=1 不可同时使用。")
    return seen.get("format"), seen.get("studyId")


def _wants_raw_markdown(request: Request, selected_format: str | None) -> bool:
    raw = request.query_params.get("raw")
    return raw == "1" or (raw is None and selected_format != "json" and accepts_markdown(request))


def _parse_capa_evidence_query(request: Request) -> tuple[str, str | None, str | None]:
    """Literal studyId, readiness, and format. Encoded keys and values are rejected.

    A single readiness value keeps the existing single-status filter. Distinct
    repeated readiness values are an intersection. The same readiness value
    twice is rejected.
    """
    segments = query_segments(request)
    if segments == []:
        return "json", None, None
    if segments is None:
        raise RbqmError(422, "INVALID_CAPA_EVIDENCE_QUERY", "CAPA 闭环证据查询参数格式非法，已拒绝请求。")
    seen: dict[str, str] = {}
    readiness_values: list[str] = []
    for key, value in segments:
        if "%" in key or "+" in key or key not in _CAPA_EVIDENCE_QUERY_KEYS:
            raise RbqmError(
                422,
                "UNKNOWN_QUERY_PARAM",
                "CAPA 闭环证据仅支持可选 studyId、readiness 与 format 参数，未知查询参数已拒绝。",
            )
        if key == "readiness":
            if "%" in value or "+" in value or value not in READINESS_CODES:
                raise RbqmError(
                    422,
                    "INVALID_READINESS_FILTER",
                    "readiness 仅支持字面量就绪枚举，未知或编码筛选已拒绝。",
                )
            if value in readiness_values:
                raise RbqmError(
                    422,
                    "DUPLICATE_READINESS",
                    "CAPA 闭环证据不支持重复传入同一 readiness 条件，请求已拒绝。",
                )
            readiness_values.append(value)
            continue
        if key in seen:
            if key == "format":
                raise RbqmError(422, "DUPLICATE_FORMAT", "不支持重复传入多个 format 参数，请求已拒绝。")
            raise RbqmError(
                422,
                "MULTIPLE_STUDY_FILTERS",
                "CAPA 闭环证据不支持重复传入多个 studyId 参数，请求已拒绝。",
            )
        if key == "format" and value not in _EXPORT_FORMATS:
            raise RbqmError(
                422,
                "INVALID_EXPORT_FORMAT",
                "format 仅支持字面量 json 或 markdown，非法参数已拒绝。",
            )
        if key == "studyId" and ("%" in value or "+" in value):
            raise RbqmError(
                422,
                "NON_SYNTHETIC_STUDY",
                "仅允许核查 SYN-* 完全合成研究或字面量 ALL，非合成或编码研究号已拒绝。",
            )
        seen[key] = value
    return seen.get("format", "json"), seen.get("studyId"), encode_readiness_filter(readiness_values)


def _reject_encoded_export_subject(request: Request, subject_id: str) -> None:
    raw = request.scope.get("raw_path", b"")
    text = raw.decode("latin-1") if isinstance(raw, bytes) else ""
    marker = "/api/rbqm/reviews/"
    tail = "/export"
    if not text.startswith(marker) or not text.endswith(tail):
        raise RbqmError(422, "INVALID_SUBJECT_ID", "复盘导出主体编号含空白或为空，请求已拒绝。")
    segment = text[len(marker):-len(tail)]
    if (
        segment != subject_id
        or "%" in segment
        or "+" in segment
        or segment == ""
        or any(ch.isspace() for ch in segment)
    ):
        raise RbqmError(422, "INVALID_SUBJECT_ID", "复盘导出主体编号含空白或为空，请求已拒绝。")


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


class _DuplicateJsonKeyError(ValueError):
    def __init__(self, key: str) -> None:
        super().__init__(f"Duplicate JSON object key: {key}")
        self.key = key


def _reject_non_finite_json_constant(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant: {token}")


def _reject_duplicate_json_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, value in pairs:
        if key in obj:
            raise _DuplicateJsonKeyError(key)
        obj[key] = value
    return obj


def _fail(error: RbqmError) -> JSONResponse:
    config_version, input_batch_hash = get_store().metadata()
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
        "configVersion": config_version,
        "inputBatchHash": input_batch_hash,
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


@router.get("/api/rbqm/capa/evidence-readiness")
def capa_evidence_readiness(request: Request):
    try:
        selected_format, selected_study, selected_readiness = _parse_capa_evidence_query(request)
        document = get_store().capa_evidence_readiness(
            study_id=selected_study,
            readiness=selected_readiness,
        )
        if selected_format == "json":
            return envelope(document)
        exported_at = _utc_export_stamp()
        scope = str(document["studyFilter"])
        filename = capa_evidence_filename(scope, document.get("readinessFilter"), "md")
        markdown = render_capa_evidence_markdown(document, exported_at=exported_at)
        return Response(
            content=markdown,
            media_type="text/markdown; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except RbqmError as error:
        return _fail(error)


@router.get("/api/rbqm/audit")
def audit():
    return envelope(get_store().audits())


@router.get("/api/rbqm/audit/combined")
def audit_combined(request: Request):
    try:
        filters = parse_combined_audit_query(_scope_query_string(request))
        document = build_combined_audit(
            get_store(),
            study_id=filters["studyId"],
            source_store=str(filters["sourceStore"] or "all"),
            action=filters["action"],
            entity_id=filters["entityId"],
        )
        return envelope(document)
    except RbqmError as error:
        return _fail(error)


@router.get("/api/rbqm/audit/export.json")
def audit_export_json(request: Request):
    try:
        filters = parse_combined_audit_query(_scope_query_string(request))
        document = build_combined_audit(
            get_store(),
            study_id=filters["studyId"],
            source_store=str(filters["sourceStore"] or "all"),
            action=filters["action"],
            entity_id=filters["entityId"],
        )
        exported = build_combined_audit_export_json(document, exported_at=_utc_export_stamp())
        filename = str(exported["filename"])
        return JSONResponse(
            status_code=200,
            content=exported,
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except RbqmError as error:
        return _fail(error)


@router.get("/api/rbqm/audit/export.md")
def audit_export_markdown(request: Request):
    try:
        filters = parse_combined_audit_query(_scope_query_string(request))
        document = build_combined_audit(
            get_store(),
            study_id=filters["studyId"],
            source_store=str(filters["sourceStore"] or "all"),
            action=filters["action"],
            entity_id=filters["entityId"],
        )
        exported_at = _utc_export_stamp()
        filename = combined_audit_filename(
            study_id=filters["studyId"],
            source_store=str(filters["sourceStore"] or "all"),
            extension="md",
        )
        markdown = render_combined_audit_markdown(document, exported_at=exported_at)
        return Response(
            content=markdown,
            media_type="text/markdown; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except RbqmError as error:
        return _fail(error)


@router.get("/api/rbqm/thresholds")
def thresholds():
    return envelope(get_store().thresholds())


@router.post("/api/rbqm/thresholds")
async def save_thresholds(request: Request):
    raw_bytes = await request.body()
    store = get_store()
    try:
        try:
            payload = json.loads(
                raw_bytes.decode("utf-8"),
                parse_constant=_reject_non_finite_json_constant,
                object_pairs_hook=_reject_duplicate_json_keys,
            )
        except _DuplicateJsonKeyError as error:
            raise RbqmError(
                422,
                "THRESHOLD_INVALID",
                "阈值版本请求体包含重复 JSON 键，当前版本保持不变。",
                current_status=store.config_version,
                field_errors=[{"field": error.key, "code": "DUPLICATE_JSON_KEY"}],
            ) from error
        except (UnicodeDecodeError, ValueError, TypeError) as error:
            raise RbqmError(
                422,
                "THRESHOLD_INVALID",
                "阈值版本请求体包含非法 JSON 或非有限数值，当前版本保持不变。",
                current_status=store.config_version,
                field_errors=[{"field": "body", "code": "INVALID_JSON"}],
            ) from error
        if not isinstance(payload, dict):
            raise RbqmError(
                422,
                "THRESHOLD_INVALID",
                "阈值版本请求体必须为 JSON 对象，当前版本保持不变。",
                current_status=store.config_version,
                field_errors=[{"field": "body", "code": "INVALID_PAYLOAD"}],
            )
        operator = payload.get("operator")
        operator_role = payload["operatorRole"] if "operatorRole" in payload else "rbqm_lead"
        rules = payload.get("rules")
        if "studyId" in payload:
            raw_study_id = payload["studyId"]
            if raw_study_id is None:
                raise RbqmError(
                    422,
                    "THRESHOLD_INVALID",
                    "阈值版本未保存，当前版本保持不变。",
                    current_status=store.config_version,
                    field_errors=[{"field": "studyId", "code": "NON_SYNTHETIC_STUDY"}],
                )
            study_id = raw_study_id
        else:
            study_id = None
        saved = store.save_thresholds(
            operator,
            operator_role,
            rules,
            study_id=study_id,
        )
    except RbqmError as error:
        return _fail(error)
    except ValueError as error:
        return _fail(
            RbqmError(
                422,
                "THRESHOLD_INVALID",
                "阈值版本未保存，当前版本保持不变。",
                current_status=store.config_version,
                field_errors=[{"field": "body", "code": "VALUE_ERROR"}],
            )
        )
    return envelope(saved)


@router.get("/api/rbqm/sites/comparison")
def comparison():
    return envelope(get_store().comparison())


@router.get("/api/rbqm/review-summary")
def review_summary(request: Request, studyId: str | None = None):
    _ = studyId
    try:
        selected_format, selected_study = _parse_literal_export_query(
            request,
            allowed=_SUMMARY_QUERY_KEYS,
            malformed_code="INVALID_REVIEW_SUMMARY_QUERY",
            malformed_message="复盘汇总查询参数格式非法，已拒绝请求。",
            unknown_message="复盘汇总仅支持可选单值 studyId、format 与 raw 参数，未知查询参数已拒绝。",
        )
        summary = get_store().review_summary(study_id=selected_study)
        if selected_format != "markdown" and not _wants_raw_markdown(request, selected_format):
            return envelope(summary)
        exported_at = _utc_export_stamp()
        scope = summary.get("studyFilter") or "ALL"
        filename = f"rbm-synthetic-review-gap-checklist-{_safe_export_token(str(scope))}.md"
        markdown = render_review_summary_markdown(summary, exported_at=exported_at)
        if _wants_raw_markdown(request, selected_format):
            return Response(content=markdown, media_type="text/markdown; charset=utf-8",
                            headers={"Content-Disposition": f'attachment; filename="{filename}"'})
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
    items = list(request.query_params.multi_items())
    try:
        segments = query_segments(request)
        if segments is None or len(segments) != len(items):
            raise RbqmError(422, "INVALID_REVIEW_LIST_QUERY", "复盘筛选查询参数格式非法，已拒绝请求。")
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
        selected_format, _study = _parse_literal_export_query(
            request,
            allowed=_EXPORT_QUERY_KEYS,
            malformed_code="INVALID_REVIEW_EXPORT_QUERY",
            malformed_message="复盘导出查询参数格式非法，已拒绝请求。",
            unknown_message="复盘导出仅支持可选单值 format 与 raw 参数，未知查询参数已拒绝。",
        )
        _reject_encoded_export_subject(request, subject_id)
        _reject_dirty_subject_id(subject_id)
        exported = get_store().export_review_pack(subject_id)
    except RbqmError as error:
        return _fail(error)
    safe_name = _safe_export_token(str(exported["subjectId"]))
    if selected_format != "markdown" and not _wants_raw_markdown(request, selected_format):
        return JSONResponse(
            status_code=200,
            content=exported,
            headers={
                "Content-Disposition": f'attachment; filename="rbqm-review-{safe_name}.json"',
            },
        )
    filename = f"rbqm-review-{safe_name}.md"
    markdown = render_review_markdown(exported)
    if _wants_raw_markdown(request, selected_format):
        return Response(content=markdown, media_type="text/markdown; charset=utf-8",
                        headers={"Content-Disposition": f'attachment; filename="{filename}"'})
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


@router.get("/api/rbqm/resource-optimizer/budget-brief")
def resource_optimizer_budget_brief(request: Request):
    try:
        selected_format, spec = parse_budget_brief_query(raw_query(request))
        document = build_budget_brief(spec)
        if selected_format == "json":
            return envelope(document)
        exported_at = _utc_export_stamp()
        filename = budget_brief_filename(str(document["studyId"]))
        markdown = render_budget_brief_markdown(document, exported_at=exported_at)
        return Response(
            content=markdown,
            media_type="text/markdown; charset=utf-8",
            headers={"Content-Disposition": f'attachment; filename="{filename}"'},
        )
    except RbqmError as error:
        return _fail(error)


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

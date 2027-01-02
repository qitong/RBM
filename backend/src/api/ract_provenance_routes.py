"""GET-only synthetic inspection checklist."""

import json

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import JSONResponse, Response

from src.ctq.service import read_active_snapshot, read_draft_snapshot, store_path
from src.rbqm.ract_provenance import GAP_CODES, build_checklist, render_markdown
from src.rbqm.service import Store, envelope, get_store
from src.rbqm.synthetic import STUDY_ID

router = APIRouter(prefix="/api/rbqm/ract-coverage")


def _invalid_query(code: str, message: str) -> HTTPException:
    return HTTPException(status_code=422, detail={"code": code, "message": message})


def _parse_query(request: Request, *, exporting: bool) -> tuple[str, str]:
    allowed = {"studyId", "gap"}
    if exporting:
        allowed.add("format")
    raw = request.scope["query_string"]
    params = {}
    for part in raw.split(b"&") if raw else ():
        key, separator, value = part.partition(b"=")
        if not separator or not value or not part.isascii() or b"%" in part or b"+" in part:
            raise _invalid_query("INVALID_QUERY", "查询参数须使用非空字面量。")
        name = key.decode("ascii")
        if name not in allowed:
            raise _invalid_query("UNKNOWN_QUERY_PARAM", "查询包含未知参数。")
        if name in params:
            raise _invalid_query("DUPLICATE_QUERY_PARAM", "查询参数不允许重复。")
        params[name] = value.decode("ascii")
    if params.get("studyId", STUDY_ID) != STUDY_ID:
        raise _invalid_query("INVALID_STUDY_ID", "仅支持已登记的合成研究 SYN-STUDY-001。")
    gap = params.get("gap", "ALL")
    if gap not in ("ALL", "ANY", *GAP_CODES):
        raise _invalid_query("INVALID_GAP", "gap 须为 ALL、ANY 或已登记的缺口代码。")
    export_format = params.get("format", "json")
    if export_format not in ("json", "markdown"):
        raise _invalid_query("INVALID_EXPORT_FORMAT", "format 须为 json 或 markdown。")
    return gap, export_format


def _ensure_plan_readable() -> None:
    """Surface persisted-file failures without reloading or changing the live store."""
    try:
        saved = json.loads(store_path().read_text(encoding="utf-8"))
        if not isinstance(saved, dict) or not isinstance(saved.get("versions", {}), dict):
            raise ValueError("Invalid CtQ plan document")
    except FileNotFoundError:
        return
    except (OSError, ValueError) as error:
        raise HTTPException(status_code=503, detail={
            "code": "CTQ_PLAN_UNREADABLE", "message": "CtQ 监查计划文件无法读取。",
        }) from error


def _document(gap: str, store: Store) -> dict:
    _ensure_plan_readable()
    view = store.study_view()
    if view["study"]["studyId"] != STUDY_ID:
        raise HTTPException(status_code=503, detail={"code": "SYNTHETIC_STUDY_UNAVAILABLE"})
    plan = read_active_snapshot(STUDY_ID)
    if plan and plan.get("approvalStatus") != "approved":
        plan = None
    draft = read_draft_snapshot(plan.get("sourceDraftId")) if plan else None
    if draft and (draft.get("studyCode") != STUDY_ID or draft.get("sourceHash") != plan.get("sourceHash")):
        draft = None
    return build_checklist(view, plan, draft, gap)


@router.get("")
def ract_coverage(request: Request):
    gap, _ = _parse_query(request, exporting=False)
    store = get_store()
    return envelope(_document(gap, store), store)


@router.get("/export")
def export_ract_coverage(request: Request):
    gap, export_format = _parse_query(request, exporting=True)
    document = _document(gap, get_store())
    extension = "md" if export_format == "markdown" else "json"
    headers = {"Content-Disposition": f'attachment; filename="ract-coverage-{STUDY_ID}.{extension}"'}
    if export_format == "markdown":
        return Response(render_markdown(document), media_type="text/markdown", headers=headers)
    return JSONResponse(document, headers=headers)

"""Read-only entry that shows the two threshold stores side by side."""

from fastapi import APIRouter
from fastapi.responses import JSONResponse

from src.ctq.service import list_versions
from src.rbqm.service import RbqmError, envelope, get_store
from src.rbqm.synthetic import DISCLAIMER
from src.threshold_sources import read_threshold_sources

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
    except RbqmError as error:
        return _fail(error)
    risk = detail["risk"]
    study_id = risk.get("studyId")
    plans = list_versions(study_id)["versions"] if isinstance(study_id, str) and study_id else []
    return envelope(read_threshold_sources(risk, versions, plans))

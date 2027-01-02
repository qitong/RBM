"""Read-only checklist projections for the fixed synthetic RACT snapshot."""

from dataclasses import dataclass
from datetime import date
from typing import Any

from src.rbqm.synthetic import DISCLAIMER, STUDY_ID

SNAPSHOT_AS_OF = date.fromisoformat("2026-12-01")
STALE_GAP_CODE = "STALE_RECONCILIATION_OVER_CYCLE"
MISSING_FREQUENCY_CODE = "MISSING_RECONCILIATION_FREQUENCY"
INVALID_FREQUENCY_CODE = "INVALID_RECONCILIATION_FREQUENCY"
DEMO_THRESHOLD_NOTE = (
    "按各数据流约定的 reconciliationFrequencyDays 判定对账超期；"
    "未约定对账周期，无法按周期判定是否超期；非法周期也明确标缺，不冒用 30 天。"
    "覆盖统计仅反映记录存在性，不能用作 GCP 检查结论。"
)
GAP_CODES = (
    "MISSING_ASSESSMENT",
    "MISSING_MONITORING_CONTROL",
    "MISSING_PERIODIC_REVIEW",
    "ORPHAN_ASSESSMENT_LINK",
    "MISSING_PROVENANCE_META",
    "INVALID_RECONCILIATION_TIMESTAMP",
    STALE_GAP_CODE,
    MISSING_FREQUENCY_CODE,
    INVALID_FREQUENCY_CODE,
)


@dataclass(frozen=True)
class ProvenanceSource:
    source_id: str
    system: str
    origin: str
    third_party: bool
    last_reconciled_at: str | None
    reconciliation_frequency_days: Any = None


SOURCES = (
    ProvenanceSource("SYN-SRC-LAB-01", "合成中心实验室", "SYN-LAB-RESULTS", True, "2026-11-24", 7),
    ProvenanceSource("SYN-SRC-ECOA-01", "合成 eCOA, 日记平台", "SYN-ECOA-DIARY", True, "2026-10-20", 30),
    ProvenanceSource("SYN-PD-EXT-01", "", "SYN-THIRD-PARTY-PD", True, "2026-11-20", 30),
    ProvenanceSource("SYN-SRC-WEEKLY-01", "合成周频流", "SYN-WEEKLY", True, "2026-11-17", 7),
    ProvenanceSource("SYN-SRC-MONTHLY-01", "合成月频流", "SYN-MONTHLY", True, "2026-11-17", 30),
    ProvenanceSource("SYN-SRC-MISSING-14", "合成未约定流", "SYN-MISSING-14", True, "2026-11-17", None),
    ProvenanceSource("SYN-SRC-MISSING-45", "合成未约定流", "SYN-MISSING-45", True, "2026-10-17", None),
    ProvenanceSource("SYN-SRC-INVALID-0", "合成非法周期流", "SYN-INVALID-0", True, "2026-11-17", 0),
    ProvenanceSource("SYN-SRC-INVALID-NEG", "合成非法周期流", "SYN-INVALID-NEG", True, "2026-11-17", -7),
    ProvenanceSource("SYN-SRC-INVALID-BOOL", "合成非法周期流", "SYN-INVALID-BOOL", True, "2026-11-17", True),
)


def _calendar_date(value: str | None, as_of: date) -> date | None:
    if not isinstance(value, str) or not value:
        return None
    try:
        day = date.fromisoformat(value)
    except ValueError:
        return None
    return day if day.isoformat() == value and day <= as_of else None


def project_provenance(source: ProvenanceSource, as_of: date) -> dict[str, Any]:
    gaps = []
    if not source.system.strip() or not source.origin.strip():
        gaps.append("MISSING_PROVENANCE_META")
    reconciled = _calendar_date(source.last_reconciled_at, as_of)
    lag = (as_of - reconciled).days if reconciled is not None else None
    if lag is None:
        gaps.append("INVALID_RECONCILIATION_TIMESTAMP")
    frequency = source.reconciliation_frequency_days
    if frequency is None:
        gaps.append(MISSING_FREQUENCY_CODE)
        status = "未约定对账周期，无法按周期判定是否超期"
    elif not (isinstance(frequency, int) and not isinstance(frequency, bool) and frequency > 0):
        gaps.append(INVALID_FREQUENCY_CODE)
        status = "约定对账周期非法，无法按周期判定是否超期"
    elif lag is None:
        status = "对账日期无效，无法按周期判定是否超期"
    elif lag > frequency:
        gaps.append(STALE_GAP_CODE)
        status = f"对账滞后 {lag} 天，超过该流约定周期 {frequency} 天"
    else:
        status = f"对账滞后 {lag} 天，未超过该流约定周期 {frequency} 天"
    return {
        "sourceId": source.source_id,
        "sourceStore": "synthetic_fixture",
        "sourceSystemName": source.system,
        "linkedDataOrigin": source.origin,
        "isThirdParty": source.third_party,
        "lastReconciledAt": source.last_reconciled_at,
        "reconciliationLagDays": lag,
        "reconciliationFrequencyDays": frequency,
        "reconciliationStatusText": status,
        "provenanceGapCodes": gaps,
    }


def _coverage_row(store: str, row_id: str, ctq_id: str | None, title: str,
                  assessments: list[dict], controls: list[str], *, orphan: bool = False) -> dict:
    stamps = sorted({
        item["periodicReviewAt"] for item in assessments
        if _calendar_date(item.get("periodicReviewAt"), SNAPSHOT_AS_OF)
    })
    gaps = [
        code for missing, code in (
            (not assessments, "MISSING_ASSESSMENT"),
            (not controls, "MISSING_MONITORING_CONTROL"),
            (not stamps, "MISSING_PERIODIC_REVIEW"),
            (orphan, "ORPHAN_ASSESSMENT_LINK"),
        ) if missing
    ]
    return {
        "rowId": row_id, "ctqId": ctq_id, "title": title, "sourceStore": store,
        "assessmentIds": sorted(item["assessmentId"] for item in assessments),
        "monitoringControlIds": sorted(controls), "periodicReviewStamps": stamps,
        "hasAssessment": bool(assessments), "hasMonitoringControl": bool(controls),
        "hasPeriodicReviewStamp": bool(stamps), "coverageGapCodes": gaps,
    }


def _rbqm_rows(view: dict) -> list[dict]:
    ctqs = view["ctqs"]
    assessments = view["assessments"]
    ctq_ids = {item["ctqId"] for item in ctqs}
    rows = [
        _coverage_row(
            "rbqm", ctq["ctqId"], ctq["ctqId"], ctq["name"],
            [item for item in assessments if item.get("ctqId") == ctq["ctqId"]],
            [item["thresholdId"] for item in view["rules"]
             if item.get("ctqId") == ctq["ctqId"] and item.get("scope") in {"site_kri", "study_qtl"}],
        )
        for ctq in ctqs
    ]
    for item in sorted(assessments, key=lambda row: row["assessmentId"]):
        if item.get("ctqId") not in ctq_ids:
            rows.append(_coverage_row(
                "rbqm", item["assessmentId"], item.get("ctqId"), "悬空风险评估",
                [item], [], orphan=True,
            ))
    return rows


def _plan_rows(plan: dict, draft: dict | None) -> list[dict]:
    """Use only explicit links from the plan's own source draft."""
    candidates = (draft or {}).get("candidates", [])
    linked_ctqs = {item["id"]: item.get("linkedProcess") for item in candidates}
    approved = {item["candidateId"]: item for item in plan["rules"]}
    ctqs = {key: item for key, item in approved.items() if item["kind"] == "ctq"}
    controls: dict[str, list[str]] = {key: [] for key in ctqs}
    standalone = []
    for key, item in sorted(approved.items()):
        if item["kind"] in {"kri", "qtl"}:
            target = linked_ctqs.get(key)
            if target in controls:
                controls[target].append(key)
            else:
                standalone.append(_coverage_row(
                    "ctq_plan", key, target, item["title"], [], [key],
                ))
    return [
        _coverage_row("ctq_plan", key, key, item["title"], [], controls[key])
        for key, item in sorted(ctqs.items())
    ] + standalone


def _matches(codes: list[str], gap: str) -> bool:
    return gap == "ALL" or (bool(codes) if gap == "ANY" else gap in codes)


def build_checklist(view: dict, plan: dict | None, draft: dict | None, gap: str = "ALL") -> dict:
    rbqm = _rbqm_rows(view)
    rbqm_ctqs = [row for row in rbqm if "ORPHAN_ASSESSMENT_LINK" not in row["coverageGapCodes"]]
    covered = sum(row["hasMonitoringControl"] for row in rbqm_ctqs)
    total = len(rbqm_ctqs)
    coverage = [
        row for row in rbqm + (_plan_rows(plan, draft) if plan else [])
        if _matches(row["coverageGapCodes"], gap)
    ]
    projected_sources = [project_provenance(source, SNAPSHOT_AS_OF) for source in SOURCES]
    provenance = [row for row in projected_sources if _matches(row["provenanceGapCodes"], gap)]
    coverage_codes = [row["coverageGapCodes"] for row in coverage]
    provenance_codes = [row["provenanceGapCodes"] for row in provenance]
    return {
        "studyId": STUDY_ID, "asOfDate": SNAPSHOT_AS_OF.isoformat(), "gap": gap,
        "dataSourceMode": "synthetic", "isSynthetic": True, "disclaimer": DISCLAIMER,
        "ctqActiveVersionId": plan["versionId"] if plan else None,
        "demoThresholdNote": DEMO_THRESHOLD_NOTE,
        "rbqmControlCoverage": {"covered": covered, "total": total,
                                "percent": round(100 * covered / total, 1) if total else None},
        "counts": {
            "coverageRows": len(coverage), "coverageGapRows": sum(map(bool, coverage_codes)),
            "provenanceRows": len(provenance), "provenanceGapRows": sum(map(bool, provenance_codes)),
            **{code: sum(code in codes for codes in coverage_codes + provenance_codes) for code in GAP_CODES},
        },
        "coverageRows": coverage, "provenanceRows": provenance,
    }


_CELL_ESCAPES = {char: f"&#{ord(char)};" for char in r"&<>|\`*_[]~!,"}
_CELL_ESCAPES.update({"\n": "&#92;n", "\r": "&#92;r"})


def markdown_cell(value: Any) -> str:
    if value is None or value == "" or value == []:
        return "—"
    if isinstance(value, list):
        return ", ".join(markdown_cell(item) for item in value)
    if isinstance(value, bool):
        return str(value).lower()
    return str(value).translate(str.maketrans(_CELL_ESCAPES))


def _table(columns: tuple[str, ...], rows: list[dict]) -> list[str]:
    return [
        "| " + " | ".join(columns) + " |",
        "| " + " | ".join("---" for _ in columns) + " |",
        *["| " + " | ".join(markdown_cell(row[key]) for key in columns) + " |" for row in rows],
    ]


def render_markdown(document: dict) -> str:
    coverage = document["rbqmControlCoverage"]
    return "\n".join([
        "# RACT 覆盖与非 EDC 溯源",
        "", document["disclaimer"], "", document["demoThresholdNote"], "",
        f'- 合成研究 `{document["studyId"]}`',
        f'- 合成快照基准日 `{document["asOfDate"]}`',
        f'- 缺口筛选 `{document["gap"]}`',
        f'- CtQ 生效版本 {markdown_cell(document["ctqActiveVersionId"])}',
        f'- RBQM 控制覆盖（筛选前）{coverage["covered"]}/{coverage["total"]}'
        + (f'（{coverage["percent"]}%）' if coverage["percent"] is not None else ""),
        "", "## 当前筛选的统计", "", "| 项目 | 数量 |", "| --- | --- |",
        *[f"| `{name}` | {count} |" for name, count in document["counts"].items()],
        "", "## RACT 覆盖矩阵", "",
        *_table((
            "sourceStore", "rowId", "ctqId", "title", "hasAssessment", "assessmentIds",
            "hasMonitoringControl", "monitoringControlIds", "hasPeriodicReviewStamp",
            "periodicReviewStamps", "coverageGapCodes",
        ), document["coverageRows"]),
        "", "## Annex 2 非 EDC 溯源", "",
        *_table((
            "sourceStore", "sourceId", "sourceSystemName", "linkedDataOrigin",
            "isThirdParty", "lastReconciledAt", "reconciliationFrequencyDays",
            "reconciliationLagDays", "reconciliationStatusText", "provenanceGapCodes",
        ), document["provenanceRows"]),
        "",
    ])

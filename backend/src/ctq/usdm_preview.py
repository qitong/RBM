"""Deterministic read-only preview & explicit draft parser for synthetic CDISC USDM v4.0 minimal subset.

Experimental prototype (RBM-1228-F3 / qitong/RBM#75):
- Purely deterministic local JSON validation and mapping; zero LLM calls.
- Accepts ONLY fully synthetic (SYN-*) study identifiers and rejects forbidden real-world markers.
- Transparently collects valid unmapped USDM fields (e.g. studyDesigns, epochs, encounters)
  into ``unmappedFields`` without silently dropping them or blocking preview.
- Returns explicit ``NO_CANDIDATES`` when ``rbmExtensions`` declares no monitoring candidates
  (never invents rules or derives/fills thresholds).
- Preview is strictly read-only (zero writes to CtQ store or RBQM threshold store).
- Explicit draft creation uses the exact same validator and hands off to CtQ ``create_draft``
  as ``approvalStatus: "unapproved"``, preserving mandatory human approval gating.
"""

from __future__ import annotations

import hashlib
import json
import math
import re
from typing import Any

from src.ctq.extractor import DISCLAIMER, RBM_CATEGORY_IDS

USDM_SUPPORTED_VERSION = "4.0"

PROTOTYPE_DISCLAIMER = (
    "USDM v4.0 最小对齐子集实验性原型，非完整 CDISC CORE 认证；"
    "仅接受完全合成（SYN-*）研究数据，零 LLM 调用、零自动阈值推导、零自动批准。"
)

MAX_PAYLOAD_BYTES = 256 * 1024
MAX_NESTING_DEPTH = 12
MAX_NUMERIC_ABS = 1e15
MAX_CANDIDATES = 100
MAX_UNMAPPED_FIELDS = 200

_SYN_STUDY_RE = re.compile(r"^SYN-[A-Z0-9]+(?:-[A-Z0-9]+)+$")
_CANDIDATE_ID_RE = re.compile(r"^[A-Z]+-\d{2,}$")
_QTL_METRIC_RE = re.compile(r"^[A-Za-z][A-Za-z0-9_.-]{0,127}$")
_EXPLICIT_METRIC_PREFIXES = ("metric=", "metric:", "metric：")
_PERCENT_UNITS = frozenset({"%", "百分比"})

_FORBIDDEN_MARKERS = (
    "司美格鲁肽",
    "semaglutide",
)

_DOMAIN_MAP = {
    "知情同意": "INFORMED CONSENT",
    "入排标准": "INCLUSION EXCLUSION",
    "试验用药": "INVESTIGATIONAL PRODUCT",
    "安全性报告": "SAFETY REPORTING",
    "访视与检查": "PROCEDURES TESTS",
    "访视计划": "VISIT SCHEDULE",
    "合并用药": "CCMEDS",
    "其他": "OTHER",
}

_TOKEN_MAP = {
    "CONSENT": "INFORMED CONSENT",
    "ELIG": "INCLUSION EXCLUSION",
    "IMP": "INVESTIGATIONAL PRODUCT",
    "SAFETY": "SAFETY REPORTING",
    "PROCEDURE": "PROCEDURES TESTS",
    "VISIT": "VISIT SCHEDULE",
    "CONMED": "CCMEDS",
    "OTHER": "OTHER",
}

_KNOWN_USDM_ROOT_FIELDS = frozenset({
    "systemName",
    "systemVersion",
    "sourceSystem",
    "extensionAttributes",
    "instanceType",
    "notes",
})

_KNOWN_USDM_STUDY_FIELDS = frozenset({
    "name",
    "description",
    "label",
    "versions",
    "studyVersions",
    "studyProtocolVersions",
    "documentedBy",
    "studyDesigns",
    "epochs",
    "encounters",
    "activities",
    "objectives",
    "endpoints",
    "estimands",
    "eligibilityCriteria",
    "interventions",
    "indications",
    "arms",
    "cells",
    "studySites",
    "amendments",
    "scheduleTimelines",
    "biomedicalConcepts",
    "biomedicalConceptCategories",
    "biomedicalConceptSurrogates",
    "extensionAttributes",
    "instanceType",
    "notes",
    "versionIdentifier",
})

_ALLOWED_RBM_EXTENSION_KEYS = frozenset({"criticalData", "ctq", "kri", "qtl"})


class UsdmValidationError(Exception):
    """Deterministic fail-closed validation error for USDM minimal subset."""

    def __init__(self, code: str, message: str, status: int = 422):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def _reject_constant(token: str) -> Any:
    raise UsdmValidationError(
        "NON_FINITE_NUMBER",
        f"JSON 含非法非有限数值常量（{token}），已拒绝解析",
    )


def _strict_parse_int(token: str) -> int:
    digits = token.lstrip("+-")
    if len(digits) > 30:
        raise UsdmValidationError(
            "NUMERIC_OVERFLOW",
            "JSON 含超大整数溢出风险，已拒绝解析",
        )
    value = int(token)
    if abs(value) > MAX_NUMERIC_ABS:
        raise UsdmValidationError(
            "NUMERIC_OVERFLOW",
            "JSON 数值超出安全有限范围，已拒绝解析",
        )
    return value


def _strict_parse_float(token: str) -> float:
    if len(token) > 64:
        raise UsdmValidationError(
            "NUMERIC_OVERFLOW",
            "JSON 浮点字面量过长，已拒绝解析",
        )
    try:
        value = float(token)
    except (OverflowError, ValueError) as exc:
        raise UsdmValidationError(
            "NUMERIC_OVERFLOW",
            "JSON 数值超出有限浮点表示范围，已拒绝解析",
        ) from exc
    if not math.isfinite(value):
        raise UsdmValidationError(
            "NON_FINITE_NUMBER",
            "JSON 含非有限浮点数值（NaN/Infinity），已拒绝解析",
        )
    if abs(value) > MAX_NUMERIC_ABS:
        raise UsdmValidationError(
            "NUMERIC_OVERFLOW",
            "JSON 数值超出安全有限范围，已拒绝解析",
        )
    return value


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {}
    for key, value in pairs:
        if key in result:
            raise UsdmValidationError(
                "DUPLICATE_JSON_KEY",
                f"JSON 对象存在重复键名（{key}），已拒绝解析",
            )
        if not key or not key.strip():
            raise UsdmValidationError(
                "INVALID_JSON_KEY",
                "JSON 对象包含空白键名，已拒绝解析",
            )
        result[key] = value
    return result


def strict_json_loads(text: str) -> Any:
    if not isinstance(text, str) or not text.strip():
        raise UsdmValidationError("INVALID_JSON", "USDM JSON 文本为空，无法解析")
    if len(text.encode("utf-8")) > MAX_PAYLOAD_BYTES:
        raise UsdmValidationError(
            "PAYLOAD_TOO_LARGE",
            f"USDM JSON 体积超过上限（{MAX_PAYLOAD_BYTES // 1024} KB），已拒绝解析",
        )
    try:
        return json.loads(
            text,
            parse_constant=_reject_constant,
            parse_int=_strict_parse_int,
            parse_float=_strict_parse_float,
            object_pairs_hook=_reject_duplicate_keys,
        )
    except UsdmValidationError:
        raise
    except RecursionError as exc:
        raise UsdmValidationError(
            "NESTING_DEPTH_EXCEEDED",
            f"JSON 嵌套深度超过允许上限（{MAX_NESTING_DEPTH} 层），已拒绝解析",
        ) from exc
    except (json.JSONDecodeError, ValueError) as exc:
        raise UsdmValidationError(
            "INVALID_JSON",
            f"非法 JSON 语法，未能解析 USDM 文档：{exc}",
        ) from exc


def parse_usdm_request_bytes(raw_bytes: bytes) -> dict[str, Any]:
    """Decode HTTP request body into a validated USDM document dict.

    Supports three deterministic input forms:
    1. Wrapper ``{"usdmText": "<json string>"}`` (validates raw JSON text cleanly)
    2. Wrapper ``{"usdmJson": { ... }}``
    3. Direct USDM JSON object ``{"usdmVersion": "4.0", "study": { ... }}``
    """
    if not raw_bytes or not raw_bytes.strip():
        raise UsdmValidationError("INVALID_JSON", "请求体为空，请提供合成 USDM v4.0 JSON")
    if len(raw_bytes) > MAX_PAYLOAD_BYTES:
        raise UsdmValidationError(
            "PAYLOAD_TOO_LARGE",
            f"请求体体积超过上限（{MAX_PAYLOAD_BYTES // 1024} KB），已拒绝解析",
        )
    try:
        raw_text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError as exc:
        raise UsdmValidationError("INVALID_JSON", "请求体不是有效的 UTF-8 编码") from exc

    body = strict_json_loads(raw_text)
    if not isinstance(body, dict):
        raise UsdmValidationError("INVALID_USDM_DOCUMENT", "请求体必须为 JSON 对象")

    has_text = "usdmText" in body
    has_json = "usdmJson" in body

    if has_text and has_json:
        raise UsdmValidationError(
            "AMBIGUOUS_PAYLOAD",
            "不能同时传入 usdmText 与 usdmJson，请仅选择一种输入格式",
        )

    if has_text:
        extra = sorted(set(body.keys()) - {"usdmText"})
        if extra:
            raise UsdmValidationError(
                "UNKNOWN_WRAPPER_FIELD",
                f"包装请求包含不支持的字段：{', '.join(extra)}",
            )
        usdm_text = body["usdmText"]
        if not isinstance(usdm_text, str):
            raise UsdmValidationError("INVALID_JSON", "usdmText 必须为 JSON 字符串")
        doc = strict_json_loads(usdm_text)
        if not isinstance(doc, dict):
            raise UsdmValidationError("INVALID_USDM_DOCUMENT", "USDM 文档根节点必须为 JSON 对象")
        return doc

    if has_json:
        extra = sorted(set(body.keys()) - {"usdmJson"})
        if extra:
            raise UsdmValidationError(
                "UNKNOWN_WRAPPER_FIELD",
                f"包装请求包含不支持的字段：{', '.join(extra)}",
            )
        doc = body["usdmJson"]
        if not isinstance(doc, dict):
            raise UsdmValidationError("INVALID_USDM_DOCUMENT", "usdmJson 必须为 JSON 对象")
        return doc

    return body


def _check_depth_and_safety(node: Any, depth: int = 1) -> None:
    if depth > MAX_NESTING_DEPTH:
        raise UsdmValidationError(
            "NESTING_DEPTH_EXCEEDED",
            f"JSON 嵌套深度超过允许上限（{MAX_NESTING_DEPTH} 层），已拒绝解析",
        )
    if isinstance(node, str):
        lowered = node.lower()
        for marker in _FORBIDDEN_MARKERS:
            if marker.lower() in lowered:
                raise UsdmValidationError(
                    "FORBIDDEN_SOURCE_MARKER",
                    "USDM 文档包含禁止带入的真实方案/药名标记，已拒绝处理",
                )
        return
    if isinstance(node, bool) or node is None:
        return
    if isinstance(node, int):
        if abs(node) > MAX_NUMERIC_ABS:
            raise UsdmValidationError(
                "NUMERIC_OVERFLOW",
                "JSON 数值超出安全有限范围，已拒绝解析",
            )
        return
    if isinstance(node, float):
        if not math.isfinite(node):
            raise UsdmValidationError(
                "NON_FINITE_NUMBER",
                "JSON 含非有限浮点数值（NaN/Infinity），已拒绝解析",
            )
        if abs(node) > MAX_NUMERIC_ABS:
            raise UsdmValidationError(
                "NUMERIC_OVERFLOW",
                "JSON 数值超出安全有限范围，已拒绝解析",
            )
        return
    if isinstance(node, list):
        for item in node:
            _check_depth_and_safety(item, depth + 1)
        return
    if isinstance(node, dict):
        for key, value in node.items():
            if not isinstance(key, str) or not key.strip():
                raise UsdmValidationError("INVALID_JSON_KEY", "JSON 对象包含非法键名")
            _check_depth_and_safety(key, depth + 1)
            _check_depth_and_safety(value, depth + 1)
        return
    raise UsdmValidationError("INVALID_USDM_DOCUMENT", "USDM 文档包含不支持的数据类型")


def _canonical_source_hash(doc: dict[str, Any]) -> str:
    canonical = json.dumps(doc, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _validate_syn_study_code(raw: Any, field_name: str) -> str:
    if not isinstance(raw, str) or raw != raw.strip() or not _SYN_STUDY_RE.match(raw):
        raise UsdmValidationError(
            "NON_SYNTHETIC_STUDY_CODE",
            f"{field_name} 必须为以 SYN- 开头的完全合成研究编号（示例：SYN-STUDY-001）",
        )
    return raw


_STUDY_ID_KEYS = (
    "id",
    "studyId",
    "studyCode",
    "studyIdentifier",
    "identifier",
    "code",
    "value",
)
_STUDY_IDENTIFIER_ENTRY_KEYS = (
    "text",
    "studyIdentifier",
    "id",
    "identifier",
    "value",
    "studyCode",
    "studyId",
    "code",
)


def _collect_identifier_value(entry: Any, path: str, codes: list[str]) -> None:
    if isinstance(entry, str):
        codes.append(_validate_syn_study_code(entry, path))
    elif isinstance(entry, dict):
        present_keys = [key for key in _STUDY_IDENTIFIER_ENTRY_KEYS if key in entry]
        if not present_keys:
            raise UsdmValidationError(
                "NON_SYNTHETIC_STUDY_CODE",
                f"{path} 缺少有效的研究标识键（text/studyIdentifier/id）",
            )
        for key in present_keys:
            codes.append(_validate_syn_study_code(entry[key], f"{path}.{key}"))
    else:
        raise UsdmValidationError(
            "NON_SYNTHETIC_STUDY_CODE",
            f"{path} 格式非法，必须为 SYN-* 字符串或标识符对象",
        )


def _collect_identifier_entries(identifiers: Any, base_path: str, codes: list[str]) -> None:
    if not isinstance(identifiers, list) or len(identifiers) == 0:
        raise UsdmValidationError(
            "NON_SYNTHETIC_STUDY_CODE",
            f"{base_path} 必须为包含至少一个 SYN-* 研究编号的非空数组",
        )
    for idx, entry in enumerate(identifiers):
        _collect_identifier_value(entry, f"{base_path}[{idx}]", codes)


def _extract_study_code(doc: dict[str, Any], study: dict[str, Any]) -> str:
    codes: list[str] = []
    for key in _STUDY_ID_KEYS:
        if key in doc:
            _collect_identifier_value(doc[key], key, codes)
    if "studyIdentifiers" in doc:
        _collect_identifier_entries(doc["studyIdentifiers"], "studyIdentifiers", codes)

    for key in _STUDY_ID_KEYS:
        if key in study:
            _collect_identifier_value(study[key], f"study.{key}", codes)
    if "studyIdentifiers" in study:
        _collect_identifier_entries(study["studyIdentifiers"], "study.studyIdentifiers", codes)

    if not codes:
        raise UsdmValidationError(
            "MISSING_SYNTHETIC_STUDY_CODE",
            "缺少以 SYN- 开头的虚构研究编号（study.id 或 study.studyIdentifiers）",
        )
    unique_codes = list(dict.fromkeys(codes))
    if len(unique_codes) != 1:
        raise UsdmValidationError(
            "AMBIGUOUS_STUDY_CODE",
            f"存在多个不一致的研究编号（顶层/study 标识字段/studyIdentifiers）：{', '.join(unique_codes)}",
        )
    return unique_codes[0]


def _extract_study_title(study: dict[str, Any]) -> str:
    present: list[str] = []
    for key in ("title", "studyTitle", "officialTitle"):
        if key in study and study[key] is not None:
            value = study[key]
            if not isinstance(value, str) or not value.strip():
                raise UsdmValidationError(
                    "MISSING_STUDY_TITLE",
                    f"study.{key} 必须为非空字符串",
                )
            trimmed = value.strip()
            if len(trimmed) > 300:
                raise UsdmValidationError(
                    "INVALID_STUDY_TITLE",
                    f"study.{key} 长度不能超过 300 个字符",
                )
            present.append(trimmed)
    if not present:
        raise UsdmValidationError(
            "MISSING_STUDY_TITLE",
            "缺少研究标题（study.title 或 study.studyTitle）",
        )
    if len(set(present)) > 1:
        raise UsdmValidationError(
            "AMBIGUOUS_STUDY_TITLE",
            "study.title 与 study.studyTitle 内容不一致",
        )
    return present[0]


def _resolve_category(raw: Any, required: bool, path: str) -> str | None:
    if raw is None or (isinstance(raw, str) and not raw.strip()):
        if required:
            raise UsdmValidationError(
                "UNKNOWN_CATEGORY",
                f"{path} 缺少 rbmCategoryId（必须映射到既有 8 类 RBM 风险域之一）",
            )
        return None
    if not isinstance(raw, str):
        raise UsdmValidationError(
            "UNKNOWN_CATEGORY",
            f"{path}.rbmCategoryId 必须为字符串",
        )
    key = raw.strip()
    if key in RBM_CATEGORY_IDS:
        return key
    if key in _DOMAIN_MAP:
        return _DOMAIN_MAP[key]
    if key in _TOKEN_MAP:
        return _TOKEN_MAP[key]
    raise UsdmValidationError(
        "UNKNOWN_CATEGORY",
        f"{path} 的类别（{key}）无法映射到既有 RBM 阈值类别",
    )


def _validate_candidate_id(raw: Any, seen_ids: set[str], path: str) -> str:
    if not isinstance(raw, str) or raw != raw.strip() or not _CANDIDATE_ID_RE.match(raw):
        raise UsdmValidationError(
            "MALFORMED_CANDIDATE",
            f"{path}.id 格式非法（示例：CD-01、CP-01、KRI-01、QTL-01）",
        )
    if raw in seen_ids:
        raise UsdmValidationError(
            "DUPLICATE_CANDIDATE_ID",
            f"{path}.id（{raw}）重复，已拒绝解析",
        )
    seen_ids.add(raw)
    return raw


def _has_explicit_metric_prefix(value: str) -> bool:
    return value.lstrip().lower().startswith(_EXPLICIT_METRIC_PREFIXES)


def _validate_qtl_metric(raw: Any, path: str) -> str:
    if not isinstance(raw, str):
        raise UsdmValidationError(
            "INVALID_QTL_METRIC",
            f"{path} 必须为非空字符串标识（禁止 null、数字、布尔、数组或对象）",
        )
    if (
        not raw
        or raw != raw.strip()
        or any(ch.isspace() for ch in raw)
        or _has_explicit_metric_prefix(raw)
        or not _QTL_METRIC_RE.fullmatch(raw)
    ):
        raise UsdmValidationError(
            "INVALID_QTL_METRIC",
            f"{path} 必须为合法 QTL 指标标识（无空白、无 metric:/metric= 前缀，如 important_pd_proportion）",
        )
    return raw


def _validate_nonempty_str(raw: Any, path: str, max_len: int = 300) -> str:
    if not isinstance(raw, str) or not raw.strip():
        raise UsdmValidationError(
            "MALFORMED_CANDIDATE",
            f"{path} 必须为非空字符串",
        )
    trimmed = raw.strip()
    if len(trimmed) > max_len:
        raise UsdmValidationError(
            "MALFORMED_CANDIDATE",
            f"{path} 长度不能超过 {max_len} 个字符",
        )
    return trimmed


def _validate_threshold_number(raw: Any, path: str, unit: str | None) -> float | None:
    if raw is None:
        return None
    if isinstance(raw, bool) or not isinstance(raw, (int, float)):
        raise UsdmValidationError(
            "INVALID_THRESHOLD",
            f"{path} 必须为有限数值（禁止布尔值或字符串）",
        )
    try:
        val = float(raw)
    except (OverflowError, ValueError) as exc:
        raise UsdmValidationError(
            "NUMERIC_OVERFLOW",
            f"{path} 数值超出有限表示范围",
        ) from exc
    if not math.isfinite(val):
        raise UsdmValidationError(
            "NON_FINITE_NUMBER",
            f"{path} 必须为有限实数（禁止 NaN/Infinity）",
        )
    if abs(val) > MAX_NUMERIC_ABS:
        raise UsdmValidationError(
            "NUMERIC_OVERFLOW",
            f"{path} 超出安全数值范围",
        )
    if val < 0:
        raise UsdmValidationError(
            "INVALID_THRESHOLD",
            f"{path} 不能为负数（{val}）",
        )
    if unit in _PERCENT_UNITS and val > 100.0:
        raise UsdmValidationError(
            "INVALID_THRESHOLD",
            f"{path} 百分比阈值须位于 0 至 100 区间内（当前 {val}）",
        )
    return val


def _validate_linked_cd_list(raw: Any, path: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise UsdmValidationError(
            "MALFORMED_CANDIDATE",
            f"{path}.linkedCd 必须为关键数据编号字符串数组",
        )
    links: list[str] = []
    for idx, item in enumerate(raw):
        if not isinstance(item, str) or not item.strip() or item != item.strip():
            raise UsdmValidationError(
                "MALFORMED_CANDIDATE",
                f"{path}.linkedCd[{idx}] 必须为有效编号字符串",
            )
        links.append(item)
    return links


def _describe_unmapped(scope: str, key: str, value: Any) -> dict[str, Any]:
    path = key if scope == "root" else f"{scope}.{key}"
    if isinstance(value, list):
        value_type = "array"
        item_count: int | None = len(value)
    elif isinstance(value, dict):
        value_type = "object"
        item_count = len(value)
    elif isinstance(value, bool):
        value_type = "boolean"
        item_count = None
    elif isinstance(value, (int, float)):
        value_type = "number"
        item_count = None
    elif value is None:
        value_type = "null"
        item_count = None
    else:
        value_type = "string"
        item_count = None

    known = (
        key in _KNOWN_USDM_ROOT_FIELDS
        if scope == "root"
        else key in _KNOWN_USDM_STUDY_FIELDS
    )
    return {
        "path": path,
        "field": key,
        "scope": scope,
        "valueType": value_type,
        "itemCount": item_count,
        "knownUsdmField": known,
        "reason": (
            "合法 USDM v4.0 字段，未纳入当前最小 CtQ/KRI/QTL 对齐子集；已透明保留提示，不阻断预检"
            if known
            else "未映射到当前最小子集的扩展字段；已透明列示，不静默丢弃"
        ),
    }


def _collect_unmapped_fields(doc: dict[str, Any], study: dict[str, Any]) -> list[dict[str, Any]]:
    unmapped: list[dict[str, Any]] = []
    mapped_root = {"usdmVersion", "study", "rbmExtensions", "studyIdentifiers", *_STUDY_ID_KEYS}
    mapped_study = {
        "studyIdentifiers",
        "title",
        "studyTitle",
        "officialTitle",
        "rbmExtensions",
        *_STUDY_ID_KEYS,
    }

    for key in sorted(doc.keys()):
        if key not in mapped_root:
            unmapped.append(_describe_unmapped("root", key, doc[key]))
    for key in sorted(study.keys()):
        if key not in mapped_study:
            unmapped.append(_describe_unmapped("study", key, study[key]))

    if len(unmapped) > MAX_UNMAPPED_FIELDS:
        raise UsdmValidationError(
            "TOO_MANY_UNMAPPED_FIELDS",
            f"未映射字段数量超过上限（{MAX_UNMAPPED_FIELDS}），已拒绝解析",
        )
    return unmapped


def _extract_rbm_extensions(doc: dict[str, Any], study: dict[str, Any]) -> dict[str, Any] | None:
    in_study = "rbmExtensions" in study and study["rbmExtensions"] is not None
    in_root = "rbmExtensions" in doc and doc["rbmExtensions"] is not None
    if in_study and in_root:
        raise UsdmValidationError(
            "AMBIGUOUS_RBM_EXTENSIONS",
            "不能同时在顶层与 study 下声明 rbmExtensions，请统一放在 study.rbmExtensions",
        )
    raw = study.get("rbmExtensions") if in_study else doc.get("rbmExtensions")
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise UsdmValidationError(
            "INVALID_RBM_EXTENSIONS",
            "rbmExtensions 必须为 JSON 对象（允许键：criticalData, ctq, kri, qtl）",
        )
    unknown = sorted(set(raw.keys()) - _ALLOWED_RBM_EXTENSION_KEYS)
    if unknown:
        raise UsdmValidationError(
            "UNKNOWN_RBM_EXTENSION_KEY",
            f"rbmExtensions 包含不支持的键名：{', '.join(unknown)}",
        )
    return raw


def _extract_quote(item: dict[str, Any], path: str) -> str:
    if "quote" in item:
        return _validate_nonempty_str(item["quote"], f"{path}.quote", 500)
    return _validate_nonempty_str(item.get("sourceQuote"), f"{path}.quote", 500)


def _extract_category_raw(item: dict[str, Any]) -> Any:
    if "rbmCategoryId" in item:
        return item["rbmCategoryId"]
    return item.get("domain")


def _parse_candidates(rbm_ext: dict[str, Any] | None) -> tuple[list[dict[str, Any]], list[str]]:
    if rbm_ext is None:
        return [], []

    candidates: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    ordinal = 0

    def _next_line() -> int:
        nonlocal ordinal
        ordinal += 1
        return ordinal

    # 1. criticalData
    cd_list = rbm_ext.get("criticalData")
    if cd_list is not None:
        if not isinstance(cd_list, list):
            raise UsdmValidationError("INVALID_RBM_EXTENSIONS", "rbmExtensions.criticalData 必须为数组")
        for idx, item in enumerate(cd_list):
            path = f"study.rbmExtensions.criticalData[{idx}]"
            if not isinstance(item, dict):
                raise UsdmValidationError("MALFORMED_CANDIDATE", f"{path} 必须为对象")
            if item.get("suggestedWarning") is not None or item.get("suggestedAction") is not None:
                raise UsdmValidationError("INVALID_THRESHOLD", f"{path} 关键数据候选不允许携带数值阈值")
            cid = _validate_candidate_id(item.get("id"), seen_ids, path)
            title = _validate_nonempty_str(item.get("title"), f"{path}.title", 200)
            quote = _extract_quote(item, path)
            category = _resolve_category(_extract_category_raw(item), True, path)
            candidates.append({
                "id": cid,
                "kind": "critical_data",
                "approvalStatus": "candidate",
                "title": title,
                "domain": item.get("domain") or category,
                "rbmCategoryId": category,
                "quote": quote,
                "line": _next_line(),
                "jsonPath": f"$.{path}",
                "linkedCd": [],
                "linkedProcess": None,
                "suggestedWarning": None,
                "suggestedAction": None,
                "unit": None,
            })

    # 2. ctq
    ctq_list = rbm_ext.get("ctq")
    if ctq_list is not None:
        if not isinstance(ctq_list, list):
            raise UsdmValidationError("INVALID_RBM_EXTENSIONS", "rbmExtensions.ctq 必须为数组")
        for idx, item in enumerate(ctq_list):
            path = f"study.rbmExtensions.ctq[{idx}]"
            if not isinstance(item, dict):
                raise UsdmValidationError("MALFORMED_CANDIDATE", f"{path} 必须为对象")
            if item.get("suggestedWarning") is not None or item.get("suggestedAction") is not None:
                raise UsdmValidationError("INVALID_THRESHOLD", f"{path} CtQ 候选不允许携带数值阈值")
            cid = _validate_candidate_id(item.get("id"), seen_ids, path)
            title = _validate_nonempty_str(item.get("title"), f"{path}.title", 200)
            quote = _extract_quote(item, path)
            category = _resolve_category(_extract_category_raw(item), True, path)
            linked_cd = _validate_linked_cd_list(item.get("linkedCd"), path)
            candidates.append({
                "id": cid,
                "kind": "ctq",
                "approvalStatus": "candidate",
                "title": title,
                "domain": item.get("domain") or category,
                "rbmCategoryId": category,
                "quote": quote,
                "line": _next_line(),
                "jsonPath": f"$.{path}",
                "linkedCd": linked_cd,
                "linkedProcess": None,
                "suggestedWarning": None,
                "suggestedAction": None,
                "unit": None,
            })

    # 3. kri
    kri_list = rbm_ext.get("kri")
    if kri_list is not None:
        if not isinstance(kri_list, list):
            raise UsdmValidationError("INVALID_RBM_EXTENSIONS", "rbmExtensions.kri 必须为数组")
        for idx, item in enumerate(kri_list):
            path = f"study.rbmExtensions.kri[{idx}]"
            if not isinstance(item, dict):
                raise UsdmValidationError("MALFORMED_CANDIDATE", f"{path} 必须为对象")
            cid = _validate_candidate_id(item.get("id"), seen_ids, path)
            title = _validate_nonempty_str(item.get("title"), f"{path}.title", 200)
            quote = _extract_quote(item, path)
            category = _resolve_category(_extract_category_raw(item), True, path)
            unit = _validate_nonempty_str(item.get("unit"), f"{path}.unit", 32)
            linked_proc = item.get("linkedProcess")
            if linked_proc is not None:
                if not isinstance(linked_proc, str) or not linked_proc.strip() or linked_proc != linked_proc.strip():
                    raise UsdmValidationError("MALFORMED_CANDIDATE", f"{path}.linkedProcess 必须为有效的 CtQ 编号")
            linked_cd = _validate_linked_cd_list(item.get("linkedCd"), path)
            warn = _validate_threshold_number(item.get("suggestedWarning"), f"{path}.suggestedWarning", unit)
            act = _validate_threshold_number(item.get("suggestedAction"), f"{path}.suggestedAction", unit)
            if (warn is None) != (act is None):
                raise UsdmValidationError(
                    "INVALID_THRESHOLD",
                    f"{path} 的 suggestedWarning 与 suggestedAction 须同时提供或同时留空（禁止自动补全阈值）",
                )
            if warn is not None and act is not None and warn >= act:
                raise UsdmValidationError(
                    "INVALID_THRESHOLD",
                    f"{path} 建议预警阈值（{warn}）必须严格小于建议行动阈值（{act}）",
                )
            candidates.append({
                "id": cid,
                "kind": "kri",
                "approvalStatus": "candidate",
                "title": title,
                "domain": item.get("domain") or category,
                "rbmCategoryId": category,
                "quote": quote,
                "line": _next_line(),
                "jsonPath": f"$.{path}",
                "linkedCd": linked_cd,
                "linkedProcess": linked_proc,
                "suggestedWarning": warn,
                "suggestedAction": act,
                "unit": unit,
            })

    # 4. qtl
    qtl_list = rbm_ext.get("qtl")
    if qtl_list is not None:
        if not isinstance(qtl_list, list):
            raise UsdmValidationError("INVALID_RBM_EXTENSIONS", "rbmExtensions.qtl 必须为数组")
        for idx, item in enumerate(qtl_list):
            path = f"study.rbmExtensions.qtl[{idx}]"
            if not isinstance(item, dict):
                raise UsdmValidationError("MALFORMED_CANDIDATE", f"{path} 必须为对象")
            cid = _validate_candidate_id(item.get("id"), seen_ids, path)
            title = _validate_nonempty_str(item.get("title"), f"{path}.title", 200)
            has_explicit_metric = "metric" in item
            qtl_metric = (
                _validate_qtl_metric(item["metric"], f"{path}.metric")
                if has_explicit_metric
                else None
            )
            quote = _extract_quote(item, path)
            category = _resolve_category(_extract_category_raw(item), False, path)
            unit = _validate_nonempty_str(item.get("unit"), f"{path}.unit", 32)
            linked_proc = item.get("linkedProcess")
            if linked_proc is not None:
                if not isinstance(linked_proc, str) or not linked_proc.strip() or linked_proc != linked_proc.strip():
                    raise UsdmValidationError("MALFORMED_CANDIDATE", f"{path}.linkedProcess 必须为有效的 CtQ 编号")
            linked_cd = _validate_linked_cd_list(item.get("linkedCd"), path)
            warn = _validate_threshold_number(item.get("suggestedWarning"), f"{path}.suggestedWarning", unit)
            act = _validate_threshold_number(item.get("suggestedAction"), f"{path}.suggestedAction", unit)
            if warn is not None and act is None:
                raise UsdmValidationError(
                    "INVALID_THRESHOLD",
                    f"{path} 提供 suggestedWarning 时必须同时提供 suggestedAction（禁止自动补全阈值）",
                )
            if warn is not None and act is not None and warn >= act:
                raise UsdmValidationError(
                    "INVALID_THRESHOLD",
                    f"{path} 建议预警阈值（{warn}）必须严格小于建议行动阈值（{act}）",
                )
            qtl_candidate: dict[str, Any] = {
                "id": cid,
                "kind": "qtl",
                "approvalStatus": "candidate",
                "title": title,
                "domain": item.get("domain") or category,
                "rbmCategoryId": category,
                "quote": quote,
                "line": _next_line(),
                "jsonPath": f"$.{path}",
                "linkedCd": linked_cd,
                "linkedProcess": linked_proc,
                "suggestedWarning": warn,
                "suggestedAction": act,
                "unit": unit,
            }
            if has_explicit_metric:
                qtl_candidate["metric"] = qtl_metric
            candidates.append(qtl_candidate)

    if len(candidates) > MAX_CANDIDATES:
        raise UsdmValidationError(
            "TOO_MANY_CANDIDATES",
            f"候选项总数超过上限（{MAX_CANDIDATES}），已拒绝解析",
        )

    # Cross-reference integrity checks (fail-closed 422 on broken links)
    cd_ids = {c["id"] for c in candidates if c["kind"] == "critical_data"}
    ctq_ids = {c["id"] for c in candidates if c["kind"] == "ctq"}

    for candidate in candidates:
        if candidate["linkedCd"]:
            missing_cd = [ref for ref in candidate["linkedCd"] if ref not in cd_ids]
            if missing_cd:
                raise UsdmValidationError(
                    "BROKEN_LINK",
                    f"候选 {candidate['id']} 的 linkedCd 引用了不存在的关键数据：{', '.join(missing_cd)}",
                )
        if candidate["kind"] == "kri":
            linked_proc = candidate["linkedProcess"]
            if linked_proc is not None and linked_proc not in ctq_ids:
                raise UsdmValidationError(
                    "BROKEN_LINK",
                    f"KRI 候选 {candidate['id']} 的 linkedProcess 引用了不存在的 CtQ：{linked_proc}",
                )
            if linked_proc is None and ctq_ids:
                raise UsdmValidationError(
                    "BROKEN_LINK",
                    f"KRI 候选 {candidate['id']} 缺少 linkedProcess，未能关联到已声明的 CtQ 候选",
                )
        elif candidate["kind"] == "qtl" and candidate["linkedProcess"] is not None:
            if candidate["linkedProcess"] not in ctq_ids:
                raise UsdmValidationError(
                    "BROKEN_LINK",
                    f"QTL 候选 {candidate['id']} 的 linkedProcess 引用了不存在的 CtQ：{candidate['linkedProcess']}",
                )

    linked_cds = {ref for c in candidates if c["kind"] == "ctq" for ref in c["linkedCd"]}
    unlinked_cd = sorted(cd_ids - linked_cds)
    return candidates, unlinked_cd


def validate_and_parse_usdm(doc: dict[str, Any]) -> dict[str, Any]:
    """Deterministically validate a USDM v4.0 minimal subset dict without side effects."""
    if not isinstance(doc, dict):
        raise UsdmValidationError("INVALID_USDM_DOCUMENT", "USDM 文档根节点必须为 JSON 对象")

    _check_depth_and_safety(doc)

    version = doc.get("usdmVersion")
    if not isinstance(version, str) or version != USDM_SUPPORTED_VERSION:
        raise UsdmValidationError(
            "UNSUPPORTED_USDM_VERSION",
            f"仅支持 usdmVersion 为 \"{USDM_SUPPORTED_VERSION}\" 的最小对齐子集实验性原型",
        )

    study = doc.get("study")
    if not isinstance(study, dict) or not study:
        raise UsdmValidationError("MISSING_STUDY", "USDM 文档缺少非空 study 对象")

    study_code = _extract_study_code(doc, study)
    study_title = _extract_study_title(study)
    unmapped_fields = _collect_unmapped_fields(doc, study)
    rbm_ext = _extract_rbm_extensions(doc, study)
    candidates, unlinked_cd = _parse_candidates(rbm_ext)
    source_hash = _canonical_source_hash(doc)

    return {
        "usdmVersion": USDM_SUPPORTED_VERSION,
        "studyCode": study_code,
        "studyTitle": study_title,
        "sourceHash": source_hash,
        "candidates": candidates,
        "unlinkedCriticalData": unlinked_cd,
        "unmappedFields": unmapped_fields,
        "dataSourceMode": "synthetic",
        "disclaimer": DISCLAIMER,
    }


def preview_usdm_bytes(raw_bytes: bytes) -> dict[str, Any]:
    """Read-only preview of a synthetic CDISC USDM v4.0 minimal subset payload.

    Guarantees zero write-back to CtQ store and RBQM threshold store.
    """
    doc = parse_usdm_request_bytes(raw_bytes)
    parsed = validate_and_parse_usdm(doc)
    candidates = parsed["candidates"]
    has_candidates = len(candidates) > 0

    summary = {
        "totalCandidates": len(candidates),
        "criticalDataCount": sum(1 for c in candidates if c["kind"] == "critical_data"),
        "ctqCount": sum(1 for c in candidates if c["kind"] == "ctq"),
        "kriCount": sum(1 for c in candidates if c["kind"] == "kri"),
        "qtlCount": sum(1 for c in candidates if c["kind"] == "qtl"),
        "unmappedFieldCount": len(parsed["unmappedFields"]),
    }

    if not has_candidates:
        return {
            "ok": True,
            "valid": False,
            "code": "NO_CANDIDATES",
            "message": "USDM 文档未声明显式 rbmExtensions 监测候选（criticalData/ctq/kri/qtl），已按零自动推导原则停止，未自动发明规则或补全阈值。",
            "experimental": True,
            "prototypeDisclaimer": PROTOTYPE_DISCLAIMER,
            "disclaimer": DISCLAIMER,
            "dataSourceMode": "synthetic",
            "isSynthetic": True,
            "readOnly": True,
            "writesBack": False,
            "autoApplied": False,
            "approvalStatus": "preview_only",
            "canCreateDraft": False,
            "usdmVersion": parsed["usdmVersion"],
            "studyCode": parsed["studyCode"],
            "studyTitle": parsed["studyTitle"],
            "sourceHash": parsed["sourceHash"],
            "mappedCandidates": [],
            "unlinkedCriticalData": [],
            "unmappedFields": parsed["unmappedFields"],
            "summary": summary,
        }

    return {
        "ok": True,
        "valid": True,
        "code": "PREVIEW_OK",
        "message": "已完成合成 CDISC USDM v4.0 最小子集只读结构化预检；未写入 CtQ 监测计划或 RBQM 阈值库。",
        "experimental": True,
        "prototypeDisclaimer": PROTOTYPE_DISCLAIMER,
        "disclaimer": DISCLAIMER,
        "dataSourceMode": "synthetic",
        "isSynthetic": True,
        "readOnly": True,
        "writesBack": False,
        "autoApplied": False,
        "approvalStatus": "preview_only",
        "canCreateDraft": True,
        "usdmVersion": parsed["usdmVersion"],
        "studyCode": parsed["studyCode"],
        "studyTitle": parsed["studyTitle"],
        "sourceHash": parsed["sourceHash"],
        "mappedCandidates": candidates,
        "unlinkedCriticalData": parsed["unlinkedCriticalData"],
        "unmappedFields": parsed["unmappedFields"],
        "summary": summary,
    }


def parse_usdm_bytes_for_draft(raw_bytes: bytes) -> dict[str, Any]:
    """Validate and parse USDM payload strictly for explicit unapproved draft creation."""
    doc = parse_usdm_request_bytes(raw_bytes)
    parsed = validate_and_parse_usdm(doc)
    if not parsed["candidates"]:
        raise UsdmValidationError(
            "NO_CANDIDATES",
            "USDM 文档缺少显式 rbmExtensions 监测候选，无法转入草稿（严禁自动发明规则或补阈值）",
        )
    return parsed

import copy
import hashlib
import json
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.ctq.service import reset_store, store_path

client = TestClient(app)


def _demo_usdm() -> dict:
    return {
        "usdmVersion": "4.0",
        "systemName": "SYN-USDM-AUTHOR",
        "systemVersion": "0.1-synth",
        "study": {
            "id": "SYN-STUDY-001",
            "title": "虚构星露草本茶对办公专注度波动的影响（USDM v4.0 最小子集合成示例）",
            "studyIdentifiers": [
                {"id": "SYN-STUDY-001", "text": "SYN-STUDY-001"},
            ],
            "studyDesigns": [
                {"id": "SD-01", "name": "SYN-Parallel-2Arm", "model": "Parallel"},
            ],
            "epochs": [
                {"id": "EP-01", "name": "Screening"},
                {"id": "EP-02", "name": "Treatment"},
            ],
            "encounters": [
                {"id": "EN-01", "name": "Visit 1"},
                {"id": "EN-02", "name": "Visit 2"},
            ],
            "rbmExtensions": {
                "criticalData": [
                    {
                        "id": "CD-01",
                        "title": "虚构同意签署日期",
                        "rbmCategoryId": "INFORMED CONSENT",
                        "quote": "须在任何合成研究步骤之前完成虚构知情同意签署",
                    },
                    {
                        "id": "CD-02",
                        "title": "虚构随访时间窗记录",
                        "rbmCategoryId": "VISIT SCHEDULE",
                        "quote": "须在计划访视窗内完成虚构随访登记",
                    },
                ],
                "ctq": [
                    {
                        "id": "CP-01",
                        "title": "虚构同意签署时限",
                        "rbmCategoryId": "INFORMED CONSENT",
                        "linkedCd": ["CD-01"],
                        "quote": "须在随机前 7 日内完成虚构同意签署",
                    },
                    {
                        "id": "CP-02",
                        "title": "虚构访视窗依从性",
                        "rbmCategoryId": "VISIT SCHEDULE",
                        "linkedCd": ["CD-02"],
                        "quote": "超出计划时间窗记为访视超窗偏离",
                    },
                ],
                "kri": [
                    {
                        "id": "KRI-01",
                        "title": "逾期签署比例",
                        "rbmCategoryId": "INFORMED CONSENT",
                        "linkedProcess": "CP-01",
                        "quote": "中心每月逾期签署人数/随机人数",
                        "suggestedWarning": 4,
                        "suggestedAction": 9,
                        "unit": "百分比",
                    },
                    {
                        "id": "KRI-02",
                        "title": "访视超窗率",
                        "rbmCategoryId": "VISIT SCHEDULE",
                        "linkedProcess": "CP-02",
                        "quote": "中心每月超窗访视例次/应访视例次",
                        "suggestedWarning": 5,
                        "suggestedAction": 12,
                        "unit": "%",
                    },
                ],
                "qtl": [
                    {
                        "id": "QTL-01",
                        "title": "全研究重要偏离比例",
                        "rbmCategoryId": "OTHER",
                        "quote": "重要偏离的虚构志愿者数/随机人数",
                        "suggestedWarning": 3,
                        "suggestedAction": 6,
                        "unit": "百分比",
                    },
                ],
            },
        },
    }


def _expected_hash(doc: dict) -> str:
    canonical = json.dumps(doc, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


@pytest.fixture(autouse=True)
def _clean_store(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("RBM_CTQ_STORE", str(tmp_path / "plan.json"))
    reset_store()
    yield
    reset_store()


def test_usdm_preview_is_deterministic_readonly_and_zero_writeback():
    doc = _demo_usdm()
    expected_hash = _expected_hash(doc)
    rbqm_thresholds_before = client.get("/api/rbqm/thresholds").json()
    rbqm_risks_before = client.get("/api/rbqm/risks").json()
    assert not store_path().exists()

    # 1. Direct USDM object
    res_direct = client.post("/api/ctq/usdm/preview", json=doc)
    assert res_direct.status_code == 200
    body = res_direct.json()
    assert body["ok"] is True
    assert body["valid"] is True
    assert body["code"] == "PREVIEW_OK"
    assert body["experimental"] is True
    assert "非完整 CDISC CORE 认证" in body["prototypeDisclaimer"]
    assert body["approvalStatus"] == "preview_only"
    assert body["readOnly"] is True
    assert body["writesBack"] is False
    assert body["autoApplied"] is False
    assert body["canCreateDraft"] is True
    assert body["usdmVersion"] == "4.0"
    assert body["studyCode"] == "SYN-STUDY-001"
    assert body["sourceHash"] == expected_hash
    assert len(body["mappedCandidates"]) == 7
    assert {c["id"] for c in body["mappedCandidates"]} == {
        "CD-01", "CD-02", "CP-01", "CP-02", "KRI-01", "KRI-02", "QTL-01",
    }
    assert body["unlinkedCriticalData"] == []

    # Unmapped legal USDM fields transparently surfaced
    unmapped_paths = {item["path"]: item for item in body["unmappedFields"]}
    assert "study.studyDesigns" in unmapped_paths
    assert "study.epochs" in unmapped_paths
    assert "study.encounters" in unmapped_paths
    assert "systemName" in unmapped_paths
    assert unmapped_paths["study.epochs"]["knownUsdmField"] is True
    assert unmapped_paths["study.epochs"]["itemCount"] == 2

    # 2. usdmText wrapper (pretty-printed differently) & usdmJson wrapper produce identical sourceHash
    res_text = client.post("/api/ctq/usdm/preview", json={"usdmText": json.dumps(doc, indent=4, ensure_ascii=False)})
    res_wrapped = client.post("/api/ctq/usdm/preview", json={"usdmJson": doc})
    assert res_text.status_code == 200
    assert res_wrapped.status_code == 200
    assert res_text.json()["sourceHash"] == expected_hash
    assert res_wrapped.json()["sourceHash"] == expected_hash

    # Byte-for-byte zero write-back on CtQ store & RBQM store
    assert not store_path().exists()
    assert client.get("/api/ctq/active").json()["active"] is None
    assert client.get("/api/ctq/versions").json()["versions"] == []
    assert client.get("/api/ctq/versions").json()["events"] == []
    assert client.get("/api/rbqm/thresholds").json() == rbqm_thresholds_before
    assert client.get("/api/rbqm/risks").json() == rbqm_risks_before


def test_usdm_explicit_draft_requires_human_approval_and_never_writes_rbqm():
    doc = _demo_usdm()
    rbqm_thresholds_before = client.get("/api/rbqm/thresholds").json()

    # Step 1: Explicit draft creation creates unapproved draft only
    created = client.post("/api/ctq/usdm/drafts", json={"usdmText": json.dumps(doc, ensure_ascii=False)})
    assert created.status_code == 200
    draft = created.json()
    assert draft["ok"] is True
    assert draft["draftId"] == "DR-0001"
    assert draft["approvalStatus"] == "unapproved"
    assert draft["experimental"] is True
    assert draft["autoApplied"] is False
    assert draft["sourceFormat"] == "usdm_v4_minimal_subset"
    assert draft["sourceHash"] == _expected_hash(doc)
    assert "versionId" not in draft
    assert {c["approvalStatus"] for c in draft["candidates"]} == {"candidate"}

    # Active plan is STILL None before human approval; RBQM untouched
    assert client.get("/api/ctq/active").json()["active"] is None
    assert client.get("/api/rbqm/thresholds").json() == rbqm_thresholds_before

    # Byte-for-byte snapshot of disk store; another preview must not change a single byte
    disk_before_preview = store_path().read_bytes()
    preview_again = client.post("/api/ctq/usdm/preview", json=doc)
    assert preview_again.status_code == 200
    assert store_path().read_bytes() == disk_before_preview

    # Step 2: Existing human approval gate promotes draft to MP-0001
    approved = client.post(
        f"/api/ctq/drafts/{draft['draftId']}/approve",
        json={
            "operator": "审阅员-合成USDM",
            "decisions": [
                {
                    "candidateId": "KRI-01",
                    "accept": True,
                    "warningThreshold": 4,
                    "actionThreshold": 9,
                    "monitoringMethod": "CENTRAL_REVIEW",
                },
                {
                    "candidateId": "QTL-01",
                    "accept": True,
                    "warningThreshold": 3,
                    "actionThreshold": 6,
                    "monitoringMethod": "SYSTEM_CHECK",
                },
            ],
        },
    )
    assert approved.status_code == 200
    version = approved.json()["version"]
    assert version["versionId"] == "MP-0001"
    assert version["approvalStatus"] == "approved"
    assert version["studyCode"] == "SYN-STUDY-001"
    assert version["sourceHash"] == draft["sourceHash"]
    assert version["approvedBy"] == "审阅员-合成USDM"

    # Existing read-only archive export works on USDM-derived approved version
    exported = client.get("/api/ctq/versions/MP-0001/export?format=json")
    assert exported.status_code == 200
    assert exported.json()["studyCode"] == "SYN-STUDY-001"

    # RBQM threshold store remains completely untouched
    assert client.get("/api/rbqm/thresholds").json() == rbqm_thresholds_before


def test_usdm_boundary_missing_rbm_extensions_returns_no_candidates_without_inventing_rules():
    doc = {
        "usdmVersion": "4.0",
        "study": {
            "id": "SYN-USDM-EMPTY-001",
            "title": "仅有标准 USDM 骨架的合成示例",
            "studyDesigns": [{"id": "SD-01", "name": "Single Arm"}],
            "epochs": [{"id": "EP-01", "name": "Screening"}],
        },
    }
    res = client.post("/api/ctq/usdm/preview", json=doc)
    assert res.status_code == 200
    body = res.json()
    assert body["ok"] is True
    assert body["valid"] is False
    assert body["code"] == "NO_CANDIDATES"
    assert body["canCreateDraft"] is False
    assert body["mappedCandidates"] == []
    assert body["approvalStatus"] == "preview_only"
    assert body["experimental"] is True
    assert body["writesBack"] is False
    assert {item["field"] for item in body["unmappedFields"]} == {"studyDesigns", "epochs"}
    assert not store_path().exists()

    # Empty arrays inside rbmExtensions also yield NO_CANDIDATES
    doc_empty_ext = copy.deepcopy(doc)
    doc_empty_ext["study"]["rbmExtensions"] = {"criticalData": [], "ctq": [], "kri": [], "qtl": []}
    res_empty = client.post("/api/ctq/usdm/preview", json=doc_empty_ext)
    assert res_empty.status_code == 200
    assert res_empty.json()["code"] == "NO_CANDIDATES"
    assert res_empty.json()["valid"] is False
    assert res_empty.json()["mappedCandidates"] == []

    # Converting NO_CANDIDATES into a draft fails closed 422 with zero write-back
    draft_res = client.post("/api/ctq/usdm/drafts", json=doc)
    assert draft_res.status_code == 422
    assert draft_res.json()["code"] == "NO_CANDIDATES"
    assert draft_res.json()["writesBack"] is False
    assert not store_path().exists()


def test_usdm_kri_without_suggested_thresholds_is_allowed_and_not_autofilled():
    doc = _demo_usdm()
    doc["study"]["rbmExtensions"]["kri"][0]["suggestedWarning"] = None
    doc["study"]["rbmExtensions"]["kri"][0]["suggestedAction"] = None
    res = client.post("/api/ctq/usdm/preview", json=doc)
    assert res.status_code == 200
    kri01 = next(c for c in res.json()["mappedCandidates"] if c["id"] == "KRI-01")
    assert kri01["suggestedWarning"] is None
    assert kri01["suggestedAction"] is None


@pytest.mark.parametrize(
    ("label", "raw_payload", "expected_code"),
    [
        ("invalid_raw_json", b"{not valid json", "INVALID_JSON"),
        ("empty_body", b"", "INVALID_JSON"),
        ("invalid_usdm_text_json", json.dumps({"usdmText": "{broken"}).encode("utf-8"), "INVALID_JSON"),
        (
            "duplicate_json_key",
            b'{"usdmVersion":"4.0","usdmVersion":"4.0","study":{"id":"SYN-USDM-01","title":"t"}}',
            "DUPLICATE_JSON_KEY",
        ),
        (
            "non_finite_nan",
            b'{"usdmVersion":"4.0","study":{"id":"SYN-USDM-01","title":"t","rbmExtensions":{"qtl":[{"id":"QTL-01","title":"x","quote":"q","unit":"SD","suggestedAction":NaN}]}}}',
            "NON_FINITE_NUMBER",
        ),
        (
            "non_finite_infinity",
            b'{"usdmVersion":"4.0","study":{"id":"SYN-USDM-01","title":"t","rbmExtensions":{"qtl":[{"id":"QTL-01","title":"x","quote":"q","unit":"SD","suggestedAction":Infinity}]}}}',
            "NON_FINITE_NUMBER",
        ),
        (
            "huge_400_digit_integer",
            (
                '{"usdmVersion":"4.0","study":{"id":"SYN-USDM-01","title":"t","rbmExtensions":'
                '{"qtl":[{"id":"QTL-01","title":"x","quote":"q","unit":"SD","suggestedAction":'
                + "1" + "0" * 400
                + "}]}}}"
            ).encode("utf-8"),
            "NUMERIC_OVERFLOW",
        ),
    ],
)
def test_usdm_raw_malformed_payloads_return_422_zero_writeback(label, raw_payload, expected_code):
    for endpoint in ("/api/ctq/usdm/preview", "/api/ctq/usdm/drafts"):
        res = client.post(endpoint, content=raw_payload, headers={"Content-Type": "application/json"})
        assert res.status_code == 422, f"{label} on {endpoint}: {res.text}"
        body = res.json()
        assert body["ok"] is False
        assert body["code"] == expected_code
        assert body["writesBack"] is False
        assert body["experimental"] is True
        assert not store_path().exists()


def test_usdm_semantic_negative_cases_return_422_and_never_mutate_store():
    # Seed an approved draft first to assert byte-for-byte non-mutation of existing disk store
    valid_draft = client.post("/api/ctq/usdm/drafts", json=_demo_usdm())
    assert valid_draft.status_code == 200
    disk_before = store_path().read_bytes()
    rbqm_before = client.get("/api/rbqm/thresholds").json()

    cases: list[tuple[str, dict, str]] = []

    # 1. Non-SYN-* study ID
    c_non_syn = _demo_usdm()
    c_non_syn["study"]["id"] = "NCT01234567"
    c_non_syn["study"]["studyIdentifiers"] = [{"id": "NCT01234567", "text": "NCT01234567"}]
    cases.append(("non_syn_study_id", c_non_syn, "NON_SYNTHETIC_STUDY_CODE"))

    # 2. Unsupported USDM version
    c_ver = _demo_usdm()
    c_ver["usdmVersion"] = "3.0"
    cases.append(("unsupported_version", c_ver, "UNSUPPORTED_USDM_VERSION"))

    # 3. Forbidden real drug marker hidden inside unmapped field
    c_drug = _demo_usdm()
    c_drug["study"]["epochs"].append({"id": "EP-99", "name": "semaglutide titration"})
    cases.append(("forbidden_drug_marker", c_drug, "FORBIDDEN_SOURCE_MARKER"))

    # 4. Broken linkedCd on CtQ
    c_bad_cd = _demo_usdm()
    c_bad_cd["study"]["rbmExtensions"]["ctq"][0]["linkedCd"] = ["CD-99"]
    cases.append(("broken_linked_cd", c_bad_cd, "BROKEN_LINK"))

    # 5. Broken linkedProcess on KRI
    c_bad_proc = _demo_usdm()
    c_bad_proc["study"]["rbmExtensions"]["kri"][0]["linkedProcess"] = "CP-99"
    cases.append(("broken_linked_process", c_bad_proc, "BROKEN_LINK"))

    # 6. Negative threshold
    c_neg = _demo_usdm()
    c_neg["study"]["rbmExtensions"]["kri"][0]["suggestedWarning"] = -1
    cases.append(("negative_threshold", c_neg, "INVALID_THRESHOLD"))

    # 7. warning >= action
    c_ge = _demo_usdm()
    c_ge["study"]["rbmExtensions"]["kri"][0]["suggestedWarning"] = 9
    c_ge["study"]["rbmExtensions"]["kri"][0]["suggestedAction"] = 9
    cases.append(("warning_ge_action", c_ge, "INVALID_THRESHOLD"))

    # 8. Percent > 100
    c_pct = _demo_usdm()
    c_pct["study"]["rbmExtensions"]["kri"][0]["suggestedAction"] = 105
    cases.append(("percent_over_100", c_pct, "INVALID_THRESHOLD"))

    # 9. Partial threshold on KRI (forbidden auto-completion)
    c_partial = _demo_usdm()
    c_partial["study"]["rbmExtensions"]["kri"][0]["suggestedAction"] = None
    cases.append(("partial_kri_threshold", c_partial, "INVALID_THRESHOLD"))

    # 10. Boolean threshold
    c_bool = _demo_usdm()
    c_bool["study"]["rbmExtensions"]["kri"][0]["suggestedWarning"] = True
    cases.append(("bool_threshold", c_bool, "INVALID_THRESHOLD"))

    # 11. Deep nesting (> 12 levels)
    deep: dict = {"leaf": "ok"}
    for _ in range(15):
        deep = {"nested": deep}
    c_deep = _demo_usdm()
    c_deep["study"]["extensionAttributes"] = deep
    cases.append(("nesting_depth_exceeded", c_deep, "NESTING_DEPTH_EXCEEDED"))

    # 12. Unknown RBM category
    c_cat = _demo_usdm()
    c_cat["study"]["rbmExtensions"]["kri"][0]["rbmCategoryId"] = "UNKNOWN_DOMAIN"
    cases.append(("unknown_category", c_cat, "UNKNOWN_CATEGORY"))

    # 13. Duplicate candidate ID
    c_dup = _demo_usdm()
    c_dup["study"]["rbmExtensions"]["qtl"][0]["id"] = "KRI-01"
    cases.append(("duplicate_candidate_id", c_dup, "DUPLICATE_CANDIDATE_ID"))

    for label, payload, expected_code in cases:
        for endpoint in ("/api/ctq/usdm/preview", "/api/ctq/usdm/drafts"):
            res = client.post(endpoint, json=payload)
            assert res.status_code == 422, f"{label} on {endpoint}: {res.text}"
            body = res.json()
            assert body["ok"] is False
            assert body["code"] == expected_code, f"{label}: got {body['code']}"
            assert body["writesBack"] is False
            assert body["experimental"] is True

    # Query params rejected fail-closed
    q_res = client.post("/api/ctq/usdm/preview?foo=bar", json=_demo_usdm())
    assert q_res.status_code == 422
    assert q_res.json()["code"] == "UNKNOWN_QUERY_PARAM"

    # Byte-for-byte unchanged CtQ store and unchanged RBQM store
    assert store_path().read_bytes() == disk_before
    assert client.get("/api/rbqm/thresholds").json() == rbqm_before


def test_usdm_study_identifiers_rejects_coexisting_non_syn_empty_forbidden_and_conflicting_keys():
    """Regression tests for co-existing identifier keys across root, study.id, and studyIdentifiers."""
    valid_draft = client.post("/api/ctq/usdm/drafts", json=_demo_usdm())
    assert valid_draft.status_code == 200
    disk_before = store_path().read_bytes()
    rbqm_before = client.get("/api/rbqm/thresholds").json()

    cases: list[tuple[str, dict, str]] = []

    # 1. Dual-key mixed non-SYN: text=SYN-USDM-01 + studyIdentifier=REAL-001
    c_mixed_study_ident = _demo_usdm()
    c_mixed_study_ident["study"]["id"] = "SYN-USDM-01"
    c_mixed_study_ident["study"]["studyIdentifiers"] = [
        {"text": "SYN-USDM-01", "studyIdentifier": "REAL-001"},
    ]
    cases.append(("mixed_text_and_non_syn_studyIdentifier", c_mixed_study_ident, "NON_SYNTHETIC_STUDY_CODE"))

    # 2. Dual-key mixed non-SYN id alongside valid text
    c_mixed_id = _demo_usdm()
    c_mixed_id["study"]["id"] = "SYN-USDM-01"
    c_mixed_id["study"]["studyIdentifiers"] = [
        {"text": "SYN-USDM-01", "id": "SI-01"},
    ]
    cases.append(("mixed_text_and_non_syn_id", c_mixed_id, "NON_SYNTHETIC_STUDY_CODE"))

    # 3. Dual-key with empty or null co-existing identifier key
    c_empty_key = _demo_usdm()
    c_empty_key["study"]["id"] = "SYN-USDM-01"
    c_empty_key["study"]["studyIdentifiers"] = [
        {"text": "SYN-USDM-01", "studyIdentifier": ""},
    ]
    cases.append(("mixed_text_and_empty_studyIdentifier", c_empty_key, "NON_SYNTHETIC_STUDY_CODE"))

    c_null_id = _demo_usdm()
    c_null_id["study"]["id"] = "SYN-USDM-01"
    c_null_id["study"]["studyIdentifiers"] = [
        {"text": "SYN-USDM-01", "id": None},
    ]
    cases.append(("mixed_text_and_null_id", c_null_id, "NON_SYNTHETIC_STUDY_CODE"))

    # 4. Conflicting co-existing valid SYN-* keys within the same studyIdentifiers object
    c_conflict_same_obj = _demo_usdm()
    c_conflict_same_obj["study"]["id"] = "SYN-USDM-01"
    c_conflict_same_obj["study"]["studyIdentifiers"] = [
        {"text": "SYN-USDM-01", "studyIdentifier": "SYN-USDM-02"},
    ]
    cases.append(("conflicting_coexisting_keys_same_entry", c_conflict_same_obj, "AMBIGUOUS_STUDY_CODE"))

    # 5. Conflicting study.id vs studyIdentifiers entry
    c_conflict_study_id = _demo_usdm()
    c_conflict_study_id["study"]["id"] = "SYN-STUDY-001"
    c_conflict_study_id["study"]["studyIdentifiers"] = [
        {"id": "SYN-USDM-DEMO-002", "text": "SYN-USDM-DEMO-002"},
    ]
    cases.append(("conflicting_study_id_and_identifiers", c_conflict_study_id, "AMBIGUOUS_STUDY_CODE"))

    # 6. Conflicting second entry in studyIdentifiers
    c_conflict_multi_entries = _demo_usdm()
    c_conflict_multi_entries["study"]["studyIdentifiers"] = [
        {"id": "SYN-STUDY-001", "text": "SYN-STUDY-001"},
        {"text": "SYN-USDM-DEMO-999"},
    ]
    cases.append(("conflicting_multiple_identifier_entries", c_conflict_multi_entries, "AMBIGUOUS_STUDY_CODE"))

    # 7. Top-level non-SYN id and conflicting top-level id
    c_root_non_syn = _demo_usdm()
    c_root_non_syn["id"] = "REAL-001"
    cases.append(("root_non_syn_id", c_root_non_syn, "NON_SYNTHETIC_STUDY_CODE"))

    c_root_conflict = _demo_usdm()
    c_root_conflict["id"] = "SYN-USDM-OTHER-001"
    cases.append(("root_conflicting_syn_id", c_root_conflict, "AMBIGUOUS_STUDY_CODE"))

    # 8. Null study.id alongside valid studyIdentifiers
    c_null_study_id = _demo_usdm()
    c_null_study_id["study"]["id"] = None
    cases.append(("null_study_id", c_null_study_id, "NON_SYNTHETIC_STUDY_CODE"))

    # 9. Forbidden real-drug marker in co-existing studyIdentifier
    c_forbidden_ident = _demo_usdm()
    c_forbidden_ident["study"]["studyIdentifiers"] = [
        {"text": "SYN-STUDY-001", "studyIdentifier": "SYN-semaglutide-001"},
    ]
    cases.append(("forbidden_marker_in_studyIdentifier", c_forbidden_ident, "FORBIDDEN_SOURCE_MARKER"))

    # 10. Singular root.studyIdentifier="REAL-001" coexisting with valid SYN-USDM-01
    c_root_singular_non_syn = _demo_usdm()
    c_root_singular_non_syn["study"]["id"] = "SYN-USDM-01"
    c_root_singular_non_syn["study"]["studyIdentifiers"] = [{"id": "SYN-USDM-01", "text": "SYN-USDM-01"}]
    c_root_singular_non_syn["studyIdentifier"] = "REAL-001"
    cases.append(("root_singular_studyIdentifier_non_syn", c_root_singular_non_syn, "NON_SYNTHETIC_STUDY_CODE"))

    # 11. Singular study.studyIdentifier="REAL-001" coexisting with valid SYN-USDM-01
    c_study_singular_non_syn = _demo_usdm()
    c_study_singular_non_syn["study"]["id"] = "SYN-USDM-01"
    c_study_singular_non_syn["study"]["studyIdentifiers"] = [{"id": "SYN-USDM-01", "text": "SYN-USDM-01"}]
    c_study_singular_non_syn["study"]["studyIdentifier"] = "REAL-001"
    cases.append(("study_singular_studyIdentifier_non_syn", c_study_singular_non_syn, "NON_SYNTHETIC_STUDY_CODE"))

    # 12. Object-form singular studyIdentifier with non-SYN or empty key
    c_root_singular_obj = _demo_usdm()
    c_root_singular_obj["study"]["id"] = "SYN-USDM-01"
    c_root_singular_obj["study"]["studyIdentifiers"] = [{"id": "SYN-USDM-01", "text": "SYN-USDM-01"}]
    c_root_singular_obj["studyIdentifier"] = {"text": "SYN-USDM-01", "studyIdentifier": "REAL-001"}
    cases.append(("root_singular_studyIdentifier_obj_non_syn", c_root_singular_obj, "NON_SYNTHETIC_STUDY_CODE"))

    c_study_singular_obj = _demo_usdm()
    c_study_singular_obj["study"]["id"] = "SYN-USDM-01"
    c_study_singular_obj["study"]["studyIdentifiers"] = [{"id": "SYN-USDM-01", "text": "SYN-USDM-01"}]
    c_study_singular_obj["study"]["studyIdentifier"] = {"text": "REAL-001"}
    cases.append(("study_singular_studyIdentifier_obj_non_syn", c_study_singular_obj, "NON_SYNTHETIC_STUDY_CODE"))

    # 13. Other singular identifier aliases (identifier / code / value) on root and study
    for scope, alias in (
        ("root", "identifier"),
        ("root", "code"),
        ("root", "value"),
        ("study", "identifier"),
        ("study", "code"),
        ("study", "value"),
    ):
        c_alias = _demo_usdm()
        if scope == "root":
            c_alias[alias] = "REAL-001"
        else:
            c_alias["study"][alias] = "REAL-001"
        cases.append((f"{scope}_{alias}_non_syn", c_alias, "NON_SYNTHETIC_STUDY_CODE"))

    # 14. Conflicting valid SYN singular studyIdentifier
    c_study_singular_conflict = _demo_usdm()
    c_study_singular_conflict["study"]["studyIdentifier"] = "SYN-USDM-OTHER-999"
    cases.append(("study_singular_studyIdentifier_conflict", c_study_singular_conflict, "AMBIGUOUS_STUDY_CODE"))

    for label, payload, expected_code in cases:
        for endpoint in ("/api/ctq/usdm/preview", "/api/ctq/usdm/drafts"):
            res = client.post(endpoint, json=payload)
            assert res.status_code == 422, f"{label} on {endpoint}: {res.text}"
            body = res.json()
            assert body["ok"] is False
            assert body["code"] == expected_code, f"{label}: expected {expected_code}, got {body['code']}"
            assert body["writesBack"] is False
            assert body["experimental"] is True

    # Valid matching singular studyIdentifier (string & object) passes and is NOT placed into unmappedFields
    c_valid_singular = _demo_usdm()
    c_valid_singular["studyIdentifier"] = "SYN-STUDY-001"
    c_valid_singular["study"]["studyIdentifier"] = {"text": "SYN-STUDY-001", "id": "SYN-STUDY-001"}
    ok_res = client.post("/api/ctq/usdm/preview", json=c_valid_singular)
    assert ok_res.status_code == 200
    unmapped_paths = {item["path"] for item in ok_res.json()["unmappedFields"]}
    assert "studyIdentifier" not in unmapped_paths
    assert "study.studyIdentifier" not in unmapped_paths

    # Byte-for-byte zero write-back on CtQ store and RBQM store
    assert store_path().read_bytes() == disk_before
    assert client.get("/api/rbqm/thresholds").json() == rbqm_before


def test_usdm_qtl_explicit_metric_preserved_on_preview_and_drafts():
    doc = _demo_usdm()
    doc["study"]["rbmExtensions"]["qtl"][0]["metric"] = "custom_explicit_qtl_metric"

    preview_res = client.post("/api/ctq/usdm/preview", json=doc)
    assert preview_res.status_code == 200, preview_res.text
    preview_body = preview_res.json()
    qtl_preview = next(c for c in preview_body["mappedCandidates"] if c["id"] == "QTL-01")
    assert qtl_preview["metric"] == "custom_explicit_qtl_metric"
    assert all("metric" not in item["path"] for item in preview_body["unmappedFields"])
    assert not store_path().exists()

    draft_res = client.post("/api/ctq/usdm/drafts", json=doc)
    assert draft_res.status_code == 200, draft_res.text
    draft_body = draft_res.json()
    qtl_draft = next(c for c in draft_body["candidates"] if c["id"] == "QTL-01")
    assert qtl_draft["metric"] == "custom_explicit_qtl_metric"
    assert all("metric" not in item["path"] for item in draft_body["unmappedFields"])

    # Persisted CtQ draft file retains explicit metric verbatim for downstream #81 approve_draft
    persisted = json.loads(store_path().read_text(encoding="utf-8"))
    stored_qtl = next(
        c for c in persisted["drafts"][draft_body["draftId"]]["candidates"] if c["id"] == "QTL-01"
    )
    assert stored_qtl["metric"] == "custom_explicit_qtl_metric"


def test_usdm_qtl_omitted_metric_stays_backward_compatible():
    doc = _demo_usdm()
    assert "metric" not in doc["study"]["rbmExtensions"]["qtl"][0]

    preview_res = client.post("/api/ctq/usdm/preview", json=doc)
    assert preview_res.status_code == 200, preview_res.text
    qtl_preview = next(c for c in preview_res.json()["mappedCandidates"] if c["id"] == "QTL-01")
    assert "metric" not in qtl_preview
    assert not store_path().exists()

    draft_res = client.post("/api/ctq/usdm/drafts", json=doc)
    assert draft_res.status_code == 200, draft_res.text
    qtl_draft = next(c for c in draft_res.json()["candidates"] if c["id"] == "QTL-01")
    assert qtl_draft.get("metric") != ""
    persisted = json.loads(store_path().read_text(encoding="utf-8"))
    stored_qtl = next(
        c for c in persisted["drafts"][draft_res.json()["draftId"]]["candidates"] if c["id"] == "QTL-01"
    )
    assert "metric" not in stored_qtl


@pytest.mark.parametrize(
    ("label", "bad_metric"),
    [
        ("empty_string", ""),
        ("whitespace_only", "   "),
        ("padded_spaces", " padded "),
        ("padded_canonical", " important_pd_proportion "),
        ("internal_space", "bad metric"),
        ("colon_prefix", "metric:important_pd_proportion"),
        ("equals_prefix", "metric=important_pd_proportion"),
        ("fullwidth_colon_prefix", "metric：important_pd_proportion"),
        ("pipe_separator", "bad|metric"),
        ("null_value", None),
        ("integer_value", 123),
        ("boolean_value", True),
        ("list_value", ["a"]),
        ("object_value", {"key": "important_pd_proportion"}),
    ],
)
def test_usdm_qtl_invalid_explicit_metric_returns_422_zero_writeback(label, bad_metric):
    # Seed store to assert byte-for-byte non-mutation
    seeded = client.post("/api/ctq/usdm/drafts", json=_demo_usdm())
    assert seeded.status_code == 200
    disk_before = store_path().read_bytes()
    rbqm_before = client.get("/api/rbqm/thresholds").json()

    doc = _demo_usdm()
    doc["study"]["rbmExtensions"]["qtl"][0]["metric"] = bad_metric

    for endpoint in ("/api/ctq/usdm/preview", "/api/ctq/usdm/drafts"):
        res = client.post(endpoint, json=doc)
        assert res.status_code == 422, f"{label} on {endpoint}: {res.text}"
        body = res.json()
        assert body["ok"] is False
        assert body["code"] == "INVALID_QTL_METRIC"
        assert body["writesBack"] is False
        assert body["experimental"] is True

    assert store_path().read_bytes() == disk_before
    assert client.get("/api/rbqm/thresholds").json() == rbqm_before


def test_usdm_custom_arbitrary_syn_study_code_remains_supported():
    doc = _demo_usdm()
    doc["study"]["id"] = "SYN-USDM-CUSTOM-009"
    doc["study"]["studyIdentifiers"] = [
        {"id": "SYN-USDM-CUSTOM-009", "text": "SYN-USDM-CUSTOM-009"},
    ]
    doc["study"]["rbmExtensions"]["qtl"][0]["metric"] = "important_pd_proportion"

    preview_res = client.post("/api/ctq/usdm/preview", json=doc)
    assert preview_res.status_code == 200, preview_res.text
    assert preview_res.json()["studyCode"] == "SYN-USDM-CUSTOM-009"
    assert not store_path().exists()

    draft_res = client.post("/api/ctq/usdm/drafts", json=doc)
    assert draft_res.status_code == 200, draft_res.text
    assert draft_res.json()["studyCode"] == "SYN-USDM-CUSTOM-009"
    qtl_draft = next(c for c in draft_res.json()["candidates"] if c["id"] == "QTL-01")
    assert qtl_draft["metric"] == "important_pd_proportion"

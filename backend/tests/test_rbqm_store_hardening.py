"""Hardening tests for RBQM Store locking, atomic persistence, clock rollover, and save_thresholds."""

from __future__ import annotations

import json
import os
import threading
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from src.api.main import app
from src.rbqm import store as rbqm_store_mod
from src.rbqm.service import RbqmError, Store, StoreRetiredError, get_store, reset_store

client = TestClient(app)


def _valid_rule(**overrides):
    base = {
        "scope": "site_kri",
        "ctqId": "CTQ-ICF",
        "metric": "informed_consent_sd",
        "dimension": "INFORMED CONSENT",
        "unit": "SD",
        "warningThreshold": 2.0,
        "actionThreshold": 3.0,
        "weight": 0.25,
        "rationale": "合成测试阈值规则",
    }
    base.update(overrides)
    return base


@pytest.fixture(autouse=True)
def _clean_store(monkeypatch):
    monkeypatch.delenv("RBM_RBQM_STORE", raising=False)
    reset_store()
    yield
    reset_store()


# ---------------------------------------------------------------------------
# 1. Clock 60-second rollover tests
# ---------------------------------------------------------------------------


def test_clock_rolls_over_60_second_and_hour_and_day_boundaries():
    store = Store()
    stamps = [store.clock() for _ in range(130)]

    assert stamps[0] == "2026-11-24T08:00:01Z"
    assert stamps[58] == "2026-11-24T08:00:59Z"
    assert stamps[59] == "2026-11-24T08:01:00Z"
    assert stamps[60] == "2026-11-24T08:01:01Z"
    assert stamps[119] == "2026-11-24T08:02:00Z"

    parsed = []
    for stamp in stamps:
        assert ":60" not in stamp
        dt = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        assert dt.tzinfo == timezone.utc
        parsed.append(dt)

    for prev, curr in zip(parsed, parsed[1:]):
        assert (curr - prev).total_seconds() == 1.0

    # Hour boundary: 3599 -> 3600 seconds
    store._tick = 3599
    assert store.clock() == "2026-11-24T09:00:00Z"

    # Day boundary: 86399 -> 86400 seconds
    store._tick = 86399
    assert store.clock() == "2026-11-25T08:00:00Z"


def test_clock_monotonicity_persists_across_store_reload(tmp_path):
    store_file = tmp_path / "rbqm-store.json"
    store1 = Store(persist_path=store_file)
    for _ in range(62):
        store1.clock()
    saved = store1.save_thresholds("合成质量员甲", "rbqm_lead", [_valid_rule()])
    assert saved["configVersion"] == "v2"
    last_event_at = store1.audits()["events"][-1]["at"]
    assert last_event_at == "2026-11-24T08:01:03Z"

    store2 = Store(persist_path=store_file)
    next_stamp = store2.clock()
    assert next_stamp == "2026-11-24T08:01:04Z"
    assert store2.config_version == "v2"


# ---------------------------------------------------------------------------
# 2. Atomic JSON disk write & failure preservation tests
# ---------------------------------------------------------------------------


def test_atomic_write_json_fsync_and_replace_leaves_no_temp_files(tmp_path, monkeypatch):
    target = tmp_path / "nested" / "rbqm.json"
    fsync_calls: list[int] = []
    real_fsync = os.fsync

    def tracking_fsync(fd: int) -> None:
        fsync_calls.append(fd)
        real_fsync(fd)

    monkeypatch.setattr(rbqm_store_mod.os, "fsync", tracking_fsync)
    result = rbqm_store_mod.atomic_write_json(target, {"studyId": "SYN-STUDY-001", "v": 1})
    assert result == target
    assert len(fsync_calls) == 1
    assert json.loads(target.read_text(encoding="utf-8")) == {"studyId": "SYN-STUDY-001", "v": 1}
    leftovers = [p for p in target.parent.iterdir() if p.suffix == ".tmp"]
    assert leftovers == []


def test_atomic_write_json_failure_during_fsync_preserves_original_bytes(tmp_path, monkeypatch):
    target = tmp_path / "rbqm.json"
    original_payload = {"studyId": "SYN-STUDY-001", "configVersion": "v1"}
    rbqm_store_mod.atomic_write_json(target, original_payload)
    original_bytes = target.read_bytes()

    def boom_fsync(_fd: int) -> None:
        raise OSError("simulated fsync failure")

    monkeypatch.setattr(rbqm_store_mod.os, "fsync", boom_fsync)
    with pytest.raises(OSError, match="simulated fsync failure"):
        rbqm_store_mod.atomic_write_json(target, {"studyId": "SYN-STUDY-001", "configVersion": "v2"})

    assert target.read_bytes() == original_bytes
    assert [p for p in target.parent.iterdir() if p.suffix == ".tmp"] == []


def test_atomic_write_json_failure_during_replace_preserves_original_bytes(tmp_path, monkeypatch):
    target = tmp_path / "rbqm.json"
    rbqm_store_mod.atomic_write_json(target, {"studyId": "SYN-STUDY-001", "configVersion": "v1"})
    original_bytes = target.read_bytes()

    def boom_replace(_src, _dst) -> None:
        raise OSError("simulated replace failure")

    monkeypatch.setattr(rbqm_store_mod.os, "replace", boom_replace)
    with pytest.raises(OSError, match="simulated replace failure"):
        rbqm_store_mod.atomic_write_json(target, {"studyId": "SYN-STUDY-001", "configVersion": "v2"})

    assert target.read_bytes() == original_bytes
    assert [p for p in target.parent.iterdir() if p.suffix == ".tmp"] == []


def test_atomic_write_json_rejects_nan_before_touching_disk(tmp_path):
    target = tmp_path / "rbqm.json"
    rbqm_store_mod.atomic_write_json(target, {"ok": True})
    original_bytes = target.read_bytes()

    with pytest.raises(ValueError):
        rbqm_store_mod.atomic_write_json(target, {"bad": float("nan")})

    assert target.read_bytes() == original_bytes
    assert [p for p in target.parent.iterdir() if p.suffix == ".tmp"] == []


def test_store_rolls_back_in_memory_state_when_disk_persist_fails(tmp_path, monkeypatch):
    target = tmp_path / "rbqm-store.json"
    store = Store(persist_path=target)
    store.persist()
    original_bytes = target.read_bytes()
    before_thresholds = store.thresholds()
    before_events = store.audits()["events"]

    def boom_replace(_src, _dst) -> None:
        raise OSError("disk full")

    monkeypatch.setattr(rbqm_store_mod.os, "replace", boom_replace)
    with pytest.raises(OSError, match="disk full"):
        store.save_thresholds("合成质量员甲", "rbqm_lead", [_valid_rule(warningThreshold=1.5, actionThreshold=4.0)])

    assert target.read_bytes() == original_bytes
    assert store.config_version == "v1"
    assert store.thresholds() == before_thresholds
    assert store.audits()["events"] == before_events
    assert [p for p in target.parent.iterdir() if p.suffix == ".tmp"] == []


# ---------------------------------------------------------------------------
# 3. Multi-threaded concurrency safety tests
# ---------------------------------------------------------------------------


def test_multithreaded_concurrent_reads_and_writes_stay_consistent(tmp_path):
    target = tmp_path / "concurrent-rbqm.json"
    store = Store(persist_path=target)
    store.persist()

    writer_count = 6
    writes_per_thread = 12
    reader_count = 6
    reads_per_thread = 30
    barrier = threading.Barrier(writer_count + reader_count)
    errors: list[BaseException] = []
    seen_versions: list[str] = []
    versions_lock = threading.Lock()

    def writer(worker_id: int) -> None:
        try:
            barrier.wait()
            for step in range(writes_per_thread):
                warn = round(1.0 + (step % 5) * 0.2, 2)
                act = round(warn + 1.5, 2)
                saved = store.save_thresholds(
                    f"合成质量员-{worker_id}",
                    "rbqm_lead",
                    [_valid_rule(warningThreshold=warn, actionThreshold=act)],
                )
                with versions_lock:
                    seen_versions.append(saved["configVersion"])
        except BaseException as exc:  # pragma: no cover - asserted empty below
            errors.append(exc)

    def reader(_reader_id: int) -> None:
        try:
            barrier.wait()
            for _ in range(reads_per_thread):
                _ = store.thresholds()
                _ = store.risks()
                _ = store.audits()
                _ = store.study_view()
                _ = store.snapshot()
                _ = store.list_reviews()
                _ = store.review_summary()
                _ = store.capa_evidence_readiness()
                # Persisted file must always be valid, complete JSON (never torn/partial).
                raw = target.read_text(encoding="utf-8")
                parsed = json.loads(raw)
                assert isinstance(parsed, dict)
                assert parsed["state"]["configVersion"].startswith("v")
        except BaseException as exc:  # pragma: no cover - asserted empty below
            errors.append(exc)

    with ThreadPoolExecutor(max_workers=writer_count + reader_count) as pool:
        futures = [pool.submit(writer, i) for i in range(writer_count)]
        futures += [pool.submit(reader, i) for i in range(reader_count)]
        for fut in futures:
            fut.result()

    assert errors == []
    total_writes = writer_count * writes_per_thread
    assert len(seen_versions) == total_writes
    assert len(set(seen_versions)) == total_writes
    assert store.config_version == f"v{1 + total_writes}"

    # Verify audit event IDs and timestamps are unique and valid ISO-8601 (crosses 60s rollover!)
    events = store.audits()["events"]
    event_ids = [ev["eventId"] for ev in events]
    assert len(event_ids) == len(set(event_ids))
    threshold_events = [ev for ev in events if ev["type"] == "THRESHOLD_SET" and ev["before"].get("configVersion")]
    assert len(threshold_events) == total_writes
    for ev in threshold_events:
        assert ":60" not in ev["at"]
        datetime.fromisoformat(ev["at"].replace("Z", "+00:00"))

    # Persisted file matches final in-memory state after reload
    reloaded = Store(persist_path=target)
    assert reloaded.config_version == store.config_version
    assert len(reloaded.audits()["events"]) == len(events)
    assert [p for p in target.parent.iterdir() if p.suffix == ".tmp"] == []


def test_multithreaded_concurrent_risk_transition_creates_single_task_and_capa():
    store = Store()
    store.transition("RSK-KRI-101", {
        "toStatus": "Under_RCA",
        "operator": "合成监查员",
        "rootCause": "合成根因",
    })

    workers = 8
    barrier = threading.Barrier(workers)
    outcomes: list[str] = []
    outcomes_lock = threading.Lock()

    def attempt(idx: int) -> None:
        barrier.wait()
        try:
            store.transition("RSK-KRI-101", {
                "toStatus": "Action_In_Progress",
                "operator": f"合成监查员-{idx}",
                "assignee": "合成CRA-甲",
                "actionSummary": "合成措施",
            })
            result = "ok"
        except RbqmError as err:
            result = f"err:{err.status}:{err.code}"
        with outcomes_lock:
            outcomes.append(result)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        futs = [pool.submit(attempt, i) for i in range(workers)]
        for fut in futs:
            fut.result()

    assert outcomes.count("ok") == 1
    assert outcomes.count("err:422:ILLEGAL_TRANSITION") == workers - 1
    created_tasks = [t for t in store.tasks() if t["taskId"] == "TASK-RSK-KRI-101"]
    created_capas = [a for a in store.actions() if a["id"] == "CAPA-RSK-KRI-101"]
    assert len(created_tasks) == 1
    assert len(created_capas) == 1


def test_multithreaded_get_store_returns_singleton(monkeypatch, tmp_path):
    monkeypatch.setenv("RBM_RBQM_STORE", str(tmp_path / "singleton.json"))
    # Clear global singleton under lock to test concurrent lazy init.
    from src.rbqm import service as rbqm_service

    with rbqm_service._store_lock:
        rbqm_service._store = None

    workers = 10
    barrier = threading.Barrier(workers)

    def fetch() -> int:
        barrier.wait()
        return id(get_store())

    with ThreadPoolExecutor(max_workers=workers) as pool:
        ids = [fut.result() for fut in [pool.submit(fetch) for _ in range(workers)]]

    assert len(set(ids)) == 1


# ---------------------------------------------------------------------------
# 4. save_thresholds validation hardening (422 fail-closed + zero byte change)
# ---------------------------------------------------------------------------


def test_save_thresholds_valid_synthetic_inputs_succeed_and_persist(tmp_path, monkeypatch):
    store_file = tmp_path / "thresholds.json"
    monkeypatch.setenv("RBM_RBQM_STORE", str(store_file))
    reset_store()

    response = client.post("/api/rbqm/thresholds", json={
        "operator": "合成质量员甲",
        "operatorRole": "rbqm_lead",
        "studyId": "SYN-STUDY-001",
        "rules": [
            _valid_rule(unit="SD", warningThreshold=2.0, actionThreshold=3.0, weight=0.25),
            _valid_rule(
                scope="study_qtl",
                ctqId="CTQ-PD",
                metric="important_pd_proportion",
                dimension="IMPORTANT_PD_PROPORTION",
                unit="proportion",
                warningThreshold=0.05,
                actionThreshold=0.125,
                weight=0.5,
            ),
            _valid_rule(
                metric="overdue_consent_rate",
                unit="百分比",
                warningThreshold=4.0,
                actionThreshold=9.0,
                weight=0.0,
            ),
        ],
    })
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["ok"] is True
    assert body["configVersion"] == "v2"
    assert store_file.exists()
    persisted = json.loads(store_file.read_text(encoding="utf-8"))
    assert persisted["state"]["configVersion"] == "v2"
    assert persisted["state"]["versions"][-1]["studyId"] == "SYN-STUDY-001"


@pytest.mark.parametrize(
    "raw_body,expected_code",
    [
        # Raw JSON NaN / Infinity / -Infinity
        (
            '{"operator":"合成质量员甲","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":NaN,"actionThreshold":3,"weight":0.25}]}',
            "INVALID_JSON",
        ),
        (
            '{"operator":"合成质量员甲","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":Infinity,"weight":0.25}]}',
            "INVALID_JSON",
        ),
        (
            '{"operator":"合成质量员甲","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":3,"weight":-Infinity}]}',
            "INVALID_JSON",
        ),
        # Overflow float literal (1e309 -> inf)
        (
            '{"operator":"合成质量员甲","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":1e309,"weight":0.25}]}',
            "NON_FINITE",
        ),
        # Huge integer overflow (10**400 -> OverflowError in float())
        (
            f'{{"operator":"合成质量员甲","rules":[{{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":{10**400},"weight":0.25}}]}}',
            "NUMERIC_OVERFLOW",
        ),
        # Extreme digit integer (5001 digits -> int_max_str_digits ValueError in json.loads)
        (
            '{"operator":"合成质量员甲","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":1'
            + ("0" * 5000)
            + ',"weight":0.25}]}',
            "INVALID_JSON",
        ),
        # Malformed JSON and non-object JSON
        ("{not valid json", "INVALID_JSON"),
        ("[]", "INVALID_PAYLOAD"),
    ],
)
def test_save_thresholds_raw_malformed_and_non_finite_json_returns_422_zero_writeback(
    tmp_path, monkeypatch, raw_body, expected_code
):
    store_file = tmp_path / "thresholds.json"
    monkeypatch.setenv("RBM_RBQM_STORE", str(store_file))
    store = reset_store()
    store.persist()
    bytes_before = store_file.read_bytes()
    before_thresholds = client.get("/api/rbqm/thresholds").json()

    resp = client.post(
        "/api/rbqm/thresholds",
        content=raw_body.encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert body["ok"] is False
    assert body["code"] == "THRESHOLD_INVALID"
    assert body["configVersion"] == "v1"
    codes = {item["code"] for item in body["fieldErrors"]}
    assert expected_code in codes

    # Zero writeback: persisted bytes and API view are completely unchanged.
    assert store_file.read_bytes() == bytes_before
    assert client.get("/api/rbqm/thresholds").json() == before_thresholds


@pytest.mark.parametrize(
    "payload,expected_codes",
    [
        # Booleans must NOT be coerced to 0.0 / 1.0
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(warningThreshold=True, actionThreshold=3)]},
            {"INVALID_NUMBER"},
        ),
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(actionThreshold=False)]},
            {"INVALID_NUMBER"},
        ),
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(weight=True)]},
            {"INVALID_NUMBER"},
        ),
        # Numeric strings must NOT be silently coerced
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(warningThreshold="2.0")]},
            {"INVALID_NUMBER"},
        ),
        # Non-positive thresholds (0 and negative)
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(warningThreshold=0, actionThreshold=3)]},
            {"NON_POSITIVE_THRESHOLD"},
        ),
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(warningThreshold=-1, actionThreshold=3)]},
            {"NON_POSITIVE_THRESHOLD"},
        ),
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(warningThreshold=2, actionThreshold=0)]},
            {"NON_POSITIVE_THRESHOLD", "THRESHOLD_ORDER"},
        ),
        # Equal warning and action threshold
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(warningThreshold=3.0, actionThreshold=3.0)]},
            {"THRESHOLD_ORDER"},
        ),
        # Unit range violations
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(unit="%", warningThreshold=50, actionThreshold=101)]},
            {"OUT_OF_RANGE"},
        ),
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(unit="百分比", warningThreshold=101, actionThreshold=120)]},
            {"OUT_OF_RANGE"},
        ),
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(unit="proportion", warningThreshold=0.5, actionThreshold=1.5)]},
            {"OUT_OF_RANGE"},
        ),
        # Weight > 1.0
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(weight=1.5)]},
            {"OUT_OF_RANGE"},
        ),
        # Invalid unit / scope / required fields / empty rules / duplicate rules
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(unit="INVALID_UNIT")]},
            {"INVALID_UNIT"},
        ),
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(unit="   ")]},
            {"REQUIRED"},
        ),
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(scope="global_admin")]},
            {"INVALID_SCOPE"},
        ),
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(ctqId="", metric=" ", dimension="")]},
            {"REQUIRED"},
        ),
        (
            {"operator": "合成质量员甲", "rules": []},
            {"RULES_REQUIRED"},
        ),
        (
            {"operator": "   ", "rules": [_valid_rule()]},
            {"REQUIRED"},
        ),
        (
            {"operator": "合成质量员甲", "operatorRole": "   ", "rules": [_valid_rule()]},
            {"REQUIRED"},
        ),
        (
            {"operator": "合成质量员甲", "rules": [_valid_rule(), _valid_rule(warningThreshold=1.5, actionThreshold=2.5)]},
            {"DUPLICATE_RULE"},
        ),
        # Non-SYN-* studyId (top-level and rule-level)
        (
            {"operator": "合成质量员甲", "studyId": "REAL-STUDY-001", "rules": [_valid_rule()]},
            {"NON_SYNTHETIC_STUDY"},
        ),
        (
            {"operator": "合成质量员甲", "studyId": "NCT01234567", "rules": [_valid_rule()]},
            {"NON_SYNTHETIC_STUDY"},
        ),
        (
            {"operator": "合成质量员甲", "studyId": "SYN-", "rules": [_valid_rule()]},
            {"NON_SYNTHETIC_STUDY"},
        ),
        (
            {"operator": "合成质量员甲", "studyId": " SYN-STUDY-001", "rules": [_valid_rule()]},
            {"NON_SYNTHETIC_STUDY"},
        ),
        (
            {"operator": "合成质量员甲", "studyId": None, "rules": [_valid_rule()]},
            {"NON_SYNTHETIC_STUDY"},
        ),
        (
            {"operator": "合成质量员甲", "studyId": "SYN-STUDY-001", "rules": [_valid_rule(studyId="REAL-001")]},
            {"NON_SYNTHETIC_STUDY"},
        ),
        (
            {"operator": "合成质量员甲", "studyId": "SYN-STUDY-001", "rules": [_valid_rule(studyId="SYN-STUDY-999")]},
            {"NON_SYNTHETIC_STUDY"},
        ),
    ],
)
def test_save_thresholds_invalid_payloads_return_422_with_zero_writeback(
    tmp_path, monkeypatch, payload, expected_codes
):
    store_file = tmp_path / "thresholds.json"
    monkeypatch.setenv("RBM_RBQM_STORE", str(store_file))
    store = reset_store()
    store.persist()
    bytes_before = store_file.read_bytes()
    before_thresholds = client.get("/api/rbqm/thresholds").json()

    resp = client.post("/api/rbqm/thresholds", json=payload)
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert body["ok"] is False
    assert body["code"] == "THRESHOLD_INVALID"
    assert body["configVersion"] == "v1"
    codes = {item["code"] for item in body["fieldErrors"]}
    assert expected_codes.issubset(codes), f"expected {expected_codes} in {codes}"

    assert store_file.read_bytes() == bytes_before
    assert client.get("/api/rbqm/thresholds").json() == before_thresholds


def test_store_direct_python_save_thresholds_rejects_nan_inf_bool_overflow_and_non_syn(tmp_path):
    store_file = tmp_path / "direct.json"
    store = Store(persist_path=store_file)
    store.persist()
    bytes_before = store_file.read_bytes()

    bad_calls = [
        ("合成质量员甲", "rbqm_lead", [_valid_rule(warningThreshold=float("nan"))], None, "NON_FINITE"),
        ("合成质量员甲", "rbqm_lead", [_valid_rule(actionThreshold=float("inf"))], None, "NON_FINITE"),
        ("合成质量员甲", "rbqm_lead", [_valid_rule(weight=float("-inf"))], None, "NON_FINITE"),
        ("合成质量员甲", "rbqm_lead", [_valid_rule(actionThreshold=10**400)], None, "NUMERIC_OVERFLOW"),
        ("合成质量员甲", "rbqm_lead", [_valid_rule(warningThreshold=True)], None, "INVALID_NUMBER"),
        ("合成质量员甲", "rbqm_lead", [_valid_rule()], "REAL-STUDY-01", "NON_SYNTHETIC_STUDY"),
    ]
    for op, role, rules, study_id, expected_code in bad_calls:
        with pytest.raises(RbqmError) as exc_info:
            store.save_thresholds(op, role, rules, study_id=study_id)
        assert exc_info.value.status == 422
        assert exc_info.value.code == "THRESHOLD_INVALID"
        codes = {item["code"] for item in exc_info.value.field_errors}
        assert expected_code in codes

    assert store.config_version == "v1"
    assert store_file.read_bytes() == bytes_before


@pytest.mark.parametrize(
    "raw_body,expected_field",
    [
        # Top-level duplicate studyId: invalid REAL-001 shadowed by valid SYN-STUDY-001
        (
            '{"operator":"合成质量员甲","studyId":"REAL-001","studyId":"SYN-STUDY-001","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":3,"weight":0.25}]}',
            "studyId",
        ),
        # Top-level duplicate studyId in reverse order
        (
            '{"operator":"合成质量员甲","studyId":"SYN-STUDY-001","studyId":"REAL-001","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":3,"weight":0.25}]}',
            "studyId",
        ),
        # Nested rule duplicate warningThreshold: negative shadowed by positive
        (
            '{"operator":"合成质量员甲","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":-5,"warningThreshold":2,"actionThreshold":3,"weight":0.25}]}',
            "warningThreshold",
        ),
        # Nested rule duplicate actionThreshold
        (
            '{"operator":"合成质量员甲","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":1,"actionThreshold":5,"weight":0.25}]}',
            "actionThreshold",
        ),
        # Nested rule duplicate weight: negative shadowed by valid
        (
            '{"operator":"合成质量员甲","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":3,"weight":-1,"weight":0.25}]}',
            "weight",
        ),
        # Top-level duplicate operator
        (
            '{"operator":"","operator":"合成质量员甲","rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":3,"weight":0.25}]}',
            "operator",
        ),
        # Deeply nested duplicate key inside extra object
        (
            '{"operator":"合成质量员甲","extra":{"a":1,"a":2},"rules":[{"scope":"site_kri","ctqId":"CTQ-ICF","metric":"informed_consent_sd","dimension":"INFORMED CONSENT","unit":"SD","warningThreshold":2,"actionThreshold":3,"weight":0.25}]}',
            "a",
        ),
    ],
)
def test_save_thresholds_rejects_duplicate_json_keys_at_any_level_with_422_zero_writeback(
    tmp_path, monkeypatch, raw_body, expected_field
):
    store_file = tmp_path / "dup-keys.json"
    monkeypatch.setenv("RBM_RBQM_STORE", str(store_file))
    store = reset_store()
    store.persist()
    bytes_before = store_file.read_bytes()
    before_thresholds = client.get("/api/rbqm/thresholds").json()

    resp = client.post(
        "/api/rbqm/thresholds",
        content=raw_body.encode("utf-8"),
        headers={"Content-Type": "application/json"},
    )
    assert resp.status_code == 422, resp.text
    body = resp.json()
    assert body["ok"] is False
    assert body["code"] == "THRESHOLD_INVALID"
    assert body["configVersion"] == "v1"
    assert any(
        err["code"] == "DUPLICATE_JSON_KEY" and err["field"] == expected_field
        for err in body["fieldErrors"]
    )
    assert store_file.read_bytes() == bytes_before
    assert client.get("/api/rbqm/thresholds").json() == before_thresholds


def test_reset_store_coordinates_with_old_store_lock_during_inflight_write(tmp_path, monkeypatch):
    store_file = tmp_path / "reset-race.json"
    monkeypatch.setenv("RBM_RBQM_STORE", str(store_file))
    old_store = reset_store()

    in_write = threading.Event()
    release_write = threading.Event()
    events: list[str] = []
    real_atomic = rbqm_store_mod.atomic_write_json

    def delayed_atomic(path, payload, **kwargs):
        events.append("write_start")
        in_write.set()
        assert release_write.wait(timeout=5)
        result = real_atomic(path, payload, **kwargs)
        events.append("write_end")
        return result

    monkeypatch.setattr("src.rbqm.service.atomic_write_json", delayed_atomic)

    write_error: list[BaseException] = []
    reset_error: list[BaseException] = []
    new_store_holder: list[Store] = []

    def do_write() -> None:
        try:
            old_store.save_thresholds("合成质量员甲", "rbqm_lead", [_valid_rule()])
        except BaseException as exc:  # pragma: no cover
            write_error.append(exc)

    def do_reset() -> None:
        try:
            assert in_write.wait(timeout=5)
            events.append("reset_enter")
            fresh = reset_store()
            events.append("reset_done")
            new_store_holder.append(fresh)
        except BaseException as exc:  # pragma: no cover
            reset_error.append(exc)

    t_write = threading.Thread(target=do_write)
    t_reset = threading.Thread(target=do_reset)
    t_write.start()
    t_reset.start()

    assert in_write.wait(timeout=5)
    # Give reset thread a moment to block on old_store._lock before releasing write.
    threading.Event().wait(0.05)
    assert "reset_done" not in events
    release_write.set()

    t_write.join(timeout=5)
    t_reset.join(timeout=5)
    assert not t_write.is_alive()
    assert not t_reset.is_alive()
    assert write_error == []
    assert reset_error == []
    assert events.index("write_end") < events.index("reset_done")
    assert len(new_store_holder) == 1
    assert new_store_holder[0] is get_store()
    assert new_store_holder[0] is not old_store
    assert old_store.retired is True
    assert new_store_holder[0].retired is False
    assert new_store_holder[0].config_version == "v1"
    assert not store_file.exists()


def test_retired_old_store_rejects_writes_and_keeps_disk_and_new_singleton_clean(tmp_path, monkeypatch):
    store_file = tmp_path / "retired-guard.json"
    monkeypatch.setenv("RBM_RBQM_STORE", str(store_file))
    old_store = get_store()
    assert old_store.retired is False

    new_store = reset_store()
    assert old_store.retired is True
    assert new_store.retired is False
    assert new_store is get_store()
    assert new_store.config_version == "v1"
    assert not store_file.exists()

    # Old reference must fail closed without mutating memory or recreating the file on disk.
    with pytest.raises(StoreRetiredError):
        old_store.save_thresholds("合成质量员甲", "rbqm_lead", [_valid_rule()])
    with pytest.raises(StoreRetiredError):
        old_store.transition("RSK-KRI-101", {
            "toStatus": "Under_RCA",
            "operator": "合成监查员",
            "rootCause": "合成根因",
        })
    with pytest.raises(StoreRetiredError):
        old_store.record_site_exceedances("合成监查员", [{
            "studyId": "SYN-STUDY-001",
            "siteId": "SYN-SITE-101",
            "metric": "informed_consent_sd",
            "value": 3.5,
            "observedAt": "2026-11-24",
        }])
    with pytest.raises(StoreRetiredError):
        old_store.confirm_study_candidate("CAND-SYN-SITE-101-informed_consent_sd", "合成质量员甲")
    with pytest.raises(StoreRetiredError):
        old_store.persist()
    with pytest.raises(StoreRetiredError):
        old_store.clock()

    assert old_store.config_version == "v1"
    assert new_store.config_version == "v1"
    assert not store_file.exists()

    # Even after new_store persists v1 to disk, old_store writes must leave disk bytes untouched.
    new_store.persist()
    v1_bytes = store_file.read_bytes()
    with pytest.raises(StoreRetiredError):
        old_store.save_thresholds("合成质量员甲", "rbqm_lead", [_valid_rule(warningThreshold=1.5, actionThreshold=4.0)])
    assert store_file.read_bytes() == v1_bytes
    assert new_store.config_version == "v1"
    assert Store(persist_path=store_file).config_version == "v1"



import importlib.util
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("relative_p95", ROOT / "scripts" / "verify_relative_p95.py")
assert SPEC and SPEC.loader
gate = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(gate)


def test_parity_diff_rejects_boolean_number_alias():
    spec = importlib.util.spec_from_file_location("dual_parity", ROOT / "scripts" / "verify_dual_engine_parity.py")
    assert spec and spec.loader
    parity = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(parity)
    assert list(parity.differences(True, 1, "/flag")) == ["/flag: Python=True TS=1"]


def test_locked_baseline_strict_blocks_and_warn_reports(tmp_path, monkeypatch, capsys):
    baseline = tmp_path / "baseline.json"
    baseline.write_text(json.dumps({"baselineP95Ms": 1.0, "provisionalExperimentalAssumption": True}))
    monkeypatch.setattr(gate, "sample_three_rounds", lambda: [50.0, 50.0, 50.0])
    monkeypatch.delenv("RBM_PARITY_PERF_GATE_MODE", raising=False)
    for extra_args, expected_exit in (([], 1), (["--mode", "warn"], 0)):
        monkeypatch.setattr(sys, "argv", ["gate", "--baseline-file", str(baseline), *extra_args])
        assert gate.main() == expected_exit
        result = json.loads(capsys.readouterr().out)
        assert result["baselineP95Ms"] == 1.0
        assert result["newP95Ms"] == 50.0
        assert result["initialP95Ms"] == result["confirmationP95Ms"] == 50.0
        assert result["transientSpikeRecovered"] is False
        assert result["pass"] is False


def test_transient_slowdown_recovers_on_independent_confirmation(tmp_path, monkeypatch, capsys):
    baseline = tmp_path / "baseline.json"
    baseline.write_text(json.dumps({"baselineP95Ms": 1.0, "provisionalExperimentalAssumption": True}))
    attempts = iter(([50.0, 50.0, 50.0], [10.0, 10.0, 10.0]))
    monkeypatch.setattr(gate, "sample_three_rounds", lambda: next(attempts))
    monkeypatch.delenv("RBM_PARITY_PERF_GATE_MODE", raising=False)
    monkeypatch.setattr(sys, "argv", ["gate", "--baseline-file", str(baseline)])
    assert gate.main() == 0
    result = json.loads(capsys.readouterr().out)
    assert result["mode"] == "strict"
    assert result["initialP95Ms"] == 50.0
    assert result["confirmationP95Ms"] == 10.0
    assert result["transientSpikeRecovered"] is True
    assert result["pass"] is True


def test_explicit_calibration_writes_three_round_median(tmp_path, monkeypatch, capsys):
    baseline = tmp_path / "baseline.json"
    monkeypatch.setattr(gate, "sample_three_rounds", lambda: [8.0, 5.0, 7.0])
    monkeypatch.setattr(sys, "argv", ["gate", "--baseline-file", str(baseline), "--calibrate"])
    assert gate.main() == 0
    assert json.loads(baseline.read_text())["baselineP95Ms"] == 7.0


def _storage_fingerprint(path):
    if not path.exists():
        return False, 0, None
    data = path.read_bytes()
    return True, len(data), hashlib.sha256(data).hexdigest()


def _make_lifecycle(path):
    code = """
import sys
from pathlib import Path
from src.ctq.extractor import extract_protocol
from src.ctq.service import create_draft, approve_draft, reject_draft
parsed = extract_protocol(Path(sys.argv[1]).read_text())
first = create_draft(parsed)
approve_draft(first['draftId'], 'synthetic-reviewer', [
    {'candidateId': 'KRI-01', 'accept': True, 'warningThreshold': 4,
     'actionThreshold': 9, 'monitoringMethod': 'CENTRAL_REVIEW'},
    {'candidateId': 'QTL-01', 'accept': True, 'warningThreshold': 3,
     'actionThreshold': 6, 'monitoringMethod': 'SYSTEM_CHECK'},
    {'candidateId': 'CD-01', 'accept': False},
])
second = create_draft(parsed)
reject_draft(second['draftId'], 'synthetic-reviewer', 'synthetic rejection')
"""
    env = {**os.environ, "RBM_CTQ_STORE": str(path)}
    subprocess.run([sys.executable, "-c", code, str(ROOT / "backend/tests/fixtures/synthetic_mist_protocol.txt")],
                   cwd=ROOT / "backend", env=env, check=True)


@pytest.mark.parametrize("state", ["missing", "lifecycle", "preapproved"])
def test_real_ctq_storage_three_states_remain_byte_identical(tmp_path, state, monkeypatch):
    real = tmp_path / "var" / "ctq-monitoring-plan.json"
    real.parent.mkdir()
    if state == "lifecycle":
        _make_lifecycle(real)
    elif state == "preapproved":
        real.write_text(json.dumps({
            "versions": {"MP-SYN-001": {"versionId": "MP-SYN-001", "studyCode": "SYN-STUDY-001",
                                          "status": "approved", "approvalStatus": "approved", "rules": []}},
            "version_order": ["MP-SYN-001"], "drafts": {}, "events": [], "seq": {"MP": 1},
        }), encoding="utf-8")
    before = _storage_fingerprint(real)
    env = {**os.environ, "RBM_CTQ_STORE": str(real)}
    env.pop("RBM_PARITY_PERF_GATE_MODE", None)
    spec = importlib.util.spec_from_file_location("dual_parity_storage", ROOT / "scripts/verify_dual_engine_parity.py")
    assert spec and spec.loader
    parity_module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(parity_module)
    monkeypatch.setenv("RBM_CTQ_STORE", str(real))
    with parity_module.isolated_ctq_store(ROOT) as isolated:
        baseline_payload = parity_module.python_payload()
    assert isolated["zeroWriteback"] is True
    assert _storage_fingerprint(real) == before
    baseline_file = tmp_path / "current-schema-python-baseline.json"
    baseline_file.write_text(json.dumps(baseline_payload, ensure_ascii=False), encoding="utf-8")
    parity = subprocess.run([sys.executable, str(ROOT / "scripts/verify_dual_engine_parity.py"),
                             "--static-file", str(baseline_file),
                             "--mode", "strict"], cwd=ROOT, env=env, capture_output=True, text=True)
    assert parity.returncode == 0, parity.stdout + parity.stderr
    assert "driftCount=0" in parity.stdout
    assert _storage_fingerprint(real) == before
    perf = subprocess.run([sys.executable, str(ROOT / "scripts/verify_relative_p95.py"), "--mode", "warn"],
                          cwd=ROOT, env=env, capture_output=True, text=True)
    assert perf.returncode == 0, perf.stdout + perf.stderr
    metrics = json.loads(perf.stdout)
    assert metrics["ctqStoreVerification"]["zeroWriteback"] is True
    assert metrics["ctqStoreVerification"]["isolatedFileCreated"] is False
    assert metrics["concurrentReadsCheck"]["deterministic"] is True
    assert _storage_fingerprint(real) == before
    print(json.dumps({"state": state, "realCtqExisted": before[0], "realCtqBytes": before[1],
                      "realCtqSha256": before[2], "parityDriftCount": 0,
                      "newP95Ms": metrics["newP95Ms"], "zeroWriteback": metrics["zeroWriteback"]},
                     sort_keys=True))
    if state == "preapproved":
        for extra_args, expected in (([], 1), (["--mode", "warn"], 0)):
            drift = subprocess.run([sys.executable, str(ROOT / "scripts/verify_dual_engine_parity.py"),
                                    "--static-file", str(baseline_file),
                                    "--inject-drift", *extra_args], cwd=ROOT, env=env,
                                   capture_output=True, text=True)
            assert drift.returncode == expected, drift.stdout + drift.stderr
            assert "driftCount=1" in drift.stdout
            assert _storage_fingerprint(real) == before
        tampered = json.loads(baseline_file.read_text(encoding="utf-8"))
        tampered["capa"]["watermark"] += "x"
        tampered_file = tmp_path / "tampered-python-baseline.json"
        tampered_file.write_text(json.dumps(tampered, ensure_ascii=False), encoding="utf-8")
        mismatch = subprocess.run([sys.executable, str(ROOT / "scripts/verify_dual_engine_parity.py"),
                                   "--static-file", str(tampered_file)], cwd=ROOT, env=env,
                                  capture_output=True, text=True)
        assert mismatch.returncode == 1, mismatch.stdout + mismatch.stderr
        assert "/capa/watermark" in mismatch.stdout
        assert "driftCount=1" in mismatch.stdout
        assert _storage_fingerprint(real) == before

import importlib.util
import json
from pathlib import Path
import sys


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
    for mode, expected_exit in (("strict", 1), ("warn", 0)):
        monkeypatch.setattr(sys, "argv", ["gate", "--baseline-file", str(baseline), "--mode", mode])
        assert gate.main() == expected_exit
        result = json.loads(capsys.readouterr().out)
        assert result["baselineP95Ms"] == 1.0
        assert result["newP95Ms"] == 50.0
        assert result["pass"] is False


def test_explicit_calibration_writes_three_round_median(tmp_path, monkeypatch, capsys):
    baseline = tmp_path / "baseline.json"
    monkeypatch.setattr(gate, "sample_three_rounds", lambda: [8.0, 5.0, 7.0])
    monkeypatch.setattr(sys, "argv", ["gate", "--baseline-file", str(baseline), "--calibrate"])
    assert gate.main() == 0
    assert json.loads(baseline.read_text())["baselineP95Ms"] == 7.0

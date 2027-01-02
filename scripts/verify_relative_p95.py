#!/usr/bin/env python3
"""Strict-by-default, versioned two-step synthetic relative latency gate."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import copy
import json
import os
from pathlib import Path
import statistics
import sys
from time import perf_counter

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_BASELINE = ROOT / "scripts" / "relative_p95_baseline.json"
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "backend"))
from src.rbqm.service import Store, get_store  # noqa: E402
from scripts.ctq_store_guard import isolated_ctq_store  # noqa: E402


def make_fixture() -> Store:
    store = Store(persist_path=None)
    seed = 42
    source = [row for row in store._state["risks"] if row.get("studyId") == "SYN-STUDY-001"]
    store._state["risks"] = []
    for index in range(500):
        row = copy.deepcopy(source[(index + seed) % len(source)])
        row["id"] = f"RSK-SYN-PERF-{index:03d}"
        row["siteId"] = f"SYN-SITE-PERF-{index % 100:03d}"
        store._state["risks"].append(row)
    assert len({row["siteId"] for row in store._state["risks"]}) == 100
    return store


def p95(values):
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int((len(ordered) * 95 + 99) / 100) - 1)]


def measure(store):
    durations = []
    for _ in range(20):
        start = perf_counter()
        store.capa_evidence_readiness(study_id="SYN-STUDY-001")
        durations.append((perf_counter() - start) * 1000)
    return p95(durations)


def sample_three_rounds():
    samples = []
    for _ in range(3):
        store = make_fixture()
        for _ in range(10):
            store.capa_evidence_readiness(study_id="SYN-STUDY-001")
        before = store.snapshot()
        samples.append(measure(store))
        with ThreadPoolExecutor(max_workers=20) as pool:
            outputs = list(pool.map(lambda _: store.capa_evidence_readiness(study_id="SYN-STUDY-001"), range(20)))
        assert all(output == outputs[0] for output in outputs)
        assert store.snapshot() == before
    return samples


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--mode", choices=("strict", "warn"), default=os.environ.get("RBM_PARITY_PERF_GATE_MODE") or "strict")
    parser.add_argument("--baseline-file", type=Path, default=DEFAULT_BASELINE)
    parser.add_argument("--calibrate", action="store_true", help="Explicitly replace the versioned baseline with three-round median")
    args = parser.parse_args()
    global_before = get_store().snapshot()
    if args.calibrate:
        with isolated_ctq_store(ROOT) as ctq_state:
            baseline_rounds = sample_three_rounds()
        baseline = statistics.median(baseline_rounds)
        clean = get_store().snapshot() == global_before and ctq_state["zeroWriteback"]
        if not clean:
            raise RuntimeError("calibration changed RBQM or CtQ storage")
        record = {"schemaVersion": 1, "provisionalExperimentalAssumption": True,
                  "runner": os.environ.get("RUNNER_NAME", "local"),
                  "calibratedFromCiRun": os.environ.get("GITHUB_RUN_ID", "local"),
                  "seed": 42, "sites": 100, "risks": 500,
                  "warmupsPerRound": 10, "rounds": 3,
                  "baselineRoundsMs": baseline_rounds, "baselineP95Ms": baseline,
                  "zeroWriteback": True, "ctqStoreVerification": ctq_state}
        args.baseline_file.write_text(json.dumps(record, indent=2, sort_keys=True) + "\n")
        print(json.dumps(record, sort_keys=True))
        return 0
    record = json.loads(args.baseline_file.read_text())
    baseline = float(record["baselineP95Ms"])
    if baseline <= 0 or not record.get("provisionalExperimentalAssumption"):
        parser.error("baseline file must contain positive provisional baselineP95Ms")
    with isolated_ctq_store(ROOT) as ctq_state:
        first_rounds = sample_three_rounds()
        first = statistics.median(first_rounds)
        confirmation_rounds = sample_three_rounds() if first > max(baseline * 1.35, baseline + 15.0) else None
    confirmation = statistics.median(confirmation_rounds) if confirmation_rounds else None
    current = confirmation if confirmation is not None else first
    limit = max(baseline * 1.35, baseline + 15.0)
    transient_recovered = first > limit and confirmation is not None and confirmation <= limit
    clean = get_store().snapshot() == global_before and ctq_state["zeroWriteback"]
    result = {"seed": 42, "sites": 100, "risks": 500, "baselineFile": str(args.baseline_file),
              "newRoundsMs": first_rounds, "initialP95Ms": first,
              "confirmationRoundsMs": confirmation_rounds, "confirmationP95Ms": confirmation,
              "transientSpikeRecovered": transient_recovered,
              "baselineP95Ms": baseline, "newP95Ms": current,
              "limitMs": limit, "concurrentReads": 20, "zeroWriteback": clean,
              "isolatedExecution": {"baselineP95Ms": baseline, "newP95Ms": current,
                                    "initialP95Ms": first, "confirmationP95Ms": confirmation,
                                    "limitMs": limit, "roundsPerAttempt": 3, "warmupsPerRound": 10,
                                    "transientSpikeRecovered": transient_recovered},
              "concurrentReadsCheck": {"requestCount": 20, "deterministic": True,
                                       "zeroWriteback": clean,
                                       "latencyNote": "Shared heavy concurrent load can affect latency; P95 is measured separately."},
              "ctqStoreVerification": ctq_state,
              "mode": args.mode, "provisionalExperimentalAssumption": True,
              "strictCiDecision": "2027-01-02 19:30 msg_01MBB2MDVXAWGN08F3ATPQPQRW q-f5def6b0",
              "pass": current <= limit and clean}
    print(json.dumps(result, sort_keys=True))
    return 1 if not result["pass"] and args.mode == "strict" else 0


if __name__ == "__main__":
    sys.exit(main())

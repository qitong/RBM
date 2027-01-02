#!/usr/bin/env python3
"""Compare real Python API responses with the five TypeScript static engines."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT / "backend"))
from fastapi.testclient import TestClient  # noqa: E402
from src.rbqm.service import get_store  # noqa: E402
from scripts.ctq_store_guard import isolated_ctq_store  # noqa: E402

PATHS = {
    "capa": "/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001",
    "capaEmpty": "/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001&readiness=close_allowed",
    "capaIntersection": "/api/rbqm/capa/evidence-readiness?studyId=SYN-STUDY-001&readiness=missing_root_cause&readiness=missing_effectiveness",
    "review": "/api/rbqm/review-summary?studyId=SYN-STUDY-001",
    "budget": "/api/rbqm/resource-optimizer/budget-brief?studyId=SYN-STUDY-OPT-001&budgets=46",
    "optimizer": "/api/rbqm/resource-optimizer?studyId=SYN-STUDY-OPT-001&maxSignals=46",
    "audit": "/api/rbqm/threshold-sources/audit-checklist?studyId=SYN-STUDY-001",
    "auditEmpty": "/api/rbqm/threshold-sources/audit-checklist?studyId=SYN-STUDY-001&diffCategory=MATCHED",
}
UTC = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$")


def normalize(value):
    if isinstance(value, dict):
        return {key: normalize(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        return [normalize(item) for item in value]
    if isinstance(value, float):
        return round(value, 8)
    if isinstance(value, str) and UTC.fullmatch(value):
        return "<UTC>"
    return value


def differences(left, right, pointer=""):
    if isinstance(left, dict) and isinstance(right, dict):
        for key in sorted(left.keys() | right.keys()):
            path = pointer + "/" + key.replace("~", "~0").replace("/", "~1")
            if key not in left or key not in right:
                yield f"{path}: Python={left.get(key, '<missing>')!r} TS={right.get(key, '<missing>')!r}"
            else:
                yield from differences(left[key], right[key], path)
    elif isinstance(left, list) and isinstance(right, list):
        if len(left) != len(right):
            yield f"{pointer}/length: Python={len(left)} TS={len(right)}"
        for index, (a, b) in enumerate(zip(left, right)):
            yield from differences(a, b, f"{pointer}/{index}")
    elif (type(left) is bool) != (type(right) is bool) or left != right:
        yield f"{pointer}: Python={left!r} TS={right!r}"


def python_payload() -> dict[str, dict]:
    """Read every parity route under the caller's isolated empty CtQ store."""
    from src.api.main import app
    from src.ctq import service as ctq_service

    ctq_service.reload_store()
    client = TestClient(app)
    payload: dict[str, dict] = {}
    for name, path in PATHS.items():
        response = client.get(path)
        if response.status_code != 200:
            raise RuntimeError(f"/{name}: Python HTTP {response.status_code}: {response.text}")
        payload[name] = response.json()["data"]
    return payload


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--inject-drift", action="store_true", help="Flip one TS watermark character for negative test")
    parser.add_argument("--static-file", type=Path, help="Current-schema isolated Python fixture for storage-isolation regression tests")
    parser.add_argument("--mode", choices=("strict", "warn"), default=os.environ.get("RBM_PARITY_PERF_GATE_MODE") or "strict")
    args = parser.parse_args()
    before = normalize(get_store().snapshot())
    drift = []
    with isolated_ctq_store(ROOT) as ctq_state:
        if args.static_file:
            static_payload = json.loads(args.static_file.read_text())
        else:
            with tempfile.TemporaryDirectory() as folder:
                snapshot = Path(folder) / "snapshot.json"
                env = {**os.environ, "RBM_PARITY_SNAPSHOT_PATH": str(snapshot)}
                command = ["npx", "vitest", "run", "src/test/staticFallbackParity.test.ts", "--reporter=dot"]
                subprocess.run(command, cwd=ROOT / "frontend", env=env, check=True, stdout=subprocess.DEVNULL)
                static_payload = json.loads(snapshot.read_text())
        if args.inject_drift:
            static_payload["capa"]["watermark"] += "x"
        current_payload = python_payload()
        for name in PATHS:
            python = normalize(current_payload[name])
            static = normalize(static_payload[name])
            if name.startswith("audit"):
                # This field reports the transport in use, not the audit engine.
                python.pop("fallbackActive", None)
                static.pop("fallbackActive", None)
            drift.extend(f"/{name}{item}" for item in differences(python, static))
    if normalize(get_store().snapshot()) != before:
        drift.append("/storage/Store.snapshot: read-only parity changed store")
    print("ctqStoreVerification=" + json.dumps(ctq_state, sort_keys=True))
    for item in drift:
        print(item)
    print(f"driftCount={len(drift)}")
    print(f"gateMode={args.mode}; strictCiDecision=2027-01-02 19:30 msg_01MBB2MDVXAWGN08F3ATPQPQRW q-f5def6b0")
    return int(bool(drift) and args.mode == "strict")


if __name__ == "__main__":
    sys.exit(main())

"""Atomic JSON persistence helpers for RBQM store hardening.

Writes serialize strictly in memory (``allow_nan=False``) before touching the
filesystem, write to a unique sibling temporary file in the target directory,
call ``flush()`` + ``os.fsync()``, and atomically swap via ``os.replace()``.
Any failure unlinks the temporary file and leaves the existing target file
byte-for-byte untouched.
"""

from __future__ import annotations

import json
import os
import tempfile
from pathlib import Path
from typing import Any

RBQM_STORE_ENV = "RBM_RBQM_STORE"


def _reject_non_finite_constant(token: str) -> Any:
    raise ValueError(f"Non-finite JSON constant is not allowed: {token}")


def _reject_duplicate_keys(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    obj: dict[str, Any] = {}
    for key, value in pairs:
        if key in obj:
            raise ValueError(f"Duplicate JSON object key is not allowed: {key}")
        obj[key] = value
    return obj


def rbqm_store_path() -> Path | None:
    """Return the configured RBQM persistence path, or None for pure in-memory mode."""
    raw = os.environ.get(RBQM_STORE_ENV, "").strip()
    return Path(raw) if raw else None


def atomic_write_json(
    path: Path | str,
    payload: Any,
    *,
    indent: int = 2,
    ensure_ascii: bool = False,
    allow_nan: bool = False,
) -> Path:
    """Persist ``payload`` as UTF-8 JSON via same-dir temp file + fsync + os.replace."""
    serialized = json.dumps(
        payload,
        ensure_ascii=ensure_ascii,
        indent=indent,
        allow_nan=allow_nan,
    )
    encoded = serialized.encode("utf-8")

    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)

    tmp_path: str | None = None
    tmp_file = None
    try:
        tmp_file = tempfile.NamedTemporaryFile(
            mode="wb",
            dir=target.parent,
            prefix=f".{target.name}.",
            suffix=".tmp",
            delete=False,
        )
        tmp_path = tmp_file.name
        tmp_file.write(encoded)
        tmp_file.flush()
        os.fsync(tmp_file.fileno())
        tmp_file.close()
        tmp_file = None
        os.replace(tmp_path, target)
        tmp_path = None
        return target
    except BaseException:
        if tmp_file is not None:
            try:
                tmp_file.close()
            except OSError:
                pass
        if tmp_path is not None:
            try:
                os.unlink(tmp_path)
            except FileNotFoundError:
                pass
        raise


def load_json_file(path: Path | str) -> dict[str, Any] | None:
    """Load a JSON object from ``path``, rejecting NaN/Infinity constants."""
    target = Path(path)
    if not target.exists():
        return None
    raw = target.read_text(encoding="utf-8")
    loaded = json.loads(
        raw,
        parse_constant=_reject_non_finite_constant,
        object_pairs_hook=_reject_duplicate_keys,
    )
    if not isinstance(loaded, dict):
        raise ValueError("Persisted RBQM store must be a JSON object")
    return loaded


def serialize_store_state(
    state: dict[str, Any],
    tick: int,
    exceedance_observations: dict[str, list[dict[str, Any]]],
) -> dict[str, Any]:
    """Convert in-memory Store state into a strictly JSON-serializable payload."""
    seen = state.get("seenObservations")
    serialized_state = {
        key: (sorted(seen) if key == "seenObservations" and isinstance(seen, set) else value)
        for key, value in state.items()
    }
    return {
        "schemaVersion": 1,
        "tick": int(tick),
        "state": serialized_state,
        "exceedanceObservations": exceedance_observations,
    }


def deserialize_store_state(
    payload: dict[str, Any],
) -> tuple[dict[str, Any], int, dict[str, list[dict[str, Any]]]]:
    """Restore in-memory Store state from a persisted JSON payload."""
    state = payload.get("state")
    if not isinstance(state, dict):
        raise ValueError("Persisted RBQM store is missing 'state' object")
    tick_raw = payload.get("tick", 0)
    if isinstance(tick_raw, bool) or not isinstance(tick_raw, int) or tick_raw < 0:
        raise ValueError("Persisted RBQM store has invalid 'tick'")
    exceedance_observations = payload.get("exceedanceObservations")
    if exceedance_observations is None:
        exceedance_observations = {}
    if not isinstance(exceedance_observations, dict):
        raise ValueError("Persisted RBQM store has invalid 'exceedanceObservations'")

    restored_state = dict(state)
    raw_seen = restored_state.get("seenObservations")
    if isinstance(raw_seen, list):
        restored_state["seenObservations"] = set(str(item) for item in raw_seen)
    elif isinstance(raw_seen, set):
        restored_state["seenObservations"] = set(raw_seen)
    else:
        restored_state["seenObservations"] = set()

    return restored_state, tick_raw, exceedance_observations

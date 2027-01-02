"""Keep real CtQ storage byte-identical while read-only checks use an empty store."""

from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import tempfile


def fingerprint(path: Path) -> tuple[bool, int, str | None, bytes | None]:
    if not path.exists():
        return False, 0, None, None
    data = path.read_bytes()
    return True, len(data), hashlib.sha256(data).hexdigest(), data


@contextmanager
def isolated_ctq_store(root: Path):
    original_env = os.environ.get("RBM_CTQ_STORE")
    real_path = Path(original_env) if original_env else root / "var" / "ctq-monitoring-plan.json"
    real_path = real_path.resolve()
    before = fingerprint(real_path)
    with tempfile.TemporaryDirectory() as folder:
        isolated_path = Path(folder) / "empty-ctq.json"
        os.environ["RBM_CTQ_STORE"] = str(isolated_path)
        from src.ctq import service as ctq_service
        previous_store = ctq_service._STORE
        ctq_service.reload_store()
        result = {"realPath": str(real_path), "existed": before[0], "bytes": before[1],
                  "sha256": before[2], "isolatedFileCreated": False, "zeroWriteback": False}
        try:
            yield result
        finally:
            after = fingerprint(real_path)
            result["isolatedFileCreated"] = isolated_path.exists()
            result["zeroWriteback"] = before == after and not result["isolatedFileCreated"]
            if original_env is None:
                os.environ.pop("RBM_CTQ_STORE", None)
            else:
                os.environ["RBM_CTQ_STORE"] = original_env
            ctq_service._STORE = previous_store
            if not result["zeroWriteback"]:
                raise RuntimeError("CtQ storage changed or isolated file was created during read-only verification")

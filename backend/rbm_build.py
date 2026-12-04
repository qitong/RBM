"""Build backend that installs a site .pth ahead of Uvicorn's parent process."""

from __future__ import annotations

import base64
import hashlib
import pathlib
import zipfile

from setuptools.build_meta import (
    build_sdist,
    get_requires_for_build_editable,
    get_requires_for_build_sdist,
    get_requires_for_build_wheel,
    prepare_metadata_for_build_editable,
    prepare_metadata_for_build_wheel,
)
from setuptools.build_meta import build_editable as _build_editable
from setuptools.build_meta import build_wheel as _build_wheel

# Runs after the editable path hook, which sorts earlier.
PTH_NAME = "z_rbm_trial_bind.pth"
PTH_BODY = b"import src.trial.bind_hook\n"


def _inject(wheel_directory: str, filename: str) -> str:
    path = pathlib.Path(wheel_directory) / filename
    temporary = path.with_suffix(path.suffix + ".tmp")
    digest = hashlib.sha256(PTH_BODY).digest()
    hashed = base64.urlsafe_b64encode(digest).rstrip(b"=").decode("ascii")
    record_line = f"{PTH_NAME},sha256={hashed},{len(PTH_BODY)}"
    with zipfile.ZipFile(path, "r") as source, zipfile.ZipFile(temporary, "w") as target:
        record_name = None
        record_text = ""
        for info in source.infolist():
            data = source.read(info.filename)
            if info.filename.endswith(".dist-info/RECORD"):
                record_name = info.filename
                record_text = data.decode("utf-8")
                continue
            target.writestr(info, data)
        if record_name is None:
            raise RuntimeError("wheel is missing RECORD")
        rows = [
            row for row in record_text.splitlines()
            if row and not row.startswith(PTH_NAME + ",")
        ]
        rows.append(record_line)
        target.writestr(PTH_NAME, PTH_BODY)
        target.writestr(record_name, ("\n".join(rows) + "\n").encode("utf-8"))
    temporary.replace(path)
    return filename


def build_wheel(wheel_directory, config_settings=None, metadata_directory=None):
    filename = _build_wheel(wheel_directory, config_settings, metadata_directory)
    return _inject(wheel_directory, filename)


def build_editable(wheel_directory, config_settings=None, metadata_directory=None):
    filename = _build_editable(wheel_directory, config_settings, metadata_directory)
    return _inject(wheel_directory, filename)

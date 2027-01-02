"""Shared, read-only HTTP query contract primitives.

Callers own their domain-specific error codes and value validation.
"""

from fastapi import Request
import math


def raw_query(request: Request) -> str:
    value = request.scope.get("query_string", b"")
    return value.decode("latin-1") if isinstance(value, bytes) else ""


def query_bytes(request: Request) -> bytes | None:
    value = request.scope.get("query_string", b"")
    return bytes(value) if isinstance(value, (bytes, bytearray)) else None


def query_segments(request: Request) -> list[tuple[str, str]] | None:
    raw = raw_query(request)
    if not raw:
        return []
    segments = raw.split("&")
    if any(not segment or "=" not in segment for segment in segments):
        return None
    return [tuple(segment.split("=", 1)) for segment in segments]


def accepts_markdown(request: Request) -> bool:
    """Use explicit Markdown only when it outranks JSON and HTML."""
    weights: dict[str, float] = {}
    for item in ",".join(request.headers.getlist("accept")).split(","):
        parts = [part.strip().lower() for part in item.split(";")]
        media = parts[0]
        if media not in {"text/markdown", "application/json", "text/html"}:
            continue
        weight = 1.0
        for part in parts[1:]:
            if part.startswith("q="):
                try:
                    weight = float(part[2:])
                except ValueError:
                    weight = 0.0
                if not math.isfinite(weight) or not 0.0 <= weight <= 1.0:
                    weight = 0.0
        weights[media] = max(weights.get(media, 0.0), weight)
    markdown = weights.get("text/markdown", 0.0)
    return markdown > 0 and markdown > weights.get("application/json", 0.0) and markdown > weights.get("text/html", 0.0)

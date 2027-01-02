from fastapi.testclient import TestClient
from datetime import datetime, timezone

from src.api.main import app
from src.api import rbqm_routes
from src.rbqm import review_pack


client = TestClient(app)


def test_markdown_negotiation_and_byte_identity(monkeypatch):
    monkeypatch.setattr(rbqm_routes, "_utc_export_stamp", lambda: "2026-11-18T03:00:00Z")
    class FrozenDatetime(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 11, 18, 3, 0, tzinfo=timezone.utc)
    monkeypatch.setattr(review_pack, "datetime", FrozenDatetime)
    for path in ("/api/rbqm/review-summary", "/api/rbqm/reviews/RSK-KRI-HIST/export"):
        wrapped = client.get(path + "?format=markdown")
        assert wrapped.status_code == 200
        plain = client.get(path + "?raw=1")
        assert plain.status_code == 200
        assert plain.headers["content-type"] == "text/markdown; charset=utf-8"
        assert plain.content == wrapped.json()["markdown"].encode("utf-8")
        assert client.get(path + "?raw=0", headers={"accept": "text/markdown"}).headers["content-type"].startswith("application/json")
        assert client.get(path + "?format=json", headers={"accept": "text/markdown"}).headers["content-type"].startswith("application/json")
        assert client.get(path + "?format=markdown&raw=1").content == wrapped.json()["markdown"].encode("utf-8")
        assert client.get(path + "?format=markdown&raw=0", headers={"accept": "text/markdown"}).json()["markdown"] == wrapped.json()["markdown"]
        assert client.get(path, headers={"accept": "text/html, */*"}).headers["content-type"].startswith("application/json")
        assert client.get(path, headers={"accept": "text/markdown;q=1, application/json;q=0.5"}).headers["content-type"] == "text/markdown; charset=utf-8"
        for accept in ("text/markdown, application/json", "text/markdown;q=0.5, text/html;q=0.9", "text/markdown;q=inf", "text/markdown;q=2.0"):
            assert client.get(path, headers={"accept": accept}).headers["content-type"].startswith("application/json")
        assert client.get(path, headers=[("accept", "text/markdown"), ("accept", "application/json")]).headers["content-type"].startswith("application/json")


def test_fail_closed_export_queries():
    for path in ("/api/rbqm/review-summary", "/api/rbqm/reviews/RSK-KRI-HIST/export"):
        for query in ("raw=maybe", "format=xml", "format=json&raw=1", "raw=1&raw=1"):
            assert client.get(f"{path}?{query}").status_code == 422
        assert client.get(f"{path}?raw=1&raw=1").json()["code"] == "DUPLICATE_RAW"


def test_review_list_preserves_multivalue_url_decoding():
    literal = client.get("/api/rbqm/reviews?studyId=SYN-STUDY-001&studyId=SYN-STUDY-002&siteId=SYN-SITE-101")
    encoded = client.get("/api/rbqm/reviews?studyId=SYN-STUDY-001&studyId=SYN-STUDY-002&siteId=SYN-SITE-%31%30%31")
    assert literal.status_code == encoded.status_code == 200
    assert literal.json() == encoded.json()
    assert client.get("/api/rbqm/reviews?hasEvidenceGap=true&hasEvidenceGap=false").status_code == 422

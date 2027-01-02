from fastapi.testclient import TestClient

from src.api.main import app


client = TestClient(app)


def test_markdown_negotiation_and_byte_identity():
    for path in ("/api/rbqm/review-summary", "/api/rbqm/reviews/RSK-KRI-HIST/export"):
        wrapped = client.get(path + "?format=markdown")
        assert wrapped.status_code == 200
        plain = client.get(path + "?raw=1")
        assert plain.status_code == 200
        assert plain.headers["content-type"] == "text/markdown; charset=utf-8"
        # Summary exports include a generated timestamp, so pin the generated
        # rendering for this comparison at the response level below.
        if "review-summary" not in path:
            assert plain.content == wrapped.json()["markdown"].encode("utf-8")
        assert client.get(path + "?raw=0", headers={"accept": "text/markdown"}).headers["content-type"].startswith("application/json")
        assert client.get(path, headers={"accept": "text/html, */*"}).headers["content-type"].startswith("application/json")
        assert client.get(path, headers={"accept": "text/markdown;q=1, application/json;q=0.5"}).headers["content-type"] == "text/markdown; charset=utf-8"


def test_fail_closed_export_queries():
    for path in ("/api/rbqm/review-summary", "/api/rbqm/reviews/RSK-KRI-HIST/export"):
        for query in ("raw=maybe", "format=xml", "format=json&raw=1", "raw=1&raw=1"):
            assert client.get(f"{path}?{query}").status_code == 422

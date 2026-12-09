"""Run with: python3 -m unittest discover tests

Every test runs a real server on a free port against a temporary data file,
never the live weed_chart.json.
"""

from __future__ import annotations

import http.client
import json
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.parse
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import serve  # noqa: E402


class ServerTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.data = root / "weed_chart.json"
        self.backups = root / "backups"
        site = Path(serve.__file__).resolve().parent
        handler = serve.make_handler(site, self.data, self.backups)
        handler.log_message = lambda *args: None
        self.server = serve.ReusableTcpServer(("127.0.0.1", 0), handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.tmp.cleanup()

    def request(self, method: str, path: str, body: object | None = None, raw: bytes | None = None, headers=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        payload = raw if raw is not None else (json.dumps(body).encode() if body is not None else None)
        connection.request(method, path, body=payload, headers={"Content-Type": "application/json", **(headers or {})})
        response = connection.getresponse()
        data = response.read()
        connection.close()
        try:
            parsed = json.loads(data) if data else None
        except (json.JSONDecodeError, UnicodeDecodeError):
            parsed = None
        return response.status, parsed, response

    def put(self, revision: str, products=None, **extra):
        body = {"baseRevision": revision, "products": products or [], "wishlist": [], **extra}
        return self.request("PUT", "/api/state", body)

    def test_hibuddy_redirects_to_the_product_or_a_search(self) -> None:
        found = "https://hibuddy.ca/product/" + "a" * 32
        with mock.patch.object(serve.hibuddy, "find", return_value=found) as find:
            status, _, response = self.request("GET", "/api/hibuddy?name=G%20Mint&brand=Tribal&type=cart")
        self.assertEqual((status, response.getheader("Location")), (302, found))
        find.assert_called_once_with("G Mint", "Tribal", "cart")
        with mock.patch.object(serve.hibuddy, "find", return_value=None):
            status, _, response = self.request("GET", "/api/hibuddy?name=G%20Mint&brand=Tribal")
        self.assertEqual((status, response.getheader("Location")), (302, "https://hibuddy.ca/products/search?q=Tribal+G+Mint"))

    def test_lookup_uses_the_catalog_when_ocs_rate_limits(self) -> None:
        url = "https://ocs.ca/products/example-pre-roll?variant=42"
        path = "/api/lookup?" + urllib.parse.urlencode({"url": url})
        error = urllib.error.HTTPError(url, 429, "Too Many Requests", None, None)
        cache = self.data.parent / "research" / "cache" / serve.research.CATALOG_FILE
        row = {"handle": "example-pre-roll", "title": "Example Pre-Roll", "price": 30.4, "size": "5x0.5g",
               "sizes": [{"size": "5x0.5g", "price": 30.4, "available": True},
                         {"id": "42", "size": "1x1g", "price": 10.65, "available": True}]}
        with mock.patch.object(serve.ocs.urllib.request, "urlopen", side_effect=error):
            status, body, _ = self.request("GET", path)
            self.assertEqual((status, body["fallbackUrl"]), (429, url))
            serve.research.write_json(cache, [row])
            status, body, _ = self.request("GET", path)
            self.assertEqual(status, 200)
            self.assertTrue(body["cached"])
            item = body["item"]
            self.assertEqual(item["lookedUpAt"], serve.research.iso_at(cache.stat().st_mtime))
            self.assertEqual((item["name"], item["url"], item["amount"], item["price"]),
                             ("Example Pre-Roll", url, "1x1g", 10.65))
            del row["sizes"][1]["id"]
            serve.research.write_json(cache, [row])
            status, body, _ = self.request("GET", path)
            self.assertEqual(status, 200)
            self.assertEqual((body["item"]["amount"], body["item"]["price"]), ("", None))

    def test_live_lookup_uses_the_requested_variant_and_gallery_photo(self) -> None:
        product = {"title": "Example", "price": 3040,
                   "variants": [{"id": 1, "title": "5x0.5g", "price": 3040, "available": True},
                                {"id": 42, "title": "1x1g", "price": 1065, "available": False}],
                   "images": ["", "//cdn.shopify.com/example.jpg?v=123"]}
        url = "https://ocs.ca/products/example?variant=42"
        with mock.patch.object(serve.ocs, "fetch_product", return_value=product) as fetch:
            status, body, _ = self.request("GET", "/api/lookup?" + urllib.parse.urlencode({"url": url}))
        fetch.assert_called_once_with("example")
        self.assertEqual(status, 200)
        self.assertFalse(body["cached"])
        item = body["item"]
        self.assertEqual((item["url"], item["price"], item["available"]), (url, 10.65, False))
        self.assertEqual(item["image"], "https://cdn.shopify.com/example.jpg?v=123&width=320")

    def test_product_image_uses_the_specific_product_format(self) -> None:
        match = "/api/product-image?name=Example&brand=Brand&type=flower&subcategory=Pre-Rolls"
        with mock.patch.object(serve.hibuddy, "product_photo", return_value=("image/png", b"\x89PNG\r\n\x1a\n")) as photo:
            status, _, response = self.request("GET", match)
        self.assertEqual((status, response.getheader("Content-Type")), (200, "image/png"))
        photo.assert_called_once_with("Example", "Brand", "preroll", "")

    def test_empty_server_reports_missing_file(self) -> None:
        status, body, _ = self.request("GET", "/api/state")
        self.assertEqual(status, 200)
        self.assertFalse(body["exists"])
        self.assertEqual(body["revision"], "")
        self.assertEqual(body["schema"], 2)

    def test_write_then_conflict_on_stale_revision(self) -> None:
        status, first, _ = self.put("", [{"id": "a", "name": "A"}])
        self.assertEqual(status, 200)
        self.assertTrue(first["datasetId"])

        status, second, _ = self.put(first["revision"], [{"id": "a", "name": "A2"}])
        self.assertEqual(status, 200)

        # A client still holding the first revision must be refused, and told
        # what the current state is.
        status, conflict, _ = self.put(first["revision"], [{"id": "a", "name": "stale"}])
        self.assertEqual(status, 409)
        self.assertEqual(conflict["state"]["products"][0]["name"], "A2")
        self.assertEqual(conflict["state"]["revision"], second["revision"])
        self.assertEqual(json.loads(self.data.read_text())["products"][0]["name"], "A2")

    def test_missing_base_revision_is_a_conflict(self) -> None:
        self.put("", [{"id": "a", "name": "A"}])
        status, _, _ = self.request("PUT", "/api/state", {"products": []})
        self.assertEqual(status, 409)

    def test_dataset_id_survives_clearing(self) -> None:
        _, first, _ = self.put("", [{"id": "a", "name": "A"}])
        _, cleared, _ = self.put(first["revision"], [], reason="clear")
        self.assertEqual(cleared["datasetId"], first["datasetId"])
        _, state, _ = self.request("GET", "/api/state")
        self.assertTrue(state["exists"])
        self.assertEqual(state["products"], [])

    def test_hand_edits_change_the_revision(self) -> None:
        _, first, _ = self.put("", [{"id": "a", "name": "A"}])
        doc = json.loads(self.data.read_text())
        doc["products"][0]["name"] = "Edited by hand"
        self.data.write_text(json.dumps(doc))
        _, state, _ = self.request("GET", "/api/state")
        self.assertNotEqual(state["revision"], first["revision"])
        self.assertEqual(state["products"][0]["name"], "Edited by hand")

    def test_v1_file_is_migrated_after_a_snapshot(self) -> None:
        self.data.write_text(json.dumps({"version": 1, "products": [{"id": "a", "name": "A"}], "wishlist": []}))
        _, state, _ = self.request("GET", "/api/state")
        self.assertTrue(state["datasetId"])
        self.assertEqual(json.loads(self.data.read_text())["version"], 2)
        snapshots = list(self.backups.glob("*-migration.json"))
        self.assertEqual(len(snapshots), 1)
        self.assertEqual(json.loads(snapshots[0].read_text())["version"], 1)

    def test_bare_list_file_still_loads(self) -> None:
        self.data.write_text(json.dumps([{"id": "a", "name": "A"}]))
        _, state, _ = self.request("GET", "/api/state")
        self.assertEqual(state["products"][0]["name"], "A")

    def test_broken_file_is_an_error_not_empty(self) -> None:
        self.data.write_text("{ not json")
        status, body, _ = self.request("GET", "/api/state")
        self.assertEqual(status, 500)
        status, _, _ = self.put("", [])
        self.assertEqual(status, 500)
        self.assertEqual(self.data.read_text(), "{ not json")

    def test_validation_rejects_bad_records(self) -> None:
        _, first, _ = self.put("", [{"id": "a", "name": "A"}])
        cases = [
            [{"id": "b", "name": ""}],
            [{"id": "b", "name": "B", "sourceUrl": "javascript:alert(1)"}],
            [{"id": "b", "name": "B", "price": "12"}],
            [{"id": "b", "name": "B"}, {"id": "b", "name": "dup"}],
            [{"name": "no id"}],
            [{"id": "b", "name": "B", "notes": "x" * 20001}],
            [{"id": "b", "name": "B", "nested": {"a": 1}}],
        ]
        for products in cases:
            with self.subTest(products=str(products)[:60]):
                status, body, _ = self.put(first["revision"], products)
                self.assertEqual(status, 400)
                self.assertTrue(body["problems"])
        self.assertEqual(json.loads(self.data.read_text())["products"][0]["name"], "A")

    def test_trash_items_are_validated(self) -> None:
        trash = [{"id": "x", "kind": "product", "deletedAt": "2026-01-01", "position": 0, "item": {"id": "x", "name": "X"}}]
        status, _, _ = self.put("", [], trash=trash)
        self.assertEqual(status, 200)
        bad = [{"id": "x", "kind": "spell", "item": {"id": "x", "name": "X"}}]
        _, state, _ = self.request("GET", "/api/state")
        status, _, _ = self.put(state["revision"], [], trash=bad)
        self.assertEqual(status, 400)

    def test_nan_and_negative_length_are_rejected(self) -> None:
        status, _, _ = self.request("PUT", "/api/state", raw=b'{"baseRevision": "", "products": [], "x": NaN}')
        self.assertEqual(status, 400)
        status, _, _ = self.request("PUT", "/api/state", raw=b"{}", headers={"Content-Length": "-1"})
        self.assertEqual(status, 400)

    def test_snapshots_before_risky_writes(self) -> None:
        _, first, _ = self.put("", [{"id": "a", "name": "A"}])
        self.assertEqual(list(self.backups.glob("*.json")), [])  # nothing to copy yet
        _, second, _ = self.put(first["revision"], [{"id": "b", "name": "B"}], reason="import")
        _, third, _ = self.put(second["revision"], [], reason="clear")

        status, listing, _ = self.request("GET", "/api/snapshots")
        self.assertEqual(status, 200)
        reasons = [item["reason"] for item in listing["snapshots"]]
        self.assertEqual(reasons, ["clear", "import"])

        name = listing["snapshots"][1]["name"]
        status, snapshot, _ = self.request("GET", f"/api/snapshots/{name}")
        self.assertEqual(status, 200)
        self.assertEqual(snapshot["state"]["products"][0]["name"], "A")

    def test_auto_snapshots_are_throttled(self) -> None:
        _, state, _ = self.put("", [{"id": "a", "name": "A"}])
        for index in range(5):
            _, state, _ = self.put(state["revision"], [{"id": "a", "name": f"A{index}"}])
        self.assertEqual(len(list(self.backups.glob("*-auto.json"))), 1)

    def test_snapshot_names_are_checked(self) -> None:
        for name in ["../weed_chart.json", "..%2Fweed_chart.json", "weed_chart-x.json"]:
            status, _, _ = self.request("GET", f"/api/snapshots/{name}")
            self.assertEqual(status, 404)

    def test_research_api_keeps_a_long_question_and_rejects_over_limit(self) -> None:
        question = "# Research brief\n\n" + "- Include citations. 📚\n" * 320 + "Include the final checklist."
        body = {"topic": "question", "provider": "codex", "query": question}
        with (mock.patch.object(serve.llm, "binary", return_value="/bin/true"),
              mock.patch.object(serve.research.Jobs, "launch", return_value={"id": "test"}) as launch):
            status, _, _ = self.request("POST", "/api/research/jobs", body)
            self.assertEqual(status, 202)
            self.assertEqual(launch.call_args.args[0]["query"], question)
            status, response, _ = self.request("POST", "/api/research/jobs", {**body, "query": question * 3})
        self.assertEqual(status, 400)
        self.assertIn("12,000", response["error"])
        launch.assert_called_once()

    def test_only_public_files_are_served(self) -> None:
        self.put("", [{"id": "a", "name": "secret"}])
        for path in ["/", "/index.html", "/js/01-setup.js", "/js/36-research-events.js", "/core.js", "/styles.css", "/sw.js", "/manifest.webmanifest", "/icon.svg"]:
            with self.subTest(path=path):
                status, _, response = self.request("GET", path)
                self.assertEqual(status, 200)
                self.assertEqual(response.getheader("X-Content-Type-Options"), "nosniff")
        for path in ["/weed_chart.json", "/serve.py", "/ocs.py", "/.git/config", "/backups/", "/tests/", "/%2e%2e/etc/passwd", "/README.md", "/.gitignore"]:
            with self.subTest(path=path):
                status, _, _ = self.request("GET", path)
                self.assertEqual(status, 404)

    def test_static_files_support_conditional_requests(self) -> None:
        _, _, response = self.request("GET", "/js/01-setup.js")
        last_modified = response.getheader("Last-Modified")
        status, _, _ = self.request("GET", "/js/01-setup.js", headers={"If-Modified-Since": last_modified})
        self.assertEqual(status, 304)


if __name__ == "__main__":
    unittest.main()

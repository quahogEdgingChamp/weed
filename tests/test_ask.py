"""Free questions (ask.py), offline: the model, Reddit and the archive are
all stand-ins, so nothing leaves the machine."""

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import ask  # noqa: E402
import evidence  # noqa: E402
import llm  # noqa: E402
import publish_research  # noqa: E402
import research  # noqa: E402


def setUpModule() -> None:
    # hibuddy never answers here either: an answer is saved without store prices.
    patcher = mock.patch.object(research.hibuddy, "fetch_page", side_effect=research.hibuddy.Unavailable("offline"))
    patcher.start()
    unittest.addModuleCleanup(patcher.stop)


PLAN = {"title": "Live resin carts and studying", "restated": "How do live resin carts affect studying?",
        "subreddits": [{"name": "r/trees", "why": "big"}, {"name": "ADHD", "why": "focus"}, {"name": "bad name!", "why": ""},
                       {"name": "trees", "why": "duplicate"}],
        "searches": ["Studying high", "study  high", "focus \"sativa\"", ""],
        "aspects": ["memory", "focus"], "cannabis_products": False}

ANSWER = {"headline": "Mostly worse for memory", "short_answer": "Most say it hurts recall.", "confidence": "moderate",
          "confidence_why": "Many first-hand reports.",
          "findings": [{"title": "Recall suffers", "detail": "d", "how_common": "most", "people": 5, "stance": "supports",
                        "quotes": [{"text": "I forget everything I study high", "thread": "p1", "comment": "c1"},
                                   {"text": "an invented quote nobody wrote", "thread": "p1", "comment": "c1"}],
                        "threads": ["p1"]}],
          "depends_on": [], "disagreements": [], "risks": [], "tips": [],
          "products": [{"id": "x", "ref": "", "brand": "B", "name": "N", "kind": "cart", "tone": "mixed", "summary": "s",
                        "quotes": [], "threads": ["p2"]}],
          "caveats": ["anecdotes"], "faq": [], "related": []}


def post(pid, title, sub="trees", comments=12):
    return {"id": pid, "title": title, "selftext": "", "score": 10, "num_comments": comments,
            "created_utc": 1_780_000_000, "link_flair_text": None, "subreddit": sub, "author": "a"}


POSTS = [post("p1", "Studying high: does it work?"), post("p2", "Best cart for focus sativa"),
         post("p3", "Cute dog picture"), post("p4", "study while high tips", sub="ADHD")]


class QuestionTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.out = Path(self.tmp.name)
        self.calls = []
        self.limit_on = None
        patches = [
            mock.patch.object(llm, "ask", self.fake_ask),
            mock.patch.object(ask, "archive_search", side_effect=research.SourceError("Timeout. Maybe slow down a bit")),
            mock.patch.object(ask, "reddit_search", side_effect=lambda sub, words, *a, **k: [p for p in POSTS if p["subreddit"].lower() == sub.lower()][:2]),
            mock.patch.object(ask, "recent_posts", side_effect=lambda sub, *a, **k: [p for p in POSTS if p["subreddit"].lower() == sub.lower()]),
            mock.patch.object(research, "thread_comments", side_effect=lambda p, *a, **k: [
                {"id": "c1" if p["id"] == "p1" else f"c-{p['id']}", "body": "I forget everything I study high, honestly every time",
                 "score": 5, "author": "u", "created_utc": 1_780_000_100, "parent_id": None}]),
        ]
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def fake_ask(self, provider, *, prompt, schema, system, **_):
        kind = "plan" if schema is ask.PLAN_SCHEMA else "notes" if schema is ask.NOTES_SCHEMA else "answer"
        self.calls.append(kind)
        if kind == self.limit_on:
            raise llm.LimitError("You've hit your limit · resets 3pm", provider)
        self.assertIs(system, ask.PLAN_SYSTEM if kind == "plan" else ask.SYSTEM)
        data = {"plan": PLAN, "answer": ANSWER,
                "notes": {"findings": [{"claim": "c", "detail": "d", "people": 3, "stance": "supports", "quotes": [],
                                        "threads": ["p1"]}], "factors": [], "disagreements": [], "risks": [],
                          "products": [], "tips": [], "questions": []}}[kind]
        return {"data": json.loads(json.dumps(data)), "model": "m", "cost": 0.1, "tokens": {"input": 1, "output": 1},
                "seconds": 1}

    def test_plan_is_cleaned(self) -> None:
        plan = ask.clean_plan(PLAN, "q?", ask.DEPTHS["quick"])
        self.assertEqual([s["name"] for s in plan["subreddits"]], ["trees", "ADHD"])
        self.assertEqual(plan["searches"], ["studying high", "study high", "focus sativa"])
        with self.assertRaises(llm.ModelError):
            ask.clean_plan({"subreddits": [], "searches": ["x"]}, "q?", ask.DEPTHS["quick"])
        with_ocs = ask.clean_plan({**PLAN, "cannabis_products": True}, "q?", ask.DEPTHS["quick"])
        self.assertIn("TheOCS", [s["name"] for s in with_ocs["subreddits"]])

    def test_question_answered_from_matching_threads(self) -> None:
        path = ask.run("How do live resin carts affect studying?", provider="claude", out_dir=self.out,
                       progress=lambda *a, **k: None)
        doc = json.loads(path.read_text())
        self.assertEqual(self.calls, ["plan", "answer"])
        self.assertEqual((doc["kind"], doc["topic"]["label"]), ("question", "Live resin carts and studying"))
        self.assertEqual(doc["question"], "How do live resin carts affect studying?")
        # The dog picture matched no search; the archive's search failed, so
        # Reddit's search and the newest posts were used.
        self.assertEqual(sorted(doc["threads"]), ["p1", "p2", "p4"])
        self.assertIn("reddit-search", doc["sources"])
        self.assertNotIn("arctic-search", doc["sources"])
        quotes = doc["guide"]["findings"][0]["quotes"]
        self.assertEqual([q["text"] for q in quotes], ["I forget everything I study high"])
        self.assertEqual(doc["writer"]["quotesDropped"], 1)
        self.assertIsNone(doc["guide"]["products"][0]["ocs"])
        rows = {r["name"]: r for r in research.list_reports(self.out)}
        self.assertEqual((rows[path.name]["kind"], rows[path.name]["findings"]), ("question", 1))
        self.assertFalse(research.list_checkpoints(self.out))

    def test_deep_question_reads_parts(self) -> None:
        path = ask.run("How do live resin carts affect studying?", depth="deep", provider="codex", out_dir=self.out,
                       progress=lambda *a, **k: None)
        self.assertEqual(self.calls[0], "plan")
        self.assertIn("notes", self.calls)
        self.assertEqual(self.calls[-1], "answer")
        self.assertEqual(json.loads(path.read_text())["stats"]["parts"], self.calls.count("notes"))

    def test_limit_while_planning_pauses_and_resumes(self) -> None:
        self.limit_on = "plan"
        with self.assertRaises(research.Paused) as caught:
            ask.run("Is a grinder card better than a grinder?", provider="claude", out_dir=self.out,
                    progress=lambda *a, **k: None)
        self.assertTrue(caught.exception.limit)
        meta = research.list_checkpoints(self.out)[0]
        self.assertEqual((meta["kind"], meta["status"], meta["topic"]["key"]), ("question", "paused", "question"))
        self.limit_on = None
        path = research.resume(meta["id"], provider="codex", out_dir=self.out, progress=lambda *a, **k: None)
        self.assertEqual(json.loads(path.read_text())["kind"], "question")
        self.assertEqual(self.calls, ["plan", "plan", "answer"])

    def test_limit_after_planning_keeps_the_plan(self) -> None:
        self.limit_on = "answer"
        with self.assertRaises(research.Paused):
            ask.run("Is a grinder card better than a grinder?", provider="claude", out_dir=self.out,
                    progress=lambda *a, **k: None)
        state = research.read_checkpoint(self.out, research.list_checkpoints(self.out)[0]["id"])
        self.assertTrue(state["prepared"])
        self.assertEqual(state["plan"]["title"], "Live resin carts and studying")
        self.limit_on = None
        research.resume(state["id"], provider="claude", out_dir=self.out, progress=lambda *a, **k: None)
        self.assertEqual(self.calls, ["plan", "answer", "answer"])  # no second plan, no second search

    def test_questions_need_a_writer_and_words(self) -> None:
        jobs = research.Jobs(self.out)
        with mock.patch.object(research.llm, "binary", return_value="/bin/true"):
            with self.assertRaises(ValueError):
                jobs.new_entry("question", "Is it good?", "quick", "none")
            with self.assertRaises(ValueError):
                jobs.new_entry("question", "why", "quick", "claude")
            entry = jobs.new_entry("question", "  How   do edibles affect sleep?  ", "quick", "claude")
        self.assertEqual((entry["topic"], entry["query"]), ("question", "How   do edibles affect sleep?"))

    def test_published_answer_keeps_brief_and_uses_retrieved_source_ids(self) -> None:
        question = "# Cognitive research brief\n\n" + "- Check peer-reviewed sources.\n" * 220 + "\nDiscuss limitations."
        statement = {"text": "A synthetic finding.", "sources": ["S1", "S99", "S1"]}
        answer = {"headline": "Published research", "summary": statement, "sections": [
            {"title": "Results", "paragraphs": [statement]}],
            "comparisons": [{"title": "Study comparison", "columns": ["Factor", "Result"],
                             "rows": [{"cells": ["Timing", "Measured"], "sources": ["S1"]}]}]}
        plan = {**PLAN, "subreddits": [], "searches": [], "literature_searches": ["cognition"], "official_sources": []}
        paper = {"title": "A study", "url": "https://pubmed.ncbi.nlm.nih.gov/1234/", "kind": "Clinical trial",
                 "year": "2025", "text": "Abstract supplied to the writer."}
        prompts = []

        def writer(_provider, *, prompt, schema, **_):
            prompts.append(prompt)
            data = plan if schema is ask.PLAN_SCHEMA else answer
            return {"data": json.loads(json.dumps(data)), "model": "m", "tokens": {}, "seconds": 1}

        with (mock.patch.object(llm, "ask", side_effect=writer),
              mock.patch.object(evidence, "literature_search", return_value=[paper]),
              mock.patch.object(ask, "archive_search") as reddit):
            path = ask.run(question, provider="grok", out_dir=self.out, progress=lambda *a, **k: None)
        reddit.assert_not_called()
        self.assertEqual(len(prompts), 2)
        self.assertTrue(all(question in prompt for prompt in prompts))
        self.assertIn(paper["text"], prompts[1])
        saved = json.loads(path.read_text())
        self.assertEqual(saved["question"], question)
        self.assertEqual(saved["evidence"]["sources"], [{"id": "S1", **{k: v for k, v in paper.items() if k != "text"}}])
        self.assertEqual(saved["guide"]["summary"]["sources"], ["S1"])
        self.assertEqual(saved["stats"]["publishedSources"], 1)

        public = self.out / "public"
        with (mock.patch.object(publish_research, "SOURCE", self.out),
              mock.patch.object(publish_research, "ROOT", self.out),
              mock.patch.object(publish_research, "TARGET", public)):
            publish_research.main()
        self.assertFalse((public / "reports" / path.name).exists())
        self.assertEqual(json.loads((public / "index.json").read_text())["reports"], [])

    def test_ocs_tables_only_use_live_in_stock_results_in_the_correct_format(self) -> None:
        def item(handle, sub, available=True, category="Flower", max_thc=24):
            return {"title": handle, "handle": handle, "available": available, "vendor": "Fixture LP",
                    "price": "13.80", "price_min": "13.80", "price_max": "27.60",
                    "tags": [f"category--{category}", f"subcategory--{sub}", "thc_content_min--18",
                             f"thc_content_max--{max_thc}", "cbd_content_max--1"]}

        products = [
            item("flower-match", "Dried Flower"), item("roll-match", "Pre-Rolls"),
            item("out-of-stock", "Pre-Rolls", available=False),
            item("infused", "Pre-Rolls", category="Extracts"), item("above-filter", "Dried Flower", max_thc=31),
        ]
        criteria = evidence.clean_product_search({"formats": ["flower", "prerolls"], "min_thc": 15,
                                                  "max_thc": 25, "thc_dominant": True})
        with mock.patch.object(research, "fetch_json", return_value={"resources": {"results": {"products": products}}}):
            result = evidence.product_options(criteria, self.out, None)
        groups = result["groups"]
        self.assertEqual([p["handle"] for p in groups["flower"]["options"]], ["flower-match"])
        self.assertEqual([p["handle"] for p in groups["prerolls"]["options"]], ["roll-match"])
        self.assertEqual(groups["prerolls"]["options"][0]["price"], 13.8)

    def test_search_words_match_forms(self) -> None:
        patterns = ask.search_patterns(["studying high"])
        self.assertEqual(ask.relevance({"title": "Anyone study while high?"}, patterns), 3)
        self.assertEqual(ask.relevance({"title": "Exam tips", "selftext": "I studied when high"}, patterns), 1.5)
        self.assertEqual(ask.relevance({"title": "Highway study"}, patterns), 0)


if __name__ == "__main__":
    unittest.main()

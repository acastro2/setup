"""Security and contract tests for desk/scripts/curator/render_changelog.py."""
from __future__ import annotations

import copy
import json
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "curator"))

import render_changelog  # noqa: E402
import render_newsletter  # noqa: E402

XSS_SCRIPT = "<script>alert(1)</script>"
XSS_ATTR = '"><img onerror=x>'


def sample() -> dict:
    return {
        "publication": "Acme Changelog",
        "updated": "2026-12-01",
        "feedback_url": "https://chat.acme.test/dev-tools",
        "entries": [
            {
                "id": "oct-30",
                "date": "2026-10-30",
                "title": "Title-Oct30",
                "summary": "Before the window.",
                "kind": "fixed",
                "url": "https://docs.acme.test/oct-30",
            },
            {
                "id": "nov-20",
                "date": "2026-11-20",
                "title": "Title-Nov20",
                "summary": "Late in the window.",
                "kind": "improved",
                "tag": "CI/CD",
                "url": "https://docs.acme.test/nov-20",
                "sources": [{"label": "PR 12", "url": "https://github.acme.test/pr/12"}],
            },
            {
                "id": "dec-01",
                "date": "2026-12-01",
                "title": "Title-Dec01",
                "summary": "After the window.",
                "kind": "new",
                "url": "https://docs.acme.test/dec-01",
            },
            {
                "id": "nov-05",
                "date": "2026-11-05",
                "title": "Title-Nov05",
                "summary": "Early in the window.",
                "kind": "new",
                "url": "https://docs.acme.test/nov-05",
            },
        ],
    }


class TestRenderChangelog(unittest.TestCase):
    def assert_rejected(self, data: dict) -> None:
        # Control: the untouched fixture renders, so a rejection is caused by the edit.
        render_changelog.render(sample())
        with self.assertRaises(render_changelog.ChangelogError):
            render_changelog.render(data)

    def test_given_markup_in_text_fields_when_rendered_then_it_is_escaped(self) -> None:
        for payload in (XSS_SCRIPT, XSS_ATTR):
            for field in ("title", "summary", "tag", "label", "publication"):
                with self.subTest(payload=payload, field=field):
                    data = sample()
                    entry = data["entries"][1]
                    if field == "publication":
                        data["publication"] = f"Pub {payload}"
                    elif field == "label":
                        entry["sources"][0]["label"] = f"Src {payload}"
                    else:
                        entry[field] = f"Val {payload}"
                    html = render_changelog.render(data)
                    self.assertNotIn(payload, html)
                    self.assertNotIn("<img onerror", html)
                    self.assertNotIn("<script>alert(1)", html)
                    self.assertIn("&lt;", html)

    def test_given_unsafe_url_when_rendered_then_changelog_error(self) -> None:
        bad_urls = ("javascript:alert(1)", "data:text/html,<b>x</b>", "docs.acme.test/page")
        for url in bad_urls:
            for place in ("entry", "source", "feedback"):
                with self.subTest(url=url, place=place):
                    data = sample()
                    if place == "entry":
                        data["entries"][1]["url"] = url
                    elif place == "source":
                        data["entries"][1]["sources"][0]["url"] = url
                    else:
                        data["feedback_url"] = url
                    self.assert_rejected(data)

    def test_given_bad_date_when_rendered_then_changelog_error(self) -> None:
        for bad in ("2026-13-40", "12/01/2026"):
            with self.subTest(date=bad):
                data = sample()
                data["entries"][1]["date"] = bad
                self.assert_rejected(data)

    def test_given_bad_entry_set_when_rendered_then_changelog_error(self) -> None:
        duplicate = sample()
        duplicate["entries"][1]["id"] = duplicate["entries"][0]["id"]
        bad_kind = sample()
        bad_kind["entries"][1]["kind"] = "removed"
        empty = sample()
        empty["entries"] = []
        for name, data in (("duplicate id", duplicate), ("bad kind", bad_kind), ("empty", empty)):
            with self.subTest(case=name):
                self.assert_rejected(data)

    def test_given_unordered_entries_when_rendered_then_newest_first(self) -> None:
        html = render_changelog.render(sample())
        order = [html.index(f"Title-{t}") for t in ("Dec01", "Nov20", "Nov05", "Oct30")]
        self.assertEqual(order, sorted(order))

    def test_given_window_when_digest_then_only_window_entries_render_in_newsletter(self) -> None:
        digest = render_changelog.digest(sample(), "2026-11-05", "2026-11-30")
        self.assertEqual(digest["publication"], "Acme Changelog")
        self.assertEqual(digest["issue"], "2026-11")
        self.assertEqual(digest["date"], "2026-11-30")
        # Both window edges are inclusive; Oct 30 and Dec 1 are out; newest first.
        self.assertEqual([i["title"] for i in digest["shipped"]], ["Title-Nov20", "Title-Nov05"])
        newest = digest["shipped"][0]
        self.assertEqual(newest["tag"], "CI/CD")
        self.assertEqual(newest["action_label"], "Open")
        self.assertEqual(newest["action_url"], "https://docs.acme.test/nov-20")
        self.assertEqual(newest["sources"], [{"label": "PR 12", "url": "https://github.acme.test/pr/12"}])
        artifact, _email, _meta = render_newsletter.render(copy.deepcopy(digest))
        self.assertIn("Title-Nov20", artifact)
        self.assertNotIn("Title-Dec01", artifact)
        with self.assertRaises(render_changelog.ChangelogError):
            render_changelog.digest(sample(), "2026-01-01", "2026-01-31")

    def test_given_invalid_input_when_main_then_exit_2_and_no_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            bad = sample()
            bad["entries"][1]["url"] = "javascript:alert(1)"
            cases = {"validation.json": json.dumps(bad), "broken.json": "{not json"}
            for name, text in cases.items():
                with self.subTest(case=name):
                    src = tmp_path / name
                    src.write_text(text, encoding="utf-8")
                    out = tmp_path / f"{name}.html"
                    code = render_changelog.main(["--input", str(src), "--out", str(out)])
                    self.assertEqual(code, 2)
                    self.assertFalse(out.exists())

    def test_given_valid_input_when_main_then_exit_0_and_files_written(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            src = tmp_path / "changelog.json"
            src.write_text(json.dumps(sample()), encoding="utf-8")
            page = tmp_path / "page.html"
            digest_out = tmp_path / "digest.json"
            self.assertEqual(render_changelog.main(["--input", str(src), "--out", str(page)]), 0)
            self.assertIn("Title-Nov20", page.read_text(encoding="utf-8"))
            argv = ["--input", str(src), "--digest-since", "2026-11-01", "--out-digest", str(digest_out)]
            self.assertEqual(render_changelog.main(argv), 0)
            written = json.loads(digest_out.read_text(encoding="utf-8"))
            self.assertEqual([i["title"] for i in written["shipped"]], ["Title-Dec01", "Title-Nov20", "Title-Nov05"])


if __name__ == "__main__":
    unittest.main()

"""Security tests for the extended newsletter blocks (notice, stats, actions, media, sections, scenes).

New blocks put new text and URLs into HTML, and media reads files from disk. These tests pin
escaping, URL schemes, the no-video rule, and that media cannot leave the issue folder.
"""
from __future__ import annotations

import base64
import copy
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "curator"))

import render_newsletter  # noqa: E402

PNG_1PX = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
)
XSS = "<script>alert(1)</script>"


def issue() -> dict:
    return {
        "publication": "Acme Dispatch",
        "issue": "2026-12",
        "date": "2026-12-03",
        "notice": {
            "kind": "Beta is retired", "date": "December 3", "icon": "globe", "lead": "One hub now.",
            "facts": [{"icon": "plug", "title": "Links redirect", "text": "Old links open the new hub."}],
            "ask": "Update your client.", "action_label": "Fix it", "action_url": "https://hub.acme.test/fix",
            "sources": [{"label": "acme#1", "url": "https://git.acme.test/1"}],
        },
        "stats": [{"value": "19", "unit": "apps", "caption": "online", "icon": "boxes", "url": "https://hub.acme.test/apps"}],
        "actions": [{"title": "Do it.", "text": "Now.", "action_label": "Go", "action_url": "https://hub.acme.test/go"}],
        "headline": {
            "title": "Production is live", "summary": "It runs.", "body": ["Second paragraph."],
            "media": [{"src": "img/shot.png", "alt": "A shot", "caption": "The hub."}],
            "sources": [{"label": "acme#2", "url": "https://git.acme.test/2"}],
        },
        "sections": [
            {"heading": "Apps", "kind": "table", "columns": ["App", "What"],
             "rows": [[[{"text": "Orchestrator", "url": "https://orch.acme.test/"}], "Makes accounts."]]},
            {"heading": "Security", "kind": "panels", "panels": [
                {"title": "Cleaned up", "note": "this month", "icon": "shield-check",
                 "items": [{"text": "Fixed it.", "label": "SEC-1", "url": "https://jira.acme.test/SEC-1"}]}]},
        ],
    }


class NewsletterBlocksSecurity(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        (self.base / "img").mkdir()
        (self.base / "img" / "shot.png").write_bytes(PNG_1PX)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def render(self, data: dict):
        return render_newsletter.render(data, base_dir=self.base)

    def test_valid_issue_renders_every_block(self) -> None:
        web, email, _ = self.render(issue())
        for text in ("Beta is retired", "Links redirect", "online", "Do it.", "Second paragraph.",
                     "Orchestrator", "Fixed it.", "The hub."):
            self.assertIn(text, web)
            self.assertIn(text, email)
        self.assertIn("data:image/png;base64,", email)

    def test_new_text_fields_are_escaped(self) -> None:
        data = issue()
        data["notice"]["lead"] = XSS
        data["notice"]["facts"][0]["text"] = XSS
        data["stats"][0]["caption"] = XSS
        data["actions"][0]["text"] = XSS
        data["headline"]["body"] = [XSS]
        data["headline"]["media"][0]["caption"] = XSS
        data["sections"][0]["rows"][0][1] = XSS
        data["sections"][1]["panels"][0]["items"][0]["text"] = XSS
        web, email, _ = self.render(data)
        self.assertNotIn(XSS, web)
        self.assertNotIn(XSS, email)

    def test_new_url_fields_reject_javascript(self) -> None:
        paths = [
            ("notice", "action_url"),
            ("notice", "sources", 0, "url"),
            ("stats", 0, "url"),
            ("actions", 0, "action_url"),
            ("headline", "sources", 0, "url"),
            ("sections", 0, "rows", 0, 0, 0, "url"),
            ("sections", 1, "panels", 0, "items", 0, "url"),
        ]
        for path in paths:
            data = copy.deepcopy(issue())
            node = data
            for key in path[:-1]:
                node = node[key]
            node[path[-1]] = "javascript:alert(1)"
            with self.subTest(path=path), self.assertRaises(render_newsletter.NewsletterError):
                self.render(data)

    def test_media_rejects_video(self) -> None:
        for name in ("img/clip.mp4", "img/clip.webm", "img/clip.mov"):
            data = issue()
            data["headline"]["media"][0]["src"] = name
            with self.subTest(src=name), self.assertRaises(render_newsletter.NewsletterError):
                self.render(data)

    def test_media_cannot_leave_the_issue_folder(self) -> None:
        outside = self.base.parent / "secret.png"
        outside.write_bytes(PNG_1PX)
        try:
            for src in ("../secret.png", str(outside), "img/../../secret.png"):
                data = issue()
                data["headline"]["media"][0]["src"] = src
                with self.subTest(src=src), self.assertRaises(render_newsletter.NewsletterError):
                    self.render(data)
        finally:
            outside.unlink()


if __name__ == "__main__":
    unittest.main()

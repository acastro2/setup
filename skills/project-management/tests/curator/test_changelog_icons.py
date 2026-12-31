"""Spec-first security/contract tests for the optional icons, ui_url and rank fields
of desk/scripts/curator/render_changelog.py."""
from __future__ import annotations

import copy
import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "curator"))

import render_changelog  # noqa: E402

ROCKET = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" role="img" aria-label="ICON-ROCKET">'
    '<title>rocket</title><g class="kit"><g class="part" style="--i:0">'
    '<polygon points="0,0 4,0 4,4" fill="none" stroke="currentColor" stroke-width="2"/></g></g></svg>'
)
BOLT = (
    '<svg viewBox="0 0 24 24" role="img" aria-label="ICON-BOLT">'
    '<g class="kit"><g class="part" style="--i:1;--c:10.5 %"><path d="M2 2h9" opacity="0.5"/>'
    '<rect x="1" y="1" width="2" height="2"/><circle cx="1" cy="1" r="1"/></g></g></svg>'
)
CSS = ".scene-mark > .part { fill: #f00; }\n"


def sample() -> dict:
    def entry(eid: str, date: str, kind: str = "new") -> dict:
        return {
            "id": eid,
            "date": date,
            "title": f"Title-{eid.replace('-', '').title()}",
            "summary": f"Summary {eid}.",
            "kind": kind,
            "url": f"https://docs.acme.test/{eid}",
        }

    return {
        "publication": "Acme Changelog",
        "updated": "2026-12-01",
        "entries": [
            entry("oct-30", "2026-10-30", "fixed"),
            entry("nov-20", "2026-11-20", "improved"),
            entry("dec-01", "2026-12-01"),
            entry("nov-05", "2026-11-05"),
        ],
    }


def by_id(data: dict, entry_id: str) -> dict:
    return next(e for e in data["entries"] if e["id"] == entry_id)


class Workspace:
    """tmp/site holds the valid icons and css; tmp/outside.* exist but are outside base_dir."""

    def __init__(self, tmp: str) -> None:
        self.root = Path(tmp)
        self.base = self.root / "site"
        self.base.mkdir()
        self.write_icons({"rocket": ROCKET, "bolt": BOLT})
        (self.base / "scene.css").write_text(CSS, encoding="utf-8")
        (self.root / "outside.json").write_text(json.dumps({"rocket": ROCKET}), encoding="utf-8")
        (self.root / "outside.css").write_text(CSS, encoding="utf-8")

    def write_icons(self, mapping: dict) -> None:
        (self.base / "icons.json").write_text(json.dumps(mapping), encoding="utf-8")

    def data(self) -> dict:
        data = sample()
        data["icons"] = {"file": "icons.json", "css": "scene.css"}
        by_id(data, "nov-20")["icon"] = "rocket"
        by_id(data, "nov-05")["icon"] = "bolt"
        return data

    def render(self, data: dict) -> str:
        return render_changelog.render(data, base_dir=self.base)

    def assert_rejected(self, test: unittest.TestCase, data: dict) -> None:
        self.render(self.data())  # control: the untouched workspace renders
        with test.assertRaises(render_changelog.ChangelogError):
            self.render(data)


class TestChangelogIcons(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ws = Workspace(tmp.name)

    def test_given_icon_or_css_path_outside_base_dir_or_missing_when_rendered_then_changelog_error(self) -> None:
        absolute_inside = str(self.ws.base / "icons.json")
        absolute_css = str(self.ws.base / "scene.css")
        cases = {
            "file": ("../outside.json", "sub/../../outside.json", absolute_inside, "nope.json"),
            "css": ("../outside.css", "sub/../../outside.css", absolute_css, "nope.css"),
        }
        for key, paths in cases.items():
            for path in paths:
                with self.subTest(key=key, path=path):
                    data = self.ws.data()
                    data["icons"][key] = path
                    self.ws.assert_rejected(self, data)

    def test_given_unknown_icon_id_or_unsafe_svg_when_rendered_then_changelog_error(self) -> None:
        data = self.ws.data()
        by_id(data, "nov-20")["icon"] = "missing-id"
        with self.subTest(case="unknown icon id"):
            self.ws.assert_rejected(self, data)

        unsafe = {
            "iframe after early close": (
                '<svg></svg><iframe srcdoc="&#x3c;script&#x3e;alert(1)&#x3c;/script&#x3e;"></iframe>'
            ),
            "trailing element after svg": "<svg><path d=\"M0 0\"/></svg><p>x</p>",
            "trailing text after svg": '<svg><path d="M0 0"/></svg>trailing',
            "script element": "<svg><script>alert(1)</script></svg>",
            "use href": '<svg><use href="#a"/></svg>',
            "xlink href data": (
                '<svg xmlns:xlink="http://www.w3.org/1999/xlink">'
                '<path d="M0 0" xlink:href="data:text/html,x"/></svg>'
            ),
            "style element": "<svg><style>*{fill:red}</style></svg>",
            "a element": '<svg><a href="https://x.test"><path d="M0 0"/></a></svg>',
            "image element": '<svg><image href="x.png"/></svg>',
            "foreignObject": "<svg><foreignObject><div/></foreignObject></svg>",
            "onload attr": '<svg onload="x()"><path d="M0 0"/></svg>',
            "mixed-case handler": '<svg><path onClick="x()" d="M0 0"/></svg>',
            "newline before equals": '<svg><path d="M0 0" onclick\n="x()"/></svg>',
            "unlisted attribute": '<svg><path d="M0 0" data-x="1"/></svg>',
            "style url": '<svg><path d="M0 0" style="--i:url(javascript:x)"/></svg>',
            "style expression": '<svg><path d="M0 0" style="--i:expression(x)"/></svg>',
            "style real property": '<svg><path d="M0 0" style="fill:red"/></svg>',
            "doctype and entity": '<!DOCTYPE svg [<!ENTITY a "b">]><svg><title>&a;</title></svg>',
            "comment": "<svg><!-- x --><path d=\"M0 0\"/></svg>",
            "cdata": "<svg><title><![CDATA[x]]></title></svg>",
            "malformed xml": '<svg><path d="M0 0"></svg>',
            "not an svg": '<div><svg><path d="M0 0"/></svg></div>',
        }
        for name, svg in unsafe.items():
            with self.subTest(case=name):
                self.ws.write_icons({"rocket": ROCKET, "bolt": BOLT})
                self.ws.render(self.ws.data())  # control with safe icons
                self.ws.write_icons({"rocket": svg, "bolt": BOLT})
                with self.assertRaises(render_changelog.ChangelogError):
                    self.ws.render(self.ws.data())

    def test_given_valid_icons_when_rendered_then_svg_sits_in_its_entry_and_css_in_style_block(self) -> None:
        html = self.ws.render(self.ws.data())

        def article(entry_id: str) -> str:
            start = html.index(f'id="{entry_id}"')
            return html[start : html.index("</article>", start)]

        rocket = article("nov-20")
        self.assertIn("ICON-ROCKET", rocket)
        self.assertRegex(rocket, r'<svg\b[^>]*>.*<polygon\b[^>]*points="0,0 4,0 4,4"')  # re-serialized, still inline SVG
        self.assertIn('style="--i:0"', rocket)
        self.assertNotIn("ICON-BOLT", rocket)
        self.assertIn("ICON-BOLT", article("nov-05"))
        self.assertNotIn("ICON-ROCKET", article("nov-05"))
        self.assertNotIn("ICON-", article("dec-01"))  # entry without `icon` gets none
        self.assertNotIn("ns0:", html)  # no namespace-prefixed tags: HTML would not render them
        styles = re.findall(r"<style[^>]*>(.*?)</style>", html, re.DOTALL)
        self.assertTrue(any(CSS.strip() in block for block in styles), "css file content not inside <style>")

    def test_given_ui_url_when_rendered_then_only_http_s_accepted_and_open_link_shown(self) -> None:
        for bad in ("javascript:alert(1)", "data:text/html,<b>x</b>", "app.acme.test/page"):
            with self.subTest(ui_url=bad):
                data = self.ws.data()
                by_id(data, "nov-20")["ui_url"] = bad
                self.ws.assert_rejected(self, data)

        data = self.ws.data()
        entry = by_id(data, "nov-20")
        entry["ui_url"] = "https://app.acme.test/ui?x=1&y=2"
        entry["sources"] = [{"label": "PR 12", "url": "https://github.acme.test/pr/12"}]
        html = self.ws.render(data)
        opens = re.findall(r"<a\b[^>]*>\s*Open\s*</a>", html)
        self.assertEqual(len(opens), 1)  # only the entry that has ui_url
        self.assertIn('href="https://app.acme.test/ui?x=1&amp;y=2"', opens[0])
        self.assertIn('target="_blank"', opens[0])
        self.assertIn("https://github.acme.test/pr/12", html)  # existing sources link kept
        self.assertIn("https://docs.acme.test/nov-20", html)  # existing title link kept

    def test_given_bad_rank_when_rendered_then_changelog_error(self) -> None:
        control = self.ws.data()
        by_id(control, "nov-20")["rank"] = 1
        self.ws.render(control)  # rank 1 is valid
        for bad in (True, False, 0, -1, "1"):
            with self.subTest(rank=bad):
                data = self.ws.data()
                by_id(data, "nov-20")["rank"] = bad
                self.ws.assert_rejected(self, data)

    def test_given_ranks_when_slack_weekly_then_ranked_titles_lead(self) -> None:
        data = sample()
        by_id(data, "oct-30")["rank"] = 1  # oldest, still first
        by_id(data, "nov-20")["rank"] = 2
        by_id(data, "nov-05")["rank"] = 2  # same rank: newer date first
        # dec-01 has no rank: it comes after every ranked entry, even though it is the newest.
        out = render_changelog.slack(data, "2026-10-01", "2026-12-31", "weekly", "https://changelog.acme.test", style="sentence")
        self.assertEqual(
            out,
            "Hey all, this week we shipped title-Oct30, title-Nov20 and title-Nov05, plus 1 more. Full list:\n\n"
            "https://changelog.acme.test\n",
        )
        list_out = render_changelog.slack(data, "2026-10-01", "2026-12-31", "daily", "https://changelog.acme.test")
        self.assertTrue(list_out.startswith("Hey all, today we shipped:\n\n- [Title-Oct30]("))
        teams_out = render_changelog.teams(data, "2026-10-01", "2026-12-31", "daily", "https://changelog.acme.test")
        self.assertTrue(teams_out.startswith("Hey all, today we shipped:\n\n• Title-Oct30: "))
        self.assertNotIn("](", teams_out)
        self.assertIn("\n  https://docs.acme.test/oct-30\n", teams_out)

    def test_given_ranks_when_rendered_then_try_first_panel_precedes_the_full_dated_log(self) -> None:
        data = self.ws.data()
        # Rank order (Nov05, Oct30, Nov20) differs from both date orders, so a date sort cannot pass.
        by_id(data, "nov-05")["rank"] = 1
        by_id(data, "oct-30")["rank"] = 2
        by_id(data, "oct-30")["ui_url"] = "https://app.acme.test/oct"
        by_id(data, "nov-20")["rank"] = 3  # dec-01 stays unranked
        html = self.ws.render(data)

        start = html.index('id="try-first"')
        end = html.index("</section>", start)
        panel, log = html[start:end], html[end:]

        titles = [panel.index(f"Title-{t}") for t in ("Nov05", "Oct30", "Nov20")]
        self.assertEqual(titles, sorted(titles))  # rank order, not date order
        self.assertNotIn("Title-Dec01", panel)  # unranked entries stay out of the panel
        self.assertIn("Summary oct-30.", panel)
        self.assertIn("ICON-BOLT", panel)
        self.assertIn("ICON-ROCKET", panel)
        self.assertEqual(len(re.findall(r"<a\b[^>]*href=\"https://app.acme.test/oct\"[^>]*>\s*Open\s*</a>", panel)), 1)
        # The dated log after the panel still has every entry, newest first.
        dated = [log.index(f"Title-{t}") for t in ("Dec01", "Nov20", "Nov05", "Oct30")]
        self.assertEqual(dated, sorted(dated))
        self.assertLess(start, html.index('id="m-2026-12"'))

    def test_given_icons_in_input_file_when_main_then_paths_resolve_from_that_file_dir(self) -> None:
        data = self.ws.data()
        src = self.ws.base / "changelog.json"
        out = self.ws.root / "page.html"
        self.assertNotEqual(Path.cwd().resolve(), self.ws.base.resolve())
        src.write_text(json.dumps(data), encoding="utf-8")
        self.assertEqual(render_changelog.main(["--input", str(src), "--out", str(out)]), 0)
        self.assertIn("ICON-ROCKET", out.read_text(encoding="utf-8"))

        escaped = copy.deepcopy(data)
        escaped["icons"]["file"] = "../outside.json"
        src.write_text(json.dumps(escaped), encoding="utf-8")
        bad_out = self.ws.root / "bad.html"
        self.assertEqual(render_changelog.main(["--input", str(src), "--out", str(bad_out)]), 2)
        self.assertFalse(bad_out.exists())

    def test_given_no_new_fields_when_rendered_and_slack_then_output_is_unchanged(self) -> None:
        html = render_changelog.render(sample())
        self.assertIn("Title-Nov20", html)
        self.assertNotIn("ICON-", html)
        self.assertNotIn("try-first", html)  # no ranks, no panel
        self.assertNotRegex(html, r"<a\b[^>]*>\s*Open\s*</a>")
        out = render_changelog.slack(sample(), "2026-10-01", "2026-12-31", "weekly", "https://changelog.acme.test", style="sentence")
        self.assertEqual(
            out,
            "Hey all, this week we shipped title-Dec01, title-Nov20 and title-Nov05, plus 1 more. Full list:\n\n"
            "https://changelog.acme.test\n",
        )


if __name__ == "__main__":
    unittest.main()

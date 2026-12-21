"""Security and contract tests for desk/scripts/curator/render_view.py."""
from __future__ import annotations

import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "curator"))

import render_view  # noqa: E402


def sample_view() -> dict:
    return {
        "title": "Platform Portfolio",
        "as_of": "2026-11-27",
        "week": "2026-W48",
        "audience": "VP Engineering",
        "scope": "team",
        "brand": "ops-orange",
        "summary": [
            "Two active bets are on track; one committed bet is overdue.",
            "Self-service data access moved into delivery.",
            "Deploy pipeline milestone slips into December.",
        ],
        "stage_moves": [
            {
                "row_id": "R-7",
                "title": "Self-service data access",
                "from_stage": "2. Committed",
                "to_stage": "3. Delivering",
                "why": "Access request API launched for first pilot team.",
            }
        ],
        "shipped": [
            {
                "title": "Access request API pilot",
                "outcome": "Pilot teams provision read access in hours instead of weeks.",
                "refs": [{"label": "ADR-19", "url": "https://wiki.acme.test/adr-19"}],
            }
        ],
        "weekly_movement": [
            {"week": "W45", "shipped": 1, "stage_moves": 0},
            {"week": "W46", "shipped": 2, "stage_moves": 1},
            {"week": "W47", "shipped": 1, "stage_moves": 2},
            {"week": "W48", "shipped": 3, "stage_moves": 1},
        ],
        "rows": [
            {
                "row_id": "R-2",
                "title": "Faster incident response",
                "theme": "theme-platform",
                "stage": "3. Delivering",
                "role": "Builds",
                "sponsor": "VP Engineering",
                "impact": "Target: halve time to page (now 14 min; baseline 28 min on 2026-10-01)",
                "milestone": "Pager rollout to all teams",
                "start_date": "2026-11-02",
                "milestone_date": "2026-12-15",
                "key_artifact": "https://wiki.acme.test/adr-12",
                "execution_link": "ACME-20",
            },
            {
                "row_id": "R-7",
                "title": "Self-service data access",
                "theme": "theme-data",
                "stage": "3. Delivering",
                "role": "Builds",
                "sponsor": "Head of Data",
                "impact": "Target: access requests in hours not weeks",
                "milestone": "Access request API live",
                "start_date": "2026-11-09",
                "milestone_date": "2026-11-19",  # 8 days before 2026-11-27 -> overdue (>7 days)
                "key_artifact": "https://wiki.acme.test/adr-19",
                "execution_link": "ACME-40",
            },
            {
                "row_id": "R-9",
                "title": "Unified deploy pipeline",
                "theme": "theme-platform",
                "stage": "2. Committed",
                "role": "Builds",
                "sponsor": "",  # blank sponsor on 2. Committed -> flagged
                "impact": "Target: one deploy path for every service",
                "milestone": "Pipeline design accepted",
                "milestone_date": "2026-11-20",  # exactly 7 days before 2026-11-27 -> NOT >7 days
                "key_artifact": "https://wiki.acme.test/rfc-31",
                "execution_link": "ACME-55",
            },
            {
                "row_id": "R-4",
                "title": "Cost visibility for teams",
                "theme": "theme-data",
                "stage": "1. Exploring",
                "role": "Influences",
                "sponsor": "",  # blank sponsor on 1. Exploring -> NOT flagged
                "impact": "",
                "milestone": "Options paper",
                "milestone_date": "2026-12-10",
            },
            {
                "row_id": "R-1",
                "title": "Service catalog baseline",
                "theme": "theme-platform",
                "stage": "4. Delivered",
                "role": "Runs",
                "sponsor": "VP Engineering",
                "impact": "All tier-1 services have named owners (100% coverage)",
                "milestone": "Delivered",
                "milestone_date": "2026-10-15",  # old date on Delivered -> NEVER overdue
            },
        ],
    }


class TestRenderViewSecurityAndContract(unittest.TestCase):
    def test_escapes_html_and_script_breakout_in_body_and_json(self) -> None:
        view = sample_view()
        payload = '</script><script>alert("xss")</script><img src=x onerror=alert(1)>'
        view["title"] = f"Portfolio {payload}"
        view["summary"][0] = f"Headline {payload}"
        view["rows"][0]["title"] = f"Row {payload}"
        view["rows"][0]["impact"] = f"Impact {payload}"
        view["rows"][0]["comment"] = f"Note {payload}"

        html_out, _ = render_view.render(view)
        self.assertNotIn("<script>alert(", html_out)
        self.assertNotIn("<img src=x onerror=alert(1)>", html_out)
        # Ensure embedded JSON script tag cannot be closed early by user content.
        scripts = re.findall(
            r'<script[^>]*type="application/json"[^>]*>(.*?)</script>',
            html_out,
            flags=re.S,
        )
        self.assertEqual(len(scripts), 1)
        self.assertNotIn("</script>", scripts[0].lower())
        parsed = json.loads(scripts[0])
        self.assertIn("rows", parsed)
        self.assertIn("outlook_email", parsed)
        self.assertNotIn("<script>alert(", parsed["outlook_email"]["html"])
        # Clipboard fragment must be an inner <table> card, never a full <html>/<head>/<style> doc
        # (Outlook on the web collapses nested <html>/<style> clipboard pastes to an empty grey band).
        clip_html = parsed["outlook_email"]["html"].lstrip()
        self.assertTrue(clip_html.startswith("<table"), "Clipboard HTML must be a clean <table> fragment")
        for tag in ("<html", "<head", "<style", "<body"):
            self.assertNotIn(tag, clip_html.lower(), f"Clipboard fragment must not contain {tag}")

    def test_outlook_summary_email_and_button_modes(self) -> None:
        view = sample_view()
        view["artifact_url"] = "https://hub.acme.test/_a/art_view_1"
        view["facts"] = {"private_notes": "CONFIDENTIAL-EMAIL-LEAK"}
        html_fallback, _ = render_view.render(view)
        self.assertIn('data-outlook-mode="clipboard">Copy for Outlook</button>', html_fallback)
        self.assertNotIn("box.innerHTML", html_fallback)
        self.assertNotIn("outlook.office365.com/owa/?ItemID=", html_fallback)
        # Must target outlook.cloud.microsoft (not outlook.office.com which hits Entra account picker)
        # and guard sandboxed opaque-origin iframes (window.origin === "null") from broken popups.
        self.assertIn("https://outlook.cloud.microsoft/mail/deeplink/compose?subject=", html_fallback)
        self.assertNotIn("outlook.office.com/mail/deeplink", html_fallback)
        self.assertRegex(html_fallback, r'window\.origin\s*===\s*"null"')

        email_html = render_view.render_email(view)
        self.assertTrue(email_html.lstrip().startswith("<html"), "Outlook email must start with <html>")
        for banned in ("<!doctype", "<title", "<!--", "<script", "<svg", "#ffffff"):
            self.assertNotIn(banned, email_html.lower(), f"Outlook email must not contain {banned}")
        self.assertIn('[class~="', email_html)
        self.assertIn("https://hub.acme.test/_a/art_view_1", email_html)
        self.assertNotIn("CONFIDENTIAL-EMAIL-LEAK", email_html)
        # Light-mode email body must never use #141414 filled cells/buttons: Outlook Web dark mode
        # Merge Formatting inverts #141414 fills to near-white while forcing text white (1.11 contrast).
        body = email_html.split("</head>", 1)[1].lower()
        self.assertNotIn("background-color:#141414", body.replace(" ", ""))
        self.assertNotIn('bgcolor="#141414"', body)
        head = email_html.split("</head>", 1)[0].replace(" ", "")
        for cls in ("ev-card", "ev-panel", "ev-strip", "ev-btn"):
            self.assertRegex(
                head,
                rf'\[class~="{cls}"\][^}}]*background-color:#050505!important',
                f"Dark mode {cls} must use #050505 !important for Outlook for Mac",
            )

        view_direct = sample_view()
        view_direct["outlook_draft_url"] = "https://outlook.office365.com/owa/?ItemID=ViewDraft1"
        html_direct, _ = render_view.render(view_direct)
        self.assertIn('href="https://outlook.office365.com/owa/?ItemID=ViewDraft1"', html_direct)
        self.assertIn('data-outlook-mode="direct">Open in Outlook</a>', html_direct)
        self.assertIn('rel="noopener noreferrer"', html_direct)
        # Summary email itself must never leak the private outlook_draft_url.
        email_direct = render_view.render_email(view_direct)
        self.assertNotIn("ItemID=ViewDraft1", email_direct)

    def test_rejects_unsafe_url_schemes(self) -> None:
        for bad_url in ("javascript:alert(1)", "data:text/html,<script>1</script>", "vbscript:x"):
            with self.subTest(bad_url=bad_url):
                view = sample_view()
                view["rows"][0]["key_artifact"] = bad_url
                with self.assertRaises(render_view.ViewError):
                    render_view.render(view)

        view_shipped = sample_view()
        view_shipped["shipped"][0]["refs"][0]["url"] = "javascript:void(0)"
        with self.assertRaises(render_view.ViewError):
            render_view.render(view_shipped)

        view_obfuscated = sample_view()
        view_obfuscated["rows"][0]["execution_link"] = "java\tscript:alert(1)"
        with self.assertRaises(render_view.ViewError):
            render_view.render(view_obfuscated)

        view_decision = sample_view()
        view_decision["rows"][0]["decisions"] = ["data:text/html,<script>1</script>"]
        with self.assertRaises(render_view.ViewError):
            render_view.render(view_decision)

        for field in ("artifact_url", "outlook_draft_url"):
            with self.subTest(field=field):
                view_bad = sample_view()
                view_bad[field] = "javascript:alert(1)"
                with self.assertRaises(render_view.ViewError):
                    render_view.render(view_bad)

    def test_rejects_invalid_stage_date_and_duplicate_row_id(self) -> None:
        bad_stage = sample_view()
        bad_stage["rows"][0]["stage"] = "9. Unknown"
        with self.assertRaises(render_view.ViewError):
            render_view.render(bad_stage)

        bad_date = sample_view()
        bad_date["rows"][0]["milestone_date"] = "12/15/2026"
        with self.assertRaises(render_view.ViewError):
            render_view.render(bad_date)

        dup_rows = sample_view()
        dup_rows["rows"][1]["row_id"] = dup_rows["rows"][0]["row_id"]
        with self.assertRaises(render_view.ViewError):
            render_view.render(dup_rows)

    def test_never_embeds_raw_facts_and_rejects_employer_brand_names(self) -> None:
        view = sample_view()
        view["facts"] = {
            "private_notes": "CONFIDENTIAL-LEGAL-HOLD-TOKEN",
            "slack": [{"text": "HR-INTERVIEW-FEEDBACK-SECRET"}],
        }
        html_out, _ = render_view.render(view)
        self.assertNotIn("CONFIDENTIAL-LEGAL-HOLD-TOKEN", html_out)
        self.assertNotIn("HR-INTERVIEW-FEEDBACK-SECRET", html_out)

        for disallowed in ("chamberlain", "myq", "not-a-color"):
            with self.subTest(brand=disallowed):
                with self.assertRaises(render_view.ViewError):
                    render_view.resolve_brand(disallowed)

    def test_cli_loads_board_csv_case_insensitively_and_rejects_bad_input(self) -> None:
        acme_dir = ROOT / "evals" / "curator" / "files" / "acme"
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            view_path = tmp_path / "view.json"
            out_path = tmp_path / "portfolio.html"
            csv_path = tmp_path / "mixed-case.csv"
            csv_path.write_text(
                "Row ID,Title,Theme,Stage,Role,Sponsor,Impact,Milestone,Milestone Date,Start Date\n"
                "R-7,Self-service data access,theme-data,3. Delivering,Builds,Head of Data,"
                "Target: fast access,API live,2026-11-19,2026-11-01\n",
                encoding="utf-8",
            )
            view_path.write_text(
                json.dumps({"title": "Acme Portfolio", "as_of": "2026-11-27", "summary": ["Steady progress."]}),
                encoding="utf-8",
            )
            rc = render_view.main(
                [
                    "--view",
                    str(view_path),
                    "--board",
                    str(csv_path),
                    "--ledger",
                    str(acme_dir / "curated.json"),
                    "--out",
                    str(out_path),
                ]
            )
            self.assertEqual(rc, 0)
            rendered = out_path.read_text(encoding="utf-8")
            self.assertIn("Self-service data access", rendered)
            self.assertIn("2026-11-19", rendered)
            self.assertIn("data-theme-toggle", rendered)
            self.assertIn("@media print", rendered)

            # Real curated.json stores config.audience as {"executive": ..., "why": ...}.
            dict_ledger = tmp_path / "dict-ledger.json"
            dict_ledger.write_text(
                json.dumps(
                    {
                        "config": {
                            "scope": "team",
                            "brand": "#002F6C",
                            "audience": {"executive": "VP Engineering", "why": "manager"},
                        }
                    }
                ),
                encoding="utf-8",
            )
            rc_dict = render_view.main(
                ["--view", str(view_path), "--board", str(csv_path), "--ledger", str(dict_ledger), "--out", str(out_path)]
            )
            self.assertEqual(rc_dict, 0)
            self.assertIn("VP Engineering", out_path.read_text(encoding="utf-8"))

            bad_csv = tmp_path / "missing-stage.csv"
            bad_csv.write_text("Row ID,Title\nR-1,No stage column\n", encoding="utf-8")
            rc_missing = render_view.main(
                ["--view", str(view_path), "--board", str(bad_csv), "--out", str(out_path)]
            )
            self.assertEqual(rc_missing, 2)

            bad_path = tmp_path / "bad.json"
            bad_path.write_text(json.dumps({"title": "", "as_of": "bad"}), encoding="utf-8")
            rc_bad = render_view.main(["--view", str(bad_path), "--out", str(out_path)])
            self.assertEqual(rc_bad, 2)


if __name__ == "__main__":
    unittest.main()

"""Security and contract tests for desk/scripts/curator/render_newsletter.py."""
from __future__ import annotations

import json
import re
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "curator"))

import render_newsletter  # noqa: E402


def sample_newsletter() -> dict:
    return {
        "publication": "Acme Developer Dispatch",
        "issue": "2026-W48",
        "date": "2026-11-27",
        "preview": "One-command local sandboxes and faster CI cache hits.",
        "intro": "Two workflow upgrades shipped this week, plus one preview you can opt into today.",
        "brand": "ops-orange",
        "artifact_url": "https://hub.acme.test/_a/art_12345",
        "feedback_url": "https://chat.acme.test/channels/dev-tools",
        "headline": {
            "title": "Spin up a full local sandbox in one command",
            "tag": "LOCAL DEV",
            "summary": "Run `acme dev up` to get a seeded database, auth stub, and hot reload in under 90 seconds.",
            "why_it_matters": "Cuts new-service onboarding from 25 minutes of manual setup to one repeatable step.",
            "proof": "25 min -> 90 sec on 12 pilot repos",
            "action_label": "Try the quickstart",
            "action_url": "https://docs.acme.test/local-sandbox",
        },
        "shipped": [
            {
                "title": "Shared remote build cache for Go and Node CI",
                "tag": "CI/CD",
                "summary": "Pull request builds now reuse unchanged layers across runners automatically.",
                "proof": "Median PR build time down 38%",
                "action_label": "See cache metrics",
                "action_url": "https://docs.acme.test/ci-cache",
            },
            {
                "title": "Self-service read-only database access requests",
                "tag": "DATA",
                "summary": "Request time-boxed staging read access from the CLI with automatic expiry.",
                "action_label": "Run access CLI",
                "action_url": "https://docs.acme.test/db-access",
            },
        ],
        "tips": [
            {
                "title": "Replay a failing CI check locally",
                "summary": "Pass the workflow job name to mirror the exact container image and env flags.",
                "code": "acme ci replay --job unit-tests --pr 418",
                "action_label": "CLI reference",
                "action_url": "https://docs.acme.test/ci-replay",
            }
        ],
        "coming_soon": [
            {
                "title": "One-click preview environments on draft PRs",
                "eta": "2026-12-11",
                "summary": "Ephemeral URLs per branch with automatic teardown on merge.",
                "action_label": "Join early access",
                "action_url": "https://docs.acme.test/preview-envs",
            }
        ],
    }


class TestRenderNewsletterSecurityAndContract(unittest.TestCase):
    def test_escapes_html_and_script_breakout_in_artifact_and_email(self) -> None:
        data = sample_newsletter()
        payload = '</script><script>alert("xss")</script><img src=x onerror=alert(1)>'
        data["publication"] = f"Dispatch {payload}"
        data["intro"] = f"Intro {payload}"
        data["headline"]["title"] = f"Headline {payload}"
        data["shipped"][0]["summary"] = f"Shipped {payload}"
        data["tips"][0]["code"] = f"echo {payload}"
        data["coming_soon"][0]["summary"] = f"Soon {payload}"

        artifact_html, email_html, _ = render_newsletter.render(data)

        for output in (artifact_html, email_html):
            self.assertNotIn("<script>alert(", output)
            self.assertNotIn("<img src=x onerror=alert(1)>", output)

        # Embedded JSON in artifact cannot be closed early by user content.
        scripts = re.findall(
            r'<script[^>]*type="application/json"[^>]*>(.*?)</script>',
            artifact_html,
            flags=re.S,
        )
        self.assertEqual(len(scripts), 1)
        self.assertNotIn("</script>", scripts[0].lower())
        parsed = json.loads(scripts[0])
        self.assertIn("shipped", parsed)
        self.assertIn("outlook_email", parsed)
        self.assertNotIn("<script>alert(", parsed["outlook_email"]["html"])

    def test_outlook_button_direct_and_clipboard_modes(self) -> None:
        # Shared/offline mode omits private draft link and renders a clipboard <button> with no innerHTML sink.
        data = sample_newsletter()
        art_fallback, _, _ = render_newsletter.render(data)
        self.assertIn("<button", art_fallback)
        self.assertIn("data-open-outlook", art_fallback)
        self.assertIn('data-outlook-mode="clipboard">Copy for Outlook</button>', art_fallback)
        self.assertNotIn("div.innerHTML", art_fallback)
        # Must target outlook.cloud.microsoft (not outlook.office.com which hits Entra account picker)
        # and guard sandboxed opaque-origin iframes (window.origin === "null") from broken popups.
        self.assertIn("https://outlook.cloud.microsoft/mail/deeplink/compose?subject=", art_fallback)
        self.assertNotIn("outlook.office.com/mail/deeplink", art_fallback)
        self.assertRegex(art_fallback, r'window\.origin\s*===\s*"null"')

        # Private preview mode with valid outlook_draft_url renders a safe external <a> and no clipboard button.
        data_direct = sample_newsletter()
        data_direct["outlook_draft_url"] = "https://outlook.office365.com/owa/?ItemID=Draft123"
        art_direct, _, _ = render_newsletter.render(data_direct)
        self.assertIn('href="https://outlook.office365.com/owa/?ItemID=Draft123"', art_direct)
        self.assertIn('data-outlook-mode="direct">Open in Outlook</a>', art_direct)
        self.assertIn('rel="noopener noreferrer"', art_direct)
        self.assertNotIn("data-open-outlook", art_direct)

    def test_email_html_meets_outlook_safety_contract(self) -> None:
        data = sample_newsletter()
        _, email_html, _ = render_newsletter.render(data)
        stripped = email_html.lstrip()
        self.assertTrue(stripped.startswith("<html"), "Outlook email must start with <html> (no doctype)")
        for banned in ("<!doctype", "<title", "<!--", "<script", "<svg", "#ffffff"):
            self.assertNotIn(banned, email_html.lower(), f"Outlook email must not contain {banned}")
        self.assertIn('[class~="', email_html)
        self.assertIn("https://hub.acme.test/_a/art_12345", email_html)
        # Inline <code> in email must have dark-mode class and explicit light color to avoid 1.11:1 contrast.
        self.assertRegex(email_html, r'<code\s+class="nl-sunken"[^>]*color:\s*#141414')
        # Light-mode email body must never use #141414 filled cells/buttons: Outlook Web dark mode
        # Merge Formatting inverts #141414 fills to near-white while forcing text white (1.11 contrast).
        body = email_html.split("</head>", 1)[1].lower()
        self.assertNotIn("background-color:#141414", body.replace(" ", ""))
        self.assertNotIn('bgcolor="#141414"', body)
        # Outlook for Mac dark mode only preserves #050505 or transparent; no mid-dark or light button fills.
        head = email_html.split("</head>", 1)[0].replace(" ", "")
        for cls in ("nl-sunken", "nl-strip", "nl-callout", "nl-bar", "nl-btn"):
            self.assertRegex(
                head,
                rf'\[class~="{cls}"\][^}}]*background-color:#050505!important',
                f"Dark mode {cls} must use #050505 !important for Outlook for Mac",
            )

    def test_rejects_unsafe_url_schemes_and_invalid_brand(self) -> None:
        bad_urls = ("javascript:alert(1)", "data:text/html,<script>1</script>", "vbscript:x")
        for bad_url in bad_urls:
            for label, mutator in (
                ("artifact_url", lambda d, u=bad_url: d.__setitem__("artifact_url", u)),
                ("outlook_draft_url", lambda d, u=bad_url: d.__setitem__("outlook_draft_url", u)),
                ("feedback_url", lambda d, u=bad_url: d.__setitem__("feedback_url", u)),
                ("headline.action_url", lambda d, u=bad_url: d["headline"].__setitem__("action_url", u)),
                ("shipped.action_url", lambda d, u=bad_url: d["shipped"][0].__setitem__("action_url", u)),
                ("tips.action_url", lambda d, u=bad_url: d["tips"][0].__setitem__("action_url", u)),
                ("coming_soon.action_url", lambda d, u=bad_url: d["coming_soon"][0].__setitem__("action_url", u)),
            ):
                with self.subTest(field=label, bad_url=bad_url):
                    data = sample_newsletter()
                    mutator(data)
                    with self.assertRaises(render_newsletter.NewsletterError):
                        render_newsletter.render(data)

        for bad_brand in ("not-a-color", "teal; } body { background:red", "#GGGGGG"):
            with self.subTest(brand=bad_brand):
                with self.assertRaises(render_newsletter.NewsletterError):
                    render_newsletter.resolve_brand(bad_brand)

        # resolve_brand returns (name, palette) with no dead placeholder flag.
        resolved = render_newsletter.resolve_brand("ops-orange")
        self.assertEqual(len(resolved), 2)

    def test_rejects_missing_required_fields_or_empty_issue(self) -> None:
        bad_date = sample_newsletter()
        bad_date["date"] = "11/27/2026"
        with self.assertRaises(render_newsletter.NewsletterError):
            render_newsletter.render(bad_date)

        empty_issue = sample_newsletter()
        empty_issue["headline"] = None
        empty_issue["shipped"] = []
        empty_issue["tips"] = []
        empty_issue["coming_soon"] = []
        with self.assertRaises(render_newsletter.NewsletterError):
            render_newsletter.render(empty_issue)

        no_pub = sample_newsletter()
        no_pub["publication"] = "   "
        with self.assertRaises(render_newsletter.NewsletterError):
            render_newsletter.render(no_pub)

    def test_cli_reads_ledger_defaults_and_rejects_bad_input(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            ledger_path = tmp_path / "curated.json"
            ledger_path.write_text(
                json.dumps(
                    {
                        "config": {
                            "brand": "teal",
                            "newsletter": {
                                "name": "Ledger Weekly",
                                "feedback_url": "https://chat.acme.test/feedback",
                            },
                        }
                    }
                ),
                encoding="utf-8",
            )
            inp = sample_newsletter()
            del inp["publication"]
            del inp["brand"]
            del inp["artifact_url"]
            del inp["feedback_url"]
            in_path = tmp_path / "issue.json"
            in_path.write_text(json.dumps(inp), encoding="utf-8")

            out_artifact = tmp_path / "issue.artifact.html"
            out_email = tmp_path / "issue.email.html"
            rc = render_newsletter.main(
                [
                    "--input",
                    str(in_path),
                    "--ledger",
                    str(ledger_path),
                    "--artifact-url",
                    "https://hub.acme.test/_a/art_999",
                    "--out-artifact",
                    str(out_artifact),
                    "--out-email",
                    str(out_email),
                ]
            )
            self.assertEqual(rc, 0)
            art = out_artifact.read_text(encoding="utf-8")
            eml = out_email.read_text(encoding="utf-8")
            self.assertIn("Ledger Weekly", art)
            self.assertIn("#0E9488", art)
            self.assertIn("Ledger Weekly", eml)
            self.assertIn("https://hub.acme.test/_a/art_999", eml)

            # Unsafe --artifact-url CLI override must fail with exit 2.
            rc_unsafe = render_newsletter.main(
                [
                    "--input",
                    str(in_path),
                    "--ledger",
                    str(ledger_path),
                    "--artifact-url",
                    "javascript:alert(1)",
                    "--out-artifact",
                    str(out_artifact),
                    "--out-email",
                    str(out_email),
                ]
            )
            self.assertEqual(rc_unsafe, 2)

            # Non-string malformed field must NOT be silently overwritten by ledger defaults.
            malformed = sample_newsletter()
            malformed["publication"] = 123
            malformed_path = tmp_path / "malformed.json"
            malformed_path.write_text(json.dumps(malformed), encoding="utf-8")
            rc_malformed = render_newsletter.main(
                [
                    "--input",
                    str(malformed_path),
                    "--ledger",
                    str(ledger_path),
                    "--out-artifact",
                    str(out_artifact),
                    "--out-email",
                    str(out_email),
                ]
            )
            self.assertEqual(rc_malformed, 2)

            bad_path = tmp_path / "bad.json"
            bad_path.write_text(json.dumps({"issue": "2026-W48", "date": "bad"}), encoding="utf-8")
            rc_bad = render_newsletter.main(
                ["--input", str(bad_path), "--out-artifact", str(out_artifact), "--out-email", str(out_email)]
            )
            self.assertEqual(rc_bad, 2)


if __name__ == "__main__":
    unittest.main()

"""Security and contract tests for desk/scripts/curator/outlook_draft.py."""
from __future__ import annotations

import os
import re
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "curator"))

import outlook_draft  # noqa: E402

UUID_RE = re.compile(r"\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", re.I)
PUBLIC_GRAPH_CLI_CLIENT_ID = "14d82eec-204b-4c2f-b7e8-296a70dab67e"


class TestOutlookDraftSecurityAndContract(unittest.TestCase):
    def test_scopes_are_strictly_draft_only_never_send(self) -> None:
        scopes_lower = {s.lower() for s in outlook_draft.SCOPES}
        self.assertIn("mail.readwrite", scopes_lower)
        self.assertNotIn("mail.send", scopes_lower)
        self.assertNotIn("user.read", scopes_lower)
        src = (ROOT / "scripts" / "curator" / "outlook_draft.py").read_text(encoding="utf-8")
        self.assertNotIn("Mail.Send", src)
        self.assertNotIn("/sendMail", src)
        self.assertNotIn("/send\"", src)
        # Only Microsoft's public Graph CLI client ID UUID may appear in the repo script.
        found_uuids = {u.lower() for u in UUID_RE.findall(src)}
        self.assertLessEqual(found_uuids, {PUBLIC_GRAPH_CLI_CLIENT_ID})

    def test_token_cache_writes_mode_0600_atomically(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache_dir = Path(tmp) / "secrets"
            cache_path = cache_dir / "token.json"
            cache_dir.mkdir(mode=0o755)
            # Pre-create with permissive mode 0644 to verify write replaces atomically at 0600.
            cache_path.write_text("stale", encoding="utf-8")
            os.chmod(cache_path, 0o644)

            cache = outlook_draft.TokenCache(cache_path)
            cache.write({"access_token": "tok-1", "refresh_token": "ref-1", "expires_in": 3600})
            file_mode = stat.S_IMODE(cache_path.stat().st_mode)
            dir_mode = stat.S_IMODE(cache_dir.stat().st_mode)
            self.assertEqual(file_mode, 0o600)
            self.assertEqual(dir_mode, 0o700)
            loaded = cache.read()
            self.assertIsNotNone(loaded)
            self.assertEqual(loaded["access_token"], "tok-1")
            self.assertEqual(loaded["refresh_token"], "ref-1")

    def test_create_draft_and_doctor_hit_drafts_only_endpoints(self) -> None:
        calls: list[tuple[str, str, dict | None]] = []

        def fake_http(method: str, url: str, token: str, body: dict | None = None):
            calls.append((method, url, body))
            if method == "POST":
                return 201, {
                    "id": "AAMkDraft123",
                    "webLink": "https://outlook.office365.com/owa/?ItemID=AAMkDraft123",
                    "subject": body["subject"] if body else "",
                }
            return 200, {"id": "drafts-folder", "displayName": "Drafts", "totalItemCount": 2}

        with tempfile.TemporaryDirectory() as tmp:
            cache = outlook_draft.TokenCache(Path(tmp) / "token.json")
            cache.write({"access_token": "tok-live", "refresh_token": "ref-live", "expires_in": 3600})

            res = outlook_draft.create_draft(
                subject="Acme Developer Dispatch — 2026-W49",
                html_body="<html><body><p>Hello</p></body></html>",
                to=["eng@acme.test"],
                cc=["lead@acme.test"],
                cache=cache,
                http_json_fn=fake_http,
            )
            self.assertEqual(res["id"], "AAMkDraft123")
            self.assertEqual(res["web_link"], "https://outlook.office365.com/owa/?ItemID=AAMkDraft123")
            self.assertEqual(calls[0][0], "POST")
            self.assertEqual(calls[0][1], "https://graph.microsoft.com/v1.0/me/messages")
            self.assertEqual(calls[0][2]["body"]["contentType"], "HTML")
            self.assertEqual(calls[0][2]["toRecipients"], [{"emailAddress": {"address": "eng@acme.test"}}])

            # doctor() must probe /me/mailFolders/drafts (Mail.ReadWrite), not /me (requires User.Read).
            doc = outlook_draft.doctor(cache=cache, http_json_fn=fake_http)
            self.assertEqual(doc["auth"], "ok")
            self.assertEqual(calls[1][0], "GET")
            self.assertIn("/v1.0/me/mailFolders/drafts", calls[1][1])

            # Unsafe webLink from Graph must be rejected.
            def bad_link_http(method: str, url: str, token: str, body: dict | None = None):
                return 201, {"id": "bad", "webLink": "javascript:alert(1)"}

            with self.assertRaises(outlook_draft.OutlookDraftError):
                outlook_draft.create_draft(
                    subject="Bad Link",
                    html_body="<p>Body</p>",
                    cache=cache,
                    http_json_fn=bad_link_http,
                )

    def test_http_json_rejects_disallowed_methods_and_refresh_preserves_scope_and_token(self) -> None:
        for bad_method in ("DELETE", "PATCH", "PUT"):
            with self.subTest(method=bad_method):
                with self.assertRaises(outlook_draft.OutlookDraftError):
                    outlook_draft.http_json(bad_method, "https://graph.microsoft.com/v1.0/me/messages", "tok")

        seen_forms: list[dict] = []

        def fake_post(url: str, form: dict) -> dict:
            seen_forms.append(dict(form))
            return {"access_token": "tok-refreshed", "expires_in": 3600}

        with tempfile.TemporaryDirectory() as tmp:
            cache = outlook_draft.TokenCache(Path(tmp) / "token.json")
            cache.write({"access_token": "tok-old", "refresh_token": "ref-keep", "expires_at": 100.0})
            tok = outlook_draft.access_token(cache, now=lambda: 500.0, post=fake_post)
            self.assertEqual(tok, "tok-refreshed")
            self.assertEqual(len(seen_forms), 1)
            self.assertEqual(seen_forms[0]["scope"], "Mail.ReadWrite offline_access")
            self.assertEqual(cache.read()["refresh_token"], "ref-keep")

    def test_rejects_header_injection_and_bad_tenant(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            cache = outlook_draft.TokenCache(Path(tmp) / "token.json")
            cache.write({"access_token": "tok", "refresh_token": "ref", "expires_in": 3600})

            with self.assertRaises(outlook_draft.OutlookDraftError):
                outlook_draft.create_draft("Subj\r\nBcc: evil@x.test", "<p>hi</p>", cache=cache)

            for bad_addr in ("not-an-email", "a@b.com\r\nBcc: x@y.com", "a b@acme.test"):
                with self.subTest(addr=bad_addr):
                    with self.assertRaises(outlook_draft.OutlookDraftError):
                        outlook_draft.validate_recipients([bad_addr])

            for bad_tenant in ("../evil", "tenant/path", "bad tenant", ""):
                with self.subTest(tenant=bad_tenant):
                    with self.assertRaises(outlook_draft.OutlookDraftError):
                        outlook_draft.resolve_tenant(tenant=bad_tenant)

            # Invalid tenant inside ledger must fail even when OUTLOOK_DRAFT_TENANT is unset.
            ledger_path = Path(tmp) / "curated.json"
            ledger_path.write_text('{"config":{"outlook":{"tenant":"../bad"}}}', encoding="utf-8")
            with mock.patch.dict(os.environ, {}, clear=False):
                os.environ.pop("OUTLOOK_DRAFT_TENANT", None)
                with self.assertRaises(outlook_draft.OutlookDraftError):
                    outlook_draft.resolve_tenant(ledger_path=ledger_path)


if __name__ == "__main__":
    unittest.main()

#!/usr/bin/env python3
"""Draft-only Microsoft Graph Outlook helper for desk (project management).

Creates unsent HTML drafts in the signed-in user's mailbox via Microsoft Graph.
Draft-only by construction: requests only Mail.ReadWrite + offline_access,
writes only to POST /v1.0/me/messages, and never transmits or removes messages.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import http.server
import json
import os
import re
import secrets
import stat
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from pathlib import Path

SCOPES = ("Mail.ReadWrite", "offline_access")
CLIENT_ID = os.environ.get("OUTLOOK_DRAFT_CLIENT_ID", "14d82eec-204b-4c2f-b7e8-296a70dab67e")
DEFAULT_TENANT = "organizations"
DEFAULT_CACHE_PATH = Path(
    os.environ.get("OUTLOOK_DRAFT_CACHE", Path.home() / ".projects-curator" / "outlook-draft-token.json")
)
GRAPH_DRAFTS_URL = "https://graph.microsoft.com/v1.0/me/mailFolders/drafts"
GRAPH_MESSAGES_URL = "https://graph.microsoft.com/v1.0/me/messages"

TENANT_RE = re.compile(r"^[A-Za-z0-9.-]{1,128}$")
EMAIL_RE = re.compile(
    r"^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63})+$"
)


class OutlookDraftError(Exception):
    """Structured error raised on validation, auth, or Graph failures."""

    def __init__(self, code: str, message: str):
        self.code = code
        self.message = message
        super().__init__(f"{code}: {message}")


def _validate_tenant(value: object) -> str:
    if not isinstance(value, str) or not TENANT_RE.fullmatch(value) or ".." in value:
        raise OutlookDraftError(
            "invalid_tenant",
            f"invalid tenant {value!r} (expected domain, UUID, or 'organizations')",
        )
    if value.startswith((".", "-")) or value.endswith((".", "-")):
        raise OutlookDraftError("invalid_tenant", f"invalid tenant {value!r}")
    return value


def resolve_tenant(tenant: str | None = None, ledger_path: Path | None = None) -> str:
    """Resolve Entra tenant: explicit arg -> OUTLOOK_DRAFT_TENANT -> ledger -> DEFAULT_TENANT."""
    if tenant is not None:
        return _validate_tenant(tenant)

    env_tenant = os.environ.get("OUTLOOK_DRAFT_TENANT")
    if env_tenant is not None and env_tenant != "":
        return _validate_tenant(env_tenant)

    if ledger_path is not None:
        lp = Path(ledger_path)
        if lp.exists():
            try:
                ledger = json.loads(lp.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                raise OutlookDraftError("invalid_ledger", f"cannot read ledger {lp}: {exc}") from exc
            if isinstance(ledger, dict):
                cfg = ledger.get("config")
                if isinstance(cfg, dict):
                    outlook_cfg = cfg.get("outlook")
                    if isinstance(outlook_cfg, dict) and "tenant" in outlook_cfg:
                        raw = outlook_cfg["tenant"]
                        if raw is not None and raw != "":
                            return _validate_tenant(raw)

    return DEFAULT_TENANT


def validate_recipients(addrs: list[str] | None) -> list[dict]:
    """Validate email addresses and format as Microsoft Graph recipient objects."""
    if addrs is None:
        return []
    if not isinstance(addrs, list):
        raise OutlookDraftError("invalid_recipient", "recipients must be a list of email addresses")
    out: list[dict] = []
    for addr in addrs:
        if not isinstance(addr, str) or not addr or len(addr) > 254:
            raise OutlookDraftError("invalid_recipient", f"invalid email address: {addr!r}")
        if any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() for ch in addr):
            raise OutlookDraftError("invalid_recipient", f"email address contains illegal characters: {addr!r}")
        if not EMAIL_RE.fullmatch(addr) or ".." in addr:
            raise OutlookDraftError("invalid_recipient", f"invalid email syntax: {addr!r}")
        out.append({"emailAddress": {"address": addr}})
    return out


def _authority(tenant: str) -> str:
    clean = _validate_tenant(tenant)
    return f"https://login.microsoftonline.com/{clean}/oauth2/v2.0"


# ---------------------------------------------------------------- token cache


class TokenCache:
    """Filesystem seam. Owns one token cache file with mode 0600 in a 0700 directory."""

    def __init__(self, path: Path = DEFAULT_CACHE_PATH):
        self.path = Path(path)

    def read(self) -> dict | None:
        if not self.path.exists():
            return None
        try:
            data = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, ValueError) as exc:
            raise OutlookDraftError("corrupt_cache", f"cannot read token cache {self.path}: {exc}") from exc
        if not isinstance(data, dict):
            raise OutlookDraftError("corrupt_cache", f"token cache {self.path} is not a JSON object")
        return data

    def write(self, tokens: dict) -> None:
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            os.chmod(self.path.parent, stat.S_IRWXU)
        except OSError:
            pass
        expires_at = (
            tokens["expires_at"]
            if "expires_at" in tokens
            else time.time() + int(tokens.get("expires_in", 3600)) - 120
        )
        payload = json.dumps(
            {
                "refresh_token": tokens.get("refresh_token"),
                "access_token": tokens["access_token"],
                "expires_at": expires_at,
            },
            indent=2,
        )
        tmp_path = self.path.parent / f".{self.path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp"
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fd = -1
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp_path, self.path)
        except Exception:
            if fd >= 0:
                os.close(fd)
            try:
                tmp_path.unlink(missing_ok=True)
            except OSError:
                pass
            raise


# -------------------------------------------------------------------- network


def post_form(url: str, form: dict) -> dict:
    """Network seam for OAuth form POST requests."""
    req = urllib.request.Request(
        url,
        data=urllib.parse.urlencode(form).encode("utf-8"),
        method="POST",
        headers={"Content-Type": "application/x-www-form-urlencoded"},
    )
    try:
        with urllib.request.urlopen(req, timeout=45) as resp:
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        try:
            err_raw = exc.read()
            parsed_err = json.loads(err_raw.decode("utf-8")) if err_raw else {}
            if isinstance(parsed_err, dict):
                return {"__status": exc.code, **parsed_err}
            return {"__status": exc.code, "error": "http_error"}
        except (ValueError, TimeoutError, OSError):
            return {"__status": exc.code, "error": "http_error"}
    except urllib.error.URLError as exc:
        raise OutlookDraftError("network_error", f"OAuth request failed: {exc.reason}") from exc
    except (ValueError, TimeoutError, OSError) as exc:
        raise OutlookDraftError("network_error", f"OAuth request failed: {exc}") from exc
    try:
        parsed = json.loads(raw.decode("utf-8"))
    except ValueError as exc:
        raise OutlookDraftError("invalid_response", f"OAuth returned invalid JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise OutlookDraftError("invalid_response", "OAuth returned non-object JSON")
    return parsed


def http_json(method: str, url: str, token: str, body: dict | None = None) -> tuple[int, dict]:
    """Network seam for Graph JSON calls (strictly GET or POST only)."""
    if method not in ("GET", "POST"):
        raise OutlookDraftError("unsupported_method", f"disallowed HTTP method: {method!r}")
    data = json.dumps(body).encode("utf-8") if body is not None else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            status = resp.status
            raw = resp.read()
    except urllib.error.HTTPError as exc:
        try:
            raw = exc.read()
        except (TimeoutError, OSError):
            raw = b""
        try:
            parsed = json.loads(raw.decode("utf-8")) if raw else {}
        except ValueError:
            parsed = {"raw": raw.decode(errors="replace")[:200]}
        return exc.code, parsed if isinstance(parsed, dict) else {"raw": str(parsed)[:200]}
    except urllib.error.URLError as exc:
        raise OutlookDraftError("network_error", f"Graph request failed: {exc.reason}") from exc
    except (ValueError, TimeoutError, OSError) as exc:
        raise OutlookDraftError("network_error", f"Graph request failed: {exc}") from exc
    try:
        parsed = json.loads(raw.decode("utf-8")) if raw else {}
    except ValueError as exc:
        raise OutlookDraftError("invalid_response", f"Graph returned invalid JSON: {exc}") from exc
    if not isinstance(parsed, dict):
        raise OutlookDraftError("invalid_response", "Graph returned non-object JSON")
    return status, parsed


# ----------------------------------------------------------------------- auth


def access_token(
    cache: TokenCache,
    *,
    tenant: str = DEFAULT_TENANT,
    now=time.time,
    post=post_form,
) -> str:
    """Return a valid Graph access token, refreshing via OAuth when expired."""
    authority = _authority(tenant)
    cached = cache.read()
    if cached is None:
        raise OutlookDraftError(
            "no_token",
            "not signed in - run: python3 desk/scripts/curator/outlook_draft.py login --device-code",
        )
    if cached.get("access_token") and now() < float(cached.get("expires_at", 0)):
        return str(cached["access_token"])
    refresh_tok = cached.get("refresh_token")
    if not refresh_tok:
        raise OutlookDraftError("no_refresh_token", "cached token expired with no refresh token - sign in again")
    resp = post(
        f"{authority}/token",
        {
            "grant_type": "refresh_token",
            "client_id": CLIENT_ID,
            "refresh_token": refresh_tok,
            "scope": " ".join(SCOPES),
        },
    )
    if "access_token" not in resp:
        raise OutlookDraftError(
            "refresh_failed",
            resp.get("error_description") or resp.get("error") or "token refresh failed",
        )
    if not resp.get("refresh_token"):
        resp = {**resp, "refresh_token": refresh_tok}
    cache.write(resp)
    return str(resp["access_token"])


def _pkce_pair() -> tuple[str, str]:
    verifier = base64.urlsafe_b64encode(secrets.token_bytes(64)).rstrip(b"=").decode("ascii")
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode("ascii")).digest()).rstrip(b"=").decode("ascii")
    return verifier, challenge


class _CallbackServer(http.server.HTTPServer):
    callback_result: dict[str, str]


class _CallbackHandler(http.server.BaseHTTPRequestHandler):
    timeout = 5

    def do_GET(self) -> None:  # noqa: N802
        qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
        params = {k: v[0] for k, v in qs.items()}
        if "code" in params:
            self.server.callback_result = params  # type: ignore[attr-defined]
            status = 200
            body = b"<html><body style='font-family:system-ui;padding:40px'><h2>Signed in (draft-only).</h2></body></html>"
        elif "error" in params:
            self.server.callback_result = params  # type: ignore[attr-defined]
            status = 400
            body = b"<html><body style='font-family:system-ui;padding:40px'><h2>Sign-in failed. Check the terminal for details.</h2></body></html>"
        else:
            status = 404
            body = b""
        self.send_response(status)
        self.send_header("Content-Type", "text/html")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if body:
            self.wfile.write(body)

    def log_message(self, *args) -> None:
        pass


def login_pkce(cache: TokenCache, *, tenant: str = DEFAULT_TENANT, post=post_form) -> None:
    """Interactive browser authorization code + PKCE sign-in using a loopback redirect."""
    authority = _authority(tenant)
    server = _CallbackServer(("127.0.0.1", 0), _CallbackHandler)
    server.callback_result = {}
    server.timeout = 1.0
    port = server.server_address[1]
    redirect_uri = f"http://localhost:{port}"
    verifier, challenge = _pkce_pair()
    state = secrets.token_urlsafe(16)
    url = f"{authority}/authorize?" + urllib.parse.urlencode(
        {
            "client_id": CLIENT_ID,
            "response_type": "code",
            "redirect_uri": redirect_uri,
            "response_mode": "query",
            "scope": " ".join(SCOPES),
            "state": state,
            "code_challenge": challenge,
            "code_challenge_method": "S256",
        }
    )
    print(f"\nOpening browser for draft-only Outlook sign-in. If it does not open, paste:\n\n{url}\n", flush=True)
    try:
        webbrowser.open(url)
    except Exception:
        pass
    deadline = time.time() + 240
    try:
        while time.time() < deadline and not server.callback_result:
            server.handle_request()
        got = dict(server.callback_result)
    finally:
        server.server_close()

    got_state = got.get("state")
    if not isinstance(got_state, str) or not secrets.compare_digest(got_state, state):
        raise OutlookDraftError("login_failed", "state mismatch or no callback received")
    if "code" not in got:
        raise OutlookDraftError("login_failed", got.get("error_description") or got.get("error") or "no auth code")
    tokens = post(
        f"{authority}/token",
        {
            "grant_type": "authorization_code",
            "client_id": CLIENT_ID,
            "code": got["code"],
            "redirect_uri": redirect_uri,
            "code_verifier": verifier,
        },
    )
    if "access_token" not in tokens:
        raise OutlookDraftError(
            "login_failed",
            tokens.get("error_description") or tokens.get("error") or "token exchange failed",
        )
    cache.write(tokens)
    print(f"Signed in (draft-only) - token cached at {cache.path}")


def login_device_code(
    cache: TokenCache,
    *,
    tenant: str = DEFAULT_TENANT,
    post=post_form,
    sleep=time.sleep,
) -> None:
    """Headless OAuth 2.0 device code sign-in for remote VMs and terminals without a local browser."""
    authority = _authority(tenant)
    dc = post(
        f"{authority}/devicecode",
        {
            "client_id": CLIENT_ID,
            "scope": " ".join(SCOPES),
        },
    )
    if "device_code" not in dc:
        raise OutlookDraftError(
            "device_code_failed",
            dc.get("error_description") or dc.get("error") or "device code request failed",
        )
    msg = dc.get("message") or (
        f"Open {dc.get('verification_uri', 'https://microsoft.com/devicelogin')} "
        f"and enter code: {dc.get('user_code', '')}"
    )
    print(f"\n{msg}\n", flush=True)

    interval = max(1, int(dc.get("interval", 5)))
    expires_in = max(30, int(dc.get("expires_in", 900)))
    deadline = time.time() + expires_in

    while time.time() < deadline:
        sleep(interval)
        resp = post(
            f"{authority}/token",
            {
                "grant_type": "urn:ietf:params:oauth:grant-type:device_code",
                "client_id": CLIENT_ID,
                "device_code": dc["device_code"],
            },
        )
        if "access_token" in resp:
            cache.write(resp)
            print(f"Signed in (draft-only) - token cached at {cache.path}")
            return
        err = resp.get("error")
        if err == "authorization_pending":
            continue
        if err == "slow_down":
            interval += 5
            continue
        raise OutlookDraftError(
            "login_failed",
            resp.get("error_description") or err or "device code authentication failed",
        )

    raise OutlookDraftError("login_timeout", "device code expired before sign-in completed")


# --------------------------------------------------------------- draft writes


def _validate_subject(subject: object) -> str:
    if not isinstance(subject, str) or not subject.strip():
        raise OutlookDraftError("invalid_subject", "subject must be a non-empty string")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in subject):
        raise OutlookDraftError("invalid_subject", "subject must not contain control characters or newlines")
    return subject.strip()


def _validate_html_body(html_body: object) -> str:
    if not isinstance(html_body, str) or not html_body.strip():
        raise OutlookDraftError("invalid_body", "html_body must be a non-empty string")
    return html_body


def _validate_web_link(web_link: object) -> str:
    if not isinstance(web_link, str) or not web_link.startswith("https://"):
        raise OutlookDraftError("unsafe_web_link", f"Graph response missing safe https:// webLink: {web_link!r}")
    if any(ord(ch) < 32 or ord(ch) == 127 or ch.isspace() for ch in web_link):
        raise OutlookDraftError("unsafe_web_link", "Graph response webLink contains illegal characters")
    parsed = urllib.parse.urlparse(web_link)
    if parsed.scheme != "https" or not parsed.hostname:
        raise OutlookDraftError("unsafe_web_link", f"Graph response returned malformed webLink: {web_link!r}")
    return web_link


def create_draft(
    subject: str,
    html_body: str,
    *,
    to: list[str] | None = None,
    cc: list[str] | None = None,
    tenant: str = DEFAULT_TENANT,
    cache: TokenCache | None = None,
    now=time.time,
    post_form_fn=post_form,
    http_json_fn=http_json,
) -> dict:
    """Create an unsent HTML draft in the user's Outlook Drafts folder via Graph."""
    clean_tenant = _validate_tenant(tenant)
    clean_subject = _validate_subject(subject)
    clean_body = _validate_html_body(html_body)
    to_recipients = validate_recipients(to)
    cc_recipients = validate_recipients(cc)

    tok_cache = cache if cache is not None else TokenCache()
    token = access_token(tok_cache, tenant=clean_tenant, now=now, post=post_form_fn)

    payload: dict = {
        "subject": clean_subject,
        "body": {
            "contentType": "HTML",
            "content": clean_body,
        },
    }
    if to_recipients:
        payload["toRecipients"] = to_recipients
    if cc_recipients:
        payload["ccRecipients"] = cc_recipients

    status, resp = http_json_fn("POST", GRAPH_MESSAGES_URL, token, payload)
    if status >= 400:
        err = (resp.get("error") if isinstance(resp, dict) else None) or {}
        raise OutlookDraftError(
            err.get("code") or f"http_{status}",
            err.get("message") or str(resp)[:200],
        )
    if not isinstance(resp, dict):
        raise OutlookDraftError("invalid_response", "Graph returned non-object response")
    web_link = _validate_web_link(resp.get("webLink"))
    return {
        "id": resp.get("id"),
        "web_link": web_link,
        "subject": resp.get("subject") or clean_subject,
    }


def doctor(
    *,
    tenant: str = DEFAULT_TENANT,
    cache: TokenCache | None = None,
    now=time.time,
    post_form_fn=post_form,
    http_json_fn=http_json,
) -> dict:
    """Check cached token health and Graph Drafts folder reachability."""
    clean_tenant = _validate_tenant(tenant)
    tok_cache = cache if cache is not None else TokenCache()
    cached = tok_cache.read()
    out: dict = {
        "cache": str(tok_cache.path),
        "tenant": clean_tenant,
        "scopes": list(SCOPES),
        "cache_present": cached is not None,
        "has_refresh_token": bool(cached and cached.get("refresh_token")),
        "access_token": "none",
        "auth": "missing",
    }
    if cached is not None:
        left = int(float(cached.get("expires_at", 0)) - now())
        out["access_token"] = f"valid {left}s" if left > 0 else "expired (refreshes on use)"
        try:
            tok = access_token(tok_cache, tenant=clean_tenant, now=now, post=post_form_fn)
            status, body = http_json_fn("GET", f"{GRAPH_DRAFTS_URL}?$select=id,displayName,totalItemCount", tok)
            if status >= 400:
                err = (body.get("error") if isinstance(body, dict) else None) or {}
                out["auth"] = f"fail: {err.get('code') or f'http_{status}'}"
            else:
                out["auth"] = "ok"
                if isinstance(body, dict):
                    out["drafts_folder"] = body.get("displayName")
                    out["drafts_count"] = body.get("totalItemCount")
        except OutlookDraftError as exc:
            out["auth"] = f"fail: {exc.code}"
    return out


# ------------------------------------------------------------------------ CLI


def split_addrs(values: list[str] | None) -> list[str] | None:
    if not values:
        return None
    out: list[str] = []
    for item in values:
        for part in item.split(","):
            out.append(part.strip())
    return out


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(
        prog="outlook_draft.py",
        description="Draft-only Microsoft Graph Outlook helper (Mail.ReadWrite).",
    )
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_login = sub.add_parser("login", help="sign in and cache a draft-only refresh token")
    p_login.add_argument("--tenant", help="Entra tenant domain, UUID, or 'organizations'")
    p_login.add_argument("--ledger", type=Path, help="Optional curated.json ledger for config.outlook.tenant")
    p_login.add_argument(
        "--device-code",
        action="store_true",
        help="use OAuth 2.0 device code flow (for headless Linux VMs)",
    )

    p_doc = sub.add_parser("doctor", help="check cached token and Graph Drafts folder status")
    p_doc.add_argument("--tenant", help="Entra tenant domain, UUID, or 'organizations'")
    p_doc.add_argument("--ledger", type=Path, help="Optional curated.json ledger for config.outlook.tenant")
    p_doc.add_argument("--json", action="store_true", help="machine-readable JSON output")

    p_create = sub.add_parser("create", help="create an unsent HTML draft in Outlook")
    p_create.add_argument("--subject", required=True, help="Email subject line")
    p_create.add_argument("--html-file", type=Path, required=True, help="Path to HTML email body file")
    p_create.add_argument("--to", action="append", help="Recipient email address (repeatable or comma-separated)")
    p_create.add_argument("--cc", action="append", help="CC email address (repeatable or comma-separated)")
    p_create.add_argument("--tenant", help="Entra tenant domain, UUID, or 'organizations'")
    p_create.add_argument("--ledger", type=Path, help="Optional curated.json ledger for config.outlook.tenant")
    p_create.add_argument("--json", action="store_true", help="machine-readable JSON output")

    return ap


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    cache = TokenCache()
    try:
        tenant = resolve_tenant(tenant=args.tenant, ledger_path=args.ledger)
        if args.cmd == "login":
            if args.device_code:
                login_device_code(cache, tenant=tenant)
            else:
                login_pkce(cache, tenant=tenant)
            return 0
        if args.cmd == "doctor":
            data = doctor(tenant=tenant, cache=cache)
        elif args.cmd == "create":
            try:
                html_body = args.html_file.read_text(encoding="utf-8")
            except OSError as exc:
                raise OutlookDraftError("read_failed", f"cannot read {args.html_file}: {exc}") from exc
            data = create_draft(
                args.subject,
                html_body,
                to=split_addrs(args.to),
                cc=split_addrs(args.cc),
                tenant=tenant,
                cache=cache,
            )
        else:
            raise OutlookDraftError("unknown_command", f"unknown command: {args.cmd}")
    except OutlookDraftError as exc:
        if getattr(args, "json", False):
            print(json.dumps({"ok": False, "error": {"code": exc.code, "message": exc.message}}))
        else:
            print(f"outlook_draft: {exc.code}: {exc.message}", file=sys.stderr)
        return 1

    if getattr(args, "json", False):
        print(json.dumps({"ok": True, "data": data}, indent=2))
    else:
        print(json.dumps(data, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())

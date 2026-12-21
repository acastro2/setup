#!/usr/bin/env python3
"""Move a Claude Code session into OpenCode as a resumable OpenCode session.

    cc_restore.py <uuid> [--directory DIR] [--dry-run]

What it does:

1. Finds `~/.claude/projects/**/<uuid>.jsonl` (searches the whole tree by name --
   the dash-encoded directory name is not trustworthy).
2. Reads it and keeps every real user turn and every assistant text reply.
   Dropped: sidechains, thinking, tool calls, tool results, system reminders,
   and harness noise lines.
3. Builds the JSON that `opencode session export` emits (shape verified against
   OpenCode 2.0.24), preserving the original timestamps so the session sorts
   correctly.
4. Runs `opencode session import --directory <the session's own cwd>`.
   Import computes the project itself and creates it when missing, so a Claude
   session that OpenCode has never seen still lands.

Writes, for reference:

    ~/.local/share/opencode/imports/cc-<uuid>-session.json
    ~/.local/share/opencode/imports/cc-<uuid>-transcript.md

Prints the new OpenCode session id. Nothing is deleted or modified in place.
"""

from __future__ import annotations

import argparse
import datetime as dt
import glob
import hashlib
import json
import os
import random
import re
import string
import subprocess
import sys

CLAUDE_ROOT = os.path.expanduser("~/.claude/projects")
IMPORTS_DIR = os.path.expanduser("~/.local/share/opencode/imports")
DEFAULT_PROVIDER = "opencode-go"
DEFAULT_MODEL = "deepseek-v4.1-flash"

# A user line that starts with one of these is harness noise, not a real prompt.
NOISE_PREFIXES = (
    "<",
    "Caveat:",
    "Base directory for this skill",
    "This session is being continued",
    "[Request interrupted",
    "Another Claude session sent",
    "Unknown command:",
)
INLINE_NOISE = re.compile(r"<system-reminder>.*?</system-reminder>", re.S)
# A user line that is nothing but attached-image references (dead /private/tmp paths).
IMAGE_ONLY = re.compile(r"^(?:\[Image[^\]]*\]\s*)+$")


def die(msg: str, code: int = 1) -> None:
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(code)


def find_transcript(uuid: str) -> str:
    """Resolve a Claude Code session id to its .jsonl path."""
    if os.path.isfile(uuid):
        return uuid
    all_files = glob.glob(os.path.join(CLAUDE_ROOT, "**", "*.jsonl"), recursive=True)
    exact = [f for f in all_files if os.path.basename(f) == f"{uuid}.jsonl"]
    if len(exact) == 1:
        return exact[0]
    if len(exact) > 1:
        die("id matches more than one transcript:\n  " + "\n  ".join(exact), 2)
    prefix = [f for f in all_files if os.path.basename(f).startswith(uuid)]
    if not prefix:
        die(f"no Claude Code transcript matches '{uuid}' under {CLAUDE_ROOT}", 2)
    if len(prefix) > 1:
        die(
            "short id matches more than one transcript; give more characters:\n  "
            + "\n  ".join(sorted(prefix)),
            2,
        )
    return prefix[0]


def text_of(content) -> str:
    """Extract text from a Claude Code message content (a string or a block list)."""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for b in content:
            if isinstance(b, dict) and b.get("type") == "text":
                parts.append(b.get("text") or "")
        return "".join(parts)
    return ""


def epoch_ms(iso, fallback: int) -> int:
    if not iso:
        return fallback
    try:
        return int(dt.datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp() * 1000)
    except ValueError:
        return fallback


def parse(path: str) -> dict:
    """Return role-tagged turns plus title, cwd, and drop statistics.

    `turns` is a list of (epoch_ms, role, text) in transcript order.
    """
    turns: list[tuple[int, str, str]] = []
    title = None
    cwd = None
    first_ts = None
    last_ts = None
    dropped = 0
    lines = 0
    users = 0
    assistants = 0
    prev = None

    with open(path, encoding="utf-8", errors="replace") as fh:
        for raw in fh:
            raw = raw.strip()
            if not raw:
                continue
            lines += 1
            try:
                o = json.loads(raw)
            except json.JSONDecodeError:
                continue

            if cwd is None and o.get("cwd"):
                cwd = o["cwd"]
            if o.get("type") == "ai-title" and o.get("aiTitle"):
                title = title or o["aiTitle"]

            ts = o.get("timestamp")
            if ts:
                first_ts = first_ts or ts
                last_ts = ts

            if o.get("isSidechain"):
                continue
            role = o.get("type")
            if role not in ("user", "assistant"):
                continue

            msg = o.get("message") or {}
            txt = text_of(msg.get("content"))
            if role == "user":
                txt = INLINE_NOISE.sub("", txt).strip()
                if not txt or txt.startswith(NOISE_PREFIXES) or IMAGE_ONLY.match(txt):
                    dropped += 1
                    continue
                users += 1
            else:
                txt = txt.strip()
                if not txt:
                    dropped += 1
                    continue
                assistants += 1

            if txt == prev:
                dropped += 1
                continue
            prev = txt
            turns.append((epoch_ms(ts, 0), role, txt))

    return {
        "turns": turns,
        "title": title or (turns[0][2][:60].replace("\n", " ") if turns else "Claude Code import"),
        "cwd": cwd,
        "lines": lines,
        "dropped": dropped,
        "users": users,
        "assistants": assistants,
    }


def new_session_id() -> str:
    """OpenCode-shaped session id: ses_ + 26 url-safe chars."""
    hexpart = "".join(random.choice("0123456789abcdef") for _ in range(12))
    tail = "".join(random.choice(string.ascii_letters + string.digits) for _ in range(14))
    return f"ses_{hexpart}{tail}"


def build_messages(turns: list[tuple[int, str, str]], base: int) -> list[dict]:
    messages = []
    for i, (stamp, role, txt) in enumerate(turns):
        when = stamp or (base + i * 1000)
        mid = f"msg_cc{i:05d}{os.urandom(6).hex()}"
        if role == "user":
            messages.append({"id": mid, "time": {"created": when}, "text": txt, "type": "user"})
        else:
            messages.append(
                {
                    "id": mid,
                    "time": {"created": when, "completed": when + 1},
                    "type": "assistant",
                    "agent": "build",
                    "model": {"providerID": DEFAULT_PROVIDER, "id": DEFAULT_MODEL},
                    "content": [{"type": "text", "text": txt}],
                    "cost": 0,
                    "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}},
                }
            )
    return messages


def main() -> None:
    ap = argparse.ArgumentParser(description="Move a Claude Code session into OpenCode.")
    ap.add_argument("uuid", help="Claude Code session id (full, or an unambiguous prefix)")
    ap.add_argument("--directory", help="Override the target directory (default: the session's own cwd)")
    ap.add_argument("--dry-run", action="store_true", help="Write the JSON but do not import")
    args = ap.parse_args()

    path = find_transcript(args.uuid)
    cc_uuid = os.path.basename(path)[: -len(".jsonl")]
    data = parse(path)
    turns = data["turns"]

    if not turns:
        die("no usable turns found in the transcript (everything was filtered out)", 2)

    cwd = args.directory or data["cwd"]
    if not cwd:
        die("the transcript has no .cwd; pass --directory", 2)
    if not os.path.isdir(cwd):
        die(f"target directory does not exist: {cwd}")

    base = turns[0][0] or int(dt.datetime.now().timestamp() * 1000)
    last = turns[-1][0] or base + len(turns) * 1000
    messages = build_messages(turns, base)
    title = f"{data['title']} (CC {cc_uuid[:8]})"

    export = {
        "info": {
            "id": new_session_id(),
            "projectID": hashlib.sha1(cwd.encode()).hexdigest(),  # import recomputes this from --directory
            "agent": "build",
            "model": {"providerID": DEFAULT_PROVIDER, "id": DEFAULT_MODEL},
            "cost": 0,
            "tokens": {"input": 0, "output": 0, "reasoning": 0, "cache": {"read": 0, "write": 0}},
            "time": {"created": base, "updated": last},
            "title": title,
            "location": {"directory": cwd},
        },
        "messages": messages,
    }

    os.makedirs(IMPORTS_DIR, exist_ok=True)
    json_path = os.path.join(IMPORTS_DIR, f"cc-{cc_uuid}-session.json")
    md_path = os.path.join(IMPORTS_DIR, f"cc-{cc_uuid}-transcript.md")
    with open(json_path, "w", encoding="utf-8") as fh:
        json.dump(export, fh, indent=1)
    with open(md_path, "w", encoding="utf-8") as fh:
        fh.write(f"# {title}\n\n")
        fh.write(f"Claude Code session `{cc_uuid}` · source `{path}` · cwd `{cwd}`\n\n")
        for stamp, role, txt in turns:
            when = dt.datetime.fromtimestamp(stamp / 1000, dt.timezone.utc).isoformat() if stamp else "?"
            fh.write(f"## {'USER' if role == 'user' else 'ASSISTANT'} — {when}\n\n{txt}\n\n")

    subagents = glob.glob(
        os.path.join(os.path.dirname(path), cc_uuid, "subagents", "**", "*.jsonl"), recursive=True
    )

    print(f"claude transcript : {path}")
    print(f"claude id         : {cc_uuid}")
    print(f"title             : {title}")
    print(f"directory         : {cwd}")
    print(f"turns imported    : {len(messages)}  (user {data['users']}, assistant {data['assistants']})")
    print(f"lines dropped     : {data['dropped']} of {data['lines']} (tools, results, thinking, noise)")
    if subagents:
        print(f"subagent files    : {len(subagents)} NOT imported (delegated work lives there if needed)")
    print(f"json              : {json_path}")
    print(f"transcript        : {md_path}")

    if args.dry_run:
        print("\ndry run: not imported.")
        return

    proc = subprocess.run(
        ["opencode", "session", "import", "--directory", cwd, json_path],
        capture_output=True,
        text=True,
    )
    out = (proc.stdout or "") + (proc.stderr or "")
    match = re.search(r"Imported session:\s*(\S+)", out)
    if proc.returncode != 0 or not match:
        print("\nimport failed:\n" + out.strip(), file=sys.stderr)
        sys.exit(1)
    imported = match.group(1)
    print(f"\nimported session  : {imported}")
    print(f"open it           : opencode --session {imported}\n")
    print("Agent turns are reconstructed text, so they read as history. Continue from there.")


if __name__ == "__main__":
    main()

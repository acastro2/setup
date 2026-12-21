#!/usr/bin/env python3
"""Stop and SessionStart hook: name this pane's Rex tab after the session.

Why: a Rex sidebar of "Window 1a2b3c4d" tells you nothing when you come back to
six panes. Claude Code writes a session title into the transcript as an ai-title
record. This hook copies that title into the Rex tab (a Rex "window") label,
short and hyphenated, so the tab says what the pane is working on.

Rules, deliberately the same as the OpenCode plugin
(~/.config/opencode/rex-opencode-tab-label) that does this job there, and the
same state file, so a pane keeps working when you switch agents:
- The title comes from the last ai-title record in the transcript. No ai-title
  record yet means the session has no name yet, so the label is left alone.
- A label the user typed is never overwritten. Only a blank label, a Rex
  default ("Window 1a2b3c4d"), or the label last written here is fair game.
- The label is at most 3 words and 30 characters: lowercase, hyphens, accents
  stripped.
- A subagent turn never renames the tab; the tab describes the whole session.
- Under Herdr (HERDR_ENV=1) the herdr-tab-label hook owns the job.
- A background session (`claude --bg`, then `claude attach <id>`) runs with the
  REX_BLOCK of the pane that started the daemon, which is often gone. When a
  `claude attach <id>` process for this session exists, its pane wins.

Uses the rex CLI, the supported interface. Silence is the contract: no stdout,
exit 0, so a Stop hook can never block a turn or show up in the transcript.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import unicodedata

MAX_WORDS = 3
MAX_LABEL_CHARS = 30
REX_TIMEOUT_S = 3
STATE_DIR = os.path.expanduser("~/.cache/rex/tab-label")
DEFAULT_LABELS = re.compile(r"^Window [0-9a-f]{8}$")
SEPARATORS = re.compile(r"[^0-9a-zA-Z]+")

block_id = os.environ.get("REX_BLOCK")
ATTACH_CMD = re.compile(r"^\s*(\d+)\s+\S*claude\s+attach\s+(\S+)\s*$")
ENV_BLOCK = re.compile(r"(?:^|\s)REX_BLOCK=(\S+)")


def ps(args):
    try:
        result = subprocess.run(["ps", *args], capture_output=True, text=True, timeout=REX_TIMEOUT_S)
    except Exception:
        return ""
    return result.stdout if result.returncode == 0 else ""


def attach_block(session_id):
    """REX_BLOCK of a `claude attach <id>` process showing this session, or None."""
    if not isinstance(session_id, str) or len(session_id) < 8:
        return None
    for line in ps(["-axww", "-o", "pid=,command="]).splitlines():
        match = ATTACH_CMD.match(line)
        if not match:
            continue
        target = match.group(2)
        if len(target) < 8 or not session_id.startswith(target):
            continue
        found = ENV_BLOCK.search(ps(["eww", "-p", match.group(1), "-o", "command="]))
        if found:
            return found.group(1)
    return None


def rex_bin():
    bin_dir = os.environ.get("REX_BIN_DIR")
    if bin_dir:
        candidate = os.path.join(bin_dir, "rex")
        if os.access(candidate, os.X_OK):
            return candidate
    return shutil.which("rex")


def rex(args, want_json=True):
    """Run one rex command; parsed JSON (or True) on success, None on failure."""
    binary = rex_bin()
    if not binary:
        return None
    try:
        result = subprocess.run(
            [binary, "--autostart=false", *args],
            capture_output=True,
            text=True,
            timeout=REX_TIMEOUT_S,
        )
    except Exception:
        return None
    if result.returncode != 0:
        return None
    if not want_json:
        return True
    try:
        return json.loads(result.stdout)
    except ValueError:
        return None


def state_path():
    return os.path.join(STATE_DIR, re.sub(r"[^A-Za-z0-9_-]", "_", block_id) + ".json")


def recorded_label(window_id):
    """The label last written for this pane, if it is still the same window."""
    try:
        with open(state_path(), encoding="utf-8") as handle:
            record = json.load(handle)
    except Exception:
        return None
    if record.get("windowID") != window_id:
        return None
    label = record.get("label")
    return label if isinstance(label, str) else None


def record_label(window_id, label):
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(state_path(), "w", encoding="utf-8") as handle:
            json.dump({"windowID": window_id, "label": label}, handle)
    except Exception:
        pass


def last_ai_title(transcript_path):
    """The most recent ai-title record in the transcript, or None."""
    if not transcript_path or not os.path.isfile(transcript_path):
        return None
    latest = None
    try:
        with open(transcript_path, encoding="utf-8", errors="replace") as handle:
            for line in handle:
                if '"ai-title"' not in line:
                    continue
                try:
                    entry = json.loads(line)
                except ValueError:
                    continue
                if entry.get("type") != "ai-title":
                    continue
                value = entry.get("aiTitle")
                if isinstance(value, str) and value.strip():
                    latest = value
    except OSError:
        return None
    return latest


def normalise(value):
    return re.sub(r"\s+", " ", value or "").strip()


def short_label(title):
    """'Helm_release in Terraform vs OpenTofu' -> 'helm-release-in'."""
    text = normalise(title)
    if not text:
        return None
    text = unicodedata.normalize("NFKD", text)
    text = "".join(char for char in text if not unicodedata.combining(char))
    words = [word for word in SEPARATORS.split(text.lower()) if word][:MAX_WORDS]
    if not words:
        return None
    while len(words) > 1 and len("-".join(words)) > MAX_LABEL_CHARS:
        words.pop()
    return "-".join(words)[:MAX_LABEL_CHARS]


def is_user_label(current, recorded):
    """False only when the tab label is fair game for this hook."""
    if current == "":
        return False
    if DEFAULT_LABELS.match(current):
        return False
    return not (recorded is not None and current == recorded)


def main():
    global block_id
    try:
        hook_input = json.load(sys.stdin)
    except Exception:
        return 0
    if not isinstance(hook_input, dict):
        return 0
    if hook_input.get("agent_id"):
        return 0
    if os.environ.get("HERDR_ENV") == "1":
        return 0
    block_id = attach_block(hook_input.get("session_id")) or block_id
    if not block_id:
        return 0

    label = short_label(last_ai_title(hook_input.get("transcript_path")))
    if not label:
        return 0

    block = rex(["block", "inspect", block_id, "--json"]) or {}
    window_id = (block.get("block") or {}).get("window_id")
    if not isinstance(window_id, str) or not window_id:
        return 0

    window = rex(["window", "inspect", window_id, "--json"]) or {}
    current = window.get("label")
    if not isinstance(current, str):
        return 0
    if current == label:
        record_label(window_id, label)
        return 0
    if is_user_label(current, recorded_label(window_id)):
        return 0

    if rex(["window", "rename", window_id, label], want_json=False):
        record_label(window_id, label)
    return 0


if __name__ == "__main__":
    sys.exit(main())

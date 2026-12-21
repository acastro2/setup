#!/usr/bin/env python3
"""Stop and SessionStart hook: name this pane's herdr tab after the session.

Why: a herdr tab bar of "1 2 3" tells you nothing when you come back to six
panes. Claude Code already writes a session title into the transcript as an
ai-title record, and that is the text it puts in the terminal title. This hook
copies that title into the tab label, short and hyphenated, so the tab says what
the pane is working on.

Rules, deliberately the same as the OpenCode plugin that does this job there:
- The title comes from the last ai-title record in the transcript. No ai-title
  record yet means the session has no name yet, so the label is left alone.
- A label the user typed is never overwritten. Only a blank label, a herdr
  numeric default, or the label this hook last wrote is fair game.
- The label is at most 3 words and 30 characters: lowercase, hyphens, accents
  stripped.
- A subagent turn never renames the tab; the tab describes the whole session.

Silence is the contract: no stdout, exit 0, so a Stop hook can never block a
turn or show up in the transcript.
"""
import json
import os
import re
import socket
import sys
import unicodedata

MAX_WORDS = 3
MAX_LABEL_CHARS = 30
SOCKET_TIMEOUT_S = 0.5
STATE_DIR = os.path.expanduser("~/.cache/herdr/tab-label")
DEFAULT_LABELS = re.compile(r"^\d+$")
SEPARATORS = re.compile(r"[^0-9a-zA-Z]+")

pane_id = os.environ.get("HERDR_PANE_ID")
socket_path = os.environ.get("HERDR_SOCKET_PATH")


def rpc(method, params):
    """One newline-delimited JSON call to the herdr socket; None on any failure."""
    if not socket_path:
        return None
    request = {"id": f"herdr:claude-tab-label:{os.getpid()}:{method}", "method": method, "params": params}
    try:
        client = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    except OSError:
        return None
    try:
        client.settimeout(SOCKET_TIMEOUT_S)
        client.connect(socket_path)
        client.sendall((json.dumps(request) + "\n").encode())
        chunks = []
        while True:
            chunk = client.recv(4096)
            if not chunk:
                break
            chunks.append(chunk)
            if b"\n" in chunk:
                break
        return json.loads(b"".join(chunks).decode("utf-8", "replace").strip())
    except Exception:
        return None
    finally:
        try:
            client.close()
        except Exception:
            pass


def state_path():
    return os.path.join(STATE_DIR, pane_id.replace(":", "_") + ".json")


def recorded_label(tab_id):
    """The label this hook last wrote for this pane, if it is still the same tab."""
    try:
        with open(state_path(), encoding="utf-8") as handle:
            record = json.load(handle)
    except Exception:
        return None
    if record.get("tabID") != tab_id:
        return None
    label = record.get("label")
    return label if isinstance(label, str) else None


def record_label(tab_id, label):
    try:
        os.makedirs(STATE_DIR, exist_ok=True)
        with open(state_path(), "w", encoding="utf-8") as handle:
            json.dump({"tabID": tab_id, "label": label}, handle)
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
    # The cap is on the finished label, so drop whole trailing words first.
    while len(words) > 1 and len("-".join(words)) > MAX_LABEL_CHARS:
        words.pop()
    return "-".join(words)[:MAX_LABEL_CHARS]


def is_user_label(current, recorded, title):
    """False only when the tab label is fair game for this hook."""
    if current == "":
        return False
    if DEFAULT_LABELS.match(current):
        return False
    if recorded is not None and current == recorded:
        return False
    # Labels from an older build carried the raw title; let those heal.
    return current != normalise(title)


def main():
    try:
        hook_input = json.load(sys.stdin)
    except Exception:
        return 0
    if not isinstance(hook_input, dict):
        return 0
    if hook_input.get("agent_id"):
        return 0
    if os.environ.get("HERDR_ENV") != "1" or not pane_id or not socket_path:
        return 0

    title = last_ai_title(hook_input.get("transcript_path"))
    label = short_label(title) if title else None
    if not label:
        return 0

    pane = rpc("pane.get", {"pane_id": pane_id}) or {}
    tab_id = ((pane.get("result") or {}).get("pane") or {}).get("tab_id")
    if not isinstance(tab_id, str) or not tab_id:
        return 0

    tab = rpc("tab.get", {"tab_id": tab_id}) or {}
    current = ((tab.get("result") or {}).get("tab") or {}).get("label")
    if not isinstance(current, str):
        return 0
    if current == label:
        return 0
    if is_user_label(current, recorded_label(tab_id), title):
        return 0

    renamed = rpc("tab.rename", {"tab_id": tab_id, "label": label}) or {}
    if (renamed.get("result") or {}).get("tab"):
        record_label(tab_id, label)
    return 0


if __name__ == "__main__":
    sys.exit(main())

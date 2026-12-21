#!/usr/bin/env python3
"""Stop hook: block a reply that pastes raw mermaid source in a plain code fence.

Why: the terminal cannot draw mermaid, so a raw `graph TD` fence shows up as
source text. CLAUDE.md says to render diagrams with
~/.claude/scripts/mermaid-art/render.mjs and paste the art. A prose rule was
skipped, so this hook enforces it.

Fences tagged ```mermaid are allowed: they are real source (for files, or when
the user asks for the source).
"""
import json
import re
import sys

DIAGRAM_START = re.compile(
    r"^\s*(graph|flowchart)\s+(TD|TB|BT|LR|RL)\b"
    r"|^\s*(sequenceDiagram|stateDiagram(-v2)?|classDiagram|erDiagram)\b"
)
FENCE = re.compile(r"^```([^\n`]*)\n(.*?)^```", re.S | re.M)


def last_turn_text(transcript_path):
    """Assistant text written since the last real user prompt."""
    texts = []
    with open(transcript_path, encoding="utf-8") as f:
        for line in f:
            try:
                entry = json.loads(line)
            except ValueError:
                continue
            msg = entry.get("message") or {}
            content = msg.get("content")
            if entry.get("type") == "user":
                # A real prompt, not a tool result, starts a new turn.
                if isinstance(content, str) or (
                    isinstance(content, list)
                    and any(c.get("type") == "text" for c in content if isinstance(c, dict))
                ):
                    texts = []
            elif entry.get("type") == "assistant" and isinstance(content, list):
                texts += [c.get("text", "") for c in content if isinstance(c, dict) and c.get("type") == "text"]
    return "\n".join(texts)


def main():
    data = json.load(sys.stdin)
    if data.get("stop_hook_active"):
        return 0  # already blocked once this turn; do not loop
    text = data.get("last_assistant_message")
    if not text and data.get("transcript_path"):
        text = last_turn_text(data["transcript_path"])
    if not text:
        return 0

    for lang, body in FENCE.findall(text):
        if lang.strip().lower() == "mermaid":
            continue
        first = next((l for l in body.splitlines() if l.strip()), "")
        if DIAGRAM_START.match(first):
            print(json.dumps({
                "decision": "block",
                "reason": (
                    "Your reply pastes raw mermaid source in a plain code fence. "
                    "The terminal cannot draw it. Render it with "
                    "`node ~/.claude/scripts/mermaid-art/render.mjs` (diagram on stdin) "
                    "and replace the fence with the Unicode art. On a non-zero exit, "
                    "use a ```mermaid fence and say why it did not render."
                ),
            }))
            return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())

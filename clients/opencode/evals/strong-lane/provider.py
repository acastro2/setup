"""promptfoo provider: one `opencode run` per call, in an empty temp dir.

The answer's real model is read back from the session row, so a silent
fallback to another model fails the call instead of polluting the scores.
"""

import json
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path

DB = Path.home() / ".local/share/opencode/opencode.db"
TIMEOUT_S = 900


def session_model(session_id):
    with sqlite3.connect(f"file:{DB}?mode=ro", uri=True) as db:
        row = db.execute("select model from session_v2 where id = ?", (session_id,)).fetchone()
    return json.loads(row[0]) if row else None


def call_api(prompt, options, context):
    model = options["config"]["model"]
    started = time.monotonic()
    with tempfile.TemporaryDirectory(prefix="strong-lane-") as cwd:
        try:
            proc = subprocess.run(
                ["opencode", "run", "-m", model, "--format", "json", prompt],
                cwd=cwd, capture_output=True, text=True, timeout=TIMEOUT_S,
            )
        except subprocess.TimeoutExpired:
            return {"error": f"timeout after {TIMEOUT_S}s"}
    latency_ms = int((time.monotonic() - started) * 1000)

    texts, cost, tokens, session_id, tool_calls = [], 0.0, {"input": 0, "output": 0, "reasoning": 0}, None, 0
    for line in proc.stdout.splitlines():
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        session_id = session_id or event.get("sessionID")
        part = event.get("part", {})
        if event.get("type") == "text":
            texts.append(part.get("text", ""))
        elif event.get("type") not in ("step_start", "step_finish", "reasoning"):
            tool_calls += 1
        if event.get("type") == "step_finish":
            cost += part.get("cost") or 0
            for key in tokens:
                tokens[key] += (part.get("tokens") or {}).get(key) or 0

    if not session_id:
        return {"error": f"no session (exit {proc.returncode}): {proc.stderr[-500:]}"}
    ran = session_model(session_id)
    expected_provider, rest = model.split("/", 1)
    expected_id, _, expected_variant = rest.partition("#")
    if (not ran or ran.get("providerID") != expected_provider or ran.get("id") != expected_id
            or (expected_variant and ran.get("variant") != expected_variant)):
        return {"error": f"model mismatch: asked {model}, session {session_id} ran {ran}"}

    return {
        "output": "\n".join(texts),
        "cost": cost,
        "latencyMs": latency_ms,
        "tokenUsage": {
            "prompt": tokens["input"],
            "completion": tokens["output"] + tokens["reasoning"],
            "total": sum(tokens.values()),
        },
        "metadata": {"sessionID": session_id, "toolCalls": tool_calls},
    }

#!/usr/bin/env python3
"""Claude Code status line: model, git branch, context used.

Claude Code sends session JSON on stdin and shows the printed line.
"""
import json
import subprocess
import sys


def git_branch(cwd):
    try:
        out = subprocess.run(
            ["git", "-C", cwd, "branch", "--show-current"],
            capture_output=True,
            text=True,
            timeout=2,
        )
    except (OSError, subprocess.TimeoutExpired):
        return ""
    return out.stdout.strip() if out.returncode == 0 else ""


def render(data):
    model = (data.get("model") or {}).get("display_name") or "model ?"
    cwd = (data.get("workspace") or {}).get("current_dir") or data.get("cwd") or "."
    used = (data.get("context_window") or {}).get("used_percentage")

    parts = [f"[{model}]"]
    branch = git_branch(cwd)
    if branch:
        parts.append(branch)
    parts.append(f"{round(used)}% context" if used is not None else "context ?")
    return " | ".join(parts)


if __name__ == "__main__":
    try:
        print(render(json.load(sys.stdin)))
    except json.JSONDecodeError:
        pass

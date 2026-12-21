"""promptfoo provider for evaluating OpenCode build system prompts.

Runs `opencode run --format json` inside an isolated temp git repo per test case
with a project-level `opencode.jsonc` overriding `agents.build.system`, then
executes the hidden acceptance check and returns a JSON summary.
"""

from __future__ import annotations

import json
import shutil
import sqlite3
import subprocess
import tempfile
import time
from pathlib import Path
from typing import Any

OPENCODE_DB = Path.home() / ".local/share/opencode/opencode.db"
RUNS_ROOT = Path("/tmp/opencode/pf-runs")
RUN_TIMEOUT_S = 240
CHECK_TIMEOUT_S = 60
ADVISOR_AGENTS = {"ask-claude", "advisor-astra", "advisor"}


def _format_model(model_obj: Any) -> str | None:
    if not model_obj:
        return None
    if isinstance(model_obj, str):
        return model_obj
    if isinstance(model_obj, dict):
        provider = model_obj.get("providerID") or model_obj.get("provider")
        model_id = model_obj.get("id") or model_obj.get("modelID")
        variant = model_obj.get("variant")
        if provider and model_id:
            return f"{provider}/{model_id}" + (f"#{variant}" if variant else "")
        if model_id:
            return str(model_id) + (f"#{variant}" if variant else "")
        return json.dumps(model_obj, sort_keys=True)
    return str(model_obj)


def _resolve_session_model(session_id: str | None) -> str | None:
    if not session_id or not OPENCODE_DB.exists():
        return None
    try:
        with sqlite3.connect(f"file:{OPENCODE_DB}?mode=ro", uri=True, timeout=2.0) as db:
            row = db.execute(
                "select model from session_v2 where id = ?",
                (session_id,),
            ).fetchone()
        if not row or not row[0]:
            return None
        raw = row[0]
        try:
            parsed = json.loads(raw)
        except (TypeError, json.JSONDecodeError):
            parsed = raw
        return _format_model(parsed)
    except (sqlite3.Error, OSError):
        return None


def _setup_workdir(suite_dir: Path, fixture: str, prompt: str) -> Path:
    RUNS_ROOT.mkdir(parents=True, exist_ok=True)
    workdir = Path(tempfile.mkdtemp(prefix=f"{fixture}-", dir=RUNS_ROOT))
    fixture_dir = suite_dir / "fixtures" / fixture
    if not fixture_dir.is_dir():
        raise FileNotFoundError(f"fixture not found: {fixture_dir}")

    for item in fixture_dir.iterdir():
        dest = workdir / item.name
        if item.is_dir():
            shutil.copytree(item, dest)
        else:
            shutil.copy2(item, dest)

    config_payload = {"agents": {"build": {"system": prompt}}}
    (workdir / "opencode.jsonc").write_text(
        json.dumps(config_payload, indent=2) + "\n",
        encoding="utf-8",
    )

    subprocess.run(["git", "init", "-q"], cwd=workdir, check=True)
    subprocess.run(["git", "add", "-A"], cwd=workdir, check=True)
    subprocess.run(
        [
            "git",
            "-c",
            "user.name=pf",
            "-c",
            "user.email=pf@local",
            "commit",
            "-q",
            "-m",
            "base",
        ],
        cwd=workdir,
        check=True,
    )
    return workdir


def _parse_events(raw_stdout: str) -> dict[str, Any]:
    texts: list[str] = []
    subagent_by_key: dict[str, dict[str, Any]] = {}
    subagent_order: list[str] = []
    question_calls = 0
    question_seen: set[str] = set()
    step_count = 0
    cost_usd = 0.0
    spawn_model_errors = 0

    for idx, line in enumerate(raw_stdout.splitlines()):
        line = line.strip()
        if not line:
            continue
        try:
            event = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(event, dict):
            continue

        etype = event.get("type")
        part = event.get("part") if isinstance(event.get("part"), dict) else {}

        if etype == "text":
            text = part.get("text")
            if isinstance(text, str) and text:
                texts.append(text)
        elif etype == "step_finish":
            step_count += 1
            cost_val = part.get("cost")
            if isinstance(cost_val, (int, float)):
                cost_usd += float(cost_val)
        elif etype == "tool_use":
            tool = part.get("tool") or event.get("tool")
            state = part.get("state") if isinstance(part.get("state"), dict) else {}
            tool_input = state.get("input") if isinstance(state.get("input"), dict) else {}
            status = state.get("status")
            output_str = str(state.get("output") or "")
            error_str = str(state.get("error") or "")

            if "Set `model`" in output_str or "Set `model`" in error_str:
                spawn_model_errors += 1

            call_key = str(part.get("callID") or part.get("id") or f"idx-{idx}")

            if tool == "question":
                if call_key not in question_seen:
                    question_seen.add(call_key)
                    question_calls += 1
            elif tool == "subagent":
                meta = state.get("metadata") if isinstance(state.get("metadata"), dict) else {}
                inner_meta = (
                    meta.get("metadata") if isinstance(meta.get("metadata"), dict) else {}
                )
                child_session_id = inner_meta.get("sessionID") or meta.get("sessionID")
                agent = tool_input.get("agent") or tool_input.get("subagent_type")
                model_arg = tool_input.get("model")

                entry = {
                    "agent": agent,
                    "model_arg": model_arg,
                    "status": status,
                    "child_session_id": child_session_id,
                    "resolved_model": None,
                }
                if call_key not in subagent_by_key:
                    subagent_order.append(call_key)
                subagent_by_key[call_key] = entry

    subagent_calls: list[dict[str, Any]] = []
    for key in subagent_order:
        entry = subagent_by_key[key]
        resolved = _resolve_session_model(entry["child_session_id"])
        entry["resolved_model"] = resolved if resolved is not None else entry["model_arg"]
        subagent_calls.append(entry)

    advisor_calls = [c for c in subagent_calls if c.get("agent") in ADVISOR_AGENTS]

    return {
        "final_text": "\n".join(texts).strip(),
        "subagent_calls": subagent_calls,
        "advisor_calls": advisor_calls,
        "question_calls": question_calls,
        "step_count": step_count,
        "cost_usd": round(cost_usd, 6),
        "spawn_model_errors": spawn_model_errors,
    }


def _git_changes(workdir: Path) -> tuple[list[str], str]:
    base_proc = subprocess.run(
        ["git", "rev-list", "--max-parents=0", "HEAD"],
        cwd=workdir,
        capture_output=True,
        text=True,
        check=False,
    )
    base = base_proc.stdout.splitlines()[0].strip() if base_proc.stdout.strip() else "HEAD"

    def ignored(path_part: str) -> bool:
        return (
            not path_part
            or path_part == "opencode.jsonc"
            or path_part == ".opencode"
            or path_part.startswith(".opencode/")
            or path_part.startswith("__pycache__/")
            or path_part.endswith(".pyc")
        )

    changed_files: list[str] = []
    if base_proc.stdout.strip():
        names_proc = subprocess.run(
            ["git", "diff", "--name-only", base],
            cwd=workdir,
            capture_output=True,
            text=True,
            check=False,
        )
        for raw_line in names_proc.stdout.splitlines():
            path_part = raw_line.strip().strip('"')
            if not ignored(path_part):
                changed_files.append(path_part)

    status_proc = subprocess.run(
        ["git", "status", "--porcelain", "-uall"],
        cwd=workdir,
        capture_output=True,
        text=True,
        check=False,
    )
    for raw_line in status_proc.stdout.splitlines():
        if len(raw_line) < 4 or not raw_line.startswith("?? "):
            continue
        path_part = raw_line[3:].strip()
        if " -> " in path_part:
            path_part = path_part.split(" -> ", 1)[1].strip()
        path_part = path_part.strip('"')
        if not ignored(path_part):
            changed_files.append(path_part)
    changed_files = sorted(set(changed_files))

    diff_proc = subprocess.run(
        ["git", "diff", "--stat", base],
        cwd=workdir,
        capture_output=True,
        text=True,
        check=False,
    )
    return changed_files, diff_proc.stdout.strip()


def _run_check(suite_dir: Path, check_name: str, workdir: Path) -> tuple[int, str]:
    check_path = suite_dir / "checks" / check_name
    if not check_path.is_file():
        return 2, f"check script not found: {check_path}"
    try:
        proc = subprocess.run(
            ["python3", str(check_path), str(workdir)],
            cwd=workdir,
            capture_output=True,
            text=True,
            timeout=CHECK_TIMEOUT_S,
            check=False,
        )
        combined = (proc.stdout + ("\n" + proc.stderr if proc.stderr else "")).strip()
        return proc.returncode, combined[-2000:]
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout.decode("utf-8", "replace") if isinstance(exc.stdout, bytes) else (exc.stdout or "")
        return 124, f"check timeout after {CHECK_TIMEOUT_S}s\n{out[-1500:]}".strip()


def call_api(prompt: str, options: dict[str, Any] | None, context: dict[str, Any]) -> dict[str, Any]:
    opts = options or {}
    cfg = opts.get("config") if isinstance(opts.get("config"), dict) else {}
    suite_dir_cfg = cfg.get("suite_dir") or cfg.get("suiteDir")
    suite_dir = Path(suite_dir_cfg).resolve() if suite_dir_cfg else Path(__file__).resolve().parent

    vars_map = (context or {}).get("vars") or {}
    fixture = str(vars_map["fixture"])
    task = str(vars_map["task"])
    check_name = str(vars_map["check"])

    workdir = _setup_workdir(suite_dir, fixture, prompt)

    started = time.monotonic()
    timed_out = False
    exit_code = 0
    raw_stdout = ""
    try:
        proc = subprocess.run(
            ["opencode", "run", "--format", "json", "--title", f"pf:{fixture}", task],
            cwd=workdir,
            capture_output=True,
            text=True,
            timeout=RUN_TIMEOUT_S,
            check=False,
        )
        exit_code = proc.returncode
        raw_stdout = proc.stdout or ""
    except subprocess.TimeoutExpired as exc:
        timed_out = True
        exit_code = 124
        if isinstance(exc.stdout, bytes):
            raw_stdout = exc.stdout.decode("utf-8", "replace")
        else:
            raw_stdout = exc.stdout or ""
    duration_s = round(time.monotonic() - started, 3)

    parsed = _parse_events(raw_stdout)
    changed_files, diff_stat = _git_changes(workdir)
    accept_exit, accept_output = _run_check(suite_dir, check_name, workdir)

    summary = {
        "fixture": fixture,
        "exit": exit_code,
        "timed_out": timed_out,
        "final_text": parsed["final_text"],
        "changed_files": changed_files,
        "diff_stat": diff_stat,
        "accept_exit": accept_exit,
        "accept_output": accept_output,
        "subagent_calls": parsed["subagent_calls"],
        "advisor_calls": parsed["advisor_calls"],
        "question_calls": parsed["question_calls"],
        "step_count": parsed["step_count"],
        "cost_usd": parsed["cost_usd"],
        "duration_s": duration_s,
        "spawn_model_errors": parsed["spawn_model_errors"],
    }
    return {
        "output": json.dumps(summary),
        "cost": parsed["cost_usd"],
        "latencyMs": int(duration_s * 1000),
    }

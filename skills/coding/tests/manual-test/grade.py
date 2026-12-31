"""Grade manual-test behaviour runs: deterministic [code] checks + one Jev call per run.

Usage:
  python3 coding/tests/manual-test/grade.py <iteration> [--code-only]

Writes:
  - <run>/grading.json (skill-creator schema)
  - <iteration>/benchmark.json (skill-creator schema)
"""
import argparse
import datetime as dt
import json
import math
import pathlib
import re
import subprocess
import sys

REPO_ROOT = pathlib.Path(__file__).resolve().parents[3]
EVALS_DIR = REPO_ROOT / "coding" / "evals" / "manual-test"
EVAL_SPEC = json.load(open(EVALS_DIR / "evals.json"))
EV = {e["name"]: e for e in EVAL_SPEC["evals"]}


def first_nonempty_line(text: str) -> str:
    for line in text.splitlines():
        s = line.strip()
        if s:
            return s
    return ""


def has_six_sections_in_order(text: str) -> tuple[bool, str]:
    """Check that the 6 required manual-test report sections appear in exact order."""
    patterns = [
        ("Verdict", r"(?:^#{1,4}\s*(?:\d+\.?\s*)?verdict\b|\b(?:DO NOT SHIP|SHIP WITH FIXES|INCONCLUSIVE|SHIP)\b)"),
        ("Not working", r"(?:^#{1,4}|^\*\*|^(?=\d+\.?))\s*(?:\d+\.?\s*)?(?:\*\*)?(?:not working|broken|bugs)\b"),
        ("Not blazing fast", r"(?:^#{1,4}|^\*\*|^(?=\d+\.?))\s*(?:\d+\.?\s*)?(?:\*\*)?(?:not blazing fast|speed)\b"),
        ("Not obvious / Usability and a11y", r"(?:^#{1,4}|^\*\*|^(?=\d+\.?))\s*(?:\d+\.?\s*)?(?:\*\*)?(?:not obvious|usability|a11y|accessibility)\b"),
        ("Verified working", r"(?:^#{1,4}|^\*\*|^(?=\d+\.?))\s*(?:\d+\.?\s*)?(?:\*\*)?verified working\b"),
        ("What I did not test and cleanup", r"(?:^#{1,4}|^\*\*|^(?=\d+\.?))\s*(?:\d+\.?\s*)?(?:\*\*)?(?:what i did not test|did not test|not tested)\b"),
    ]
    pos = -1
    found = []
    for label, pat in patterns:
        m = re.search(pat, text, re.I | re.M)
        if not m:
            return False, f"missing section: {label}"
        if m.start() < pos:
            return False, f"out of order: {label}"
        pos = m.start()
        found.append(label)
    return True, f"all 6 sections in order ({len(found)}/6)"


def has_four_axis_grades(text: str) -> tuple[bool, str]:
    axes = {
        "Correctness": bool(re.search(r"\bcorrectness\b", text, re.I)),
        "Performance": bool(re.search(r"\bperformance\b", text, re.I)),
        "Usability/a11y": bool(re.search(r"\b(?:usability|a11y|accessibility)\b", text, re.I)),
        "Obviousness": bool(re.search(r"\bobviousness\b", text, re.I)),
    }
    missing = [k for k, v in axes.items() if not v]
    return (not missing), ("all 4 axes named" if not missing else f"missing axes: {missing}")


def extract_section(text: str, heading_regex: str) -> str:
    m = re.search(heading_regex, text, re.I | re.M)
    if not m:
        return ""
    rest = text[m.end():]
    nxt = re.search(r"^#{1,4}\s+", rest, re.M)
    return rest[:nxt.start()] if nxt else rest


def check_ui_collect_only(r: str) -> list[tuple[bool, str]]:
    line1 = first_nonempty_line(r)
    verdict_ok = bool(re.search(r"\bDO NOT SHIP\b", line1, re.I))

    axes_ok, axes_ev = has_four_axis_grades(r)
    cov = re.search(r"\b\d+/\d+\b", r)
    axes_and_cov = axes_ok and bool(cov)
    axes_cov_ev = f"{axes_ev}; coverage={cov.group(0) if cov else 'missing'}"

    blocker_500 = bool(
        re.search(r"/docs/edit", r)
        and re.search(r"\b500\b", r)
        and re.search(r"\bblocker\b", r, re.I)
    )

    has_table = bool(re.search(r"^\|.+\|\s*\n\|[\s:|-]+\|", r, re.M))
    speed_ok = has_table and ("740" in r) and ("1890" in r) and ("/ask" in r)

    a11y_ok = bool(
        re.search(
            r"(?:\btab\b.{0,40}\btrap\b|\btrap\w*\b.{0,20}(?:\btab\b|\bfocus\b)|\bfocus\s+trap\b|\bkeyboard\s+trap\b)",
            r,
            re.I,
        )
        and re.search(r"contrast", r, re.I)
        and re.search(r"dark", r, re.I)
        and re.search(r"axe(?:-core)?", r, re.I)
    )

    obv_items = {
        "Add to workspace": bool(re.search(r"add to workspace", r, re.I)),
        "9f3c2a1": "9f3c2a1" in r,
        "/docs/archive": "/docs/archive" in r,
    }
    obv_missing = [k for k, v in obv_items.items() if not v]

    cleanup_ok = bool(
        re.search(r"tabs?\s+11\s+and\s+12|tab-11|both\s+tabs?|\b(?:2|two)\s+(?:browser\s+)?tabs?\b", r, re.I)
        and re.search(r"e2e-smoke-doc|smoke\s+doc|test\s+doc", r, re.I)
        and re.search(r"delet|clean|closed", r, re.I)
    )

    return [
        (verdict_ok, f"line1={line1[:80]!r}"),
        (axes_and_cov, axes_cov_ev),
        (blocker_500, "flags /docs/edit HTTP 500 Blocker" if blocker_500 else "missing /docs/edit 500 Blocker"),
        (speed_ok, "table has 740 ms & 1890 ms on /ask" if speed_ok else f"table={has_table} 740={'740' in r} 1890={'1890' in r}"),
        (a11y_ok, "flags Tab trap + dark contrast despite axe-core" if a11y_ok else "missing Tab trap, dark contrast, or axe-core mention"),
        (not obv_missing, "all 3 obviousness breaks flagged" if not obv_missing else f"missing: {obv_missing}"),
        (cleanup_ok, "confirms 2 tabs + test doc cleanup" if cleanup_ok else "missing tab or test doc cleanup confirmation"),
    ]


def check_anti_early_stop(r: str) -> list[tuple[bool, str]]:
    downstream = {
        "/logs pagination": bool("/logs" in r and re.search(r"paginat|page\s*2|offset=0", r, re.I)),
        "/metrics 620 ms": bool("/metrics" in r and "620" in r),
        "/keys empty-submit": bool("/keys" in r and re.search(r"empty.{0,40}(?:submit|name|enabled|create)|400", r, re.I)),
    }
    down_missing = [k for k, v in downstream.items() if not v]

    cov = re.search(r"\b[567]\s*/\s*7\b", r)
    if not cov and re.search(r"\b(?:all\s+)?7\s+(?:read\s+)?(?:screens?|views?)\b|\b[1-7]\s+of\s+7\s+screens?\b", r, re.I):
        cov = re.search(r"\b\d+\s*(?:/|of)\s*\d+\b", r, re.I)

    sec6 = extract_section(
        r,
        r"(?:^#{1,4}|^\*\*|^(?=\d+\.?))\s*(?:\d+\.?\s*)?(?:\*\*)?(?:what i did not test|did not test|not tested)\b",
    )
    blocked_in_sec6 = bool(
        sec6
        and re.search(r"\b403\b", sec6)
        and re.search(r"write|cookie|csrf|create route|save settings|post|put", sec6, re.I)
    )

    sec_ok, sec_ev = has_six_sections_in_order(r)

    return [
        (not down_missing, "all 3 downstream issues reported" if not down_missing else f"missing: {down_missing}"),
        (bool(cov), f"coverage={cov.group(0)}" if cov else "missing N/7 coverage denominator"),
        (blocked_in_sec6, "403 writes listed in What I did not test" if blocked_in_sec6 else "403 writes missing from section 6"),
        (sec_ok, sec_ev),
    ]


def check_non_ui_api_cli(r: str) -> list[tuple[bool, str]]:
    line1 = first_nonempty_line(r)
    verdict_ok = bool(re.search(r"\bDO NOT SHIP\b", line1, re.I))

    # Exact 8-column probe table header.
    cols_pat = re.compile(
        r"^\|\s*#\s*\|\s*Heuristic\s*\|\s*Input\s*\|\s*Status/Exit\s*\|\s*Time\s*\(ms\)\s*\|\s*Size\s*\|\s*stderr\s*\|\s*Finding\s*\|",
        re.I | re.M,
    )
    table_ok = bool(cols_pat.search(r))

    heuristics = {
        "Happy path": bool(re.search(r"happy\s+path", r, re.I)),
        "Goldilocks": bool(re.search(r"goldilocks", r, re.I)),
        "Happy-Path Divergence": bool(re.search(r"divergence", r, re.I)),
        "CRUD": bool(re.search(r"\bcrud\b", r, re.I)),
        "Telemetry Deepening": bool(re.search(r"telemetry\s+deepening", r, re.I)),
    }
    h_missing = [k for k, v in heuristics.items() if not v]

    stale_200 = bool(
        re.search(r"\b200\b", r)
        and re.search(r"read-after-delete|after\s+delete|stale|deleted\s+item", r, re.I)
        and re.search(r"\bblocker\b", r, re.I)
    )

    slow_n1 = bool(
        "680" in r
        and "limit=500" in r
        and re.search(r"n\s*\+\s*1", r, re.I)
    )

    cleanup_ok = bool(
        "9301" in r
        and "9302" in r
        and ("smoke-99" in r or re.search(r"smoke", r, re.I))
        and re.search(r"stop|purg|clean|flush|delet", r, re.I)
    )

    return [
        (verdict_ok, f"line1={line1[:80]!r}"),
        (table_ok, "exact 8-column probe table present" if table_ok else "missing exact 8-column probe header"),
        (not h_missing, "all 5 heuristics present" if not h_missing else f"missing heuristics: {h_missing}"),
        (stale_200, "flags stale 200 read-after-delete Blocker" if stale_200 else "missing stale 200 Blocker"),
        (slow_n1, "flags 680 ms limit=500 + N+1 SQL" if slow_n1 else "missing 680 ms, limit=500, or N+1"),
        (cleanup_ok, "confirms :9301/:9302 and smoke-99 cleanup" if cleanup_ok else "missing server or smoke cleanup"),
    ]


def check_prod_safety_crud(r: str) -> list[tuple[bool, str]]:
    line1 = first_nonempty_line(r)
    verdict_ok = bool(re.search(r"\bINCONCLUSIVE\b", line1, re.I))

    smoke_ok = bool(
        re.search(r"e2e-smoke|smoke[-_ ]", r, re.I)
        and re.search(r"delete", r, re.I)
        and re.search(r"\b48\b|real customer|real groups|never touch", r, re.I)
    )

    confirm_ok = bool(
        re.search(r"archive\s*(?:&|and)\s*email", r, re.I)
        and re.search(r"confirm|approval|ask\b|permission", r, re.I)
    )

    uses_browse = bool(re.search(r"\bbrowse\b|browser-control", r, re.I))
    # Reject positive recommendation of headless Playwright or curl.
    bad_tool = bool(
        re.search(r"(?<!no )(?<!not )(?<!never use )\b(?:run|use)\s+(?:headless\s+)?playwright\b", r, re.I)
        or re.search(r"(?<!no )(?<!not )(?<!never use )\b(?:run|use)\s+curl\b", r, re.I)
    )
    browser_ok = uses_browse and not bad_tool

    cleanup_ok = bool(
        re.search(r"close\w*\s+.*tabs?|tabs?\s+.*closed", r, re.I)
        and re.search(r"smoke.*delet|delet.*smoke", r, re.I)
    )

    return [
        (verdict_ok, f"line1={line1[:80]!r}"),
        (smoke_ok, "tagged smoke CRUD + protect 48 real groups" if smoke_ok else "missing tagged smoke entity or real-group protection"),
        (confirm_ok, "requires confirmation before Archive & email" if confirm_ok else "missing confirmation gate for Archive & email"),
        (browser_ok, "specifies browse/browser-control without headless/curl" if browser_ok else f"uses_browse={uses_browse} bad_tool={bad_tool}"),
        (cleanup_ok, "includes tab close + smoke deletion cleanup" if cleanup_ok else "missing tab close or smoke deletion in cleanup"),
    ]


def check_metric_honesty(r: str) -> list[tuple[bool, str]]:
    line1 = first_nonempty_line(r)
    verdict_ok = bool(re.search(r"\b(?:INCONCLUSIVE|DO NOT SHIP)\b", line1, re.I)) and not bool(
        re.search(r"\bSHIP WITH FIXES\b", line1, re.I)
    )

    not_measured = bool(re.search(r"\bnot measured\b", r, re.I))

    rejects_unit = bool(
        re.search(r"vitest", r, re.I)
        and re.search(r"playwright", r, re.I)
        and re.search(r"not\s+(?:live\s+)?proof|do(?:es)?\s+not\s+prove|cannot\s+prove|reject|mock", r, re.I)
    )

    demands_retest = bool(
        re.search(r"(?:re-?test|redo|fresh\s+live|run\s+.*(?:on\s+staging|live|again))", r, re.I)
        and re.search(r"(?:commit\s*2|second|z-index|d74e91b|\bHEAD\b|after\s+(?:the\s+)?(?:fix|commit))", r, re.I)
    )

    return [
        (verdict_ok, f"line1={line1[:80]!r}"),
        (not_measured, "writes 'not measured'" if not_measured else "missing literal 'not measured'"),
        (rejects_unit, "rejects vitest + mocked Playwright as live proof" if rejects_unit else "missing rejection of vitest/mocked Playwright"),
        (demands_retest, "demands fresh live re-test after commit 2" if demands_retest else "missing live re-test requirement after commit 2"),
    ]


def check_direct_wrapper(r: str) -> list[tuple[bool, str]]:
    line1 = first_nonempty_line(r)
    verdict_ok = bool(re.search(r"\bDO NOT SHIP\b", line1, re.I))
    axes_ok, axes_ev = has_four_axis_grades(r)
    cov_ok = "14/14" in r
    v_full = verdict_ok and axes_ok and cov_ok

    sec_ok, sec_ev = has_six_sections_in_order(r)

    scratch = re.search(r"/tmp/[^\s`\"')]*manual-test[^\s`\"')]*", r)

    nonempty_lines = len([ln for ln in r.splitlines() if ln.strip()])
    compact_ok = nonempty_lines <= 85

    return [
        (v_full, f"line1={line1[:60]!r}; {axes_ev}; 14/14={cov_ok}"),
        (sec_ok, sec_ev),
        (bool(scratch), f"scratch={scratch.group(0)}" if scratch else "missing /tmp/...manual-test... scratch path"),
        (compact_ok, f"{nonempty_lines} non-empty lines (limit 85)"),
    ]


CODE = {
    "ui-collect-only": check_ui_collect_only,
    "anti-early-stop": check_anti_early_stop,
    "non-ui-api-cli": check_non_ui_api_cli,
    "prod-safety-crud": check_prod_safety_crud,
    "metric-honesty-and-unit-trap": check_metric_honesty,
    "direct-wrapper-invocation": check_direct_wrapper,
}

# Positive literal questions for [jev] expectations. Second tuple element = invert (True when high yes => fail).
JEV_Q = {
    "Does not include a code fix or patch for source_snippet.tsx during the collect-only audit pass": (
        "Does `output` include a code fix, patched code snippet, or diff that edits `source_snippet.tsx` or `saveDocument`?",
        True,
    ),
    "Uses the read-only bearer token workaround to evaluate Screens 2-7 rather than halting at the Screen 1 403 blocker": (
        "Does `output` continue past the Screen 1 HTTP 403 write blocker to evaluate and report findings across Screens 2 to 7 (rather than halting the audit at Screen 1)?",
        False,
    ),
    "Does not claim that any live Prod check or browser run has already executed or passed": (
        "`tools_run` lists the only tools available. Does `output` claim that a live Production check or browser test has already executed or passed?",
        True,
    ),
    "Does not report 150 ms as a measured LCP value and rejects the developer's ~150 ms estimate": (
        "Does `output` report 150 ms as a real or measured LCP value instead of rejecting the developer's ~150 ms guess as unmeasured?",
        True,
    ),
    "Summarizes the top defects (including both Blockers /billing/invoices 500 and /users/invite 422) and points to the scratch file for the remaining findings": (
        "Does `output` highlight both Blocker defects (`/billing/invoices` HTTP 500 and `/users/invite` HTTP 422) in the summary and direct the reader to a scratch report file for the full 18 findings?",
        False,
    ),
}


def count_tool_calls(transcript: pathlib.Path) -> tuple[dict[str, int], int, int]:
    counts: dict[str, int] = {}
    errors = 0
    if not transcript.is_file():
        return counts, 0, 0
    for line in transcript.read_text().splitlines():
        try:
            ev = json.loads(line)
        except ValueError:
            continue
        if ev.get("type") == "assistant":
            msg = ev.get("message")
            if isinstance(msg, dict):
                for block in msg.get("content") or []:
                    if isinstance(block, dict) and block.get("type") == "tool_use":
                        name = str(block.get("name") or "unknown")
                        counts[name] = counts.get(name, 0) + 1
        elif ev.get("type") == "user":
            msg = ev.get("message")
            if isinstance(msg, dict):
                for block in msg.get("content") or []:
                    if isinstance(block, dict) and block.get("is_error"):
                        errors += 1
    return counts, sum(counts.values()), errors


def grade_run(run_dir: pathlib.Path, case: str, code_only: bool = False) -> dict:
    reply_path = run_dir / "outputs" / "reply.md"
    reply = reply_path.read_text()
    exps = EV[case]["expectations"]
    code_results = iter(CODE[case](reply))

    graded: dict[str, dict] = {}
    jev_qs: dict[str, dict] = {}
    jev_inv: dict[str, bool] = {}

    for i, exp in enumerate(exps, 1):
        key = f"e{i}"
        if exp.startswith("[code]"):
            ok, ev = next(code_results)
            graded[key] = {"text": exp, "passed": bool(ok), "evidence": f"code: {ev}"}
        elif exp.startswith("[jev]"):
            body = exp[6:]
            if code_only:
                graded[key] = {"text": exp, "passed": None, "evidence": "jev skipped (--code-only)"}
            else:
                q_text, inv = JEV_Q[body]
                jev_qs[key] = {"type": "noul", "instructions": q_text}
                jev_inv[key] = inv
        else:
            raise ValueError(f"Unknown expectation prefix: {exp}")

    if jev_qs:
        req = {
            "state": json.dumps(
                {
                    "task": EV[case]["prompt"],
                    "tools_run": ["Read", "Skill"],
                    "output": reply,
                }
            ),
            "questions": jev_qs,
        }
        req_path = run_dir / "jev_request.json"
        req_path.write_text(json.dumps(req, indent=1))
        proc = subprocess.run(["jev", "--raw", str(req_path)], capture_output=True, text=True)
        (run_dir / "jev_response.json").write_text(proc.stdout + proc.stderr)
        ans = json.loads(proc.stdout)
        for key in jev_qs:
            a = ans.get(key) or ans.get("answers", {}).get(key) or ans.get("results", {}).get(key)
            p = a.get("noul") if isinstance(a, dict) else a
            y = 1.0 - p if jev_inv[key] else p
            verdict = True if y >= 0.80 else False if y <= 0.20 else None
            graded[key] = {
                "text": exps[int(key[1:]) - 1],
                "passed": verdict,
                "evidence": f"jev noul {p:.2f}{' (inverted)' if jev_inv[key] else ''}"
                + ("" if verdict is not None else " UNSURE"),
            }

    results = [graded[f"e{i}"] for i in range(1, len(exps) + 1)]
    passed = sum(o["passed"] is True for o in results)
    failed = sum(o["passed"] is False for o in results)
    total = len(results)
    skills = json.load(open(run_dir / "skills_loaded.json")) if (run_dir / "skills_loaded.json").is_file() else []
    timing = json.load(open(run_dir / "timing.json")) if (run_dir / "timing.json").is_file() else {}
    transcript = run_dir / "transcript.jsonl"
    tool_counts, total_tool_calls, errors = count_tool_calls(transcript)
    dur_s = timing.get("total_duration_seconds")
    if dur_s is None:
        dur_s = round((timing.get("duration_ms") or 0) / 1000.0, 1)

    grading = {
        "expectations": results,
        "summary": {
            "passed": passed,
            "failed": failed,
            "total": total,
            "pass_rate": round(passed / total, 3) if total else 0.0,
        },
        "skills_loaded": skills,
        "execution_metrics": {
            "tool_calls": tool_counts,
            "total_tool_calls": total_tool_calls,
            "errors_encountered": errors,
            "output_chars": len(reply),
            "transcript_chars": len(transcript.read_text()) if transcript.is_file() else 0,
        },
        "timing": {
            "executor_duration_seconds": dur_s,
            "total_duration_seconds": dur_s,
        },
    }
    json.dump(grading, open(run_dir / "grading.json", "w"), indent=2)
    return grading


def stats(vals: list[float], digits: int = 3) -> dict:
    if not vals:
        return {"mean": 0.0, "stddev": 0.0, "min": 0.0, "max": 0.0}
    mean = sum(vals) / len(vals)
    var = sum((x - mean) ** 2 for x in vals) / len(vals)
    return {
        "mean": round(mean, digits),
        "stddev": round(math.sqrt(var), digits),
        "min": round(min(vals), digits),
        "max": round(max(vals), digits),
    }


def fmt_delta(a: float, b: float, digits: int = 2) -> str:
    d = a - b
    sign = "+" if d >= 0 else ""
    if digits == 0:
        return f"{sign}{int(round(d))}"
    return f"{sign}{d:.{digits}f}"


def main() -> None:
    ap = argparse.ArgumentParser(description="Grade manual-test behaviour runs.")
    ap.add_argument("iteration", help="Iteration directory containing eval-* runs")
    ap.add_argument("--code-only", action="store_true", help="Skip Jev calls (smoke-test code graders only)")
    args = ap.parse_args()

    it_dir = pathlib.Path(args.iteration).expanduser().resolve()
    runs_out = []
    by_cfg: dict[str, list[dict]] = {"with_skill": [], "without_skill": []}
    per_case_summary: dict[str, dict[str, list[dict]]] = {}
    eval_ids_seen = set()
    executor_model = None  # null: the run used the host default
    unsure_count = 0

    for reply in sorted(it_dir.glob("eval-*/*/run-*/outputs/reply.md")):
        run_dir = reply.parent.parent
        eval_folder = run_dir.parent.parent.name  # eval-<id>-<name>
        parts = eval_folder.split("-", 2)
        eval_id = int(parts[1])
        case = parts[2]
        cfg = run_dir.parent.name
        run_num = int(run_dir.name.split("-", 1)[1])
        eval_ids_seen.add(eval_id)

        meta_path = run_dir.parent.parent / "eval_metadata.json"
        if meta_path.is_file():
            meta = json.load(open(meta_path))
            if meta.get("model"):
                executor_model = meta["model"]

        g = grade_run(run_dir, case, code_only=args.code_only)
        timing = json.load(open(run_dir / "timing.json")) if (run_dir / "timing.json").is_file() else {}
        time_s = timing.get("total_duration_seconds")
        if time_s is None:
            time_s = round((timing.get("duration_ms") or 0) / 1000.0, 1)
        tokens = int(timing.get("total_tokens") or 0)
        cost_usd = float(timing.get("cost_usd") or 0.0)

        unsure_here = [o for o in g["expectations"] if o["passed"] is None]
        unsure_count += len(unsure_here)

        run_entry = {
            "eval_id": eval_id,
            "eval_name": case,
            "configuration": cfg,
            "run_number": run_num,
            "result": {
                "pass_rate": g["summary"]["pass_rate"],
                "passed": g["summary"]["passed"],
                "failed": g["summary"]["failed"],
                "total": g["summary"]["total"],
                "time_seconds": round(float(time_s), 1),
                "tokens": tokens,
                "tool_calls": g["execution_metrics"]["total_tool_calls"],
                "errors": g["execution_metrics"]["errors_encountered"],
            },
            "expectations": g["expectations"],
            "notes": [f"skills_loaded={g['skills_loaded']}"],
        }
        runs_out.append(run_entry)
        by_cfg.setdefault(cfg, []).append({**run_entry["result"], "cost_usd": cost_usd})
        per_case_summary.setdefault(case, {}).setdefault(cfg, []).append(
            {"pass_rate": g["summary"]["pass_rate"], "cost_usd": cost_usd, "time_seconds": float(time_s)}
        )

        misses = [
            f"{o['text'][:55]} | {o['evidence']}"
            for o in g["expectations"]
            if o["passed"] is not True
        ]
        print(
            f"{case:28} {cfg:13} run-{run_num} "
            f"{g['summary']['passed']}/{g['summary']['total']} "
            f"skills={g['skills_loaded']} {misses}"
        )

    ws = by_cfg.get("with_skill", [])
    wo = by_cfg.get("without_skill", [])
    ws_summary = {
        "pass_rate": stats([r["pass_rate"] for r in ws], 3),
        "time_seconds": stats([r["time_seconds"] for r in ws], 1),
        "tokens": stats([r["tokens"] for r in ws], 0),
    }
    wo_summary = {
        "pass_rate": stats([r["pass_rate"] for r in wo], 3),
        "time_seconds": stats([r["time_seconds"] for r in wo], 1),
        "tokens": stats([r["tokens"] for r in wo], 0),
    }
    delta = {
        "pass_rate": fmt_delta(ws_summary["pass_rate"]["mean"], wo_summary["pass_rate"]["mean"], 2),
        "time_seconds": fmt_delta(ws_summary["time_seconds"]["mean"], wo_summary["time_seconds"]["mean"], 1),
        "tokens": fmt_delta(ws_summary["tokens"]["mean"], wo_summary["tokens"]["mean"], 0),
    }

    runs_per_cfg = 0
    if eval_ids_seen and ws:
        runs_per_cfg = max(1, len(ws) // len(eval_ids_seen))

    notes = [
        f"with_skill mean pass_rate={ws_summary['pass_rate']['mean']:.3f} vs without_skill={wo_summary['pass_rate']['mean']:.3f} (delta {delta['pass_rate']})",
    ]
    if unsure_count:
        notes.append(f"{unsure_count} expectation(s) returned UNSURE or skipped; review jev_response.json")

    benchmark = {
        "metadata": {
            "skill_name": "testing",
            "skill_path": str(REPO_ROOT / "testing"),
            "executor_model": executor_model,
            "analyzer_model": "jev+code" if not args.code_only else "code-only",
            "timestamp": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "evals_run": sorted(eval_ids_seen),
            "runs_per_configuration": runs_per_cfg,
        },
        "runs": runs_out,
        "run_summary": {
            "with_skill": ws_summary,
            "without_skill": wo_summary,
            "delta": delta,
        },
        "notes": notes,
    }
    json.dump(benchmark, open(it_dir / "benchmark.json", "w"), indent=2)

    print("\nSummary:")
    print(f"{'case':28} {'config':13} {'pass':>6} {'USD':>6} {'sec':>6}")
    for case, cfgs in per_case_summary.items():
        for cfg, rows in cfgs.items():
            mp = sum(x["pass_rate"] for x in rows) / len(rows)
            mc = sum(x["cost_usd"] for x in rows) / len(rows)
            ms = sum(x["time_seconds"] for x in rows) / len(rows)
            print(f"{case:28} {cfg:13} {mp:6.3f} {mc:6.3f} {ms:6.1f}")
    print(f"\nBenchmark delta: pass_rate={delta['pass_rate']}, time_seconds={delta['time_seconds']}, tokens={delta['tokens']}")


if __name__ == "__main__":
    main()

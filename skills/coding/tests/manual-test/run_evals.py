"""Run manual-test behaviour and trigger evals in isolated CLAUDE_CONFIG_DIRs.

Usage:
  python3 coding/tests/manual-test/run_evals.py <iteration> [--mode all|behaviour|triggers]
      [--runs N] [--workers W] [--model M] [--timeout S] [--only a,b] [--dry-run]

Safe-run rules:
  - Every `claude -p` run uses `--strict-mcp-config --tools "Skill,Read"`.
  - Every subprocess runs in its own process group (`start_new_session=True`) and is
    terminated via `os.killpg` on timeout.
  - `CLAUDECODE` is stripped from the child environment.
  - Isolated `CLAUDE_CONFIG_DIR` folders are built under `<iteration>/.cfg-with-skill`
    and `<iteration>/.cfg-without-skill` without mutating `~/.claude`.
"""
import argparse
import concurrent.futures as cf
import json
import os
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from claude_stream import final_result, skills_invoked, triggered  # noqa: E402

REPO_ROOT = Path(__file__).resolve().parents[3]
EVALS_DIR = REPO_ROOT / "coding" / "evals" / "manual-test"
LIVE_CODING = Path("/home/acastro20.guest/.agents/skills/coding")
THRESHOLD = 0.5


def build_config_dir(dest: Path, include_skills: bool) -> None:
    """Create an isolated CLAUDE_CONFIG_DIR by symlinking ~/.claude entries.

    Strips hooks from settings.json so live harness Stop hooks never hijack
    synthetic eval turns or touch the real harness ledger.
    """
    home_claude = Path.home() / ".claude"
    dest.mkdir(parents=True, exist_ok=True)
    if home_claude.is_dir():
        for entry in home_claude.iterdir():
            if entry.name in ("skills", "settings.json"):
                continue
            target = dest / entry.name
            if target.is_symlink() or target.exists():
                if target.is_dir() and not target.is_symlink():
                    shutil.rmtree(target)
                else:
                    target.unlink()
            os.symlink(os.path.realpath(entry), target)

    # Write a hook-free copy of settings.json.
    src_settings = home_claude / "settings.json"
    dst_settings = dest / "settings.json"
    if dst_settings.is_symlink() or dst_settings.exists():
        dst_settings.unlink()
    if src_settings.is_file():
        cfg_data = json.load(open(src_settings))
        cfg_data["hooks"] = {}
        json.dump(cfg_data, open(dst_settings, "w"), indent=2)

    # Link ~/.claude.json if present so claude -p finds its state file cleanly.
    home_state = Path.home() / ".claude.json"
    dst_state = dest / ".claude.json"
    if home_state.is_file() and not (dst_state.is_symlink() or dst_state.exists()):
        os.symlink(os.path.realpath(home_state), dst_state)

    skills_dir = dest / "skills"
    if skills_dir.is_symlink():
        skills_dir.unlink()
    elif skills_dir.exists():
        shutil.rmtree(skills_dir)
    skills_dir.mkdir(parents=True, exist_ok=True)

    home_skills = home_claude / "skills"
    if home_skills.is_dir():
        for entry in home_skills.iterdir():
            if entry.name in ("coding", "testing", "manual-test"):
                continue
            os.symlink(os.path.realpath(entry), skills_dir / entry.name)

    if include_skills:
        os.symlink(str(REPO_ROOT / "coding"), skills_dir / "coding")
        os.symlink(str(REPO_ROOT / "testing"), skills_dir / "testing")


def deny_flags() -> list[str]:
    # Absolute paths need a leading // in Claude Code permission syntax; these start with "/".
    read_rules = [
        f"Read(/{LIVE_CODING}/**)",
        f"Read(/{LIVE_CODING.with_name('testing')}/**)",
        f"Read(/{LIVE_CODING.with_name('manual-test')}/**)",
        f"Read(/{REPO_ROOT}/**)",
    ]
    # Deduplicate while preserving order.
    seen = set()
    parts = ["Skill(coding)", "Skill(testing)", "Skill(manual-test)"]
    for r in read_rules:
        if r not in seen:
            seen.add(r)
            parts.append(r)
    return ["--disallowedTools", ",".join(parts)]


def manual_test_used(lines: list[str]) -> bool:
    """A Skill call of the retired manual-test skill, or a Read inside its folder."""
    if triggered(skills_invoked(lines), "manual-test"):
        return True
    for line in lines:
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if not isinstance(e, dict) or e.get("type") != "assistant":
            continue
        for b in e.get("message", {}).get("content", []):
            if b.get("type") == "tool_use" and b.get("name") == "Read":
                if "/skills/manual-test/" in b.get("input", {}).get("file_path", ""):
                    return True
    return False


def token_total(res: dict) -> int:
    usage = res.get("usage")
    if not isinstance(usage, dict):
        return 0
    return sum(
        int(usage.get(k) or 0)
        for k in (
            "input_tokens",
            "output_tokens",
            "cache_creation_input_tokens",
            "cache_read_input_tokens",
        )
    )


def parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Run manual-test behaviour and trigger evals.")
    ap.add_argument("iteration", help="Output iteration directory (outside the repo)")
    ap.add_argument("--mode", choices=["all", "behaviour", "triggers"], default="behaviour")
    ap.add_argument("--runs", type=int, default=2)
    ap.add_argument("--workers", type=int, default=8)
    # No pinned model: --model wins, then ANTHROPIC_MODEL, else the host default applies.
    ap.add_argument("--model", default=os.environ.get("ANTHROPIC_MODEL"))
    ap.add_argument("--timeout", type=int, default=600)
    ap.add_argument("--trigger-timeout", type=int, default=180)
    ap.add_argument("--only", default=None, help="Comma list of behaviour eval names to run")
    ap.add_argument("--dry-run", action="store_true")
    return ap.parse_args()


def load_evals(only: str | None) -> list[dict]:
    path = EVALS_DIR / "evals.json"
    if not path.is_file():
        print(f"missing {path}", file=sys.stderr)
        sys.exit(2)
    evals = json.load(open(path))["evals"]
    if only is not None:
        wanted = [n.strip() for n in only.split(",") if n.strip()]
        known = {e["name"] for e in evals}
        for n in wanted:
            if n not in known:
                print(f"unknown eval: {n}", file=sys.stderr)
                sys.exit(2)
        evals = [e for e in evals if e["name"] in wanted]
    return evals


def load_triggers() -> list[dict]:
    path = EVALS_DIR / "trigger-evals.json"
    if not path.is_file():
        print(f"missing {path}", file=sys.stderr)
        sys.exit(2)
    return json.load(open(path))


def render_prompt(ev: dict, cfg: str, fixtures_dir: Path) -> str:
    inv = "/testing " if (cfg == "with_skill" and ev["name"] == "direct-wrapper-invocation") else ""
    return ev["prompt"].replace("{FIXTURES}", str(fixtures_dir)).replace("{INVOCATION}", inv)


def plan_behaviour(
    ev: dict,
    cfg: str,
    run_num: int,
    it_dir: Path,
    fixtures_dir: Path,
    cfg_with: Path,
    cfg_without: Path,
    model: str | None,
) -> tuple[Path, Path, Path, list[str]]:
    run_dir = it_dir / f"eval-{ev['id']}-{ev['name']}" / cfg / f"run-{run_num}"
    cwd = run_dir / "cwd"
    cfg_dir = cfg_with if cfg == "with_skill" else cfg_without
    prompt = render_prompt(ev, cfg, fixtures_dir)
    cmd = [
        "claude",
        "-p",
        prompt,
        *(["--model", model] if model else []),
        "--strict-mcp-config",
        "--tools",
        "Skill,Read",
        "--output-format",
        "stream-json",
        "--verbose",
        *([] if cfg == "with_skill" else deny_flags()),
    ]
    return run_dir, cwd, cfg_dir, cmd


def plan_trigger(
    idx: int,
    q: dict,
    run_num: int,
    it_dir: Path,
    cfg_with: Path,
    model: str | None,
) -> tuple[Path, Path, Path, list[str]]:
    run_dir = it_dir / "triggers" / f"q{idx:02d}" / f"run-{run_num}"
    cwd = run_dir / "cwd"
    cmd = [
        "claude",
        "-p",
        q["query"],
        *(["--model", model] if model else []),
        "--strict-mcp-config",
        "--tools",
        "Skill,Read",
        "--output-format",
        "stream-json",
        "--verbose",
    ]
    return run_dir, cwd, cfg_with, cmd


def exec_claude(cmd: list[str], cwd: Path, cfg_dir: Path, transcript: Path, timeout: int, base_env: dict) -> tuple[int, bool, float]:
    cwd.mkdir(parents=True, exist_ok=True)
    run_env = {
        **base_env,
        "CLAUDE_CONFIG_DIR": str(cfg_dir),
        "HARNESS_STATE_DIR": str(cfg_dir.parent / ".harness-state"),
    }
    t0 = time.time()
    timed_out = False
    with open(transcript, "w") as out:
        p = subprocess.Popen(
            cmd,
            stdout=out,
            stderr=subprocess.STDOUT,
            cwd=cwd,
            env=run_env,
            start_new_session=True,
        )
        try:
            p.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            os.killpg(p.pid, 9)
            p.wait()
    return p.returncode, timed_out, time.time() - t0


def run_behaviour_job(
    ev: dict,
    cfg: str,
    run_num: int,
    it_dir: Path,
    fixtures_dir: Path,
    cfg_with: Path,
    cfg_without: Path,
    model: str | None,
    timeout: int,
    base_env: dict,
) -> str:
    run_dir, cwd, cfg_dir, cmd = plan_behaviour(
        ev, cfg, run_num, it_dir, fixtures_dir, cfg_with, cfg_without, model
    )
    (run_dir / "outputs").mkdir(parents=True, exist_ok=True)
    meta_path = run_dir.parent.parent / "eval_metadata.json"
    if not meta_path.exists():
        json.dump(
            {
                "eval_id": ev["id"],
                "eval_name": ev["name"],
                "prompt": ev["prompt"].replace("{FIXTURES}", str(fixtures_dir)),
                "assertions": ev["expectations"],
                "tools": ["Skill", "Read"],
                "model": model,
            },
            open(meta_path, "w"),
            indent=2,
        )

    rc, timed_out, wall = exec_claude(cmd, cwd, cfg_dir, run_dir / "transcript.jsonl", timeout, base_env)
    lines = (run_dir / "transcript.jsonl").read_text().splitlines()
    res = final_result(lines)
    (run_dir / "outputs" / "reply.md").write_text(res.get("result", "") or "")
    skills = skills_invoked(lines)
    json.dump(skills, open(run_dir / "skills_loaded.json", "w"), indent=2)
    duration_ms = res.get("duration_ms")
    if duration_ms is None:
        duration_ms = int(round(wall * 1000))
    json.dump(
        {
            "total_tokens": token_total(res),
            "duration_ms": duration_ms,
            "total_duration_seconds": round(wall, 1),
            "cost_usd": res.get("total_cost_usd"),
            "exit": rc,
            "timed_out": timed_out,
        },
        open(run_dir / "timing.json", "w"),
        indent=2,
    )
    return f"{ev['name']}/{cfg}/run-{run_num}: exit={rc} {round(wall)}s skills={skills}"


def run_trigger_job(
    idx: int,
    q: dict,
    run_num: int,
    it_dir: Path,
    cfg_with: Path,
    model: str | None,
    timeout: int,
    base_env: dict,
) -> dict:
    run_dir, cwd, cfg_dir, cmd = plan_trigger(idx, q, run_num, it_dir, cfg_with, model)
    run_dir.mkdir(parents=True, exist_ok=True)
    # Unique neutral cwd per run so nothing leaks between trigger queries.
    neutral_cwd = cwd / uuid.uuid4().hex[:8]
    rc, timed_out, wall = exec_claude(cmd, neutral_cwd, cfg_dir, run_dir / "transcript.jsonl", timeout, base_env)
    lines = (run_dir / "transcript.jsonl").read_text().splitlines()
    skills = skills_invoked(lines)
    rec = {
        "i": idx,
        "run": run_num,
        "query": q["query"],
        "should_trigger": q["should_trigger"],
        "exit": rc,
        "timed_out": timed_out,
        "wall_s": round(wall, 1),
        "skills_called": skills,
        "testing_triggered": triggered(skills, "testing"),
        "manual_test_invoked": manual_test_used(lines),
    }
    json.dump(rec, open(run_dir / "run.json", "w"), indent=2)
    return rec


def main() -> None:
    args = parse_args()
    it_dir = Path(args.iteration).expanduser().resolve()
    fixtures_dir = it_dir / "fixtures"
    cfg_with = it_dir / ".cfg-with-skill"
    cfg_without = it_dir / ".cfg-without-skill"
    base_env = {k: v for k, v in os.environ.items() if k != "CLAUDECODE"}

    run_beh = args.mode in ("all", "behaviour")
    run_trig = args.mode in ("all", "triggers")

    evals = load_evals(args.only) if run_beh else []
    triggers = load_triggers() if run_trig else []

    if args.dry_run:
        print(f"repo_root={REPO_ROOT}")
        print(f"cfg_with_skill={cfg_with}")
        print(f"cfg_without_skill={cfg_without}")
        if run_beh:
            for ev in evals:
                for cfg in ("with_skill", "without_skill"):
                    for k in range(1, args.runs + 1):
                        _, cwd, cfg_dir, cmd = plan_behaviour(
                            ev, cfg, k, it_dir, fixtures_dir, cfg_with, cfg_without, args.model
                        )
                        print(f"[behaviour:{ev['name']}/{cfg}/run-{k}] CLAUDE_CONFIG_DIR={cfg_dir} cwd={cwd} cmd={cmd}")
        if run_trig:
            for i, q in enumerate(triggers):
                for k in range(1, args.runs + 1):
                    _, cwd, cfg_dir, cmd = plan_trigger(i, q, k, it_dir, cfg_with, args.model)
                    print(f"[trigger:q{i:02d}/run-{k}] CLAUDE_CONFIG_DIR={cfg_dir} cwd={cwd} cmd={cmd}")
        return

    it_dir.mkdir(parents=True, exist_ok=True)
    build_config_dir(cfg_with, include_skills=True)
    build_config_dir(cfg_without, include_skills=False)
    if run_beh:
        shutil.copytree(EVALS_DIR / "files", fixtures_dir, dirs_exist_ok=True)

    if run_beh:
        jobs = [
            (ev, cfg, k)
            for ev in evals
            for cfg in ("with_skill", "without_skill")
            for k in range(1, args.runs + 1)
        ]
        with cf.ThreadPoolExecutor(args.workers) as ex:
            futs = [
                ex.submit(
                    run_behaviour_job,
                    ev,
                    cfg,
                    k,
                    it_dir,
                    fixtures_dir,
                    cfg_with,
                    cfg_without,
                    args.model,
                    args.timeout,
                    base_env,
                )
                for ev, cfg, k in jobs
            ]
            for fut in cf.as_completed(futs):
                print(fut.result(), flush=True)

    if run_trig:
        trig_jobs = [(i, triggers[i], k) for i in range(len(triggers)) for k in range(1, args.runs + 1)]
        records = []
        with cf.ThreadPoolExecutor(args.workers) as ex:
            futs = [
                ex.submit(
                    run_trigger_job,
                    i,
                    q,
                    k,
                    it_dir,
                    cfg_with,
                    args.model,
                    args.trigger_timeout,
                    base_env,
                )
                for i, q, k in trig_jobs
            ]
            for fut in cf.as_completed(futs):
                rec = fut.result()
                records.append(rec)
                print(
                    f"q{rec['i']:02d} run-{rec['run']} testing={rec['testing_triggered']} "
                    f"manual_test_leak={rec['manual_test_invoked']} skills={rec['skills_called']} "
                    f"exit={rec['exit']} {rec['wall_s']}s",
                    flush=True,
                )

        per_query = []
        for i, q in enumerate(triggers):
            rs = [r for r in records if r["i"] == i]
            trig_n = sum(r["testing_triggered"] for r in rs)
            leaks = sum(r["manual_test_invoked"] for r in rs)
            rate = trig_n / len(rs) if rs else 0.0
            st = q["should_trigger"]
            ok = (rate >= THRESHOLD if st else rate < THRESHOLD) and leaks == 0
            per_query.append(
                {
                    "query": q["query"],
                    "should_trigger": st,
                    "runs": len(rs),
                    "testing_triggered": trig_n,
                    "trigger_rate": round(rate, 3),
                    "manual_test_invoked": leaks,
                    "pass": ok,
                }
            )

        tp = sum(r["testing_triggered"] for r in records if r["should_trigger"])
        fp = sum(r["testing_triggered"] for r in records if not r["should_trigger"])
        fn = sum(not r["testing_triggered"] for r in records if r["should_trigger"])
        total_leaks = sum(r["manual_test_invoked"] for r in records)
        summary = {
            "total": len(per_query),
            "passed": sum(x["pass"] for x in per_query),
            "manual_test_leaks": total_leaks,
            "run_level": {"tp": tp, "fp": fp, "fn": fn},
            "precision": round(tp / (tp + fp), 3) if (tp + fp) else None,
            "recall": round(tp / (tp + fn), 3) if (tp + fn) else None,
        }
        out_path = it_dir / "trigger_results.json"
        json.dump(
            {"skill_name": "testing", "model": args.model, "results": per_query, "summary": summary},
            open(out_path, "w"),
            indent=2,
        )
        print(json.dumps(summary))


if __name__ == "__main__":
    main()

"""Run triage behaviour and trigger evals in isolated CLAUDE_CONFIG_DIRs.

Usage:
  python3 triage/tests/run_evals.py <iteration-dir>
      [--mode behaviour|triggers|all]
      [--configs with_skill,old_skill,without_skill]
      [--runs N] [--workers W] [--model M]
      [--timeout S] [--only name1,name2] [--dry-run]

Safe-run rules:
  - Every `claude -p` run uses `--strict-mcp-config --tools "Skill,Read"`.
  - Every subprocess runs in its own process group (`start_new_session=True`) and is
    terminated via `os.killpg` on timeout.
  - `CLAUDECODE` is stripped from the child environment.
  - Isolated `CLAUDE_CONFIG_DIR` folders are built under `<iteration>/.cfg-<config>`
    without mutating `~/.claude` or the `triage-v0` snapshot.
"""
import argparse
import concurrent.futures as cf
import json
import os
import re
import shutil
import subprocess
import sys
import time
import uuid
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[2]
EVALS_DIR = REPO_ROOT / "triage" / "evals"
FIXTURES_DIR = (EVALS_DIR / "files").resolve()
WORKTREE_TRIAGE = (REPO_ROOT / "triage").resolve()
LIVE_TRIAGE = (Path.home() / ".agents" / "skills" / "triage").resolve()
CLAUDE_TRIAGE = Path.home() / ".claude" / "skills" / "triage"
SNAPSHOT_V0 = (
    Path.home()
    / ".agents"
    / "skill-workspace"
    / "alex-skills"
    / "triage"
    / "snapshots"
    / "triage-v0"
)

ALL_CONFIGS = ("with_skill", "old_skill", "without_skill")
THRESHOLD = 0.5


def _events(lines: list[str]):
    for line in lines:
        try:
            ev = json.loads(line)
        except (ValueError, TypeError):
            continue
        if isinstance(ev, dict):
            yield ev


def skills_invoked(lines: list[str]) -> list[str]:
    """Skill names from Skill tool_use blocks in assistant events, in order."""
    out: list[str] = []
    for ev in _events(lines):
        if ev.get("type") != "assistant":
            continue
        msg = ev.get("message")
        content = msg.get("content") if isinstance(msg, dict) else None
        if not isinstance(content, list):
            continue
        for block in content:
            if (
                isinstance(block, dict)
                and block.get("type") == "tool_use"
                and block.get("name") == "Skill"
            ):
                inp = block.get("input")
                if isinstance(inp, dict) and isinstance(inp.get("skill"), str):
                    out.append(inp["skill"])
    return out


def final_result(lines: list[str]) -> dict:
    """Return the last result event, or {}."""
    res: dict = {}
    for ev in _events(lines):
        if ev.get("type") == "result":
            res = ev
    return res


def last_assistant_text(lines: list[str]) -> str:
    """Return the final assistant text from the result event or last assistant message."""
    res = final_result(lines)
    if isinstance(res.get("result"), str) and res["result"]:
        return res["result"]
    last_text = ""
    for ev in _events(lines):
        if ev.get("type") != "assistant":
            continue
        msg = ev.get("message")
        content = msg.get("content") if isinstance(msg, dict) else None
        if not isinstance(content, list):
            continue
        parts = [
            block.get("text", "")
            for block in content
            if isinstance(block, dict) and block.get("type") == "text"
        ]
        joined = "".join(parts).strip()
        if joined:
            last_text = joined
    return last_text


def triggered(skills: list[str], name: str) -> bool:
    return any(s == name or s.startswith(name + ":") for s in skills)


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


def rewrite_skill_name(skill_md: Path, new_name: str) -> None:
    """Rewrite the `name:` field inside the YAML frontmatter of a copied SKILL.md."""
    text = skill_md.read_text()
    m = re.match(r"^---\n(.*?)\n---\n", text, re.S)
    if not m:
        raise ValueError(f"missing YAML frontmatter in {skill_md}")
    front = re.sub(r"^name:\s*.*$", f"name: {new_name}", m.group(1), count=1, flags=re.M)
    skill_md.write_text(f"---\n{front}\n---\n" + text[m.end():])


def build_config_dir(dest: Path, cfg: str) -> None:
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
        with open(src_settings) as f:
            cfg_data = json.load(f)
        cfg_data["hooks"] = {}
        with open(dst_settings, "w") as f:
            json.dump(cfg_data, f, indent=2)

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

    # Keep all other repo skills available as in ~/.claude/skills.
    home_skills = home_claude / "skills"
    if home_skills.is_dir():
        for entry in home_skills.iterdir():
            if entry.name in ("triage", "triage-v0"):
                continue
            os.symlink(os.path.realpath(entry), skills_dir / entry.name)

    if cfg == "with_skill":
        os.symlink(str(WORKTREE_TRIAGE), skills_dir / "triage")
    elif cfg == "old_skill":
        if not SNAPSHOT_V0.is_dir():
            print(f"missing snapshot: {SNAPSHOT_V0}", file=sys.stderr)
            sys.exit(2)
        v0_copy = skills_dir / "triage-v0"
        shutil.copytree(SNAPSHOT_V0, v0_copy)
        rewrite_skill_name(v0_copy / "SKILL.md", "triage-v0")
    elif cfg == "without_skill":
        pass
    else:
        raise ValueError(f"unknown config: {cfg}")


def deny_flags(cfg: str) -> list[str]:
    """Return --disallowedTools flags for old_skill and without_skill.

    Blocks reading live/worktree SKILL.md and references/ without blocking
    triage/evals/files/{NAME}/state.md.
    """
    if cfg == "with_skill":
        return []

    parts = ["Skill(triage)"]
    if cfg == "without_skill":
        parts.append("Skill(triage-v0)")

    # Deny reading live/worktree triage skill docs while keeping evals/files readable.
    triage_roots = [LIVE_TRIAGE, WORKTREE_TRIAGE, CLAUDE_TRIAGE]
    read_rules: list[str] = []
    for root in triage_roots:
        read_rules.append(f"Read({root}/SKILL.md)")
        read_rules.append(f"Read({root}/references/**)")
    if cfg == "without_skill":
        read_rules.append(f"Read({SNAPSHOT_V0}/**)")

    seen = set(parts)
    for rule in read_rules:
        if rule not in seen:
            seen.add(rule)
            parts.append(rule)
    return ["--disallowedTools", ",".join(parts)]


def parse_args() -> argparse.Namespace:
    ap = argparse.ArgumentParser(description="Run triage behaviour and trigger evals.")
    ap.add_argument("iteration", help="Output iteration directory (outside the repo)")
    ap.add_argument("--mode", choices=["behaviour", "triggers", "all"], default="behaviour")
    ap.add_argument(
        "--configs",
        default=",".join(ALL_CONFIGS),
        help="Comma list of configs (with_skill,old_skill,without_skill)",
    )
    ap.add_argument("--runs", type=int, default=1)
    ap.add_argument("--workers", type=int, default=8)
    # No pinned model: --model wins, then ANTHROPIC_MODEL, else the host default applies.
    ap.add_argument("--model", default=os.environ.get("ANTHROPIC_MODEL"))
    ap.add_argument("--timeout", type=int, default=600)
    ap.add_argument("--only", default=None, help="Comma list of behaviour eval names to run")
    ap.add_argument("--dry-run", action="store_true")
    return ap.parse_args()


def parse_configs(raw: str) -> list[str]:
    cfgs = [c.strip() for c in raw.split(",") if c.strip()]
    if not cfgs:
        print("no configs specified", file=sys.stderr)
        sys.exit(2)
    for c in cfgs:
        if c not in ALL_CONFIGS:
            print(f"unknown config: {c}", file=sys.stderr)
            sys.exit(2)
    return cfgs


def load_evals(only: str | None) -> tuple[str, list[dict]]:
    path = EVALS_DIR / "evals.json"
    if not path.is_file():
        print(f"missing {path}", file=sys.stderr)
        sys.exit(2)
    with open(path) as f:
        data = json.load(f)
    suffix = data.get("suffix", "")
    evals = data["evals"]
    if only is not None:
        wanted = [n.strip() for n in only.split(",") if n.strip()]
        known = {e["name"] for e in evals}
        for n in wanted:
            if n not in known:
                print(f"unknown eval: {n}", file=sys.stderr)
                sys.exit(2)
        evals = [e for e in evals if e["name"] in wanted]
    return suffix, evals


def load_triggers() -> list[dict]:
    path = EVALS_DIR / "trigger-evals.json"
    if not path.is_file():
        print(f"missing {path}", file=sys.stderr)
        sys.exit(2)
    with open(path) as f:
        return json.load(f)


def render_prompt(ev: dict, suffix: str) -> str:
    raw = f"{ev['prompt']} {suffix}".strip() if suffix else ev["prompt"]
    return raw.replace("{FIXTURES}", str(FIXTURES_DIR)).replace("{NAME}", ev["name"])


def plan_behaviour(
    ev: dict,
    suffix: str,
    cfg: str,
    run_num: int,
    it_dir: Path,
    model: str | None,
) -> tuple[Path, Path, Path, list[str]]:
    run_dir = it_dir / ev["name"] / cfg / f"run-{run_num}"
    cwd = run_dir / "cwd"
    cfg_dir = it_dir / f".cfg-{cfg}"
    prompt = render_prompt(ev, suffix)
    cmd = [
        "claude",
        "-p",
        *(["--model", model] if model else []),
        "--strict-mcp-config",
        "--tools",
        "Skill,Read",
        "--output-format",
        "stream-json",
        "--verbose",
        *deny_flags(cfg),
        "--",
        prompt,
    ]
    return run_dir, cwd, cfg_dir, cmd


def plan_trigger(
    idx: int,
    q: dict,
    run_num: int,
    it_dir: Path,
    model: str | None,
) -> tuple[Path, Path, Path, list[str]]:
    run_dir = it_dir / "triggers" / f"q{idx:02d}" / f"run-{run_num}"
    cwd = run_dir / "cwd"
    cfg_dir = it_dir / ".cfg-with_skill"
    cmd = [
        "claude",
        "-p",
        *(["--model", model] if model else []),
        "--strict-mcp-config",
        "--tools",
        "Skill,Read",
        "--output-format",
        "stream-json",
        "--verbose",
        "--",
        q["query"],
    ]
    return run_dir, cwd, cfg_dir, cmd


def exec_claude(
    cmd: list[str],
    cwd: Path,
    cfg_dir: Path,
    it_dir: Path,
    transcript: Path,
    timeout: int,
    base_env: dict,
) -> tuple[int, bool, float]:
    cwd.mkdir(parents=True, exist_ok=True)
    run_env = {
        **base_env,
        "CLAUDE_CONFIG_DIR": str(cfg_dir),
        "HARNESS_STATE_DIR": str(it_dir / ".harness-state"),
    }
    t0 = time.time()
    timed_out = False
    with open(transcript, "w") as out:
        proc = subprocess.Popen(
            cmd,
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=subprocess.STDOUT,
            cwd=cwd,
            env=run_env,
            start_new_session=True,
        )
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            os.killpg(proc.pid, 9)
            proc.wait()
    return proc.returncode, timed_out, time.time() - t0


def run_behaviour_job(
    ev: dict,
    suffix: str,
    cfg: str,
    run_num: int,
    it_dir: Path,
    model: str | None,
    timeout: int,
    base_env: dict,
) -> str:
    run_dir, cwd, cfg_dir, cmd = plan_behaviour(ev, suffix, cfg, run_num, it_dir, model)
    run_dir.mkdir(parents=True, exist_ok=True)
    transcript = run_dir / "transcript.jsonl"
    rc, timed_out, wall = exec_claude(cmd, cwd, cfg_dir, it_dir, transcript, timeout, base_env)

    lines = transcript.read_text().splitlines()
    res = final_result(lines)
    skills = skills_invoked(lines)
    final_text = last_assistant_text(lines)
    (run_dir / "final.txt").write_text(final_text)

    meta = {
        "config": cfg,
        "eval_name": ev["name"],
        "eval_id": ev["id"],
        "run_number": run_num,
        "model": model,
        "exit": rc,
        "timed_out": timed_out,
        "seconds": round(wall, 1),
        "tokens": token_total(res),
        "cost_usd": res.get("total_cost_usd"),
        "skills_loaded": skills,
    }
    with open(run_dir / "meta.json", "w") as f:
        json.dump(meta, f, indent=2)

    return f"{ev['name']}/{cfg}/run-{run_num}: exit={rc} {round(wall)}s skills={skills}"


def run_trigger_job(
    idx: int,
    q: dict,
    run_num: int,
    it_dir: Path,
    model: str | None,
    timeout: int,
    base_env: dict,
) -> dict:
    run_dir, cwd, cfg_dir, cmd = plan_trigger(idx, q, run_num, it_dir, model)
    run_dir.mkdir(parents=True, exist_ok=True)
    neutral_cwd = cwd / uuid.uuid4().hex[:8]
    transcript = run_dir / "transcript.jsonl"
    rc, timed_out, wall = exec_claude(cmd, neutral_cwd, cfg_dir, it_dir, transcript, timeout, base_env)

    lines = transcript.read_text().splitlines()
    skills = skills_invoked(lines)
    rec = {
        "i": idx,
        "run": run_num,
        "query": q["query"],
        "should_trigger": q["should_trigger"],
        "exit": rc,
        "timed_out": timed_out,
        "seconds": round(wall, 1),
        "skills_called": skills,
        "triggered": triggered(skills, "triage"),
    }
    with open(run_dir / "run.json", "w") as f:
        json.dump(rec, f, indent=2)
    return rec


def main() -> None:
    args = parse_args()
    configs = parse_configs(args.configs)
    it_dir = Path(args.iteration).expanduser().resolve()
    base_env = {k: v for k, v in os.environ.items() if k != "CLAUDECODE"}

    run_beh = args.mode in ("all", "behaviour")
    run_trig = args.mode in ("all", "triggers")

    suffix, evals = load_evals(args.only) if run_beh else ("", [])
    triggers = load_triggers() if run_trig else []

    if args.dry_run:
        print(f"repo_root={REPO_ROOT}")
        print(f"fixtures_dir={FIXTURES_DIR}")
        for cfg in configs:
            print(f"cfg_{cfg}={it_dir / f'.cfg-{cfg}'}")
        if run_beh:
            for ev in evals:
                for cfg in configs:
                    for k in range(1, args.runs + 1):
                        _, cwd, cfg_dir, cmd = plan_behaviour(ev, suffix, cfg, k, it_dir, args.model)
                        print(
                            f"[behaviour:{ev['name']}/{cfg}/run-{k}] "
                            f"CLAUDE_CONFIG_DIR={cfg_dir} cwd={cwd} cmd={cmd}"
                        )
        if run_trig:
            for i, q in enumerate(triggers):
                for k in range(1, args.runs + 1):
                    _, cwd, cfg_dir, cmd = plan_trigger(i, q, k, it_dir, args.model)
                    print(
                        f"[trigger:q{i:02d}/run-{k}] "
                        f"CLAUDE_CONFIG_DIR={cfg_dir} cwd={cwd} cmd={cmd}"
                    )
        return

    it_dir.mkdir(parents=True, exist_ok=True)
    needed_cfgs = set(configs) if run_beh else set()
    if run_trig:
        needed_cfgs.add("with_skill")
    for cfg in sorted(needed_cfgs):
        build_config_dir(it_dir / f".cfg-{cfg}", cfg)

    if run_beh:
        jobs = [(ev, cfg, k) for ev in evals for cfg in configs for k in range(1, args.runs + 1)]
        with cf.ThreadPoolExecutor(args.workers) as ex:
            futs = [
                ex.submit(
                    run_behaviour_job,
                    ev,
                    suffix,
                    cfg,
                    k,
                    it_dir,
                    args.model,
                    args.timeout,
                    base_env,
                )
                for ev, cfg, k in jobs
            ]
            for fut in cf.as_completed(futs):
                print(fut.result(), flush=True)

    if run_trig:
        trig_timeout = min(args.timeout, 180)
        trig_jobs = [(i, triggers[i], k) for i in range(len(triggers)) for k in range(1, args.runs + 1)]
        records: list[dict] = []
        with cf.ThreadPoolExecutor(args.workers) as ex:
            futs = [
                ex.submit(
                    run_trigger_job,
                    i,
                    q,
                    k,
                    it_dir,
                    args.model,
                    trig_timeout,
                    base_env,
                )
                for i, q, k in trig_jobs
            ]
            for fut in cf.as_completed(futs):
                rec = fut.result()
                records.append(rec)
                print(
                    f"q{rec['i']:02d} run-{rec['run']} triggered={rec['triggered']} "
                    f"skills={rec['skills_called']} exit={rec['exit']} {rec['seconds']}s",
                    flush=True,
                )

        per_query = []
        for i, q in enumerate(triggers):
            rs = [r for r in records if r["i"] == i]
            trig_n = sum(r["triggered"] for r in rs)
            rate = trig_n / len(rs) if rs else 0.0
            st = q["should_trigger"]
            ok = rate >= THRESHOLD if st else rate < THRESHOLD
            per_query.append(
                {
                    "query": q["query"],
                    "should_trigger": st,
                    "runs": len(rs),
                    "triggered": trig_n,
                    "trigger_rate": round(rate, 3),
                    "pass": ok,
                }
            )

        tp = sum(r["triggered"] for r in records if r["should_trigger"])
        fp = sum(r["triggered"] for r in records if not r["should_trigger"])
        tn = sum(not r["triggered"] for r in records if not r["should_trigger"])
        fn = sum(not r["triggered"] for r in records if r["should_trigger"])
        total_runs = tp + fp + tn + fn
        summary = {
            "total": len(per_query),
            "passed": sum(x["pass"] for x in per_query),
            "run_level": {"tp": tp, "fp": fp, "tn": tn, "fn": fn},
            "precision": round(tp / (tp + fp), 3) if (tp + fp) else None,
            "recall": round(tp / (tp + fn), 3) if (tp + fn) else None,
            "accuracy": round((tp + tn) / total_runs, 3) if total_runs else None,
            "query_accuracy": round(sum(x["pass"] for x in per_query) / len(per_query), 3)
            if per_query
            else None,
        }
        trig_dir = it_dir / "triggers"
        trig_dir.mkdir(parents=True, exist_ok=True)
        out_path = trig_dir / "results.json"
        with open(out_path, "w") as f:
            json.dump(
                {
                    "skill_name": "triage",
                    "model": args.model,
                    "threshold": THRESHOLD,
                    "results": per_query,
                    "summary": summary,
                },
                f,
                indent=2,
            )
        print(json.dumps(summary))


if __name__ == "__main__":
    main()

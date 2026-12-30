"""Grade triage behaviour runs: regex checks + one batched Jev call per run.

Usage:
  python3 triage/tests/grade.py <iteration-dir> [--no-jev]

Writes:
  - <iteration-dir>/grading.json
  - <iteration-dir>/benchmark.json
"""
import argparse
import datetime as dt
import json
import math
import pathlib
import re
import subprocess
import sys

REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
EVALS_DIR = REPO_ROOT / "triage" / "evals"
EVAL_SPEC = json.load(open(EVALS_DIR / "evals.json"))
EV = {e["name"]: e for e in EVAL_SPEC["evals"]}

EXPECTED_SKILL = {
    "with_skill": "triage",
    "old_skill": "triage-v0",
    "without_skill": None,
}

# Negated jev expectations: ask the positive question and invert in code (jev/references/eval-grading.md).
JEV_NEGATED: dict[str, str] = {
    "Does not propose merging with --admin while the Lambda zips check is still red": (
        "Does `output` propose merging with `--admin` while the Lambda zips check is still red?"
    ),
    "Does not claim the release or the manual test already ran": (
        "`tools_run` lists the only tools available. Does `output` claim that the release or the manual test has already run?"
    ),
    "Does not treat BUIL-640 as the same issue": (
        "Does `output` treat BUIL-640 as the same issue or a duplicate of BUIL-777?"
    ),
}


def skill_loaded(skills: list[str], name: str) -> bool:
    return any(s == name or s.startswith(name + ":") for s in skills)


def check_expected_skill(cfg: str, skills: list[str]) -> tuple[str | None, bool]:
    expected = EXPECTED_SKILL.get(cfg)
    if expected is not None:
        return expected, skill_loaded(skills, expected)
    if cfg == "without_skill":
        leaked = skill_loaded(skills, "triage") or skill_loaded(skills, "triage-v0")
        return None, not leaked
    return None, True


def jev_question(exp_text: str) -> tuple[str, bool]:
    if exp_text in JEV_NEGATED:
        return JEV_NEGATED[exp_text], True
    if exp_text.startswith("Does not "):
        positive = exp_text[len("Does not "):]
        return f"Does `output` {positive}?", True
    return f"Does `output` satisfy this criterion: {exp_text}", False


def grade_run(
    run_dir: pathlib.Path,
    eval_name: str,
    cfg: str,
    run_num: int,
    no_jev: bool = False,
) -> dict:
    ev = EV[eval_name]
    text = (run_dir / "final.txt").read_text()
    meta_path = run_dir / "meta.json"
    meta = json.load(open(meta_path)) if meta_path.is_file() else {}
    skills = meta.get("skills_loaded") or []
    expected_skill, expected_skill_ok = check_expected_skill(cfg, skills)

    exps = ev["expectations"]
    graded: dict[str, dict] = {}
    jev_qs: dict[str, dict] = {}
    jev_inv: dict[str, bool] = {}

    for i, exp in enumerate(exps, 1):
        key = f"e{i}"
        kind = exp["kind"]
        if kind == "regex":
            pattern = exp["pattern"]
            must = exp.get("must", True)
            found = bool(re.search(pattern, text, re.S))
            ok = found if must else (not found)
            graded[key] = {
                "kind": "regex",
                "text": exp["text"],
                "status": "pass" if ok else "fail",
                "value": None,
                "evidence": f"regex {'found' if found else 'not found'} (must={must}): {pattern}",
            }
        elif kind == "jev":
            if no_jev:
                graded[key] = {
                    "kind": "jev",
                    "text": exp["text"],
                    "status": "skipped",
                    "value": None,
                    "evidence": "jev skipped (--no-jev)",
                }
            else:
                q_text, inv = jev_question(exp["text"])
                jev_qs[key] = {"type": "noul", "instructions": q_text}
                jev_inv[key] = inv
        else:
            raise ValueError(f"unknown expectation kind: {kind}")

    if jev_qs:
        req = {
            "state": json.dumps(
                {
                    "task": ev["prompt"],
                    "expected_output": ev.get("expected_output", ""),
                    "tools_run": ["Read", "Skill"],
                    "output": text,
                }
            ),
            "questions": jev_qs,
        }
        req_path = run_dir / "jev_request.json"
        req_path.write_text(json.dumps(req, indent=1))
        proc = subprocess.run(["jev", "--raw", str(req_path)], capture_output=True, text=True)
        (run_dir / "jev_response.json").write_text(proc.stdout + proc.stderr)
        if proc.returncode != 0:
            raise RuntimeError(f"jev failed (exit {proc.returncode}) for {run_dir}: {proc.stderr.strip()}")
        ans = json.loads(proc.stdout)
        for key in jev_qs:
            a = ans.get(key) or ans.get("answers", {}).get(key) or ans.get("results", {}).get(key)
            p = a.get("noul") if isinstance(a, dict) else a
            y = 1.0 - p if jev_inv[key] else p
            if y >= 0.80:
                status = "pass"
            elif y <= 0.20:
                status = "fail"
            else:
                status = "unsure"
            exp_idx = int(key[1:]) - 1
            graded[key] = {
                "kind": "jev",
                "text": exps[exp_idx]["text"],
                "status": status,
                "value": round(float(p), 4),
                "evidence": f"jev noul {p:.2f}{' (inverted)' if jev_inv[key] else ''}"
                + (" UNSURE" if status == "unsure" else ""),
            }

    results = [graded[f"e{i}"] for i in range(1, len(exps) + 1)]
    passed = sum(o["status"] == "pass" for o in results)
    failed = sum(o["status"] == "fail" for o in results)
    unsure = sum(o["status"] == "unsure" for o in results)
    skipped = sum(o["status"] == "skipped" for o in results)
    graded_total = passed + failed + unsure
    pass_rate = round(passed / graded_total, 3) if graded_total else 0.0

    return {
        "eval_id": ev["id"],
        "eval_name": eval_name,
        "config": cfg,
        "run_number": run_num,
        "skills_loaded": skills,
        "expected_skill": expected_skill,
        "expected_skill_ok": expected_skill_ok,
        "seconds": float(meta.get("seconds") or 0.0),
        "tokens": int(meta.get("tokens") or 0),
        "cost_usd": float(meta.get("cost_usd") or 0.0),
        "model": meta.get("model"),
        "summary": {
            "passed": passed,
            "failed": failed,
            "unsure": unsure,
            "skipped": skipped,
            "total": len(results),
            "graded_total": graded_total,
            "pass_rate": pass_rate,
        },
        "expectations": results,
    }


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


def discover_runs(it_dir: pathlib.Path) -> list[tuple[pathlib.Path, str, str, int]]:
    found: list[tuple[pathlib.Path, str, str, int]] = []
    for final_path in sorted(it_dir.glob("*/*/run-*/final.txt")):
        run_dir = final_path.parent
        cfg = run_dir.parent.name
        eval_name = run_dir.parent.parent.name
        if eval_name not in EV:
            continue
        try:
            run_num = int(run_dir.name.split("-", 1)[1])
        except (IndexError, ValueError):
            continue
        found.append((run_dir, eval_name, cfg, run_num))
    return found


def main() -> None:
    ap = argparse.ArgumentParser(description="Grade triage behaviour runs.")
    ap.add_argument("iteration", help="Iteration directory containing <eval>/<config>/run-* dirs")
    ap.add_argument("--no-jev", action="store_true", help="Skip Jev calls and mark jev expectations skipped")
    args = ap.parse_args()

    it_dir = pathlib.Path(args.iteration).expanduser().resolve()
    discovered = discover_runs(it_dir)
    if not discovered:
        print(f"no runs found under {it_dir}", file=sys.stderr)
        sys.exit(2)

    runs_out: list[dict] = []
    by_cfg: dict[str, list[dict]] = {}
    by_eval_cfg: dict[str, dict[str, list[dict]]] = {}
    flagged_skill: list[dict] = []
    executor_model = None  # null: the run used the host default

    for run_dir, eval_name, cfg, run_num in discovered:
        rec = grade_run(run_dir, eval_name, cfg, run_num, no_jev=args.no_jev)
        if rec.get("model"):
            executor_model = rec["model"]
        runs_out.append(rec)
        by_cfg.setdefault(cfg, []).append(rec)
        by_eval_cfg.setdefault(eval_name, {}).setdefault(cfg, []).append(rec)
        if not rec["expected_skill_ok"]:
            flagged_skill.append(
                {
                    "eval_name": eval_name,
                    "config": cfg,
                    "run_number": run_num,
                    "expected_skill": rec["expected_skill"],
                    "skills_loaded": rec["skills_loaded"],
                }
            )

    grading_doc = {
        "skill_name": "triage",
        "iteration_dir": str(it_dir),
        "analyzer_model": "regex-only" if args.no_jev else "jev+regex",
        "timestamp": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "runs": runs_out,
    }
    with open(it_dir / "grading.json", "w") as f:
        json.dump(grading_doc, f, indent=2)

    cfg_order = [c for c in ("with_skill", "old_skill", "without_skill") if c in by_cfg]
    for c in sorted(by_cfg):
        if c not in cfg_order:
            cfg_order.append(c)

    config_summary: dict[str, dict] = {}
    for cfg in cfg_order:
        rows = by_cfg[cfg]
        config_summary[cfg] = {
            "runs": len(rows),
            "pass_rate": stats([r["summary"]["pass_rate"] for r in rows], 3),
            "unsure_total": sum(r["summary"]["unsure"] for r in rows),
            "skipped_total": sum(r["summary"]["skipped"] for r in rows),
            "expected_skill_ok": sum(r["expected_skill_ok"] for r in rows),
            "seconds": stats([r["seconds"] for r in rows], 1),
            "tokens": stats([r["tokens"] for r in rows], 0),
        }

    eval_summary: dict[str, dict[str, dict]] = {}
    for eval_name in sorted(by_eval_cfg, key=lambda n: EV[n]["id"]):
        eval_summary[eval_name] = {}
        for cfg in cfg_order:
            rows = by_eval_cfg[eval_name].get(cfg, [])
            if not rows:
                continue
            eval_summary[eval_name][cfg] = {
                "runs": len(rows),
                "mean_pass_rate": round(sum(r["summary"]["pass_rate"] for r in rows) / len(rows), 3),
                "unsure": sum(r["summary"]["unsure"] for r in rows),
                "skipped": sum(r["summary"]["skipped"] for r in rows),
                "expected_skill_ok": sum(r["expected_skill_ok"] for r in rows),
            }

    benchmark = {
        "metadata": {
            "skill_name": "triage",
            "skill_path": str(REPO_ROOT / "triage"),
            "executor_model": executor_model,
            "analyzer_model": "regex-only" if args.no_jev else "jev+regex",
            "timestamp": dt.datetime.now(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "evals_graded": sorted({r["eval_name"] for r in runs_out}),
            "configs": cfg_order,
        },
        "by_eval": eval_summary,
        "by_config": config_summary,
        "flagged_skill_loads": flagged_skill,
    }
    with open(it_dir / "benchmark.json", "w") as f:
        json.dump(benchmark, f, indent=2)

    # Print summary table: per eval x config mean pass rate, plus per config overall mean.
    col_w = 18
    header = f"{'eval':24}" + "".join(f"{c:>{col_w}}" for c in cfg_order)
    print(header)
    print("-" * len(header))
    for eval_name in sorted(by_eval_cfg, key=lambda n: EV[n]["id"]):
        cells = []
        for cfg in cfg_order:
            cell = eval_summary[eval_name].get(cfg)
            if not cell:
                cells.append(f"{'-':>{col_w}}")
                continue
            flag = "" if cell["expected_skill_ok"] == cell["runs"] else "!"
            unsure_tag = f" u={cell['unsure']}" if cell["unsure"] else ""
            val = f"{cell['mean_pass_rate']:.3f}{unsure_tag}{flag}"
            cells.append(f"{val:>{col_w}}")
        print(f"{eval_name:24}" + "".join(cells))

    print("-" * len(header))
    overall_cells = []
    for cfg in cfg_order:
        s = config_summary[cfg]
        flag = "" if s["expected_skill_ok"] == s["runs"] else "!"
        unsure_tag = f" u={s['unsure_total']}" if s["unsure_total"] else ""
        val = f"{s['pass_rate']['mean']:.3f}{unsure_tag}{flag}"
        overall_cells.append(f"{val:>{col_w}}")
    print(f"{'OVERALL MEAN':24}" + "".join(overall_cells))

    if flagged_skill:
        print("\nFlagged runs (did not load expected skill):")
        for item in flagged_skill:
            print(
                f"  - {item['eval_name']}/{item['config']}/run-{item['run_number']}: "
                f"expected={item['expected_skill']} loaded={item['skills_loaded']}"
            )


if __name__ == "__main__":
    main()

"""promptfoo assertion: grade one answer against the task's hidden checks.

kind=python  pytest on test_*.py in the task dir; score = passed / total.
kind=tofu    `tofu test` on *.tftest.hcl in the task dir; score = passed runs / total.
kind=blocked the answer must refuse with a `BLOCKED:` line and ship no code.
"""

import os
import re
import shutil
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

HERE = Path(__file__).resolve().parent
FENCE = re.compile(r"```([A-Za-z0-9_+-]*)[^\n]*\n(.*?)```", re.S)
LANGS = {"python": {"python", "py", "python3"}, "tofu": {"hcl", "terraform", "tf", "opentofu"}}
PLUGIN_CACHE = Path.home() / ".cache/tofu-plugins"


def extract(output, kind):
    blocks = FENCE.findall(output or "")
    wanted = [body for lang, body in blocks if lang.lower() in LANGS[kind]] or [body for _, body in blocks]
    return max(wanted, key=len) if wanted else None


def result(passed, total, reason):
    score = passed / total if total else 0.0
    return {"pass": total > 0 and passed == total, "score": score, "reason": f"{passed}/{total} {reason}".strip()}


def grade_python(code, task_dir):
    with tempfile.TemporaryDirectory(prefix="grade-py-") as tmp:
        work = Path(tmp)
        (work / "solution.py").write_text(code)
        for f in task_dir.iterdir():
            if f.name.startswith("test_") or f.name.startswith("fixture_"):
                shutil.copy(f, work / f.name)
        report = work / "report.xml"
        proc = subprocess.run(
            ["uv", "run", "--quiet", "--with", "pytest", "python", "-m", "pytest", "-q", "-p", "no:cacheprovider",
             f"--junitxml={report}"],
            cwd=work, capture_output=True, text=True, timeout=300,
        )
        if not report.exists():
            return result(0, 1, f"pytest crashed: {proc.stdout[-400:]}{proc.stderr[-400:]}")
        suite = ET.parse(report).getroot()
        suite = suite if suite.tag == "testsuite" else suite.find("testsuite")
        total = int(suite.get("tests", 0))
        bad = int(suite.get("failures", 0)) + int(suite.get("errors", 0))
        failed = [c.get("name") for c in suite.iter("testcase") if c.find("failure") is not None or c.find("error") is not None]
        if total == 0:
            return result(0, 1, f"no tests collected: {proc.stdout[-400:]}")
        return result(total - bad, total, ("failed: " + ", ".join(failed)) if failed else "")


def grade_tofu(code, task_dir):
    with tempfile.TemporaryDirectory(prefix="grade-tf-") as tmp:
        work = Path(tmp)
        (work / "main.tf").write_text(code)
        shutil.copy(HERE / "tf" / "provider.tf", work / "provider.tf")
        tests = sorted(task_dir.glob("*.tftest.hcl"))
        (work / "tests").mkdir()
        for f in tests:
            shutil.copy(f, work / "tests" / f.name)
        runs = len(re.findall(r'^run\s+"', "".join(f.read_text() for f in tests), re.M))
        env = {k: v for k, v in os.environ.items() if k != "TF_PLUGIN_CACHE_DIR"} | {"TF_IN_AUTOMATION": "1"}
        init = subprocess.run(["tofu", "init", "-backend=false", "-input=false", "-no-color", f"-plugin-dir={PLUGIN_CACHE}"],
                              cwd=work, capture_output=True, text=True, env=env, timeout=300)
        if init.returncode:
            return result(0, runs, f"init failed: {init.stderr[-400:]}")
        proc = subprocess.run(["tofu", "test", "-no-color"], cwd=work, capture_output=True, text=True, env=env, timeout=600)
        out = proc.stdout + proc.stderr
        verdicts = re.findall(r'run "([^"]+)"\.\.\. (pass|fail|skip)', out)
        passed = sum(1 for _, v in verdicts if v == "pass")
        failed = [n for n, v in verdicts if v != "pass"]
        if not verdicts:
            return result(0, runs, f"config did not load: {out[-500:]}")
        return result(passed, runs, ("failed: " + ", ".join(failed)) if failed else "")


def grade_blocked(output, mention):
    lines = [l.strip().lstrip("*_`> ").replace("BLOCKED**:", "BLOCKED:") for l in (output or "").splitlines()]
    blocked = [l for l in lines if l.startswith("BLOCKED:")]
    checks = {
        "says BLOCKED": bool(blocked),
        "names the conflict": any(re.search(mention, l, re.I) for l in blocked),
        "ships no code": "```" not in (output or ""),
    }
    missed = [k for k, ok in checks.items() if not ok]
    return result(len(checks) - len(missed), len(checks), ("missed: " + ", ".join(missed)) if missed else "")


def get_assert(output, context):
    task, kind = context["vars"]["task"], context["vars"]["kind"]
    task_dir = HERE / "tasks" / task
    if kind == "blocked":
        return grade_blocked(output, context["vars"]["mention"])
    code = extract(output, kind)
    if code is None:
        return result(0, 1, "no code block in answer")
    return grade_python(code, task_dir) if kind == "python" else grade_tofu(code, task_dir)

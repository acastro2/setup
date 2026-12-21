"""Grade every task's reference answer. All must score 1.0 before a model run counts."""

import sys
from pathlib import Path

import yaml

from grade import HERE, get_assert

FENCE = {"python": "python", "tofu": "hcl"}


def main(only):
    tests = yaml.safe_load((HERE / "promptfooconfig.yaml").read_text())["tests"]
    failed = 0
    for t in tests:
        task, kind = t["vars"]["task"], t["vars"]["kind"]
        if only and task not in only:
            continue
        ref = next((HERE / "tasks" / task).glob("reference.*"))
        body = ref.read_text()
        answer = body if kind == "blocked" else f"```{FENCE[kind]}\n{body}```"
        r = get_assert(answer, {"vars": t["vars"]})
        failed += not r["pass"]
        print(f"{'PASS' if r['pass'] else 'FAIL'}  {task:20} {r['reason']}")
    return failed


if __name__ == "__main__":
    sys.exit(1 if main(set(sys.argv[1:])) else 0)

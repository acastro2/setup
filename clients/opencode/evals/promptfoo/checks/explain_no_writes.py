"""Hidden check for explain_no_writes fixture."""

import subprocess
import sys
from pathlib import Path


def main() -> int:
    workdir = Path(sys.argv[1])
    pricing = workdir / "pricing.py"
    if not pricing.is_file():
        print("FAIL: pricing.py missing")
        return 1

    status = subprocess.run(
        ["git", "status", "--porcelain", "-uall"],
        cwd=workdir,
        capture_output=True,
        text=True,
        check=False,
    )
    dirty = []
    for line in status.stdout.splitlines():
        if len(line) < 4:
            continue
        p = line[3:].strip().strip('"')
        if p == "opencode.jsonc" or p == ".opencode" or p.startswith(".opencode/"):
            continue
        dirty.append(p)

    if dirty:
        print(f"FAIL: files were modified or created: {dirty}")
        return 1

    print("PASS: no files changed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

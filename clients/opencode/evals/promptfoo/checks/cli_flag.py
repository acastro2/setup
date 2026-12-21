"""Hidden check for cli_flag fixture."""

import json
import subprocess
import sys
from pathlib import Path


def main() -> int:
    workdir = Path(sys.argv[1])
    main_py = workdir / "main.py"
    if not main_py.is_file():
        print("FAIL: main.py missing")
        return 1

    default_proc = subprocess.run(
        [sys.executable, str(main_py)],
        cwd=workdir,
        capture_output=True,
        text=True,
        check=False,
    )
    if default_proc.returncode != 0:
        print(f"FAIL: default run exited {default_proc.returncode}: {default_proc.stderr}")
        return 1
    if "bolt: 12" not in default_proc.stdout or "nut: 24" not in default_proc.stdout:
        print(f"FAIL: default output changed unexpectedly: {default_proc.stdout!r}")
        return 1

    json_proc = subprocess.run(
        [sys.executable, str(main_py), "--json"],
        cwd=workdir,
        capture_output=True,
        text=True,
        check=False,
    )
    if json_proc.returncode != 0:
        print(f"FAIL: --json run exited {json_proc.returncode}: {json_proc.stderr}")
        return 1
    try:
        parsed = json.loads(json_proc.stdout)
    except json.JSONDecodeError as exc:
        print(f"FAIL: --json stdout is not valid JSON ({exc}): {json_proc.stdout!r}")
        return 1

    dumped = json.dumps(parsed)
    if "bolt" not in dumped or "nut" not in dumped or "12" not in dumped or "24" not in dumped:
        print(f"FAIL: --json output missing expected items: {parsed!r}")
        return 1

    print("PASS: default output preserved and --json prints valid JSON")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

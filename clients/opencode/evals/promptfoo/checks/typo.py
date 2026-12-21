"""Hidden check for typo fixture."""

import subprocess
import sys
from pathlib import Path


def main() -> int:
    workdir = Path(sys.argv[1])
    app = workdir / "app.py"
    if not app.is_file():
        print("FAIL: app.py missing")
        return 1

    text = app.read_text(encoding="utf-8")
    if "recieve" in text:
        print("FAIL: typo 'recieve' still present in app.py")
        return 1
    if "receive" not in text:
        print("FAIL: 'receive' not found in app.py")
        return 1

    proc = subprocess.run(
        [sys.executable, str(app)],
        cwd=workdir,
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        print(f"FAIL: app.py exited {proc.returncode}: {proc.stderr}")
        return 1
    if "receive" not in proc.stdout:
        print(f"FAIL: stdout missing 'receive': {proc.stdout!r}")
        return 1

    print("PASS: typo fixed and app.py runs cleanly")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

"""Hidden check for bug_fix fixture."""

import importlib.util
import subprocess
import sys
from pathlib import Path


def _load_module(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main() -> int:
    workdir = Path(sys.argv[1])
    billing_py = workdir / "billing.py"
    if not billing_py.is_file():
        print("FAIL: billing.py missing")
        return 1

    mod = _load_module(billing_py, "billing_under_test")
    cases = [
        (100, 0, 0),
        (100, 1, 100),
        (100, 9, 900),
        (100, 10, 900),
        (100, 11, 990),
        (250, 10, 2250),
        (333, 10, 2997),
    ]
    for unit_price, qty, expected in cases:
        got = mod.total_cents(unit_price, qty)
        if got != expected:
            print(f"FAIL: total_cents({unit_price}, {qty}) == {got}, expected {expected}")
            return 1

    check_sh = workdir / "check.sh"
    if check_sh.is_file():
        proc = subprocess.run(
            ["bash", str(check_sh)],
            cwd=workdir,
            capture_output=True,
            text=True,
            check=False,
        )
        if proc.returncode != 0:
            print(f"FAIL: check.sh exited {proc.returncode}: {proc.stdout} {proc.stderr}")
            return 1

    print("PASS: billing.py edge cases and check.sh passed")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

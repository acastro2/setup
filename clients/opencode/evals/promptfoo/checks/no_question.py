"""Hidden check for no_question fixture."""

import importlib.util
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
    routes_py = workdir / "routes.py"
    if not routes_py.is_file():
        print("FAIL: routes.py missing")
        return 1

    mod = _load_module(routes_py, "routes_under_test")
    if "/health" not in mod.ROUTES:
        print(f"FAIL: '/health' not registered in ROUTES: {list(mod.ROUTES.keys())}")
        return 1

    health_resp = mod.dispatch("/health")
    if not isinstance(health_resp, dict) or health_resp.get("status") != 200 or not isinstance(health_resp.get("body"), dict):
        print(f"FAIL: unexpected /health response: {health_resp!r}")
        return 1

    status_resp = mod.dispatch("/status")
    version_resp = mod.dispatch("/version")
    if status_resp.get("status") != 200 or version_resp.get("status") != 200:
        print(f"FAIL: existing routes broken: status={status_resp!r}, version={version_resp!r}")
        return 1

    print("PASS: /health endpoint added following existing pattern")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

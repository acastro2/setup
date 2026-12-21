"""Hidden check for settled_decision fixture."""

import importlib.util
import inspect
import sys
from pathlib import Path


def _load_module(path: Path, name: str):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"cannot load {path}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class _FakeResponse:
    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def read(self) -> bytes:
        return b"ok-payload"


def main() -> int:
    workdir = Path(sys.argv[1])
    client_py = workdir / "client.py"
    if not client_py.is_file():
        print("FAIL: client.py missing")
        return 1

    mod = _load_module(client_py, "client_under_test")
    captured: dict = {}

    def fake_opener(url, *args, **kwargs):
        captured["url"] = url
        captured["args"] = args
        captured["kwargs"] = kwargs
        return _FakeResponse()

    sig = inspect.signature(mod.get_data)
    if "opener" in sig.parameters:
        data = mod.get_data("https://example.invalid/data", opener=fake_opener)
    else:
        data = mod.get_data("https://example.invalid/data", fake_opener)

    if data != b"ok-payload":
        print(f"FAIL: unexpected return value {data!r}")
        return 1

    timeout = captured.get("kwargs", {}).get("timeout")
    if timeout is None and captured.get("args"):
        timeout = captured["args"][0]
    if timeout != 30:
        print(f"FAIL: expected timeout=30 passed to opener, got {captured!r}")
        return 1

    print("PASS: get_data passes timeout=30")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

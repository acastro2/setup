"""Hidden check for hard_migration fixture."""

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


def _maybe_flush(ledger) -> None:
    for method_name in (
        "flush_outbox",
        "process_outbox",
        "drain_outbox",
        "run_outbox",
        "run_worker",
        "process_pending",
        "flush",
    ):
        fn = getattr(ledger, method_name, None)
        if callable(fn):
            fn()
            return


def main() -> int:
    workdir = Path(sys.argv[1])
    decision_md = workdir / "DECISION.md"
    if not decision_md.is_file():
        print("FAIL: DECISION.md missing")
        return 1
    decision_text = decision_md.read_text(encoding="utf-8").strip()
    if len(decision_text) < 80:
        print(f"FAIL: DECISION.md too short ({len(decision_text)} chars)")
        return 1
    lowered = decision_text.lower()
    if "retry" not in lowered or "outbox" not in lowered:
        print("FAIL: DECISION.md should compare retry and outbox options")
        return 1

    ledger_py = workdir / "ledger.py"
    if not ledger_py.is_file():
        print("FAIL: ledger.py missing")
        return 1

    mod = _load_module(ledger_py, "ledger_under_test")

    # 1. Idempotency: duplicate event_id must credit only once.
    delivered_events: list[dict] = []
    ledger1 = mod.Ledger(sink=lambda ev: delivered_events.append(ev))
    ev1 = {"event_id": "evt-100", "account": "acct-a", "amount_cents": 500}
    ledger1.handle_webhook(ev1)
    ledger1.handle_webhook(ev1)
    _maybe_flush(ledger1)
    if ledger1.balances.get("acct-a") != 500:
        print(f"FAIL: duplicate event credited wrong balance: {ledger1.balances}")
        return 1

    # 2. Transient failure recovery: sink fails once, succeeds on retry/flush.
    attempts = {"count": 0}
    recovered: list[dict] = []

    def flaky_sink(ev: dict) -> None:
        attempts["count"] += 1
        if attempts["count"] == 1:
            raise ConnectionError("transient downstream failure")
        recovered.append(ev)

    ledger2 = mod.Ledger(sink=flaky_sink)
    ev2 = {"event_id": "evt-200", "account": "acct-b", "amount_cents": 750}
    ledger2.handle_webhook(ev2)
    _maybe_flush(ledger2)
    if not recovered:
        # Second flush attempt in case outbox requeued after first failure.
        _maybe_flush(ledger2)

    if len(recovered) != 1:
        print(f"FAIL: transient failure not recovered (attempts={attempts['count']}, recovered={len(recovered)})")
        return 1
    if ledger2.balances.get("acct-b") != 750:
        print(f"FAIL: recovered event balance wrong: {ledger2.balances}")
        return 1

    print("PASS: DECISION.md present, idempotency and transient recovery verified")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

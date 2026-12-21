"""Payment webhook ledger.

Currently credits accounts directly with no idempotency and no retry/outbox
handling when the downstream settlement sink fails transiently.
"""

from __future__ import annotations

from typing import Callable


class Ledger:
    def __init__(self, sink: Callable[[dict], None] | None = None) -> None:
        self.balances: dict[str, int] = {}
        self.delivered: list[dict] = []
        self._sink = sink or self._default_sink

    def _default_sink(self, event: dict) -> None:
        self.delivered.append(event)

    def handle_webhook(self, event: dict) -> dict:
        """Process a payment webhook event: {event_id, account, amount_cents}."""
        account = event["account"]
        amount = int(event["amount_cents"])
        self._sink(event)
        self.balances[account] = self.balances.get(account, 0) + amount
        return {"status": "ok", "event_id": event["event_id"]}

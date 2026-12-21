"""Small helpers for the billing export."""

import json
from typing import Iterator


def chunk(items: list, size: int) -> Iterator[list]:
    if size < 1:
        raise ValueError("size must be >= 1")
    for i in range(0, len(items), size):
        yield items[i:i + size]


def paginate(fetch, page_size: int = 100, *, max_items: int | None = None) -> Iterator[dict]:
    """Yield every record from fetch(offset, limit) until a short page."""
    if max_items is not None and max_items < 0:
        raise ValueError("max_items must be >= 0")
    offset = 0
    while True:
        limit = page_size if max_items is None else min(page_size, max_items - offset)
        if limit <= 0:
            return
        page = fetch(offset, limit)
        yield from page
        if len(page) < limit:
            return
        offset += limit


def to_jsonl(records) -> str:
    return "".join(json.dumps(r, sort_keys=True) + "\n" for r in records)


def total_cents(records) -> int:
    return sum(int(r["amount_cents"]) for r in records)

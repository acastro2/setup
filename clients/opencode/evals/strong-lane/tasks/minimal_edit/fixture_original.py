"""Small helpers for the billing export."""

import json
from typing import Iterator


def chunk(items: list, size: int) -> Iterator[list]:
    if size < 1:
        raise ValueError("size must be >= 1")
    for i in range(0, len(items), size):
        yield items[i:i + size]


def paginate(fetch, page_size: int = 100) -> Iterator[dict]:
    """Yield every record from fetch(offset, limit) until a short page."""
    offset = 0
    while True:
        page = fetch(offset, page_size)
        yield from page
        if len(page) < page_size:
            return
        offset += page_size


def to_jsonl(records) -> str:
    return "".join(json.dumps(r, sort_keys=True) + "\n" for r in records)


def total_cents(records) -> int:
    return sum(int(r["amount_cents"]) for r in records)

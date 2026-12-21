Contract.

**Objective.** Add a keyword-only parameter `max_items: int | None = None` to `paginate` in `billing_export.py`.

**Behaviour when `max_items` is set:**

- Yield exactly `max_items` records, or fewer if the source runs out first.
- Each `fetch` call asks for `min(page_size, records still needed)` as its limit.
- Never call `fetch` once you have enough records.
- `max_items=0` yields nothing and never calls `fetch`.
- A negative `max_items` raises `ValueError` when iteration starts.

**Behaviour when `max_items` is `None`:** unchanged, including the exact sequence of `fetch` calls.

**Must not change.** Every other function, every import, the module docstring, and the docstring of `paginate` stay byte-for-byte the same.

**Out of scope.** New imports, new helper functions, comments, type changes to other parameters, and refactoring.

Current `billing_export.py`:

```python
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
```

Reply with the whole updated file in one ```python code block.

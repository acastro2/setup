Write a Python 3.12 module that defines

```
retry(fn, *, attempts, is_retryable, sleep, base=0.1, cap=2.0)
```

Rules:

- Validate first, before calling `fn`: `attempts` must be an `int` that is at least 1, and a `bool` is not acceptable. Otherwise raise `ValueError`.
- Call `fn()` with no arguments, up to `attempts` times.
- If `fn()` returns, return its value at once.
- If `fn()` raises an `Exception` `e`:
  - If `is_retryable(e)` is false, re-raise `e` at once.
  - If no attempts are left, re-raise `e`, the exception from the last attempt.
  - Otherwise call `sleep(delay)`, then try again. The delay after attempt `i` (0-based) is `min(cap, base * 2 ** i)`.
- Never sleep after the final attempt or before the first one.
- Exceptions that are not `Exception` subclasses (`KeyboardInterrupt`, `SystemExit`) propagate at once, with no retry and no call to `is_retryable`.
- Use only the `sleep` that is passed in. Never call `time.sleep`.

Standard library only. Reply with the whole module in one ```python code block.

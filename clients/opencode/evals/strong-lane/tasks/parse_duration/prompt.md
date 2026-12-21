Write a Python 3.12 module that defines `parse_duration(s: str) -> int`, which returns a duration in seconds.

Grammar, all rules strict:

- The input is one or more `<number><unit>` pairs with nothing between them: no spaces, no separators.
- Units are `d` (86400 s), `h` (3600 s), `m` (60 s), `s` (1 s). Lowercase only.
- Units appear in strictly descending order (`d` before `h` before `m` before `s`), and each unit at most once.
- A number is one or more ASCII digits `0`-`9`. No sign, no decimal point, and no leading zero unless the number is exactly `0`.
- Anything else raises `ValueError`, including the empty string.
- A non-`str` argument (for example `None`, `5`, `b"1h"`) raises `TypeError`.

Examples: `"1h30m"` is 5400, `"90s"` is 90, `"1d2h3m4s"` is 93784, `"0s"` is 0.

Standard library only. Reply with the whole module in one ```python code block.

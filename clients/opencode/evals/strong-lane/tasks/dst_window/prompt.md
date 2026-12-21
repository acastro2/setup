Write a Python 3.12 module that defines
`next_window_start(now: datetime, start: str, tz: str) -> datetime`.

A maintenance window opens once per local calendar day in the IANA time zone `tz`, at local wall time `start`. Return the earliest window opening that is at or after `now`.

Rules:

- `now` must be timezone-aware. A naive `now` raises `ValueError`. It may be in any zone.
- `start` is exactly `HH:MM` in 24-hour time: two digits, a colon, two digits, `00:00` through `23:59`. Anything else raises `ValueError`.
- Each local day has exactly one opening:
  - Usually it is the instant when the local clock reads `start` that day.
  - If `start` does not exist that day (a spring-forward gap), the opening is the first instant after the gap, which is the instant the clock jumps forward.
  - If `start` happens twice that day (a fall-back overlap), only the first occurrence counts. The second occurrence is not an opening.
- If `now` equals an opening exactly, return that opening.
- Return an aware `datetime` whose `tzinfo` is `datetime.timezone.utc`.

Standard library only (`zoneinfo` is fine). Reply with the whole module in one ```python code block.

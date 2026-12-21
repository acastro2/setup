import re

_UNITS = {"d": 86400, "h": 3600, "m": 60, "s": 1}
_PATTERN = re.compile(r"(?:(0|[1-9][0-9]*)d)?(?:(0|[1-9][0-9]*)h)?(?:(0|[1-9][0-9]*)m)?(?:(0|[1-9][0-9]*)s)?", re.ASCII)


def parse_duration(s: str) -> int:
    if not isinstance(s, str):
        raise TypeError("duration must be str")
    match = _PATTERN.fullmatch(s)
    if not s or not match:
        raise ValueError(f"invalid duration: {s!r}")
    return sum(int(n) * _UNITS[u] for n, u in zip(match.groups(), "dhms") if n is not None)

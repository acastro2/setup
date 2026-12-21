import re
from datetime import datetime, time, timedelta, timezone
from zoneinfo import ZoneInfo

_HHMM = re.compile(r"([01][0-9]|2[0-3]):([0-5][0-9])", re.ASCII)


def _opening(day, at, zone):
    local = datetime.combine(day, at, tzinfo=zone)
    first = local.replace(fold=0)
    if first.astimezone(timezone.utc).astimezone(zone).replace(tzinfo=None) == local.replace(tzinfo=None):
        return first.astimezone(timezone.utc)
    # gap: walk forward minute by minute to the first real instant after it
    lo = (datetime.combine(day, at) - timedelta(hours=3)).replace(tzinfo=zone).astimezone(timezone.utc)
    t = lo
    while True:
        wall = t.astimezone(zone).replace(tzinfo=None)
        if wall >= datetime.combine(day, at):
            return t
        t += timedelta(minutes=1)


def next_window_start(now: datetime, start: str, tz: str) -> datetime:
    if now.tzinfo is None or now.utcoffset() is None:
        raise ValueError("now must be aware")
    m = _HHMM.fullmatch(start) if isinstance(start, str) else None
    if not m:
        raise ValueError(f"bad start: {start!r}")
    zone = ZoneInfo(tz)
    at = time(int(m.group(1)), int(m.group(2)))
    now_utc = now.astimezone(timezone.utc)
    day = now_utc.astimezone(zone).date() - timedelta(days=1)
    for _ in range(4):
        opening = _opening(day, at, zone)
        if opening >= now_utc:
            return opening
        day += timedelta(days=1)
    raise AssertionError("unreachable")

#!/usr/bin/env python3
"""desk's state and promise store. The model judges; this file keeps the rules that must not drift.

Two files, both under <vault>/Desk/ (private, Obsidian-synced, never in a repo):
  state.json     {"cursors": {source: value}, "canvas_id": str | null}
  promises.json  [ {id, who, what, due, source_url, kind, direction, created, status, closed_on, evidence, pinged_on} ]

Rules kept here, not in prose:
  - a cursor never moves back (an older value re-reads a window and re-files its promises)
  - one promise per source link (the same message never becomes two promises)
  - a closed promise keeps its record and the evidence that closed it
  - the canvas "Now" list holds at most NOW_CAP promises (direction="mine"); the rest go to "Later"
  - waiting-on items (direction="waiting") live in their own "# Waiting on" section and go stale after STALE_WORKING_DAYS working days or when overdue
  - a due promise is DMed at most once per day
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import tempfile
from datetime import date, datetime, timedelta
from pathlib import Path

NOW_CAP = 7
NOW_DAYS = 7  # due within this many days counts as Now
STALE_WORKING_DAYS = 3
DIRECTIONS = ("mine", "waiting")
SOURCE_SCHEMES = ("http://", "https://", "vault://", "obsidian://")


class DeskError(Exception):
    pass


def _read(path: Path, default):
    if not path.exists():
        return default
    try:
        return json.loads(path.read_text())
    except json.JSONDecodeError as error:
        raise DeskError(f"{path} is not valid JSON: {error}; fix it by hand") from error


def _write(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")
    with os.fdopen(fd, "w") as handle:
        json.dump(data, handle, indent=2, ensure_ascii=False)
        handle.write("\n")
    os.replace(tmp, path)
    if _read(path, None) != data:
        raise DeskError(f"{path} did not read back as written; do not trust this run")


def _order(value: str) -> tuple:
    """Cursors are an integer (a harness seq) or an ISO time with a zone. Compare like with like."""
    if value.isdigit():
        return ("int", int(value))
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as error:
        raise DeskError(f"cursor {value!r} is neither an integer nor an ISO time") from error
    if stamp.tzinfo is None:
        raise DeskError(f"cursor {value!r} has no time zone; a bare local time is ambiguous")
    return ("time", stamp)


def set_cursor(state_path: Path, source: str, value: str) -> dict:
    state = _read(state_path, {"cursors": {}, "canvas_id": None})
    old = state["cursors"].get(source)
    if old is not None:
        a, b = _order(str(old)), _order(value)
        if a[0] != b[0]:
            raise DeskError(f"cursor {source}: {value!r} is a different kind than the stored {old!r}")
        if b[1] < a[1]:
            raise DeskError(f"cursor {source}: {value!r} is older than the stored {old!r}; a cursor never moves back")
    else:
        _order(value)
    state["cursors"][source] = value
    _write(state_path, state)
    return state


def set_canvas(state_path: Path, canvas_id: str) -> dict:
    state = _read(state_path, {"cursors": {}, "canvas_id": None})
    state["canvas_id"] = canvas_id
    _write(state_path, state)
    return state


def _direction(item: dict) -> str:
    return item.get("direction", "mine")


def _working_days_between(start: date, end: date) -> int:
    if end <= start:
        return 0
    days = 0
    cur = start + timedelta(days=1)
    while cur <= end:
        if cur.weekday() < 5:
            days += 1
        cur += timedelta(days=1)
    return days


def add(
    promises_path: Path,
    who: str,
    what: str,
    source_url: str,
    kind: str,
    due: str | None,
    today: date,
    direction: str = "mine",
) -> dict:
    if direction not in DIRECTIONS:
        raise DeskError(f"direction must be one of {', '.join(DIRECTIONS)}, got {direction!r}")
    if not source_url.startswith(SOURCE_SCHEMES):
        raise DeskError("a promise needs a source link starting with http://, https://, vault://, or obsidian://")
    if due:
        date.fromisoformat(due)
    items = _read(promises_path, [])
    for item in items:
        if item["source_url"] == source_url:
            return item  # the same message is one promise; the caller sees it was already filed
    item = {
        "id": max((i["id"] for i in items), default=0) + 1,
        "who": who,
        "what": what,
        "due": due,
        "source_url": source_url,
        "kind": kind,
        "direction": direction,
        "created": today.isoformat(),
        "status": "open",
        "closed_on": None,
        "evidence": None,
        "pinged_on": None,
    }
    items.append(item)
    _write(promises_path, items)
    return item


def close(promises_path: Path, pid: int, evidence: str, dropped: bool, today: date) -> dict:
    if not evidence.strip():
        raise DeskError("closing a promise needs the evidence: the reply, PR, ticket move, or Alex's word")
    items = _read(promises_path, [])
    for item in items:
        if item["id"] == pid:
            if item["status"] != "open":
                raise DeskError(f"promise {pid} is already {item['status']}")
            item.update(status="dropped" if dropped else "done", closed_on=today.isoformat(), evidence=evidence)
            _write(promises_path, items)
            return item
    raise DeskError(f"no promise {pid}")


def _sort_key(item: dict) -> tuple:
    return (item["due"] is None, item["due"] or "", item["id"])


def split(items: list[dict], today: date) -> tuple[list[dict], list[dict]]:
    """Now = overdue or due within NOW_DAYS, soonest first, capped. Everything else open (mine) is Later."""
    open_items = sorted((i for i in items if i["status"] == "open" and _direction(i) == "mine"), key=_sort_key)
    horizon = today + timedelta(days=NOW_DAYS)
    soon = [i for i in open_items if i["due"] and date.fromisoformat(i["due"]) <= horizon]
    now = soon[:NOW_CAP]
    later = [i for i in open_items if i not in now]
    return now, later


def stale_waiting(items: list[dict], today: date) -> list[dict]:
    """Open waiting-on items that are overdue or created at least STALE_WORKING_DAYS working days ago."""
    hits = []
    for i in items:
        if i["status"] != "open" or _direction(i) != "waiting":
            continue
        overdue = bool(i["due"] and date.fromisoformat(i["due"]) < today)
        stale = _working_days_between(date.fromisoformat(i["created"]), today) >= STALE_WORKING_DAYS
        if overdue or stale:
            hits.append(i)
    return hits


def _line(item: dict, today: date, stale: bool = False) -> str:
    due = ""
    overdue = False
    if item["due"]:
        d = date.fromisoformat(item["due"])
        overdue = d < today
        due = " · **overdue**" if overdue else (" · **today**" if d == today else f" · due {d:%a %b %-d}")
    if stale and not overdue:
        due += " · **stale**"
    return f"- [ ] {item['what']} — *{item['who']}*{due} · [source]({item['source_url']})"


def canvas(items: list[dict], today: date) -> str:
    now, later = split(items, today)
    waiting = sorted((i for i in items if i["status"] == "open" and _direction(i) == "waiting"), key=_sort_key)
    stale_ids = {i["id"] for i in stale_waiting(items, today)}
    week_ago = today - timedelta(days=7)
    done = [i for i in items if i["status"] == "done" and i["closed_on"] and date.fromisoformat(i["closed_on"]) >= week_ago]
    parts = [f"Updated {today:%a %b %-d}. Only promises: someone asked you, or you promised someone."]
    parts += ["", f"# Now ({len(now)})"]
    parts += [_line(i, today) for i in now] or ["Nothing due this week."]
    parts += ["", f"# Later ({len(later)})"]
    parts += [_line(i, today) for i in later] or ["Nothing."]
    if waiting:
        parts += ["", f"# Waiting on ({len(waiting)})"]
        parts += [_line(i, today, stale=i["id"] in stale_ids) for i in waiting]
    if done:
        parts += ["", f"# Done this week ({len(done)})"]
        parts += [f"- [x] {i['what']} — *{i['who']}*" for i in done[-5:]]
    return "\n".join(parts) + "\n"


def due_now(promises_path: Path, today: date, mark: bool) -> list[dict]:
    items = _read(promises_path, [])
    hits = [i for i in items if i["status"] == "open" and i["due"] and date.fromisoformat(i["due"]) <= today and i["pinged_on"] != today.isoformat()]
    if mark and hits:
        for i in hits:
            i["pinged_on"] = today.isoformat()
        _write(promises_path, items)
    return hits


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description="desk state and promises")
    p.add_argument("--dir", required=True, help="<vault>/Desk")
    p.add_argument("--today", default=None, help="YYYY-MM-DD, for a re-run")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("show")
    c = sub.add_parser("cursor"); c.add_argument("source"); c.add_argument("value")
    cv = sub.add_parser("canvas-id"); cv.add_argument("canvas_id")
    a = sub.add_parser("add")
    for flag in ("--who", "--what", "--source-url", "--kind"):
        a.add_argument(flag, required=True)
    a.add_argument("--due", default=None)
    a.add_argument("--direction", choices=DIRECTIONS, default="mine")
    cl = sub.add_parser("close"); cl.add_argument("id", type=int); cl.add_argument("--evidence", required=True); cl.add_argument("--dropped", action="store_true")
    sub.add_parser("canvas")
    ls = sub.add_parser("list"); ls.add_argument("--direction", choices=DIRECTIONS, default=None)
    sub.add_parser("stale")
    d = sub.add_parser("due"); d.add_argument("--mark", action="store_true")
    args = p.parse_args(argv)

    root = Path(args.dir)
    state_path, promises_path = root / "state.json", root / "promises.json"
    today = date.fromisoformat(args.today) if args.today else date.today()
    try:
        if args.cmd == "show":
            out = {"state": _read(state_path, {"cursors": {}, "canvas_id": None}), "open": sum(1 for i in _read(promises_path, []) if i["status"] == "open")}
        elif args.cmd == "cursor":
            out = set_cursor(state_path, args.source, args.value)
        elif args.cmd == "canvas-id":
            out = set_canvas(state_path, args.canvas_id)
        elif args.cmd == "add":
            out = add(promises_path, args.who, args.what, args.source_url, args.kind, args.due, today, direction=args.direction)
        elif args.cmd == "close":
            out = close(promises_path, args.id, args.evidence, args.dropped, today)
        elif args.cmd == "canvas":
            print(canvas(_read(promises_path, []), today), end="")
            return 0
        elif args.cmd == "list":
            out = [i for i in _read(promises_path, []) if i["status"] == "open" and (args.direction is None or _direction(i) == args.direction)]
        elif args.cmd == "stale":
            out = stale_waiting(_read(promises_path, []), today)
        else:
            out = due_now(promises_path, today, args.mark)
    except DeskError as error:
        print(f"DESK FAILED: {error}", file=sys.stderr)
        return 1
    print(json.dumps(out, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())

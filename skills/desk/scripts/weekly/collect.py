#!/usr/bin/env python3
"""Collect the facts for one weekly report: the Mon-Fri window, desk's promises
(<vault>/Desk/promises.json), the Bard
notes written that week, the user's GitHub pull requests, and, when configured, how the team's
product moved (team PRs, saved Jira pages, saved Slack reads). Judgment stays with the model;
this script only gathers what can be counted, so two runs over the same week agree.

Usage:
  collect.py --vault <vault> [--date YYYY-MM-DD] [--no-github] [--jira FILE ...] [--slack FILE] > facts.json
Config (optional): ~/.config/weekly-report.json
    {"manager": "<first name>", "github_orgs": ["org", ...],
   "team": {"name": "<team name>", "org": "<github org>", "repos": ["<repo>", ...]},
   "start_week": "2026-W46", "week_tag_until": "2026-12-31"}
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from zoneinfo import ZoneInfo

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import desk  # noqa: E402  the promise store and its Now/Later rule

TZ = ZoneInfo("America/Chicago")
CONFIG = Path.home() / ".config" / "weekly-report.json"
PR_LIMIT = 200
RATE_TRIES, RATE_WAIT = 8, 20  # seconds; up to about 2.5 minutes of waiting in total
MAX_CALLS = 40  # per search, so a page that never fits cannot spend the whole rate limit
MIN_SPAN = dt.timedelta(minutes=15)  # a smaller range that still fills a page is named truncated
# A backlog cleanup closes many tickets within seconds of each other; that is not a week of work.
BULK_MIN = 10
BULK_GAP = dt.timedelta(seconds=60)


def week_window(day: dt.date) -> tuple[dt.date, dt.date]:
    """Mon-Fri of the week that holds `day`. A Saturday or Sunday belongs to the week that
    just ended, so a weekend run reports the finished week, not an empty new one."""
    monday = day - dt.timedelta(days=day.weekday())
    return monday, monday + dt.timedelta(days=4)


def iso_week_label(monday: dt.date) -> str:
    year, week, _ = monday.isocalendar()
    return f"{year}-W{week:02d}"


def in_window(day: dt.date, window: tuple[dt.date, dt.date]) -> bool:
    return window[0] <= day <= window[1]


def parse_promises(items: list[dict], window: tuple[dt.date, dt.date], today: dt.date) -> dict:
    """Read desk's promise store (<vault>/Desk/promises.json). Open promises keep the canvas
    horizon (Now or Later, by desk's own split); done ones count only when they closed inside
    the window. A dropped promise is not work done, so it never counts."""
    now, later = desk.split(items, today)
    def row(item: dict, horizon: str) -> dict:
        return {"line": f"{item['who']}: {item['what']}", "horizon": horizon, "priority": None,
                "due": item.get("due"), "source": item.get("source_url")}
    done = [{"line": f"{i['who']}: {i['what']}", "date": i["closed_on"], "source": i.get("source_url")}
            for i in items
            if i["status"] == "done" and i.get("closed_on") and in_window(dt.date.fromisoformat(i["closed_on"]), window)]
    return {"open": [row(i, "Now") for i in now] + [row(i, "Later") for i in later], "done": done}


def frontmatter(text: str) -> dict:
    if not text.startswith("---\n"):
        return {}
    block = text[4:].split("\n---", 1)[0]
    meta = {}
    for line in block.splitlines():
        if ":" in line and not line.startswith(" "):
            key, value = line.split(":", 1)
            meta[key.strip()] = value.strip().strip('"')
    return meta


def note_day(timestamp: str) -> dt.date | None:
    """A note's `timestamp` is ISO 8601 with Z or an offset; the report day is Chicago time."""
    try:
        moment = dt.datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=TZ)
    return moment.astimezone(TZ).date()


def bard_notes(bard_dir: Path, window: tuple[dt.date, dt.date]) -> list[dict]:
    notes = []
    for path in sorted(bard_dir.glob("*.md")):
        meta = frontmatter(path.read_text(errors="replace"))
        if meta.get("type") in (None, "hub", "board", "index", "reference"):
            continue
        day = note_day(meta.get("timestamp", ""))
        if day and in_window(day, window):
            notes.append({k: meta.get(k) for k in ("title", "type", "description", "up", "source", "resource")})
    return notes


def select_prs(raw: list[dict], window: tuple[dt.date, dt.date]) -> list[dict]:
    """Keep open PRs, and merged or closed ones only when they closed inside the window. An
    old PR that only got a comment this week is not this week's work. `state` from
    `gh search` already tells merged from closed-unmerged."""
    kept = []
    for p in raw:
        stamp = p.get("closedAt") or ""
        closed = stamp[:10] if stamp and not stamp.startswith("0001") else None
        if closed and not in_window(dt.date.fromisoformat(closed), window):
            continue
        kept.append({"repo": p["repository"]["nameWithOwner"], "number": p["number"], "title": p["title"],
                     "state": p["state"], "url": p["url"], "closed": closed})
    return kept


def week_bounds(window: tuple[dt.date, dt.date]) -> tuple[dt.datetime, dt.datetime]:
    """The report week as UTC instants: Monday 00:00 to Saturday 00:00, Chicago time."""
    start = dt.datetime.combine(window[0], dt.time(), TZ)
    end = dt.datetime.combine(window[1] + dt.timedelta(days=1), dt.time(), TZ)
    return start.astimezone(dt.timezone.utc), end.astimezone(dt.timezone.utc)


def search_span(run, cmd: list[str], flag: str, start: dt.datetime, end: dt.datetime,
                label: str, truncated: list[str], sleep=time.sleep) -> list[dict]:
    """Run one `gh search prs` over [start, end), split into Chicago days. GitHub returns at
    most one page, so a range that fills it is cut in half and searched again, in parallel,
    until every page fits. A range under MIN_SPAN that still fills a page, or one past
    MAX_CALLS, is named in `truncated`, so a lower bound never reads as a full count."""
    def stamp(t: dt.datetime) -> str:
        return t.astimezone(dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    def one(span: tuple[dt.datetime, dt.datetime]) -> list[dict]:
        rng = f"{stamp(span[0])}..{stamp(span[1] - dt.timedelta(seconds=1))}"
        for attempt in range(RATE_TRIES):
            proc = run([*cmd, f"{flag}={rng}", "--limit", str(PR_LIMIT)], capture_output=True, text=True, timeout=60)
            if proc.returncode == 0:
                return json.loads(proc.stdout or "[]")
            if "rate limit" not in proc.stderr.lower() or attempt == RATE_TRIES - 1:
                break
            sleep(RATE_WAIT)  # the search API allows 30 calls a minute; wait for the window to reset
        raise RuntimeError(proc.stderr.strip()[:300])
    spans, cut = [], start
    while cut < end:
        nxt = min(end, dt.datetime.combine(cut.astimezone(TZ).date() + dt.timedelta(days=1), dt.time(), TZ))
        spans.append((cut, nxt))
        cut = nxt
    found: dict[str, dict] = {}
    calls = 0
    with ThreadPoolExecutor(max_workers=2) as pool:
        while spans:
            if calls + len(spans) > MAX_CALLS:
                truncated += [f"{label} {stamp(span[0])} (call cap)" for span in spans]
                break
            calls += len(spans)
            again = []
            for span, page in zip(spans, pool.map(one, spans)):
                found.update({p["url"]: p for p in page})
                if len(page) >= PR_LIMIT:
                    if span[1] - span[0] > MIN_SPAN:
                        mid = span[0] + (span[1] - span[0]) / 2
                        again += [(span[0], mid), (mid, span[1])]
                    else:
                        truncated.append(f"{label} {stamp(span[0])}")
            spans = again
    return list(found.values())


def github_prs(window: tuple[dt.date, dt.date], orgs: list[str], run=subprocess.run) -> dict:
    """Authored and reviewed PRs touched or merged in the window. Read-only `gh search`.
    `--updated` matches only the last update, so a PR merged this week and commented on later
    needs the second, `--merged-at` search."""
    start, end = week_bounds(window)
    owners = [arg for org in orgs for arg in ("--owner", org)]
    truncated: list[str] = []
    def search(name: str, *flags: str) -> list[dict]:
        cmd = ["gh", "search", "prs", *flags, *owners, "--json", "repository,number,title,state,closedAt,url,updatedAt"]
        found: dict[str, dict] = {}
        for flag in ("--updated", "--merged-at"):
            found.update({p["url"]: p for p in search_span(run, cmd, flag, start, end, f"{name} {flag}", truncated)})
        return list(found.values())
    authored = search("authored", "--author", "@me")
    mine = {a["url"] for a in authored}
    reviewed = [p for p in search("reviewed", "--reviewed-by", "@me") if p["url"] not in mine]
    return {"authored": select_prs(authored, window), "reviewed": select_prs(reviewed, window),
            "truncated": truncated}


def team_prs(window: tuple[dt.date, dt.date], team: dict, mine_urls: set[str], run=subprocess.run) -> dict:
    """The team's merged and open PRs. Searches the whole org and filters to the team repos
    here: a long `--repo` list makes GitHub search return 0 rows with exit 0. The org merges
    about 200 PRs a day, so the search splits time until each page fits (search_span)."""
    repos = set(team["repos"])
    start, end = week_bounds(window)
    truncated: list[str] = []
    def search(name: str, flag: str, *flags: str) -> list[dict]:
        cmd = ["gh", "search", "prs", "--owner", team["org"], *flags,
               "--json", "repository,number,title,author,closedAt,url,isDraft,state"]
        rows = []
        for p in search_span(run, cmd, flag, start, end, f"team {name}", truncated):
            if p["repository"]["name"] not in repos:
                continue
            stamp = p.get("closedAt") or ""
            day = chicago_day(stamp) if stamp and not stamp.startswith("0001") else None
            if name == "merged" and not (day and window[0] <= day <= window[1]):
                continue
            rows.append({"repo": p["repository"]["name"], "number": p["number"], "title": p["title"],
                         "author": (p.get("author") or {}).get("login"), "url": p["url"],
                         "closed": day.isoformat() if day else None,
                         "draft": bool(p.get("isDraft")), "mine": p["url"] in mine_urls})
        return rows
    merged = search("merged", "--merged-at")
    open_ = search("open", "--updated", "--state", "open")
    return {"merged": merged, "open": open_, "truncated": truncated}


def chicago_day(stamp: str | None) -> dt.date | None:
    """Jira stamps look like 2026-11-13T09:19:03.024-0600; the report day is Chicago time."""
    return dt.datetime.fromisoformat(stamp).astimezone(TZ).date() if stamp else None


def find_bulk_runs(resolutions: list[tuple[str, dt.datetime]]) -> list[list[tuple[str, dt.datetime]]]:
    """Runs of at least BULK_MIN resolutions, each within BULK_GAP of the one before, in time order."""
    runs: list[list[tuple[str, dt.datetime]]] = []
    for item in sorted(resolutions, key=lambda r: r[1]):
        if runs and item[1] - runs[-1][-1][1] <= BULK_GAP:
            runs[-1].append(item)
        else:
            runs.append([item])
    return [run for run in runs if len(run) >= BULK_MIN]


def jira_node(node: dict, me: str | None) -> dict:
    """One search node as a row: the fields both Jira parsers share."""
    f = node["fields"]
    assignee = f.get("assignee")
    return {
        "key": node["key"], "summary": f["summary"], "type": f["issuetype"]["name"],
        "status": f["status"]["name"], "assignee": assignee["displayName"] if assignee else None,
        "url": node["webUrl"], "created": chicago_day(f["created"]),
        "resolved": chicago_day(f.get("resolutiondate")),
        "mine": bool(assignee) and bool(me) and assignee.get("accountId") == me}


def parse_jira_moved(pages: list[str]) -> dict:
    """Merge saved status-move search pages (`status CHANGED AFTER`) into one row per key, in
    first-seen order, with the status it has now. The JQL is the window, so no date filter here."""
    items: dict[str, dict] = {}
    total = 0
    for text in pages:
        data = json.loads(text)
        me = data.get("context", {}).get("atlassianAccountId")
        total = max(total, data["issues"].get("totalCount", 0))  # only the first page has it
        for node in data["issues"]["nodes"]:
            row = jira_node(node, me)
            items.setdefault(row["key"], {k: row[k] for k in ("key", "summary", "status", "assignee", "url", "mine")})
    return {"items": list(items.values()), "missing": max(0, total - len(items))}


def parse_jira(pages: list[str], window: tuple[dt.date, dt.date]) -> dict:
    """Merge saved `searchJiraIssuesUsingJql` pages into resolved, created and bug lists. `missing`
    counts issues the search reported but the pages did not carry, so a skipped page shows."""
    issues: dict[str, dict] = {}
    moments: dict[str, dt.datetime] = {}
    total = 0
    for text in pages:
        data = json.loads(text)
        me = data.get("context", {}).get("atlassianAccountId")
        total = max(total, data["issues"].get("totalCount", 0))  # only the first page has it
        for node in data["issues"]["nodes"]:
            if node["fields"].get("resolutiondate"):
                moments.setdefault(node["key"], dt.datetime.fromisoformat(node["fields"]["resolutiondate"]))
            issues.setdefault(node["key"], jira_node(node, me))
    def inside(day: dt.date | None) -> bool:
        return day is not None and in_window(day, window)
    items = list(issues.values())
    bulk_runs = find_bulk_runs([(k, m) for k, m in moments.items() if inside(issues[k]["resolved"])])
    bulk_keys = {k for run in bulk_runs for k, _ in run}
    for i in items:
        i["bulk"] = i["key"] in bulk_keys
    out = {"resolved": [i for i in items if inside(i["resolved"])],
           "created": [i for i in items if inside(i["created"])],
           "bugs": [i for i in items if i["type"] == "Bug" and (inside(i["created"]) or inside(i["resolved"]))]}
    for i in items:
        i["created"] = i["created"].isoformat()
        i["resolved"] = i["resolved"].isoformat() if i["resolved"] else None
    return {**out, "bulk_runs": [{"start": run[0][1].isoformat(), "count": len(run)} for run in bulk_runs],
            "total": total, "missing": max(0, total - len(items))}


def parse_slack(text: str) -> dict:
    """A saved paste of Slack reads: {"calls": [{"tool", "args", "content"}]}. Content stays verbatim."""
    calls = json.loads(text).get("calls")
    if not isinstance(calls, list) or not calls:
        raise ValueError("slack file needs a non-empty 'calls' list")
    for c in calls:
        if not (isinstance(c, dict) and isinstance(c.get("tool"), str)
                and isinstance(c.get("args"), dict) and isinstance(c.get("content"), str)):
            raise ValueError("each slack call needs tool (str), args (object), content (str)")
    return {"calls": len(calls), "items": [{k: c[k] for k in ("tool", "args", "content")} for c in calls]}


def team_facts(team: dict, window: tuple[dt.date, dt.date], facts: dict, args: argparse.Namespace) -> dict:
    """The team block and its gaps, in the order github, jira, slack, datadog."""
    gaps = []
    prs, prs_error = None, None
    if args.no_github:
        gaps.append("github: not fetched (--no-github)")
    else:
        mine = {p["url"] for p in (facts["github"] or {}).get("authored", [])}
        try:
            prs = team_prs(window, team, mine)
        except (RuntimeError, OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
            prs_error = str(exc)
            gaps.append(f"github: {prs_error}")
    # A broken paste file must cost only its own source, never Alex's own facts.
    jira = slack = moved = None
    if not args.jira:
        gaps.append("jira: not fetched")
    else:
        try:
            jira = parse_jira([p.read_text() for p in args.jira], window)
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            gaps.append(f"jira: unreadable page ({type(exc).__name__}: {exc})"[:300])
        else:
            if jira["missing"] > 0:
                gaps.append(f"jira: {jira['missing']} issues missing (pass every page; bulk flags are unreliable)")
    jira_moved = None
    if args.jira_moved:
        try:
            moved = parse_jira_moved([p.read_text() for p in args.jira_moved])
        except (OSError, ValueError, KeyError, TypeError, AttributeError) as exc:
            gaps.append(f"jira moved: unreadable page ({type(exc).__name__}: {exc})"[:300])
        else:
            if moved["missing"] > 0:
                gaps.append(f"jira moved: {moved['missing']} issues missing (pass every page)")
            if jira is None:
                jira_moved = moved
            else:
                jira["moved"] = moved
    if args.slack:
        try:
            slack = parse_slack(args.slack.read_text())
        except (OSError, ValueError, AttributeError) as exc:
            gaps.append(f"slack: unreadable file ({exc})"[:300])
    else:
        gaps.append("slack: not fetched")
    gaps.append("datadog: not fetched")
    return {"name": team.get("name"), "prs": prs, "prs_error": prs_error, "jira": jira, "jira_moved": jira_moved,
            "slack": slack, "gaps": gaps}


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--vault", type=Path, required=True)
    ap.add_argument("--date", type=dt.date.fromisoformat, default=None, help="any day in the week; default today")
    ap.add_argument("--no-github", action="store_true")
    ap.add_argument("--jira", type=Path, action="append", help="saved Jira search page; repeat per page")
    ap.add_argument("--jira-moved", type=Path, action="append",
                    help="saved Jira status-move search page; repeat per page")
    ap.add_argument("--slack", type=Path, help="saved Slack reads, JSON (desk intake)")
    args = ap.parse_args(argv)

    config = json.loads(CONFIG.read_text()) if CONFIG.exists() else {}
    today = dt.datetime.now(TZ).date()
    window = week_window(args.date or today)
    bard_dir = args.vault / "Bard"
    state_file = bard_dir / ".bard-state.json"
    state = json.loads(state_file.read_text()) if state_file.exists() else {}

    promises_file = args.vault / "Desk" / "promises.json"
    promises = json.loads(promises_file.read_text()) if promises_file.exists() else []
    board = parse_promises(promises, window, today)

    facts = {
        "week": iso_week_label(window[0]),
        "window": [window[0].isoformat(), window[1].isoformat()],
        "manager": config.get("manager"),
        "start_week": config.get("start_week"),
        "week_tag_until": config.get("week_tag_until"),
        "collected_at": dt.datetime.now(TZ).isoformat(timespec="seconds"),
        "bard_last_run": state.get("last_run"),
        "bard_fresh": bool(state.get("last_run")) and note_day(state["last_run"]) == today,
        "board": board,
        "notes": bard_notes(bard_dir, window),
        "github": None,
        "github_error": None,
        "team": None,
        "report_path": str(args.vault / "Reports" / "Weekly" / f"{iso_week_label(window[0])}.md"),
    }
    if not args.no_github:
        try:
            facts["github"] = github_prs(window, config.get("github_orgs", []))
        except (RuntimeError, OSError, subprocess.TimeoutExpired, json.JSONDecodeError) as exc:
            facts["github_error"] = str(exc)
    if config.get("team"):
        facts["team"] = team_facts(config["team"], window, facts, args)
    json.dump(facts, sys.stdout, indent=2, ensure_ascii=False)
    print()
    return 0


if __name__ == "__main__":
    sys.exit(main())

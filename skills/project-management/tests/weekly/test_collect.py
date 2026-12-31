"""The collector's counting rules: the week window, which promises count, and which notes
fall inside the week."""
from __future__ import annotations

import datetime as dt
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "scripts" / "weekly"))

import collect  # noqa: E402

WED = dt.date(2026, 11, 11)
WINDOW = (dt.date(2026, 11, 9), dt.date(2026, 11, 13))

def promise(pid: int, status: str = "open", closed_on: str | None = None, due: str | None = None) -> dict:
    return {"id": pid, "who": "Sam", "what": f"thing {pid}", "due": due, "source_url": f"https://s/{pid}",
            "kind": "slack", "created": "2026-11-01", "status": status, "closed_on": closed_on,
            "evidence": None, "pinged_on": None}


PROMISES = [promise(1, due="2026-11-12"), promise(2), promise(3, "done", "2026-11-12"),
            promise(4, "done", "2026-11-06"), promise(5, "dropped", "2026-11-10")]


def test_week_window_midweek_and_weekend() -> None:
    assert collect.week_window(WED) == WINDOW
    assert collect.week_window(dt.date(2026, 11, 9)) == WINDOW
    assert collect.week_window(dt.date(2026, 11, 15)) == WINDOW  # Sunday reports the week that ended
    assert collect.iso_week_label(WINDOW[0]) == "2026-W46"


def test_promises_split_now_and_later_and_count_done_in_the_window() -> None:
    board = collect.parse_promises(PROMISES, WINDOW, WED)
    assert [(o["line"], o["horizon"]) for o in board["open"]] == [("Sam: thing 1", "Now"), ("Sam: thing 2", "Later")]
    assert board["open"][0]["due"] == "2026-11-12" and board["open"][0]["source"] == "https://s/1"
    # last week's close and a dropped promise are not this week's work
    assert [(d["line"], d["date"]) for d in board["done"]] == [("Sam: thing 3", "2026-11-12")]


def test_main_reads_the_desk_store_and_survives_a_missing_one(tmp_path: Path, capsys) -> None:
    (tmp_path / "Bard").mkdir()
    assert collect.main(["--vault", str(tmp_path), "--date", "2026-11-11", "--no-github"]) == 0
    assert json.loads(capsys.readouterr().out)["board"] == {"open": [], "done": []}
    (tmp_path / "Desk").mkdir()
    (tmp_path / "Desk" / "promises.json").write_text(json.dumps(PROMISES))
    assert collect.main(["--vault", str(tmp_path), "--date", "2026-11-11", "--no-github"]) == 0
    assert [d["date"] for d in json.loads(capsys.readouterr().out)["board"]["done"]] == ["2026-11-12"]


def pr(url: str, state: str, closed: str = "") -> dict:
    return {"repository": {"nameWithOwner": "o/r"}, "number": 1, "title": url, "state": state,
            "url": url, "closedAt": closed or "0001-01-01T00:00:00Z"}


def test_prs_keep_open_and_closed_this_week_only() -> None:
    raw = [pr("open", "open"), pr("merged-now", "merged", "2026-11-12T10:00:00Z"),
           pr("merged-sept", "merged", "2026-09-03T10:00:00Z"), pr("dropped", "closed", "2026-11-10T10:00:00Z")]
    kept = collect.select_prs(raw, WINDOW)
    assert [(p["title"], p["state"], p["closed"]) for p in kept] == [
        ("open", "open", None), ("merged-now", "merged", "2026-11-12"), ("dropped", "closed", "2026-11-10")]


class Done:
    returncode, stderr = 0, ""

    def __init__(self, rows: list[dict]) -> None:
        self.stdout = json.dumps(rows)


def span_of(cmd: list[str], flag: str) -> tuple[dt.datetime, dt.datetime] | None:
    arg = next((c for c in cmd if c.startswith(flag + "=")), None)
    if arg is None:
        return None
    lo, hi = arg.split("=", 1)[1].split("..")
    return (dt.datetime.fromisoformat(lo.replace("Z", "+00:00")), dt.datetime.fromisoformat(hi.replace("Z", "+00:00")))


def test_a_full_page_is_split_until_each_half_fits() -> None:
    # Monday holds PR_LIMIT + 50 PRs: one search sees only a page, the two halves see all.
    monday = dt.datetime(2026, 11, 9, 6, tzinfo=dt.timezone.utc)
    rows = [pr(f"u{i}", "open") | {"at": monday + dt.timedelta(minutes=5 * i)} for i in range(collect.PR_LIMIT + 50)]
    def run(cmd, **_):
        span = span_of(cmd, "--updated")
        if "--author" not in cmd or span is None:
            return Done([])
        hits = [{k: v for k, v in r.items() if k != "at"} for r in rows if span[0] <= r["at"] <= span[1]]
        return Done(hits[: collect.PR_LIMIT])
    out = collect.github_prs(WINDOW, [], run=run)
    assert len(out["authored"]) == collect.PR_LIMIT + 50
    assert out["truncated"] == []


def test_a_page_that_stays_full_is_named_truncated() -> None:
    def run(cmd, **_):
        full = "--author" in cmd and span_of(cmd, "--updated") is not None
        return Done([pr(f"u{i}", "open") for i in range(collect.PR_LIMIT if full else 3)])
    out = collect.github_prs(WINDOW, [], run=run)
    assert out["truncated"] and all(t.startswith("authored --updated ") for t in out["truncated"])


def test_pr_merged_this_week_counts_even_if_updated_later() -> None:
    late = pr("merged-fri", "merged", "2026-11-13T20:00:00Z")
    def run(cmd, **_):
        merged_search = "--author" in cmd and span_of(cmd, "--merged-at") is not None
        return Done([late] if merged_search else [])
    out = collect.github_prs(WINDOW, [], run=run)
    assert [p["title"] for p in out["authored"]] == ["merged-fri"]


def test_bard_fresh_compares_with_the_real_day_not_the_report_week(tmp_path: Path, capsys) -> None:
    (tmp_path / "Bard").mkdir()
    now = dt.datetime.now(collect.TZ).isoformat(timespec="minutes")
    (tmp_path / "Bard" / ".bard-state.json").write_text(json.dumps({"last_run": now}))
    assert collect.main(["--vault", str(tmp_path), "--date", "2026-10-28", "--no-github"]) == 0
    assert json.loads(capsys.readouterr().out)["bard_fresh"] is True


def test_note_day_uses_chicago_time() -> None:
    assert collect.note_day("2026-11-14T03:00:00Z") == dt.date(2026, 11, 13)  # Friday evening in Chicago
    assert collect.note_day("2026-11-11T09:08:00-06:00") == WED
    assert collect.note_day("not a date") is None


def test_bard_notes_in_window_skip_hubs(tmp_path: Path) -> None:
    def note(name: str, kind: str, ts: str) -> None:
        (tmp_path / f"{name}.md").write_text(f'---\ntype: {kind}\ntitle: {name}\ntimestamp: {ts}\nup: "[[Hub]]"\n---\nbody\n')
    note("In", "decision", "2026-11-10T15:00:00Z")
    note("Old", "lesson", "2026-11-05T15:00:00Z")
    note("Hub", "hub", "2026-11-10T15:00:00Z")
    notes = collect.bard_notes(tmp_path, WINDOW)
    assert [n["title"] for n in notes] == ["In"]
    assert notes[0]["up"] == "[[Hub]]"


def test_facts_carry_when_they_were_collected(tmp_path: Path, capsys) -> None:
    (tmp_path / "Bard").mkdir()
    assert collect.main(["--vault", str(tmp_path), "--date", "2026-10-28", "--no-github"]) == 0
    stamp = dt.datetime.fromisoformat(json.loads(capsys.readouterr().out)["collected_at"])
    assert stamp.utcoffset() == dt.datetime.now(collect.TZ).utcoffset()
    assert abs((dt.datetime.now(collect.TZ) - stamp).total_seconds()) < 120

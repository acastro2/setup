"""The rules in desk.py that stop a silent repeat or a lost promise. Expected values come from the rule."""
from __future__ import annotations

import importlib.util
import json
from datetime import date
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "desk.py"
spec = importlib.util.spec_from_file_location("desk", SCRIPT)
desk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(desk)

TODAY = date(2026, 12, 4)
URL = "https://example.slack.com/archives/D1/p1"


def test_cursor_never_moves_back_and_a_refusal_leaves_the_file(tmp_path: Path) -> None:
    state = tmp_path / "state.json"
    desk.set_cursor(state, "slack", "2026-12-04T15:00:00Z")
    desk.set_cursor(state, "harness_shipped", "410000")
    before = state.read_text()
    with pytest.raises(desk.DeskError, match="never moves back"):
        desk.set_cursor(state, "slack", "2026-12-04T14:00:00Z")
    with pytest.raises(desk.DeskError, match="never moves back"):
        desk.set_cursor(state, "harness_shipped", "409999")
    assert state.read_text() == before


def test_one_source_link_is_one_promise_and_closing_keeps_the_record(tmp_path: Path) -> None:
    promises = tmp_path / "promises.json"
    first = desk.add(promises, "a platform lead", "Send the BCP numbers", URL, "slack", "2026-12-05", TODAY)
    again = desk.add(promises, "a platform lead", "Send BCP numbers (reworded)", URL, "slack", None, TODAY)
    assert again["id"] == first["id"]
    assert len(json.loads(promises.read_text())) == 1
    desk.close(promises, first["id"], "replied in the same DM", False, TODAY)
    [kept] = json.loads(promises.read_text())
    assert (kept["status"], kept["evidence"]) == ("done", "replied in the same DM")


def test_a_due_promise_is_dmed_once_per_day(tmp_path: Path) -> None:
    promises = tmp_path / "promises.json"
    desk.add(promises, "the manager", "Review the ADR", URL, "teams", "2026-12-03", TODAY)
    assert len(desk.due_now(promises, TODAY, mark=True)) == 1
    assert desk.due_now(promises, TODAY, mark=True) == []
    assert len(desk.due_now(promises, date(2026, 12, 5), mark=False)) == 1


def _item(pid: int, direction: str | None, created: str, due: str | None = None, status: str = "open") -> dict:
    item = {"id": pid, "who": "a platform lead", "what": f"thing {pid}", "due": due, "source_url": f"{URL}{pid}",
            "kind": "slack", "created": created, "status": status, "closed_on": None, "evidence": None, "pinged_on": None}
    if direction is not None:  # None = a record written before the direction field existed
        item["direction"] = direction
    return item


def test_direction_defaults_to_mine_and_source_urls_are_checked(tmp_path: Path) -> None:
    promises = tmp_path / "promises.json"
    waiting = desk.add(promises, "the manager", "Send the ADR", URL, "slack", None, TODAY, direction="waiting")
    plain = desk.add(promises, "me", "Send numbers", URL + "2", "slack", None, TODAY)
    assert (waiting["direction"], plain["direction"]) == ("waiting", "mine")
    with pytest.raises(desk.DeskError):
        desk.add(promises, "x", "y", URL + "3", "slack", None, TODAY, direction="other")
    for good in ("vault://Scribe/Meetings/Transcripts/standup.md", "obsidian://open?vault=v&file=standup", "http://example.com/a"):
        desk.add(promises, "x", "y", good, "teams", None, TODAY)
    for bad in ("/home/alex/notes.md", "ftp://example.com/a", "file:///tmp/a"):
        with pytest.raises(desk.DeskError):
            desk.add(promises, "x", "y", bad, "teams", None, TODAY)
    assert len(json.loads(promises.read_text())) == 5


def test_old_records_are_mine_and_waiting_never_takes_a_now_slot() -> None:
    legacy = _item(1, None, "2026-12-01", due="2026-12-05")
    crowd = [_item(10 + n, "waiting", "2026-12-03", due="2026-12-05") for n in range(desk.NOW_CAP + 1)]
    now, later = desk.split([legacy, *crowd], TODAY)
    assert [i["id"] for i in now + later] == [1]  # waiting items are not in Now or Later
    text = desk.canvas([legacy, *crowd], TODAY)
    now_part, rest = text.split("# Later", 1)
    assert "thing 1 " in now_part and "thing 10 " not in now_part
    assert f"# Waiting on ({desk.NOW_CAP + 1})" in text and "thing 10 " in text.split("# Waiting on", 1)[1]


def test_waiting_goes_stale_after_three_working_days_or_when_overdue() -> None:
    fri = "2026-12-04"
    items = [
        _item(1, "waiting", fri),                                      # stale on Wed, not on Tue
        _item(2, "waiting", "2026-12-08", due="2026-12-08"),           # overdue on Wed
        _item(3, "waiting", "2026-12-08", due="2026-12-09"),           # fresh, due today
        _item(4, "mine", fri, due="2026-12-01"),                       # mine is never waiting-on
        _item(5, "waiting", fri, status="done"),                       # closed
    ]
    assert desk.stale_waiting(items, date(2026, 12, 8)) == []  # Fri to Tue: Mon + Tue = 2 working days
    assert [i["id"] for i in desk.stale_waiting(items, date(2026, 12, 9))] == [1, 2]
    text = desk.canvas(items, date(2026, 12, 9))
    assert "thing 1 " in text and any("thing 1 " in ln and "**stale" in ln for ln in text.splitlines())
    assert any("thing 2 " in ln and ("**stale" in ln or "**overdue" in ln) for ln in text.splitlines())
    assert not any("thing 3 " in ln and ("**stale" in ln or "**overdue" in ln) for ln in text.splitlines())


def test_cli_adds_lists_and_flags_stale_waiting(tmp_path: Path, capsys: pytest.CaptureFixture[str]) -> None:
    base = ["--dir", str(tmp_path), "--today", "2026-12-04"]
    assert desk.main([*base, "add", "--who", "the manager", "--what", "Approve ADR", "--source-url", URL,
                      "--kind", "slack", "--direction", "waiting"]) == 0
    assert json.loads(capsys.readouterr().out)["direction"] == "waiting"
    assert desk.main([*base, "add", "--who", "me", "--what", "Send BCP", "--source-url", URL + "2", "--kind", "slack"]) == 0
    capsys.readouterr()
    assert desk.main([*base, "list", "--direction", "waiting"]) == 0
    assert [i["what"] for i in json.loads(capsys.readouterr().out)] == ["Approve ADR"]
    late = ["--dir", str(tmp_path), "--today", "2026-12-09"]
    assert desk.main([*late, "stale"]) == 0
    assert [i["what"] for i in json.loads(capsys.readouterr().out)] == ["Approve ADR"]

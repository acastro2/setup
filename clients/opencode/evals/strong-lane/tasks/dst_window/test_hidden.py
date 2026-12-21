from datetime import datetime, timedelta, timezone

import pytest

from solution import next_window_start

UTC = timezone.utc
CHI = "America/Chicago"


def utc(*args):
    return datetime(*args, tzinfo=UTC)


def check(now, start, tz, expected):
    got = next_window_start(now, start, tz)
    assert got == expected
    assert got.tzinfo == UTC


def test_plain_day_rolls_to_tomorrow():
    check(utc(2026, 6, 10, 12, 0), "02:00", CHI, utc(2026, 6, 11, 7, 0))


def test_later_today():
    check(utc(2026, 6, 10, 3, 0), "02:00", CHI, utc(2026, 6, 10, 7, 0))


def test_exact_match_returns_now():
    check(utc(2026, 6, 11, 7, 0), "02:00", CHI, utc(2026, 6, 11, 7, 0))


def test_now_in_other_zone():
    now = datetime(2026, 6, 10, 8, 0, tzinfo=timezone(timedelta(hours=1)))
    check(now, "02:00", CHI, utc(2026, 6, 10, 7, 0))


def test_spring_gap_mid():
    check(utc(2026, 3, 8, 0, 0), "02:30", CHI, utc(2026, 3, 8, 8, 0))


def test_spring_gap_edge():
    check(utc(2026, 3, 8, 0, 0), "02:00", CHI, utc(2026, 3, 8, 8, 0))


def test_day_after_gap_is_normal():
    check(utc(2026, 3, 8, 9, 0), "02:30", CHI, utc(2026, 3, 9, 7, 30))


def test_fall_overlap_first_occurrence():
    check(utc(2026, 11, 1, 0, 0), "01:30", CHI, utc(2026, 11, 1, 6, 30))


def test_fall_overlap_second_occurrence_is_not_a_window():
    check(utc(2026, 11, 1, 7, 0), "01:30", CHI, utc(2026, 11, 2, 7, 30))


def test_london_gap():
    check(utc(2026, 3, 28, 23, 0), "01:15", "Europe/London", utc(2026, 3, 29, 1, 0))


def test_midnight_start():
    check(utc(2026, 1, 15, 6, 0), "00:00", CHI, utc(2026, 1, 15, 6, 0))


def test_naive_now_rejected():
    with pytest.raises(ValueError):
        next_window_start(datetime(2026, 6, 10, 12, 0), "02:00", CHI)


@pytest.mark.parametrize("start", ["2:00", "24:00", "12:60", "12-30", "12:3", " 12:30", "12:30:00", "\u0661\u0662:30"])
def test_bad_start(start):
    with pytest.raises(ValueError):
        next_window_start(utc(2026, 6, 10, 12, 0), start, CHI)

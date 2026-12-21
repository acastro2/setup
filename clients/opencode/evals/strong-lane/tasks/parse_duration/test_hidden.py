import pytest

from solution import parse_duration


@pytest.mark.parametrize("text, seconds", [
    ("1h30m", 5400), ("90s", 90), ("2d", 172800), ("1d2h3m4s", 93784),
    ("0s", 0), ("10m", 600), ("1d4s", 86404), ("120m", 7200),
])
def test_valid(text, seconds):
    assert parse_duration(text) == seconds


@pytest.mark.parametrize("text", [
    "", "h", "1", "1h1h", "30m1h", "1H", " 1h", "1h ", "1h 30m", "-1h", "+1h",
    "01h", "00s", "1.5h", "\u0661h", "\uff11h", "1h30", "1x", "1h\n", "s1",
])
def test_invalid(text):
    with pytest.raises(ValueError):
        parse_duration(text)


@pytest.mark.parametrize("value", [None, 5, b"1h", ["1h"]])
def test_type(value):
    with pytest.raises(TypeError):
        parse_duration(value)

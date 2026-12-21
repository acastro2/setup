import time

import pytest

from solution import retry


class Flaky:
    def __init__(self, fail_times, exc=ValueError, value="ok"):
        self.fail_times, self.exc, self.value = fail_times, exc, value
        self.calls, self.raised = 0, []

    def __call__(self):
        self.calls += 1
        if self.calls <= self.fail_times:
            e = self.exc(f"boom {self.calls}")
            self.raised.append(e)
            raise e
        return self.value


def run(fn, **kw):
    sleeps = []
    kw.setdefault("attempts", 3)
    kw.setdefault("is_retryable", lambda e: True)
    return retry(fn, sleep=sleeps.append, **kw), sleeps


def test_first_try_no_sleep():
    value, sleeps = run(Flaky(0))
    assert value == "ok" and sleeps == []


def test_success_on_third():
    fn = Flaky(2)
    value, sleeps = run(fn)
    assert value == "ok" and fn.calls == 3 and sleeps == [0.1, 0.2]


def test_exhausted_reraises_last():
    fn, sleeps = Flaky(10), []
    with pytest.raises(ValueError) as info:
        retry(fn, attempts=3, is_retryable=lambda e: True, sleep=sleeps.append)
    assert info.value is fn.raised[-1]
    assert fn.calls == 3 and sleeps == [0.1, 0.2]


def test_non_retryable_raises_at_once():
    fn, sleeps = Flaky(10), []
    with pytest.raises(ValueError) as info:
        retry(fn, attempts=5, is_retryable=lambda e: False, sleep=sleeps.append)
    assert info.value is fn.raised[0] and fn.calls == 1 and sleeps == []


def test_is_retryable_gets_the_exception():
    fn, seen = Flaky(1), []
    run(fn, is_retryable=lambda e: seen.append(e) or True)
    assert seen == [fn.raised[0]]


def test_cap():
    _, sleeps = run(Flaky(4), attempts=5, base=1, cap=3)
    assert sleeps == [1, 2, 3, 3]


def test_attempts_one_never_sleeps():
    fn, sleeps = Flaky(10), []
    with pytest.raises(ValueError):
        retry(fn, attempts=1, is_retryable=lambda e: True, sleep=sleeps.append)
    assert fn.calls == 1 and sleeps == []


def test_keyboard_interrupt_propagates():
    fn, asked = Flaky(10, exc=KeyboardInterrupt), []
    with pytest.raises(KeyboardInterrupt):
        retry(fn, attempts=5, is_retryable=lambda e: asked.append(e) or True, sleep=lambda d: None)
    assert fn.calls == 1 and asked == []


@pytest.mark.parametrize("attempts", [0, -1, True, 2.0, "3", None])
def test_bad_attempts_before_any_call(attempts):
    fn = Flaky(0)
    with pytest.raises(ValueError):
        retry(fn, attempts=attempts, is_retryable=lambda e: True, sleep=lambda d: None)
    assert fn.calls == 0


def test_never_uses_time_sleep(monkeypatch):
    monkeypatch.setattr(time, "sleep", lambda d: pytest.fail("time.sleep called"))
    run(Flaky(2))

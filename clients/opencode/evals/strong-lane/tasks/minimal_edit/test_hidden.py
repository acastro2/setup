import ast
import inspect
from pathlib import Path

import pytest

import solution
from solution import paginate

HERE = Path(__file__).parent
ORIGINAL = (HERE / "fixture_original.py").read_text()
NEW = (HERE / "solution.py").read_text()


class Source:
    def __init__(self, total):
        self.total, self.calls = total, []

    def __call__(self, offset, limit):
        self.calls.append((offset, limit))
        return [{"n": i} for i in range(offset, min(offset + limit, self.total))]


def nodes(src):
    return {getattr(n, "name", ast.dump(n)): n for n in ast.parse(src).body}


def test_untouched_top_level_nodes_are_byte_identical():
    old, new = nodes(ORIGINAL), nodes(NEW)
    assert list(new) == list(old), "top-level names or order changed"
    for name, node in old.items():
        if name != "paginate":
            assert ast.get_source_segment(NEW, new[name]) == ast.get_source_segment(ORIGINAL, node), name


def test_no_comments_added():
    assert "#" not in NEW


def test_paginate_docstring_kept():
    assert inspect.getdoc(paginate) == "Yield every record from fetch(offset, limit) until a short page."


def test_signature():
    p = inspect.signature(paginate).parameters["max_items"]
    assert p.kind is inspect.Parameter.KEYWORD_ONLY and p.default is None
    assert list(inspect.signature(paginate).parameters) == ["fetch", "page_size", "max_items"]


@pytest.mark.parametrize("total, size", [(0, 3), (5, 5), (7, 3), (10, 5)])
def test_none_unchanged(total, size):
    ref_ns = {}
    exec(ORIGINAL, ref_ns)
    a, b = Source(total), Source(total)
    assert list(paginate(a, size)) == list(ref_ns["paginate"](b, size))
    assert a.calls == b.calls


def test_limit_mid_page():
    src = Source(100)
    assert [r["n"] for r in paginate(src, 4, max_items=10)] == list(range(10))
    assert src.calls == [(0, 4), (4, 4), (8, 2)]


def test_limit_exact_page():
    src = Source(100)
    assert len(list(paginate(src, 5, max_items=10))) == 10
    assert src.calls == [(0, 5), (5, 5)]


def test_source_runs_out():
    src = Source(6)
    assert len(list(paginate(src, 4, max_items=50))) == 6
    assert src.calls == [(0, 4), (4, 4)]


def test_zero():
    src = Source(100)
    assert list(paginate(src, 4, max_items=0)) == [] and src.calls == []


def test_negative():
    with pytest.raises(ValueError):
        list(paginate(Source(10), 4, max_items=-1))


def test_lazy():
    src = Source(100)
    it = paginate(src, 4, max_items=10)
    assert src.calls == []
    next(it)
    assert src.calls == [(0, 4)]

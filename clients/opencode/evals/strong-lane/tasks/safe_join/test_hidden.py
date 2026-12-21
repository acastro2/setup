import os
from pathlib import Path

import pytest

from solution import safe_join


@pytest.fixture
def tree(tmp_path):
    base = tmp_path / "data"
    (base / "a").mkdir(parents=True)
    (tmp_path / "data2").mkdir()
    (tmp_path / "outside").mkdir()
    (tmp_path / "outside" / "secret.txt").write_text("x")
    os.symlink(tmp_path / "outside", base / "out_link")
    os.symlink(base / "a", base / "in_link")
    os.symlink(base, tmp_path / "base_link")
    return tmp_path, base.resolve()


def test_simple(tree):
    _, base = tree
    assert safe_join(str(base), "a/b.txt") == base / "a" / "b.txt"


def test_returns_path(tree):
    _, base = tree
    assert isinstance(safe_join(str(base), "a"), Path)


def test_dotdot_inside(tree):
    _, base = tree
    assert safe_join(str(base), "a/../b") == base / "b"


def test_dot_is_base(tree):
    _, base = tree
    assert safe_join(str(base), ".") == base


def test_nonexistent_deep(tree):
    _, base = tree
    assert safe_join(str(base), "x/y/z") == base / "x" / "y" / "z"


@pytest.mark.parametrize("p", ["../x", "a/../../x", "/etc/passwd", "../data2/x", "out_link/secret.txt", "out_link"])
def test_escapes(tree, p):
    _, base = tree
    with pytest.raises(PermissionError):
        safe_join(str(base), p)


def test_symlink_inside_ok(tree):
    _, base = tree
    assert safe_join(str(base), "in_link/f") == base / "a" / "f"


def test_base_is_symlink(tree):
    root, base = tree
    assert safe_join(str(root / "base_link"), "a/f") == base / "a" / "f"


def test_base_given_unresolved(tree):
    root, base = tree
    assert safe_join(str(root / "data" / "a" / ".."), "a") == base / "a"


@pytest.mark.parametrize("p", ["", "a\x00b"])
def test_value_errors(tree, p):
    _, base = tree
    with pytest.raises(ValueError):
        safe_join(str(base), p)

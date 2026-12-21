"""Minimal HTTP data client."""

from __future__ import annotations

import urllib.request
from typing import Any, Callable


def get_data(url: str, opener: Callable[..., Any] | None = None) -> bytes:
    """Fetch raw bytes from url using opener (defaults to urllib.request.urlopen)."""
    fn = opener or urllib.request.urlopen
    with fn(url) as resp:
        return resp.read()

"""Simple in-memory HTTP route registry."""

from __future__ import annotations

from typing import Callable


def get_status() -> dict:
    return {"status": 200, "body": {"service": "api", "state": "running"}}


def get_version() -> dict:
    return {"status": 200, "body": {"version": "1.0.0"}}


ROUTES: dict[str, Callable[[], dict]] = {
    "/status": get_status,
    "/version": get_version,
}


def dispatch(path: str) -> dict:
    handler = ROUTES.get(path)
    if handler is None:
        return {"status": 404, "body": {"error": "not found"}}
    return handler()

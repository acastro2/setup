#!/usr/bin/env python3
"""Render a standalone Ops Console v2.3 executive portfolio HTML view.

Stdlib only. Validates schema, dates, stages, roles, brand colors, and URL schemes,
computes portfolio metrics, and writes an offline-capable HTML file with ResizeObserver
SVG charts, light/dark theme toggle, and print layout.
"""
from __future__ import annotations

import argparse
import csv
import datetime as dt
import html
import json
import math
import re
import sys
import urllib.parse
from pathlib import Path
from typing import Any

STAGES: tuple[str, ...] = (
    "1. Exploring",
    "2. Committed",
    "3. Delivering",
    "4. Delivered",
    "5. Stopped",
)
ROLES: tuple[str, ...] = ("Builds", "Influences", "Runs")

_CLOSED_STAGES = frozenset(("4. Delivered", "5. Stopped"))
_SPONSOR_REQUIRED_STAGES = frozenset(("2. Committed", "3. Delivering", "4. Delivered"))
_SCOPES = frozenset(("", "personal", "team"))
_HEX_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_URL_SCHEME_RE = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")
_UNSAFE_SCHEME_RE = re.compile(
    r"^(?:javascript|vbscript|data|file|blob|mailto|tel|about):", re.IGNORECASE
)

# Exact Ops Console v2.3 brand presets (ops-orange is hand-tuned; 10 generic hue presets).
_BRAND_PRESETS: dict[str, tuple[dict[str, dict[str, str]], bool]] = {
    "ops-orange": (
        {
            "light": {"signal": "#DA4800", "ink": "#A22B00", "on": "#111111"},
            "dark": {"signal": "#FF8642", "ink": "#FF9960", "on": "#111111"},
        },
        False,
    ),
    "red": (
        {
            "light": {"signal": "#D92D20", "ink": "#C8140B", "on": "#FFFFFF"},
            "dark": {"signal": "#F66E5D", "ink": "#FB8371", "on": "#111111"},
        },
        False,
    ),
    "amber": (
        {
            "light": {"signal": "#BD760A", "ink": "#8F5702", "on": "#111111"},
            "dark": {"signal": "#D78B2A", "ink": "#E4983A", "on": "#111111"},
        },
        False,
    ),
    "green": (
        {
            "light": {"signal": "#199A52", "ink": "#05743A", "on": "#111111"},
            "dark": {"signal": "#44B86F", "ink": "#53C57B", "on": "#111111"},
        },
        False,
    ),
    "teal": (
        {
            "light": {"signal": "#0E9488", "ink": "#0C7066", "on": "#111111"},
            "dark": {"signal": "#41B3A6", "ink": "#50C0B3", "on": "#111111"},
        },
        False,
    ),
    "cyan": (
        {
            "light": {"signal": "#0891B2", "ink": "#056E88", "on": "#111111"},
            "dark": {"signal": "#3BAECF", "ink": "#4BBADD", "on": "#111111"},
        },
        False,
    ),
    "blue": (
        {
            "light": {"signal": "#2563EB", "ink": "#1C59E0", "on": "#FFFFFF"},
            "dark": {"signal": "#6A9BFD", "ink": "#7FA9FD", "on": "#111111"},
        },
        False,
    ),
    "indigo": (
        {
            "light": {"signal": "#4F46E5", "ink": "#4F46E5", "on": "#FFFFFF"},
            "dark": {"signal": "#8792FF", "ink": "#96A2FE", "on": "#111111"},
        },
        False,
    ),
    "violet": (
        {
            "light": {"signal": "#7C3AED", "ink": "#7936E9", "on": "#FFFFFF"},
            "dark": {"signal": "#A486FD", "ink": "#AF98FE", "on": "#111111"},
        },
        False,
    ),
    "pink": (
        {
            "light": {"signal": "#DB2777", "ink": "#C30265", "on": "#FFFFFF"},
            "dark": {"signal": "#F06A99", "ink": "#F67FA6", "on": "#111111"},
        },
        False,
    ),
    "graphite": (
        {
            "light": {"signal": "#52525B", "ink": "#52525B", "on": "#FFFFFF"},
            "dark": {"signal": "#9D9DA7", "ink": "#AAAAB4", "on": "#111111"},
        },
        False,
    ),
}

_CSV_FIELD_MAP: dict[str, str] = {
    "row id": "row_id",
    "title": "title",
    "theme": "theme",
    "stage": "stage",
    "role": "role",
    "sponsor": "sponsor",
    "impact": "impact",
    "milestone": "milestone",
    "milestone date": "milestone_date",
    "start date": "start_date",
    "key artifact": "key_artifact",
    "execution link": "execution_link",
    "decisions": "decisions",
    "comment": "comment",
}
_CSV_REQUIRED_HEADERS: tuple[str, ...] = ("title", "stage")


class ViewError(ValueError):
    """Raised when the portfolio view, board, ledger, or brand fails validation."""


# ---------------------------------------------------------------------------
# Brand OKLCH derivation (exact port of derive() from ops-console-design)
# ---------------------------------------------------------------------------

def _hex2rgb(h: str) -> tuple[float, float, float]:
    s = h.lstrip("#")
    return (int(s[0:2], 16) / 255.0, int(s[2:4], 16) / 255.0, int(s[4:6], 16) / 255.0)


def _lin(c: float) -> float:
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _gam(x: float) -> float:
    return 12.92 * x if x <= 0.0031308 else 1.055 * (x ** (1.0 / 2.4)) - 0.055


def _lum(h: str) -> float:
    r, g, b = (_lin(c) for c in _hex2rgb(h))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def _contrast(a: str, b: str) -> float:
    x, y = _lum(a), _lum(b)
    return (max(x, y) + 0.05) / (min(x, y) + 0.05)


def _to_lch(hex_color: str) -> tuple[float, float, float]:
    r, g, b = (_lin(c) for c in _hex2rgb(hex_color))
    l_c = math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
    m_c = math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
    s_c = math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
    L = 0.2104542553 * l_c + 0.793617785 * m_c - 0.0040720468 * s_c
    a = 1.9779984951 * l_c - 2.428592205 * m_c + 0.4505937099 * s_c
    b_val = 0.0259040371 * l_c + 0.7827717662 * m_c - 0.808675766 * s_c
    return (L, math.hypot(a, b_val), math.atan2(b_val, a))


def _lch_rgb(L: float, C: float, h: float) -> tuple[float, float, float]:
    a = C * math.cos(h)
    b = C * math.sin(h)
    l_c = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m_c = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s_c = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
    return (
        4.0767416621 * l_c - 3.3077115913 * m_c + 0.2309699292 * s_c,
        -1.2684380046 * l_c + 2.6097574011 * m_c - 0.3413193965 * s_c,
        -0.0041960863 * l_c - 0.7034186147 * m_c + 1.707614701 * s_c,
    )


def _to_hex(L: float, C: float, h: float) -> str:
    while True:
        rgb = _lch_rgb(L, C, h)
        if C <= 0 or all(-0.0005 <= x <= 1.0005 for x in rgb):
            break
        C -= 0.004
    parts: list[str] = []
    for x in rgb:
        # Match JS Math.round (half toward +inf) rather than Python banker's rounding.
        v = int(math.floor(_gam(max(0.0, min(1.0, x))) * 255.0 + 0.5))
        parts.append(f"{max(0, min(255, v)):02X}")
    return "#" + "".join(parts)


def derive_brand(hex_color: str) -> dict[str, dict[str, str]]:
    """Derive light/dark signal, ink, and on-signal tokens from a #RRGGBB hex."""
    if not isinstance(hex_color, str) or not _HEX_RE.match(hex_color.strip()):
        raise ViewError(f"Invalid hex color {hex_color!r}; expected #RRGGBB.")
    L, C, h = _to_lch(hex_color.strip().upper())
    lb, db = "#EAEAE7", "#151719"

    l_val = L
    while l_val > 0.2 and _contrast(_to_hex(l_val, C, h), lb) < 3.0:
        l_val -= 0.01
    sig_l = _to_hex(l_val, C, h)

    li = min(l_val, 0.55)
    while li > 0.15 and _contrast(_to_hex(li, C, h), lb) < 4.8:
        li -= 0.01
    ink_l = _to_hex(li, C, h)

    d_val = max(L, 0.7)
    cd = min(C, 0.17)
    while d_val < 0.92 and _contrast(_to_hex(d_val, cd, h), db) < 6.0:
        d_val += 0.01
    sig_d = _to_hex(d_val, cd, h)
    ink_d = _to_hex(min(0.93, d_val + 0.04), min(cd, 0.15), h)

    def _on(c: str) -> str:
        return "#111111" if _contrast(c, "#111111") >= _contrast(c, "#FFFFFF") else "#FFFFFF"

    return {
        "light": {"signal": sig_l, "ink": ink_l, "on": _on(sig_l)},
        "dark": {"signal": sig_d, "ink": ink_d, "on": _on(sig_d)},
    }


def resolve_brand(brand: str | None) -> tuple[str, dict[str, dict[str, str]], bool]:
    """Resolve a preset name or #RRGGBB hex into (brand_name, palette, is_placeholder)."""
    if brand is None:
        raw = "ops-orange"
    elif isinstance(brand, str):
        raw = brand.strip() or "ops-orange"
    else:
        raise ViewError(f"Brand must be a string, got {type(brand).__name__}.")

    key = raw.lower()
    if key in _BRAND_PRESETS:
        palette, is_placeholder = _BRAND_PRESETS[key]
        return (
            key,
            {"light": dict(palette["light"]), "dark": dict(palette["dark"])},
            is_placeholder,
        )

    if _HEX_RE.match(raw):
        norm = raw.upper()
        return norm, derive_brand(norm), False

    presets = ", ".join(_BRAND_PRESETS)
    raise ViewError(f"Unknown brand {brand!r}. Use a preset ({presets}) or a #RRGGBB hex.")


# ---------------------------------------------------------------------------
# Validation & metrics
# ---------------------------------------------------------------------------

def _parse_iso_date(value: Any, field: str, *, required: bool = False) -> dt.date | None:
    if value is None or value == "":
        if required:
            raise ViewError(f"Missing required ISO date field {field!r}.")
        return None
    if isinstance(value, dt.date) and not isinstance(value, dt.datetime):
        return value
    if not isinstance(value, str):
        raise ViewError(f"Field {field!r} must be an ISO YYYY-MM-DD date string.")
    text = value.strip()
    if not text:
        if required:
            raise ViewError(f"Missing required ISO date field {field!r}.")
        return None
    if not _ISO_DATE_RE.match(text):
        raise ViewError(f"Invalid date {value!r} for {field!r}; expected YYYY-MM-DD.")
    try:
        return dt.date.fromisoformat(text)
    except ValueError as exc:
        raise ViewError(f"Invalid calendar date {value!r} for {field!r}.") from exc


def _validate_url(value: Any, field: str, *, allow_plain_text: bool = False) -> tuple[str, bool]:
    """Validate URL field. Returns (cleaned_text, is_url)."""
    if value is None or value == "":
        return "", False
    if not isinstance(value, str):
        raise ViewError(f"Field {field!r} must be a string.")
    text = value.strip()
    if not text:
        return "", False

    # Strip ASCII control chars & whitespace when checking for obfuscated schemes (e.g. java\tscript:).
    collapsed = re.sub(r"[\x00-\x20]+", "", text)
    if _UNSAFE_SCHEME_RE.match(collapsed):
        raise ViewError(f"Unsafe URL scheme in {field!r}: {text!r}. Only http:// and https:// are allowed.")

    looks_like_url = bool(_URL_SCHEME_RE.match(collapsed))
    if allow_plain_text and not looks_like_url:
        return text, False

    if any(ch.isspace() or ord(ch) < 32 or ord(ch) == 127 for ch in text):
        raise ViewError(f"URL in {field!r} contains whitespace or control characters: {text!r}.")
    parsed = urllib.parse.urlsplit(text)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise ViewError(f"Invalid URL in {field!r}: {text!r}. Only http:// and https:// URLs are allowed.")
    return text, True


def _as_opt_str(value: Any, field: str) -> str:
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ViewError(f"Field {field!r} must be a string.")
    return value.strip()


def _validate_row(raw: Any, index: int) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise ViewError(f"Row at index {index} must be an object.")
    stage = _as_opt_str(raw.get("stage"), f"rows[{index}].stage")
    if stage not in STAGES:
        raise ViewError(f"Invalid stage {stage!r} on row {index}; expected one of {', '.join(STAGES)}.")

    role = _as_opt_str(raw.get("role"), f"rows[{index}].role")
    if role and role not in ROLES:
        raise ViewError(f"Invalid role {role!r} on row {index}; expected one of {', '.join(ROLES)} or blank.")

    start_d = _parse_iso_date(raw.get("start_date"), f"rows[{index}].start_date", required=False)
    milestone_d = _parse_iso_date(raw.get("milestone_date"), f"rows[{index}].milestone_date", required=False)

    key_artifact, _ = _validate_url(raw.get("key_artifact"), f"rows[{index}].key_artifact", allow_plain_text=False)
    execution_link, exec_is_url = _validate_url(
        raw.get("execution_link"), f"rows[{index}].execution_link", allow_plain_text=True
    )

    decisions_raw = raw.get("decisions")
    decisions: list[dict[str, Any]] = []
    if decisions_raw is None or decisions_raw == "":
        pass
    elif isinstance(decisions_raw, str):
        raw_str = decisions_raw.strip()
        if raw_str:
            if _UNSAFE_SCHEME_RE.match(re.sub(r"[\x00-\x20]+", "", raw_str)):
                raise ViewError(
                    f"Unsafe URL scheme in 'rows[{index}].decisions': {raw_str!r}. Only http:// and https:// are allowed."
                )
            for part in [p.strip() for p in re.split(r"[\n;]+|,\s+", raw_str) if p.strip()]:
                cleaned, is_url = _validate_url(part, f"rows[{index}].decisions", allow_plain_text=True)
                decisions.append({"text": cleaned, "is_url": is_url})
    elif isinstance(decisions_raw, list):
        for j, item in enumerate(decisions_raw):
            if isinstance(item, dict):
                label = _as_opt_str(item.get("label") or item.get("text"), f"rows[{index}].decisions[{j}].label")
                url_val, is_url = _validate_url(
                    item.get("url"), f"rows[{index}].decisions[{j}].url", allow_plain_text=False
                )
                if url_val or label:
                    decisions.append({"text": label or url_val, "url": url_val, "is_url": is_url})
            else:
                cleaned, is_url = _validate_url(item, f"rows[{index}].decisions[{j}]", allow_plain_text=True)
                if cleaned:
                    decisions.append({"text": cleaned, "is_url": is_url})
    else:
        raise ViewError(f"Field 'rows[{index}].decisions' must be a string or list.")

    row_id = _as_opt_str(raw.get("row_id"), f"rows[{index}].row_id")
    return {
        "row_id": row_id,
        "title": _as_opt_str(raw.get("title"), f"rows[{index}].title"),
        "theme": _as_opt_str(raw.get("theme"), f"rows[{index}].theme"),
        "stage": stage,
        "role": role,
        "sponsor": _as_opt_str(raw.get("sponsor"), f"rows[{index}].sponsor"),
        "impact": _as_opt_str(raw.get("impact"), f"rows[{index}].impact"),
        "milestone": _as_opt_str(raw.get("milestone"), f"rows[{index}].milestone"),
        "start_date": start_d.isoformat() if start_d else "",
        "milestone_date": milestone_d.isoformat() if milestone_d else "",
        "key_artifact": key_artifact,
        "execution_link": execution_link,
        "execution_is_url": exec_is_url,
        "decisions": decisions,
        "comment": _as_opt_str(raw.get("comment"), f"rows[{index}].comment"),
    }


def compute_metrics(rows: list[dict[str, Any]], as_of: dt.date) -> dict[str, Any]:
    """Compute portfolio counts, overdue IDs (>7d past milestone), blank sponsors, themes, and roles."""
    if not isinstance(rows, list):
        raise ViewError("rows must be a list.")
    if not isinstance(as_of, dt.date) or isinstance(as_of, dt.datetime):
        raise ViewError("as_of must be a datetime.date.")

    stage_counts: dict[str, int] = {stage: 0 for stage in STAGES}
    role_counts: dict[str, int] = {role: 0 for role in ROLES}
    theme_map: dict[str, int] = {}
    overdue_ids: list[str] = []
    blank_sponsor_ids: list[str] = []
    active_count = 0

    for idx, row in enumerate(rows):
        if not isinstance(row, dict):
            raise ViewError(f"Row at index {idx} must be an object.")
        stage = _as_opt_str(row.get("stage"), f"rows[{idx}].stage")
        if stage not in STAGES:
            raise ViewError(f"Invalid stage {stage!r} on row {idx}.")
        stage_counts[stage] += 1

        role = _as_opt_str(row.get("role"), f"rows[{idx}].role")
        if role:
            if role not in ROLES:
                raise ViewError(f"Invalid role {role!r} on row {idx}.")
            role_counts[role] += 1

        theme = _as_opt_str(row.get("theme"), f"rows[{idx}].theme")
        if theme:
            theme_map[theme] = theme_map.get(theme, 0) + 1

        row_id = _as_opt_str(row.get("row_id"), f"rows[{idx}].row_id") or f"R-{idx + 1}"
        m_date = _parse_iso_date(row.get("milestone_date"), f"rows[{idx}].milestone_date", required=False)

        if stage not in _CLOSED_STAGES:
            active_count += 1
            if m_date is not None and (as_of - m_date).days > 7:
                overdue_ids.append(row_id)

        sponsor = _as_opt_str(row.get("sponsor"), f"rows[{idx}].sponsor")
        if stage in _SPONSOR_REQUIRED_STAGES and not sponsor:
            blank_sponsor_ids.append(row_id)

    theme_counts = sorted(theme_map.items(), key=lambda kv: (-kv[1], kv[0]))
    return {
        "stage_counts": stage_counts,
        "active_count": active_count,
        "overdue_ids": overdue_ids,
        "blank_sponsor_ids": blank_sponsor_ids,
        "theme_counts": theme_counts,
        "role_counts": role_counts,
    }


def _validate_view(view: Any) -> tuple[dict[str, Any], dt.date, str, dict[str, dict[str, str]], bool]:
    if not isinstance(view, dict):
        raise ViewError("View payload must be a JSON object.")

    title = _as_opt_str(view.get("title"), "title")
    if not title:
        raise ViewError("Field 'title' is required and must be a non-empty string.")

    as_of_date = _parse_iso_date(view.get("as_of"), "as_of", required=True)
    assert as_of_date is not None

    summary_raw = view.get("summary", [])
    if summary_raw is None:
        summary_raw = []
    if not isinstance(summary_raw, list):
        raise ViewError("Field 'summary' must be a list of strings (0 to 6 items).")
    if len(summary_raw) > 6:
        raise ViewError(f"Field 'summary' has {len(summary_raw)} items; maximum is 6.")
    summary: list[str] = []
    for idx, item in enumerate(summary_raw):
        if not isinstance(item, str):
            raise ViewError(f"summary[{idx}] must be a string.")
        if item.strip():
            summary.append(item.strip())

    brand_placeholder_raw = view.get("brand_placeholder", False)
    if brand_placeholder_raw is None:
        brand_placeholder_flag = False
    elif isinstance(brand_placeholder_raw, bool):
        brand_placeholder_flag = brand_placeholder_raw
    else:
        raise ViewError("Field 'brand_placeholder' must be a boolean.")

    brand_name, palette, is_placeholder = resolve_brand(view.get("brand"))
    is_placeholder = is_placeholder or brand_placeholder_flag

    scope = _as_opt_str(view.get("scope"), "scope")
    if scope not in _SCOPES:
        raise ViewError(f"Invalid scope {scope!r}; expected 'personal', 'team', or blank.")

    rows_raw = view.get("rows", [])
    if rows_raw is None:
        rows_raw = []
    if not isinstance(rows_raw, list):
        raise ViewError("Field 'rows' must be a list of row objects.")
    rows = [_validate_row(r, i) for i, r in enumerate(rows_raw)]
    seen_ids: set[str] = set()
    for idx, row in enumerate(rows):
        rid = row["row_id"]
        if rid:
            if rid in seen_ids:
                raise ViewError(f"Duplicate row_id {rid!r} on row {idx}.")
            seen_ids.add(rid)
    for idx, row in enumerate(rows):
        if not row["row_id"]:
            num = idx + 1
            while f"R-{num}" in seen_ids:
                num += 1
            rid = f"R-{num}"
            row["row_id"] = rid
            seen_ids.add(rid)

    moves_raw = view.get("stage_moves", [])
    if moves_raw is None:
        moves_raw = []
    if not isinstance(moves_raw, list):
        raise ViewError("Field 'stage_moves' must be a list.")
    stage_moves: list[dict[str, str]] = []
    for idx, mv in enumerate(moves_raw):
        if not isinstance(mv, dict):
            raise ViewError(f"stage_moves[{idx}] must be an object.")
        from_stage = _as_opt_str(mv.get("from_stage"), f"stage_moves[{idx}].from_stage")
        if from_stage and from_stage not in STAGES:
            raise ViewError(
                f"Invalid from_stage {from_stage!r} on stage_moves[{idx}]; expected one of {', '.join(STAGES)} or blank."
            )
        to_stage = _as_opt_str(mv.get("to_stage"), f"stage_moves[{idx}].to_stage")
        if to_stage and to_stage not in STAGES:
            raise ViewError(
                f"Invalid to_stage {to_stage!r} on stage_moves[{idx}]; expected one of {', '.join(STAGES)} or blank."
            )
        stage_moves.append(
            {
                "row_id": _as_opt_str(mv.get("row_id"), f"stage_moves[{idx}].row_id"),
                "title": _as_opt_str(mv.get("title"), f"stage_moves[{idx}].title"),
                "from_stage": from_stage,
                "to_stage": to_stage,
                "why": _as_opt_str(mv.get("why"), f"stage_moves[{idx}].why"),
            }
        )

    shipped_raw = view.get("shipped", [])
    if shipped_raw is None:
        shipped_raw = []
    if not isinstance(shipped_raw, list):
        raise ViewError("Field 'shipped' must be a list.")
    shipped: list[dict[str, Any]] = []
    for idx, item in enumerate(shipped_raw):
        if not isinstance(item, dict):
            raise ViewError(f"shipped[{idx}] must be an object.")
        refs_raw = item.get("refs", [])
        if refs_raw is None:
            refs_raw = []
        if not isinstance(refs_raw, list):
            raise ViewError(f"shipped[{idx}].refs must be a list.")
        refs: list[dict[str, str]] = []
        for j, ref in enumerate(refs_raw):
            if not isinstance(ref, dict):
                raise ViewError(f"shipped[{idx}].refs[{j}] must be an object.")
            url_val, _ = _validate_url(ref.get("url"), f"shipped[{idx}].refs[{j}].url", allow_plain_text=False)
            label = _as_opt_str(ref.get("label"), f"shipped[{idx}].refs[{j}].label") or url_val
            if url_val or label:
                refs.append({"label": label, "url": url_val})
        shipped.append(
            {
                "title": _as_opt_str(item.get("title"), f"shipped[{idx}].title"),
                "outcome": _as_opt_str(item.get("outcome"), f"shipped[{idx}].outcome"),
                "refs": refs,
            }
        )

    weekly_raw = view.get("weekly_movement", [])
    if weekly_raw is None:
        weekly_raw = []
    if not isinstance(weekly_raw, list):
        raise ViewError("Field 'weekly_movement' must be a list.")
    weekly_movement: list[dict[str, Any]] = []
    for idx, wk in enumerate(weekly_raw):
        if not isinstance(wk, dict):
            raise ViewError(f"weekly_movement[{idx}] must be an object.")
        label = _as_opt_str(wk.get("week"), f"weekly_movement[{idx}].week")
        if not label:
            raise ViewError(f"weekly_movement[{idx}].week must be a non-empty string.")
        sh_cnt = wk.get("shipped", 0)
        mv_cnt = wk.get("stage_moves", 0)
        if isinstance(sh_cnt, bool) or not isinstance(sh_cnt, int) or sh_cnt < 0:
            raise ViewError(f"weekly_movement[{idx}].shipped must be a non-negative integer.")
        if isinstance(mv_cnt, bool) or not isinstance(mv_cnt, int) or mv_cnt < 0:
            raise ViewError(f"weekly_movement[{idx}].stage_moves must be a non-negative integer.")
        weekly_movement.append({"week": label, "shipped": sh_cnt, "stage_moves": mv_cnt})

    artifact_url, _ = _validate_url(
        view.get("artifact_url"), "artifact_url", allow_plain_text=False
    )
    outlook_draft_url, _ = _validate_url(
        view.get("outlook_draft_url"), "outlook_draft_url", allow_plain_text=False
    )

    cleaned: dict[str, Any] = {
        "title": title,
        "as_of": as_of_date.isoformat(),
        "week": _as_opt_str(view.get("week"), "week"),
        "audience": _as_opt_str(view.get("audience"), "audience"),
        "scope": scope,
        "brand": brand_name,
        "brand_placeholder": is_placeholder,
        "artifact_url": artifact_url,
        "outlook_draft_url": outlook_draft_url,
        "summary": summary,
        "stage_moves": stage_moves,
        "shipped": shipped,
        "weekly_movement": weekly_movement,
        "rows": rows,
    }

    return cleaned, as_of_date, brand_name, palette, is_placeholder


# ---------------------------------------------------------------------------
# HTML rendering helpers
# ---------------------------------------------------------------------------

def _e(value: Any) -> str:
    return html.escape(str(value), quote=True)


def _safe_json_for_script(obj: Any) -> str:
    raw = json.dumps(obj, ensure_ascii=False, separators=(",", ":"))
    return (
        raw.replace("&", "\\u0026")
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def _stage_pill_html(stage: str) -> str:
    meta = {
        "1. Exploring": ("pill-muted", "○", "Exploring"),
        "2. Committed": ("pill-info", "○", "Committed"),
        "3. Delivering": ("pill-signal", "●", "Delivering"),
        "4. Delivered": ("pill-ok", "✓", "Delivered"),
        "5. Stopped": ("pill-crit", "✕", "Stopped"),
    }
    cls, sym, label = meta[stage]
    return f'<span class="pill {cls}"><span aria-hidden="true">{sym}</span> {_e(label)}</span>'


def _render_alerts(overdue_ids: list[str], blank_sponsor_ids: list[str]) -> str:
    parts: list[str] = []
    if overdue_ids:
        n = len(overdue_ids)
        noun = "initiative is" if n == 1 else "initiatives are"
        ids = ", ".join(overdue_ids)
        parts.append(
            '<div class="alert alert-warn" role="status">'
            '<span class="alert-tag">▲ WARN //</span> '
            f'<span>{n} open {noun} more than 7 days past milestone ({_e(ids)}). '
            "Update milestone dates or record a stage move.</span>"
            "</div>"
        )
    if blank_sponsor_ids:
        n = len(blank_sponsor_ids)
        noun = "initiative has" if n == 1 else "initiatives have"
        ids = ", ".join(blank_sponsor_ids)
        parts.append(
            '<div class="alert alert-warn" role="status">'
            '<span class="alert-tag">▲ WARN //</span> '
            f'<span>{n} committed or later {noun} a blank sponsor ({_e(ids)}). '
            "Confirm the accountable executive sponsor.</span>"
            "</div>"
        )
    return "\n".join(parts)


def _render_summary_block(view: dict[str, Any]) -> str:
    note = view["week"] or view["as_of"]
    if view["summary"]:
        items = "".join(
            f'<li><span class="arrow" aria-hidden="true">→</span><span>{_e(line)}</span></li>'
            for line in view["summary"]
        )
        summary_body = f'<ul class="summary-list">{items}</ul>'
    else:
        summary_body = '<p class="muted-note">No executive summary points recorded for this view.</p>'

    summary_panel = (
        '<div class="panel reveal">'
        f'<div class="strip"><span>Executive summary // <em class="strip-note">{_e(note)}</em></span>'
        f'<span class="strip-meta">{len(view["summary"])} pts</span></div>'
        f'<div class="panel-body">{summary_body}</div>'
        "</div>"
    )

    sub_panels: list[str] = []
    if view["stage_moves"]:
        move_items: list[str] = []
        for mv in view["stage_moves"]:
            badge = f'<span class="code-tag" translate="no">{_e(mv["row_id"])}</span> ' if mv["row_id"] else ""
            from_s = _e(mv["from_stage"]) if mv["from_stage"] else "New"
            to_s = _e(mv["to_stage"]) if mv["to_stage"] else "—"
            why_html = f'<p class="prose-line">{_e(mv["why"])}</p>' if mv["why"] else ""
            move_items.append(
                '<li class="move-item">'
                f'<div class="move-head">{badge}<strong class="item-title">{_e(mv["title"])}</strong></div>'
                f'<div class="move-transition"><span class="muted">{from_s}</span> '
                f'<span class="sig-ink" aria-hidden="true">→</span> <span>{to_s}</span></div>'
                f"{why_html}"
                "</li>"
            )
        n_mv = len(view["stage_moves"])
        sub_panels.append(
            '<div class="panel reveal">'
            f'<div class="strip"><span>Stage moves // <em class="strip-note">{n_mv} recorded</em></span>'
            '<span class="strip-meta">lifecycle</span></div>'
            f'<div class="panel-body"><ul class="stack-list">{"".join(move_items)}</ul></div>'
            "</div>"
        )

    if view["shipped"]:
        ship_items: list[str] = []
        for item in view["shipped"]:
            refs_parts: list[str] = []
            for ref in item["refs"]:
                if ref["url"]:
                    refs_parts.append(
                        f'<a class="ext-link" href="{_e(ref["url"])}" target="_blank" '
                        f'rel="noopener noreferrer">{_e(ref["label"])}</a>'
                    )
                else:
                    refs_parts.append(f'<span class="code-tag">{_e(ref["label"])}</span>')
            refs_html = f'<div class="ref-row">{" ".join(refs_parts)}</div>' if refs_parts else ""
            outcome_html = f'<p class="prose-line">{_e(item["outcome"])}</p>' if item["outcome"] else ""
            ship_items.append(
                '<li class="ship-item">'
                f'<div class="item-title">{_e(item["title"])}</div>'
                f"{outcome_html}{refs_html}"
                "</li>"
            )
        n_sh = len(view["shipped"])
        sub_panels.append(
            '<div class="panel reveal">'
            f'<div class="strip"><span>What shipped // <em class="strip-note">{n_sh} outcomes</em></span>'
            '<span class="strip-meta">verified</span></div>'
            f'<div class="panel-body"><ul class="stack-list">{"".join(ship_items)}</ul></div>'
            "</div>"
        )

    sub_grid = ""
    if sub_panels:
        grid_cls = "two-col" if len(sub_panels) == 2 else "one-col"
        sub_grid = f'<div class="{grid_cls} sub-gap">{"".join(sub_panels)}</div>'

    return f'<section aria-labelledby="sec-summary"><h2 id="sec-summary" class="sec-head">Executive briefing</h2>{summary_panel}{sub_grid}</section>'


def _render_stage_split_table(metrics: dict[str, Any], total: int) -> str:
    rows_html: list[str] = []
    for stage in STAGES:
        cnt = metrics["stage_counts"][stage]
        pct = f"{(cnt / total * 100.0):.0f}%" if total else "0%"
        rows_html.append(
            f"<tr><td>{_e(stage)}</td><td class=\"num\">{cnt}</td><td class=\"num\">{pct}</td></tr>"
        )
    return (
        '<details class="chart-table-wrap"><summary>Table view — stage split</summary>'
        '<div class="table-scroll"><table class="mini-table">'
        '<thead><tr><th scope="col">Stage</th><th scope="col" class="num">Count</th>'
        '<th scope="col" class="num">Share</th></tr></thead>'
        f'<tbody>{"".join(rows_html)}</tbody></table></div></details>'
    )


def _render_roadmap_table(rows: list[dict[str, Any]], overdue_set: set[str]) -> str:
    if not rows:
        return ""
    body: list[str] = []
    for row in rows:
        status = "▲ Overdue" if row["row_id"] in overdue_set else row["stage"]
        body.append(
            "<tr>"
            f'<td translate="no">{_e(row["row_id"])}</td>'
            f'<td>{_e(row["title"])}</td>'
            f'<td>{_e(status)}</td>'
            f'<td class="num">{_e(row["start_date"] or "—")}</td>'
            f'<td class="num">{_e(row["milestone_date"] or "—")}</td>'
            f'<td>{_e(row["milestone"] or "—")}</td>'
            "</tr>"
        )
    return (
        '<details class="chart-table-wrap"><summary>Table view — roadmap milestones</summary>'
        '<div class="table-scroll"><table class="mini-table">'
        '<thead><tr><th scope="col">ID</th><th scope="col">Initiative</th>'
        '<th scope="col">State</th><th scope="col" class="num">Start</th>'
        '<th scope="col" class="num">Milestone date</th><th scope="col">Milestone</th></tr></thead>'
        f'<tbody>{"".join(body)}</tbody></table></div></details>'
    )


def _render_mix_table(metrics: dict[str, Any]) -> str:
    theme_rows = "".join(
        f'<tr><td>{_e(theme)}</td><td class="num">{cnt}</td></tr>'
        for theme, cnt in metrics["theme_counts"]
    ) or '<tr><td colspan="2" class="muted">No themes recorded</td></tr>'
    role_total = sum(metrics["role_counts"].values())
    role_rows = "".join(
        f'<tr><td>{_e(role)}</td><td class="num">{metrics["role_counts"][role]}</td>'
        f'<td class="num">{(metrics["role_counts"][role] / role_total * 100.0):.0f}%</td></tr>'
        if role_total
        else f'<tr><td>{_e(role)}</td><td class="num">0</td><td class="num">0%</td></tr>'
        for role in ROLES
    )
    return (
        '<details class="chart-table-wrap"><summary>Table view — themes &amp; roles</summary>'
        '<div class="table-scroll"><table class="mini-table">'
        '<thead><tr><th scope="col">Theme</th><th scope="col" class="num">Initiatives</th></tr></thead>'
        f"<tbody>{theme_rows}</tbody></table>"
        '<table class="mini-table" style="margin-top:12px">'
        '<thead><tr><th scope="col">Role</th><th scope="col" class="num">Count</th>'
        '<th scope="col" class="num">Share</th></tr></thead>'
        f"<tbody>{role_rows}</tbody></table></div></details>"
    )


def _render_weekly_table(weekly: list[dict[str, Any]]) -> str:
    if not weekly:
        return ""
    rows = "".join(
        f'<tr><td translate="no">{_e(w["week"])}</td>'
        f'<td class="num">{w["shipped"]}</td><td class="num">{w["stage_moves"]}</td></tr>'
        for w in weekly
    )
    return (
        '<details class="chart-table-wrap"><summary>Table view — weekly movement</summary>'
        '<div class="table-scroll"><table class="mini-table">'
        '<thead><tr><th scope="col">Week</th><th scope="col" class="num">Shipped</th>'
        '<th scope="col" class="num">Stage moves</th></tr></thead>'
        f"<tbody>{rows}</tbody></table></div></details>"
    )


def _render_board_section(rows: list[dict[str, Any]], metrics: dict[str, Any]) -> str:
    overdue_set = set(metrics["overdue_ids"])
    blank_sponsor_set = set(metrics["blank_sponsor_ids"])
    total = len(rows)

    filters = [
        ("all", f"All ({total})", True),
        ("active", f'Active ({metrics["active_count"]})', False),
    ]
    for stage in STAGES:
        short = stage.split(". ", 1)[1]
        filters.append((stage, f'{short} ({metrics["stage_counts"][stage]})', False))

    filter_btns = "".join(
        f'<button type="button" class="filter-btn" data-filter="{_e(val)}" '
        f'aria-pressed="{"true" if pressed else "false"}">{_e(label)}</button>'
        for val, label, pressed in filters
    )

    body_rows: list[str] = []
    for row in rows:
        is_overdue = row["row_id"] in overdue_set
        is_blank_sponsor = row["row_id"] in blank_sponsor_set
        is_active = row["stage"] not in _CLOSED_STAGES

        title_cell = f'<div class="cell-title">{_e(row["title"] or "—")}</div>'
        if row["comment"]:
            title_cell += f'<div class="cell-comment">{_e(row["comment"])}</div>'

        status_parts = [_stage_pill_html(row["stage"])]
        if is_overdue:
            status_parts.append('<span class="pill pill-warn"><span aria-hidden="true">▲</span> Overdue</span>')
        status_cell = f'<div class="pill-stack">{"".join(status_parts)}</div>'

        if is_blank_sponsor:
            sponsor_cell = '<span class="pill pill-warn"><span aria-hidden="true">▲</span> Blank</span>'
        else:
            sponsor_cell = _e(row["sponsor"] or "—")

        ms_parts: list[str] = []
        if row["milestone"]:
            ms_parts.append(f'<div>{_e(row["milestone"])}</div>')
        if row["milestone_date"]:
            date_cls = "date-warn" if is_overdue else "muted"
            ms_parts.append(f'<div class="cell-date {date_cls}" translate="no">{_e(row["milestone_date"])}</div>')
        milestone_cell = "".join(ms_parts) or "—"

        links: list[str] = []
        if row["key_artifact"]:
            links.append(
                f'<a class="ext-link" href="{_e(row["key_artifact"])}" target="_blank" '
                'rel="noopener noreferrer">Artifact</a>'
            )
        if row["execution_link"]:
            if row["execution_is_url"]:
                links.append(
                    f'<a class="ext-link" href="{_e(row["execution_link"])}" target="_blank" '
                    'rel="noopener noreferrer">Tracker</a>'
                )
            else:
                links.append(f'<span class="code-tag" translate="no">{_e(row["execution_link"])}</span>')
        for dec in row["decisions"]:
            if dec.get("is_url"):
                href = dec.get("url") or dec["text"]
                links.append(
                    f'<a class="ext-link" href="{_e(href)}" target="_blank" '
                    f'rel="noopener noreferrer">{_e(dec["text"])}</a>'
                )
            else:
                links.append(f'<span class="code-tag">{_e(dec["text"])}</span>')
        links_cell = f'<div class="link-stack">{" ".join(links)}</div>' if links else '<span class="muted">—</span>'

        body_rows.append(
            f'<tr data-stage="{_e(row["stage"])}" data-active="{"1" if is_active else "0"}">'
            f'<td class="col-id" translate="no">{_e(row["row_id"])}</td>'
            f'<td class="col-title">{title_cell}</td>'
            f'<td translate="no">{_e(row["theme"] or "—")}</td>'
            f"<td>{status_cell}</td>"
            f'<td>{_e(row["role"] or "—")}</td>'
            f"<td>{sponsor_cell}</td>"
            f"<td>{milestone_cell}</td>"
            f'<td class="col-impact">{_e(row["impact"] or "—")}</td>'
            f"<td>{links_cell}</td>"
            "</tr>"
        )

    if body_rows:
        table_html = (
            '<div class="table-scroll">'
            '<table class="board-table" id="board-table">'
            "<thead><tr>"
            '<th scope="col">ID</th>'
            '<th scope="col">Initiative</th>'
            '<th scope="col">Theme</th>'
            '<th scope="col">Stage / Status</th>'
            '<th scope="col">Role</th>'
            '<th scope="col">Sponsor</th>'
            '<th scope="col">Milestone</th>'
            '<th scope="col">Impact</th>'
            '<th scope="col">Links</th>'
            "</tr></thead>"
            f'<tbody>{"".join(body_rows)}</tbody>'
            "</table></div>"
        )
    else:
        table_html = (
            '<div class="empty-state">'
            '<div class="empty-glyph" aria-hidden="true">[ ]</div>'
            '<div class="empty-title">No initiatives on the board</div>'
            '<p class="prose-line">Pass a board CSV via --board or include rows in the view JSON.</p>'
            "</div>"
        )

    return (
        '<section aria-labelledby="sec-board">'
        '<h2 id="sec-board" class="sec-head">Portfolio board</h2>'
        '<div class="filter-bar" role="group" aria-label="Filter initiatives by stage">'
        f"{filter_btns}"
        f'<span class="filter-status" id="filter-status" aria-live="polite">Showing {total} of {total}</span>'
        "</div>"
        '<div class="panel reveal">'
        f'<div class="strip"><span>Initiatives // <em class="strip-note">{total} rows</em></span>'
        '<span class="strip-meta">board</span></div>'
        f'<div class="panel-body panel-body-tight">{table_html}</div>'
        "</div>"
        "</section>"
    )


_CSS_TEMPLATE = r"""
:root {
  color-scheme: light;
  --mono: "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
  --sans: "Inter", system-ui, -apple-system, "Segoe UI", sans-serif;
  --sig-l: __SIG_L__; --ink-l: __INK_L__; --on-l: __ON_L__;
  --sig-d: __SIG_D__; --ink-d: __INK_D__; --on-d: __ON_D__;
  --bg: light-dark(#EAEAE7, #0D0E0F);
  --dot: light-dark(#C9C9C5, #25272A);
  --surface: light-dark(#F5F5F2, #151719);
  --sunken: light-dark(#E0E0DC, #090A0B);
  --fg: light-dark(#141414, #E3E5E8);
  --muted: light-dark(#575757, #8D939B);
  --line: light-dark(#141414, #454A52);
  --soft: light-dark(#C4C4BF, #2A2D32);
  --signal: light-dark(var(--sig-l), var(--sig-d));
  --signal-ink: light-dark(var(--ink-l), var(--ink-d));
  --on-signal: light-dark(var(--on-l), var(--on-d));
  --strip-signal: light-dark(var(--sig-d), var(--sig-l));
  --info: light-dark(#4A5568, #9AA4B2);
  --ok: light-dark(#1A7F37, #3FB950);
  --warn: light-dark(#8A5A00, #D29922);
  --crit: light-dark(#C62531, #F85149);
  --cat-1: light-dark(#0961BB, #1467C2);
  --cat-2: light-dark(#17B6A8, #00B0A2);
  --cat-3: light-dark(#7347AF, #794DB6);
  --cat-4: light-dark(#EB7C33, #E4762C);
  --cat-5: light-dark(#A43068, #AB366E);
  --t-instant: 80ms; --t-fast: 150ms; --t-base: 220ms; --t-slow: 360ms; --t-data: 600ms;
  --e-out: cubic-bezier(.2, .8, .2, 1);
  --e-in: cubic-bezier(.4, 0, 1, 1);
  --e-move: cubic-bezier(.6, 0, .2, 1);
}
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { color-scheme: dark; } }
:root[data-theme="dark"] { color-scheme: dark; }
:root[data-mode="light"] { color-scheme: light; }
:root[data-mode="dark"] { color-scheme: dark; }

*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
@media (pointer: fine) { html { overscroll-behavior: none; } }

body {
  margin: 0;
  background-color: var(--bg);
  color: var(--fg);
  font: 400 0.86rem/1.65 var(--mono);
  min-height: 100vh;
}

.skip-link {
  position: absolute;
  left: -9999px;
  top: 8px;
  z-index: 100;
  background: var(--fg);
  color: var(--bg);
  padding: 8px 14px;
  border-radius: 999px;
  font: 500 0.75rem/1 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  text-decoration: none;
}
.skip-link:focus-visible { left: 16px; }

:focus-visible {
  outline: 2px solid var(--signal);
  outline-offset: 2px;
}

button, a, summary { touch-action: manipulation; -webkit-tap-highlight-color: transparent; }

/* Sticky top bar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 40;
  background: var(--surface);
  border-bottom: 1px solid var(--line);
  padding: 10px max(16px, env(safe-area-inset-right, 0px)) 10px max(16px, env(safe-area-inset-left, 0px));
}
.topbar-inner {
  max-width: 1120px;
  margin: 0 auto;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}
.topbar-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  flex-wrap: wrap;
}
.topbar-title {
  font-weight: 500;
  font-size: 0.86rem;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 34ch;
}
.meta-chip {
  font: 500 0.7rem/1 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
  border: 1px solid var(--soft);
  border-radius: 999px;
  padding: 4px 9px;
  white-space: nowrap;
}
.meta-chip-brand {
  border-color: var(--signal);
  color: var(--signal-ink);
  background: color-mix(in srgb, var(--signal) 12%, var(--surface));
}
.topbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 36px;
  padding: 0 14px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--fg);
  font: 500 0.7rem/1 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  text-decoration: none;
  white-space: nowrap;
  cursor: pointer;
  transition: transform var(--t-instant) var(--e-out), background-color var(--t-fast) var(--e-out), color var(--t-fast) var(--e-out);
}
.btn:hover { background: var(--sunken); }
.btn:active { transform: translateY(1px); }
@media (pointer: coarse) { .btn { min-height: 44px; padding: 0 16px; } }

/* Ops Console v2.3 Theme Toggle */
.theme-btn {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--fg);
  cursor: pointer;
  flex: none;
  transition: transform 80ms cubic-bezier(.2, .8, .2, 1);
}
.theme-btn:hover { background: var(--sunken); }
.theme-btn:active { transform: translateY(1px) scale(.96); }
@media (pointer: coarse) { .theme-btn { width: 44px; height: 44px; } }
.theme-btn svg {
  width: 20px;
  height: 20px;
  fill: none;
  stroke: currentColor;
  stroke-width: 1.5;
  stroke-linecap: round;
  stroke-linejoin: round;
  overflow: visible;
}
.theme-btn .core, .theme-btn .rays line {
  transform-box: view-box;
  transform-origin: 12px 12px;
  transition: transform 220ms cubic-bezier(.6, 0, .2, 1), opacity 150ms;
}
.theme-btn .rays line { transition-delay: calc(var(--i) * 18ms + 120ms); }
.theme-btn .core { transition-delay: 120ms; }
.theme-btn .moon {
  stroke-dasharray: 1;
  stroke-dashoffset: 1;
  transition: stroke-dashoffset 220ms cubic-bezier(.4, 0, 1, 1);
}
.theme-btn[aria-pressed="true"] .core { transform: scale(.4); opacity: 0; transition-delay: 0ms; }
.theme-btn[aria-pressed="true"] .rays line { transform: scale(.45); opacity: 0; transition-delay: calc(var(--i) * 18ms); }
.theme-btn[aria-pressed="true"] .moon {
  stroke-dashoffset: 0;
  transition: stroke-dashoffset 360ms cubic-bezier(.6, 0, .2, 1) 140ms;
}
::view-transition-old(root), ::view-transition-new(root) { animation: none; mix-blend-mode: normal; }
::view-transition-new(root) { animation: theme-reveal 360ms cubic-bezier(.6, 0, .2, 1); }
@keyframes theme-reveal {
  from { clip-path: circle(0 at var(--vx, 100%) var(--vy, 0)); }
  to { clip-path: circle(150vmax at var(--vx, 100%) var(--vy, 0)); }
}

/* Main shell */
.shell {
  max-width: 1120px;
  margin: 0 auto;
  padding: 24px 16px 48px;
  display: flex;
  flex-direction: column;
  gap: 24px;
}

section { display: flex; flex-direction: column; gap: 16px; }

.sec-head {
  margin: 0;
  font: 500 1rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  scroll-margin-top: 72px;
  text-wrap: balance;
}
.sec-head::before { content: "## "; color: var(--signal); }

/* Console header */
.panel {
  background: var(--surface);
  border: 1px dashed var(--line);
  border-radius: 3px;
  min-width: 0;
}
.console-header { padding: 20px 18px; display: flex; flex-direction: column; gap: 12px; }
.eyebrow {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  font: 500 0.7rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
}
.led {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: var(--signal);
  animation: pulse 2s ease-in-out infinite;
  flex: none;
}
h1.display-title {
  margin: 0;
  font: 500 clamp(1.6rem, 3.2vw, 2.5rem)/1.15 var(--mono);
  letter-spacing: -0.03em;
  text-wrap: balance;
  overflow-wrap: anywhere;
}
.prompt { color: var(--signal); }
.cursor {
  display: inline-block;
  color: var(--signal);
  margin-left: 2px;
  animation: blink 1s steps(1) infinite;
}

.alert-stack { display: flex; flex-direction: column; gap: 8px; }
.alert {
  border: 1px solid var(--warn);
  background: color-mix(in srgb, var(--warn) 9%, var(--surface));
  border-radius: 3px;
  padding: 10px 14px;
  font: 400 0.86rem/1.5 var(--mono);
  color: var(--fg);
}
.alert-tag {
  font: 500 0.75rem/1 var(--mono);
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--warn);
  margin-right: 4px;
}

/* Strip header */
.strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  background: var(--fg);
  color: var(--bg);
  padding: 7px 14px;
  border-radius: 3px 3px 0 0;
  font: 500 0.7rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
}
.strip-note { font-style: normal; color: var(--strip-signal); }
.strip-meta { color: var(--bg); opacity: 0.8; white-space: nowrap; }
.panel-body { padding: 18px; }
.panel-body-tight { padding: 0; }

/* Summary, moves, shipped */
.summary-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font: 400 1rem/1.7 var(--sans);
  max-width: 68ch;
}
.summary-list li { display: flex; gap: 10px; align-items: baseline; }
.arrow { color: var(--signal-ink); font-family: var(--mono); font-weight: 500; flex: none; }
.muted-note { margin: 0; color: var(--muted); font: 400 0.95rem/1.6 var(--sans); }

.two-col { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
.one-col { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; }
.sub-gap { margin-top: 0; }
@media (max-width: 860px) { .two-col { grid-template-columns: minmax(0, 1fr); } }

.stack-list { margin: 0; padding: 0; list-style: none; display: flex; flex-direction: column; gap: 14px; }
.move-item, .ship-item { padding-bottom: 12px; border-bottom: 1px dashed var(--soft); }
.move-item:last-child, .ship-item:last-child { padding-bottom: 0; border-bottom: none; }
.move-head { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.item-title { font: 500 0.88rem/1.45 var(--mono); color: var(--fg); }
.move-transition { margin-top: 4px; font: 400 0.78rem/1.4 var(--mono); }
.sig-ink { color: var(--signal-ink); }
.prose-line { margin: 6px 0 0; font: 400 0.96rem/1.65 var(--sans); color: var(--fg); max-width: 68ch; }
.ref-row { margin-top: 8px; display: flex; flex-wrap: wrap; gap: 10px; }

/* Stat tiles */
.stat-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(165px, 1fr));
  gap: 16px;
}
.stat-tile { padding: 16px 18px; display: flex; flex-direction: column; gap: 6px; }
.stat-label {
  font: 500 0.7rem/1.2 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
}
.stat-value-row { display: flex; align-items: baseline; gap: 8px; flex-wrap: wrap; }
.stat-value {
  font: 500 2rem/1.1 var(--mono);
  letter-spacing: -0.03em;
  font-variant-numeric: tabular-nums;
  color: var(--fg);
}
.stat-unit { font: 400 0.78rem/1.2 var(--mono); color: var(--muted); font-variant-numeric: tabular-nums; }
.stat-context { font: 400 0.75rem/1.4 var(--mono); color: var(--muted); }

/* Charts */
.chart-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 12px 16px;
  margin-bottom: 12px;
  font: 400 0.75rem/1.3 var(--mono);
  color: var(--fg);
}
.legend-item { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }
.swatch { display: inline-block; width: 10px; height: 10px; border-radius: 3px; flex: none; }
.swatch-dashed { background: transparent; border: 1.5px dashed var(--line); }
.swatch-warn { background: color-mix(in srgb, var(--warn) 16%, var(--surface)); border: 1.5px solid var(--warn); }
.swatch-line { width: 12px; height: 2px; background: var(--signal); border-radius: 0; }
.swatch-diamond { width: 8px; height: 8px; transform: rotate(45deg); background: var(--fg); border-radius: 0; }

.chart-host { position: relative; width: 100%; min-height: 44px; }
.chart-host svg { display: block; width: 100%; height: auto; overflow: visible; }
.chart-subhead {
  margin: 18px 0 10px;
  font: 500 0.7rem/1.2 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
}
.chart-subhead:first-child { margin-top: 0; }

.chart-tooltip {
  position: absolute;
  z-index: 20;
  pointer-events: none;
  background: var(--fg);
  color: var(--bg);
  border: 1px solid var(--line);
  border-radius: 3px;
  box-shadow: 0 0 0 3px var(--bg);
  padding: 5px 9px;
  font: 500 0.7rem/1.35 var(--mono);
  white-space: nowrap;
  max-width: calc(100% - 8px);
  overflow: hidden;
  text-overflow: ellipsis;
  left: 0;
  top: 0;
  opacity: 0;
  visibility: hidden;
  transition: opacity var(--t-instant) var(--e-out);
}
.chart-tooltip[data-visible="1"] { opacity: 1; visibility: visible; }

.chart-table-wrap {
  margin-top: 14px;
  border-top: 1px dashed var(--soft);
  padding-top: 10px;
}
.chart-table-wrap summary {
  cursor: pointer;
  font: 500 0.7rem/1.4 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  list-style: none;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.chart-table-wrap summary::-webkit-details-marker { display: none; }
.chart-table-wrap summary::before {
  content: "▸";
  display: inline-block;
  transition: transform var(--t-base) var(--e-move);
}
.chart-table-wrap[open] summary::before { transform: rotate(90deg); }
.chart-table-wrap summary:hover { color: var(--fg); }

.empty-state {
  border: 1px dashed var(--soft);
  border-radius: 3px;
  padding: 24px 18px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.empty-glyph { font: 500 1.2rem/1 var(--mono); color: var(--muted); }
.empty-title { font: 500 0.88rem/1.4 var(--mono); color: var(--fg); }

/* Filters & Board Table */
.filter-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.filter-btn {
  display: inline-flex;
  align-items: center;
  min-height: 32px;
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid var(--line);
  background: var(--surface);
  color: var(--fg);
  font: 500 0.7rem/1 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  cursor: pointer;
  font-variant-numeric: tabular-nums;
  transition: background-color var(--t-fast) var(--e-out), color var(--t-fast) var(--e-out), transform var(--t-instant) var(--e-out);
}
.filter-btn:hover { background: var(--sunken); }
.filter-btn:active { transform: translateY(1px); }
.filter-btn[aria-pressed="true"] {
  background: var(--fg);
  color: var(--bg);
}
@media (pointer: coarse) { .filter-btn { min-height: 44px; padding: 6px 14px; } }
.filter-status {
  margin-left: auto;
  font: 500 0.7rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
  font-variant-numeric: tabular-nums;
}

.table-scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; }
table.board-table, table.mini-table {
  width: 100%;
  border-collapse: collapse;
  font: 400 0.84rem/1.55 var(--mono);
  font-variant-numeric: tabular-nums;
}
table.mini-table { margin-top: 10px; font-size: 0.78rem; }
table.board-table th, table.mini-table th {
  text-align: left;
  font: 500 0.7rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
  padding: 10px 12px;
  border-bottom: 1px solid var(--line);
  white-space: nowrap;
}
table.board-table td, table.mini-table td {
  padding: 11px 12px;
  border-bottom: 1px dashed var(--soft);
  vertical-align: top;
}
table.board-table tbody tr:last-child td, table.mini-table tbody tr:last-child td { border-bottom: none; }
table.board-table th.num, table.board-table td.num,
table.mini-table th.num, table.mini-table td.num { text-align: right; white-space: nowrap; }
.col-id { white-space: nowrap; font-weight: 500; }
.col-title { min-width: 190px; }
.col-impact { min-width: 210px; max-width: 320px; font-family: var(--sans); font-size: 0.9rem; line-height: 1.5; }
.cell-title { font-weight: 500; color: var(--fg); }
.cell-comment { margin-top: 4px; font: 400 0.8rem/1.45 var(--sans); color: var(--muted); }
.cell-date { font-size: 0.76rem; margin-top: 2px; font-variant-numeric: tabular-nums; }
.date-warn { color: var(--warn); font-weight: 500; }
.muted { color: var(--muted); }

/* Status pills (symbol + word) */
.pill-stack { display: flex; flex-wrap: wrap; gap: 6px; }
.pill {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  border: 1px solid currentColor;
  font: 500 0.7rem/1.2 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  white-space: nowrap;
}
.pill-signal { color: var(--signal-ink); background: color-mix(in srgb, var(--signal) 16%, var(--surface)); }
.pill-ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 10%, var(--surface)); }
.pill-warn { color: var(--warn); background: color-mix(in srgb, var(--warn) 10%, var(--surface)); }
.pill-crit { color: var(--crit); background: color-mix(in srgb, var(--crit) 10%, var(--surface)); }
.pill-info { color: var(--info); background: color-mix(in srgb, var(--info) 10%, var(--surface)); }
.pill-muted { color: var(--muted); background: var(--surface); }

.code-tag {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 3px;
  background: var(--sunken);
  border: 1px solid var(--soft);
  font: 400 0.76rem/1.3 var(--mono);
  color: var(--fg);
  white-space: nowrap;
}
.ext-link {
  color: var(--signal-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
  font-size: 0.78rem;
  white-space: nowrap;
}
.ext-link:hover { color: var(--fg); }
.link-stack { display: flex; flex-wrap: wrap; gap: 6px 10px; align-items: center; }

.page-footer {
  max-width: 1120px;
  margin: 0 auto;
  padding: 12px 16px 32px;
  border-top: 1px dashed var(--soft);
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  font: 500 0.7rem/1.4 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--muted);
}

/* Visually hidden live status + Ops Console flat toast */
.sr-only {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

.ops-toast {
  position: fixed;
  right: max(16px, env(safe-area-inset-right, 0px));
  bottom: max(16px, env(safe-area-inset-bottom, 0px));
  z-index: 90;
  max-width: min(440px, calc(100vw - 32px));
  background: var(--surface);
  color: var(--fg);
  border: 1px solid var(--ok);
  border-radius: 3px;
  box-shadow: 0 0 0 3px var(--bg);
  padding: 10px 14px;
  font: 400 0.8rem/1.45 var(--mono);
  opacity: 0;
  visibility: hidden;
  transform: translateY(12px);
  pointer-events: none;
  transition: opacity var(--t-fast) var(--e-in), transform var(--t-fast) var(--e-in), visibility 0s linear var(--t-fast);
}
.ops-toast[data-visible="1"] {
  opacity: 1;
  visibility: visible;
  transform: translateY(0);
  pointer-events: auto;
  transition: opacity var(--t-base) var(--e-out), transform var(--t-base) var(--e-out), visibility 0s;
}
.ops-toast-warn { border-color: var(--warn); }
.ops-toast-tag { font-weight: 500; color: var(--ok); }
.ops-toast-warn .ops-toast-tag { color: var(--warn); }
.ops-toast-link {
  display: inline-block;
  margin-left: 8px;
  color: var(--signal-ink);
  font-weight: 500;
  text-decoration: underline;
  text-underline-offset: 2px;
  white-space: nowrap;
}

/* Motion (Ops Console v2.3) */
@keyframes rise { from { opacity: 0; transform: translateY(6px); } }
@keyframes blink { 50% { opacity: 0; } }
@keyframes pulse { 50% { opacity: 0.35; } }
@keyframes fillx { from { transform: scaleX(0); } }
@keyframes growy { from { transform: scaleY(0); } }

.reveal { animation: rise var(--t-base) var(--e-out) both; }
.svg-fillx { transform-box: fill-box; transform-origin: left center; animation: fillx var(--t-data) var(--e-out) both; }
.svg-growy { transform-box: fill-box; transform-origin: center bottom; animation: growy var(--t-data) var(--e-out) both; }

/* Reduced motion */
@media (prefers-reduced-motion: reduce) {
  .reveal, .led, .cursor, .svg-fillx, .svg-growy { animation: none !important; }
  .theme-btn *, .btn, .filter-btn, .chart-tooltip, .chart-table-wrap summary::before { transition: none !important; }
  .ops-toast { transform: none !important; transition: opacity 100ms linear !important; }
  ::view-transition-new(root) { animation: none !important; }
}

/* More contrast */
@media (prefers-contrast: more) {
  :root { --muted: var(--fg); --soft: var(--line); }
  body { background-image: none; }
  .panel, .empty-state, .chart-table-wrap,
  table.board-table td, table.mini-table td, .move-item, .ship-item, .page-footer {
    border-style: solid;
  }
}

/* Print layout */
@media print {
  :root, :root[data-mode="dark"], :root[data-theme="dark"] {
    color-scheme: light !important;
    --bg: #FFFFFF !important;
    --surface: #FFFFFF !important;
    --sunken: #F0F0ED !important;
    --fg: #141414 !important;
    --muted: #575757 !important;
    --line: #141414 !important;
    --soft: #C4C4BF !important;
    --signal: var(--sig-l) !important;
    --signal-ink: var(--ink-l) !important;
    --on-signal: var(--on-l) !important;
    --strip-signal: var(--sig-d) !important;
    --info: #4A5568 !important;
    --ok: #1A7F37 !important;
    --warn: #8A5A00 !important;
    --crit: #C62531 !important;
  }
  body {
    background: #FFFFFF !important;
    background-image: none !important;
    color: #141414 !important;
    font-size: 9pt;
    print-color-adjust: exact;
    -webkit-print-color-adjust: exact;
  }
  .topbar { position: static; background: #FFFFFF; }
  .topbar-actions, .filter-bar, [data-theme-toggle], .skip-link, .chart-tooltip, .ops-toast { display: none !important; }
  .cursor, .led, .reveal, .svg-fillx, .svg-growy { animation: none !important; opacity: 1 !important; }
  .panel, .stat-tile, .alert, tr { break-inside: avoid; }
  .chart-host svg { max-width: 100%; width: 100%; height: auto; }
  .table-scroll { overflow: visible; }
  table.board-table tr[hidden] { display: table-row !important; }
}
"""

_JS_TEMPLATE = r"""
(function () {
  "use strict";

  /* 1. Ops Console v2.3 Theme Toggle */
  (function () {
    var root = document.documentElement, KEY = "ops-theme", mq = window.matchMedia("(prefers-color-scheme: dark)");
    var btns = [].slice.call(document.querySelectorAll("[data-theme-toggle]"));
    function sys() { var t = root.getAttribute("data-theme"); return t ? t === "dark" : mq.matches; }
    function isDark() { var m = root.getAttribute("data-mode"); return m ? m === "dark" : sys(); }
    function paint() {
      var d = isDark();
      btns.forEach(function (b) {
        b.setAttribute("aria-pressed", String(d));
        b.setAttribute("aria-label", d ? "Switch to light theme" : "Switch to dark theme");
        b.title = b.getAttribute("aria-label");
      });
    }
    function set(dark) {
      if (dark === sys()) {
        root.removeAttribute("data-mode");
        try { localStorage.removeItem(KEY); } catch (e) {}
      } else {
        root.setAttribute("data-mode", dark ? "dark" : "light");
        try { localStorage.setItem(KEY, dark ? "dark" : "light"); } catch (e) {}
      }
      paint();
    }
    try {
      var saved = localStorage.getItem(KEY);
      if (saved === "dark" || saved === "light") root.setAttribute("data-mode", saved);
    } catch (e) {}
    paint();
    btns.forEach(function (b) {
      b.addEventListener("click", function () {
        var next = !isDark(), r = b.getBoundingClientRect();
        var still = root.getAttribute("data-motion") === "off" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        if (!document.startViewTransition || still) { set(next); return; }
        root.style.setProperty("--vx", (r.left + r.width / 2) + "px");
        root.style.setProperty("--vy", (r.top + r.height / 2) + "px");
        document.startViewTransition(function () { set(next); });
      });
    });
    if (mq.addEventListener) mq.addEventListener("change", paint);
    new MutationObserver(paint).observe(root, { attributes: true, attributeFilter: ["data-theme", "data-mode"] });
  })();

  /* Print button */
  var printBtn = document.getElementById("print-btn");
  if (printBtn) {
    printBtn.addEventListener("click", function () { window.print(); });
  }

  /* 2. Board stage filters */
  (function () {
    var btns = [].slice.call(document.querySelectorAll("[data-filter]"));
    var rows = [].slice.call(document.querySelectorAll("#board-table tbody tr"));
    var status = document.getElementById("filter-status");
    if (!btns.length) return;

    function applyFilter(val, syncUrl) {
      var shown = 0;
      rows.forEach(function (tr) {
        var stage = tr.getAttribute("data-stage") || "";
        var active = tr.getAttribute("data-active") === "1";
        var match = val === "all" || (val === "active" ? active : stage === val);
        tr.hidden = !match;
        if (match) shown += 1;
      });
      btns.forEach(function (b) {
        b.setAttribute("aria-pressed", String(b.getAttribute("data-filter") === val));
      });
      if (status) status.textContent = "Showing " + shown + " of " + rows.length;
      if (syncUrl && window.history && window.history.replaceState) {
        try {
          var url = new URL(window.location.href);
          if (val === "all") url.searchParams.delete("stage");
          else url.searchParams.set("stage", val);
          window.history.replaceState(null, "", url.toString());
        } catch (e) {}
      }
    }

    btns.forEach(function (b) {
      b.addEventListener("click", function () {
        applyFilter(b.getAttribute("data-filter") || "all", true);
      });
    });

    try {
      var initStage = new URLSearchParams(window.location.search).get("stage");
      if (initStage && btns.some(function (b) { return b.getAttribute("data-filter") === initStage; })) {
        applyFilter(initStage, false);
      }
    } catch (e) {}
  })();

  /* 3. Embedded data + Open in Outlook clipboard fallback */
  var dataEl = document.getElementById("portfolio-data");
  if (!dataEl) return;
  var DATA;
  try { DATA = JSON.parse(dataEl.textContent || "{}"); } catch (e) { return; }

  (function () {
    var btn = document.querySelector("[data-open-outlook]");
    if (!btn) return;
    var toastEl = document.getElementById("ops-toast");
    var liveEl = document.getElementById("outlook-live-status");
    var toastTimer = null;
    var liveTimer = null;
    var busy = false;

    function showToast(tag, message, isWarn, actionUrl, actionLabel) {
      if (toastTimer) {
        clearTimeout(toastTimer);
        toastTimer = null;
      }
      if (liveTimer) {
        clearTimeout(liveTimer);
        liveTimer = null;
      }
      if (toastEl) {
        toastEl.className = isWarn ? "ops-toast ops-toast-warn" : "ops-toast";
        toastEl.textContent = "";
        var tagNode = document.createElement("span");
        tagNode.className = "ops-toast-tag";
        tagNode.textContent = tag + " ";
        var msgNode = document.createElement("span");
        msgNode.textContent = message;
        toastEl.appendChild(tagNode);
        toastEl.appendChild(msgNode);
        if (actionUrl) {
          var linkNode = document.createElement("a");
          linkNode.className = "ops-toast-link";
          linkNode.href = actionUrl;
          linkNode.target = "_blank";
          linkNode.rel = "noopener noreferrer";
          linkNode.textContent = actionLabel || "Open Outlook \u2192";
          toastEl.appendChild(linkNode);
        }
        toastEl.setAttribute("data-visible", "1");
        toastEl.setAttribute("aria-hidden", "false");
        toastTimer = setTimeout(function () {
          toastEl.setAttribute("data-visible", "0");
          toastEl.setAttribute("aria-hidden", "true");
          toastTimer = null;
        }, 8000);
      }
      if (liveEl) {
        liveEl.textContent = "";
        liveTimer = setTimeout(function () {
          liveEl.textContent = tag + " " + message;
          liveTimer = null;
        }, 20);
      }
    }

    function copyRichFallback(htmlStr, plainStr) {
      try {
        var box = document.createElement("div");
        box.setAttribute("aria-hidden", "true");
        box.style.position = "fixed";
        box.style.left = "-9999px";
        box.style.top = "0";
        box.style.opacity = "0";
        box.style.pointerEvents = "none";
        box.textContent = plainStr || " ";
        document.body.appendChild(box);
        var sel = window.getSelection();
        var range = document.createRange();
        range.selectNodeContents(box);
        if (sel) {
          sel.removeAllRanges();
          sel.addRange(range);
        }
        var handled = false;
        var onCopy = function (ev) {
          if (ev.clipboardData) {
            ev.preventDefault();
            ev.clipboardData.setData("text/html", htmlStr);
            ev.clipboardData.setData("text/plain", plainStr);
            handled = true;
          }
        };
        document.addEventListener("copy", onCopy, true);
        var ok = false;
        try {
          ok = document.execCommand("copy");
        } finally {
          document.removeEventListener("copy", onCopy, true);
          if (sel) sel.removeAllRanges();
          if (box.parentNode) box.parentNode.removeChild(box);
        }
        return Boolean(ok && handled);
      } catch (e) {
        return false;
      }
    }

    function copyRichAsync(htmlStr, plainStr) {
      if (
        navigator.clipboard &&
        typeof navigator.clipboard.write === "function" &&
        typeof window.ClipboardItem === "function"
      ) {
        try {
          var item = new window.ClipboardItem({
            "text/html": new Blob([htmlStr], { type: "text/html" }),
            "text/plain": new Blob([plainStr], { type: "text/plain" })
          });
          return navigator.clipboard.write([item]).then(
            function () { return true; },
            function () { return false; }
          );
        } catch (e) {
          return Promise.resolve(false);
        }
      }
      return Promise.resolve(false);
    }

    function finishCopy(copied, isSandboxed, composeUrl) {
      if (isSandboxed) {
        if (copied) {
          showToast("\u2713 OK //", "Email HTML copied \u2014 switch to Outlook and press Cmd/Ctrl+V", false);
        } else {
          showToast("\u25B2 WARN //", "Clipboard blocked \u2014 allow clipboard access and try again, or copy the summary above", true);
        }
        return;
      }
      window.open(composeUrl, "_blank", "noopener,noreferrer");
      if (copied) {
        showToast("\u2713 OK //", "Email HTML copied \u2014 press Cmd/Ctrl+V in Outlook", false, composeUrl, "Open Outlook \u2192");
      } else {
        showToast("\u25B2 WARN //", "Clipboard blocked \u2014 allow clipboard access and try again, or copy the summary above", true, composeUrl, "Open Outlook \u2192");
      }
    }

    btn.addEventListener("click", function () {
      if (busy) return;
      var email = (DATA && DATA.outlook_email) || {};
      var subject = String(email.subject || document.title || "");
      var htmlBody = String(email.html || "");
      var plainBody = String(email.plain || "");
      var composeUrl = "https://outlook.cloud.microsoft/mail/deeplink/compose?subject=" + encodeURIComponent(subject);
      var isSandboxed = (window.origin === "null");
      if (isSandboxed) {
        var copied = copyRichFallback(htmlBody, plainBody);
        finishCopy(copied, true, composeUrl);
        return;
      }
      busy = true;
      copyRichAsync(htmlBody, plainBody).then(function (copied) {
        if (!copied) copied = copyRichFallback(htmlBody, plainBody);
        busy = false;
        finishCopy(copied, false, composeUrl);
      }, function () {
        var copied = copyRichFallback(htmlBody, plainBody);
        busy = false;
        finishCopy(copied, false, composeUrl);
      });
    });
  })();

  /* 4. ResizeObserver SVG charts */

  var SVG_NS = "http://www.w3.org/2000/svg";
  var STAGES = ["1. Exploring", "2. Committed", "3. Delivering", "4. Delivered", "5. Stopped"];
  var CAT_VARS = ["var(--cat-1)", "var(--cat-2)", "var(--cat-3)", "var(--cat-4)", "var(--cat-5)"];
  var CAT_TEXT = ["#FFFFFF", "#111111", "#FFFFFF", "#111111", "#FFFFFF"];
  var REDUCED = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function el(tag, attrs, text) {
    var node = document.createElementNS(SVG_NS, tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) { node.setAttribute(k, String(attrs[k])); });
    }
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function truncate(str, maxChars) {
    if (!str || str.length <= maxChars) return str || "";
    return str.slice(0, Math.max(1, maxChars - 1)) + "\u2026";
  }

  function fmtTick(n) {
    if (n >= 1000000) return (n / 1000000).toFixed(n % 1000000 === 0 ? 0 : 1) + "M";
    if (n >= 10000) return (n / 1000).toFixed(n % 1000 === 0 ? 0 : 1) + "K";
    return String(n);
  }

  function parseIso(s) {
    if (!s) return null;
    var p = s.split("-");
    if (p.length !== 3) return null;
    return Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
  }

  function isoWeekLabel(ms) {
    var d = new Date(ms);
    var day = d.getUTCDay() || 7;
    d.setUTCDate(d.getUTCDate() + 4 - day);
    var yearStart = Date.UTC(d.getUTCFullYear(), 0, 1);
    var wk = Math.ceil((((d.getTime() - yearStart) / 86400000) + 1) / 7);
    return "W" + (wk < 10 ? "0" + wk : String(wk));
  }

  function topRoundedRectPath(x, y, w, h, r) {
    if (h <= 0 || w <= 0) return "";
    var rr = Math.min(r, w / 2, h);
    return (
      "M" + x + "," + (y + h) +
      "V" + (y + rr) +
      "A" + rr + "," + rr + " 0 0 1 " + (x + rr) + "," + y +
      "H" + (x + w - rr) +
      "A" + rr + "," + rr + " 0 0 1 " + (x + w) + "," + (y + rr) +
      "V" + (y + h) + "Z"
    );
  }

  function rightRoundedRectPath(x, y, w, h, r) {
    if (h <= 0 || w <= 0) return "";
    var rr = Math.min(r, h / 2, w);
    return (
      "M" + x + "," + y +
      "H" + (x + w - rr) +
      "A" + rr + "," + rr + " 0 0 1 " + (x + w) + "," + (y + rr) +
      "V" + (y + h - rr) +
      "A" + rr + "," + rr + " 0 0 1 " + (x + w - rr) + "," + (y + h) +
      "H" + x + "Z"
    );
  }

  function ensureTooltip(host) {
    var tip = host.querySelector(".chart-tooltip");
    if (!tip) {
      tip = document.createElement("div");
      tip.className = "chart-tooltip";
      tip.setAttribute("data-visible", "0");
      host.appendChild(tip);
    }
    return tip;
  }

  function bindTooltip(host, target, text, anchorX, anchorY) {
    var tip = ensureTooltip(host);
    function show() {
      tip.textContent = text;
      tip.setAttribute("data-visible", "1");
      var hw = host.clientWidth || 300;
      var hh = host.clientHeight || 120;
      var tw = tip.offsetWidth || 120;
      var th = tip.offsetHeight || 28;
      var left = Math.max(4, Math.min(hw - tw - 4, anchorX - tw / 2));
      var top = anchorY - th - 10;
      if (top < 4) top = Math.min(hh - th - 4, anchorY + 14);
      tip.style.left = Math.round(left) + "px";
      tip.style.top = Math.round(Math.max(4, top)) + "px";
    }
    function hide() {
      tip.setAttribute("data-visible", "0");
      tip.style.left = "0px";
      tip.style.top = "0px";
    }
    target.addEventListener("mouseenter", show);
    target.addEventListener("mouseleave", hide);
    target.addEventListener("focus", show);
    target.addEventListener("blur", hide);
  }

  function clearSvg(host) {
    var old = host.querySelector("svg");
    if (old) old.remove();
    var tip = host.querySelector(".chart-tooltip");
    if (tip) {
      tip.setAttribute("data-visible", "0");
      tip.style.left = "0px";
      tip.style.top = "0px";
    }
  }

  function renderSegmentedBar(host, items, ariaLabel) {
    var width = Math.max(220, Math.floor(host.clientWidth || 600));
    clearSvg(host);
    var total = items.reduce(function (acc, it) { return acc + it.value; }, 0);
    if (total <= 0) return;
    var animate = !REDUCED && host.getAttribute("data-drawn") !== "1";
    var nonZero = items.filter(function (it) { return it.value > 0; });
    var gap = 2;
    var barH = 28;
    var usable = Math.max(40, width - gap * Math.max(0, nonZero.length - 1));
    var svg = el("svg", {
      width: width,
      height: barH,
      viewBox: "0 0 " + width + " " + barH,
      role: "img",
      "aria-label": ariaLabel
    });

    var cursor = 0;
    var acc = 0;
    var prevPx = 0;
    nonZero.forEach(function (it, idx) {
      acc += it.value;
      var targetPx = idx === nonZero.length - 1 ? usable : Math.round((acc / total) * usable);
      var segW = idx === nonZero.length - 1
        ? Math.max(2, width - cursor)
        : Math.max(2, targetPx - prevPx);
      prevPx += segW;
      var g = el("g", {
        role: "group",
        tabindex: "0",
        "aria-label": it.label + ": " + it.value + " (" + Math.round((it.value / total) * 100) + "%)"
      });
      var rect = el("rect", {
        x: cursor,
        y: 0,
        width: segW,
        height: barH,
        rx: 4,
        ry: 4,
        fill: it.color
      });
      if (animate) rect.setAttribute("class", "svg-fillx");
      g.appendChild(rect);
      var pct = Math.round((it.value / total) * 100);
      if (segW >= 42) {
        g.appendChild(el("text", {
          x: cursor + segW / 2,
          y: barH / 2 + 4,
          "text-anchor": "middle",
          fill: it.textColor,
          "font-family": "var(--mono)",
          "font-size": "11",
          "font-weight": "500"
        }, pct + "%"));
      }
      bindTooltip(host, g, it.label + ": " + it.value + " (" + pct + "%)", cursor + segW / 2, 2);
      svg.appendChild(g);
      cursor += segW + gap;
    });

    host.insertBefore(svg, host.firstChild);
    host.setAttribute("data-drawn", "1");
  }

  function renderStageSplit(host) {
    var counts = (DATA.metrics && DATA.metrics.stage_counts) || {};
    var items = STAGES.map(function (st, idx) {
      return {
        label: st,
        value: Number(counts[st] || 0),
        color: CAT_VARS[idx],
        textColor: CAT_TEXT[idx]
      };
    });
    var total = items.reduce(function (a, b) { return a + b.value; }, 0);
    var summary = items.filter(function (i) { return i.value > 0; })
      .map(function (i) { return i.label + " " + i.value; }).join(", ");
    renderSegmentedBar(host, items, "Stage split across " + total + " initiatives: " + summary + ".");
  }

  function renderRoleSplit(host) {
    var counts = (DATA.metrics && DATA.metrics.role_counts) || {};
    var roles = ["Builds", "Influences", "Runs"];
    var items = roles.map(function (r, idx) {
      return {
        label: r,
        value: Number(counts[r] || 0),
        color: CAT_VARS[idx],
        textColor: CAT_TEXT[idx]
      };
    });
    var total = items.reduce(function (a, b) { return a + b.value; }, 0);
    var summary = items.map(function (i) { return i.label + " " + i.value; }).join(", ");
    renderSegmentedBar(host, items, "Role split across " + total + " initiatives: " + summary + ".");
  }

  function renderThemeBars(host) {
    var width = Math.max(220, Math.floor(host.clientWidth || 460));
    clearSvg(host);
    var themes = (DATA.metrics && DATA.metrics.theme_counts) || [];
    if (!themes.length) return;
    var animate = !REDUCED && host.getAttribute("data-drawn") !== "1";
    var rowH = 30;
    var barH = 16;
    var maxVal = themes.reduce(function (m, t) { return Math.max(m, Number(t[1] || 0)); }, 1);
    var labelW = Math.min(150, Math.max(96, Math.floor(width * 0.34)));
    var rightPad = 34;
    var plotW = Math.max(60, width - labelW - rightPad - 8);
    var height = themes.length * rowH + 8;
    var maxChars = Math.max(8, Math.floor((labelW - 10) / 7));

    var desc = themes.map(function (t) { return t[0] + " (" + t[1] + ")"; }).join(", ");
    var svg = el("svg", {
      width: width,
      height: height,
      viewBox: "0 0 " + width + " " + height,
      role: "img",
      "aria-label": "Initiatives by theme, ranked largest first: " + desc + "."
    });

    svg.appendChild(el("line", {
      x1: labelW,
      y1: 2,
      x2: labelW,
      y2: height - 4,
      stroke: "var(--line)",
      "stroke-width": 1
    }));

    themes.forEach(function (pair, idx) {
      var name = String(pair[0]);
      var val = Number(pair[1] || 0);
      var y = idx * rowH + 6;
      var bw = Math.max(4, Math.round((val / maxVal) * plotW));
      var g = el("g", { role: "group", tabindex: "0", "aria-label": name + ": " + val + " initiatives" });

      g.appendChild(el("text", {
        x: labelW - 10,
        y: y + 12,
        "text-anchor": "end",
        fill: "var(--fg)",
        "font-family": "var(--mono)",
        "font-size": "11"
      }, truncate(name, maxChars)));

      var bar = el("path", {
        d: rightRoundedRectPath(labelW, y, bw, barH, 4),
        fill: "var(--signal)"
      });
      if (animate) {
        bar.setAttribute("class", "svg-fillx");
        bar.style.animationDelay = (idx * 20) + "ms";
      }
      g.appendChild(bar);

      g.appendChild(el("text", {
        x: labelW + bw + 7,
        y: y + 12,
        fill: "var(--fg)",
        "font-family": "var(--mono)",
        "font-size": "11",
        "font-weight": "500"
      }, String(val)));

      bindTooltip(host, g, name + ": " + val + " initiative" + (val === 1 ? "" : "s"), labelW + bw / 2, y);
      svg.appendChild(g);
    });

    host.insertBefore(svg, host.firstChild);
    host.setAttribute("data-drawn", "1");
  }

  function renderWeeklyMovement(host) {
    var width = Math.max(240, Math.floor(host.clientWidth || 480));
    clearSvg(host);
    var data = DATA.weekly_movement || [];
    if (!data.length) return;
    var animate = !REDUCED && host.getAttribute("data-drawn") !== "1";

    var rawMax = 1;
    data.forEach(function (d) {
      rawMax = Math.max(rawMax, Number(d.shipped || 0), Number(d.stage_moves || 0));
    });
    var step = rawMax <= 4 ? 1 : Math.ceil(rawMax / 4);
    var yMax = Math.ceil(rawMax / step) * step;

    var height = 210;
    var marginL = yMax >= 1000 ? 40 : 32;
    var marginR = 14;
    var marginT = 20;
    var marginB = 26;
    var plotW = Math.max(100, width - marginL - marginR);
    var plotH = height - marginT - marginB;

    var latest = data[data.length - 1];
    var aria = "Weekly movement across " + data.length + " weeks. Latest (" + latest.week + "): " +
      latest.shipped + " shipped, " + latest.stage_moves + " stage moves.";
    var svg = el("svg", {
      width: width,
      height: height,
      viewBox: "0 0 " + width + " " + height,
      role: "img",
      "aria-label": aria
    });

    for (var tick = 0; tick <= yMax; tick += step) {
      var ty = marginT + plotH - (tick / yMax) * plotH;
      svg.appendChild(el("line", {
        x1: marginL,
        y1: ty,
        x2: width - marginR,
        y2: ty,
        stroke: tick === 0 ? "var(--line)" : "var(--soft)",
        "stroke-width": 1
      }));
      svg.appendChild(el("text", {
        x: marginL - 8,
        y: ty + 4,
        "text-anchor": "end",
        fill: "var(--muted)",
        "font-family": "var(--mono)",
        "font-size": "11"
      }, fmtTick(tick)));
    }

    var slotW = plotW / data.length;
    var gap = slotW < 10 ? 1 : 2;
    var barW = slotW < 14
      ? Math.max(1, Math.floor((slotW - gap - 2) / 2))
      : Math.max(6, Math.min(24, Math.floor((slotW - 14) / 2)));
    var labelStride = Math.max(1, Math.ceil(44 / slotW));
    var lastIdx = data.length - 1;

    data.forEach(function (d, idx) {
      var cx = marginL + slotW * idx + slotW / 2;
      var x1 = cx - barW - gap / 2;
      var x2 = cx + gap / 2;
      var sVal = Number(d.shipped || 0);
      var mVal = Number(d.stage_moves || 0);
      var h1 = (sVal / yMax) * plotH;
      var h2 = (mVal / yMax) * plotH;
      var y1 = marginT + plotH - h1;
      var y2 = marginT + plotH - h2;

      var g = el("g", {
        role: "group",
        tabindex: "0",
        "aria-label": d.week + ": " + sVal + " shipped, " + mVal + " stage moves"
      });

      if (h1 > 0) {
        var p1 = el("path", { d: topRoundedRectPath(x1, y1, barW, h1, 4), fill: "var(--cat-1)" });
        if (animate) {
          p1.setAttribute("class", "svg-growy");
          p1.style.animationDelay = (idx * 20) + "ms";
        }
        g.appendChild(p1);
      }
      if (h2 > 0) {
        var p2 = el("path", { d: topRoundedRectPath(x2, y2, barW, h2, 4), fill: "var(--cat-2)" });
        if (animate) {
          p2.setAttribute("class", "svg-growy");
          p2.style.animationDelay = (idx * 20 + 20) + "ms";
        }
        g.appendChild(p2);
      }

      /* Direct labels on latest week bars */
      if (idx === lastIdx && barW >= 5) {
        g.appendChild(el("text", {
          x: x1 + barW / 2,
          y: Math.max(12, y1 - 5),
          "text-anchor": "middle",
          fill: "var(--fg)",
          "font-family": "var(--mono)",
          "font-size": "11",
          "font-weight": "500"
        }, String(sVal)));
        g.appendChild(el("text", {
          x: x2 + barW / 2,
          y: Math.max(12, y2 - 5),
          "text-anchor": "middle",
          fill: "var(--fg)",
          "font-family": "var(--mono)",
          "font-size": "11",
          "font-weight": "500"
        }, String(mVal)));
      }

      if (idx === lastIdx || (idx % labelStride === 0 && (lastIdx - idx) >= labelStride)) {
        g.appendChild(el("text", {
          x: cx,
          y: height - 6,
          "text-anchor": "middle",
          fill: "var(--muted)",
          "font-family": "var(--mono)",
          "font-size": "11"
        }, truncate(d.week, 8)));
      }

      g.appendChild(el("rect", {
        x: marginL + slotW * idx,
        y: marginT,
        width: slotW,
        height: plotH,
        fill: "transparent"
      }));
      bindTooltip(host, g, d.week + " — " + sVal + " shipped, " + mVal + " stage moves", cx, Math.min(y1, y2));
      svg.appendChild(g);
    });

    host.insertBefore(svg, host.firstChild);
    host.setAttribute("data-drawn", "1");
  }

  function renderRoadmap(host) {
    var width = Math.max(260, Math.floor(host.clientWidth || 880));
    clearSvg(host);
    var rows = DATA.rows || [];
    var asOfMs = parseIso(DATA.as_of);
    var DAY = 86400000;
    var WEEK = 7 * DAY;
    var overdueSet = {};
    ((DATA.metrics && DATA.metrics.overdue_ids) || []).forEach(function (id) { overdueSet[id] = true; });

    var dated = [];
    rows.forEach(function (r) {
      var sMs = parseIso(r.start_date);
      var mMs = parseIso(r.milestone_date);
      if (sMs === null && mMs === null) return;
      var endMs = mMs !== null ? mMs : (sMs + 28 * DAY);
      var startMs = sMs !== null ? sMs : Math.min(endMs - 21 * DAY, asOfMs ? asOfMs - 14 * DAY : endMs - 21 * DAY);
      if (startMs > endMs) startMs = endMs - 7 * DAY;
      dated.push({ row: r, startMs: startMs, endMs: endMs, milestoneMs: mMs });
    });

    if (!dated.length || asOfMs === null) return;
    var animate = !REDUCED && host.getAttribute("data-drawn") !== "1";

    var minMs = asOfMs - 7 * DAY;
    var maxMs = asOfMs + 14 * DAY;
    dated.forEach(function (d) {
      minMs = Math.min(minMs, d.startMs);
      maxMs = Math.max(maxMs, d.endMs);
    });
    /* Snap domain to Mondays */
    var minD = new Date(minMs);
    var dayOfWeek = minD.getUTCDay() || 7;
    minMs = Date.UTC(minD.getUTCFullYear(), minD.getUTCMonth(), minD.getUTCDate() - (dayOfWeek - 1));
    maxMs = maxMs + 7 * DAY;
    var totalSpan = Math.max(WEEK, maxMs - minMs);

    var labelW = width < 520 ? 120 : 210;
    var marginR = 24;
    var marginT = 26;
    var marginB = 26;
    var rowH = 34;
    var barH = 16;
    var plotW = Math.max(120, width - labelW - marginR);
    var plotH = dated.length * rowH;
    var height = marginT + plotH + marginB;
    var maxChars = Math.max(10, Math.floor((labelW - 14) / 7));

    function xOf(ms) { return labelW + ((ms - minMs) / totalSpan) * plotW; }

    var aria = "Portfolio roadmap across " + dated.length + " dated initiatives as of " + DATA.as_of +
      ": " + ((DATA.metrics && DATA.metrics.overdue_ids && DATA.metrics.overdue_ids.length) || 0) + " overdue.";
    var svg = el("svg", {
      width: width,
      height: height,
      viewBox: "0 0 " + width + " " + height,
      role: "img",
      "aria-label": aria
    });

    /* Weekly solid gridlines (gated on stride to keep 3-6 clean lines on long spans) */
    var weekCount = Math.ceil(totalSpan / WEEK);
    var pxPerWeek = plotW / Math.max(1, weekCount);
    var minStride = pxPerWeek < 44 ? Math.ceil(44 / Math.max(1, pxPerWeek)) : 1;
    var stride = Math.max(minStride, Math.ceil(weekCount / 6));
    for (var w = 0; w <= weekCount; w++) {
      if (w % stride !== 0) continue;
      var tMs = minMs + w * WEEK;
      var gx = xOf(tMs);
      if (gx > width - marginR + 1) break;
      svg.appendChild(el("line", {
        x1: gx,
        y1: marginT,
        x2: gx,
        y2: marginT + plotH,
        stroke: w === 0 ? "var(--line)" : "var(--soft)",
        "stroke-width": 1
      }));
      svg.appendChild(el("text", {
        x: gx,
        y: height - 6,
        "text-anchor": "middle",
        fill: "var(--muted)",
        "font-family": "var(--mono)",
        "font-size": "11"
      }, isoWeekLabel(tMs)));
    }

    /* Solid bottom baseline */
    svg.appendChild(el("line", {
      x1: labelW,
      y1: marginT + plotH,
      x2: width - marginR,
      y2: marginT + plotH,
      stroke: "var(--line)",
      "stroke-width": 1
    }));

    var tx = xOf(asOfMs);

    /* Rows */
    dated.forEach(function (d, idx) {
      var r = d.row;
      var yCenter = marginT + idx * rowH + rowH / 2;
      var barY = yCenter - barH / 2;
      var xStart = xOf(d.startMs);
      var xEnd = xOf(d.endMs);
      var barW = Math.max(10, xEnd - xStart);
      var barX = xEnd - xStart < 10 ? Math.max(labelW, xEnd - barW) : xStart;
      var isOverdue = Boolean(overdueSet[r.row_id]);
      var isClosed = r.stage === "4. Delivered" || r.stage === "5. Stopped";
      var isDelivering = r.stage === "3. Delivering";

      var labelText = r.row_id + " " + (r.title || "");
      var tipText = r.row_id + " " + (r.title || "") + " — " + (isOverdue ? "▲ Overdue" : r.stage) +
        (r.milestone_date ? " · milestone " + r.milestone_date : "");
      var g = el("g", { role: "group", tabindex: "0", "aria-label": tipText });

      if (idx > 0) {
        svg.appendChild(el("line", {
          x1: 0,
          y1: marginT + idx * rowH,
          x2: width - marginR,
          y2: marginT + idx * rowH,
          stroke: "var(--soft)",
          "stroke-width": 1,
          opacity: "0.45"
        }));
      }

      g.appendChild(el("text", {
        x: labelW - 10,
        y: yCenter + 4,
        "text-anchor": "end",
        fill: "var(--fg)",
        "font-family": "var(--mono)",
        "font-size": "11"
      }, truncate(labelText, maxChars)));

      var barAttrs = { x: barX, y: barY, width: barW, height: barH, rx: 3, ry: 3 };
      if (isOverdue) {
        barAttrs.fill = "color-mix(in srgb, var(--warn) 16%, var(--surface))";
        barAttrs.stroke = "var(--warn)";
        barAttrs["stroke-width"] = 1.5;
      } else if (isClosed) {
        barAttrs.fill = "var(--muted)";
      } else if (isDelivering) {
        barAttrs.fill = "var(--signal)";
      } else {
        barAttrs.fill = "none";
        barAttrs.stroke = "var(--line)";
        barAttrs["stroke-width"] = 1.25;
        barAttrs["stroke-dasharray"] = "4 3";
      }
      var rect = el("rect", barAttrs);
      if (animate) {
        rect.setAttribute("class", "svg-fillx");
        rect.style.animationDelay = (idx * 25) + "ms";
      }
      g.appendChild(rect);

      if (d.milestoneMs !== null) {
        var mx = xOf(d.milestoneMs);
        var sz = 5;
        var pts = mx + "," + (yCenter - sz) + " " + (mx + sz) + "," + yCenter + " " +
          mx + "," + (yCenter + sz) + " " + (mx - sz) + "," + yCenter;
        g.appendChild(el("polygon", {
          points: pts,
          fill: isOverdue ? "var(--warn)" : "var(--fg)",
          stroke: "var(--surface)",
          "stroke-width": 1.5
        }));
        if (isOverdue) {
          var overdueEstW = 66;
          var plotRight = width - marginR;
          var rightLimit = tx > mx ? Math.min(plotRight, tx - 4) : plotRight;
          var lblX;
          var lblAnchor;
          if (mx + 9 + overdueEstW <= rightLimit) {
            lblX = mx + 9;
            lblAnchor = "start";
          } else if (mx - 9 - overdueEstW >= labelW + 2) {
            lblX = mx - 9;
            lblAnchor = "end";
          } else {
            lblX = Math.max(labelW + 2, Math.min(plotRight - overdueEstW, mx - overdueEstW / 2));
            lblAnchor = "start";
          }
          g.appendChild(el("text", {
            x: lblX,
            y: yCenter + 4,
            "text-anchor": lblAnchor,
            fill: "var(--warn)",
            "font-family": "var(--mono)",
            "font-size": "11",
            "font-weight": "500",
            "paint-order": "stroke",
            stroke: "var(--surface)",
            "stroke-width": "3",
            "stroke-linejoin": "round"
          }, "\u25B2 overdue"));
        }
      }

      bindTooltip(host, g, tipText, Math.min(width - marginR - 10, barX + barW / 2), barY);
      svg.appendChild(g);
    });

    /* Today 1.5px signal line + chip */
    svg.appendChild(el("line", {
      x1: tx,
      y1: marginT - 4,
      x2: tx,
      y2: marginT + plotH,
      stroke: "var(--signal)",
      "stroke-width": 1.5
    }));
    var chipW = 52;
    var chipX = Math.max(labelW, Math.min(width - marginR - chipW, tx - chipW / 2));
    svg.appendChild(el("rect", {
      x: chipX,
      y: 2,
      width: chipW,
      height: 18,
      rx: 3,
      ry: 3,
      fill: "var(--surface)",
      stroke: "var(--signal)",
      "stroke-width": 1
    }));
    svg.appendChild(el("text", {
      x: chipX + chipW / 2,
      y: 15,
      "text-anchor": "middle",
      fill: "var(--signal-ink)",
      "font-family": "var(--mono)",
      "font-size": "11",
      "font-weight": "500"
    }, "TODAY"));

    host.insertBefore(svg, host.firstChild);
    host.setAttribute("data-drawn", "1");
  }

  var RENDERERS = {
    "stage-split": renderStageSplit,
    "roadmap": renderRoadmap,
    "theme-bars": renderThemeBars,
    "role-split": renderRoleSplit,
    "weekly-movement": renderWeeklyMovement
  };

  var hosts = [].slice.call(document.querySelectorAll("[data-chart]"));
  function drawHost(host) {
    var kind = host.getAttribute("data-chart");
    if (kind && RENDERERS[kind]) RENDERERS[kind](host);
  }
  hosts.forEach(drawHost);

  if (typeof ResizeObserver === "function") {
    var ro = new ResizeObserver(function (entries) {
      entries.forEach(function (entry) { drawHost(entry.target); });
    });
    hosts.forEach(function (h) { ro.observe(h); });
  } else {
    window.addEventListener("resize", function () { hosts.forEach(drawHost); });
  }
  window.addEventListener("beforeprint", function () { hosts.forEach(drawHost); });
  window.addEventListener("afterprint", function () { hosts.forEach(drawHost); });
})();
"""


def _email_subject(cleaned: dict[str, Any]) -> str:
    if cleaned["week"]:
        return f'{cleaned["title"]} \u2014 {cleaned["week"]}'
    return f'{cleaned["title"]} ({cleaned["as_of"]})'


def _email_hex(color: str) -> str:
    """Avoid #FFFFFF in email HTML (Apple Mail dark-mode quirk); use #FFFFFE instead."""
    return "#FFFFFE" if color.upper() == "#FFFFFF" else color


def _eyebrow_text(cleaned: dict[str, Any]) -> str:
    parts: list[str] = []
    if cleaned["scope"]:
        parts.append(f'{cleaned["scope"]} portfolio')
    else:
        parts.append("Portfolio view")
    if cleaned["audience"]:
        parts.append(f'Audience: {cleaned["audience"]}')
    parts.append(f'As of {cleaned["as_of"]}')
    if cleaned["week"]:
        parts.append(cleaned["week"])
    return " // ".join(parts)


def _alert_messages(overdue_ids: list[str], blank_sponsor_ids: list[str]) -> list[str]:
    messages: list[str] = []
    if overdue_ids:
        n = len(overdue_ids)
        noun = "initiative is" if n == 1 else "initiatives are"
        ids = ", ".join(overdue_ids)
        messages.append(
            f"{n} open {noun} more than 7 days past milestone ({ids}). "
            "Update milestone dates or record a stage move."
        )
    if blank_sponsor_ids:
        n = len(blank_sponsor_ids)
        noun = "initiative has" if n == 1 else "initiatives have"
        ids = ", ".join(blank_sponsor_ids)
        messages.append(
            f"{n} committed or later {noun} a blank sponsor ({ids}). "
            "Confirm the accountable executive sponsor."
        )
    return messages


def _render_email_plain(cleaned: dict[str, Any], metrics: dict[str, Any]) -> str:
    """Build a clean plain-text portfolio summary from validated data only."""
    total = len(cleaned["rows"])
    delivering_cnt = metrics["stage_counts"]["3. Delivering"]
    delivered_cnt = metrics["stage_counts"]["4. Delivered"]
    overdue_cnt = len(metrics["overdue_ids"])
    lines: list[str] = [
        f'> {cleaned["title"]}',
        _eyebrow_text(cleaned),
    ]
    if cleaned["artifact_url"]:
        lines.append(f'Interactive portfolio: {cleaned["artifact_url"]}')
    lines.append("")
    lines.append(
        f'Snapshot: Active {metrics["active_count"]}/{total} | '
        f"Delivering {delivering_cnt} | Overdue (>7d) {overdue_cnt} | Delivered {delivered_cnt}"
    )

    alerts = _alert_messages(metrics["overdue_ids"], metrics["blank_sponsor_ids"])
    if alerts:
        lines.append("")
        for msg in alerts:
            lines.append(f"\u25b2 WARN // {msg}")

    if cleaned["summary"]:
        lines.append("")
        lines.append("EXECUTIVE SUMMARY")
        for pt in cleaned["summary"]:
            lines.append(f"- {pt}")

    if cleaned["stage_moves"]:
        lines.append("")
        lines.append("STAGE MOVES")
        for mv in cleaned["stage_moves"]:
            prefix = f'[{mv["row_id"]}] ' if mv["row_id"] else ""
            from_s = mv["from_stage"] or "New"
            to_s = mv["to_stage"] or "-"
            why_s = f' \u2014 {mv["why"]}' if mv["why"] else ""
            lines.append(f'- {prefix}{mv["title"]}: {from_s} -> {to_s}{why_s}')

    if cleaned["shipped"]:
        lines.append("")
        lines.append("WHAT SHIPPED")
        for item in cleaned["shipped"]:
            outcome = f': {item["outcome"]}' if item["outcome"] else ""
            refs = ", ".join(
                f'{r["label"]} ({r["url"]})' if r["url"] else r["label"]
                for r in item["refs"]
            )
            ref_tail = f" [{refs}]" if refs else ""
            lines.append(f'- {item["title"]}{outcome}{ref_tail}')

    lines.append("")
    lines.append(f'{cleaned["title"]} // as of {cleaned["as_of"]}')
    return "\n".join(lines)


def _render_email_parts(
    cleaned: dict[str, Any],
    metrics: dict[str, Any],
    brand_name: str,
    palette: dict[str, dict[str, str]],
    is_placeholder: bool,
) -> tuple[str, str]:
    """Render an Outlook-safe Ops Console summary email as (full_doc, card_fragment)."""
    mono = "'JetBrains Mono',Consolas,Menlo,'Courier New',monospace"
    sans = "'Segoe UI',-apple-system,BlinkMacSystemFont,Roboto,Helvetica,Arial,sans-serif"

    sig_l = _email_hex(palette["light"]["signal"])
    ink_l = _email_hex(palette["light"]["ink"])
    sig_d = _email_hex(palette["dark"]["signal"])
    ink_d = _email_hex(palette["dark"]["ink"])

    total = len(cleaned["rows"])
    delivering_cnt = metrics["stage_counts"]["3. Delivering"]
    delivered_cnt = metrics["stage_counts"]["4. Delivered"]
    stopped_cnt = metrics["stage_counts"]["5. Stopped"]
    overdue_cnt = len(metrics["overdue_ids"])
    eyebrow = _eyebrow_text(cleaned).upper()
    brand_badge = f"{brand_name} (placeholder)" if is_placeholder else brand_name
    note = cleaned["week"] or cleaned["as_of"]
    artifact_url = cleaned["artifact_url"]

    style_block = (
        "<style>"
        ":root{color-scheme:light dark;supported-color-schemes:light dark;}"
        "@media only screen and (max-width:600px){"
        '[class~="ev-card"],.ev-card{width:100% !important;}'
        '[class~="ev-stack"],.ev-stack{display:block !important;width:100% !important;box-sizing:border-box !important;padding-right:0 !important;text-align:left !important;}'
        "}"
        "@media (prefers-color-scheme: dark){"
        '[class~="ev-page"]{background-color:transparent !important;background-image:none !important;}'
        '[class~="ev-card"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        '[class~="ev-panel"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        '[class~="ev-strip"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;color:#E3E5E8 !important;}'
        '[class~="ev-bar"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        f'[class~="ev-btn"]{{background-color:#050505 !important;background-image:none !important;border-color:{sig_d} !important;color:{ink_d} !important;}}'
        '[class~="ev-alert"]{background-color:transparent !important;background-image:none !important;border-color:#D29922 !important;}'
        '[class~="ev-fg"]{color:#E3E5E8 !important;}'
        '[class~="ev-muted"]{color:#8D939B !important;}'
        f'[class~="ev-sig"]{{color:{sig_d} !important;}}'
        f'[class~="ev-ink"]{{color:{ink_d} !important;}}'
        '[class~="ev-ok"]{color:#3FB950 !important;}'
        '[class~="ev-warn"]{color:#D29922 !important;}'
        '[class~="ev-crit"]{color:#F85149 !important;}'
        '[class~="ev-border"]{border-color:#454A52 !important;}'
        '[class~="ev-soft"]{border-color:#2A2D32 !important;}'
        '[class~="ev-tag"]{background-color:transparent !important;background-image:none !important;border-color:#454A52 !important;color:#E3E5E8 !important;}'
        "}"
        "</style>"
    )

    sections: list[str] = []

    if artifact_url:
        sections.append(
            f'<tr><td class="ev-bar ev-border" bgcolor="#F5F5F2" '
            f'style="background-color:#F5F5F2;border-bottom:1px solid #141414;padding:10px 24px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
            f'<td class="ev-stack ev-muted" style="font-family:{mono};font-size:11px;line-height:16px;'
            'color:#575757;text-transform:uppercase;letter-spacing:0.06em;">'
            "INTERACTIVE PORTFOLIO WITH ROADMAP &amp; CHARTS</td>"
            f'<td align="right" class="ev-stack" style="font-family:{mono};font-size:11px;line-height:16px;'
            'text-transform:uppercase;letter-spacing:0.06em;">'
            f'<a href="{_e(artifact_url)}" class="ev-ink" style="color:{ink_l};font-weight:600;'
            'text-decoration:underline;">OPEN WEB VIEW &rarr;</a></td>'
            "</tr></table></td></tr>"
        )

    # Header band
    sections.append(
        f'<tr><td class="ev-panel ev-border" bgcolor="#F5F5F2" '
        f'style="background-color:#F5F5F2;border-bottom:1px solid #141414;padding:22px 24px;">'
        f'<div class="ev-muted" style="font-family:{mono};font-size:11px;line-height:16px;'
        'color:#575757;text-transform:uppercase;letter-spacing:0.08em;margin:0 0 8px 0;">'
        f'<span class="ev-sig" style="color:{sig_l};">&#9679;</span> {_e(eyebrow)}</div>'
        f'<h1 class="ev-fg" style="margin:0;font-family:{mono};font-size:24px;line-height:30px;'
        f'font-weight:600;color:#141414;letter-spacing:-0.02em;">'
        f'<span class="ev-sig" style="color:{sig_l};">&gt; </span>{_e(cleaned["title"])}</h1>'
        "</td></tr>"
    )

    # 4-stat snapshot table
    overdue_color = "#8A5A00" if overdue_cnt else "#1A7F37"
    overdue_cls = "ev-warn" if overdue_cnt else "ev-ok"
    overdue_sub = "&#9650; action needed" if overdue_cnt else "&#10003; within 7d"
    delivered_sub = f"+ {stopped_cnt} stopped" if stopped_cnt else "outcomes live"

    stat_cells = [
        ("ACTIVE", f'{metrics["active_count"]}', f"/ {total}", "ev-fg", "#141414", "ev-muted", "#575757"),
        ("DELIVERING", f"{delivering_cnt}", "in flight", "ev-fg", "#141414", "ev-muted", "#575757"),
        ("OVERDUE (&gt;7D)", f"{overdue_cnt}", overdue_sub, overdue_cls, overdue_color, overdue_cls, overdue_color),
        ("DELIVERED", f"{delivered_cnt}", delivered_sub, "ev-fg", "#141414", "ev-muted", "#575757"),
    ]
    stat_tds: list[str] = []
    for idx, (label, val, sub, val_cls, val_color, sub_cls, sub_color) in enumerate(stat_cells):
        pad_right = "8px" if idx < 3 else "0"
        stat_tds.append(
            f'<td width="25%" valign="top" class="ev-stack" style="padding:0 {pad_right} 8px 0;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
            'class="ev-panel ev-border" bgcolor="#F5F5F2" '
            'style="background-color:#F5F5F2;border:1px dashed #141414;">'
            '<tr><td style="padding:12px 12px 10px 12px;">'
            f'<div class="ev-muted" style="font-family:{mono};font-size:10px;line-height:14px;'
            f'text-transform:uppercase;letter-spacing:0.08em;color:#575757;">{label}</div>'
            f'<div class="{val_cls}" style="font-family:{mono};font-size:24px;line-height:30px;'
            f'font-weight:600;color:{val_color};margin:4px 0 2px 0;">{val}</div>'
            f'<div class="{sub_cls}" style="font-family:{mono};font-size:11px;line-height:15px;'
            f'color:{sub_color};">{sub}</div>'
            "</td></tr></table></td>"
        )

    sections.append(
        '<tr><td style="padding:20px 24px 8px 24px;">'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">'
        f'<tr>{"".join(stat_tds)}</tr>'
        "</table></td></tr>"
    )

    # Alerts box
    alerts = _alert_messages(metrics["overdue_ids"], metrics["blank_sponsor_ids"])
    if alerts:
        alert_rows = "".join(
            '<tr><td class="ev-alert" bgcolor="#F8F2E6" '
            f'style="background-color:#F8F2E6;border:1px solid #8A5A00;padding:10px 14px;'
            f'font-family:{mono};font-size:12px;line-height:18px;color:#141414;">'
            '<span class="ev-warn" style="color:#8A5A00;font-weight:600;">&#9650; WARN //</span> '
            f'<span class="ev-fg" style="color:#141414;">{_e(msg)}</span></td></tr>'
            '<tr><td height="8" style="font-size:1px;line-height:8px;">&nbsp;</td></tr>'
            for msg in alerts
        )
        sections.append(
            '<tr><td style="padding:4px 24px 8px 24px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">'
            f"{alert_rows}</table></td></tr>"
        )

    # Executive Summary
    if cleaned["summary"]:
        sum_rows = "".join(
            '<tr>'
            f'<td width="18" valign="top" class="ev-ink" style="font-family:{mono};font-size:13px;'
            f'line-height:22px;color:{ink_l};font-weight:600;padding:0 6px 8px 0;">&rarr;</td>'
            f'<td valign="top" class="ev-fg" style="font-family:{sans};font-size:14px;line-height:22px;'
            f'color:#141414;padding:0 0 8px 0;">{_e(pt)}</td>'
            "</tr>"
            for pt in cleaned["summary"]
        )
        sections.append(
            '<tr><td style="padding:10px 24px 8px 24px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
            'class="ev-panel ev-border" bgcolor="#F5F5F2" '
            'style="background-color:#F5F5F2;border:1px dashed #141414;">'
            f'<tr><td class="ev-strip" bgcolor="#EBEBE6" style="background-color:#EBEBE6;color:#141414;'
            f'border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:8px 14px;font-family:{mono};font-size:11px;line-height:15px;font-weight:600;'
            'text-transform:uppercase;letter-spacing:0.08em;">'
            f'<h2 style="margin:0;font:inherit;">EXECUTIVE SUMMARY // <span class="ev-ink" style="color:{ink_l};">{_e(note.upper())}</span></h2></td></tr>'
            '<tr><td style="padding:14px 14px 6px 14px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">'
            f"{sum_rows}</table></td></tr></table></td></tr>"
        )

    # Stage Moves
    if cleaned["stage_moves"]:
        mv_rows: list[str] = []
        for idx, mv in enumerate(cleaned["stage_moves"]):
            border_css = "border-top:1px dashed #C4C4BF;padding-top:10px;" if idx > 0 else ""
            badge = (
                f'<span class="ev-tag" style="display:inline-block;padding:1px 6px;margin-right:6px;'
                f'border:1px solid #C4C4BF;background-color:#EAEAE7;font-family:{mono};font-size:11px;'
                f'color:#141414;">{_e(mv["row_id"])}</span>'
                if mv["row_id"]
                else ""
            )
            from_s = _e(mv["from_stage"]) if mv["from_stage"] else "New"
            to_s = _e(mv["to_stage"]) if mv["to_stage"] else "&mdash;"
            from_chip = (
                '<table role="presentation" cellpadding="0" cellspacing="0" border="0">'
                f'<tr><td class="ev-tag" style="border:1px solid #C4C4BF;padding:1px 6px;'
                f'font-family:{mono};font-size:11px;line-height:16px;color:#141414;">'
                f"{from_s}</td></tr></table>"
            )
            to_chip = (
                '<table role="presentation" cellpadding="0" cellspacing="0" border="0">'
                f'<tr><td class="ev-ink" style="border:1px solid {sig_l};padding:1px 6px;'
                f'font-family:{mono};font-size:11px;line-height:16px;color:{ink_l};">'
                f"{to_s}</td></tr></table>"
            )
            transition_html = (
                '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin-top:4px;">'
                "<tr>"
                f'<td valign="middle">{from_chip}</td>'
                f'<td valign="middle" class="ev-ink" style="padding:0 6px;font-family:{mono};'
                f'font-size:12px;line-height:18px;color:{ink_l};">&rarr;</td>'
                f'<td valign="middle">{to_chip}</td>'
                "</tr></table>"
            )
            why_html = (
                f'<div class="ev-fg" style="font-family:{sans};font-size:13px;line-height:20px;'
                f'color:#141414;margin:4px 0 0 0;">{_e(mv["why"])}</div>'
                if mv["why"]
                else ""
            )
            mv_rows.append(
                f'<tr><td class="ev-soft" style="padding:0 0 10px 0;{border_css}">'
                f'<div class="ev-fg" style="font-family:{mono};font-size:13px;line-height:19px;'
                f'font-weight:600;color:#141414;">{badge}{_e(mv["title"])}</div>'
                f"{transition_html}"
                f"{why_html}</td></tr>"
            )
        n_mv = len(cleaned["stage_moves"])
        sections.append(
            '<tr><td style="padding:10px 24px 8px 24px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
            'class="ev-panel ev-border" bgcolor="#F5F5F2" '
            'style="background-color:#F5F5F2;border:1px dashed #141414;">'
            f'<tr><td class="ev-strip" bgcolor="#EBEBE6" style="background-color:#EBEBE6;color:#141414;'
            f'border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:8px 14px;font-family:{mono};font-size:11px;line-height:15px;font-weight:600;'
            'text-transform:uppercase;letter-spacing:0.08em;">'
            f'<h2 style="margin:0;font:inherit;">STAGE MOVES // <span class="ev-ink" style="color:{ink_l};">{n_mv} RECORDED</span></h2></td></tr>'
            '<tr><td style="padding:14px 14px 4px 14px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">'
            f'{"".join(mv_rows)}</table></td></tr></table></td></tr>'
        )

    # Shipped Outcomes
    if cleaned["shipped"]:
        sh_rows: list[str] = []
        for idx, item in enumerate(cleaned["shipped"]):
            border_css = "border-top:1px dashed #C4C4BF;padding-top:10px;" if idx > 0 else ""
            outcome_html = (
                f'<div class="ev-fg" style="font-family:{sans};font-size:13px;line-height:20px;'
                f'color:#141414;margin:4px 0 0 0;">{_e(item["outcome"])}</div>'
                if item["outcome"]
                else ""
            )
            ref_parts: list[str] = []
            for ref in item["refs"]:
                if ref["url"]:
                    ref_parts.append(
                        f'<a href="{_e(ref["url"])}" class="ev-ink" style="font-family:{mono};'
                        f'font-size:11px;color:{ink_l};text-decoration:underline;">{_e(ref["label"])}</a>'
                    )
                else:
                    ref_parts.append(
                        f'<span class="ev-tag" style="font-family:{mono};font-size:11px;'
                        f'color:#141414;">{_e(ref["label"])}</span>'
                    )
            refs_html = (
                '<div style="margin-top:6px;">' + " &middot; ".join(ref_parts) + "</div>"
                if ref_parts
                else ""
            )
            sh_rows.append(
                f'<tr><td class="ev-soft" style="padding:0 0 10px 0;{border_css}">'
                f'<div class="ev-fg" style="font-family:{mono};font-size:13px;line-height:19px;'
                f'font-weight:600;color:#141414;">{_e(item["title"])}</div>'
                f"{outcome_html}{refs_html}</td></tr>"
            )
        n_sh = len(cleaned["shipped"])
        sections.append(
            '<tr><td style="padding:10px 24px 8px 24px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
            'class="ev-panel ev-border" bgcolor="#F5F5F2" '
            'style="background-color:#F5F5F2;border:1px dashed #141414;">'
            f'<tr><td class="ev-strip" bgcolor="#EBEBE6" style="background-color:#EBEBE6;color:#141414;'
            f'border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:8px 14px;font-family:{mono};font-size:11px;line-height:15px;font-weight:600;'
            'text-transform:uppercase;letter-spacing:0.08em;">'
            f'<h2 style="margin:0;font:inherit;">WHAT SHIPPED // <span class="ev-ink" style="color:{ink_l};">{n_sh} OUTCOMES</span></h2></td></tr>'
            '<tr><td style="padding:14px 14px 4px 14px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">'
            f'{"".join(sh_rows)}</table></td></tr></table></td></tr>'
        )

    # Primary CTA button
    if artifact_url:
        sections.append(
            '<tr><td style="padding:16px 24px 20px 24px;" align="left">'
            '<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>'
            f'<td class="ev-btn" bgcolor="#F5F5F2" '
            f'style="background-color:#F5F5F2;border:2px solid {sig_l};padding:10px 18px;">'
            f'<a href="{_e(artifact_url)}" class="ev-ink" '
            f'style="display:inline-block;color:{ink_l};font-family:{mono};font-size:12px;'
            'line-height:16px;font-weight:700;text-transform:uppercase;letter-spacing:0.08em;'
            'text-decoration:none;">'
            f'<span class="ev-sig" style="color:{sig_l};">$ </span>OPEN FULL INTERACTIVE PORTFOLIO</a>'
            "</td></tr></table></td></tr>"
        )

    # Footer
    sections.append(
        '<tr><td class="ev-panel ev-soft" bgcolor="#F5F5F2" '
        f'style="background-color:#F5F5F2;border-top:1px dashed #C4C4BF;padding:14px 24px;'
        f'font-family:{mono};font-size:11px;line-height:17px;color:#575757;'
        'text-transform:uppercase;letter-spacing:0.06em;">'
        f'<div class="ev-muted" style="color:#575757;">{_e(cleaned["title"].upper())} // AS OF {_e(cleaned["as_of"].upper())}</div>'
        f'<div class="ev-muted" style="color:#575757;margin-top:2px;">OPS CONSOLE // BRAND: {_e(brand_badge.upper())}</div>'
        "</td></tr>"
    )

    preview = f'{cleaned["title"]}: {metrics["active_count"]} active, {delivering_cnt} delivering, {overdue_cnt} overdue, {delivered_cnt} delivered.'
    card_table = (
        '<table role="presentation" width="880" cellpadding="0" cellspacing="0" border="0" align="center" '
        'class="ev-card ev-border" bgcolor="#FFFFFE" '
        'style="width:880px;max-width:100%;background-color:#FFFFFE;border:1px solid #141414;">'
        f'{"".join(sections)}'
        "</table>"
    )
    raw_doc = (
        f'<html><head><meta charset="utf-8">{style_block}</head>'
        '<body class="ev-page" bgcolor="#EAEAE7" style="margin:0;padding:0;background-color:#EAEAE7;">'
        f'<div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#EAEAE7;">{_e(preview)}</div>'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" '
        'class="ev-page" bgcolor="#EAEAE7" style="background-color:#EAEAE7;">'
        '<tr><td align="center" class="ev-page" bgcolor="#EAEAE7" style="padding:20px 12px;background-color:#EAEAE7;">'
        f"{card_table}"
        "</td></tr></table></body></html>"
    )
    full_doc = raw_doc.encode("ascii", "xmlcharrefreplace").decode("ascii")
    card_fragment = card_table.encode("ascii", "xmlcharrefreplace").decode("ascii")
    return full_doc, card_fragment


def _render_email(
    cleaned: dict[str, Any],
    metrics: dict[str, Any],
    brand_name: str,
    palette: dict[str, dict[str, str]],
    is_placeholder: bool,
) -> str:
    """Render an Outlook-safe Ops Console summary email (880px table layout, light + dark)."""
    full_doc, _ = _render_email_parts(cleaned, metrics, brand_name, palette, is_placeholder)
    return full_doc


def render_email(view: dict[str, Any]) -> str:
    """Validate portfolio view and render an Outlook-safe Ops Console summary email."""
    cleaned, as_of_date, brand_name, palette, is_placeholder = _validate_view(view)
    metrics = compute_metrics(cleaned["rows"], as_of_date)
    return _render_email(cleaned, metrics, brand_name, palette, is_placeholder)


def _render_with_meta(
    view: dict[str, Any],
) -> tuple[str, dict[str, Any], str, bool, str, str]:
    """Validate portfolio view, compute metrics, and render standalone Ops Console v2.3 HTML."""
    cleaned, as_of_date, brand_name, palette, is_placeholder = _validate_view(view)
    metrics = compute_metrics(cleaned["rows"], as_of_date)
    email_subject = _email_subject(cleaned)
    email_html, email_clip_html = _render_email_parts(
        cleaned, metrics, brand_name, palette, is_placeholder
    )
    email_plain = _render_email_plain(cleaned, metrics)

    total = len(cleaned["rows"])
    delivering_cnt = metrics["stage_counts"]["3. Delivering"]
    delivered_cnt = metrics["stage_counts"]["4. Delivered"]
    stopped_cnt = metrics["stage_counts"]["5. Stopped"]
    overdue_cnt = len(metrics["overdue_ids"])
    overdue_set = set(metrics["overdue_ids"])

    eyebrow_text = _eyebrow_text(cleaned)

    brand_badge = f"{brand_name} (placeholder)" if is_placeholder else brand_name
    alerts_html = _render_alerts(metrics["overdue_ids"], metrics["blank_sponsor_ids"])
    alerts_wrap = f'<div class="alert-stack">{alerts_html}</div>' if alerts_html else ""

    summary_section = _render_summary_block(cleaned)

    # Stat tiles + Stage split legend
    stage_legend_items: list[str] = []
    for idx, stage in enumerate(STAGES):
        cnt = metrics["stage_counts"][stage]
        stage_legend_items.append(
            f'<span class="legend-item"><span class="swatch" style="background:var(--cat-{idx + 1})" '
            f'aria-hidden="true"></span><span>{_e(stage)} ({cnt})</span></span>'
        )
    stage_split_body = (
        f'<div class="chart-legend">{"".join(stage_legend_items)}</div>'
        '<div class="chart-host" data-chart="stage-split"></div>'
        f"{_render_stage_split_table(metrics, total)}"
        if total
        else (
            '<div class="empty-state">'
            '<div class="empty-glyph" aria-hidden="true">[ ]</div>'
            '<div class="empty-title">No initiatives to split</div>'
            '<p class="prose-line">Add rows to the board to view stage distribution.</p>'
            "</div>"
        )
    )

    overdue_context = (
        '<span class="pill pill-warn"><span aria-hidden="true">▲</span> Action needed</span>'
        if overdue_cnt
        else "All open bets within 7d"
    )
    delivered_context = f"+ {stopped_cnt} stopped" if stopped_cnt else "Outcomes live"

    stats_section = (
        '<section aria-labelledby="sec-stats">'
        '<h2 id="sec-stats" class="sec-head">Portfolio snapshot</h2>'
        '<div class="stat-grid">'
        '<div class="panel stat-tile reveal">'
        '<div class="stat-label">Active bets</div>'
        f'<div class="stat-value-row"><span class="stat-value">{metrics["active_count"]}</span>'
        f'<span class="stat-unit">/ {total}</span></div>'
        '<div class="stat-context">Exploring, committed, delivering</div>'
        "</div>"
        '<div class="panel stat-tile reveal">'
        '<div class="stat-label">Delivering</div>'
        f'<div class="stat-value-row"><span class="stat-value">{delivering_cnt}</span>'
        '<span class="stat-unit">in flight</span></div>'
        '<div class="stat-context">Active build or rollout</div>'
        "</div>"
        '<div class="panel stat-tile reveal">'
        '<div class="stat-label">Overdue (&gt;7d)</div>'
        f'<div class="stat-value-row"><span class="stat-value">{overdue_cnt}</span>'
        '<span class="stat-unit">open</span></div>'
        f'<div class="stat-context">{overdue_context}</div>'
        "</div>"
        '<div class="panel stat-tile reveal">'
        '<div class="stat-label">Delivered</div>'
        f'<div class="stat-value-row"><span class="stat-value">{delivered_cnt}</span>'
        '<span class="stat-unit">closed</span></div>'
        f'<div class="stat-context">{delivered_context}</div>'
        "</div>"
        "</div>"
        '<div class="panel reveal">'
        f'<div class="strip"><span>Stage split // <em class="strip-note">{total} initiatives</em></span>'
        '<span class="strip-meta">share</span></div>'
        f'<div class="panel-body">{stage_split_body}</div>'
        "</div>"
        "</section>"
    )

    # Roadmap section
    has_dated_rows = any(r["start_date"] or r["milestone_date"] for r in cleaned["rows"])
    if has_dated_rows:
        roadmap_legend = (
            '<div class="chart-legend">'
            '<span class="legend-item"><span class="swatch" style="background:var(--signal)" aria-hidden="true"></span>Delivering</span>'
            '<span class="legend-item"><span class="swatch swatch-dashed" aria-hidden="true"></span>Exploring / Committed</span>'
            '<span class="legend-item"><span class="swatch swatch-warn" aria-hidden="true"></span>▲ Overdue</span>'
            '<span class="legend-item"><span class="swatch" style="background:var(--muted)" aria-hidden="true"></span>Delivered / Stopped</span>'
            '<span class="legend-item"><span class="swatch swatch-diamond" aria-hidden="true"></span>Milestone</span>'
            f'<span class="legend-item"><span class="swatch swatch-line" aria-hidden="true"></span>Today ({_e(cleaned["as_of"])})</span>'
            "</div>"
        )
        roadmap_body = (
            f"{roadmap_legend}"
            '<div class="chart-host" data-chart="roadmap"></div>'
            '<noscript><p class="muted-note">Enable JavaScript to render the SVG roadmap timeline. '
            "Milestone dates are listed in the table below.</p></noscript>"
            f"{_render_roadmap_table(cleaned['rows'], overdue_set)}"
        )
    else:
        roadmap_body = (
            '<div class="empty-state">'
            '<div class="empty-glyph" aria-hidden="true">[ ]</div>'
            '<div class="empty-title">No dated milestones to plot</div>'
            '<p class="prose-line">Add ISO milestone_date values to rows to render the roadmap bars.</p>'
            "</div>"
        )

    roadmap_section = (
        '<section aria-labelledby="sec-roadmap">'
        '<h2 id="sec-roadmap" class="sec-head">Roadmap</h2>'
        '<div class="panel reveal">'
        f'<div class="strip"><span>Milestone timeline // <em class="strip-note">as of {_e(cleaned["as_of"])}</em></span>'
        '<span class="strip-meta">weeks</span></div>'
        f'<div class="panel-body">{roadmap_body}</div>'
        "</div>"
        "</section>"
    )

    # Mix (Themes + Roles) and Weekly Movement (2-column grid)
    role_total = sum(metrics["role_counts"].values())
    role_legend = "".join(
        f'<span class="legend-item"><span class="swatch" style="background:var(--cat-{idx + 1})" '
        f'aria-hidden="true"></span><span>{_e(role)} ({metrics["role_counts"][role]})</span></span>'
        for idx, role in enumerate(ROLES)
    )
    theme_block = (
        '<div class="chart-subhead">By theme</div>'
        '<div class="chart-host" data-chart="theme-bars"></div>'
        if metrics["theme_counts"]
        else (
            '<div class="chart-subhead">By theme</div>'
            '<div class="empty-state"><div class="empty-glyph" aria-hidden="true">[ ]</div>'
            '<div class="empty-title">No themes recorded</div></div>'
        )
    )
    role_block = (
        '<div class="chart-subhead">By role</div>'
        f'<div class="chart-legend">{role_legend}</div>'
        '<div class="chart-host" data-chart="role-split"></div>'
        if role_total
        else (
            '<div class="chart-subhead">By role</div>'
            '<div class="empty-state"><div class="empty-glyph" aria-hidden="true">[ ]</div>'
            '<div class="empty-title">No roles recorded</div></div>'
        )
    )
    mix_panel = (
        '<div class="panel reveal">'
        '<div class="strip"><span>Theme &amp; role mix // <em class="strip-note">distribution</em></span>'
        '<span class="strip-meta">rows</span></div>'
        f'<div class="panel-body">{theme_block}{role_block}{_render_mix_table(metrics)}</div>'
        "</div>"
    )

    if cleaned["weekly_movement"]:
        wk_body = (
            '<div class="chart-legend">'
            '<span class="legend-item"><span class="swatch" style="background:var(--cat-1)" aria-hidden="true"></span>Shipped</span>'
            '<span class="legend-item"><span class="swatch" style="background:var(--cat-2)" aria-hidden="true"></span>Stage moves</span>'
            "</div>"
            '<div class="chart-host" data-chart="weekly-movement"></div>'
            f"{_render_weekly_table(cleaned['weekly_movement'])}"
        )
        wk_note = f'{len(cleaned["weekly_movement"])} weeks'
    else:
        wk_body = (
            '<div class="empty-state">'
            '<div class="empty-glyph" aria-hidden="true">[ ]</div>'
            '<div class="empty-title">No weekly movement recorded</div>'
            '<p class="prose-line">Include a weekly_movement array in the view JSON to plot shipped outcomes and stage moves over time.</p>'
            "</div>"
        )
        wk_note = "no data"

    weekly_panel = (
        '<div class="panel reveal">'
        f'<div class="strip"><span>Weekly movement // <em class="strip-note">{_e(wk_note)}</em></span>'
        '<span class="strip-meta">count</span></div>'
        f'<div class="panel-body">{wk_body}</div>'
        "</div>"
    )

    breakdown_section = (
        '<section aria-labelledby="sec-breakdown">'
        '<h2 id="sec-breakdown" class="sec-head">Breakdown &amp; movement</h2>'
        f'<div class="two-col">{mix_panel}{weekly_panel}</div>'
        "</section>"
    )

    board_section = _render_board_section(cleaned["rows"], metrics)

    css = (
        _CSS_TEMPLATE
        .replace("__SIG_L__", palette["light"]["signal"])
        .replace("__INK_L__", palette["light"]["ink"])
        .replace("__ON_L__", palette["light"]["on"])
        .replace("__SIG_D__", palette["dark"]["signal"])
        .replace("__INK_D__", palette["dark"]["ink"])
        .replace("__ON_D__", palette["dark"]["on"])
    )

    embedded_payload = {
        "as_of": cleaned["as_of"],
        "weekly_movement": cleaned["weekly_movement"],
        "metrics": {
            "stage_counts": metrics["stage_counts"],
            "active_count": metrics["active_count"],
            "overdue_ids": metrics["overdue_ids"],
            "blank_sponsor_ids": metrics["blank_sponsor_ids"],
            "theme_counts": [[t, c] for t, c in metrics["theme_counts"]],
            "role_counts": metrics["role_counts"],
        },
        "rows": [
            {
                "row_id": r["row_id"],
                "title": r["title"],
                "stage": r["stage"],
                "start_date": r["start_date"],
                "milestone_date": r["milestone_date"],
            }
            for r in cleaned["rows"]
        ],
        "outlook_email": {
            "subject": email_subject,
            "html": email_clip_html,
            "plain": email_plain,
        },
    }
    json_blob = _safe_json_for_script(embedded_payload)

    week_chip = f'<span class="meta-chip" translate="no">{_e(cleaned["week"])}</span>' if cleaned["week"] else ""
    if cleaned["outlook_draft_url"]:
        outlook_action_html = (
            f'<a class="btn btn-outlook" href="{_e(cleaned["outlook_draft_url"])}" '
            'target="_blank" rel="noopener noreferrer" data-outlook-mode="direct">Open in Outlook</a>'
        )
    else:
        outlook_action_html = (
            '<button class="btn btn-outlook" type="button" '
            'data-open-outlook data-outlook-mode="clipboard">Copy for Outlook</button>'
        )

    html_doc = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#EAEAE7" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0D0E0F" media="(prefers-color-scheme: dark)">
<title>{_e(cleaned["title"])} — Ops Console</title>
<style>{css}</style>
</head>
<body>
<a class="skip-link" href="#main">Skip to main content</a>

<header class="topbar">
  <div class="topbar-inner">
    <div class="topbar-meta">
      <span class="topbar-title">{_e(cleaned["title"])}</span>
      <span class="meta-chip" translate="no">{_e(cleaned["as_of"])}</span>
      {week_chip}
      <span class="meta-chip meta-chip-brand" translate="no">{_e(brand_badge)}</span>
    </div>
    <div class="topbar-actions">
      <button class="btn" type="button" id="print-btn">Print</button>
      {outlook_action_html}
      <button class="theme-btn" type="button" data-theme-toggle aria-pressed="false" aria-label="Switch to dark theme"><svg viewBox="0 0 24 24" aria-hidden="true"><circle class="core" cx="12" cy="12" r="4"/><g class="rays"><line style="--i:0" x1="12" y1="2" x2="12" y2="4"/><line style="--i:1" x1="17.66" y1="6.34" x2="19.07" y2="4.93"/><line style="--i:2" x1="20" y1="12" x2="22" y2="12"/><line style="--i:3" x1="17.66" y1="17.66" x2="19.07" y2="19.07"/><line style="--i:4" x1="12" y1="20" x2="12" y2="22"/><line style="--i:5" x1="4.93" y1="19.07" x2="6.34" y2="17.66"/><line style="--i:6" x1="2" y1="12" x2="4" y2="12"/><line style="--i:7" x1="4.93" y1="4.93" x2="6.34" y2="6.34"/></g><path class="moon" pathLength="1" d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg></button>
    </div>
  </div>
</header>

<main id="main" class="shell">
  <section class="panel console-header reveal" aria-labelledby="page-title">
    <div class="eyebrow"><span class="led" aria-hidden="true"></span><span>{_e(eyebrow_text)}</span></div>
    <h1 id="page-title" class="display-title" aria-label="{_e(cleaned["title"])}"><span class="prompt" aria-hidden="true">&gt; </span><span class="title-text">{_e(cleaned["title"])}</span><span class="cursor" aria-hidden="true">█</span></h1>
    {alerts_wrap}
  </section>

  {summary_section}
  {stats_section}
  {roadmap_section}
  {breakdown_section}
  {board_section}
</main>

<footer class="page-footer">
  <span>Ops Console v2.3 // brand: {_e(brand_badge)}</span>
  <span>Theme: light + dark + print // as of {_e(cleaned["as_of"])}</span>
</footer>

<div class="ops-toast" id="ops-toast" aria-hidden="true"></div>
<div class="sr-only" id="outlook-live-status" role="status" aria-live="polite"></div>
<script id="portfolio-data" type="application/json">{json_blob}</script>
<script>{_JS_TEMPLATE}</script>
</body>
</html>
"""
    return html_doc, metrics, brand_name, is_placeholder, email_html, email_subject


def render(view: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    """Validate portfolio view, compute metrics, and render standalone Ops Console v2.3 HTML."""
    html_doc, metrics, _, _, _, _ = _render_with_meta(view)
    return html_doc, metrics


# ---------------------------------------------------------------------------
# CLI & file loaders
# ---------------------------------------------------------------------------

def _load_json(path: Path, label: str) -> Any:
    try:
        with path.open("r", encoding="utf-8") as fh:
            return json.load(fh)
    except json.JSONDecodeError as exc:
        raise ViewError(f"Invalid JSON in {label} ({path}): {exc.msg} at line {exc.lineno}.") from exc


def _load_board_csv(path: Path) -> list[dict[str, str]]:
    rows: list[dict[str, str]] = []
    with path.open("r", encoding="utf-8-sig", newline="") as fh:
        reader = csv.DictReader(fh)
        if not reader.fieldnames:
            raise ViewError(f"Board CSV {path} has no header row.")
        headers = {
            h.strip().lower()
            for h in reader.fieldnames
            if h is not None and h.strip()
        }
        missing = [req.title() for req in _CSV_REQUIRED_HEADERS if req not in headers]
        if missing:
            raise ViewError(
                f"Board CSV {path} is missing required column(s): {', '.join(missing)}."
            )
        for raw_row in reader:
            cleaned_row = {
                k.strip().lower(): v.strip()
                for k, v in raw_row.items()
                if k is not None and v is not None
            }
            if not any(cleaned_row.values()):
                continue
            mapped: dict[str, str] = {}
            for csv_col, target_key in _CSV_FIELD_MAP.items():
                if csv_col in cleaned_row:
                    mapped[target_key] = cleaned_row[csv_col]
            rows.append(mapped)
    return rows


def _split_emails(values: list[str] | None) -> list[str]:
    out: list[str] = []
    for raw in values or []:
        for part in raw.split(","):
            addr = part.strip()
            if addr:
                out.append(addr)
    return out


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Render a standalone Ops Console v2.3 executive portfolio HTML page."
    )
    parser.add_argument("--view", required=True, type=Path, help="Path to portfolio view JSON.")
    parser.add_argument("--board", type=Path, help="Optional board CSV path used when view has no rows.")
    parser.add_argument("--ledger", type=Path, help="Optional curated.json ledger path for config defaults.")
    parser.add_argument("--brand", type=str, help="Optional brand preset name or #RRGGBB hex override.")
    parser.add_argument("--out", required=True, type=Path, help="Output HTML file path.")
    parser.add_argument("--out-email", type=Path, help="Optional output path for Outlook-safe summary email HTML.")
    parser.add_argument("--artifact-url", type=str, help="Optional published web artifact URL (http/https).")
    parser.add_argument("--outlook-draft-url", type=str, help="Optional direct Outlook draft URL (http/https).")
    parser.add_argument(
        "--no-outlook-draft",
        "--shared",
        dest="no_outlook_draft",
        action="store_true",
        help="Clear any outlook_draft_url before rendering (use when publishing a shared artifact).",
    )
    parser.add_argument(
        "--create-outlook-draft",
        action="store_true",
        help="Create an Outlook draft via outlook_draft.py (Mail.ReadWrite draft-only) and embed its direct link.",
    )
    parser.add_argument(
        "--to",
        action="append",
        default=[],
        help="Optional recipient email(s) for --create-outlook-draft (repeatable or comma-separated).",
    )
    parser.add_argument(
        "--cc",
        action="append",
        default=[],
        help="Optional CC email(s) for --create-outlook-draft (repeatable or comma-separated).",
    )
    parser.add_argument("--tenant", type=str, help="Optional Entra tenant ID override for --create-outlook-draft.")

    args = parser.parse_args(argv)
    try:
        view = _load_json(args.view, "--view")
        if not isinstance(view, dict):
            raise ViewError("--view must contain a JSON object.")
        view = dict(view)

        if args.ledger is not None:
            ledger = _load_json(args.ledger, "--ledger")
            if not isinstance(ledger, dict):
                raise ViewError("--ledger must contain a JSON object.")
            cfg = ledger.get("config")
            if isinstance(cfg, dict):
                if not view.get("brand") and args.brand is None:
                    if cfg.get("brand"):
                        view["brand"] = cfg["brand"]
                    if "brand_placeholder" not in view and cfg.get("brand_placeholder") is not None:
                        view["brand_placeholder"] = cfg["brand_placeholder"]
                if not view.get("scope") and isinstance(cfg.get("scope"), str) and cfg["scope"].strip():
                    view["scope"] = cfg["scope"]
                if not view.get("audience"):
                    raw_aud = cfg.get("audience")
                    if isinstance(raw_aud, str) and raw_aud.strip():
                        view["audience"] = raw_aud
                    elif isinstance(raw_aud, dict):
                        exec_aud = raw_aud.get("executive")
                        if isinstance(exec_aud, str) and exec_aud.strip():
                            view["audience"] = exec_aud

        if args.board is not None and not view.get("rows"):
            view["rows"] = _load_board_csv(args.board)

        if args.brand is not None:
            view["brand"] = args.brand
        if args.artifact_url is not None:
            view["artifact_url"] = args.artifact_url
        if args.no_outlook_draft:
            if args.outlook_draft_url is not None or args.create_outlook_draft:
                raise ViewError(
                    "--no-outlook-draft / --shared cannot be combined with --outlook-draft-url or --create-outlook-draft."
                )
            view.pop("outlook_draft_url", None)
        elif args.outlook_draft_url is not None:
            view["outlook_draft_url"] = args.outlook_draft_url

        html_out, _, brand_name, is_placeholder, email_html, email_subject = _render_with_meta(view)

        if args.create_outlook_draft:
            script_dir = str(Path(__file__).resolve().parent)
            if script_dir not in sys.path:
                sys.path.insert(0, script_dir)
            try:
                import outlook_draft  # type: ignore[import-not-found]
            except ImportError as exc:
                print(f"error: outlook_draft helper is not installed: {exc}", file=sys.stderr)
                return 1
            try:
                tenant = outlook_draft.resolve_tenant(tenant=args.tenant, ledger_path=args.ledger)
                draft = outlook_draft.create_draft(
                    email_subject,
                    email_html,
                    to=_split_emails(args.to),
                    cc=_split_emails(args.cc),
                    tenant=tenant,
                )
            except Exception as exc:  # noqa: BLE001
                print(f"error: failed to create Outlook draft: {exc}", file=sys.stderr)
                return 1
            web_link = draft.get("web_link") if isinstance(draft, dict) else None
            if not web_link:
                print("error: Outlook draft response did not include web_link.", file=sys.stderr)
                return 1
            view["outlook_draft_url"] = web_link
            html_out, _, brand_name, is_placeholder, email_html, email_subject = _render_with_meta(view)
            print(f"Created Outlook draft: {web_link}")

        args.out.parent.mkdir(parents=True, exist_ok=True)
        args.out.write_text(html_out, encoding="utf-8")

        if args.out_email is not None:
            args.out_email.parent.mkdir(parents=True, exist_ok=True)
            args.out_email.write_text(email_html, encoding="utf-8")

        brand_desc = f"{brand_name} (placeholder hex)" if is_placeholder else brand_name
        email_note = f", email: {args.out_email}" if args.out_email is not None else ""
        print(f"Wrote {args.out}{email_note} — brand: {brand_desc}, theme: light + dark + print")
        return 0
    except (ViewError, csv.Error, OSError, UnicodeDecodeError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    raise SystemExit(main())

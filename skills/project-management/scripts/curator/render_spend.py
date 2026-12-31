#!/usr/bin/env python3
"""Repeatable 30-day AI spend report by repository and optional monorepo workstream.

Stdlib only (Python 3.11+). Reads local OpenCode SQLite and Claude Code JSONL logs,
reconciles against vendor billing console totals with a single denominator, and
renders an Ops Console HTML report plus plain-text executive prose (`brief.txt`).

Exit 0 on success, 2 on invalid config, dates, brand, or URLs.
"""
from __future__ import annotations

import argparse
import datetime as dt
import html
import json
import math
import os
import re
import sqlite3
import sys
import urllib.parse
from collections import defaultdict
from pathlib import Path
from typing import Any

MONTHS = (
    "Jan", "Feb", "Mar", "Apr", "May", "Jun",
    "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
)
ASSETS_DIR = Path(__file__).resolve().parents[3] / "visual-design" / "scenes" / "assets" / "page"

_HEX_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")
_ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
_UNSAFE_SCHEME_RE = re.compile(
    r"^(?:javascript|vbscript|data|file|blob|mailto|tel|about):", re.IGNORECASE
)
_TEMPLATE_KEY_RE = re.compile(r"\{([A-Za-z0-9_]+)\}")

# Published list rates per million tokens (USD).
CLAUDE_PRICES: dict[str, dict[str, float]] = {
    "opus": {"input": 4.0, "output": 20.0, "cache_read": 0.2, "cache_write": 5.0},
    "sonnet": {"input": 2.0, "output": 10.0, "cache_read": 0.1, "cache_write": 2.5},
    "haiku": {"input": 0.1, "output": 0.5, "cache_read": 0.01, "cache_write": 0.125},
}

CURSOR_PRICES: dict[str, dict[str, float]] = {
    "gemini-4-neon": {"input": 3.0, "output": 15.0, "cache_read": 0.15, "cache_write": 0.0},
    "gemini-4-neon-1m": {"input": 3.0, "output": 15.0, "cache_read": 0.15, "cache_write": 0.0},
    "gemini-4-hydrogen": {"input": 1.5, "output": 7.5, "cache_read": 0.075, "cache_write": 0.0},
    "gemini-4-carbon": {"input": 2.0, "output": 10.0, "cache_read": 0.1, "cache_write": 0.0},
    "gemini-4-argon": {"input": 2.0, "output": 10.0, "cache_read": 0.1, "cache_write": 0.0},
    "claude-opus-5-5": {"input": 4.0, "output": 20.0, "cache_read": 0.2, "cache_write": 5.0},
    "claude-sonnet-5-5": {"input": 2.0, "output": 10.0, "cache_read": 0.1, "cache_write": 2.5},
    "claude-haiku-5-5": {"input": 0.1, "output": 0.5, "cache_read": 0.01, "cache_write": 0.125},
    "grok-4.7": {"input": 2.0, "output": 6.0, "cache_read": 0.5, "cache_write": 0.0},
    "deepseek-v4.1-flash": {"input": 0.3, "output": 1.2, "cache_read": 0.006, "cache_write": 0.0},
}

_BRAND_PRESETS: dict[str, dict[str, dict[str, str]]] = {
    "ops-orange": {
        "light": {"signal": "#DA4800", "ink": "#A22B00", "on": "#111111"},
        "dark": {"signal": "#FF8642", "ink": "#FF9960", "on": "#111111"},
    },
    "red": {
        "light": {"signal": "#D92D20", "ink": "#C8140B", "on": "#FFFFFF"},
        "dark": {"signal": "#F66E5D", "ink": "#FB8371", "on": "#111111"},
    },
    "amber": {
        "light": {"signal": "#BD760A", "ink": "#8F5702", "on": "#111111"},
        "dark": {"signal": "#D78B2A", "ink": "#E4983A", "on": "#111111"},
    },
    "green": {
        "light": {"signal": "#199A52", "ink": "#05743A", "on": "#111111"},
        "dark": {"signal": "#44B86F", "ink": "#53C57B", "on": "#111111"},
    },
    "teal": {
        "light": {"signal": "#0E9488", "ink": "#0C7066", "on": "#111111"},
        "dark": {"signal": "#41B3A6", "ink": "#50C0B3", "on": "#111111"},
    },
    "cyan": {
        "light": {"signal": "#0891B2", "ink": "#056E88", "on": "#111111"},
        "dark": {"signal": "#3BAECF", "ink": "#4BBADD", "on": "#111111"},
    },
    "blue": {
        "light": {"signal": "#2563EB", "ink": "#1C59E0", "on": "#FFFFFF"},
        "dark": {"signal": "#6A9BFD", "ink": "#7FA9FD", "on": "#111111"},
    },
    "indigo": {
        "light": {"signal": "#4F46E5", "ink": "#4F46E5", "on": "#FFFFFF"},
        "dark": {"signal": "#8792FF", "ink": "#96A2FE", "on": "#111111"},
    },
    "violet": {
        "light": {"signal": "#7C3AED", "ink": "#7936E9", "on": "#FFFFFF"},
        "dark": {"signal": "#A486FD", "ink": "#AF98FE", "on": "#111111"},
    },
    "pink": {
        "light": {"signal": "#DB2777", "ink": "#C30265", "on": "#FFFFFF"},
        "dark": {"signal": "#F06A99", "ink": "#F67FA6", "on": "#111111"},
    },
    "graphite": {
        "light": {"signal": "#52525B", "ink": "#52525B", "on": "#FFFFFF"},
        "dark": {"signal": "#9D9DA7", "ink": "#AAAAB4", "on": "#111111"},
    },
}

DEFAULT_CONFIG: dict[str, Any] = {
    "monorepo": "",
    "monorepo_default_bucket": "Main Branch & General Ops",
    "monorepo_default_desc": "Direct main/HEAD sessions and small operational fixes without a feature branch",
    "projects": [],
    "workspace_root_suffixes": [],
    "monorepo_features": [],
    "brand": "ops-orange",
    "portfolio_label": "Engineering Portfolio",
    "related_brief_url": "",
    "related_brief_label": "Related Executive Brief",
    "non_cli_note": "non-CLI products and secondary-machine usage",
    "ask_status": "For visibility (no new approval needed).",
    "recommendation": "",
    "why_now": "",
    "actions": [],
    "script_command_note": "python3 ~/.agents/skills/project-management/scripts/curator/render_spend.py --ledger ~/.agents/skills/project-management/curated.json",
    "ci_feature_names": [],
    "group_totals": {},
}


class SpendError(ValueError):
    """Raised when config, date, brand, or URL validation fails."""


# ---------------------------------------------------------------------------
# Brand OKLCH derivation (matches visual-design)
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
        v = int(math.floor(_gam(max(0.0, min(1.0, x))) * 255.0 + 0.5))
        parts.append(f"{max(0, min(255, v)):02X}")
    return "#" + "".join(parts)


def derive_brand(hex_color: str) -> dict[str, dict[str, str]]:
    """Derive light/dark signal, ink, and on-signal tokens from a #RRGGBB hex."""
    if not isinstance(hex_color, str) or not _HEX_RE.match(hex_color.strip()):
        raise SpendError(f"Invalid hex color {hex_color!r}; expected #RRGGBB.")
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


def resolve_brand(brand: str | None) -> tuple[str, dict[str, dict[str, str]]]:
    """Resolve a preset name or #RRGGBB hex into (brand_name, palette)."""
    if brand is None:
        raw = "ops-orange"
    elif isinstance(brand, str):
        raw = brand.strip() or "ops-orange"
    else:
        raise SpendError(f"Brand must be a string, got {type(brand).__name__}.")

    key = raw.lower()
    if key in _BRAND_PRESETS:
        p = _BRAND_PRESETS[key]
        return key, {"light": dict(p["light"]), "dark": dict(p["dark"])}

    if _HEX_RE.match(raw):
        norm = raw.upper()
        return norm, derive_brand(norm)

    presets = ", ".join(_BRAND_PRESETS)
    raise SpendError(f"Unknown brand {brand!r}. Use a preset ({presets}) or a #RRGGBB hex.")


# ---------------------------------------------------------------------------
# Validation & config loading
# ---------------------------------------------------------------------------

def validate_url(value: Any, field: str) -> str:
    """Validate an optional http:// or https:// URL. Rejects unsafe schemes."""
    if value is None or value == "":
        return ""
    if not isinstance(value, str):
        raise SpendError(f"Field {field!r} must be a string.")
    text = value.strip()
    if not text:
        return ""
    collapsed = re.sub(r"[\x00-\x20]+", "", text)
    if _UNSAFE_SCHEME_RE.match(collapsed):
        raise SpendError(
            f"Unsafe URL scheme in {field!r}: {text!r}. Only http:// and https:// are allowed."
        )
    parsed = urllib.parse.urlsplit(text)
    if parsed.scheme.lower() not in ("http", "https") or not parsed.netloc:
        raise SpendError(
            f"Invalid URL in {field!r}: {text!r}. Only http:// and https:// URLs with a host are allowed."
        )
    return text


def parse_iso_date(value: str, field: str) -> dt.date:
    if not isinstance(value, str) or not _ISO_DATE_RE.match(value.strip()):
        raise SpendError(f"Invalid date {value!r} for {field!r}; expected YYYY-MM-DD.")
    try:
        return dt.date.fromisoformat(value.strip())
    except ValueError as exc:
        raise SpendError(f"Invalid calendar date {value!r} for {field!r}.") from exc


def load_config(
    ledger_path: str | Path | None = None,
    config_path: str | Path | None = None,
    brand_override: str | None = None,
    related_brief_url_override: str | None = None,
) -> dict[str, Any]:
    """Load and validate spend config from --ledger (config.spend) and/or --config."""
    cfg = dict(DEFAULT_CONFIG)
    cfg["projects"] = []
    cfg["workspace_root_suffixes"] = []
    cfg["monorepo_features"] = []
    cfg["actions"] = []
    cfg["ci_feature_names"] = []
    cfg["group_totals"] = {}

    ledger_brand: str | None = None
    if ledger_path:
        p = Path(ledger_path)
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise SpendError(f"Failed to read ledger {p}: {exc}") from exc
        if not isinstance(raw, dict):
            raise SpendError(f"Ledger {p} must contain a JSON object.")
        root_cfg = raw.get("config") or {}
        if not isinstance(root_cfg, dict):
            raise SpendError(f"Ledger {p} 'config' must be an object.")
        if isinstance(root_cfg.get("brand"), str) and root_cfg["brand"].strip():
            ledger_brand = root_cfg["brand"].strip()
        spend_cfg = root_cfg.get("spend") or {}
        if not isinstance(spend_cfg, dict):
            raise SpendError(f"Ledger {p} 'config.spend' must be an object.")
        cfg.update(spend_cfg)
        if not spend_cfg.get("brand") and ledger_brand:
            cfg["brand"] = ledger_brand

    if config_path:
        p = Path(config_path)
        try:
            raw = json.loads(p.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            raise SpendError(f"Failed to read config {p}: {exc}") from exc
        if not isinstance(raw, dict):
            raise SpendError(f"Config {p} must contain a JSON object.")
        if isinstance(raw.get("config"), dict) and isinstance(raw["config"].get("spend"), dict):
            spend_cfg = raw["config"]["spend"]
            if not spend_cfg.get("brand") and isinstance(raw["config"].get("brand"), str):
                cfg["brand"] = raw["config"]["brand"].strip()
            cfg.update(spend_cfg)
        elif isinstance(raw.get("spend"), dict):
            cfg.update(raw["spend"])
        else:
            cfg.update(raw)

    if brand_override:
        cfg["brand"] = brand_override
    if related_brief_url_override is not None and related_brief_url_override != "":
        cfg["related_brief_url"] = related_brief_url_override

    # Validate brand and URLs up front.
    resolve_brand(cfg.get("brand"))
    cfg["related_brief_url"] = validate_url(cfg.get("related_brief_url"), "related_brief_url")

    # Normalize list/dict fields.
    if not isinstance(cfg.get("projects"), list):
        raise SpendError("config.spend.projects must be a list.")
    if not isinstance(cfg.get("monorepo_features"), list):
        raise SpendError("config.spend.monorepo_features must be a list.")
    if not isinstance(cfg.get("workspace_root_suffixes"), list):
        raise SpendError("config.spend.workspace_root_suffixes must be a list.")
    if not isinstance(cfg.get("actions"), list):
        raise SpendError("config.spend.actions must be a list.")
    if not isinstance(cfg.get("ci_feature_names"), list):
        raise SpendError("config.spend.ci_feature_names must be a list.")
    if not isinstance(cfg.get("group_totals"), dict):
        raise SpendError("config.spend.group_totals must be an object.")

    return cfg


# ---------------------------------------------------------------------------
# Pricing & classification
# ---------------------------------------------------------------------------

def price_claude(model_id: str, inp: int, out: int, cr: int, cw: int) -> float:
    m = (model_id or "").lower()
    for fam in ("opus", "sonnet", "haiku"):
        if fam in m:
            p = CLAUDE_PRICES[fam]
            return (
                inp * p["input"]
                + out * p["output"]
                + cr * p["cache_read"]
                + cw * p["cache_write"]
            ) / 1e6
    return 0.0


def price_cursor(model_id: str, inp: int, out: int, cr: int, cw: int) -> float:
    m = (model_id or "").lower()
    p = CURSOR_PRICES.get(m)
    if not p:
        for k, v in CURSOR_PRICES.items():
            if k in m:
                p = v
                break
    if not p:
        return 0.0
    return (
        inp * p["input"]
        + out * p["output"]
        + cr * p["cache_read"]
        + cw * p["cache_write"]
    ) / 1e6


def normalize_project(path_str: str, config: dict[str, Any]) -> str:
    if not path_str:
        return "Other / Scratchpad"
    for rule in config.get("projects", []):
        needle = rule.get("match") or ""
        name = rule.get("name") or needle
        if needle and needle in path_str:
            return name
    for suffix in config.get("workspace_root_suffixes", []):
        if suffix and path_str.endswith(suffix):
            return "Workspace Root / Cross-Repo"
    return "Other / Scratchpad"


def classify_monorepo_feature(label: str, config: dict[str, Any]) -> str:
    text = (label or "").lower()
    for rule in config.get("monorepo_features", []):
        name = rule.get("name") or ""
        for pat in rule.get("patterns", []):
            if pat and re.search(pat, text):
                return name
    return config.get("monorepo_default_bucket") or DEFAULT_CONFIG["monorepo_default_bucket"]


# ---------------------------------------------------------------------------
# Data collection
# ---------------------------------------------------------------------------

def collect_data(
    since_dt: dt.datetime,
    until_dt: dt.datetime,
    config: dict[str, Any],
    opencode_db: str | Path | None = None,
    claude_dir: str | Path | None = None,
) -> dict[str, Any]:
    since_ms = int(since_dt.timestamp() * 1000)
    until_ms = int(until_dt.timestamp() * 1000)
    monorepo = (config.get("monorepo") or "").strip()
    default_bucket = config.get("monorepo_default_bucket") or DEFAULT_CONFIG["monorepo_default_bucket"]
    default_desc = config.get("monorepo_default_desc") or DEFAULT_CONFIG["monorepo_default_desc"]

    proj_desc: dict[str, str] = {
        "Workspace Root / Cross-Repo": "Cross-repo orchestration, planning, and ad-hoc tasks",
        "Other / Scratchpad": "Temporary scratchpads and uncategorized directories",
    }
    for rule in config.get("projects", []):
        name = rule.get("name") or rule.get("match") or ""
        if name and rule.get("desc"):
            proj_desc[name] = rule["desc"]

    feat_desc: dict[str, str] = {default_bucket: default_desc}
    for rule in config.get("monorepo_features", []):
        name = rule.get("name") or ""
        if name:
            feat_desc[name] = rule.get("desc") or ""

    proj_claude: dict[str, float] = defaultdict(float)
    proj_cursor: dict[str, float] = defaultdict(float)
    proj_other: dict[str, float] = defaultdict(float)
    proj_sessions: dict[str, set[str]] = defaultdict(set)
    proj_calls: dict[str, int] = defaultdict(int)

    hub_feat_claude: dict[str, float] = defaultdict(float)
    hub_feat_cursor: dict[str, float] = defaultdict(float)
    hub_feat_other: dict[str, float] = defaultdict(float)
    hub_feat_sessions: dict[str, set[str]] = defaultdict(set)

    min_oc_ms: int | None = None
    max_oc_ms: int | None = None
    min_cc_ms: int | None = None
    max_cc_ms: int | None = None

    # 1. OpenCode SQLite DB
    db_path = Path(os.path.expanduser(str(opencode_db or "~/.local/share/opencode/opencode.db")))
    if db_path.exists():
        conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
        try:
            cur = conn.cursor()
            sessions: dict[str, tuple[str, str, str | None]] = {}
            cur.execute("SELECT id, directory, title, parent_id FROM session_v2")
            for sid, directory, title, pid in cur.fetchall():
                sessions[sid] = (directory or "", title or "", pid)

            def root_session(sid: str) -> str:
                seen: set[str] = set()
                cur_id = sid
                while cur_id in sessions and sessions[cur_id][2] and cur_id not in seen:
                    seen.add(cur_id)
                    cur_id = sessions[cur_id][2]  # type: ignore[assignment]
                return cur_id

            cur.execute(
                """
                SELECT session_id, time_created, data
                FROM session_message
                WHERE type = 'assistant'
                  AND time_created >= ? AND time_created < ?
                """,
                (since_ms, until_ms),
            )

            for sid, ts, data_str in cur.fetchall():
                if min_oc_ms is None or ts < min_oc_ms:
                    min_oc_ms = ts
                if max_oc_ms is None or ts > max_oc_ms:
                    max_oc_ms = ts
                try:
                    d = json.loads(data_str)
                except Exception:
                    continue
                toks = d.get("tokens") or {}
                inp = max(0, toks.get("input") or 0)
                out = max(0, toks.get("output") or 0)
                cache = toks.get("cache") or {}
                cr = max(0, cache.get("read") or 0)
                cw = max(0, cache.get("write") or 0)
                model_obj = d.get("model") or {}
                prov = model_obj.get("providerID") or d.get("providerID") or ""
                mid = model_obj.get("id") or d.get("modelID") or ""
                cost = d.get("cost") or (d.get("billing") or {}).get("stepUsd") or 0.0

                directory = sessions.get(sid, ("", "", None))[0]
                proj = normalize_project(directory, config)
                rsid = root_session(sid)
                root_title = sessions.get(rsid, ("", "", None))[1]

                proj_calls[proj] += 1
                # Count root workstreams (oc:{rsid}) consistently across all repos and monorepo features.
                proj_sessions[proj].add(f"oc:{rsid}")

                if prov == "claude-agent":
                    u = price_claude(mid, inp, out, cr, cw)
                    proj_claude[proj] += u
                    if monorepo and proj == monorepo:
                        feat = classify_monorepo_feature(root_title, config)
                        hub_feat_claude[feat] += u
                        hub_feat_sessions[feat].add(f"oc:{rsid}")
                elif prov == "cursor":
                    u = float(cost) if cost and cost > 0 else price_cursor(mid, inp, out, cr, cw)
                    proj_cursor[proj] += u
                    if monorepo and proj == monorepo:
                        feat = classify_monorepo_feature(root_title, config)
                        hub_feat_cursor[feat] += u
                        hub_feat_sessions[feat].add(f"oc:{rsid}")
                else:
                    u = float(cost) if cost and cost > 0 else price_cursor(mid, inp, out, cr, cw)
                    proj_other[proj] += u
                    if monorepo and proj == monorepo:
                        feat = classify_monorepo_feature(root_title, config)
                        hub_feat_other[feat] += u
                        hub_feat_sessions[feat].add(f"oc:{rsid}")
        finally:
            conn.close()

    # 2. Claude Code JSONL transcripts
    cc_root = Path(os.path.expanduser(str(claude_dir or "~/.claude/projects")))
    dedup: dict[str, tuple[str, int, float, str, str]] = {}
    cc_session_hints: dict[str, list[str]] = defaultdict(list)
    seq = 0

    if cc_root.exists():
        for root, _, files in os.walk(cc_root):
            is_subagent_dir = (os.sep + "subagents") in root or "/subagents" in root
            for fn in files:
                if not fn.endswith(".jsonl"):
                    continue
                fp = os.path.join(root, fn)
                try:
                    if os.path.getmtime(fp) < since_dt.timestamp():
                        continue
                except OSError:
                    continue
                rel = os.path.relpath(fp, cc_root)
                top_dir = rel.split(os.sep)[0]
                proj = normalize_project(top_dir, config)
                try:
                    with open(fp, "r", encoding="utf-8", errors="ignore") as f:
                        for line in f:
                            want_hint = bool(
                                monorepo
                                and proj == monorepo
                                and not is_subagent_dir
                                and ('"type":"user"' in line or '"type": "user"' in line)
                            )
                            if '"usage"' not in line and not want_hint:
                                continue
                            try:
                                obj = json.loads(line)
                            except Exception:
                                continue
                            if obj.get("entrypoint") == "opencode":
                                continue
                            sid = obj.get("sessionId") or fn
                            if (
                                monorepo
                                and proj == monorepo
                                and not is_subagent_dir
                                and obj.get("type") == "user"
                                and len(cc_session_hints[sid]) < 3
                            ):
                                mc = (obj.get("message") or {}).get("content")
                                txt = ""
                                if isinstance(mc, str):
                                    txt = mc
                                elif isinstance(mc, list):
                                    for item in mc:
                                        if isinstance(item, dict) and item.get("type") == "text":
                                            txt += item.get("text", "")
                                if txt:
                                    txt = re.sub(
                                        r"<system-reminder>.*?</system-reminder>",
                                        " ",
                                        txt,
                                        flags=re.S,
                                    )
                                    txt = " ".join(txt.split())[:800]
                                    if (
                                        txt
                                        and not txt.startswith(
                                            ("<bash-", "<local-command-", "<command-")
                                        )
                                        and txt.lower() != "continue"
                                    ):
                                        cc_session_hints[sid].append(txt)
                            msg = obj.get("message")
                            if not isinstance(msg, dict):
                                continue
                            usage = msg.get("usage")
                            if not isinstance(usage, dict):
                                continue
                            mid = msg.get("model") or ""
                            if mid == "<synthetic>":
                                continue
                            ts_raw = obj.get("timestamp")
                            ts_ms: int | None = None
                            if isinstance(ts_raw, (int, float)):
                                ts_ms = int(ts_raw)
                            elif isinstance(ts_raw, str):
                                try:
                                    ts_ms = int(
                                        dt.datetime.fromisoformat(
                                            ts_raw.replace("Z", "+00:00")
                                        ).timestamp()
                                        * 1000
                                    )
                                except Exception:
                                    pass
                            if ts_ms is None or ts_ms < since_ms or ts_ms >= until_ms:
                                continue
                            if min_cc_ms is None or ts_ms < min_cc_ms:
                                min_cc_ms = ts_ms
                            if max_cc_ms is None or ts_ms > max_cc_ms:
                                max_cc_ms = ts_ms
                            key = (
                                obj.get("requestId")
                                or msg.get("id")
                                or obj.get("uuid")
                                or f"{fp}:{seq}"
                            )
                            seq += 1
                            inp = max(0, usage.get("input_tokens") or 0)
                            out = max(0, usage.get("output_tokens") or 0)
                            cr = max(0, usage.get("cache_read_input_tokens") or 0)
                            cw = max(0, usage.get("cache_creation_input_tokens") or 0)
                            usd_val = price_claude(mid, inp, out, cr, cw)
                            branch = obj.get("gitBranch") or ""
                            prev = dedup.get(key)
                            if not prev or out >= prev[1]:
                                dedup[key] = (proj, out, usd_val, sid, branch)
                except OSError:
                    continue

    for proj, _out, usd_val, sid, branch in dedup.values():
        proj_claude[proj] += usd_val
        proj_calls[proj] += 1
        proj_sessions[proj].add(f"cc:{sid}")
        if monorepo and proj == monorepo:
            hint_text = " ".join(cc_session_hints.get(sid, []))
            feat = classify_monorepo_feature(hint_text, config) if hint_text else default_bucket
            if feat == default_bucket:
                feat = classify_monorepo_feature(branch, config)
            hub_feat_claude[feat] += usd_val
            hub_feat_sessions[feat].add(f"cc:{sid}")

    # Build sorted monorepo feature rows first so monorepo totals match their sum to the penny.
    feature_rows: list[dict[str, Any]] = []
    if monorepo:
        all_feats = set(hub_feat_claude) | set(hub_feat_cursor) | set(hub_feat_other)
        for f in all_feats:
            cl = round(hub_feat_claude[f], 2)
            cu = round(hub_feat_cursor[f], 2)
            ot = round(hub_feat_other[f], 2)
            tot = round(cl + cu + ot, 2)
            feature_rows.append(
                {
                    "feature": f,
                    "desc": feat_desc.get(f, ""),
                    "claude": cl,
                    "cursor": cu,
                    "other": ot,
                    "total": tot,
                    "sessions": len(hub_feat_sessions[f]),
                }
            )
        feature_rows.sort(key=lambda r: (-r["total"], r["feature"]))

    # Build sorted project rows
    all_projs = set(proj_claude) | set(proj_cursor) | set(proj_other)
    project_rows: list[dict[str, Any]] = []
    for p in all_projs:
        if monorepo and p == monorepo and feature_rows:
            cl = round(sum(r["claude"] for r in feature_rows), 2)
            cu = round(sum(r["cursor"] for r in feature_rows), 2)
            ot = round(sum(r["other"] for r in feature_rows), 2)
            tot = round(cl + cu + ot, 2)
            sess_count = sum(r["sessions"] for r in feature_rows)
        else:
            cl = round(proj_claude[p], 2)
            cu = round(proj_cursor[p], 2)
            ot = round(proj_other[p], 2)
            tot = round(cl + cu + ot, 2)
            sess_count = len(proj_sessions[p])
        project_rows.append(
            {
                "project": p,
                "desc": proj_desc.get(p, ""),
                "claude": cl,
                "cursor": cu,
                "other": ot,
                "total": tot,
                "sessions": sess_count,
                "calls": proj_calls[p],
            }
        )
    project_rows.sort(key=lambda r: (-r["total"], r["project"]))

    def fmt_ts(ms: int | None) -> str:
        if not ms:
            return "n/a"
        return dt.datetime.fromtimestamp(ms / 1000, dt.timezone.utc).strftime(
            "%Y-%m-%d %H:%M UTC"
        )

    return {
        "window_start": since_dt.strftime("%Y-%m-%d"),
        "window_end": (until_dt - dt.timedelta(seconds=1)).strftime("%Y-%m-%d"),
        "monorepo": monorepo,
        "local_oc_range": [fmt_ts(min_oc_ms), fmt_ts(max_oc_ms)],
        "local_cc_range": [fmt_ts(min_cc_ms), fmt_ts(max_cc_ms)],
        "projects": project_rows,
        "monorepo_features": feature_rows,
        "local_claude_total": round(sum(r["claude"] for r in project_rows), 2),
        "local_cursor_total": round(sum(r["cursor"] for r in project_rows), 2),
        "local_other_total": round(sum(r["other"] for r in project_rows), 2),
    }


# ---------------------------------------------------------------------------
# Formatting helpers
# ---------------------------------------------------------------------------

def usd(v: float) -> str:
    return f"${v:,.0f}"


def usd2(v: float) -> str:
    return f"${v:,.2f}"


def pct(part: float, whole: float) -> str:
    if whole <= 0:
        return "0.0%"
    return f"{(part / whole) * 100:.1f}%"


def fmt_human_date(iso_date: str) -> str:
    try:
        d = dt.date.fromisoformat(iso_date)
    except ValueError:
        return iso_date
    return f"{MONTHS[d.month - 1]} {d.day}, {d.year}"


def fmt_window_short(start_iso: str, end_iso: str) -> str:
    try:
        s = dt.date.fromisoformat(start_iso)
        e = dt.date.fromisoformat(end_iso)
    except ValueError:
        return f"{start_iso} to {end_iso}"
    if s.year == e.year:
        return f"{MONTHS[s.month - 1]} {s.day} to {MONTHS[e.month - 1]} {e.day}, {e.year}"
    return f"{MONTHS[s.month - 1]} {s.day}, {s.year} to {MONTHS[e.month - 1]} {e.day}, {e.year}"


def safe_template(template: str, ctx: dict[str, Any]) -> str:
    """Substitute only plain {key} tokens from ctx without attribute/index access."""
    return _TEMPLATE_KEY_RE.sub(lambda m: str(ctx.get(m.group(1), m.group(0))), template)


# ---------------------------------------------------------------------------
# HTML & prose rendering
# ---------------------------------------------------------------------------

def render_html(
    summary: dict[str, Any],
    claude_console: float,
    cursor_console: float,
    config: dict[str, Any],
) -> tuple[str, str]:
    base_css = (ASSETS_DIR / "base.css").read_text(encoding="utf-8")
    toggle_css = (ASSETS_DIR / "toggle.css").read_text(encoding="utf-8")
    toggle_html = (ASSETS_DIR / "toggle.html").read_text(encoding="utf-8")
    toggle_js = (ASSETS_DIR / "toggle.js").read_text(encoding="utf-8")

    _, brand_palette = resolve_brand(config.get("brand"))
    related_brief_url = validate_url(config.get("related_brief_url"), "related_brief_url")
    related_brief_label = str(config.get("related_brief_label") or DEFAULT_CONFIG["related_brief_label"])
    portfolio_label = str(config.get("portfolio_label") or DEFAULT_CONFIG["portfolio_label"])
    non_cli_note = str(config.get("non_cli_note") or DEFAULT_CONFIG["non_cli_note"])
    ask_status = str(config.get("ask_status") or DEFAULT_CONFIG["ask_status"]).strip()
    script_command_note = str(config.get("script_command_note") or DEFAULT_CONFIG["script_command_note"])

    monorepo = (config.get("monorepo") or summary.get("monorepo") or "").strip()
    features: list[dict[str, Any]] = list(
        summary.get("monorepo_features") or summary.get("hub_features") or []
    )
    projects: list[dict[str, Any]] = list(summary.get("projects") or [])

    # Single denominator everywhere: total_spend = claude_console + cursor_console + local_other
    local_claude = round(float(summary.get("local_claude_total") or 0.0), 2)
    local_cursor = round(float(summary.get("local_cursor_total") or 0.0), 2)
    local_other = round(float(summary.get("local_other_total") or 0.0), 2)

    claude_console = round(float(claude_console), 2)
    cursor_console = round(float(cursor_console), 2)
    console_combined = round(claude_console + cursor_console, 2)
    total_spend = round(claude_console + cursor_console + local_other, 2)
    local_attributed = round(local_claude + local_cursor + local_other, 2)

    gap_claude = round(claude_console - local_claude, 2)
    gap_cursor = round(cursor_console - local_cursor, 2)
    gap_total = round(total_spend - local_attributed, 2)

    window_start = str(summary.get("window_start") or "")
    window_end = str(summary.get("window_end") or "")
    window_start_human = fmt_human_date(window_start)
    window_end_human = fmt_human_date(window_end)
    window_short = fmt_window_short(window_start, window_end)

    # Monorepo metrics (if configured and present)
    hub_row = next((r for r in projects if monorepo and r["project"] == monorepo), None)
    has_monorepo = bool(monorepo and features and hub_row is not None)
    hub_total = float(hub_row["total"]) if hub_row else 0.0

    # CI feature sums
    ci_names = list(config.get("ci_feature_names") or [])
    ci_map = {r["feature"]: float(r["total"]) for r in features}
    ci_total = round(sum(ci_map.get(name, 0.0) for name in ci_names), 2)
    ci_outage_total = round(ci_map.get(ci_names[0], 0.0), 2) if len(ci_names) >= 1 else 0.0
    prune_total = round(ci_map.get(ci_names[1], 0.0), 2) if len(ci_names) >= 2 else 0.0

    # Optional group totals for prose templates
    group_ctx: dict[str, str] = {}
    for g_key, substr in (config.get("group_totals") or {}).items():
        if isinstance(g_key, str) and isinstance(substr, str):
            val = round(sum(float(r["total"]) for r in features if substr.lower() in r["feature"].lower()), 2)
            group_ctx[g_key] = usd(val)

    # Portfolio rows: explode monorepo into feature rows if configured; otherwise repo rows only.
    portfolio_rows: list[dict[str, Any]] = []
    if has_monorepo:
        for f in features:
            portfolio_rows.append(
                {
                    "name": f"{monorepo} · {f['feature']}",
                    "short": f["feature"],
                    "is_hub": True,
                    "desc": f.get("desc", ""),
                    "sessions": int(f.get("sessions", 0)),
                    "claude": float(f.get("claude", 0.0)),
                    "cursor": float(f.get("cursor", 0.0)),
                    "other": float(f.get("other", 0.0)),
                    "total": float(f.get("total", 0.0)),
                }
            )
        for r in projects:
            if r["project"] == monorepo:
                continue
            portfolio_rows.append(
                {
                    "name": r["project"],
                    "short": r["project"],
                    "is_hub": False,
                    "desc": r.get("desc", ""),
                    "sessions": int(r.get("sessions", 0)),
                    "claude": float(r.get("claude", 0.0)),
                    "cursor": float(r.get("cursor", 0.0)),
                    "other": float(r.get("other", 0.0)),
                    "total": float(r.get("total", 0.0)),
                }
            )
    else:
        for r in projects:
            portfolio_rows.append(
                {
                    "name": r["project"],
                    "short": r["project"],
                    "is_hub": False,
                    "desc": r.get("desc", ""),
                    "sessions": int(r.get("sessions", 0)),
                    "claude": float(r.get("claude", 0.0)),
                    "cursor": float(r.get("cursor", 0.0)),
                    "other": float(r.get("other", 0.0)),
                    "total": float(r.get("total", 0.0)),
                }
            )
    portfolio_rows.sort(key=lambda r: (-r["total"], r["name"]))

    top_item = portfolio_rows[0] if portfolio_rows else {"name": "None", "short": "None", "total": 0.0}
    top_feat = features[0] if features else {"feature": top_item["short"], "total": top_item["total"]}

    # Template context
    fmt_ctx: dict[str, Any] = {
        "monorepo": monorepo or "monorepo",
        "hub_total": usd(hub_total),
        "feature_count": len(features),
        "top_feature": top_feat["feature"],
        "top_feature_total": usd(float(top_feat["total"])),
        "ci_total": usd(ci_total),
        "ci_outage_total": usd(ci_outage_total),
        "prune_total": usd(prune_total),
        "total_spend": usd2(total_spend),
        "window_start_human": window_start_human,
        "window_end_human": window_end_human,
        "claude_console": usd2(claude_console),
        "cursor_console": usd2(cursor_console),
        "local_other": usd2(local_other),
        "gap_pct": pct(gap_total, total_spend),
        **group_ctx,
    }

    # Section 1 bar chart rows (top 12 + rest folded into Other + Console gap)
    top_port = portfolio_rows[:12]
    rest_port = portfolio_rows[12:]
    rest_cl = round(sum(r["claude"] for r in rest_port), 2)
    rest_cu = round(sum(r["cursor"] for r in rest_port), 2)
    rest_tot = round(sum(r["total"] for r in rest_port), 2)

    bar_items_proj: list[tuple[str, float, float, float, str]] = [
        (r["name"], r["total"], r["claude"], r["cursor"], "var(--c1)" if r["is_hub"] else "var(--c2)")
        for r in top_port
    ]
    if rest_tot > 0:
        bar_items_proj.append(
            (f"Other {len(rest_port)} smaller workstreams and repos", rest_tot, rest_cl, rest_cu, "var(--info)")
        )
    if gap_total > 0:
        bar_items_proj.append(("Unattributed / Console gap", gap_total, gap_claude, gap_cursor, "var(--warn)"))

    max_proj_bar = max((x[1] for x in bar_items_proj), default=1.0) or 1.0
    proj_bars_html: list[str] = []
    for name, tot, _cl, _cu, color in bar_items_proj:
        w = max(1.5, (tot / max_proj_bar) * 100)
        proj_bars_html.append(
            f'<div class="brow">'
            f'<div class="bmeta"><span class="bname">{html.escape(name)}</span>'
            f'<span class="bval">{usd(tot)} <span class="bsub">({pct(tot, total_spend)})</span></span></div>'
            f'<div class="btrack"><div class="bfill" style="width:{w:.1f}%;background:{color}"></div></div>'
            f'</div>'
        )

    # Section 1 table rows
    proj_table_rows: list[str] = []
    for r in portfolio_rows:
        tag = '<span class="tag">hub</span> ' if r["is_hub"] else ""
        proj_table_rows.append(
            f'<tr>'
            f'<td>{tag}<strong>{html.escape(r["name"])}</strong><div class="sub">{html.escape(r["desc"])}</div></td>'
            f'<td class="n">{r["sessions"]:,}</td>'
            f'<td class="n">{usd2(r["claude"])}</td>'
            f'<td class="n">{usd2(r["cursor"])}</td>'
            f'<td class="n">{usd2(r["other"])}</td>'
            f'<td class="n"><strong>{usd2(r["total"])}</strong></td>'
            f'<td class="n">{pct(r["total"], total_spend)}</td>'
            f'</tr>'
        )

    standalone_count = (len(projects) - 1) if has_monorepo else len(projects)
    subtotal_scope = (
        f"Direct local log attribution across {len(features)} {monorepo} workstreams and {standalone_count} other repos."
        if has_monorepo
        else f"Direct local log attribution across {len(projects)} repositories."
    )
    proj_table_rows.append(
        f'<tr class="subtotal">'
        f'<td><strong>Locally attributed subtotal</strong>'
        f'<div class="sub">{html.escape(subtotal_scope)}</div></td>'
        f'<td class="n">{sum(r["sessions"] for r in portfolio_rows):,}</td>'
        f'<td class="n">{usd2(local_claude)}</td>'
        f'<td class="n">{usd2(local_cursor)}</td>'
        f'<td class="n">{usd2(local_other)}</td>'
        f'<td class="n"><strong>{usd2(local_attributed)}</strong></td>'
        f'<td class="n">{pct(local_attributed, total_spend)}</td>'
        f'</tr>'
    )
    proj_table_rows.append(
        f'<tr class="gaprow">'
        f'<td><strong>Unattributed / Console gap</strong>'
        f'<div class="sub">Window activity outside local log capture, plus {html.escape(non_cli_note)}.</div></td>'
        f'<td class="n">-</td>'
        f'<td class="n">{usd2(gap_claude)}</td>'
        f'<td class="n">{usd2(gap_cursor)}</td>'
        f'<td class="n">$0.00</td>'
        f'<td class="n"><strong>{usd2(gap_total)}</strong></td>'
        f'<td class="n">{pct(gap_total, total_spend)}</td>'
        f'</tr>'
    )
    proj_table_rows.append(
        f'<tr class="totalrow">'
        f'<td><strong>Reconciled 30-day total ({html.escape(window_short)})</strong>'
        f'<div class="sub">Vendor consoles: {usd2(claude_console)} Claude + {usd2(cursor_console)} Cursor = {usd2(console_combined)}, plus {usd2(local_other)} other local spend.</div></td>'
        f'<td class="n">-</td>'
        f'<td class="n"><strong>{usd2(claude_console)}</strong></td>'
        f'<td class="n"><strong>{usd2(cursor_console)}</strong></td>'
        f'<td class="n"><strong>{usd2(local_other)}</strong></td>'
        f'<td class="n"><strong>{usd2(total_spend)}</strong></td>'
        f'<td class="n"><strong>100.0%</strong></td>'
        f'</tr>'
    )

    # Optional Section 2 (monorepo rollup)
    monorepo_section_html = ""
    p_hub_summary = ""
    p_hub_meaning = ""
    if has_monorepo and hub_row is not None:
        max_feat_bar = max((float(r["total"]) for r in features), default=1.0) or 1.0
        hub_root_sessions = sum(int(r["sessions"]) for r in features)
        feat_bars_html: list[str] = []
        feat_table_rows: list[str] = []
        feat_colors = [
            "var(--c1)", "var(--crit)", "var(--c2)", "var(--c3)", "var(--warn)",
            "var(--c4)", "var(--muted)", "var(--c5)", "var(--info)",
        ]
        for idx, r in enumerate(features):
            w = max(1.5, (float(r["total"]) / max_feat_bar) * 100)
            color = feat_colors[min(idx, len(feat_colors) - 1)]
            feat_bars_html.append(
                f'<div class="brow">'
                f'<div class="bmeta"><span class="bname">{html.escape(r["feature"])}</span>'
                f'<span class="bval">{usd(float(r["total"]))} <span class="bsub">({pct(float(r["total"]), hub_total)} of {html.escape(monorepo)})</span></span></div>'
                f'<div class="btrack"><div class="bfill" style="width:{w:.1f}%;background:{color}"></div></div>'
                f'</div>'
            )
            feat_table_rows.append(
                f'<tr>'
                f'<td><strong>{html.escape(r["feature"])}</strong><div class="sub">{html.escape(r.get("desc", ""))}</div></td>'
                f'<td class="n">{int(r["sessions"]):,}</td>'
                f'<td class="n">{usd2(float(r["claude"]))}</td>'
                f'<td class="n">{usd2(float(r["cursor"]))}</td>'
                f'<td class="n">{usd2(float(r["other"]))}</td>'
                f'<td class="n"><strong>{usd2(float(r["total"]))}</strong></td>'
                f'<td class="n">{pct(float(r["total"]), hub_total)}</td>'
                f'</tr>'
            )
        feat_table_rows.append(
            f'<tr class="totalrow">'
            f'<td><strong>{html.escape(monorepo)} monorepo subtotal ({len(features)} workstreams)</strong></td>'
            f'<td class="n">{hub_root_sessions:,}</td>'
            f'<td class="n"><strong>{usd2(float(hub_row["claude"]))}</strong></td>'
            f'<td class="n"><strong>{usd2(float(hub_row["cursor"]))}</strong></td>'
            f'<td class="n"><strong>{usd2(float(hub_row["other"]))}</strong></td>'
            f'<td class="n"><strong>{usd2(hub_total)}</strong></td>'
            f'<td class="n"><strong>100.0%</strong></td>'
            f'</tr>'
        )

        top3 = features[:3]
        top3_total = round(sum(float(r["total"]) for r in top3), 2)
        if len(top3) >= 3:
            p_hub_summary = (
                f"Inside the {usd(hub_total)} {monorepo} monorepo, the top three workstreams drive {usd(top3_total)}, or {pct(top3_total, hub_total)} of monorepo spend. "
                f"{top3[0]['feature']} leads at {usd(float(top3[0]['total']))}, followed by {top3[1]['feature']} at {usd(float(top3[1]['total']))} and {top3[2]['feature']} at {usd(float(top3[2]['total']))}."
            )
        else:
            p_hub_summary = (
                f"Inside the {usd(hub_total)} {monorepo} monorepo, {top3[0]['feature']} leads at {usd(float(top3[0]['total']))}, or {pct(float(top3[0]['total']), hub_total)} of monorepo spend."
            )
        p_hub_meaning = (
            "Session-topic attribution corrects shared-checkout branch bleed in Claude Code logs. "
            "Each workstream counts root OpenCode sessions and Claude Code sessions on the same unit."
        )
        if ci_total > 0:
            p_hub_meaning += f" Configured CI workstreams total {usd(ci_total)}."

        monorepo_section_html = f"""
  <section class="panel">
    <div class="strip"><span>2. {html.escape(monorepo)} Monorepo Rollup</span><i>{usd2(hub_total)} across {len(features)} Workstreams</i></div>
    <div class="pb stack">
      <div class="prose">
        <p>{html.escape(p_hub_summary)}</p>
        <p>{html.escape(p_hub_meaning)}</p>
      </div>
      <div class="bars">
        {"".join(feat_bars_html)}
      </div>
      <div class="tbox">
        <table>
          <thead>
            <tr>
              <th>Feature / Workstream</th>
              <th class="n">Workstreams</th>
              <th class="n">Claude</th>
              <th class="n">Cursor</th>
              <th class="n">Other</th>
              <th class="n">Total</th>
              <th class="n">% of {html.escape(monorepo)}</th>
            </tr>
          </thead>
          <tbody>
            {"".join(feat_table_rows)}
          </tbody>
        </table>
      </div>
    </div>
  </section>
"""

    # Prose text blocks (exported to brief.txt for alex-voice --register exec)
    rec_template = str(config.get("recommendation") or "").strip()
    if rec_template:
        rec_body = safe_template(rec_template, fmt_ctx)
    elif has_monorepo:
        rec_body = (
            f"Recommendation: focus engineering budget on the highest-value workstreams in {monorepo}. "
            f"Breaking the {usd(hub_total)} monorepo into {len(features)} workstreams shows {top_feat['feature']} leads at {usd(float(top_feat['total']))}."
        )
        if ci_total > 0:
            rec_body += f" Configured CI workstreams total {usd(ci_total)}."
    else:
        rec_body = (
            f"Recommendation: track repository-level AI spend monthly against vendor consoles. "
            f"{top_item['name']} leads local spend at {usd(float(top_item['total']))}."
        )

    p_decision = f"{ask_status} {rec_body}".strip() if ask_status else rec_body

    why_template = str(config.get("why_now") or "").strip()
    if why_template:
        p_why_now = safe_template(why_template, fmt_ctx)
    else:
        p_why_now = (
            f"Total 30-day spend reached {usd2(total_spend)} from {window_start_human} to {window_end_human}: "
            f"{usd2(claude_console)} on Claude, {usd2(cursor_console)} on Cursor, and {usd2(local_other)} on other local providers. "
            f"Leaving {pct(gap_total, total_spend)} unattributed hides where engineering budget goes."
        )

    if has_monorepo:
        p_proj_summary = (
            f"Local logs attribute {usd2(local_attributed)} of the {usd2(total_spend)} total spend, or {pct(local_attributed, total_spend)}. "
            f"Spend splits across {len(features)} {monorepo} workstreams and {standalone_count} standalone repos. "
            f"Exploding {monorepo} removes the single {usd(hub_total)} blob so every product and ops stream ranks on one scale."
        )
    else:
        p_proj_summary = (
            f"Local logs attribute {usd2(local_attributed)} of the {usd2(total_spend)} total spend, or {pct(local_attributed, total_spend)}. "
            f"Spend splits across {len(projects)} repositories."
        )

    p_proj_gap = (
        f"The remaining {usd2(gap_total)}, or {pct(gap_total, total_spend)}, sits in the Unattributed / Console gap row. "
        f"Window activity outside local log capture and {non_cli_note} account for that gap."
    )

    p_method = (
        f"Every figure comes from local session logs reconciled to vendor consoles for {window_start_human} to {window_end_human} UTC. "
        f"OpenCode child sessions roll up to root workstreams, and Claude Code sessions match on prompts before falling back to git branch. "
        f"Re-run command: {script_command_note}."
    )

    cfg_actions = [str(a) for a in (config.get("actions") or []) if str(a).strip()]
    if cfg_actions:
        actions = [safe_template(a, fmt_ctx) for a in cfg_actions]
    else:
        actions = [
            "Platform Lead will enforce repository and workstream tags in local agent configs by the next monthly close, targeting under 10% unattributed spend.",
            "Platform Lead will review top CI and operations workstreams for cheaper model routing on the next sprint boundary.",
            f"Platform Lead will re-run `{script_command_note}` on the first Monday of each month to refresh this report.",
        ]

    oc_range = summary.get("local_oc_range") or ["n/a", "n/a"]
    cc_range = summary.get("local_cc_range") or ["n/a", "n/a"]
    source_line = (
        f"Source for all figures: Claude usage console at {usd2(claude_console)}, "
        f"Cursor usage console at {usd2(cursor_console)}, "
        f"other local providers at {usd2(local_other)}, "
        f"OpenCode SQLite ledger from {oc_range[0]} to {oc_range[1]}, "
        f"and Claude Code transcripts from {cc_range[0]} to {cc_range[1]}."
    )
    if related_brief_url:
        source_line += f" Related executive brief: {related_brief_url}."

    unverified_line = (
        f"Unverified: per-project split for days outside local log capture on this host and {non_cli_note}. "
        f"Both stay in the Unattributed / Console gap row rather than prorated."
    )

    # Brand CSS tokens
    l_tok = brand_palette["light"]
    d_tok = brand_palette["dark"]
    extra_css = f"""
:root{{--sig-l:{l_tok['signal']};--ink-l:{l_tok['ink']};--on-l:{l_tok['on']};--sig-d:{d_tok['signal']};--ink-d:{d_tok['ink']};--on-d:{d_tok['on']}}}
main{{gap:2rem}}
main a{{color:var(--signal-ink);text-decoration:underline;text-underline-offset:.18em;text-decoration-thickness:1px}}
main a:hover{{color:var(--fg)}}
.hero{{padding:1.4rem 1.3rem}}
.kicker{{font:600 .72rem var(--mono);text-transform:uppercase;letter-spacing:.12em;color:var(--signal-ink);margin-bottom:.4rem}}
h1{{font:600 clamp(1.35rem,2.4vw,1.9rem)/1.2 var(--sans);margin:0 0 .7rem;letter-spacing:-.015em}}
.prose p{{font:400 .98rem/1.6 var(--sans);color:var(--fg);margin:0 0 .75rem;max-width:none}}
.prose p:last-child{{margin-bottom:0}}
.kpis{{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(220px,100%),1fr));gap:.9rem}}
.kpi{{background:var(--surface);border:1px var(--bstyle) var(--line);border-radius:3px;padding:.95rem 1rem}}
.kpi .val{{font:700 1.55rem/1.15 var(--mono);font-variant-numeric:tabular-nums;margin:.25rem 0 .2rem}}
.kpi .cap{{font:400 .84rem/1.45 var(--sans);color:var(--muted)}}
.bars{{display:grid;gap:.7rem}}
.brow{{display:grid;gap:.25rem}}
.bmeta{{display:flex;justify-content:space-between;gap:.8rem;align-items:baseline;font-size:.82rem}}
.bname{{font-family:var(--sans);font-weight:500}}
.bval{{font-family:var(--mono);font-variant-numeric:tabular-nums;white-space:nowrap}}
.bsub{{color:var(--muted);font-size:.76rem}}
.btrack{{height:10px;background:var(--sunken);border-radius:2px;overflow:hidden}}
.bfill{{height:100%;border-radius:2px}}
td .sub{{font:400 .76rem/1.4 var(--sans);color:var(--muted);margin-top:.15rem}}
.tag{{display:inline-block;font:600 .66rem var(--mono);text-transform:uppercase;letter-spacing:.06em;padding:.08rem .32rem;border-radius:2px;background:color-mix(in oklch,var(--c1) 14%,var(--surface));color:var(--c1);vertical-align:middle;margin-right:.25rem}}
tr.subtotal td{{background:color-mix(in oklch,var(--signal) 6%,var(--surface));border-top:1px solid var(--line)}}
tr.gaprow td{{background:color-mix(in oklch,var(--warn) 8%,var(--surface))}}
tr.totalrow td{{background:var(--sunken);border-top:2px solid var(--line)}}
.act-list{{margin:0;padding-left:1.3rem;display:grid;gap:.65rem;font:400 .95rem/1.55 var(--sans)}}
.foot{{font:400 .84rem/1.55 var(--sans);color:var(--muted);display:grid;gap:.45rem}}
"""

    brief_btn_html = (
        f'<a class="btn sm" href="{html.escape(related_brief_url, quote=True)}">{html.escape(related_brief_label)}</a>'
        if related_brief_url
        else ""
    )
    brief_foot_link = (
        f' <a href="{html.escape(related_brief_url, quote=True)}">Open {html.escape(related_brief_label)}</a>.'
        if related_brief_url
        else ""
    )

    headline = f"{usd(total_spend)} 30-day AI spend: {top_item['short']} leads at {usd(float(top_item['total']))}"
    if ci_total > 0:
        headline += f", with {usd(ci_total)} in CI workstreams"

    section1_sub = (
        f"{monorepo} Exploded · Reconciled to Consoles"
        if has_monorepo
        else "By Repository · Reconciled to Consoles"
    )
    actions_section_num = "3" if has_monorepo else "2"

    top_kpi_cap = (
        f"{html.escape(top_item['short'])} ({pct(float(top_item['total']), total_spend)} of total; {html.escape(monorepo)} total {usd(hub_total)})"
        if has_monorepo
        else f"{html.escape(top_item['name'])} ({pct(float(top_item['total']), total_spend)} of total)"
    )

    html_doc = f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>30-Day AI Spend by Workstream and Repository ({html.escape(window_short)})</title>
<style>
{base_css}
{toggle_css}
{extra_css}
</style>
</head>
<body class="dots">
<header class="bar">
  <div class="wrap">
    <b>AI SPEND BY WORKSTREAM &amp; REPO <i>// {html.escape(window_short.upper())}</i></b>
    {brief_btn_html}
    {toggle_html}
  </div>
</header>

<main class="wrap">
  <section class="panel">
    <div class="strip"><span>Executive Summary</span><i>30-Day Reconciled View</i></div>
    <div class="hero prose">
      <div class="kicker">{html.escape(portfolio_label)} · {html.escape(window_short)} (UTC)</div>
      <h1>{html.escape(headline)}</h1>
      <p>{html.escape(p_decision)}</p>
      <p>{html.escape(p_why_now)}</p>
    </div>
  </section>

  <section class="kpis">
    <div class="kpi">
      <div class="lab">30-Day Total Spend</div>
      <div class="val">{usd2(total_spend)}</div>
      <div class="cap">Claude {usd2(claude_console)} + Cursor {usd2(cursor_console)} + Other {usd2(local_other)} ({html.escape(window_short)} UTC)</div>
    </div>
    <div class="kpi">
      <div class="lab">Locally Attributed</div>
      <div class="val">{usd2(local_attributed)}</div>
      <div class="cap">{pct(local_attributed, total_spend)} of total spend ({len(portfolio_rows)} rows)</div>
    </div>
    <div class="kpi">
      <div class="lab">Top Workstream</div>
      <div class="val">{usd(float(top_item['total']))}</div>
      <div class="cap">{top_kpi_cap}</div>
    </div>
    <div class="kpi">
      <div class="lab">Unattributed Gap</div>
      <div class="val">{usd2(gap_total)}</div>
      <div class="cap">{pct(gap_total, total_spend)} of total spend ({html.escape(non_cli_note)})</div>
    </div>
  </section>

  <section class="panel">
    <div class="strip"><span>1. Portfolio Spend by Workstream &amp; Repository</span><i>{html.escape(section1_sub)}</i></div>
    <div class="pb stack">
      <div class="prose">
        <p>{html.escape(p_proj_summary)}</p>
        <p>{html.escape(p_proj_gap)}</p>
      </div>
      <div class="bars">
        {"".join(proj_bars_html)}
      </div>
      <div class="tbox">
        <table>
          <thead>
            <tr>
              <th>Workstream / Repository</th>
              <th class="n">Workstreams</th>
              <th class="n">Claude</th>
              <th class="n">Cursor</th>
              <th class="n">Other</th>
              <th class="n">Total</th>
              <th class="n">% of Total</th>
            </tr>
          </thead>
          <tbody>
            {"".join(proj_table_rows)}
          </tbody>
        </table>
      </div>
    </div>
  </section>
{monorepo_section_html}
  <section class="panel">
    <div class="strip"><span>{actions_section_num}. Next Actions</span><i>Owner &amp; Date</i></div>
    <div class="pb stack">
      <ol class="act-list">
        {"".join(f"<li>{html.escape(a)}</li>" for a in actions)}
      </ol>
    </div>
  </section>

  <section class="panel">
    <div class="strip"><span>Methodology, Sources &amp; Gaps</span><i>Verification Basis</i></div>
    <div class="pb foot">
      <p style="margin:0;color:var(--fg)">{html.escape(p_method)}</p>
      <p style="margin:0">{html.escape(source_line)}{brief_foot_link}</p>
      <p style="margin:0">{html.escape(unverified_line)}</p>
    </div>
  </section>
</main>

<script>
{toggle_js}
</script>
</body>
</html>
"""

    prose_parts = [p_decision, p_why_now, p_proj_summary, p_proj_gap]
    if p_hub_summary:
        prose_parts.extend([p_hub_summary, p_hub_meaning])
    prose_parts.extend(
        [
            p_method,
            "Actions:\n" + "\n".join(f"{i + 1}. {a}" for i, a in enumerate(actions)),
            source_line,
            unverified_line,
        ]
    )
    prose_txt = "\n\n".join(prose_parts)
    return html_doc, prose_txt


def main(argv: list[str] | None = None) -> int:
    today_utc = dt.datetime.now(dt.timezone.utc).date()
    default_until = today_utc.isoformat()
    default_since = (today_utc - dt.timedelta(days=29)).isoformat()

    ap = argparse.ArgumentParser(
        description="Generate a reconciled 30-day AI spend report in Ops Console HTML."
    )
    ap.add_argument("--ledger", default="", help="Path to curated.json ledger (reads config.spend)")
    ap.add_argument("--config", default="", help="Path to standalone spend config JSON")
    ap.add_argument("--opencode-db", default="", help="Override OpenCode SQLite DB path")
    ap.add_argument("--claude-dir", default="", help="Override Claude Code projects directory")
    ap.add_argument("--from-json", default="", help="Reuse an existing summary.json instead of rescanning logs")
    ap.add_argument("--since", default=default_since, help="Start date UTC YYYY-MM-DD (inclusive)")
    ap.add_argument("--until", default=default_until, help="End date UTC YYYY-MM-DD (inclusive)")
    ap.add_argument("--claude-console", type=float, default=0.0, help="Claude vendor console spend (USD)")
    ap.add_argument("--cursor-console", type=float, default=0.0, help="Cursor vendor console spend (USD)")
    ap.add_argument("--related-brief-url", default="", help="Optional http/https URL to related executive brief")
    ap.add_argument("--brand", default="", help="Optional brand preset or #RRGGBB hex override")
    ap.add_argument("--out-dir", default=".", help="Output directory for summary.json, HTML, and brief.txt")
    ap.add_argument("--out", default="", help="Optional explicit HTML output path")
    args = ap.parse_args(argv)

    try:
        cfg = load_config(
            ledger_path=args.ledger or None,
            config_path=args.config or None,
            brand_override=args.brand or None,
            related_brief_url_override=args.related_brief_url or None,
        )
        out_dir = Path(args.out_dir)
        out_dir.mkdir(parents=True, exist_ok=True)

        if args.from_json:
            try:
                summary = json.loads(Path(args.from_json).read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                raise SpendError(f"Failed to read summary JSON {args.from_json}: {exc}") from exc
        else:
            since_d = parse_iso_date(args.since, "--since")
            until_d = parse_iso_date(args.until, "--until")
            if until_d < since_d:
                raise SpendError(f"--until ({until_d}) must be on or after --since ({since_d}).")
            since_dt = dt.datetime.combine(since_d, dt.time.min, tzinfo=dt.timezone.utc)
            until_dt = dt.datetime.combine(until_d + dt.timedelta(days=1), dt.time.min, tzinfo=dt.timezone.utc)
            summary = collect_data(
                since_dt,
                until_dt,
                cfg,
                opencode_db=args.opencode_db or None,
                claude_dir=args.claude_dir or None,
            )
            (out_dir / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")

        html_doc, prose_txt = render_html(summary, args.claude_console, args.cursor_console, cfg)
        html_path = Path(args.out) if args.out else (out_dir / "ai-spend-by-project.html")
        html_path.parent.mkdir(parents=True, exist_ok=True)
        txt_path = out_dir / "brief.txt"
        html_path.write_text(html_doc, encoding="utf-8")
        txt_path.write_text(prose_txt, encoding="utf-8")

        print(f"Wrote {html_path} ({len(html_doc):,} bytes)")
        print(f"Wrote {txt_path} ({len(prose_txt.split())} words)")
        print(
            f"Local Claude: {usd2(summary['local_claude_total'])} | "
            f"Local Cursor: {usd2(summary['local_cursor_total'])} | "
            f"Other: {usd2(summary['local_other_total'])}"
        )
        return 0
    except SpendError as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

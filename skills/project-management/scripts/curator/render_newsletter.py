#!/usr/bin/env python3
"""Render an engineering newsletter as an Ops Console v2.3 web artifact,
an Outlook-safe inline-style email draft, an optional .eml file, and plain text.

  render_newsletter.py --input issue.json --out-artifact issue.artifact.html \\
      --out-email issue.email.html [--out-eml issue.eml] [--ledger curated.json] \\
      [--brand ops-orange] [--icons-dir icons/] [--icon-manifest icons.json] \\
      [--artifact-url https://...] [--outlook-draft-url https://... | --shared] \\
      [--create-outlook-draft [--to a@b.com] [--cc c@d.com] [--tenant ...]] [--draft]

Exit 0 on success, 2 on invalid input or JSON, 1 when creating/opening the Outlook draft fails.
"""
from __future__ import annotations

import argparse
import base64
import datetime as dt
import html
import json
import math
import re
import subprocess
import sys
from email.message import EmailMessage
from email.utils import make_msgid
from pathlib import Path
from urllib.parse import urlparse

MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
HEX_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")
ISO_DATE_RE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
INLINE_CODE_RE = re.compile(r"`([^`\n]+)`")
PROSE_TOKEN_RE = re.compile(
    r"`([^`\n]+)`"
    r"|(https?://[^\s<>\"'`]+)"
    r"|((?:(?<=^)|(?<=[\s(]))/(?:[A-Za-z0-9._-]+(?:/[A-Za-z0-9._-]*)*))"
)
IMAGE_MIME: dict[str, str] = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
}
IMAGE_EXTS: tuple[str, ...] = tuple(IMAGE_MIME.keys())
GLYPHS_PATH = Path(__file__).resolve().parents[3] / "visual-design/scenes/assets/glyphs.json"
_GLYPHS_CACHE: dict[str, str] | None = None

# Hand-tuned ops-orange and standard hue primaries from the visual-design guide v2.3.
BRAND_PRESETS: dict[str, dict[str, dict[str, str]]] = {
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

DRAFT_SCRIPT = """on run argv
  set h to read POSIX file (item 1 of argv) as «class utf8»
  tell application "Microsoft Outlook"
    set m to make new outgoing message with properties {subject:(item 2 of argv), content:h}
    open m
  end tell
end run
"""


class NewsletterError(ValueError):
    """Raised when newsletter input, brand, or URLs fail validation."""


def _cbrt(x: float) -> float:
    return math.copysign(abs(x) ** (1.0 / 3.0), x)


def _js_round(x: float) -> int:
    # Match JS Math.round (half toward +inf) for exact parity with the visual-design derive().
    return int(math.floor(x + 0.5))


def _hex2rgb(h: str) -> list[float]:
    raw = h.lstrip("#")
    return [int(raw[i : i + 2], 16) / 255.0 for i in (0, 2, 4)]


def _lin(c: float) -> float:
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def _gam(x: float) -> float:
    return 12.92 * x if x <= 0.0031308 else 1.055 * (x ** (1.0 / 2.4)) - 0.055


def _lum(h: str) -> float:
    r = [_lin(c) for c in _hex2rgb(h)]
    return 0.2126 * r[0] + 0.7152 * r[1] + 0.0722 * r[2]


def _contrast(a: str, b: str) -> float:
    x, y = _lum(a), _lum(b)
    return (max(x, y) + 0.05) / (min(x, y) + 0.05)


def _to_lch(hex_color: str) -> tuple[float, float, float]:
    r = [_lin(c) for c in _hex2rgb(hex_color)]
    l_val = _cbrt(0.4122214708 * r[0] + 0.5363325363 * r[1] + 0.0514459929 * r[2])
    m_val = _cbrt(0.2119034982 * r[0] + 0.6806995451 * r[1] + 0.1073969566 * r[2])
    s_val = _cbrt(0.0883024619 * r[0] + 0.2817188376 * r[1] + 0.6299787005 * r[2])
    L = 0.2104542553 * l_val + 0.793617785 * m_val - 0.0040720468 * s_val
    a = 1.9779984951 * l_val - 2.428592205 * m_val + 0.4505937099 * s_val
    b = 0.0259040371 * l_val + 0.7827717662 * m_val - 0.808675766 * s_val
    return L, math.hypot(a, b), math.atan2(b, a)


def _lch_rgb(L: float, C: float, h: float) -> list[float]:
    a = C * math.cos(h)
    b = C * math.sin(h)
    l_val = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m_val = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s_val = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
    return [
        4.0767416621 * l_val - 3.3077115913 * m_val + 0.2309699292 * s_val,
        -1.2684380046 * l_val + 2.6097574011 * m_val - 0.3413193965 * s_val,
        -0.0041960863 * l_val - 0.7034186147 * m_val + 1.707614701 * s_val,
    ]


def _to_hex(L: float, C: float, h: float) -> str:
    while True:
        rgb = _lch_rgb(L, C, h)
        if C <= 0 or all(-0.0005 <= x <= 1.0005 for x in rgb):
            break
        C -= 0.004
    parts = [
        f"{_js_round(_gam(max(0.0, min(1.0, x))) * 255):02X}"
        for x in rgb
    ]
    return "#" + "".join(parts)


def derive_brand(hex_color: str) -> dict[str, dict[str, str]]:
    """Derive light and dark Ops Console brand tokens from a single #RRGGBB hex."""
    if not isinstance(hex_color, str) or not HEX_RE.fullmatch(hex_color.strip()):
        raise NewsletterError(f"brand: invalid hex color {hex_color!r} (expected #RRGGBB)")
    clean = hex_color.strip().upper()
    L, C, h = _to_lch(clean)
    light_bg, dark_bg = "#EAEAE7", "#151719"

    l_val = L
    while l_val > 0.2 and _contrast(_to_hex(l_val, C, h), light_bg) < 3.0:
        l_val -= 0.01
    sig_l = _to_hex(l_val, C, h)

    li_val = min(l_val, 0.55)
    while li_val > 0.15 and _contrast(_to_hex(li_val, C, h), light_bg) < 4.8:
        li_val -= 0.01
    ink_l = _to_hex(li_val, C, h)

    d_val = max(L, 0.7)
    cd_val = min(C, 0.17)
    while d_val < 0.92 and _contrast(_to_hex(d_val, cd_val, h), dark_bg) < 6.0:
        d_val += 0.01
    sig_d = _to_hex(d_val, cd_val, h)
    ink_d = _to_hex(min(0.93, d_val + 0.04), min(cd_val, 0.15), h)

    def on_color(bg_hex: str) -> str:
        return "#111111" if _contrast(bg_hex, "#111111") >= _contrast(bg_hex, "#FFFFFF") else "#FFFFFF"

    return {
        "light": {"signal": sig_l, "ink": ink_l, "on": on_color(sig_l)},
        "dark": {"signal": sig_d, "ink": ink_d, "on": on_color(sig_d)},
    }


def resolve_brand(brand: str) -> tuple[str, dict[str, dict[str, str]]]:
    """Resolve a preset brand name or #RRGGBB hex to (name, palette)."""
    if not isinstance(brand, str) or not brand.strip():
        raise NewsletterError("brand: must be a preset name or #RRGGBB hex")
    raw = brand.strip()
    key = raw.lower()
    if key in BRAND_PRESETS:
        preset = BRAND_PRESETS[key]
        return key, {"light": dict(preset["light"]), "dark": dict(preset["dark"])}
    if HEX_RE.fullmatch(raw):
        clean = raw.upper()
        return clean, derive_brand(clean)
    allowed = ", ".join(BRAND_PRESETS.keys())
    raise NewsletterError(f"brand: unknown brand {brand!r} (use #RRGGBB or one of: {allowed})")


def _esc(value: object) -> str:
    return html.escape(str(value), quote=True)


def _load_glyphs() -> dict[str, str]:
    global _GLYPHS_CACHE
    if _GLYPHS_CACHE is not None:
        return _GLYPHS_CACHE
    try:
        raw = json.loads(GLYPHS_PATH.read_text(encoding="utf-8"))
        if isinstance(raw, dict):
            _GLYPHS_CACHE = {
                k: v for k, v in raw.items() if isinstance(k, str) and isinstance(v, str)
            }
        else:
            _GLYPHS_CACHE = {}
    except (OSError, ValueError):
        _GLYPHS_CACHE = {}
    return _GLYPHS_CACHE


def _svg_icon(name: str | None, cls: str = "ico") -> str:
    if not name:
        return ""
    inner = _load_glyphs().get(name)
    if not inner:
        return ""
    return f'<svg class="{cls}" viewBox="0 0 24 24" aria-hidden="true">{inner}</svg>'


def _origin_of(url: str | None) -> str | None:
    if not url:
        return None
    parsed = urlparse(url)
    if parsed.scheme in ("http", "https") and parsed.netloc:
        return f"{parsed.scheme}://{parsed.netloc}"
    return None


def _data_uri(path: Path) -> str:
    mime = IMAGE_MIME[path.suffix.lower()]
    return f"data:{mime};base64," + base64.b64encode(path.read_bytes()).decode("ascii")


def _prose_html(
    text: str,
    code_style: str = "",
    code_class: str = "",
    link_base_url: str | None = None,
    link_style: str = "",
    link_class: str = "",
    link_target: bool = False,
    code_links: bool = False,
) -> str:
    """Escape prose, convert inline `backticks`, and linkify safe http(s) URLs and root-relative paths."""
    cls_attr = f' class="{code_class}"' if code_class else ""
    style_attr = f' style="{code_style}"' if code_style else ""
    a_cls = f' class="{link_class}"' if link_class else ""
    a_style = f' style="{link_style}"' if link_style else ""
    a_tgt = ' target="_blank" rel="noopener"' if link_target else ""

    out: list[str] = []
    last = 0
    for m in PROSE_TOKEN_RE.finditer(text):
        out.append(_esc(text[last : m.start()]))
        g_code, g_url, g_path = m.group(1), m.group(2), m.group(3)
        if g_code is not None:
            out.append(f"<code{cls_attr}{style_attr}>{_esc(g_code)}</code>")
        elif g_url is not None:
            w = g_url
            tail = ""
            while w and w[-1] in ".,:;)":
                tail = w[-1] + tail
                w = w[:-1]
            parsed = urlparse(w)
            if parsed.scheme in ("http", "https") and parsed.netloc:
                inner = f"<code{cls_attr}{style_attr}>{_esc(w)}</code>" if code_links else _esc(w)
                out.append(f'<a href="{_esc(w)}"{a_cls}{a_style}{a_tgt}>{inner}</a>{_esc(tail)}')
            else:
                out.append(_esc(g_url))
        elif g_path is not None:
            if link_base_url:
                w = g_path
                tail = ""
                while w and w[-1] in ".,:;)":
                    tail = w[-1] + tail
                    w = w[:-1]
                full = f"{link_base_url}{w}"
                parsed = urlparse(full)
                if parsed.scheme in ("http", "https") and parsed.netloc:
                    inner = f"<code{cls_attr}{style_attr}>{_esc(w)}</code>" if code_links else _esc(w)
                    out.append(f'<a href="{_esc(full)}"{a_cls}{a_style}{a_tgt}>{inner}</a>{_esc(tail)}')
                else:
                    out.append(_esc(g_path))
            else:
                out.append(_esc(g_path))
        last = m.end()
    out.append(_esc(text[last:]))
    return "".join(out)


def _safe_json_for_script(obj: object) -> str:
    """Serialize JSON safe to embed inside a <script type="application/json"> tag."""
    dumped = json.dumps(obj, ensure_ascii=False, indent=2)
    return (
        dumped.replace("&", "\\u0026")
        .replace("<", "\\u003c")
        .replace(">", "\\u003e")
        .replace("\u2028", "\\u2028")
        .replace("\u2029", "\\u2029")
    )


def _req_str(owner: dict, key: str, where: str) -> str:
    val = owner.get(key)
    if not isinstance(val, str) or not val.strip():
        raise NewsletterError(f"{where}: missing or empty '{key}'")
    return val.strip()


def _opt_str(owner: dict, key: str, where: str) -> str | None:
    val = owner.get(key)
    if val is None:
        return None
    if not isinstance(val, str):
        raise NewsletterError(f"{where}: '{key}' must be a string")
    stripped = val.strip()
    return stripped if stripped else None


def _opt_url(owner: dict, key: str, where: str) -> str | None:
    val = owner.get(key)
    if val is None:
        return None
    if not isinstance(val, str):
        raise NewsletterError(f"{where}: '{key}' must be a string URL")
    stripped = val.strip()
    if not stripped:
        return None
    if not stripped.startswith(("http://", "https://")):
        raise NewsletterError(f"{where}: '{key}' must start with http:// or https://")
    parsed = urlparse(stripped)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise NewsletterError(f"{where}: '{key}' is not a valid http(s) URL")
    return stripped


def _req_url(owner: dict, key: str, where: str) -> str:
    url = _opt_url(owner, key, where)
    if url is None:
        raise NewsletterError(f"{where}: missing or empty '{key}'")
    return url


def _format_date(iso_date: str) -> str:
    parsed = dt.date.fromisoformat(iso_date)
    return f"{MONTHS[parsed.month - 1]} {parsed.day}, {parsed.year}"


def _parse_date(date_str: str) -> tuple[str, str]:
    if ISO_DATE_RE.fullmatch(date_str):
        try:
            dt.date.fromisoformat(date_str)
        except ValueError as exc:
            raise NewsletterError(f"newsletter: invalid calendar date {date_str!r}") from exc
        return date_str, _format_date(date_str)
    for fmt in ("%B %d, %Y", "%b %d, %Y"):
        try:
            parsed = dt.datetime.strptime(date_str, fmt).date()
            return parsed.isoformat(), date_str
        except ValueError:
            continue
    raise NewsletterError(f"newsletter: 'date' must be YYYY-MM-DD or 'Month D, YYYY', got {date_str!r}")


def _resolve_local_file(
    raw: object,
    base_dir: Path | None,
    allowed_exts: tuple[str, ...],
    where: str,
) -> tuple[str, Path]:
    if not isinstance(raw, str) or not raw.strip():
        raise NewsletterError(f"{where}: missing or empty local file path")
    rel = raw.strip()
    if "://" in rel or rel.startswith(("/", "\\")) or Path(rel).is_absolute():
        raise NewsletterError(f"{where}: local relative path required, got {rel!r}")
    ext = Path(rel).suffix.lower()
    if ext not in allowed_exts:
        raise NewsletterError(
            f"{where}: disallowed file extension {ext!r} for {rel!r} (allowed: {', '.join(allowed_exts)})"
        )
    if base_dir is None:
        raise NewsletterError(f"{where}: base_dir is required to load local file {rel!r}")
    root = Path(base_dir).resolve()
    resolved = (root / rel).resolve()
    if not resolved.is_relative_to(root):
        raise NewsletterError(f"{where}: path {rel!r} resolves outside issue directory")
    if resolved.suffix.lower() not in allowed_exts:
        raise NewsletterError(
            f"{where}: disallowed target extension {resolved.suffix.lower()!r} for {rel!r}"
        )
    if not resolved.is_file():
        raise NewsletterError(f"{where}: local file not found: {rel!r}")
    return rel, resolved


def _validate_sources(raw: object, where: str) -> list[dict[str, str]]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise NewsletterError(f"{where}: 'sources' must be a list")
    out: list[dict[str, str]] = []
    for i, entry in enumerate(raw):
        loc = f"{where}.sources[{i}]"
        if not isinstance(entry, dict):
            raise NewsletterError(f"{loc}: must be an object")
        out.append({"label": _req_str(entry, "label", loc), "url": _req_url(entry, "url", loc)})
    return out


def _validate_body(raw: object, where: str) -> list[str]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise NewsletterError(f"{where}: 'body' must be a list of strings")
    out: list[str] = []
    for i, para in enumerate(raw):
        if not isinstance(para, str) or not para.strip():
            raise NewsletterError(f"{where}.body[{i}]: must be a non-empty string")
        out.append(para.strip())
    return out


def _validate_media(
    raw: object,
    base_dir: Path | None,
    media_paths: dict[str, Path],
    where: str,
) -> list[dict]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise NewsletterError(f"{where}: 'media' must be a list")
    out: list[dict] = []
    for i, entry in enumerate(raw):
        loc = f"{where}.media[{i}]"
        if not isinstance(entry, dict):
            raise NewsletterError(f"{loc}: must be an object")
        rel, resolved = _resolve_local_file(entry.get("src"), base_dir, IMAGE_EXTS, f"{loc}.src")
        media_paths[rel] = resolved
        alt = _opt_str(entry, "alt", loc) or ""
        caption = _opt_str(entry, "caption", loc)
        out.append({"src": rel, "alt": alt, "caption": caption})
    return out


def _validate_notice(raw: object, where: str) -> dict | None:
    if raw is None:
        return None
    if not isinstance(raw, dict):
        raise NewsletterError(f"{where}: must be an object")
    facts_raw = raw.get("facts")
    facts: list[dict] = []
    if facts_raw is not None:
        if not isinstance(facts_raw, list):
            raise NewsletterError(f"{where}: 'facts' must be a list")
        for i, f in enumerate(facts_raw):
            floc = f"{where}.facts[{i}]"
            if not isinstance(f, dict):
                raise NewsletterError(f"{floc}: must be an object")
            facts.append(
                {
                    "icon": _opt_str(f, "icon", floc),
                    "title": _req_str(f, "title", floc),
                    "text": _req_str(f, "text", floc),
                }
            )
    return {
        "kind": _req_str(raw, "kind", where),
        "date": _opt_str(raw, "date", where),
        "icon": _opt_str(raw, "icon", where),
        "lead": _req_str(raw, "lead", where),
        "facts": facts,
        "ask": _opt_str(raw, "ask", where),
        "action_label": _opt_str(raw, "action_label", where),
        "action_url": _opt_url(raw, "action_url", where),
        "sources": _validate_sources(raw.get("sources"), where),
    }


def _validate_stats(raw: object, where: str) -> list[dict]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise NewsletterError(f"{where}: must be a list")
    out: list[dict] = []
    for i, st in enumerate(raw):
        sloc = f"{where}[{i}]"
        if not isinstance(st, dict):
            raise NewsletterError(f"{sloc}: must be an object")
        val_raw = st.get("value")
        if isinstance(val_raw, (int, float)) and not isinstance(val_raw, bool):
            val = str(val_raw)
        elif isinstance(val_raw, str) and val_raw.strip():
            val = val_raw.strip()
        else:
            raise NewsletterError(f"{sloc}: missing or empty 'value'")
        out.append(
            {
                "value": val,
                "unit": _opt_str(st, "unit", sloc) or "",
                "caption": _opt_str(st, "caption", sloc) or "",
                "icon": _opt_str(st, "icon", sloc),
                "url": _req_url(st, "url", sloc),
            }
        )
    return out


def _validate_actions(raw: object, where: str) -> list[dict]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise NewsletterError(f"{where}: must be a list")
    out: list[dict] = []
    for i, act in enumerate(raw):
        aloc = f"{where}[{i}]"
        if not isinstance(act, dict):
            raise NewsletterError(f"{aloc}: must be an object")
        out.append(
            {
                "title": _req_str(act, "title", aloc),
                "text": _req_str(act, "text", aloc),
                "action_label": _opt_str(act, "action_label", aloc),
                "action_url": _opt_url(act, "action_url", aloc),
            }
        )
    return out


def _validate_icons(raw: object, where: str) -> dict[str, str]:
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise NewsletterError(f"{where}: must be an object")
    out: dict[str, str] = {}
    for k, v in raw.items():
        if not isinstance(k, str) or not k.strip() or not isinstance(v, str) or not v.strip():
            raise NewsletterError(f"{where}: icon entries must map non-empty strings to strings")
        out[k.strip()] = v.strip()
    return out


def _validate_scenes(
    raw: object,
    base_dir: Path | None,
    where: str,
) -> tuple[dict | None, str | None, dict[str, Path]]:
    if raw is None:
        return None, None, {}
    if not isinstance(raw, dict):
        raise NewsletterError(f"{where}: must be an object")
    frag_rel: str | None = None
    frag_html: str | None = None
    if raw.get("fragment") is not None:
        frag_rel, frag_path = _resolve_local_file(
            raw.get("fragment"), base_dir, (".html",), f"{where}.fragment"
        )
        frag_html = frag_path.read_text(encoding="utf-8")
    png_rel_map: dict[str, str] = {}
    png_paths: dict[str, Path] = {}
    raw_png = raw.get("png")
    if raw_png is not None:
        if not isinstance(raw_png, dict):
            raise NewsletterError(f"{where}.png: must be an object")
        for sid, rel_val in raw_png.items():
            if not isinstance(sid, str) or not sid.strip():
                raise NewsletterError(f"{where}.png: scene id must be a non-empty string")
            rel, resolved = _resolve_local_file(
                rel_val, base_dir, IMAGE_EXTS, f"{where}.png.{sid}"
            )
            png_rel_map[sid.strip()] = rel
            png_paths[sid.strip()] = resolved
    return {"fragment": frag_rel, "png": png_rel_map}, frag_html, png_paths


def _validate_sections(raw: object, where: str) -> list[dict]:
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise NewsletterError(f"{where}: must be a list")
    out: list[dict] = []
    for i, sec in enumerate(raw):
        sloc = f"{where}[{i}]"
        if not isinstance(sec, dict):
            raise NewsletterError(f"{sloc}: must be an object")
        heading = _req_str(sec, "heading", sloc)
        kind = _req_str(sec, "kind", sloc)
        if kind == "table":
            raw_cols = sec.get("columns")
            if not isinstance(raw_cols, list) or not raw_cols:
                raise NewsletterError(f"{sloc}: 'columns' must be a non-empty list")
            columns: list[str] = []
            for ci, c in enumerate(raw_cols):
                if not isinstance(c, str) or not c.strip():
                    raise NewsletterError(f"{sloc}.columns[{ci}]: must be a non-empty string")
                columns.append(c.strip())
            raw_rows = sec.get("rows")
            if not isinstance(raw_rows, list):
                raise NewsletterError(f"{sloc}: 'rows' must be a list")
            rows: list[list] = []
            for ri, row in enumerate(raw_rows):
                rloc = f"{sloc}.rows[{ri}]"
                if not isinstance(row, list):
                    raise NewsletterError(f"{rloc}: must be a list")
                clean_row: list = []
                for ci, cell in enumerate(row):
                    cloc = f"{rloc}[{ci}]"
                    if isinstance(cell, str):
                        clean_row.append(cell.strip())
                    elif isinstance(cell, list):
                        links: list[dict[str, str]] = []
                        for li, item in enumerate(cell):
                            lloc = f"{cloc}[{li}]"
                            if not isinstance(item, dict):
                                raise NewsletterError(f"{lloc}: must be an object")
                            links.append(
                                {
                                    "text": _req_str(item, "text", lloc),
                                    "url": _req_url(item, "url", lloc),
                                }
                            )
                        clean_row.append(links)
                    else:
                        raise NewsletterError(f"{cloc}: cell must be a string or list of links")
                rows.append(clean_row)
            out.append({"heading": heading, "kind": "table", "columns": columns, "rows": rows})
        elif kind == "panels":
            raw_panels = sec.get("panels")
            if not isinstance(raw_panels, list):
                raise NewsletterError(f"{sloc}: 'panels' must be a list")
            panels: list[dict] = []
            for pi, p in enumerate(raw_panels):
                ploc = f"{sloc}.panels[{pi}]"
                if not isinstance(p, dict):
                    raise NewsletterError(f"{ploc}: must be an object")
                raw_items = p.get("items")
                if not isinstance(raw_items, list):
                    raise NewsletterError(f"{ploc}: 'items' must be a list")
                items: list[dict] = []
                for ii, it in enumerate(raw_items):
                    iloc = f"{ploc}.items[{ii}]"
                    if not isinstance(it, dict):
                        raise NewsletterError(f"{iloc}: must be an object")
                    items.append(
                        {
                            "text": _req_str(it, "text", iloc),
                            "label": _opt_str(it, "label", iloc),
                            "url": _opt_url(it, "url", iloc),
                        }
                    )
                panels.append(
                    {
                        "title": _req_str(p, "title", ploc),
                        "note": _opt_str(p, "note", ploc),
                        "icon": _opt_str(p, "icon", ploc),
                        "items": items,
                    }
                )
            out.append({"heading": heading, "kind": "panels", "panels": panels})
        else:
            raise NewsletterError(f"{sloc}: unsupported section kind {kind!r}")
    return out


def _validate_item(
    item: object,
    where: str,
    extra_keys: tuple[str, ...] = (),
    base_dir: Path | None = None,
    media_paths: dict[str, Path] | None = None,
) -> dict:
    if not isinstance(item, dict):
        raise NewsletterError(f"{where}: must be an object")
    clean: dict = {
        "title": _req_str(item, "title", where),
        "summary": _req_str(item, "summary", where),
        "action_label": _opt_str(item, "action_label", where),
        "action_url": _opt_url(item, "action_url", where),
    }
    for key in extra_keys:
        if key == "code":
            raw = item.get("code")
            if raw is None:
                clean["code"] = None
            elif isinstance(raw, str):
                clean["code"] = raw.strip("\n") if raw.strip() else None
            else:
                raise NewsletterError(f"{where}: 'code' must be a string")
        elif key == "body":
            clean["body"] = _validate_body(item.get("body"), where)
        elif key == "media":
            clean["media"] = _validate_media(
                item.get("media"), base_dir, media_paths if media_paths is not None else {}, where
            )
        elif key == "sources":
            clean["sources"] = _validate_sources(item.get("sources"), where)
        elif key == "scene":
            clean["scene"] = _opt_str(item, "scene", where)
        else:
            clean[key] = _opt_str(item, key, where)
    return clean


def _validate_data(
    data: object,
    base_dir: Path | None = None,
) -> tuple[dict, str, dict[str, dict[str, str]], dict[str, int], dict]:
    if not isinstance(data, dict):
        raise NewsletterError("input must be a JSON object")

    publication = _req_str(data, "publication", "newsletter")
    issue = _req_str(data, "issue", "newsletter")
    date_raw = _req_str(data, "date", "newsletter")
    date_iso, date_human = _parse_date(date_raw)

    raw_brand = data.get("brand")
    if raw_brand is None or (isinstance(raw_brand, str) and not raw_brand.strip()):
        brand_input = "ops-orange"
    elif isinstance(raw_brand, str):
        brand_input = raw_brand
    else:
        raise NewsletterError("newsletter: 'brand' must be a string")
    brand_name, palette = resolve_brand(brand_input)

    title = _opt_str(data, "title", "newsletter")
    subject = _opt_str(data, "subject", "newsletter")
    if subject and ("\r" in subject or "\n" in subject):
        raise NewsletterError("newsletter: 'subject' cannot contain newlines")
    raw_number = data.get("number")
    number: int | str | None = None
    if raw_number is not None:
        if isinstance(raw_number, bool):
            raise NewsletterError("newsletter: 'number' must be a positive integer or string")
        if isinstance(raw_number, int):
            if raw_number < 1:
                raise NewsletterError("newsletter: 'number' must be >= 1")
            number = raw_number
        elif isinstance(raw_number, str) and raw_number.strip():
            number = raw_number.strip()
        else:
            raise NewsletterError("newsletter: 'number' must be a positive integer or string")
    masthead_icon = _opt_str(data, "masthead_icon", "newsletter")
    icons = _validate_icons(data.get("icons"), "newsletter.icons")

    preview = _opt_str(data, "preview", "newsletter")
    intro = _opt_str(data, "intro", "newsletter")
    artifact_url = _opt_url(data, "artifact_url", "newsletter")
    outlook_draft_url = _opt_url(data, "outlook_draft_url", "newsletter")
    feedback_url = _opt_url(data, "feedback_url", "newsletter")
    feedback_label = _opt_str(data, "feedback_label", "newsletter")

    notice = _validate_notice(data.get("notice"), "notice")
    stats = _validate_stats(data.get("stats"), "stats")
    actions = _validate_actions(data.get("actions"), "actions")
    scenes_meta, fragment_html, scene_pngs = _validate_scenes(data.get("scenes"), base_dir, "scenes")
    sections = _validate_sections(data.get("sections"), "sections")

    media_paths: dict[str, Path] = {}

    raw_headline = data.get("headline")
    headline = None
    if raw_headline is not None:
        headline = _validate_item(
            raw_headline,
            "headline",
            ("tag", "why_it_matters", "proof", "body", "media", "scene", "sources"),
            base_dir=base_dir,
            media_paths=media_paths,
        )

    def validate_list(field: str, extra: tuple[str, ...] = ()) -> list[dict]:
        raw = data.get(field)
        if raw is None:
            return []
        if not isinstance(raw, list):
            raise NewsletterError(f"newsletter: '{field}' must be a list")
        return [
            _validate_item(entry, f"{field}[{i}]", extra, base_dir=base_dir, media_paths=media_paths)
            for i, entry in enumerate(raw)
        ]

    shipped = validate_list("shipped", ("tag", "proof", "body", "media", "scene", "sources"))
    tips = validate_list("tips", ("code", "code_label", "sources"))
    coming_soon = validate_list("coming_soon", ("eta", "sources"))

    counts = {
        "headline": 1 if headline else 0,
        "shipped": len(shipped),
        "tips": len(tips),
        "coming_soon": len(coming_soon),
    }
    if sum(counts.values()) == 0 and not notice and not actions and not sections:
        raise NewsletterError(
            "newsletter: must contain at least one item in headline, shipped, tips, coming_soon, notice, actions, or sections"
        )

    if not preview:
        if headline:
            preview = headline["title"]
        elif title:
            preview = title
        elif intro:
            preview = intro
        elif shipped:
            preview = shipped[0]["title"]
        elif tips:
            preview = tips[0]["title"]
        elif coming_soon:
            preview = coming_soon[0]["title"]
        elif notice:
            preview = notice["lead"]
        else:
            preview = issue

    normalized = {
        "publication": publication,
        "issue": issue,
        "number": number,
        "date": date_iso,
        "date_human": date_human,
        "title": title,
        "subject": subject,
        "preview": preview,
        "intro": intro,
        "brand": brand_name,
        "masthead_icon": masthead_icon,
        "icons": icons,
        "artifact_url": artifact_url,
        "outlook_draft_url": outlook_draft_url,
        "feedback_url": feedback_url,
        "feedback_label": feedback_label,
        "notice": notice,
        "stats": stats,
        "actions": actions,
        "scenes": scenes_meta,
        "headline": headline,
        "shipped": shipped,
        "sections": sections,
        "tips": tips,
        "coming_soon": coming_soon,
    }
    assets = {
        "media": media_paths,
        "fragment_html": fragment_html,
        "scene_pngs": scene_pngs,
    }
    return normalized, brand_name, palette, counts, assets


def _fmt_sources_plain(sources: list[dict[str, str]]) -> str:
    return ", ".join(f"{s['label']} ({s['url']})" for s in sources)


def _render_plain_text(data: dict) -> str:
    """Render a plain-text version of the newsletter for clipboard copy and .eml."""
    num_suffix = f" #{data['number']}" if data.get("number") is not None else ""
    lines: list[str] = [
        f"{data['publication']}{num_suffix} — {data['issue']} ({data.get('date_human') or data['date']})",
    ]
    if data.get("title"):
        lines.append(data["title"])
    lines.append("")
    if data.get("artifact_url"):
        lines.append(f"Read full web edition: {data['artifact_url']}")
        lines.append("")
    if data.get("intro"):
        lines.append(data["intro"])
        lines.append("")

    if data.get("notice"):
        nt = data["notice"]
        date_bit = f" ({nt['date']})" if nt.get("date") else ""
        lines.append(f"## {nt['kind'].upper()}{date_bit}")
        lines.append(nt["lead"])
        for fact in nt.get("facts", []):
            lines.append(f"- {fact['title']}: {fact['text']}")
        if nt.get("ask"):
            lines.append(nt["ask"])
        if nt.get("action_url"):
            lines.append(f"{nt.get('action_label') or 'Details'}: {nt['action_url']}")
        if nt.get("sources"):
            lines.append(f"Source: {_fmt_sources_plain(nt['sources'])}")
        lines.append("")

    if data.get("stats"):
        lines.append("## AT A GLANCE")
        for st in data["stats"]:
            unit = f" {st['unit']}" if st.get("unit") else ""
            cap = f" — {st['caption']}" if st.get("caption") else ""
            lines.append(f"- {st['value']}{unit}{cap} ({st['url']})")
        lines.append("")

    if data.get("actions"):
        n_act = len(data["actions"])
        lines.append(f"## DO THIS TODAY ({n_act} {'change' if n_act == 1 else 'changes'})")
        for idx, act in enumerate(data["actions"], start=1):
            tail = ""
            if act.get("action_url"):
                lbl = act.get("action_label") or "Open"
                tail = f" [{lbl}: {act['action_url']}]"
            lines.append(f"{idx}. {act['title']} {act['text']}{tail}")
        lines.append("")

    if data["headline"]:
        hl = data["headline"]
        lines.append("## SPOTLIGHT")
        lines.append(hl["title"])
        lines.append(hl["summary"])
        for para in hl.get("body", []):
            lines.append(para)
        if hl.get("why_it_matters"):
            lines.append(f"Why it matters: {hl['why_it_matters']}")
        if hl.get("proof"):
            lines.append(f"Proof: {hl['proof']}")
        if hl.get("action_url"):
            lines.append(f"{hl.get('action_label') or 'Try it'}: {hl['action_url']}")
        for m in hl.get("media", []):
            if m.get("caption"):
                lines.append(f"[Image: {m['caption']}]")
        if hl.get("sources"):
            lines.append(f"Source: {_fmt_sources_plain(hl['sources'])}")
        lines.append("")

    if data["shipped"]:
        lines.append("## SHIPPED")
        for item in data["shipped"]:
            prefix = f"[{item['tag']}] " if item.get("tag") else ""
            lines.append(f"- {prefix}{item['title']}: {item['summary']}")
            for para in item.get("body", []):
                lines.append(f"  {para}")
            if item.get("proof"):
                lines.append(f"  Proof: {item['proof']}")
            if item.get("action_url"):
                lines.append(f"  {item.get('action_label') or 'Learn more'}: {item['action_url']}")
            for m in item.get("media", []):
                if m.get("caption"):
                    lines.append(f"  [Image: {m['caption']}]")
            if item.get("sources"):
                lines.append(f"  Source: {_fmt_sources_plain(item['sources'])}")
        lines.append("")

    for sec in data.get("sections", []):
        lines.append(f"## {sec['heading'].upper()}")
        if sec["kind"] == "table":
            for row in sec["rows"]:
                parts: list[str] = []
                for cell in row:
                    if isinstance(cell, list):
                        parts.append(", ".join(f"{lk['text']} ({lk['url']})" for lk in cell))
                    else:
                        parts.append(str(cell))
                lines.append("- " + " | ".join(parts))
        elif sec["kind"] == "panels":
            for panel in sec["panels"]:
                note = f" ({panel['note']})" if panel.get("note") else ""
                lines.append(f"### {panel['title']}{note}")
                for it in panel["items"]:
                    ref = ""
                    if it.get("url"):
                        lbl = it.get("label") or it["url"]
                        ref = f" [{lbl}: {it['url']}]"
                    elif it.get("label"):
                        ref = f" [{it['label']}]"
                    lines.append(f"- {it['text']}{ref}")
        lines.append("")

    if data["tips"]:
        lines.append("## TIPS & DEMOS")
        for item in data["tips"]:
            lines.append(f"- {item['title']}: {item['summary']}")
            if item.get("code"):
                lines.append(item["code"])
            if item.get("action_url"):
                lines.append(f"  {item.get('action_label') or 'Read docs'}: {item['action_url']}")
            if item.get("sources"):
                lines.append(f"  Source: {_fmt_sources_plain(item['sources'])}")
        lines.append("")

    if data["coming_soon"]:
        lines.append("## COMING SOON")
        for item in data["coming_soon"]:
            eta = f" (ETA {item['eta']})" if item.get("eta") else ""
            lines.append(f"- {item['title']}{eta}: {item['summary']}")
            if item.get("action_url"):
                lines.append(f"  {item.get('action_label') or 'Early access'}: {item['action_url']}")
            if item.get("sources"):
                lines.append(f"  Source: {_fmt_sources_plain(item['sources'])}")
        lines.append("")

    if data.get("feedback_url"):
        lines.append(f"{data.get('feedback_label') or 'Feedback & pitches'}: {data['feedback_url']}")

    return "\n".join(lines).strip() + "\n"


def _render_sources_web(sources: list[dict[str, str]]) -> str:
    if not sources:
        return ""
    links = ", ".join(
        f'<a href="{_esc(s["url"])}" target="_blank" rel="noopener noreferrer">{_esc(s["label"])}</a>'
        for s in sources
    )
    return f'          <p class="sources">Source: {links}</p>'


def _render_media_web(media: list[dict], media_paths: dict[str, Path], link_url: str | None = None) -> str:
    if not media:
        return ""
    out: list[str] = []
    for m in media:
        uri = _data_uri(media_paths[m["src"]])
        img_tag = f'<img src="{uri}" alt="{_esc(m["alt"])}" loading="lazy">'
        if link_url:
            img_tag = (
                f'<a href="{_esc(link_url)}" target="_blank" rel="noopener noreferrer">{img_tag}</a>'
            )
        cap = f'<figcaption>{_esc(m["caption"])}</figcaption>' if m.get("caption") else ""
        out.append(f'          <figure class="shot">{img_tag}{cap}</figure>')
    return "\n".join(out)


def _render_scene_web(scene_id: str | None) -> str:
    if not scene_id:
        return ""
    return (
        '          <div class="fig"><div class="fig-s">'
        f'<div data-scene="{_esc(scene_id)}"></div>'
        "</div></div>"
    )


def _render_artifact(
    data: dict,
    palette: dict[str, dict[str, str]],
    counts: dict[str, int],
    assets: dict,
    outlook_email: dict[str, str],
) -> str:
    sig_l, ink_l, on_l = palette["light"]["signal"], palette["light"]["ink"], palette["light"]["on"]
    sig_d, ink_d, on_d = palette["dark"]["signal"], palette["dark"]["ink"], palette["dark"]["on"]

    pub = _esc(data["publication"])
    issue = _esc(data["issue"])
    date_iso = _esc(data["date"])
    date_human = _esc(data.get("date_human") or _format_date(data["date"]))
    num_bit = f" &middot; #{_esc(data['number'])}" if data.get("number") is not None else ""
    icons: dict[str, str] = data.get("icons") or {}
    media_paths: dict[str, Path] = assets["media"]

    masthead_svg = _svg_icon(data.get("masthead_icon"), "ico-masthead")
    nav_links: list[str] = []
    if data.get("actions"):
        nav_links.append('<a class="nav-pill" href="#actions" target="_self">~/actions</a>')
    if data["headline"]:
        nav_links.append('<a class="nav-pill" href="#spotlight" target="_self">~/spotlight</a>')
    if data["shipped"]:
        nav_links.append('<a class="nav-pill" href="#shipped" target="_self">~/shipped</a>')
    if data["tips"]:
        nav_links.append('<a class="nav-pill" href="#tips" target="_self">~/tips</a>')
    if data["coming_soon"]:
        nav_links.append('<a class="nav-pill" href="#coming-soon" target="_self">~/coming-soon</a>')

    legacy_stats_block = ""
    if not data.get("stats"):
        stat_tiles = [
            ("Spotlight", counts["headline"], "featured release"),
            ("Shipped", counts["shipped"], "ready to use"),
            ("Tips & Demos", counts["tips"], "workflows & snippets"),
            ("Coming Soon", counts["coming_soon"], "early previews"),
        ]
        stats_html = "\n".join(
            f"""      <div class="stat-tile">
        <div class="label">{_esc(label)}</div>
        <div class="stat-val">{val}</div>
        <div class="stat-ctx">{_esc(ctx)}</div>
      </div>"""
            for label, val, ctx in stat_tiles
        )
        legacy_stats_block = f"""      <div class="stats-row" aria-label="Issue counts">
{stats_html}
      </div>"""

    sections: list[str] = []

    if data.get("notice"):
        nt = data["notice"]
        n_ico = _svg_icon(nt.get("icon"), "nico")
        n_date = f' <span class="nstrip-date">// {_esc(nt["date"])}</span>' if nt.get("date") else ""
        facts_html = ""
        if nt.get("facts"):
            fact_cards = "".join(
                '<div class="nf">'
                f'{_svg_icon(f.get("icon"), "nfico")}'
                f'<b>{_esc(f["title"])}</b>'
                f'<span>{_prose_html(f["text"])}</span>'
                "</div>"
                for f in nt["facts"]
            )
            facts_html = f'        <div class="nfacts">{fact_cards}</div>'
        act_bits: list[str] = []
        if nt.get("action_url"):
            lbl = _esc(nt.get("action_label") or "Learn more")
            act_bits.append(
                f'<a class="nbtn" href="{_esc(nt["action_url"])}" target="_blank" rel="noopener noreferrer">{lbl} &rarr;</a>'
            )
        if nt.get("ask"):
            act_bits.append(f'<span>{_prose_html(nt["ask"])}</span>')
        act_row = f'        <div class="nact">{"".join(act_bits)}</div>' if act_bits else ""
        n_src = _render_sources_web(nt.get("sources", []))
        sections.append(
            f"""    <section id="notice" class="notice" role="status">
      <div class="nstrip">{n_ico}<span>{_esc(nt["kind"])}</span>{n_date}</div>
      <div class="nb">
        <p class="nlead">{_prose_html(nt["lead"])}</p>
{facts_html}
{act_row}
{n_src}
      </div>
    </section>"""
        )

    if data.get("stats"):
        stat_cards: list[str] = []
        for st in data["stats"]:
            s_ico = _svg_icon(st.get("icon"), "ico")
            stat_cards.append(
                f"""      <a class="stat-tile stat-link" href="{_esc(st["url"])}" target="_blank" rel="noopener noreferrer">
        <div class="label stat-k">{s_ico}<span>{_esc(st["unit"])}</span></div>
        <div class="stat-val">{_esc(st["value"])}</div>
        <div class="stat-ctx">{_esc(st["caption"])}</div>
      </a>"""
            )
        sections.append(
            f"""    <section id="stats" class="stats-grid" aria-label="Issue metrics">
{chr(10).join(stat_cards)}
    </section>"""
        )

    if data.get("actions"):
        n_act = len(data["actions"])
        count_lbl = f"{n_act} {'change' if n_act == 1 else 'changes'}"
        act_ico = _svg_icon(icons.get("Do this today"), "sico")
        act_items: list[str] = []
        for act in data["actions"]:
            origin = _origin_of(act.get("action_url"))
            body_txt = _prose_html(act["text"], link_base_url=origin, code_links=True)
            link_bit = ""
            if act.get("action_url"):
                lbl = _esc(act.get("action_label") or "Open")
                link_bit = (
                    f' <a class="inline-cta" href="{_esc(act["action_url"])}" '
                    f'target="_blank" rel="noopener noreferrer">{lbl} &rarr;</a>'
                )
            act_items.append(f'          <li><b>{_esc(act["title"])}</b> {body_txt}{link_bit}</li>')
        sections.append(
            f"""    <section id="actions" class="section" aria-labelledby="h-actions">
      <div class="panel">
        <div class="strip">
          <span class="strip-l">{act_ico}<span>Do this today <span class="strip-sep">//</span> <span class="strip-note">{_esc(count_lbl)}</span></span></span>
        </div>
        <div class="panel-body">
          <ol class="actions-list">
{chr(10).join(act_items)}
          </ol>
        </div>
      </div>
    </section>"""
        )

    if data["headline"]:
        hl = data["headline"]
        tag = _esc(hl["tag"] or "Featured")
        hl_ico = _svg_icon(icons.get(hl["title"]), "sico")
        hl_origin = _origin_of(hl.get("action_url"))
        paras = [
            f'          <p class="prose">{_prose_html(hl["summary"], link_base_url=hl_origin, code_links=True)}</p>'
        ]
        for para in hl.get("body", []):
            paras.append(
                f'          <p class="prose prose-next">{_prose_html(para, link_base_url=hl_origin, code_links=True)}</p>'
            )
        why_block = ""
        if hl.get("why_it_matters"):
            why_block = (
                '        <div class="callout">'
                '<span class="callout-tag">Why it matters //</span> '
                f'{_prose_html(hl["why_it_matters"])}'
                "</div>"
            )
        proof_pill = ""
        if hl.get("proof"):
            proof_pill = f'<span class="pill pill-ok">&#10003; {_esc(hl["proof"])}</span>'
        action_btn = ""
        if hl.get("action_url"):
            btn_label = _esc(hl.get("action_label") or "Try it")
            action_btn = (
                f'<a class="btn btn-primary" href="{_esc(hl["action_url"])}" '
                f'target="_blank" rel="noopener noreferrer">'
                f'<span class="btn-mark" aria-hidden="true">$ </span>{btn_label}</a>'
            )
        footer_row = ""
        if proof_pill or action_btn:
            footer_row = f'        <div class="card-actions">{proof_pill}{action_btn}</div>'
        scene_block = _render_scene_web(hl.get("scene"))
        media_block = _render_media_web(hl.get("media", []), media_paths, hl.get("action_url"))
        src_block = _render_sources_web(hl.get("sources", []))

        sections.append(
            f"""    <section id="spotlight" class="section" aria-labelledby="h-spotlight">
      <h2 id="h-spotlight" class="sec-head"><span class="mark" aria-hidden="true">## </span>Spotlight</h2>
      <article class="panel panel-spotlight">
        <div class="strip">
          <span class="strip-l">{hl_ico}<span>Spotlight <span class="strip-sep">//</span> <span class="strip-note">{tag}</span></span></span>
          <span class="strip-meta">Issue {issue}</span>
        </div>
        <div class="panel-body">
          <h3 class="spot-title">{_esc(hl["title"])}</h3>
{chr(10).join(paras)}
{why_block}
{footer_row}
{scene_block}
{media_block}
{src_block}
        </div>
      </article>
    </section>"""
        )

    if data["shipped"]:
        rich_shipped = any(
            item.get("body") or item.get("media") or item.get("scene") or icons.get(item["title"])
            for item in data["shipped"]
        )
        cards: list[str] = []
        for item in data["shipped"]:
            origin = _origin_of(item.get("action_url"))
            item_ico = _svg_icon(icons.get(item["title"]), "sico")
            tag_html = f'<span class="tag-pill">{_esc(item["tag"])}</span>' if item.get("tag") else ""
            proof_html = (
                f'<span class="pill pill-ok">&#10003; {_esc(item["proof"])}</span>'
                if item.get("proof")
                else ""
            )
            link_html = ""
            if item.get("action_url"):
                lbl = _esc(item.get("action_label") or "Learn more")
                link_html = (
                    f'<a class="inline-cta" href="{_esc(item["action_url"])}" '
                    f'target="_blank" rel="noopener noreferrer">{lbl} &rarr;</a>'
                )
            paras = [
                f'            <p class="prose">{_prose_html(item["summary"], link_base_url=origin, code_links=True)}</p>'
            ]
            for para in item.get("body", []):
                paras.append(
                    f'            <p class="prose prose-next">{_prose_html(para, link_base_url=origin, code_links=True)}</p>'
                )
            scene_block = _render_scene_web(item.get("scene"))
            media_block = _render_media_web(item.get("media", []), media_paths, item.get("action_url"))
            src_block = _render_sources_web(item.get("sources", []))

            if rich_shipped:
                tag_strip = (
                    f' <span class="strip-sep">//</span> <span class="strip-note">{_esc(item["tag"])}</span>'
                    if item.get("tag")
                    else ""
                )
                proof_row = f'<div class="card-meta">{proof_html}</div>' if proof_html else ""
                cta_row = f'<div class="card-cta">{link_html}</div>' if link_html else ""
                cards.append(
                    f"""        <article class="panel card">
          <div class="strip">
            <span class="strip-l">{item_ico}<span>{_esc(item["title"])}{tag_strip}</span></span>
          </div>
          <div class="panel-body">
            {proof_row}
{chr(10).join(paras)}
            {cta_row}
{scene_block}
{media_block}
{src_block}
          </div>
        </article>"""
                )
            else:
                meta_row = f'<div class="card-meta">{tag_html}{proof_html}</div>' if (tag_html or proof_html) else ""
                cta_row = f'<div class="card-cta">{link_html}</div>' if link_html else ""
                cards.append(
                    f"""        <article class="panel card">
          <div class="panel-body">
            {meta_row}
            <h3 class="card-title">{_esc(item["title"])}</h3>
{chr(10).join(paras)}
            {cta_row}
{src_block}
          </div>
        </article>"""
                )
        grid_cls = "stack-list" if rich_shipped else "card-grid"
        sections.append(
            f"""    <section id="shipped" class="section" aria-labelledby="h-shipped">
      <h2 id="h-shipped" class="sec-head"><span class="mark" aria-hidden="true">## </span>Shipped</h2>
      <div class="{grid_cls}">
{chr(10).join(cards)}
      </div>
    </section>"""
        )

    for s_idx, sec in enumerate(data.get("sections", []), start=1):
        sec_id = f"section-{s_idx}"
        h_id = f"h-sec-{s_idx}"
        if sec["kind"] == "table":
            ths = "".join(f"<th>{_esc(c)}</th>" for c in sec["columns"])
            body_rows: list[str] = []
            for row in sec["rows"]:
                tds: list[str] = []
                for cell in row:
                    if isinstance(cell, list):
                        cell_html = ", ".join(
                            f'<a href="{_esc(lk["url"])}" target="_blank" rel="noopener noreferrer">{_esc(lk["text"])}</a>'
                            for lk in cell
                        )
                    else:
                        cell_html = _esc(cell)
                    tds.append(f"<td>{cell_html}</td>")
                body_rows.append(f"            <tr>{''.join(tds)}</tr>")
            sections.append(
                f"""    <section id="{sec_id}" class="section" aria-labelledby="{h_id}">
      <h2 id="{h_id}" class="sec-head"><span class="mark" aria-hidden="true">## </span>{_esc(sec["heading"])}</h2>
      <div class="panel">
        <div class="data-table-wrap">
          <table class="data-table">
            <thead><tr>{ths}</tr></thead>
            <tbody>
{chr(10).join(body_rows)}
            </tbody>
          </table>
        </div>
      </div>
    </section>"""
            )
        elif sec["kind"] == "panels":
            p_cards: list[str] = []
            for panel in sec["panels"]:
                p_ico = _svg_icon(panel.get("icon") or icons.get(panel["title"]), "sico")
                note_bit = (
                    f' <span class="strip-sep">//</span> <span class="strip-note">{_esc(panel["note"])}</span>'
                    if panel.get("note")
                    else ""
                )
                li_rows: list[str] = []
                for it in panel["items"]:
                    ref = ""
                    if it.get("url"):
                        lbl = _esc(it.get("label") or it["url"])
                        ref = (
                            f' <a href="{_esc(it["url"])}" target="_blank" rel="noopener noreferrer">{lbl}</a>'
                        )
                    elif it.get("label"):
                        ref = f' <span class="tag-pill">{_esc(it["label"])}</span>'
                    li_rows.append(f'            <li>{_prose_html(it["text"])}{ref}</li>')
                p_cards.append(
                    f"""        <article class="panel">
          <div class="strip">
            <span class="strip-l">{p_ico}<span>{_esc(panel["title"])}{note_bit}</span></span>
          </div>
          <div class="panel-body">
            <ul class="panel-list">
{chr(10).join(li_rows)}
            </ul>
          </div>
        </article>"""
                )
            sections.append(
                f"""    <section id="{sec_id}" class="section" aria-labelledby="{h_id}">
      <h2 id="{h_id}" class="sec-head"><span class="mark" aria-hidden="true">## </span>{_esc(sec["heading"])}</h2>
      <div class="stack-list">
{chr(10).join(p_cards)}
      </div>
    </section>"""
            )

    if data["tips"]:
        tip_cards: list[str] = []
        for idx, item in enumerate(data["tips"], start=1):
            tip_ico = _svg_icon(icons.get(item["title"]), "sico")
            code_block = ""
            if item.get("code"):
                code_lbl = _esc(item.get("code_label") or "Command")
                code_id = f"tip-code-{idx}"
                code_block = f"""          <div class="code-panel">
            <div class="code-strip">
              <span>Snippet <span class="strip-sep">//</span> <span class="strip-note">{code_lbl}</span></span>
              <button type="button" class="copy-btn" data-copy-target="{code_id}" aria-label="Copy command">Copy</button>
            </div>
            <pre class="code-body"><code id="{code_id}">{_esc(item["code"])}</code></pre>
          </div>"""
            link_html = ""
            if item.get("action_url"):
                lbl = _esc(item.get("action_label") or "Read docs")
                link_html = (
                    f'<div class="card-cta"><a class="inline-cta" href="{_esc(item["action_url"])}" '
                    f'target="_blank" rel="noopener noreferrer">{lbl} &rarr;</a></div>'
                )
            src_block = _render_sources_web(item.get("sources", []))
            if tip_ico:
                note_lbl = _esc(item.get("code_label") or "Tip")
                tip_cards.append(
                    f"""        <article class="panel card">
          <div class="strip">
            <span class="strip-l">{tip_ico}<span>{_esc(item["title"])} <span class="strip-sep">//</span> <span class="strip-note">{note_lbl}</span></span></span>
          </div>
          <div class="panel-body">
            <p class="prose">{_prose_html(item["summary"])}</p>
{code_block}
            {link_html}
{src_block}
          </div>
        </article>"""
                )
            else:
                tip_cards.append(
                    f"""        <article class="panel card">
          <div class="panel-body">
            <h3 class="card-title">{_esc(item["title"])}</h3>
            <p class="prose">{_prose_html(item["summary"])}</p>
{code_block}
            {link_html}
{src_block}
          </div>
        </article>"""
                )
        sections.append(
            f"""    <section id="tips" class="section" aria-labelledby="h-tips">
      <h2 id="h-tips" class="sec-head"><span class="mark" aria-hidden="true">## </span>Tips &amp; Demos</h2>
      <div class="stack-list">
{chr(10).join(tip_cards)}
      </div>
    </section>"""
        )

    if data["coming_soon"]:
        next_ico = _svg_icon(icons.get("Next"), "sico")
        if next_ico and all(not it.get("eta") for it in data["coming_soon"]):
            soon_rows: list[str] = []
            for item in data["coming_soon"]:
                extra_bits: list[str] = []
                if item.get("action_url"):
                    lbl = _esc(item.get("action_label") or "Early access")
                    extra_bits.append(
                        f'<a class="inline-cta" href="{_esc(item["action_url"])}" target="_blank" rel="noopener noreferrer">{lbl} &rarr;</a>'
                    )
                if item.get("sources"):
                    extra_bits.append(
                        ", ".join(
                            f'<a href="{_esc(s["url"])}" target="_blank" rel="noopener noreferrer">{_esc(s["label"])}</a>'
                            for s in item["sources"]
                        )
                    )
                tail = (" " + " &middot; ".join(extra_bits)) if extra_bits else ""
                soon_rows.append(
                    f'            <li><b>{_esc(item["title"])}.</b> {_prose_html(item["summary"])}{tail}</li>'
                )
            sections.append(
                f"""    <section id="coming-soon" class="section" aria-labelledby="h-soon">
      <h2 id="h-soon" class="sec-head"><span class="mark" aria-hidden="true">## </span>Coming Soon</h2>
      <article class="panel">
        <div class="strip">
          <span class="strip-l">{next_ico}<span>Next <span class="strip-sep">//</span> <span class="strip-note">in progress</span></span></span>
        </div>
        <div class="panel-body">
          <ul class="panel-list">
{chr(10).join(soon_rows)}
          </ul>
        </div>
      </article>
    </section>"""
            )
        else:
            soon_cards: list[str] = []
            for item in data["coming_soon"]:
                eta_html = (
                    f'<span class="pill pill-open">&#9675; ETA {_esc(item["eta"])}</span>'
                    if item.get("eta")
                    else '<span class="pill pill-open">&#9675; Preview</span>'
                )
                link_html = ""
                if item.get("action_url"):
                    lbl = _esc(item.get("action_label") or "Early access")
                    link_html = (
                        f'<div class="card-cta"><a class="inline-cta" href="{_esc(item["action_url"])}" '
                        f'target="_blank" rel="noopener noreferrer">{lbl} &rarr;</a></div>'
                    )
                src_block = _render_sources_web(item.get("sources", []))
                soon_cards.append(
                    f"""        <article class="panel card card-soon">
          <div class="panel-body">
            <div class="card-meta">{eta_html}</div>
            <h3 class="card-title">{_esc(item["title"])}</h3>
            <p class="prose">{_prose_html(item["summary"])}</p>
            {link_html}
{src_block}
          </div>
        </article>"""
                )
            sections.append(
                f"""    <section id="coming-soon" class="section" aria-labelledby="h-soon">
      <h2 id="h-soon" class="sec-head"><span class="mark" aria-hidden="true">## </span>Coming Soon</h2>
      <div class="card-grid">
{chr(10).join(soon_cards)}
      </div>
    </section>"""
            )

    intro_html = f'      <p class="lead">{_prose_html(data["intro"])}</p>' if data.get("intro") else ""

    feedback_html = ""
    if data.get("feedback_url"):
        fb_label = _esc(data.get("feedback_label") or "Send feedback or pitch the next issue")
        feedback_html = (
            f'<a class="inline-cta" href="{_esc(data["feedback_url"])}" '
            f'target="_blank" rel="noopener noreferrer">{fb_label} &rarr;</a>'
        )

    hero_heading = _esc(data["title"]) if data.get("title") else pub
    eyebrow_text = (
        f"{pub}{num_bit} // {issue} &middot; {date_human}"
        if data.get("title")
        else f"Issue {issue}{num_bit} // {date_human} ({date_iso})"
    )

    if data.get("outlook_draft_url"):
        outlook_btn_html = (
            f'<a class="btn btn-outlook" href="{_esc(data["outlook_draft_url"])}" '
            'target="_blank" rel="noopener noreferrer" data-outlook-mode="direct">Open in Outlook</a>'
        )
        outlook_toast_html = ""
        outlook_js = ""
    else:
        outlook_btn_html = (
            '<button class="btn btn-outlook" type="button" data-open-outlook '
            'data-outlook-mode="clipboard">Copy for Outlook</button>'
        )
        outlook_toast_html = '\n<div id="outlook-toast" class="toast" aria-hidden="true"></div>'
        outlook_js = r"""
  var toastEl=document.getElementById("outlook-toast");
  var toastTimer=null;
  function showToast(ok,tag,msg,actionUrl,actionLabel){
    if(toastTimer) clearTimeout(toastTimer);
    if(toastEl){
      toastEl.textContent="";
      var span=document.createElement("span");
      span.className="toast-tag";
      span.textContent=tag;
      toastEl.appendChild(span);
      toastEl.appendChild(document.createTextNode(" "+msg));
      if(actionUrl&&actionLabel){
        var link=document.createElement("a");
        link.className="toast-link";
        link.href=actionUrl;
        link.target="_blank";
        link.rel="noopener noreferrer";
        link.textContent=actionLabel;
        toastEl.appendChild(link);
      }
      toastEl.classList.toggle("toast-warn",!ok);
      toastEl.classList.add("is-visible");
      toastEl.setAttribute("aria-hidden","false");
      toastTimer=setTimeout(function(){
        toastEl.classList.remove("is-visible");
        toastEl.setAttribute("aria-hidden","true");
        toastTimer=null;
      },actionUrl?8000:4500);
    }
    announce(msg);
  }
  var isSandboxed=(window.origin==="null");
  function legacyCopyHtml(htmlStr,plainStr,returnFocus){
    var div=document.createElement("div");
    div.style.position="fixed"; div.style.top="-9999px"; div.style.left="-9999px";
    div.style.width="960px"; div.style.opacity="0"; div.style.pointerEvents="none";
    div.textContent=plainStr||" ";
    document.body.appendChild(div);
    var handled=false;
    function onCopy(ev){
      if(ev.clipboardData){
        ev.clipboardData.setData("text/html",htmlStr);
        ev.clipboardData.setData("text/plain",plainStr||"");
        ev.preventDefault();
        handled=true;
      }
    }
    var ok=false;
    document.addEventListener("copy",onCopy,true);
    try{
      var range=document.createRange();
      range.selectNodeContents(div);
      var sel=window.getSelection();
      if(sel){sel.removeAllRanges(); sel.addRange(range);}
      ok=document.execCommand("copy");
      if(sel) sel.removeAllRanges();
    }catch(e){ok=false;}
    finally{
      document.removeEventListener("copy",onCopy,true);
      document.body.removeChild(div);
      if(returnFocus&&returnFocus.focus) returnFocus.focus();
    }
    return Boolean(ok&&handled);
  }
  function copyRichHtml(htmlStr,plainStr,returnFocus,onDone){
    if(isSandboxed){
      onDone(legacyCopyHtml(htmlStr,plainStr,returnFocus));
      return;
    }
    if(navigator.clipboard&&navigator.clipboard.write&&typeof ClipboardItem!=="undefined"){
      try{
        var item=new ClipboardItem({
          "text/html":new Blob([htmlStr],{type:"text/html"}),
          "text/plain":new Blob([plainStr||""],{type:"text/plain"})
        });
        navigator.clipboard.write([item]).then(function(){onDone(true);}).catch(function(){onDone(legacyCopyHtml(htmlStr,plainStr,returnFocus));});
        return;
      }catch(e){}
    }
    onDone(legacyCopyHtml(htmlStr,plainStr,returnFocus));
  }
  var outlookPayload=null;
  var dataNode=document.getElementById("newsletter-data");
  if(dataNode){
    try{
      var parsed=JSON.parse(dataNode.textContent||"{}");
      if(parsed&&parsed.outlook_email) outlookPayload=parsed.outlook_email;
    }catch(e){outlookPayload=null;}
  }
  var outlookSeq=0;
  [].slice.call(document.querySelectorAll("[data-open-outlook]")).forEach(function(btn){
    btn.addEventListener("click",function(){
      if(!outlookPayload||!outlookPayload.html){
        showToast(false,"\u25B2 WARN //","Email payload unavailable");
        return;
      }
      var seq=++outlookSeq;
      var subject=outlookPayload.subject||document.title||"";
      var composeUrl="https://outlook.cloud.microsoft/mail/deeplink/compose?subject="+encodeURIComponent(subject);
      function finish(ok){
        if(seq!==outlookSeq) return;
        if(isSandboxed){
          if(ok){
            showToast(true,"\u2713 OK //","Email HTML copied \u2014 switch to Outlook and press Cmd/Ctrl+V");
          }else{
            showToast(false,"\u25B2 WARN //","Could not copy email HTML \u2014 open .email.html to paste");
          }
          return;
        }
        window.open(composeUrl,"_blank","noopener,noreferrer");
        if(ok){
          showToast(true,"\u2713 OK //","Email HTML copied \u2014 press Cmd/Ctrl+V in Outlook",composeUrl,"Open Outlook \u2192");
        }else{
          showToast(false,"\u25B2 WARN //","Could not copy email HTML \u2014 open .email.html to paste",composeUrl,"Open Outlook \u2192");
        }
      }
      copyRichHtml(outlookPayload.html,outlookPayload.plain||"",btn,finish);
    });
  });"""

    embedded_payload = dict(data)
    embedded_payload["counts"] = counts
    embedded_payload["outlook_email"] = outlook_email
    embedded_json = _safe_json_for_script(embedded_payload)
    scene_fragment_block = ("\n" + assets["fragment_html"] + "\n") if assets.get("fragment_html") else ""

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<base target="_blank">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#EAEAE7">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0D0E0F">
<title>{pub} — {issue}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600&family=JetBrains+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
:root {{
  --mono: "JetBrains Mono", ui-monospace, Menlo, Consolas, monospace;
  --sans: "Inter", system-ui, -apple-system, "Segoe UI", sans-serif;
  --sig-l: {sig_l}; --ink-l: {ink_l}; --on-l: {on_l};
  --sig-d: {sig_d}; --ink-d: {ink_d}; --on-d: {on_d};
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
  --t-instant: 80ms; --t-fast: 150ms; --t-base: 220ms; --t-slow: 360ms; --t-data: 600ms;
  --e-out: cubic-bezier(.2, .8, .2, 1);
  --e-in: cubic-bezier(.4, 0, 1, 1);
  --e-move: cubic-bezier(.6, 0, .2, 1);
  color-scheme: light;
}}
@media (prefers-color-scheme: dark) {{ :root:not([data-theme="light"]) {{ color-scheme: dark; }} }}
:root[data-theme="dark"] {{ color-scheme: dark; }}
:root[data-mode="light"] {{ color-scheme: light; }}
:root[data-mode="dark"] {{ color-scheme: dark; }}

*, *::before, *::after {{ box-sizing: border-box; }}
html {{ scroll-behavior: smooth; }}
body {{
  margin: 0;
  background-color: var(--bg);
  color: var(--fg);
  font: 400 .86rem/1.65 var(--mono);
  -webkit-font-smoothing: antialiased;
}}

a {{ color: var(--signal-ink); text-decoration: underline; text-underline-offset: 3px; }}
a, button {{ touch-action: manipulation; }}
h1, h2, h3 {{ text-wrap: balance; }}
a:focus-visible, button:focus-visible {{ outline: 2px solid var(--signal); outline-offset: 2px; }}
.sr-only {{
  position: absolute; width: 1px; height: 1px; padding: 0; margin: -1px;
  overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0;
}}

.skip-link {{
  position: absolute; left: -9999px; top: 8px; z-index: 100;
  padding: 8px 14px; border-radius: 999px; background: var(--fg); color: var(--bg);
  font: 500 .75rem/1 var(--mono); text-decoration: none;
}}
.skip-link:focus {{ left: 16px; }}

.topbar {{
  position: sticky; top: 0; z-index: 40;
  background: var(--surface); border-bottom: 1px solid var(--line);
}}
.topbar-inner {{
  max-width: 1040px; margin: 0 auto; padding: 10px 20px;
  display: flex; align-items: center; justify-content: space-between; gap: 16px;
}}
.topbar-brand {{
  display: flex; align-items: center; gap: 10px; min-width: 0; flex: none;
  font: 500 .75rem/1.2 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}}
.topbar-title {{
  min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}}
.ico-masthead {{
  width: 16px; height: 16px; flex: none; fill: none; stroke: var(--signal);
  stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round;
}}
.led {{
  width: 8px; height: 8px; border-radius: 999px; background: var(--signal); flex: none;
}}
.topbar-meta {{ color: var(--muted); white-space: nowrap; }}
.topbar-nav {{ display: flex; align-items: center; gap: 6px; flex-wrap: nowrap; min-width: 0; }}
.nav-pill {{
  display: inline-flex; align-items: center; min-height: 28px; padding: 5px 10px; border-radius: 999px; white-space: nowrap;
  border: 1px solid transparent; color: var(--muted); text-decoration: none;
  font: 500 .7rem/1 var(--mono); letter-spacing: .06em; text-transform: uppercase;
  transition: color var(--t-instant) var(--e-out), border-color var(--t-instant) var(--e-out);
}}
.nav-pill:hover {{ color: var(--fg); border-color: var(--line); }}
.topbar-right {{ display: flex; align-items: center; gap: 12px; flex: none; }}

.page {{ max-width: 1040px; margin: 0 auto; padding: 28px 20px 56px; }}

.panel {{
  background: var(--surface); border: 1px dashed var(--line); border-radius: 3px;
  min-width: 0; overflow: hidden;
  animation: rise var(--t-base) var(--e-out) both;
}}
.panel-body {{ padding: 20px; min-width: 0; }}
.hero {{ margin-bottom: 24px; }}
.eyebrow {{
  display: flex; align-items: center; gap: 8px; margin-bottom: 12px; flex-wrap: wrap;
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .1em; text-transform: uppercase; color: var(--muted);
}}
.display-title {{
  margin: 0 0 12px; font: 500 clamp(1.6rem, 3.4vw, 2.4rem)/1.12 var(--mono);
  letter-spacing: -.03em; color: var(--fg); overflow-wrap: break-word;
}}
.mark {{ color: var(--signal); }}
.cursor {{
  display: inline-block; color: var(--signal); margin-left: 4px;
  animation: blink 1s steps(1) infinite;
}}
.lead {{
  margin: 0 0 16px; max-width: 68ch;
  font: 400 1.05rem/1.68 var(--sans); color: var(--muted); overflow-wrap: anywhere;
}}

.notice {{
  --dk: light-dark(#A22B00, #FF9960);
  --dkon: light-dark(#FFFFFF, #111111);
  margin: 0 0 24px; border: 1px solid var(--dk); border-radius: 3px; overflow: hidden;
  background: color-mix(in oklch, var(--dk) 6%, var(--surface));
  animation: rise var(--t-base) var(--e-out) both;
}}
.nstrip {{
  display: flex; align-items: center; gap: 10px; flex-wrap: wrap;
  background: var(--dk); color: var(--dkon);
  font: 700 .74rem/1.2 var(--mono); letter-spacing: .1em; text-transform: uppercase;
  padding: 9px 16px;
}}
.nstrip .nico {{
  width: 18px; height: 18px; flex: none; fill: none; stroke: currentColor;
  stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round;
}}
.nstrip-date {{ margin-left: auto; font-weight: 500; opacity: .88; }}
.nb {{ padding: 16px 18px; min-width: 0; }}
.nlead {{ margin: 0 0 14px; font: 500 1.02rem/1.55 var(--sans); color: var(--fg); overflow-wrap: anywhere; }}
.nfacts {{
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(200px, 100%), 1fr)); gap: 10px;
}}
.nf {{
  display: grid; grid-template-columns: 24px 1fr; column-gap: 10px; row-gap: 2px; align-items: start;
  min-width: 0; background: var(--surface);
  border: 1px dashed color-mix(in oklch, var(--dk) 55%, var(--soft));
  border-radius: 3px; padding: 12px;
}}
.nf .nfico {{
  grid-row: span 2; width: 22px; height: 22px; fill: none; stroke: var(--dk);
  stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round;
}}
.nf b {{
  font: 600 .76rem/1.3 var(--mono); letter-spacing: .06em; text-transform: uppercase;
  color: var(--dk); overflow-wrap: anywhere;
}}
.nf span {{ font: 400 .9rem/1.5 var(--sans); color: var(--muted); overflow-wrap: anywhere; }}
.nact {{ display: flex; flex-wrap: wrap; align-items: center; gap: 10px 16px; margin-top: 16px; }}
.nact span {{ font: 500 .92rem/1.5 var(--sans); color: var(--fg); overflow-wrap: anywhere; }}
.nbtn {{
  display: inline-flex; align-items: center; min-height: 36px; padding: 8px 18px;
  border-radius: 999px; background: var(--dk); color: var(--dkon); text-decoration: none;
  font: 600 .72rem/1 var(--mono); letter-spacing: .1em; text-transform: uppercase;
}}
.notice .sources a {{ color: var(--dk); }}

.stats-row {{
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(165px, 100%), 1fr));
  gap: 12px; padding-top: 18px; border-top: 1px dashed var(--soft);
}}
.stats-grid {{
  display: grid; grid-template-columns: repeat(auto-fit, minmax(min(155px, 100%), 1fr));
  gap: 12px; margin: 0 0 24px;
}}
.stat-tile {{
  min-width: 0; padding: 12px 14px; background: var(--surface);
  border: 1px dashed var(--line); border-radius: 3px;
}}
.hero .stat-tile {{ background: var(--bg); border-color: var(--soft); }}
a.stat-link {{
  display: block; color: inherit; text-decoration: none;
  transition: border-color var(--t-instant) var(--e-out);
}}
a.stat-link:hover {{ border-color: var(--signal); }}
.stat-k {{ display: flex; align-items: center; gap: 6px; }}
.ico {{
  width: 15px; height: 15px; flex: none; fill: none; stroke: currentColor;
  stroke-width: 1.65; stroke-linecap: round; stroke-linejoin: round;
}}
.label {{
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .1em; text-transform: uppercase; color: var(--muted);
}}
.stat-val {{
  margin: 4px 0 2px; font: 500 1.85rem/1.1 var(--mono); letter-spacing: -.03em;
  font-variant-numeric: tabular-nums; color: var(--fg);
}}
.stat-ctx {{ font: 400 .75rem/1.35 var(--mono); color: var(--muted); overflow-wrap: anywhere; }}

.section {{ margin-top: 32px; scroll-margin-top: 72px; }}
.sec-head {{
  margin: 0 0 14px; font: 500 1rem/1.3 var(--mono);
  letter-spacing: .08em; text-transform: uppercase; color: var(--fg);
}}

.strip {{
  display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap;
  padding: 9px 16px; background: var(--fg); color: var(--bg);
  font: 500 .72rem/1.3 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  border-radius: 2px 2px 0 0;
  animation: wipe 180ms var(--e-out) both;
}}
.strip-l {{ display: flex; align-items: center; gap: 9px; min-width: 0; overflow-wrap: anywhere; }}
.sico {{
  width: 18px; height: 18px; flex: none; fill: none; stroke: var(--strip-signal);
  stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round;
}}
.strip-sep {{ opacity: .55; }}
.strip-note {{ color: var(--strip-signal); }}
.strip-meta {{ opacity: .75; white-space: nowrap; }}

.spot-title {{
  margin: 0 0 10px; font: 500 1.3rem/1.3 var(--mono); letter-spacing: -.02em; color: var(--fg);
  overflow-wrap: break-word;
}}
.card-title {{
  margin: 0 0 8px; font: 500 1.02rem/1.35 var(--mono); letter-spacing: -.01em; color: var(--fg);
  overflow-wrap: break-word;
}}
.prose {{
  margin: 0; max-width: 68ch; font: 400 1rem/1.7 var(--sans); color: var(--fg);
  overflow-wrap: anywhere;
}}
.prose-next {{ margin-top: 10px; }}
.prose code, .actions-list code, .panel-list code {{
  padding: 1px 5px; border-radius: 3px; background: var(--sunken);
  font: 400 .84rem/1.4 var(--mono); overflow-wrap: anywhere;
}}

.actions-list {{ margin: 0; padding-left: 1.35em; }}
.actions-list li {{
  margin: 7px 0; font: 400 1rem/1.65 var(--sans); color: var(--fg); overflow-wrap: anywhere;
}}
.panel-list {{ margin: 0; padding-left: 1.25em; }}
.panel-list li {{
  margin: 7px 0; font: 400 .98rem/1.65 var(--sans); color: var(--fg); overflow-wrap: anywhere;
}}

.shot {{ margin: 14px 0 0; }}
.shot img {{
  display: block; width: 100%; max-width: 100%; height: auto;
  border: 1px solid var(--soft); border-radius: 3px;
}}
.shot figcaption {{
  margin-top: 6px; font: 400 .78rem/1.45 var(--mono); color: var(--muted); overflow-wrap: anywhere;
}}
.fig {{ margin-top: 14px; max-width: 100%; overflow: hidden; }}
.sources {{
  margin: 12px 0 0; font: 400 .78rem/1.5 var(--mono); color: var(--muted); overflow-wrap: anywhere;
}}

.data-table-wrap {{ width: 100%; max-width: 100%; overflow-x: auto; }}
.data-table {{
  width: 100%; border-collapse: collapse; font: 400 .86rem/1.5 var(--mono);
}}
.data-table th {{
  font: 500 .7rem/1.3 var(--mono); text-transform: uppercase; letter-spacing: .08em;
  color: var(--muted); text-align: left; padding: 10px 14px; border-bottom: 1px solid var(--line);
}}
.data-table td {{
  padding: 10px 14px; border-bottom: 1px dashed var(--soft); vertical-align: top;
  overflow-wrap: anywhere;
}}
.data-table tbody tr:last-child td {{ border-bottom: 0; }}

.callout {{
  margin-top: 16px; padding: 12px 14px;
  border-left: 3px solid var(--signal); border-radius: 0 3px 3px 0;
  background: color-mix(in srgb, var(--signal) 10%, var(--surface));
  font: 400 .9rem/1.6 var(--sans); color: var(--fg); overflow-wrap: anywhere;
}}
.callout-tag {{
  font: 500 .72rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  color: var(--signal-ink); margin-right: 4px;
}}

.card-meta {{ display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 10px; }}
.card-actions {{
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
  gap: 12px; margin-top: 18px; padding-top: 14px; border-top: 1px dashed var(--soft);
}}
.card-cta {{ margin-top: 14px; }}

.tag-pill {{
  display: inline-flex; align-items: center; padding: 3px 9px; border-radius: 999px;
  border: 1px solid var(--soft); background: var(--bg); color: var(--muted);
  font: 500 .7rem/1.1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}}
.pill {{
  display: inline-flex; align-items: center; gap: 4px; padding: 4px 10px; border-radius: 999px;
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .06em; text-transform: uppercase;
}}
.pill-ok {{
  color: var(--ok); border: 1px solid var(--ok);
  background: color-mix(in srgb, var(--ok) 10%, var(--surface));
}}
.pill-open {{
  color: var(--muted); border: 1px dashed var(--line); background: var(--bg);
}}

.btn {{
  display: inline-flex; align-items: center; gap: 2px; min-height: 36px; padding: 8px 16px;
  border-radius: 999px; text-decoration: none;
  font: 500 .72rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  transition: transform var(--t-instant) var(--e-out), background-color var(--t-instant) var(--e-out), border-color var(--t-instant) var(--e-out), color var(--t-instant) var(--e-out);
}}
.btn:active {{ transform: translateY(1px); }}
.btn-primary {{ background: var(--fg); color: var(--bg); border: 1px solid var(--fg); }}
.btn-primary:hover {{ background: var(--signal); color: var(--on-signal); border-color: var(--signal); }}
.btn-primary:hover .btn-mark {{ color: var(--on-signal); }}
.btn-mark {{ color: var(--strip-signal); }}
.btn-outlook {{
  background: var(--surface); color: var(--fg); border: 1px solid var(--line);
  cursor: pointer; white-space: nowrap; min-height: 36px; padding: 7px 14px;
  font: 500 .7rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}}
.btn-outlook:hover {{ border-color: var(--signal); color: var(--signal-ink); background: var(--bg); }}

.toast {{
  position: fixed;
  right: max(20px, env(safe-area-inset-right, 0px));
  bottom: max(20px, env(safe-area-inset-bottom, 0px));
  z-index: 60;
  max-width: min(460px, calc(100vw - 32px));
  padding: 10px 14px; border-radius: 3px;
  background: var(--surface); color: var(--fg);
  border: 1px solid var(--ok);
  box-shadow: 0 0 0 3px var(--bg);
  font: 500 .74rem/1.45 var(--mono);
  opacity: 0; pointer-events: none; transform: translateY(12px);
  transition: opacity var(--t-fast) var(--e-in), transform var(--t-fast) var(--e-in);
}}
.toast.is-visible {{
  opacity: 1; pointer-events: auto; transform: translateY(0);
  transition: opacity var(--t-base) var(--e-out), transform var(--t-base) var(--e-out);
}}
.toast.toast-warn {{ border-color: var(--warn); }}
.toast-tag {{ color: var(--ok); letter-spacing: .06em; text-transform: uppercase; margin-right: 4px; }}
.toast.toast-warn .toast-tag {{ color: var(--warn); }}
.toast-link {{
  display: inline-block; margin-left: 8px;
  color: var(--signal-ink); text-decoration: underline; text-underline-offset: 3px;
  white-space: nowrap;
}}
.toast-link:hover {{ color: var(--fg); }}

.inline-cta {{
  font: 500 .78rem/1.4 var(--mono); color: var(--signal-ink); text-decoration: underline;
  text-underline-offset: 3px; overflow-wrap: anywhere;
  transition: color var(--t-instant) var(--e-out);
}}
.inline-cta:hover {{ color: var(--fg); text-decoration-thickness: 2px; }}

.card-grid {{
  display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px;
}}
.stack-list {{ display: flex; flex-direction: column; gap: 16px; }}
.card-soon {{ background: var(--bg); }}

.code-panel {{
  margin-top: 14px; border: 1px dashed var(--soft); border-radius: 3px; overflow: hidden; max-width: 100%;
}}
.code-strip {{
  display: flex; align-items: center; justify-content: space-between; gap: 8px;
  padding: 6px 12px; background: var(--fg); color: var(--bg);
  font: 500 .7rem/1.2 var(--mono); letter-spacing: .08em; text-transform: uppercase;
}}
.copy-btn {{
  display: inline-flex; align-items: center; min-height: 28px;
  padding: 4px 10px; border-radius: 999px; border: 1px solid var(--bg);
  background: transparent; color: var(--bg); cursor: pointer;
  font: 500 .7rem/1 var(--mono); letter-spacing: .08em; text-transform: uppercase;
  transition: background-color var(--t-instant) var(--e-out), color var(--t-instant) var(--e-out), border-color var(--t-instant) var(--e-out);
}}
.copy-btn:hover {{ background: var(--bg); color: var(--fg); border-color: var(--bg); }}
.code-strip .copy-btn:focus-visible {{ outline: 2px solid var(--strip-signal); outline-offset: 2px; }}
.code-body {{
  margin: 0; padding: 14px; overflow-x: auto; background: var(--sunken); color: var(--fg);
  font: 400 .8rem/1.6 var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; word-break: break-word;
}}

.footer {{
  margin-top: 40px; padding-top: 18px; border-top: 1px dashed var(--line);
  display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
  font: 400 .78rem/1.5 var(--mono); color: var(--muted); overflow-wrap: anywhere;
}}

@keyframes rise {{ from {{ opacity: 0; transform: translateY(6px); }} }}
@keyframes wipe {{ from {{ clip-path: inset(0 100% 0 0); }} to {{ clip-path: inset(0 0 0 0); }} }}
@keyframes blink {{ 50% {{ opacity: 0; }} }}

.theme-btn {{
  display: grid; place-items: center; width: 36px; height: 36px; padding: 0;
  border-radius: 999px; border: 1px solid var(--line); background: var(--surface);
  color: var(--fg); cursor: pointer; flex: none;
  transition: transform 80ms cubic-bezier(.2, .8, .2, 1), border-color var(--t-instant) var(--e-out), color var(--t-instant) var(--e-out), background-color var(--t-instant) var(--e-out);
}}
.theme-btn:hover {{ border-color: var(--signal); color: var(--signal-ink); background: var(--bg); }}
.theme-btn:active {{ transform: translateY(1px) scale(.96); }}
@media (pointer: coarse) {{
  .theme-btn {{ width: 44px; height: 44px; }}
  .copy-btn, .btn, .nav-pill {{ min-height: 44px; }}
}}
.theme-btn svg {{
  width: 20px; height: 20px; fill: none; stroke: currentColor;
  stroke-width: 1.5; stroke-linecap: round; stroke-linejoin: round; overflow: visible;
}}
.theme-btn .core, .theme-btn .rays line {{
  transform-box: view-box; transform-origin: 12px 12px;
  transition: transform 220ms cubic-bezier(.6, 0, .2, 1), opacity 150ms;
}}
.theme-btn .rays line {{ transition-delay: calc(var(--i) * 18ms + 120ms); }}
.theme-btn .core {{ transition-delay: 120ms; }}
.theme-btn .moon {{
  stroke-dasharray: 1; stroke-dashoffset: 1;
  transition: stroke-dashoffset 220ms cubic-bezier(.4, 0, 1, 1);
}}
.theme-btn[aria-pressed="true"] .core {{ transform: scale(.4); opacity: 0; transition-delay: 0ms; }}
.theme-btn[aria-pressed="true"] .rays line {{ transform: scale(.45); opacity: 0; transition-delay: calc(var(--i) * 18ms); }}
.theme-btn[aria-pressed="true"] .moon {{
  stroke-dashoffset: 0; transition: stroke-dashoffset 360ms cubic-bezier(.6, 0, .2, 1) 140ms;
}}
::view-transition-old(root), ::view-transition-new(root) {{ animation: none; mix-blend-mode: normal; }}
::view-transition-new(root) {{ animation: theme-reveal 360ms cubic-bezier(.6, 0, .2, 1); }}
@keyframes theme-reveal {{
  from {{ clip-path: circle(0 at var(--vx, 100%) var(--vy, 0)); }}
  to {{ clip-path: circle(150vmax at var(--vx, 100%) var(--vy, 0)); }}
}}

@media (max-width: 1100px) {{
  .topbar-nav {{ display: none; }}
}}

@media (max-width: 760px) {{
  .card-grid {{ grid-template-columns: 1fr; }}
}}

@media (max-width: 520px) {{
  .page {{ padding: 18px 12px 44px; }}
  .panel-body, .nb {{ padding: 14px; }}
  .topbar-inner {{ padding: 10px 12px; gap: 8px; }}
  .topbar-meta {{ display: none; }}
  .topbar-right {{ gap: 8px; }}
  .btn-outlook {{ padding: 6px 10px; font-size: .66rem; letter-spacing: .04em; }}
  .data-table th, .data-table td {{ padding: 8px 6px; font-size: .76rem; }}
}}

@media (prefers-reduced-motion: reduce) {{
  html {{ scroll-behavior: auto; }}
  .panel, .notice, .strip, .cursor {{ animation: none !important; }}
  .theme-btn, .theme-btn *, .btn, .copy-btn, .inline-cta, .nav-pill {{ transition: none !important; }}
  .toast {{ transform: none; transition: opacity 100ms linear !important; }}
  ::view-transition-new(root) {{ animation: none; }}
}}

@media (prefers-contrast: more) {{
  :root {{ --muted: var(--fg); --soft: var(--line); }}
  body {{ background-image: none; }}
  .panel, .stat-tile, .code-panel, .pill-open, .footer, .stats-row, .card-actions, .nf {{ border-style: solid; }}
}}

@media print {{
  :root, :root[data-mode="dark"], :root[data-theme="dark"] {{
    color-scheme: light !important;
    --bg: #FFFFFF; --surface: #FFFFFF; --sunken: #F0F0ED;
    --fg: #141414; --muted: #575757; --line: #141414; --soft: #C4C4BF;
  }}
  body {{ background: #FFFFFF; background-image: none; color: #141414; }}
  .topbar, .theme-btn, .copy-btn, .skip-link, .btn-outlook, .toast {{ display: none !important; }}
  .page {{ max-width: 100%; padding: 0; }}
  .panel, .notice {{ break-inside: avoid; animation: none; }}
  .cursor {{ animation: none; }}
  a[href^="http"]::after {{ content: " (" attr(href) ")"; font-size: .72rem; color: #575757; }}
}}
</style>
</head>
<body>
<a class="skip-link" href="#main" target="_self">Skip to content</a>
<header class="topbar">
  <div class="topbar-inner">
    <div class="topbar-brand">
      {masthead_svg or '<span class="led" aria-hidden="true"></span>'}
      <span class="topbar-title">{pub}</span>
      <span class="topbar-meta">// {issue}</span>
    </div>
    <nav class="topbar-nav" aria-label="Sections">
      {"".join(nav_links)}
    </nav>
    <div class="topbar-right">
      {outlook_btn_html}
      <button class="theme-btn" type="button" data-theme-toggle aria-pressed="false" aria-label="Switch to dark theme"><svg viewBox="0 0 24 24" aria-hidden="true"><circle class="core" cx="12" cy="12" r="4"/><g class="rays"><line style="--i:0" x1="12" y1="2" x2="12" y2="4"/><line style="--i:1" x1="17.66" y1="6.34" x2="19.07" y2="4.93"/><line style="--i:2" x1="20" y1="12" x2="22" y2="12"/><line style="--i:3" x1="17.66" y1="17.66" x2="19.07" y2="19.07"/><line style="--i:4" x1="12" y1="20" x2="12" y2="22"/><line style="--i:5" x1="4.93" y1="19.07" x2="6.34" y2="17.66"/><line style="--i:6" x1="2" y1="12" x2="4" y2="12"/><line style="--i:7" x1="4.93" y1="4.93" x2="6.34" y2="6.34"/></g><path class="moon" pathLength="1" d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg></button>
    </div>
  </div>
</header>

<main id="main" class="page">
  <section class="panel hero">
    <div class="panel-body">
      <div class="eyebrow"><span class="led" aria-hidden="true"></span><span>{eyebrow_text}</span></div>
      <h1 class="display-title"><span class="mark" aria-hidden="true">&gt; </span>{hero_heading}<span class="cursor" aria-hidden="true">&#9608;</span></h1>
{intro_html}
{legacy_stats_block}
    </div>
  </section>

{chr(10).join(sections)}

  <footer class="footer">
    <span>{pub} // {issue} &middot; {date_iso}</span>
    <span>{feedback_html}</span>
  </footer>
</main>
<div id="copy-status" class="sr-only" role="status" aria-live="polite" aria-atomic="true"></div>{outlook_toast_html}

<script id="newsletter-data" type="application/json">
{embedded_json}
</script>
<script>
(function(){{
  var root=document.documentElement, KEY="ops-theme", mq=window.matchMedia("(prefers-color-scheme: dark)");
  var btns=[].slice.call(document.querySelectorAll("[data-theme-toggle]"));
  function sys(){{var t=root.getAttribute("data-theme"); return t?t==="dark":mq.matches;}}
  function isDark(){{var m=root.getAttribute("data-mode"); return m?m==="dark":sys();}}
  function paint(){{var d=isDark(); btns.forEach(function(b){{b.setAttribute("aria-pressed",String(d)); b.setAttribute("aria-label",d?"Switch to light theme":"Switch to dark theme"); b.title=b.getAttribute("aria-label");}});}}
  function set(dark){{
    if(dark===sys()){{root.removeAttribute("data-mode"); try{{localStorage.removeItem(KEY);}}catch(e){{}}}}
    else{{root.setAttribute("data-mode",dark?"dark":"light"); try{{localStorage.setItem(KEY,dark?"dark":"light");}}catch(e){{}}}}
    paint();
  }}
  try{{var saved=localStorage.getItem(KEY); if(saved==="dark"||saved==="light") root.setAttribute("data-mode",saved);}}catch(e){{}}
  paint();
  btns.forEach(function(b){{b.addEventListener("click",function(){{
    var next=!isDark(), r=b.getBoundingClientRect();
    var still=root.getAttribute("data-motion")==="off"||window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if(!document.startViewTransition||still){{set(next); return;}}
    root.style.setProperty("--vx",(r.left+r.width/2)+"px"); root.style.setProperty("--vy",(r.top+r.height/2)+"px");
    document.startViewTransition(function(){{set(next);}});
  }});}});
  if(mq.addEventListener) mq.addEventListener("change",paint);
  new MutationObserver(paint).observe(root,{{attributes:true,attributeFilter:["data-theme","data-mode"]}});

  var copyStatus=document.getElementById("copy-status");
  function announce(msg){{
    if(!copyStatus) return;
    copyStatus.textContent="";
    setTimeout(function(){{copyStatus.textContent=msg;}},10);
  }}
  function legacyCopy(text,returnFocus){{
    var ta=document.createElement("textarea");
    ta.value=text;
    ta.setAttribute("readonly","");
    ta.style.position="fixed"; ta.style.top="-9999px"; ta.style.left="-9999px";
    document.body.appendChild(ta);
    ta.focus(); ta.select();
    var ok=false;
    try{{ok=document.execCommand("copy");}}catch(e){{ok=false;}}
    document.body.removeChild(ta);
    if(returnFocus&&returnFocus.focus) returnFocus.focus();
    return ok;
  }}
  [].slice.call(document.querySelectorAll("[data-copy-target]")).forEach(function(btn){{
    var timer=null;
    function finish(ok){{
      if(timer) clearTimeout(timer);
      btn.textContent=ok?"Copied":"Copy failed";
      announce(ok?"Snippet copied to clipboard":"Copy failed");
      timer=setTimeout(function(){{btn.textContent="Copy"; timer=null;}},1400);
    }}
    btn.addEventListener("click",function(){{
      var el=document.getElementById(btn.getAttribute("data-copy-target"));
      if(!el) return;
      var text=el.textContent||"";
      if(navigator.clipboard&&navigator.clipboard.writeText){{
        navigator.clipboard.writeText(text).then(function(){{finish(true);}}).catch(function(){{finish(legacyCopy(text,btn));}});
      }}else{{
        finish(legacyCopy(text,btn));
      }}
    }});
  }});{outlook_js}
}})();
</script>{scene_fragment_block}</body>
</html>
"""


def _image_width(path: Path) -> int | None:
    try:
        head = path.read_bytes()
    except OSError:
        return None
    if len(head) >= 24 and head[:8] == b"\x89PNG\r\n\x1a\n":
        return int.from_bytes(head[16:20], "big")
    if len(head) >= 10 and head[:6] in (b"GIF87a", b"GIF89a"):
        return int.from_bytes(head[6:8], "little")
    if len(head) >= 4 and head[:2] == b"\xff\xd8":
        i = 2
        n = len(head)
        while i + 4 <= n:
            if head[i] != 0xFF:
                break
            while i < n and head[i] == 0xFF:
                i += 1
            if i >= n:
                break
            marker = head[i]
            i += 1
            if marker in (0xD8, 0xD9, 0x01) or 0xD0 <= marker <= 0xD7:
                continue
            if i + 2 > n:
                break
            seg_len = int.from_bytes(head[i : i + 2], "big")
            if seg_len < 2 or i + seg_len > n:
                break
            if marker in (0xC0, 0xC1, 0xC2, 0xC3, 0xC5, 0xC6, 0xC7, 0xC9, 0xCA, 0xCB, 0xCD, 0xCE, 0xCF):
                if seg_len >= 7:
                    return int.from_bytes(head[i + 5 : i + 7], "big")
                break
            i += seg_len
    return None


def _email_chip(
    text_html: str,
    border_color: str,
    text_color: str,
    cls: str,
    mono: str,
    margin: str,
) -> str:
    return (
        f'<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:{margin};">'
        f'<tr><td class="{cls}" style="border:1px solid {border_color};padding:2px 8px;'
        f'font-family:{mono};font-size:12px;line-height:16px;font-weight:700;'
        f'letter-spacing:0.6px;text-transform:uppercase;color:{text_color};">'
        f"{text_html}</td></tr></table>"
    )


def _render_email_parts(
    data: dict,
    palette: dict[str, dict[str, str]],
    counts: dict[str, int],
    assets: dict,
    icons_dir: Path | None = None,
    use_cid: bool = False,
) -> tuple[str, str, list[dict[str, str]], list[tuple[str, Path, str]]]:
    sig_l, ink_l = palette["light"]["signal"], palette["light"]["ink"]
    sig_d, ink_d = palette["dark"]["signal"], palette["dark"]["ink"]

    mono = "Consolas,Menlo,'Courier New',monospace"
    sans = "'Segoe UI',-apple-system,BlinkMacSystemFont,Roboto,Helvetica,Arial,sans-serif"
    inline_code_style = (
        f"font-family:{mono};font-size:14px;background-color:#F0F0ED;"
        "color:#141414;padding:1px 4px;border:1px solid #C4C4BF;"
    )
    link_style = f"color:{ink_l};text-decoration:underline;"

    glyphs = _load_glyphs()
    icons_map: dict[str, str] = data.get("icons") or {}
    media_paths: dict[str, Path] = assets["media"]
    scene_pngs: dict[str, Path] = assets["scene_pngs"]

    manifest_seen: set[str] = set()
    manifest_items: list[dict[str, str]] = []
    cid_by_path: dict[Path, str] = {}
    cid_attachments: list[tuple[str, Path, str]] = []

    def img_src(path: Path) -> str:
        resolved = path.resolve()
        if not use_cid:
            return _data_uri(resolved)
        cid = cid_by_path.get(resolved)
        if cid is None:
            cid = make_msgid(domain="newsletter.local")[1:-1]
            cid_by_path[resolved] = cid
            cid_attachments.append((cid, resolved, IMAGE_MIME[resolved.suffix.lower()]))
        return f"cid:{cid}"

    def email_icon(glyph: str | None, color: str, size: int = 16, v_align: str = "-3px") -> str:
        if not glyph or glyph not in glyphs:
            return ""
        col = color.upper()
        fname = f"{glyph}-{col.lstrip('#').lower()}.png"
        if fname not in manifest_seen:
            manifest_seen.add(fname)
            manifest_items.append({"glyph": glyph, "color": col, "file": fname})
        if icons_dir is None:
            return ""
        icon_file = icons_dir / fname
        if not icon_file.is_file():
            return ""
        return (
            f'<img src="{img_src(icon_file)}" width="{size}" height="{size}" alt="" '
            f'style="display:inline-block;width:{size}px;height:{size}px;vertical-align:{v_align};'
            f'margin-right:7px;border:0;">'
        )

    def email_img(path: Path, alt: str, caption: str | None = None, link_url: str | None = None) -> str:
        nat_w = _image_width(path)
        max_w = min(nat_w, 900) if nat_w and nat_w > 0 else 900
        tag = (
            f'<img src="{img_src(path)}" alt="{_esc(alt)}" width="100%" '
            f'style="display:block;width:100%;max-width:{max_w}px;height:auto;border:1px solid #C4C4BF;margin-top:12px;">'
        )
        if link_url:
            tag = f'<a href="{_esc(link_url)}" target="_blank" rel="noopener">{tag}</a>'
        cap = (
            f'<p class="nl-tm" style="margin:6px 0 0 0;font-family:{mono};font-size:13px;line-height:19px;color:#575757;">'
            f"{_esc(caption)}</p>"
            if caption
            else ""
        )
        return tag + cap

    def email_sources(sources: list[dict[str, str]], color: str = "") -> str:
        if not sources:
            return ""
        clr = color or ink_l
        links = ", ".join(
            f'<a href="{_esc(s["url"])}" class="nl-link" target="_blank" rel="noopener" '
            f'style="color:{clr};text-decoration:underline;">{_esc(s["label"])}</a>'
            for s in sources
        )
        return (
            f'<p class="nl-tm" style="margin:10px 0 0 0;font-family:{mono};font-size:13px;line-height:19px;color:#575757;">'
            f"Source: {links}</p>"
        )

    def prose(text: str, link_base_url: str | None = None) -> str:
        return _prose_html(
            text,
            code_style=inline_code_style,
            code_class="nl-sunken",
            link_base_url=link_base_url,
            link_style=link_style,
            link_class="nl-link",
            link_target=True,
        )

    pub = _esc(data["publication"])
    issue = _esc(data["issue"])
    issue_upper = _esc(data["issue"].upper())
    num_bit = f" &middot; #{_esc(data['number'])}" if data.get("number") is not None else ""
    date_iso = _esc(data["date"])
    date_human_upper = _esc((data.get("date_human") or _format_date(data["date"])).upper())
    preview = _esc(data["preview"])

    style_block = (
        "<style>"
        ":root{color-scheme:light dark;supported-color-schemes:light dark;}"
        f"table,td,p,h1,h2,h3,a,span,strong,li,th{{font-family:{sans};}}"
        "@media only screen and (max-width:600px){"
        '[class~="nl-card"],.nl-card{width:100% !important;}'
        '[class~="nl-stack"],.nl-stack{display:block !important;width:100% !important;}'
        "}"
        "@media (prefers-color-scheme: dark){"
        '[class~="nl-page"]{background-color:transparent !important;background-image:none !important;}'
        '[class~="nl-card"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        '[class~="nl-head"]{background-color:#050505 !important;background-image:none !important;border-top-color:'
        + sig_d
        + " !important;border-bottom-color:#454A52 !important;}"
        '[class~="nl-strip"]{background-color:#050505 !important;background-image:none !important;color:#E3E5E8 !important;border-bottom:1px solid #454A52 !important;}'
        '[class~="nl-strip-sig"]{color:'
        + sig_d
        + " !important;}"
        '[class~="nl-panel"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        '[class~="nl-sunken"]{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;color:#E3E5E8 !important;}'
        '[class~="nl-notice"]{background-color:#050505 !important;background-image:none !important;border-color:#FF9960 !important;}'
        '[class~="nl-notice-strip"]{background-color:#050505 !important;background-image:none !important;color:#FF9960 !important;border-bottom:1px solid #FF9960 !important;}'
        '[class~="nl-tp"]{color:#E3E5E8 !important;}'
        '[class~="nl-tm"]{color:#8D939B !important;}'
        '[class~="nl-sig"]{color:'
        + sig_d
        + " !important;}"
        '[class~="nl-link"]{color:'
        + ink_d
        + " !important;}"
        '[class~="nl-ok"]{color:#3FB950 !important;border-color:#3FB950 !important;}'
        '[class~="nl-callout"]{background-color:#050505 !important;background-image:none !important;border-left-color:'
        + sig_d
        + " !important;}"
        '[class~="nl-bar"]{background-color:#050505 !important;background-image:none !important;border-bottom-color:#454A52 !important;}'
        '[class~="nl-btn"]{background-color:#050505 !important;background-image:none !important;border:1px solid '
        + sig_d
        + " !important;}"
        '[class~="nl-btn-a"]{color:#E3E5E8 !important;}'
        '[class~="nl-btn-mark"]{color:'
        + sig_d
        + " !important;}"
        '[class~="nl-rule"]{border-color:#2A2D32 !important;}'
        "}"
        '[data-ogsb] .nl-page{background-color:transparent !important;background-image:none !important;}'
        '[data-ogsb] .nl-card{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        '[data-ogsb] .nl-head{background-color:#050505 !important;background-image:none !important;border-top-color:'
        + sig_d
        + " !important;border-bottom-color:#454A52 !important;}"
        '[data-ogsb] .nl-strip{background-color:#050505 !important;background-image:none !important;color:#E3E5E8 !important;border-bottom:1px solid #454A52 !important;}'
        '[data-ogsb] .nl-strip-sig{color:'
        + sig_d
        + " !important;}"
        '[data-ogsb] .nl-panel{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;}'
        '[data-ogsb] .nl-sunken{background-color:#050505 !important;background-image:none !important;border-color:#454A52 !important;color:#E3E5E8 !important;}'
        '[data-ogsb] .nl-notice{background-color:#050505 !important;background-image:none !important;border-color:#FF9960 !important;}'
        '[data-ogsb] .nl-notice-strip{background-color:#050505 !important;background-image:none !important;color:#FF9960 !important;border-bottom:1px solid #FF9960 !important;}'
        '[data-ogsb] .nl-callout{background-color:#050505 !important;background-image:none !important;border-left-color:'
        + sig_d
        + " !important;}"
        '[data-ogsb] .nl-bar{background-color:#050505 !important;background-image:none !important;border-bottom-color:#454A52 !important;}'
        '[data-ogsb] .nl-btn{background-color:#050505 !important;background-image:none !important;border:1px solid '
        + sig_d
        + " !important;}"
        '[data-ogsb] .nl-btn-a{color:#E3E5E8 !important;}'
        '[data-ogsb] .nl-btn-mark{color:'
        + sig_d
        + " !important;}"
        '[data-ogsb] .nl-tp{color:#E3E5E8 !important;}'
        '[data-ogsb] .nl-tm{color:#8D939B !important;}'
        '[data-ogsb] .nl-sig{color:'
        + sig_d
        + " !important;}"
        '[data-ogsb] .nl-link{color:'
        + ink_d
        + " !important;}"
        '[data-ogsb] .nl-ok{color:#3FB950 !important;border-color:#3FB950 !important;}'
        '[data-ogsb] .nl-rule{border-color:#2A2D32 !important;}'
        "</style>"
    )

    rows: list[str] = []

    heading_main = _esc(data["title"]) if data.get("title") else pub
    eyebrow_left = (
        f'{pub.upper()}{num_bit} &middot; {issue_upper} &middot; {date_human_upper}'
        if data.get("title")
        else f'<span class="nl-sig" style="color:{sig_l};">&#9679;</span> ISSUE {issue_upper}{num_bit} &middot; {date_human_upper}'
    )
    rows.append(
        '<tr><td bgcolor="#F5F5F2" class="nl-head" '
        f'style="background-color:#F5F5F2;border-top:3px solid {sig_l};border-bottom:1px solid #141414;padding:22px 24px;">'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
        f'<td class="nl-tm" valign="bottom" style="font-family:{mono};font-size:12px;line-height:17px;letter-spacing:1px;text-transform:uppercase;color:#575757;">'
        f"{eyebrow_left}"
        "</td>"
        f'<td class="nl-tm" valign="bottom" align="right" style="font-family:{mono};font-size:12px;line-height:17px;color:#575757;">{date_iso}</td>'
        "</tr></table>"
        f'<h1 class="nl-tp" style="margin:8px 0 0 0;font-family:{mono};font-size:24px;line-height:30px;font-weight:700;color:#141414;">'
        f'<span class="nl-sig" style="color:{sig_l};">&gt; </span>{heading_main}'
        "</h1>"
        "</td></tr>"
    )

    if data.get("artifact_url"):
        art_url = _esc(data["artifact_url"])
        rows.append(
            '<tr><td bgcolor="#F5F5F2" class="nl-bar" '
            'style="background-color:#F5F5F2;border-bottom:1px dashed #141414;padding:10px 24px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
            f'<td class="nl-tm nl-stack" style="font-family:{mono};font-size:13px;line-height:19px;letter-spacing:0.6px;text-transform:uppercase;color:#575757;">'
            "WEB EDITION // INTERACTIVE OPS CONSOLE"
            "</td>"
            '<td align="right" class="nl-stack">'
            f'<a href="{art_url}" class="nl-link" target="_blank" rel="noopener" '
            f'style="font-family:{mono};font-size:13px;line-height:19px;font-weight:700;color:{ink_l};text-decoration:underline;">'
            "Read full web edition &rarr;</a>"
            "</td>"
            "</tr></table>"
            "</td></tr>"
        )

    summary_parts = [
        f"{counts['headline']} SPOTLIGHT" if counts["headline"] else None,
        f"{counts['shipped']} SHIPPED" if counts["shipped"] else None,
        f"{counts['tips']} {'TIP' if counts['tips'] == 1 else 'TIPS'}" if counts["tips"] else None,
        f"{counts['coming_soon']} COMING SOON" if counts["coming_soon"] else None,
    ]
    summary_line = " &middot; ".join(p for p in summary_parts if p)

    intro_parts = []
    if data.get("intro"):
        intro_parts.append(
            f'<p class="nl-tp" style="margin:0 0 10px 0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">'
            f'{prose(data["intro"])}</p>'
        )
    if summary_line:
        intro_parts.append(
            f'<p class="nl-tm" style="margin:0;font-family:{mono};font-size:12px;line-height:17px;'
            f'letter-spacing:0.8px;text-transform:uppercase;color:#575757;">IN THIS ISSUE // {summary_line}</p>'
        )
    if intro_parts:
        rows.append(
            '<tr><td class="nl-rule" style="padding:18px 24px 16px 24px;border-bottom:1px dashed #C4C4BF;">'
            + "".join(intro_parts)
            + "</td></tr>"
        )

    # 1. Notice
    if data.get("notice"):
        nt = data["notice"]
        n_date = f' <span style="color:#F5C9B8;">// {_esc(nt["date"])}</span>' if nt.get("date") else ""
        facts_block = ""
        if nt.get("facts"):
            w_pct = max(1, 100 // len(nt["facts"]))
            fcells = "".join(
                f'<td width="{w_pct}%" valign="top" bgcolor="#FFFFFE" class="nl-panel nl-stack" '
                'style="background-color:#FFFFFE;border:1px dashed #D8A08A;padding:10px 12px;">'
                f'{email_icon(f.get("icon"), "#A22B00", size=18, v_align="-4px")}'
                f'<span style="font-family:{mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#A22B00;">{_esc(f["title"])}</span><br>'
                f'<span class="nl-tm" style="font-family:{sans};font-size:14px;line-height:21px;color:#575757;">{prose(f["text"])}</span>'
                "</td>"
                for f in nt["facts"]
            )
            facts_block = (
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="6" border="0" style="margin:0 -6px 10px -6px;">'
                f"<tr>{fcells}</tr></table>"
            )
        n_btn = ""
        if nt.get("action_url"):
            lbl = _esc(nt.get("action_label") or "Learn more")
            n_btn = (
                '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 8px 0;"><tr>'
                '<td bgcolor="#A22B00" class="nl-btn" style="background-color:#A22B00;border:1px solid #A22B00;padding:8px 16px;">'
                f'<a href="{_esc(nt["action_url"])}" class="nl-btn-a" target="_blank" rel="noopener" '
                f'style="font-family:{mono};font-size:13px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#FFFFFE;text-decoration:none;">'
                f"{lbl} &rarr;</a></td></tr></table>"
            )
        n_ask = (
            f'<p class="nl-tp" style="margin:0 0 6px 0;font-family:{sans};font-size:16px;line-height:24px;font-weight:700;color:#141414;">{prose(nt["ask"])}</p>'
            if nt.get("ask")
            else ""
        )
        n_src = email_sources(nt.get("sources", []), color="#A22B00")
        rows.append(
            '<tr><td style="padding:18px 24px 0 24px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FBF1EC" class="nl-notice" '
            'style="background-color:#FBF1EC;border:1px solid #A22B00;">'
            f'<tr><td bgcolor="#A22B00" class="nl-notice-strip" style="background-color:#A22B00;padding:9px 16px;font-family:{mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#FFFFFE;">'
            f'{_esc(nt["kind"])}{n_date}</td></tr>'
            '<tr><td style="padding:14px 16px;">'
            f'<p class="nl-tp" style="margin:0 0 12px 0;font-family:{sans};font-size:16px;line-height:24px;font-weight:700;color:#141414;">{prose(nt["lead"])}</p>'
            f"{facts_block}{n_btn}{n_ask}{n_src}"
            "</td></tr></table></td></tr>"
        )

    # 2. Stats
    if data.get("stats"):
        stat_list = data["stats"]
        per_row = 3 if len(stat_list) >= 3 else len(stat_list)
        col_w = max(1, 100 // per_row)
        stat_trs: list[str] = []
        for idx in range(0, len(stat_list), per_row):
            chunk = stat_list[idx : idx + per_row]
            tds: list[str] = []
            for st in chunk:
                s_ico = email_icon(st.get("icon"), "#575757", size=14, v_align="-2px")
                tds.append(
                    f'<td width="{col_w}%" valign="top" class="nl-stack" style="width:{col_w}%;padding:0 4px 8px 4px;">'
                    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F5F2" class="nl-panel" '
                    'style="background-color:#F5F5F2;border:1px dashed #141414;"><tr><td style="padding:10px 12px;">'
                    f'<p class="nl-tm" style="margin:0;font-family:{mono};font-size:11px;line-height:15px;letter-spacing:0.8px;text-transform:uppercase;color:#575757;">{s_ico}{_esc(st["unit"])}</p>'
                    f'<p style="margin:4px 0 2px 0;font-family:{mono};font-size:22px;line-height:26px;font-weight:700;">'
                    f'<a href="{_esc(st["url"])}" class="nl-tp" target="_blank" rel="noopener" style="color:#141414;text-decoration:none;">{_esc(st["value"])}</a></p>'
                    f'<p class="nl-tm" style="margin:0;font-family:{mono};font-size:12px;line-height:16px;color:#575757;">{_esc(st["caption"])}</p>'
                    "</td></tr></table></td>"
                )
            stat_trs.append(f"<tr>{''.join(tds)}</tr>")
        rows.append(
            '<tr><td style="padding:16px 20px 0 20px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">'
            + "".join(stat_trs)
            + "</table></td></tr>"
        )
    else:
        stat_defs = [
            ("SPOTLIGHT", counts["headline"], "featured release"),
            ("SHIPPED", counts["shipped"], "ready to use"),
            ("TIPS & DEMOS", counts["tips"], "workflows & snippets"),
            ("COMING SOON", counts["coming_soon"], "early previews"),
        ]
        stat_cells = [
            '<td width="25%" valign="top" class="nl-stack" style="width:25%;padding:0 4px 8px 4px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F5F2" class="nl-panel" '
            'style="background-color:#F5F5F2;border:1px dashed #C4C4BF;"><tr><td style="padding:10px 12px;">'
            f'<p class="nl-tm" style="margin:0;font-family:{mono};font-size:11px;line-height:15px;letter-spacing:0.8px;text-transform:uppercase;color:#575757;">{_esc(label)}</p>'
            f'<p class="nl-tp" style="margin:4px 0 2px 0;font-family:{mono};font-size:24px;line-height:28px;font-weight:700;color:#141414;">{val}</p>'
            f'<p class="nl-tm" style="margin:0;font-family:{mono};font-size:12px;line-height:16px;color:#575757;">{_esc(sublabel)}</p>'
            "</td></tr></table></td>"
            for label, val, sublabel in stat_defs
            if val > 0
        ]
        if stat_cells:
            rows.append(
                '<tr><td style="padding:16px 20px 0 20px;">'
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>'
                + "".join(stat_cells)
                + "</tr></table></td></tr>"
            )

    # 3. Actions ("Do this today")
    if data.get("actions"):
        n_act = len(data["actions"])
        cnt_lbl = f"{n_act} {'CHANGE' if n_act == 1 else 'CHANGES'}"
        act_lis: list[str] = []
        for act in data["actions"]:
            origin = _origin_of(act.get("action_url"))
            link_bit = ""
            if act.get("action_url"):
                lbl = _esc(act.get("action_label") or "Open")
                link_bit = (
                    f' <a href="{_esc(act["action_url"])}" class="nl-link" target="_blank" rel="noopener" '
                    f'style="color:{ink_l};font-weight:700;text-decoration:underline;">{lbl} &rarr;</a>'
                )
            act_lis.append(
                f'<li class="nl-tp" style="margin:0 0 8px 0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">'
                f'<strong>{_esc(act["title"])}</strong> {prose(act["text"], link_base_url=origin)}{link_bit}</li>'
            )
        rows.append(
            '<tr><td style="padding:18px 24px 0 24px;">'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" style="background-color:#FFFFFE;border:1px dashed #141414;">'
            f'<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:{mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">'
            f'DO THIS TODAY // <span class="nl-strip-sig" style="color:{ink_l};">{cnt_lbl}</span></td></tr>'
            '<tr><td style="padding:14px 16px;">'
            f'<ol style="margin:0;padding-left:20px;">{"".join(act_lis)}</ol>'
            "</td></tr></table></td></tr>"
        )

    # 4. Headline (Spotlight)
    if data["headline"]:
        hl = data["headline"]
        tag = _esc((hl["tag"] or "Featured").upper())
        hl_origin = _origin_of(hl.get("action_url"))
        paras = [
            f'<p class="nl-tp" style="margin:0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">{prose(hl["summary"], link_base_url=hl_origin)}</p>'
        ]
        for para in hl.get("body", []):
            paras.append(
                f'<p class="nl-tp" style="margin:10px 0 0 0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">{prose(para, link_base_url=hl_origin)}</p>'
            )
        why_html = ""
        if hl.get("why_it_matters"):
            why_html = (
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:12px 0 0 0;">'
                f'<tr><td bgcolor="#F5F5F2" class="nl-callout nl-tp" style="background-color:#F5F5F2;border-left:3px solid {sig_l};padding:10px 12px;font-family:{sans};font-size:15px;line-height:23px;color:#141414;">'
                f'<span class="nl-link" style="font-family:{mono};font-size:12px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:{ink_l};">WHY IT MATTERS // </span>'
                f'{prose(hl["why_it_matters"])}'
                "</td></tr></table>"
            )
        proof_html = ""
        if hl.get("proof"):
            proof_html = _email_chip(
                f'&#10003; {_esc(hl["proof"].upper())}',
                "#1A7F37",
                "#1A7F37",
                "nl-ok",
                mono,
                "12px 0 0 0",
            )
        btn_html = ""
        if hl.get("action_url"):
            lbl = _esc((hl.get("action_label") or "Try it").upper())
            btn_html = (
                '<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:14px 0 0 0;"><tr>'
                f'<td bgcolor="#F5F5F2" class="nl-btn" style="background-color:#F5F5F2;border:2px solid {sig_l};padding:9px 16px;">'
                f'<a href="{_esc(hl["action_url"])}" class="nl-btn-a" target="_blank" rel="noopener" '
                f'style="font-family:{mono};font-size:13px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:{ink_l};text-decoration:none;">'
                f'<span class="nl-btn-mark" style="color:{sig_l};">$ </span>{lbl}</a>'
                "</td></tr></table>"
            )
        scene_img = ""
        if hl.get("scene") and hl["scene"] in scene_pngs:
            scene_img = email_img(
                scene_pngs[hl["scene"]],
                alt=f"Diagram: {hl['title']}",
                link_url=hl.get("action_url"),
            )
        media_html = "".join(
            email_img(media_paths[m["src"]], m["alt"], m.get("caption"), link_url=hl.get("action_url"))
            for m in hl.get("media", [])
        )
        src_html = email_sources(hl.get("sources", []))
        rows.append(
            '<tr><td style="padding:22px 24px 0 24px;">'
            f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
            f'<span class="nl-sig" style="color:{sig_l};">## </span>SPOTLIGHT</h2>'
            '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" style="background-color:#FFFFFE;border:1px dashed #141414;">'
            f'<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:{mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">'
            f'SPOTLIGHT // <span class="nl-strip-sig" style="color:{ink_l};">{tag}</span></td></tr>'
            '<tr><td style="padding:16px;">'
            f'<h3 class="nl-tp" style="margin:0 0 8px 0;font-family:{mono};font-size:19px;line-height:25px;font-weight:700;color:#141414;">{_esc(hl["title"])}</h3>'
            + "".join(paras)
            + f"{why_html}{proof_html}{btn_html}{scene_img}{media_html}{src_html}"
            "</td></tr></table>"
            "</td></tr>"
        )

    # 5. Shipped
    if data["shipped"]:
        shipped_cards: list[str] = []
        for item in data["shipped"]:
            origin = _origin_of(item.get("action_url"))
            use_strip = bool(icons_map.get(item["title"]) or item.get("body") or item.get("media") or item.get("scene"))
            tag_line = ""
            if item.get("tag") and not use_strip:
                tag_line = _email_chip(
                    _esc(item["tag"].upper()),
                    "#C4C4BF",
                    "#575757",
                    "nl-tm",
                    mono,
                    "0 0 8px 0",
                )
            proof_line = ""
            if item.get("proof"):
                proof_line = _email_chip(
                    f'&#10003; {_esc(item["proof"].upper())}',
                    "#1A7F37",
                    "#1A7F37",
                    "nl-ok",
                    mono,
                    "8px 0 0 0",
                )
            cta_line = ""
            if item.get("action_url"):
                lbl = _esc(item.get("action_label") or "Learn more")
                cta_line = (
                    f'<p style="margin:10px 0 0 0;font-family:{mono};font-size:13px;line-height:19px;">'
                    f'<a href="{_esc(item["action_url"])}" class="nl-link" target="_blank" rel="noopener" '
                    f'style="color:{ink_l};font-weight:700;text-decoration:underline;">{lbl} &rarr;</a></p>'
                )
            paras = [
                f'<p class="nl-tp" style="margin:0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">{prose(item["summary"], link_base_url=origin)}</p>'
            ]
            for para in item.get("body", []):
                paras.append(
                    f'<p class="nl-tp" style="margin:10px 0 0 0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">{prose(para, link_base_url=origin)}</p>'
                )
            scene_img = ""
            if item.get("scene") and item["scene"] in scene_pngs:
                scene_img = email_img(
                    scene_pngs[item["scene"]],
                    alt=f"Diagram: {item['title']}",
                    link_url=item.get("action_url"),
                )
            media_html = "".join(
                email_img(media_paths[m["src"]], m["alt"], m.get("caption"), link_url=item.get("action_url"))
                for m in item.get("media", [])
            )
            src_html = email_sources(item.get("sources", []))

            if use_strip:
                tag_span = (
                    f' // <span class="nl-strip-sig" style="color:{ink_l};">{_esc(item["tag"].upper())}</span>'
                    if item.get("tag")
                    else ""
                )
                shipped_cards.append(
                    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" '
                    'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 12px 0;">'
                    f'<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:{mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">'
                    f'{_esc(item["title"])}{tag_span}</td></tr>'
                    '<tr><td style="padding:14px 16px;">'
                    + "".join(paras)
                    + f"{proof_line}{cta_line}{scene_img}{media_html}{src_html}"
                    "</td></tr></table>"
                )
            else:
                shipped_cards.append(
                    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" '
                    'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 10px 0;"><tr><td style="padding:14px 16px;">'
                    f"{tag_line}"
                    f'<h3 class="nl-tp" style="margin:0 0 6px 0;font-family:{mono};font-size:16px;line-height:22px;font-weight:700;color:#141414;">{_esc(item["title"])}</h3>'
                    + "".join(paras)
                    + f"{proof_line}{cta_line}{src_html}"
                    "</td></tr></table>"
                )
        rows.append(
            '<tr><td style="padding:22px 24px 0 24px;">'
            f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
            f'<span class="nl-sig" style="color:{sig_l};">## </span>SHIPPED</h2>'
            + "".join(shipped_cards)
            + "</td></tr>"
        )

    # 6. Extra sections (in given order)
    for sec in data.get("sections", []):
        if sec["kind"] == "table":
            ths = "".join(
                f'<th align="left" class="nl-tm" style="padding:8px 10px;border-bottom:1px solid #141414;font-family:{mono};font-size:11px;line-height:15px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#575757;">{_esc(c)}</th>'
                for c in sec["columns"]
            )
            trs: list[str] = []
            for row in sec["rows"]:
                tds: list[str] = []
                for ci, cell in enumerate(row):
                    if isinstance(cell, list):
                        cell_html = ", ".join(
                            f'<a href="{_esc(lk["url"])}" class="nl-link" target="_blank" rel="noopener" '
                            f'style="color:{ink_l};font-weight:700;text-decoration:underline;">{_esc(lk["text"])}</a>'
                            for lk in cell
                        )
                        style = f"padding:8px 10px;border-bottom:1px dashed #C4C4BF;font-family:{mono};font-size:14px;line-height:20px;color:#141414;vertical-align:top;"
                    else:
                        cell_html = _esc(cell)
                        if ci == len(row) - 1 and len(row) > 2:
                            style = f"padding:8px 10px;border-bottom:1px dashed #C4C4BF;font-family:{mono};font-size:12px;line-height:19px;text-transform:uppercase;color:{ink_l};vertical-align:top;"
                        else:
                            style = f"padding:8px 10px;border-bottom:1px dashed #C4C4BF;font-family:{sans};font-size:15px;line-height:22px;color:#141414;vertical-align:top;"
                    tds.append(f'<td class="nl-tp" style="{style}">{cell_html}</td>')
                trs.append(f"<tr>{''.join(tds)}</tr>")
            rows.append(
                '<tr><td style="padding:20px 24px 0 24px;">'
                f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
                f'<span class="nl-sig" style="color:{sig_l};">## </span>{_esc(sec["heading"])}</h2>'
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" '
                'style="background-color:#FFFFFE;border:1px dashed #141414;">'
                f'<tr>{ths}</tr>{"".join(trs)}</table></td></tr>'
            )
        elif sec["kind"] == "panels":
            panel_tables: list[str] = []
            for panel in sec["panels"]:
                note_span = (
                    f' // <span class="nl-strip-sig" style="color:{ink_l};">{_esc(panel["note"])}</span>'
                    if panel.get("note")
                    else ""
                )
                li_bits: list[str] = []
                for it in panel["items"]:
                    ref = ""
                    if it.get("url"):
                        lbl = _esc(it.get("label") or it["url"])
                        ref = (
                            f' <a href="{_esc(it["url"])}" class="nl-link" target="_blank" rel="noopener" '
                            f'style="color:{ink_l};text-decoration:underline;">{lbl}</a>'
                        )
                    elif it.get("label"):
                        ref = f' <span class="nl-tm" style="font-family:{mono};font-size:13px;color:#575757;">[{_esc(it["label"])}]</span>'
                    li_bits.append(
                        f'<li class="nl-tp" style="margin:0 0 6px 0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">'
                        f'{prose(it["text"])}{ref}</li>'
                    )
                panel_tables.append(
                    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" '
                    'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 12px 0;">'
                    f'<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:{mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">'
                    f'{_esc(panel["title"])}{note_span}</td></tr>'
                    f'<tr><td style="padding:14px 16px;"><ul style="margin:0;padding-left:20px;">{"".join(li_bits)}</ul></td></tr></table>'
                )
            rows.append(
                '<tr><td style="padding:20px 24px 0 24px;">'
                f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
                f'<span class="nl-sig" style="color:{sig_l};">## </span>{_esc(sec["heading"])}</h2>'
                + "".join(panel_tables)
                + "</td></tr>"
            )

    # 7. Tips
    if data["tips"]:
        tip_cards: list[str] = []
        for item in data["tips"]:
            code_html = ""
            if item.get("code"):
                code_lbl = _esc((item.get("code_label") or "Command").upper())
                code_html = (
                    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:10px 0 0 0;">'
                    '<tr><td bgcolor="#EBEBE6" class="nl-strip" '
                    f'style="background-color:#EBEBE6;border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:5px 12px;font-family:{mono};font-size:11px;line-height:15px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">'
                    f'SNIPPET // <span class="nl-strip-sig" style="color:{ink_l};">{code_lbl}</span></td></tr>'
                    '<tr><td bgcolor="#F0F0ED" class="nl-sunken" '
                    f'style="background-color:#F0F0ED;border:1px dashed #C4C4BF;border-top:0;padding:10px 12px;font-family:{mono};font-size:13px;line-height:20px;color:#141414;white-space:pre-wrap;word-break:break-word;">'
                    f'{_esc(item["code"])}</td></tr></table>'
                )
            cta_line = ""
            if item.get("action_url"):
                lbl = _esc(item.get("action_label") or "Read docs")
                cta_line = (
                    f'<p style="margin:8px 0 0 0;font-family:{mono};font-size:13px;line-height:19px;">'
                    f'<a href="{_esc(item["action_url"])}" class="nl-link" target="_blank" rel="noopener" '
                    f'style="color:{ink_l};font-weight:700;text-decoration:underline;">{lbl} &rarr;</a></p>'
                )
            src_html = email_sources(item.get("sources", []))
            if icons_map.get(item["title"]):
                note_lbl = _esc((item.get("code_label") or "Tip").upper())
                tip_cards.append(
                    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" '
                    'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 10px 0;">'
                    f'<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:{mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">'
                    f'{_esc(item["title"])} // <span class="nl-strip-sig" style="color:{ink_l};">{note_lbl}</span></td></tr>'
                    '<tr><td style="padding:14px 16px;">'
                    f'<p class="nl-tp" style="margin:0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">{prose(item["summary"])}</p>'
                    f"{code_html}{cta_line}{src_html}"
                    "</td></tr></table>"
                )
            else:
                tip_cards.append(
                    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" '
                    'style="background-color:#FFFFFE;border:1px dashed #141414;margin:0 0 10px 0;"><tr><td style="padding:14px 16px;">'
                    f'<h3 class="nl-tp" style="margin:0 0 6px 0;font-family:{mono};font-size:16px;line-height:22px;font-weight:700;color:#141414;">{_esc(item["title"])}</h3>'
                    f'<p class="nl-tp" style="margin:0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">{prose(item["summary"])}</p>'
                    f"{code_html}{cta_line}{src_html}"
                    "</td></tr></table>"
                )
        rows.append(
            '<tr><td style="padding:16px 24px 0 24px;">'
            f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
            f'<span class="nl-sig" style="color:{sig_l};">## </span>TIPS &amp; DEMOS</h2>'
            + "".join(tip_cards)
            + "</td></tr>"
        )

    # 8. Coming soon
    if data["coming_soon"]:
        if icons_map.get("Next") and all(not it.get("eta") for it in data["coming_soon"]):
            li_bits: list[str] = []
            for item in data["coming_soon"]:
                extra_bits: list[str] = []
                if item.get("action_url"):
                    lbl = _esc(item.get("action_label") or "Early access")
                    extra_bits.append(
                        f'<a href="{_esc(item["action_url"])}" class="nl-link" target="_blank" rel="noopener" '
                        f'style="color:{ink_l};font-weight:700;text-decoration:underline;">{lbl} &rarr;</a>'
                    )
                if item.get("sources"):
                    extra_bits.append(
                        ", ".join(
                            f'<a href="{_esc(s["url"])}" class="nl-link" target="_blank" rel="noopener" '
                            f'style="color:{ink_l};text-decoration:underline;">{_esc(s["label"])}</a>'
                            for s in item["sources"]
                        )
                    )
                tail = (" " + " &middot; ".join(extra_bits)) if extra_bits else ""
                li_bits.append(
                    f'<li class="nl-tp" style="margin:0 0 8px 0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">'
                    f'<strong>{_esc(item["title"])}.</strong> {prose(item["summary"])}{tail}</li>'
                )
            rows.append(
                '<tr><td style="padding:16px 24px 0 24px;">'
                f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
                f'<span class="nl-sig" style="color:{sig_l};">## </span>COMING SOON</h2>'
                '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#FFFFFE" class="nl-panel" style="background-color:#FFFFFE;border:1px dashed #141414;">'
                f'<tr><td bgcolor="#EBEBE6" class="nl-strip" style="background-color:#EBEBE6;border-left:3px solid {sig_l};border-bottom:1px solid #141414;padding:7px 14px;font-family:{mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#141414;">'
                f'NEXT // <span class="nl-strip-sig" style="color:{ink_l};">IN PROGRESS</span></td></tr>'
                f'<tr><td style="padding:14px 16px;"><ul style="margin:0;padding-left:20px;">{"".join(li_bits)}</ul></td></tr></table>'
                "</td></tr>"
            )
        else:
            soon_cards: list[str] = []
            for item in data["coming_soon"]:
                eta_text = f"ETA {_esc(item['eta'].upper())}" if item.get("eta") else "PREVIEW"
                cta_line = ""
                if item.get("action_url"):
                    lbl = _esc(item.get("action_label") or "Early access")
                    cta_line = (
                        f'<p style="margin:8px 0 0 0;font-family:{mono};font-size:13px;line-height:19px;">'
                        f'<a href="{_esc(item["action_url"])}" class="nl-link" target="_blank" rel="noopener" '
                        f'style="color:{ink_l};font-weight:700;text-decoration:underline;">{lbl} &rarr;</a></p>'
                    )
                src_html = email_sources(item.get("sources", []))
                soon_cards.append(
                    '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#F5F5F2" class="nl-panel" '
                    'style="background-color:#F5F5F2;border:1px dashed #575757;margin:0 0 10px 0;"><tr><td style="padding:14px 16px;">'
                    f'<p class="nl-tm" style="margin:0 0 4px 0;font-family:{mono};font-size:12px;line-height:17px;font-weight:700;letter-spacing:0.8px;text-transform:uppercase;color:#575757;">&#9675; {eta_text}</p>'
                    f'<h3 class="nl-tp" style="margin:0 0 6px 0;font-family:{mono};font-size:16px;line-height:22px;font-weight:700;color:#141414;">{_esc(item["title"])}</h3>'
                    f'<p class="nl-tp" style="margin:0;font-family:{sans};font-size:16px;line-height:25px;color:#141414;">{prose(item["summary"])}</p>'
                    f"{cta_line}{src_html}"
                    "</td></tr></table>"
                )
            rows.append(
                '<tr><td style="padding:16px 24px 0 24px;">'
                f'<h2 class="nl-tp" style="margin:0 0 10px 0;font-family:{mono};font-size:14px;line-height:19px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#141414;">'
                f'<span class="nl-sig" style="color:{sig_l};">## </span>COMING SOON</h2>'
                + "".join(soon_cards)
                + "</td></tr>"
            )

    # 9. Footer
    footer_links: list[str] = []
    if data.get("artifact_url"):
        footer_links.append(
            f'<a href="{_esc(data["artifact_url"])}" class="nl-link" target="_blank" rel="noopener" '
            f'style="color:{ink_l};text-decoration:underline;">Web edition</a>'
        )
    if data.get("feedback_url"):
        fb_lbl = _esc(data.get("feedback_label") or "Feedback & pitches")
        footer_links.append(
            f'<a href="{_esc(data["feedback_url"])}" class="nl-link" target="_blank" rel="noopener" '
            f'style="color:{ink_l};text-decoration:underline;">{fb_lbl}</a>'
        )
    footer_right = " &middot; ".join(footer_links)

    rows.append(
        '<tr><td style="padding:20px 24px 22px 24px;">'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="nl-rule" style="border-top:1px dashed #141414;"><tr>'
        f'<td class="nl-tm nl-stack" style="padding-top:12px;font-family:{mono};font-size:12px;line-height:19px;color:#575757;">{pub} // {issue} &middot; {date_iso}</td>'
        f'<td align="right" class="nl-tm nl-stack" style="padding-top:12px;font-family:{mono};font-size:12px;line-height:19px;color:#575757;">{footer_right}</td>'
        "</tr></table>"
        "</td></tr>"
    )

    card_html = (
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" align="center" bgcolor="#FFFFFE" class="nl-card" '
        'style="width:100%;max-width:960px;margin:0 auto;background-color:#FFFFFE;border:1px solid #141414;">'
        + "".join(rows)
        + "</table>"
    )
    doc = (
        f'<html><head><meta charset="utf-8">{style_block}</head>'
        '<body class="nl-page" style="margin:0;padding:0;background-color:#EAEAE7;">'
        f'<div style="display:none;max-height:0;overflow:hidden;mso-hide:all;font-size:1px;line-height:1px;">{preview}</div>'
        '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#EAEAE7" class="nl-page" style="background-color:#EAEAE7;">'
        '<tr><td align="center" class="nl-page" bgcolor="#EAEAE7" style="padding:20px 10px;background-color:#EAEAE7;">'
        + card_html
        + "</td></tr></table></body></html>"
    )
    return (
        doc.encode("ascii", "xmlcharrefreplace").decode("ascii"),
        card_html.encode("ascii", "xmlcharrefreplace").decode("ascii"),
        manifest_items,
        cid_attachments,
    )


def _render_email(
    data: dict,
    palette: dict[str, dict[str, str]],
    counts: dict[str, int],
    assets: dict | None = None,
    icons_dir: Path | None = None,
) -> str:
    resolved_assets = assets or {"media": {}, "fragment_html": None, "scene_pngs": {}}
    return _render_email_parts(data, palette, counts, resolved_assets, icons_dir=icons_dir)[0]


def _build_eml(
    subject: str,
    plain_text: str,
    eml_html: str,
    cid_attachments: list[tuple[str, Path, str]],
) -> bytes:
    msg = EmailMessage()
    msg["Subject"] = subject
    msg["X-Unsent"] = "1"
    msg.set_content(plain_text)
    msg.add_alternative(eml_html, subtype="html")
    html_part = msg.get_payload()[1]
    for cid, img_path, mime in cid_attachments:
        maintype, subtype = mime.split("/", 1)
        html_part.add_related(
            img_path.read_bytes(),
            maintype=maintype,
            subtype=subtype,
            cid=f"<{cid}>",
            filename=img_path.name,
            disposition="inline",
        )
    return bytes(msg)


def _render_all(
    data: dict,
    base_dir: Path | str | None = None,
    icons_dir: Path | str | None = None,
    need_eml: bool = False,
) -> tuple[str, str, dict, list[dict[str, str]], bytes | None]:
    resolved_base = Path(base_dir) if base_dir is not None else None
    resolved_icons = Path(icons_dir) if icons_dir is not None else None
    normalized, brand_name, palette, counts, assets = _validate_data(data, base_dir=resolved_base)
    email_html, email_fragment, manifest_items, _ = _render_email_parts(
        normalized, palette, counts, assets, icons_dir=resolved_icons, use_cid=False
    )
    plain_text = _render_plain_text(normalized)
    subject = normalized.get("subject") or f"{normalized['publication']} — {normalized['issue']}"
    outlook_email = {"subject": subject, "html": email_fragment, "plain": plain_text}
    artifact_html = _render_artifact(normalized, palette, counts, assets, outlook_email)
    eml_bytes: bytes | None = None
    if need_eml:
        eml_html, _, _, cid_attachments = _render_email_parts(
            normalized, palette, counts, assets, icons_dir=resolved_icons, use_cid=True
        )
        eml_bytes = _build_eml(subject, plain_text, eml_html, cid_attachments)
    meta = {
        "publication": normalized["publication"],
        "issue": normalized["issue"],
        "date": normalized["date"],
        "subject": subject,
        "brand": brand_name,
        "theme": "light + dark (system-following)",
        "counts": counts,
    }
    return artifact_html, email_html, meta, manifest_items, eml_bytes


def render(
    data: dict,
    base_dir: Path | str | None = None,
    icons_dir: Path | str | None = None,
) -> tuple[str, str, dict]:
    """Validate newsletter JSON and render (artifact_html, email_html, meta)."""
    artifact_html, email_html, meta, _, _ = _render_all(
        data, base_dir=base_dir, icons_dir=icons_dir, need_eml=False
    )
    return artifact_html, email_html, meta


def open_draft(email_path: Path, subject: str) -> None:
    """Open an unsent Microsoft Outlook draft on macOS via AppleScript."""
    try:
        result = subprocess.run(
            ["osascript", "-", str(email_path.resolve()), subject],
            input=DRAFT_SCRIPT,
            capture_output=True,
            text=True,
            check=False,
            timeout=30,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"osascript timed out after {exc.timeout}s") from exc
    except OSError as exc:
        raise RuntimeError(f"osascript unavailable: {exc}") from exc
    if result.returncode != 0:
        raise RuntimeError(result.stderr.strip() or f"osascript exited {result.returncode}")


def _is_unset(data: dict, key: str) -> bool:
    val = data.get(key)
    return val is None or (isinstance(val, str) and not val.strip())


def _apply_ledger_defaults(data: dict, ledger_path: Path) -> None:
    ledger = json.loads(ledger_path.read_text(encoding="utf-8"))
    if not isinstance(ledger, dict):
        raise NewsletterError("ledger must be a JSON object")
    cfg = ledger.get("config")
    if not isinstance(cfg, dict):
        return
    nl_cfg = cfg.get("newsletter")
    nl_cfg = nl_cfg if isinstance(nl_cfg, dict) else {}

    if _is_unset(data, "publication"):
        if isinstance(nl_cfg.get("name"), str) and nl_cfg["name"].strip():
            data["publication"] = nl_cfg["name"].strip()

    if _is_unset(data, "brand"):
        ledger_brand = nl_cfg.get("brand") or cfg.get("brand")
        if isinstance(ledger_brand, str) and ledger_brand.strip():
            data["brand"] = ledger_brand.strip()

    if _is_unset(data, "feedback_url"):
        if isinstance(nl_cfg.get("feedback_url"), str) and nl_cfg["feedback_url"].strip():
            data["feedback_url"] = nl_cfg["feedback_url"].strip()


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--input", type=Path, required=True, help="Newsletter JSON input file")
    ap.add_argument("--ledger", type=Path, help="Optional curated.json ledger for defaults")
    ap.add_argument("--brand", help="Ops Console brand preset or #RRGGBB hex (overrides JSON/ledger)")
    ap.add_argument("--artifact-url", help="Published web artifact URL for email link bar")
    ap.add_argument("--outlook-draft-url", help="Direct Outlook draft webLink for topbar button")
    ap.add_argument(
        "--no-outlook-draft",
        "--shared",
        dest="no_outlook_draft",
        action="store_true",
        help="Strip any outlook_draft_url from the rendered artifact (use for shared/org-wide publishing)",
    )
    ap.add_argument(
        "--create-outlook-draft",
        action="store_true",
        help="Create an unsent Outlook draft via Graph (outlook_draft.py) and link it in the artifact",
    )
    ap.add_argument("--to", action="append", help="Recipient email for --create-outlook-draft (repeatable or comma-separated)")
    ap.add_argument("--cc", action="append", help="CC email for --create-outlook-draft (repeatable or comma-separated)")
    ap.add_argument("--tenant", help="Entra tenant override for --create-outlook-draft")
    ap.add_argument("--icons-dir", type=Path, help="Directory of pre-rendered icon PNGs for email")
    ap.add_argument("--icon-manifest", type=Path, help="Write JSON list of icon PNGs used by the email")
    ap.add_argument("--out-artifact", type=Path, help="Output path for standalone web HTML")
    ap.add_argument("--out-email", type=Path, help="Output path for Outlook-safe email HTML")
    ap.add_argument("--out-eml", type=Path, help="Optional output path for unsent .eml draft")
    ap.add_argument("--draft", action="store_true", help="Open an unsent Outlook draft on macOS")
    args = ap.parse_args(argv)

    try:
        if args.no_outlook_draft and args.outlook_draft_url is not None:
            raise NewsletterError("cannot combine --no-outlook-draft/--shared with --outlook-draft-url")
        if args.icon_manifest is None and (args.out_artifact is None or args.out_email is None):
            raise NewsletterError("--out-artifact and --out-email are required")
        if args.draft and args.out_email is None:
            raise NewsletterError("--draft requires --out-email")
        data = json.loads(args.input.read_text(encoding="utf-8"))
        if not isinstance(data, dict):
            raise NewsletterError("input must be a JSON object")
        if args.ledger is not None:
            _apply_ledger_defaults(data, args.ledger)
        if args.brand is not None:
            data["brand"] = args.brand
        if args.artifact_url is not None:
            data["artifact_url"] = args.artifact_url
        if args.no_outlook_draft:
            data.pop("outlook_draft_url", None)
        elif args.outlook_draft_url is not None:
            data["outlook_draft_url"] = args.outlook_draft_url
        base_dir = args.input.resolve().parent
        artifact_html, email_html, meta, manifest_items, eml_bytes = _render_all(
            data,
            base_dir=base_dir,
            icons_dir=args.icons_dir,
            need_eml=args.out_eml is not None,
        )
        if args.icon_manifest is not None:
            args.icon_manifest.parent.mkdir(parents=True, exist_ok=True)
            args.icon_manifest.write_text(
                json.dumps(manifest_items, indent=2) + "\n", encoding="utf-8"
            )
    except (NewsletterError, OSError, ValueError, TypeError) as exc:
        print(f"render_newsletter: {exc}", file=sys.stderr)
        return 2

    draft_url: str | None = None
    if args.create_outlook_draft:
        script_dir = str(Path(__file__).resolve().parent)
        if script_dir not in sys.path:
            sys.path.insert(0, script_dir)
        import outlook_draft

        try:
            tenant = outlook_draft.resolve_tenant(tenant=args.tenant, ledger_path=args.ledger)
            draft = outlook_draft.create_draft(
                meta["subject"],
                email_html,
                to=outlook_draft.split_addrs(args.to),
                cc=outlook_draft.split_addrs(args.cc),
                tenant=tenant,
            )
            draft_url = draft["web_link"]
            if not args.no_outlook_draft:
                data["outlook_draft_url"] = draft_url
                artifact_html, email_html, meta, _, eml_bytes = _render_all(
                    data,
                    base_dir=base_dir,
                    icons_dir=args.icons_dir,
                    need_eml=args.out_eml is not None,
                )
        except (outlook_draft.OutlookDraftError, NewsletterError) as exc:
            print(f"render_newsletter: Outlook Graph draft failed: {exc}", file=sys.stderr)
            return 1

    try:
        if args.out_artifact is not None:
            args.out_artifact.parent.mkdir(parents=True, exist_ok=True)
            args.out_artifact.write_text(artifact_html, encoding="utf-8")
        if args.out_email is not None:
            args.out_email.parent.mkdir(parents=True, exist_ok=True)
            args.out_email.write_text(email_html, encoding="utf-8")
        if args.out_eml is not None and eml_bytes is not None:
            args.out_eml.parent.mkdir(parents=True, exist_ok=True)
            args.out_eml.write_bytes(eml_bytes)
    except OSError as exc:
        print(f"render_newsletter: cannot write output: {exc}", file=sys.stderr)
        return 2

    if args.draft:
        try:
            open_draft(args.out_email, meta["subject"])
        except (RuntimeError, OSError) as exc:
            print(f"render_newsletter: Outlook draft failed: {exc}", file=sys.stderr)
            return 1

    parts = [f"Rendered newsletter {meta['issue']}:"]
    if args.out_artifact is not None:
        parts.append(f"artifact={args.out_artifact},")
    if args.out_email is not None:
        parts.append(f"email={args.out_email},")
    if args.out_eml is not None:
        parts.append(f"eml={args.out_eml},")
    if args.icon_manifest is not None:
        parts.append(f"icon_manifest={args.icon_manifest},")
    parts.append(f"brand={meta['brand']}, theme={meta['theme']}")
    if draft_url:
        parts.append(f", draft_url={draft_url}")
    print(" ".join(parts).replace(" ,", ","))
    return 0


if __name__ == "__main__":
    sys.exit(main())

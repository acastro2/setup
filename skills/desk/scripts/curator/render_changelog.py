#!/usr/bin/env python3
"""Render a rolling engineering changelog page in Ops Console HTML, build a
monthly newsletter digest input for render_newsletter.py, and build a
paste-ready Slack channel message.

  render_changelog.py --input changelog.json --out page.html
  render_changelog.py --input changelog.json --digest-since YYYY-MM-DD \
      [--digest-until YYYY-MM-DD] --out-digest digest.json
  render_changelog.py --input changelog.json --slack-since YYYY-MM-DD \
      [--slack-until YYYY-MM-DD] [--slack-kind daily|weekly] \
      [--slack-style sentence|list] [--page-url URL] --out-slack msg.md

Exit 0 on success, 2 on invalid input, JSON, or CLI usage.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import re
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

from render_newsletter import (
    ISO_DATE_RE,
    NewsletterError,
    _esc,
    _format_date,
    _opt_str,
    _opt_url,
    _req_str,
    _req_url,
    _resolve_local_file,
    _svg_icon,
    _validate_sources,
    resolve_brand,
)

VALID_KINDS: tuple[str, ...] = ("new", "improved", "fixed")
EMOJI_FORBIDDEN_CHARS: frozenset[str] = frozenset("<>[]()*_`~|:@")
SLACK_HOOK_MAX_LEN = 120
SLACK_ASK_MAX_LEN = 160
MASS_MENTION_RE = re.compile(r"@(channel|here|everyone)", re.IGNORECASE)
WHITESPACE_RE = re.compile(r"\s+")
KIND_BADGE: dict[str, tuple[str, str]] = {
    "new": ("&#9679;", "kind-new"),
    "improved": ("&#10003;", "kind-improved"),
    "fixed": ("&#9432;", "kind-fixed"),
}
MONTH_NAMES: tuple[str, ...] = (
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
)


class ChangelogError(ValueError):
    """Raised when changelog input, dates, brand, or URLs fail validation."""


SVG_NS = "http://www.w3.org/2000/svg"
ALLOWED_SVG_ELEMENTS: frozenset[str] = frozenset(
    {"svg", "g", "polygon", "polyline", "path", "line", "rect", "circle", "ellipse", "title", "desc"}
)
ALLOWED_SVG_ATTRS: frozenset[str] = frozenset(
    {
        "class",
        "points",
        "d",
        "x",
        "y",
        "x1",
        "y1",
        "x2",
        "y2",
        "cx",
        "cy",
        "r",
        "rx",
        "ry",
        "width",
        "height",
        "viewBox",
        "role",
        "aria-label",
        "transform",
        "fill",
        "stroke",
        "stroke-width",
        "opacity",
        "style",
    }
)
STYLE_NAME_RE = re.compile(r"^--[a-z0-9-]+$", re.IGNORECASE)
STYLE_VAL_RE = re.compile(r"^[-0-9.a-z %]+$", re.IGNORECASE)


def _strip_svg_ns(tag: str, icon_id: str) -> str:
    if tag.startswith("{"):
        ns, local = tag[1:].split("}", 1)
        if ns != SVG_NS:
            raise ChangelogError(f"changelog.icons: icon {icon_id!r} has disallowed namespace {ns!r} on <{local}>")
        return local
    return tag


def _validate_svg_style(value: str, icon_id: str, tag: str) -> str:
    raw = value.strip()
    if not raw:
        raise ChangelogError(f"changelog.icons: icon {icon_id!r} has empty style attribute on <{tag}>")
    parts = raw.split(";")
    if parts and not parts[-1].strip():
        parts = parts[:-1]
    if not parts:
        raise ChangelogError(f"changelog.icons: icon {icon_id!r} has empty style attribute on <{tag}>")
    cleaned_decls: list[str] = []
    for part in parts:
        decl = part.strip()
        if ":" not in decl:
            raise ChangelogError(
                f"changelog.icons: icon {icon_id!r} has disallowed style declaration {decl!r} on <{tag}>"
            )
        prop, val = decl.split(":", 1)
        prop = prop.strip()
        val = val.strip()
        if not STYLE_NAME_RE.fullmatch(prop) or not STYLE_VAL_RE.fullmatch(val):
            raise ChangelogError(
                f"changelog.icons: icon {icon_id!r} has disallowed style declaration {decl!r} on <{tag}>"
            )
        cleaned_decls.append(f"{prop}:{val}")
    return ";".join(cleaned_decls)


def _serialize_svg_element(el: ET.Element, icon_id: str) -> str:
    local = _strip_svg_ns(el.tag, icon_id)
    if local not in ALLOWED_SVG_ELEMENTS:
        raise ChangelogError(f"changelog.icons: icon {icon_id!r} has disallowed element <{local}>")

    attr_parts: list[str] = []
    for attr_name, attr_val in el.attrib.items():
        if attr_name not in ALLOWED_SVG_ATTRS:
            raise ChangelogError(
                f"changelog.icons: icon {icon_id!r} has disallowed attribute {attr_name!r} on <{local}>"
            )
        val = _validate_svg_style(attr_val, icon_id, local) if attr_name == "style" else attr_val
        attr_parts.append(f' {attr_name}="{_esc(val)}"')

    attrs_str = "".join(attr_parts)
    inner_parts: list[str] = []
    if el.text:
        inner_parts.append(_esc(el.text))
    for child in el:
        inner_parts.append(_serialize_svg_element(child, icon_id))
        if child.tail:
            inner_parts.append(_esc(child.tail))

    if not inner_parts:
        return f"<{local}{attrs_str}/>"
    return f"<{local}{attrs_str}>{''.join(inner_parts)}</{local}>"


def _validate_svg(raw: object, icon_id: str) -> str:
    if not isinstance(raw, str):
        raise ChangelogError(f"changelog.icons: icon {icon_id!r} must be an SVG string")
    cleaned = raw.strip()
    if "<!" in cleaned:
        raise ChangelogError(f"changelog.icons: icon {icon_id!r} contains disallowed '<!' construct")
    try:
        root = ET.fromstring(cleaned)
    except ET.ParseError as exc:
        raise ChangelogError(f"changelog.icons: icon {icon_id!r} is not valid XML: {exc}") from exc

    root_local = _strip_svg_ns(root.tag, icon_id)
    if root_local != "svg":
        raise ChangelogError(f"changelog.icons: icon {icon_id!r} root element must be 'svg', got <{root_local}>")
    return _serialize_svg_element(root, icon_id)


def _load_icons(
    icons_cfg: dict[str, str] | None,
    entries: list[dict],
    base_dir: Path | None,
) -> tuple[dict[str, str], str | None]:
    if icons_cfg is None:
        for entry in entries:
            if entry["icon"] is not None:
                raise ChangelogError(
                    f"changelog.entries[{entry['id']}]: icon {entry['icon']!r} requires top-level 'icons'"
                )
        return {}, None

    try:
        _, file_path = _resolve_local_file(icons_cfg["file"], base_dir, (".json",), "changelog.icons.file")
        _, css_path = _resolve_local_file(icons_cfg["css"], base_dir, (".css",), "changelog.icons.css")
    except NewsletterError as exc:
        raise ChangelogError(str(exc)) from exc

    try:
        raw_icons = json.loads(file_path.read_text(encoding="utf-8"))
        css_text = css_path.read_text(encoding="utf-8")
    except (OSError, ValueError) as exc:
        raise ChangelogError(f"changelog.icons: failed to read icon assets: {exc}") from exc

    if not isinstance(raw_icons, dict):
        raise ChangelogError("changelog.icons.file: must be a JSON object mapping icon ids to SVG strings")

    validated: dict[str, str] = {}
    for entry in entries:
        icon_id = entry["icon"]
        if icon_id is None or icon_id in validated:
            continue
        if icon_id not in raw_icons:
            raise ChangelogError(f"changelog.entries[{entry['id']}]: unknown icon {icon_id!r}")
        validated[icon_id] = _validate_svg(raw_icons[icon_id], icon_id)

    return validated, css_text


def _validate_iso_date(value: object, where: str, key: str) -> str:
    if not isinstance(value, str) or not ISO_DATE_RE.fullmatch(value.strip()):
        raise ChangelogError(f"{where}: '{key}' must be a YYYY-MM-DD date")
    clean = value.strip()
    try:
        dt.date.fromisoformat(clean)
    except ValueError as exc:
        raise ChangelogError(f"{where}: invalid calendar date {clean!r} for '{key}'") from exc
    return clean


def _month_heading(ym: str) -> str:
    year, month = ym.split("-")
    return f"{MONTH_NAMES[int(month) - 1]} {year}"


def _neutralize_mentions(text: str) -> str:
    # Insert U+200B so Slack cannot broadcast mass mentions from pasted text.
    text = MASS_MENTION_RE.sub(lambda match: f"@\u200b{match.group(1)}", text)
    return text.replace("<!", "<\u200b!")


def _sanitize_slack_text(text: str) -> str:
    return _neutralize_mentions(WHITESPACE_RE.sub(" ", text).strip())


def _validate_emoji(value: object, where: str) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ChangelogError(f"{where}: 'emoji' must be a string")
    if not (1 <= len(value) <= 8):
        raise ChangelogError(f"{where}: 'emoji' must be 1 to 8 code points")
    for ch in value:
        if ch.isspace() or (ch.isascii() and ch.isalnum()) or ch in EMOJI_FORBIDDEN_CHARS:
            raise ChangelogError(f"{where}: 'emoji' contains disallowed character {ch!r}")
    return value


def _validate_slack_bounded_str(value: object, where: str, key: str, max_len: int) -> str | None:
    if value is None:
        return None
    if not isinstance(value, str):
        raise ChangelogError(f"{where}: '{key}' must be a string")
    sanitized = _sanitize_slack_text(value)
    if not sanitized:
        raise ChangelogError(f"{where}: '{key}' must not be empty")
    if len(sanitized) > max_len:
        raise ChangelogError(f"{where}: '{key}' exceeds {max_len} chars ({len(sanitized)})")
    return sanitized


def _validate_data(data: object) -> dict:
    if not isinstance(data, dict):
        raise ChangelogError("changelog: input root must be a JSON object")

    try:
        publication = _req_str(data, "publication", "changelog")
        brand_raw = _opt_str(data, "brand", "changelog") or "ops-orange"
        brand_name, palette = resolve_brand(brand_raw)
        feedback_url = _opt_url(data, "feedback_url", "changelog")
        feedback_label = _opt_str(data, "feedback_label", "changelog")
    except NewsletterError as exc:
        raise ChangelogError(str(exc)) from exc

    slack_ask = _validate_slack_bounded_str(data.get("slack_ask"), "changelog", "slack_ask", SLACK_ASK_MAX_LEN)
    updated_raw = data.get("updated")
    updated = _validate_iso_date(updated_raw, "changelog", "updated") if updated_raw is not None else None

    icons_raw = data.get("icons")
    icons_cfg: dict[str, str] | None = None
    if icons_raw is not None:
        if not isinstance(icons_raw, dict):
            raise ChangelogError("changelog: 'icons' must be a JSON object")
        try:
            icons_cfg = {
                "file": _req_str(icons_raw, "file", "changelog.icons"),
                "css": _req_str(icons_raw, "css", "changelog.icons"),
            }
        except NewsletterError as exc:
            raise ChangelogError(str(exc)) from exc

    raw_entries = data.get("entries")
    if not isinstance(raw_entries, list) or not raw_entries:
        raise ChangelogError("changelog: 'entries' must be a non-empty list")

    entries: list[dict] = []
    seen_ids: set[str] = set()
    for i, raw in enumerate(raw_entries):
        where = f"changelog.entries[{i}]"
        if not isinstance(raw, dict):
            raise ChangelogError(f"{where}: entry must be a JSON object")
        try:
            entry_id = _req_str(raw, "id", where)
            title = _req_str(raw, "title", where)
            summary = _req_str(raw, "summary", where)
            kind = _req_str(raw, "kind", where)
            tag = _opt_str(raw, "tag", where)
            url = _req_url(raw, "url", where)
            ui_url = _opt_url(raw, "ui_url", where)
            icon = _opt_str(raw, "icon", where)
            sources = _validate_sources(raw.get("sources"), where)
        except NewsletterError as exc:
            raise ChangelogError(str(exc)) from exc

        emoji = _validate_emoji(raw.get("emoji"), where)
        hook = _validate_slack_bounded_str(raw.get("hook"), where, "hook", SLACK_HOOK_MAX_LEN)

        rank_raw = raw.get("rank")
        rank: int | None = None
        if rank_raw is not None:
            if isinstance(rank_raw, bool) or not isinstance(rank_raw, int) or rank_raw < 1:
                raise ChangelogError(f"{where}: 'rank' must be an integer >= 1, got {rank_raw!r}")
            rank = rank_raw

        if entry_id in seen_ids:
            raise ChangelogError(f"{where}: duplicate entry id {entry_id!r}")
        seen_ids.add(entry_id)

        date_iso = _validate_iso_date(raw.get("date"), where, "date")
        if kind not in VALID_KINDS:
            allowed = ", ".join(VALID_KINDS)
            raise ChangelogError(f"{where}: 'kind' must be one of {allowed}, got {kind!r}")

        entries.append(
            {
                "id": entry_id,
                "date": date_iso,
                "title": title,
                "summary": summary,
                "kind": kind,
                "tag": tag,
                "url": url,
                "ui_url": ui_url,
                "icon": icon,
                "emoji": emoji,
                "hook": hook,
                "rank": rank,
                "sources": sources,
            }
        )

    entries.sort(key=lambda item: item["date"], reverse=True)
    effective_updated = updated or entries[0]["date"]

    return {
        "publication": publication,
        "brand": brand_name,
        "brand_explicit": data.get("brand") is not None,
        "palette": palette,
        "updated": effective_updated,
        "feedback_url": feedback_url,
        "feedback_label": feedback_label,
        "slack_ask": slack_ask,
        "icons": icons_cfg,
        "entries": entries,
    }


def render(data: dict, base_dir: Path | None = None) -> str:
    """Render validated changelog data as a standalone Ops Console HTML page."""
    clean = _validate_data(data)
    icon_map, scene_css = _load_icons(clean["icons"], clean["entries"], base_dir)
    palette = clean["palette"]
    sig_l, ink_l, on_l = palette["light"]["signal"], palette["light"]["ink"], palette["light"]["on"]
    sig_d, ink_d, on_d = palette["dark"]["signal"], palette["dark"]["ink"], palette["dark"]["on"]

    pub = _esc(clean["publication"])
    updated_iso = _esc(clean["updated"])
    updated_human = _esc(_format_date(clean["updated"]))
    total = len(clean["entries"])
    masthead_ico = _svg_icon("activity", "ico-masthead")

    groups: list[tuple[str, list[dict]]] = []
    for entry in clean["entries"]:
        ym = entry["date"][:7]
        if not groups or groups[-1][0] != ym:
            groups.append((ym, [entry]))
        else:
            groups[-1][1].append(entry)

    month_sections: list[str] = []
    for ym, items in groups:
        heading = _esc(_month_heading(ym))
        count_lbl = f"{len(items)} {'entry' if len(items) == 1 else 'entries'}"
        rows: list[str] = []
        for item in items:
            sym, kind_cls = KIND_BADGE[item["kind"]]
            kind_html = f'<span class="pill {kind_cls}">{sym} {_esc(item["kind"])}</span>'
            tag_html = f'<span class="tag-pill">{_esc(item["tag"])}</span>' if item["tag"] else ""
            sources_html = ""
            source_links = [
                f'<a href="{_esc(s["url"])}" target="_blank" rel="noopener">{_esc(s["label"])}</a>'
                for s in item["sources"]
            ]
            if item["ui_url"]:
                source_links.append(f'<a href="{_esc(item["ui_url"])}" target="_blank" rel="noopener">Open</a>')
            if source_links:
                links = " &middot; ".join(source_links)
                sources_html = f'<div class="sources"><span class="sources-lbl">Sources //</span> {links}</div>'
            title_html = f'<h3 class="entry-title"><a href="{_esc(item["url"])}" target="_blank" rel="noopener">{_esc(item["title"])}</a></h3>'
            if item["icon"]:
                head_html = f'<div class="entry-head"><div class="entry-icon">{icon_map[item["icon"]]}</div>{title_html}</div>'
            else:
                head_html = title_html
            rows.append(
                f"""        <article class="entry" id="{_esc(item['id'])}">
          <div class="entry-meta">
            <time class="entry-date" datetime="{_esc(item['date'])}">{_esc(item['date'])}</time>
            {kind_html}
            {tag_html}
          </div>
          {head_html}
          <p class="prose">{_esc(item['summary'])}</p>
          {sources_html}
        </article>"""
            )
        month_sections.append(
            f"""    <section class="month" id="m-{_esc(ym)}" aria-labelledby="h-{_esc(ym)}">
      <div class="panel">
        <div class="strip">
          <h2 id="h-{_esc(ym)}" class="strip-title">{heading} <span class="strip-sep">//</span> <span class="strip-note">{_esc(ym)}</span></h2>
          <span class="strip-meta">{_esc(count_lbl)}</span>
        </div>
        <div class="panel-body">
{chr(10).join(rows)}
        </div>
      </div>
    </section>"""
        )

    ranked = sorted([e for e in clean["entries"] if e["rank"] is not None], key=lambda item: item["rank"])
    try_first_html = ""
    if ranked:
        try_count_lbl = f"{len(ranked)} {'pick' if len(ranked) == 1 else 'picks'}"
        try_cards: list[str] = []
        for item in ranked:
            card_icon_html = (
                f'<div class="try-icon">{icon_map[item["icon"]]}</div>' if item["icon"] else ""
            )
            cta_url = item["ui_url"] or (item["sources"][0]["url"] if item["sources"] else item["url"])
            try_cards.append(
                f"""          <div class="try-card">
            {card_icon_html}
            <h3 class="try-title"><a href="{_esc(item['url'])}" target="_blank" rel="noopener">{_esc(item['title'])}</a></h3>
            <p class="try-summary">{_esc(item['summary'])}</p>
            <a class="try-cta" href="{_esc(cta_url)}" target="_blank" rel="noopener">Open</a>
          </div>"""
            )
        try_first_html = (
            f"""    <section class="try-first" id="try-first" aria-labelledby="h-try-first">
      <div class="panel">
        <div class="strip">
          <h2 id="h-try-first" class="strip-title">Try these first</h2>
          <span class="strip-meta">{_esc(try_count_lbl)}</span>
        </div>
        <div class="try-grid">
{chr(10).join(try_cards)}
        </div>
      </div>
    </section>
"""
        )

    feedback_html = ""
    if clean["feedback_url"]:
        fb_label = _esc(clean["feedback_label"] or "Send feedback")
        feedback_html = (
            f'<a class="inline-cta" href="{_esc(clean["feedback_url"])}" '
            f'target="_blank" rel="noopener">{fb_label} &rarr;</a>'
        )

    extra_css_parts: list[str] = []
    if ranked:
        extra_css_parts.append(
            ".try-first {\n"
            "  margin-bottom: 20px;\n"
            "}\n"
            ".try-grid {\n"
            "  display: grid;\n"
            "  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));\n"
            "  gap: 14px;\n"
            "  padding: 16px 18px;\n"
            "}\n"
            ".try-card {\n"
            "  display: flex;\n"
            "  flex-direction: column;\n"
            "  gap: 10px;\n"
            "  padding: 14px;\n"
            "  border: 1px dashed var(--soft);\n"
            "  border-radius: 3px;\n"
            "  background: var(--bg);\n"
            "}\n"
            ".try-icon {\n"
            "  width: 96px;\n"
            "  height: 96px;\n"
            "  flex: 0 0 96px;\n"
            "}\n"
            ".try-icon svg {\n"
            "  width: 100%;\n"
            "  height: auto;\n"
            "  display: block;\n"
            "}\n"
            ".try-title {\n"
            "  margin: 0;\n"
            "  font: 500 0.96rem/1.35 var(--mono);\n"
            "  overflow-wrap: anywhere;\n"
            "  word-break: break-word;\n"
            "}\n"
            ".try-title a {\n"
            "  color: var(--fg);\n"
            "  text-decoration: underline;\n"
            "  text-decoration-color: var(--signal);\n"
            "  text-underline-offset: 3px;\n"
            "}\n"
            ".try-title a:hover {\n"
            "  color: var(--signal-ink);\n"
            "}\n"
            ".try-summary {\n"
            "  margin: 0;\n"
            "  font: 400 0.9rem/1.55 var(--sans);\n"
            "  color: var(--muted);\n"
            "  flex: 1 1 auto;\n"
            "  overflow-wrap: anywhere;\n"
            "  word-break: break-word;\n"
            "}\n"
            ".try-cta {\n"
            "  align-self: flex-start;\n"
            "  display: inline-flex;\n"
            "  align-items: center;\n"
            "  padding: 6px 14px;\n"
            "  border-radius: 999px;\n"
            "  border: 1px solid var(--fg);\n"
            "  background: var(--fg);\n"
            "  color: var(--bg);\n"
            "  font: 500 0.72rem/1.3 var(--mono);\n"
            "  text-transform: uppercase;\n"
            "  letter-spacing: 0.08em;\n"
            "  text-decoration: none;\n"
            "}\n"
            ".try-cta:hover {\n"
            "  background: var(--signal);\n"
            "  border-color: var(--signal);\n"
            "  color: var(--on-signal);\n"
            "}\n"
        )
    if scene_css is not None:
        safe_css = re.sub(r"</style", "<\\/style", scene_css, flags=re.IGNORECASE)
        extra_css_parts.append(
            ":root {\n"
            "  --warn: light-dark(#8A5A00, #D29922);\n"
            "  --crit: light-dark(#C62531, #F85149);\n"
            "}\n"
            ".entry-head {\n"
            "  display: flex;\n"
            "  align-items: center;\n"
            "  gap: 14px;\n"
            "  margin-bottom: 6px;\n"
            "}\n"
            ".entry-head .entry-title {\n"
            "  margin: 0;\n"
            "}\n"
            ".entry-icon {\n"
            "  width: 72px;\n"
            "  height: 72px;\n"
            "  flex: 0 0 72px;\n"
            "}\n"
            ".entry-icon svg {\n"
            "  width: 100%;\n"
            "  height: auto;\n"
            "  display: block;\n"
            "}\n"
            f"{safe_css}"
        )
    icons_style_html = f"\n<style>\n{''.join(extra_css_parts)}</style>" if extra_css_parts else ""

    return f"""<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#EAEAE7">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0D0E0F">
<title>{pub}</title>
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
  color-scheme: light;
}}
@media (prefers-color-scheme: dark) {{
  :root {{ color-scheme: dark; }}
}}
* {{ box-sizing: border-box; }}
html, body {{ margin: 0; padding: 0; }}
body {{
  background-color: var(--bg);
  color: var(--fg);
  font: 400 0.86rem/1.65 var(--mono);
  -webkit-font-smoothing: antialiased;
}}
.dots {{
  background-image: radial-gradient(var(--dot) 1px, transparent 1.6px);
  background-size: 22px 22px;
  border-bottom: 1px dashed var(--line);
}}
.wrap {{
  max-width: 960px;
  margin: 0 auto;
  padding: 0 20px;
}}
header.hero {{
  padding: 32px 0 24px;
}}
.eyebrow {{
  display: flex;
  align-items: center;
  gap: 8px;
  font: 500 0.7rem/1.4 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
  color: var(--muted);
  margin-bottom: 10px;
}}
.led {{
  width: 7px;
  height: 7px;
  border-radius: 999px;
  background: var(--signal);
  flex: 0 0 auto;
}}
.ico-masthead {{
  width: 24px;
  height: 24px;
  stroke: var(--signal);
  fill: none;
  stroke-width: 1.8;
  vertical-align: -4px;
  margin-right: 8px;
}}
h1.title {{
  margin: 0;
  font: 500 clamp(1.5rem, 4vw, 2.3rem)/1.2 var(--mono);
  letter-spacing: -0.03em;
  overflow-wrap: anywhere;
  word-break: break-word;
}}
.prompt {{ color: var(--signal); }}
.cursor {{ color: var(--signal); }}
.meta-row {{
  margin-top: 10px;
  font: 400 0.8rem/1.5 var(--mono);
  color: var(--muted);
}}
main {{
  padding: 24px 0 40px;
}}
.month {{
  margin-bottom: 20px;
}}
.panel {{
  background: var(--surface);
  border: 1px dashed var(--line);
  border-radius: 3px;
  overflow: hidden;
}}
.strip {{
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 18px;
  background: var(--fg);
  color: var(--bg);
  font: 500 0.7rem/1.4 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.1em;
}}
.strip-title {{
  margin: 0;
  font: inherit;
}}
.strip-sep {{ opacity: 0.55; }}
.strip-note {{ color: var(--strip-signal); }}
.strip-meta {{ opacity: 0.8; }}
.panel-body {{
  padding: 6px 18px;
}}
.entry {{
  padding: 16px 0;
  border-bottom: 1px dashed var(--soft);
}}
.entry:last-child {{
  border-bottom: 0;
}}
.entry-meta {{
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}}
.entry-date {{
  font: 500 0.75rem/1.4 var(--mono);
  font-variant-numeric: tabular-nums;
  color: var(--muted);
}}
.pill {{
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  border: 1px solid currentColor;
  font: 500 0.68rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  max-width: 100%;
  overflow-wrap: anywhere;
}}
.kind-new {{
  color: var(--signal-ink);
  background: color-mix(in srgb, var(--signal) 14%, transparent);
}}
.kind-improved {{
  color: var(--ok);
  background: color-mix(in srgb, var(--ok) 12%, transparent);
}}
.kind-fixed {{
  color: var(--info);
  background: color-mix(in srgb, var(--info) 12%, transparent);
}}
.tag-pill {{
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  border: 1px dashed var(--soft);
  color: var(--muted);
  font: 500 0.68rem/1.3 var(--mono);
  text-transform: uppercase;
  letter-spacing: 0.08em;
  max-width: 100%;
  overflow-wrap: anywhere;
}}
.entry-title {{
  margin: 0 0 6px;
  font: 500 1.02rem/1.4 var(--mono);
  overflow-wrap: anywhere;
  word-break: break-word;
}}
.entry-title a {{
  color: var(--fg);
  text-decoration: underline;
  text-decoration-color: var(--signal);
  text-underline-offset: 3px;
}}
.entry-title a:hover {{
  color: var(--signal-ink);
}}
.prose {{
  margin: 0;
  font: 400 0.98rem/1.65 var(--sans);
  color: var(--fg);
  max-width: 68ch;
  overflow-wrap: anywhere;
  word-break: break-word;
}}
.sources {{
  margin-top: 8px;
  font: 400 0.76rem/1.5 var(--mono);
  color: var(--muted);
  overflow-wrap: anywhere;
  word-break: break-word;
}}
.sources-lbl {{
  text-transform: uppercase;
  letter-spacing: 0.08em;
}}
.sources a, .inline-cta {{
  color: var(--signal-ink);
  text-decoration: underline;
  text-underline-offset: 2px;
  overflow-wrap: anywhere;
  word-break: break-word;
}}
footer.foot {{
  border-top: 1px dashed var(--soft);
  padding: 18px 0 36px;
  font: 400 0.76rem/1.5 var(--mono);
  color: var(--muted);
}}
.foot-row {{
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}}
@media (max-width: 600px) {{
  .wrap {{ padding: 0 14px; }}
  header.hero {{ padding: 22px 0 18px; }}
  .strip {{ padding: 10px 14px; }}
  .panel-body {{ padding: 4px 14px; }}
}}
</style>{icons_style_html}
</head>
<body>
  <header class="hero dots">
    <div class="wrap">
      <div class="eyebrow"><span class="led" aria-hidden="true"></span><span>Updated {updated_iso} &middot; {updated_human}</span></div>
      <h1 class="title">{masthead_ico}<span class="prompt" aria-hidden="true">&gt; </span>{pub}<span class="cursor" aria-hidden="true"> &#9608;</span></h1>
      <div class="meta-row">{total} {'entry' if total == 1 else 'entries'}</div>
    </div>
  </header>
  <main class="wrap">
{try_first_html}{chr(10).join(month_sections)}
  </main>
  <footer class="foot">
    <div class="wrap foot-row">
      <span>{pub} // Updated {updated_iso}</span>
      {feedback_html}
    </div>
  </footer>
</body>
</html>
"""


def digest(data: dict, since: str, until: str | None = None) -> dict:
    """Build a render_newsletter.py input dict from entries in [since, until]."""
    clean = _validate_data(data)
    since_iso = _validate_iso_date(since, "digest", "since")
    until_iso = _validate_iso_date(until, "digest", "until") if until is not None else None

    in_window = [
        entry
        for entry in clean["entries"]
        if entry["date"] >= since_iso and (until_iso is None or entry["date"] <= until_iso)
    ]
    if not in_window:
        end_label = until_iso or "latest"
        raise ChangelogError(f"digest: no entries in window {since_iso}..{end_label}")

    shipped: list[dict] = []
    for entry in in_window:
        item: dict = {
            "title": entry["title"],
            "summary": entry["summary"],
            "action_label": "Open",
            "action_url": entry["url"],
            "sources": [dict(src) for src in entry["sources"]],
        }
        if entry["tag"]:
            item["tag"] = entry["tag"]
        shipped.append(item)

    result: dict = {
        "publication": clean["publication"],
        "issue": since_iso[:7],
        "date": until_iso or in_window[0]["date"],
        "shipped": shipped,
    }
    if clean["brand_explicit"]:
        result["brand"] = clean["brand"]
    if clean["feedback_url"]:
        result["feedback_url"] = clean["feedback_url"]
    return result


def _sanitize_slack_title(title: str) -> str:
    neutralized = _sanitize_slack_text(title)
    if neutralized and not (len(neutralized) >= 2 and neutralized[1].isupper()):
        neutralized = neutralized[0].lower() + neutralized[1:]
    return neutralized


def _format_slack_list_title(title: str) -> str:
    neutralized = _sanitize_slack_text(title)
    if neutralized:
        neutralized = neutralized[0].upper() + neutralized[1:]
    return neutralized.replace("\\", "\\\\").replace("[", "\\[").replace("]", "\\]")


def _format_slack_hook(summary: str) -> str:
    neutralized = _sanitize_slack_text(summary)
    hook = neutralized.split(". ", 1)[0].removesuffix(".").rstrip()
    if hook and not (len(hook) >= 2 and hook[1].isupper()):
        hook = hook[0].lower() + hook[1:]
    return hook


def _sanitize_slack_url(url: str) -> str:
    clean = WHITESPACE_RE.sub("%20", url.strip())
    return _neutralize_mentions(clean)


def _sanitize_slack_link_url(url: str) -> str:
    return _sanitize_slack_url(url).replace("\\", "%5C").replace("(", "%28").replace(")", "%29")


def slack(
    data: dict,
    since: str,
    until: str | None = None,
    kind: str = "daily",
    page_url: str | None = None,
    style: str = "list",
) -> str:
    """Build a short paste-ready Slack channel message in Alex's voice."""
    clean = _validate_data(data)
    since_iso = _validate_iso_date(since, "slack", "since")
    until_iso = _validate_iso_date(until, "slack", "until") if until is not None else None
    if kind not in ("daily", "weekly"):
        raise ChangelogError(f"slack: 'kind' must be 'daily' or 'weekly', got {kind!r}")
    if style not in ("sentence", "list"):
        raise ChangelogError(f"slack: 'style' must be 'sentence' or 'list', got {style!r}")

    try:
        validated_page_url = _opt_url({"page_url": page_url}, "page_url", "slack")
    except NewsletterError as exc:
        raise ChangelogError(str(exc)) from exc

    in_window = [
        entry
        for entry in clean["entries"]
        if entry["date"] >= since_iso and (until_iso is None or entry["date"] <= until_iso)
    ]
    if not in_window:
        end_label = until_iso or "latest"
        raise ChangelogError(f"slack: no entries in window {since_iso}..{end_label}")

    if style == "list":
        if not validated_page_url:
            raise ChangelogError("slack: 'page_url' is required for list style")
    elif not (kind == "daily" and len(in_window) == 1) and not validated_page_url:
        raise ChangelogError("slack: 'page_url' is required except for daily with 1 entry")

    in_window = sorted(in_window, key=lambda item: (item["rank"] is None, item["rank"] or 0))
    if style == "list":
        header = "Hey all, this week we shipped:" if kind == "weekly" else "Hey all, today we shipped:"
        bullets: list[str] = []
        for entry in in_window[:5]:
            prefix = f"- {entry['emoji']} " if entry["emoji"] else "- "
            title_md = _format_slack_list_title(entry["title"])
            url_md = _sanitize_slack_link_url(entry["ui_url"] or entry["url"])
            hook = entry["hook"] if entry["hook"] is not None else _format_slack_hook(entry["summary"])
            bullets.append(f"{prefix}[{title_md}]({url_md}): {hook}".rstrip())
        parts = [header, "\n".join(bullets)]
        more = len(in_window) - 5
        if clean["slack_ask"]:
            ask_line = f"Plus {more} more. {clean['slack_ask']}" if more > 0 else clean["slack_ask"]
            parts.extend([ask_line, "Full list:"])
        else:
            parts.append(f"Plus {more} more. Full list:" if more > 0 else "Full list:")
        parts.append(_sanitize_slack_url(validated_page_url).rstrip())
        return "\n\n".join(parts) + "\n"

    titles = [_sanitize_slack_title(entry["title"]) for entry in in_window]
    count = len(titles)

    if kind == "daily":
        if count == 1:
            lead = f"Shipped {titles[0]}:"
            link = _sanitize_slack_url(in_window[0]["url"])
        elif count == 2:
            lead = f"Shipped {titles[0]} and {titles[1]} today. Changelog:"
            link = _sanitize_slack_url(validated_page_url)
        elif count == 3:
            lead = f"Shipped {titles[0]}, {titles[1]} and {titles[2]} today. Changelog:"
            link = _sanitize_slack_url(validated_page_url)
        else:
            lead = f"Shipped {titles[0]}, {titles[1]} and {count - 2} more today. Changelog:"
            link = _sanitize_slack_url(validated_page_url)
    else:
        if count == 1:
            items = titles[0]
        elif count == 2:
            items = f"{titles[0]} and {titles[1]}"
        elif count == 3:
            items = f"{titles[0]}, {titles[1]} and {titles[2]}"
        else:
            items = f"{titles[0]}, {titles[1]} and {titles[2]}, plus {count - 3} more"
        lead = f"Hey all, this week we shipped {items}. Full list:"
        link = _sanitize_slack_url(validated_page_url)

    return f"{lead.rstrip()}\n\n{link.rstrip()}\n"


def teams(
    data: dict,
    since: str,
    until: str | None = None,
    kind: str = "daily",
    page_url: str | None = None,
) -> str:
    """Build a plain-text paste-ready Teams channel message (no Markdown links or backticks)."""
    clean = _validate_data(data)
    since_iso = _validate_iso_date(since, "teams", "since")
    until_iso = _validate_iso_date(until, "teams", "until") if until is not None else None
    if kind not in ("daily", "weekly"):
        raise ChangelogError(f"teams: 'kind' must be 'daily' or 'weekly', got {kind!r}")

    try:
        validated_page_url = _opt_url({"page_url": page_url}, "page_url", "teams")
    except NewsletterError as exc:
        raise ChangelogError(str(exc)) from exc
    if not validated_page_url:
        raise ChangelogError("teams: 'page_url' is required")

    in_window = [
        entry
        for entry in clean["entries"]
        if entry["date"] >= since_iso and (until_iso is None or entry["date"] <= until_iso)
    ]
    if not in_window:
        end_label = until_iso or "latest"
        raise ChangelogError(f"teams: no entries in window {since_iso}..{end_label}")

    in_window = sorted(in_window, key=lambda item: (item["rank"] is None, item["rank"] or 0))
    header = "Hey all, this week we shipped:" if kind == "weekly" else "Hey all, today we shipped:"
    bullets: list[str] = []
    for entry in in_window[:5]:
        prefix = f"• {entry['emoji']} " if entry["emoji"] else "• "
        title_txt = _format_slack_list_title(entry["title"]).replace("`", "")
        url_txt = _sanitize_slack_url(entry["ui_url"] or entry["url"]).rstrip()
        hook = (entry["hook"] if entry["hook"] is not None else _format_slack_hook(entry["summary"])).replace("`", "")
        bullets.append(f"{prefix}{title_txt}: {hook}\n  {url_txt}".rstrip())
    parts = [header, "\n".join(bullets)]
    more = len(in_window) - 5
    if clean["slack_ask"]:
        ask_line = f"Plus {more} more. {clean['slack_ask']}" if more > 0 else clean["slack_ask"]
        parts.append(ask_line)
        parts.append(f"Full list:\n{_sanitize_slack_url(validated_page_url).rstrip()}")
    else:
        lead_full = f"Plus {more} more.\n\nFull list:" if more > 0 else "Full list:"
        parts.append(f"{lead_full}\n{_sanitize_slack_url(validated_page_url).rstrip()}")
    return "\n\n".join(parts) + "\n"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Render a rolling changelog HTML page, newsletter digest JSON, or Slack message."
    )
    parser.add_argument("--input", required=True, help="Path to changelog.json")
    parser.add_argument("--out", help="Path to write rendered HTML page")
    parser.add_argument("--digest-since", help="Window start date (YYYY-MM-DD) for newsletter digest")
    parser.add_argument("--digest-until", help="Optional window end date (YYYY-MM-DD) for digest")
    parser.add_argument("--out-digest", help="Path to write newsletter digest JSON")
    parser.add_argument("--slack-since", help="Window start date (YYYY-MM-DD) for Slack message")
    parser.add_argument("--slack-until", help="Optional window end date (YYYY-MM-DD) for Slack message")
    parser.add_argument(
        "--slack-kind",
        choices=("daily", "weekly"),
        default="daily",
        help="Slack message kind: daily or weekly (default: daily)",
    )
    parser.add_argument(
        "--slack-style",
        choices=("sentence", "list"),
        default="list",
        help="Slack message style: list or sentence (default: list)",
    )
    parser.add_argument("--page-url", help="Shared changelog URL for Slack/Teams messages")
    parser.add_argument("--out-slack", help="Path to write paste-ready Slack message")
    parser.add_argument("--out-teams", help="Path to write paste-ready Teams plain-text message")

    try:
        args = parser.parse_args(argv)
    except SystemExit as exc:
        return int(exc.code) if isinstance(exc.code, int) else 2

    want_render = bool(args.out)
    want_digest = bool(args.digest_since or args.out_digest)
    want_slack = bool(args.out_slack)
    want_teams = bool(args.out_teams)
    want_msg = bool(args.slack_since or args.slack_until or args.page_url or want_slack or want_teams)
    if not want_render and not want_digest and not want_msg:
        print(
            "error: pass --out, --digest-since with --out-digest, or --slack-since with --out-slack/--out-teams",
            file=sys.stderr,
        )
        return 2
    if want_digest and (not args.digest_since or not args.out_digest):
        print("error: --digest-since and --out-digest must be provided together", file=sys.stderr)
        return 2
    if want_msg and (not args.slack_since or not (want_slack or want_teams)):
        print("error: --slack-since must be paired with --out-slack and/or --out-teams", file=sys.stderr)
        return 2

    try:
        input_path = Path(args.input)
        raw_text = input_path.read_text(encoding="utf-8")
        data = json.loads(raw_text)
        html_out = render(data, base_dir=input_path.resolve().parent) if want_render else None
        digest_out = digest(data, args.digest_since, args.digest_until) if want_digest else None
        slack_out = (
            slack(
                data,
                args.slack_since,
                args.slack_until,
                args.slack_kind,
                args.page_url,
                style=args.slack_style,
            )
            if want_slack
            else None
        )
        teams_out = (
            teams(
                data,
                args.slack_since,
                args.slack_until,
                args.slack_kind,
                args.page_url,
            )
            if want_teams
            else None
        )
    except (OSError, ValueError, ChangelogError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 2

    if html_out is not None and args.out:
        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(html_out, encoding="utf-8")

    if digest_out is not None and args.out_digest:
        digest_path = Path(args.out_digest)
        digest_path.parent.mkdir(parents=True, exist_ok=True)
        digest_path.write_text(json.dumps(digest_out, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")

    if slack_out is not None and args.out_slack:
        slack_path = Path(args.out_slack)
        slack_path.parent.mkdir(parents=True, exist_ok=True)
        slack_path.write_text(slack_out, encoding="utf-8")
        sys.stdout.write(slack_out)

    if teams_out is not None and args.out_teams:
        teams_path = Path(args.out_teams)
        teams_path.parent.mkdir(parents=True, exist_ok=True)
        teams_path.write_text(teams_out, encoding="utf-8")
        sys.stdout.write(teams_out)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

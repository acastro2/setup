#!/usr/bin/env python3
"""Render Ops Console HTML slides (1920x1080 each) from a JSON spec.

Usage:
  python3 deck-template.py --input deck.json --output deck.html [--scenes out/scenes.fragment.html]
  python3 deck-template.py --example deck-example.html
"""
from __future__ import annotations

import argparse
import html
import json
import re
from pathlib import Path
from typing import Any

BRANDS: dict[str, dict[str, str]] = {
    "ops-orange": {"signal": "#DA4800", "ink": "#A22B00", "on": "#111111", "strip": "#FF8642"},
    "blue": {"signal": "#2563EB", "ink": "#1C59E0", "on": "#FFFFFF", "strip": "#6A9BFD"},
    "teal": {"signal": "#0E9488", "ink": "#0C7066", "on": "#111111", "strip": "#41B3A6"},
    "cyan": {"signal": "#0891B2", "ink": "#056E88", "on": "#111111", "strip": "#3BAECF"},
    "green": {"signal": "#199A52", "ink": "#05743A", "on": "#111111", "strip": "#44B86F"},
    "amber": {"signal": "#BD760A", "ink": "#8F5702", "on": "#111111", "strip": "#D78B2A"},
    "red": {"signal": "#D92D20", "ink": "#C8140B", "on": "#FFFFFF", "strip": "#F66E5D"},
    "indigo": {"signal": "#4F46E5", "ink": "#4F46E5", "on": "#FFFFFF", "strip": "#8792FF"},
    "violet": {"signal": "#7C3AED", "ink": "#7936E9", "on": "#FFFFFF", "strip": "#A486FD"},
    "pink": {"signal": "#DB2777", "ink": "#C30265", "on": "#FFFFFF", "strip": "#F06A99"},
    "graphite": {"signal": "#52525B", "ink": "#52525B", "on": "#FFFFFF", "strip": "#9D9DA7"},
}

TRIANGLE_ALERT_SVG = (
    '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3" />'
    '<path d="M12 9v4" /><path d="M12 17h.01" />'
)

CSS_TEMPLATE = """
:root{{--sig:{signal};--ink:{ink};--on:{on};--strip:{strip};--bg:#EAEAE7;--dot:#C9C9C5;--surface:#F5F5F2;--sunken:#E0E0DC;
--fg:#141414;--muted:#575757;--line:#141414;--soft:#C4C4BF;--ok:#1A7F37;--warn:#8A5A00;--crit:#C62531;
--signal:{signal};--signal-ink:{ink};--on-signal:{on};--info:#4A5568;
--mono:"JetBrains Mono",Menlo,Consolas,ui-monospace,monospace;--sans:Inter,"Segoe UI",system-ui,-apple-system,Arial,sans-serif}}
*{{box-sizing:border-box;margin:0;padding:0}}
body{{background:#777;font-family:var(--mono);color:var(--fg)}}
.slide{{width:1920px;height:1080px;position:relative;overflow:hidden;background-color:var(--bg);
 background-image:radial-gradient(var(--dot) 1px,transparent 1.6px);background-size:22px 22px;margin:0 auto 40px;padding:88px 96px 0}}
.cover{{background:var(--sig);color:var(--on);display:flex;flex-direction:column;justify-content:center}}
.eyebrow{{font:500 22px var(--mono);letter-spacing:.1em;text-transform:uppercase;display:flex;align-items:center;gap:14px}}
.eyebrow:before{{content:"";width:14px;height:14px;border-radius:50%;background:currentColor}}
.cover h1{{font:500 104px/1.08 var(--mono);letter-spacing:-.03em;margin:36px 0 32px;max-width:1500px;text-wrap:balance}}
.cur{{display:inline-block;width:.55em;height:.9em;background:currentColor;vertical-align:-.08em;margin-left:.12em}}
.cover .lead{{font:400 40px/1.45 var(--sans);max-width:1450px;opacity:.95}}
.cover .lead b{{font-weight:700}}
h2{{font:500 58px/1.12 var(--mono);letter-spacing:-.03em;max-width:1728px;text-wrap:balance}}
h2 .p{{color:var(--ink)}}
.sub{{font:400 30px/1.4 var(--sans);color:var(--muted);margin-top:18px;max-width:1600px;text-wrap:balance}}
.foot{{position:absolute;left:0;right:0;bottom:0;height:58px;background:var(--surface);border-top:2px dashed var(--soft);
 display:flex;align-items:center;justify-content:space-between;padding:0 96px;font:500 20px var(--mono);letter-spacing:.1em;text-transform:uppercase;color:var(--muted)}}
.cover .foot{{background:transparent;border-top:2px dashed rgba(255,255,255,.45);color:rgba(255,255,255,.85)}}
.foot .mid{{color:var(--ink)}} .cover .foot .mid{{color:var(--on)}}
.panel{{background:var(--surface);border:2px dashed var(--line);border-radius:3px;overflow:hidden}}
.strip{{background:var(--fg);color:var(--bg);font:500 22px var(--mono);letter-spacing:.1em;text-transform:uppercase;padding:12px 22px}}
.strip i{{font-style:normal;color:var(--strip)}}
.pbody{{padding:22px 26px}}
.stats{{display:grid;grid-template-columns:repeat(3,1fr);gap:28px;margin-top:32px}}
.stat .v{{font:500 84px/1 var(--mono);letter-spacing:-.03em;font-variant-numeric:tabular-nums}}
.stat .c{{font:400 26px/1.35 var(--sans);color:var(--muted);margin-top:12px}}
.bars{{padding:16px 26px 12px}}
.legend{{display:flex;gap:30px;margin-top:10px;padding-top:10px;border-top:2px dashed var(--soft);font:400 20px var(--sans);color:var(--muted)}}
.lg i{{display:inline-block;width:18px;height:18px;border-radius:3px;margin-right:9px;vertical-align:-3px}}
.ic{{color:var(--ink);display:inline-block}}
.bar{{display:grid;grid-template-columns:740px 1fr 110px 110px;align-items:center;gap:18px;height:28px;font:400 21px var(--mono)}}
.bar.no-note{{grid-template-columns:740px 1fr 110px}}
.bar b{{font-weight:700}}.bar .t{{height:19px;background:var(--sig);border-radius:3px}}
.bar .n{{text-align:right;font-variant-numeric:tabular-nums;font-weight:500}}.bar .ai{{color:var(--ink)}}
ul.b{{list-style:none}} ul.b li{{font:400 34px/1.4 var(--sans);padding-left:46px;position:relative;margin-bottom:22px}}
ul.b li:before{{content:"→";position:absolute;left:0;color:var(--ink);font-family:var(--mono)}}
ul.l li{{font-size:44px;margin-bottom:38px;padding-left:56px}}
ul.vis li{{font-size:32px;margin-bottom:26px}}ul.vis li b{{font-weight:700}}
.alert{{border:2px solid var(--warn);background:#EFE6D2;border-radius:3px;padding:22px 28px;font:400 28px/1.4 var(--sans)}}
.alert.sm{{margin-top:16px;padding:10px 14px;font:400 19px/1.35 var(--sans);border-width:1.5px}}
.alert.sm b svg{{vertical-align:-3px}}.alert b{{font-family:var(--mono);color:var(--warn);letter-spacing:.04em}}
.alert b svg{{display:inline-block;margin:0 6px 0 0;vertical-align:-4px}}
.grid3{{display:grid;grid-template-columns:repeat(3,1fr);gap:28px;margin-top:34px}}
.split{{display:grid;grid-template-columns:1.25fr .75fr;gap:40px;margin-top:26px}}
mark.ph{{background:#FFE58F;color:#8A5A00;font-weight:700;padding:0 6px;border-radius:3px}}
.scn{{display:flex;align-items:center;justify-content:center;background:var(--bg);background-image:radial-gradient(var(--dot) 1px,transparent 1.6px);background-size:22px 22px}}
.scn .sc text,.scn svg text{{font-family:var(--mono)}}
.hero{{display:grid;grid-template-columns:820px 1fr;gap:40px;align-items:center;height:900px}}
.hero h1{{font-size:84px;margin:30px 0 0}}
.hero .scn{{border-radius:3px;border:2px solid rgba(255,255,255,.5);height:760px;padding:10px;color:var(--fg)}}
.bigstat{{display:grid;grid-template-columns:1fr 1fr;gap:28px;margin-top:22px}}
.bigstat .v{{font:500 96px/1 var(--mono);letter-spacing:-.03em;color:var(--ink)}}
.bigstat .c{{font:400 28px/1.35 var(--sans);color:var(--fg);margin-top:10px}}
b.hl{{color:var(--ink);font-weight:700}}
.note{{font:400 26px/1.4 var(--sans);color:var(--muted);margin-top:18px}}
.win .wtop{{display:flex;align-items:center;justify-content:space-between;gap:10px}}
.win .wimg{{flex:0 1 300px;min-width:0;overflow:hidden;height:250px;display:flex;align-items:center;border-radius:3px;background-color:transparent}}
.win .v{{font:500 88px/1 var(--mono);letter-spacing:-.03em;color:var(--ink)}}
.win .c{{font:600 30px/1.3 var(--sans);margin:10px 0 22px}}
.win ul.b li{{font-size:27px;margin-bottom:14px;padding-left:38px}}
.chips{{display:flex;flex-wrap:wrap;gap:10px 22px;font:400 21px var(--sans);color:var(--muted);margin-top:14px}}
.chips b{{font:700 21px var(--mono);color:var(--fg);margin-right:6px}}
"""

E = html.escape


def ph(text: str) -> str:
    return re.sub(r"(\[[A-Z0-9 ,/_-]+\])", r'<mark class="ph">\1</mark>', E(text))


def rich_inline(text: str) -> str:
    """Escape text while allowing **bold** and [PLACEHOLDERS]."""
    parts = re.split(r"(\*\*[^*]+\*\*)", text)
    out: list[str] = []
    for part in parts:
        if part.startswith("**") and part.endswith("**") and len(part) > 4:
            out.append(f"<b>{ph(part[2:-2])}</b>")
        else:
            out.append(ph(part))
    return "".join(out)


def strip_html(text: str) -> str:
    if "//" in text:
        head, tail = text.split("//", 1)
        return f"{E(head.strip())} <i>// {E(tail.strip())}</i>"
    return E(text)


def alert_icon(px: int = 20) -> str:
    return (
        f'<svg class="ic" viewBox="0 0 24 24" width="{px}" height="{px}" fill="none" '
        f'stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" '
        f'aria-hidden="true">{TRIANGLE_ALERT_SVG}</svg>'
    )


def title_detail(label: str) -> str:
    if ": " in label:
        title, detail = label.split(": ", 1)
        return f"<b>{E(title)}:</b> {ph(detail)}"
    return ph(label)


def render_alert(alert: dict[str, str], small: bool = False) -> str:
    cls = "alert sm" if small else "alert"
    label = E(alert.get("label", "WARN"))
    return f'<div class="{cls}"><b>{alert_icon(20)} {label} //</b> {rich_inline(alert["text"])}</div>'


def scene_slot(scene: dict[str, Any] | str, default_w: int = 820) -> str:
    if isinstance(scene, str):
        return f'<div data-scene="{E(scene)}" style="width:{default_w}px"></div>'
    sid = E(scene["id"])
    w = scene.get("width", default_w)
    zoom = f";zoom:{scene['zoom']}" if "zoom" in scene else ""
    return f'<div data-scene="{sid}" style="width:{w}px{zoom}"></div>'


def render_slide(slide: dict[str, Any], index: int, meta: dict[str, Any]) -> str:
    stype = slide["type"]
    foot = (
        f'<div class="foot"><span>{E(meta.get("owner", ""))}</span>'
        f'<span class="mid">{E(meta.get("subtitle", meta.get("title", "")))}</span>'
        f'<span>{index:02d}</span></div>'
    )
    sid = f"s{index}"

    if stype == "cover":
        eyebrow = f'<div class="eyebrow">{E(slide["eyebrow"])}</div>' if slide.get("eyebrow") else ""
        lead = f'<div class="lead">{rich_inline(slide["lead"])}</div>' if slide.get("lead") else ""
        if slide.get("scene"):
            body = (
                f'<div class="hero"><div>{eyebrow}<h1>{ph(slide["title"])}<span class="cur"></span></h1>{lead}</div>'
                f'<div class="scn">{scene_slot(slide["scene"], 820)}</div></div>'
            )
        else:
            body = f'{eyebrow}<h1>{ph(slide["title"])}<span class="cur"></span></h1>{lead}'
        return f'<section class="slide cover" id="{sid}">{body}{foot}</section>'

    if stype == "closing":
        eyebrow = f'<div class="eyebrow">{E(slide["eyebrow"])}</div>' if slide.get("eyebrow") else ""
        lead_raw = slide.get("lead", [])
        if isinstance(lead_raw, list):
            lead_html = "<br>".join(rich_inline(line) for line in lead_raw)
        else:
            lead_html = rich_inline(str(lead_raw))
        return (
            f'<section class="slide cover" id="{sid}">{eyebrow}'
            f'<h1>{ph(slide["title"])}<span class="cur"></span></h1>'
            f'<div class="lead">{lead_html}</div>{foot}</section>'
        )

    h2 = f'<h2><span class="p">&gt; </span>{ph(slide["title"])}</h2>'

    if stype == "data":
        stats_html = []
        for st in slide.get("stats", []):
            al = render_alert(st["alert"], small=True) if st.get("alert") else ""
            stats_html.append(
                f'<div class="panel stat"><div class="strip">{strip_html(st["strip"])}</div>'
                f'<div class="pbody"><div class="v">{E(str(st["value"]))}</div>'
                f'<div class="c">{rich_inline(st["caption"])}</div>{al}</div></div>'
            )
        chart = slide["chart"]
        rows = chart["rows"]
        mx = chart.get("max") or max(r["value"] for r in rows) or 1
        has_note = any(r.get("note") is not None for r in rows)
        bar_cls = "bar" if has_note else "bar no-note"
        bars_html = []
        for r in rows:
            pct = 100.0 * float(r["value"]) / float(mx)
            color = E(r.get("color", "var(--sig)"))
            val_txt = E(str(r.get("display", f"{r['value']} {r.get('unit', '')}".strip())))
            note_html = f'<span class="n ai">{E(str(r["note"]))}</span>' if has_note else ""
            bars_html.append(
                f'<div class="{bar_cls}"><span>{title_detail(r["label"])}</span>'
                f'<div><div class="t" style="width:{pct:.1f}%;background:{color}"></div></div>'
                f'<span class="n">{val_txt}</span>{note_html}</div>'
            )
        legend_items = "".join(
            f'<span class="lg"><i style="background:{E(lg["color"])}"></i>{E(lg["name"])}</span>'
            for lg in chart.get("legend", [])
        )
        legend_html = f'<div class="legend">{legend_items}</div>' if legend_items else ""
        return (
            f'<section class="slide" id="{sid}">{h2}'
            f'<div class="stats">{"".join(stats_html)}</div>'
            f'<div class="panel" style="margin-top:22px"><div class="strip">{strip_html(chart["strip"])}</div>'
            f'<div class="bars">{"".join(bars_html)}{legend_html}</div></div>{foot}</section>'
        )

    if stype == "pipeline":
        sc = slide.get("scene")
        scn_box = (
            f'<div class="panel scn" style="margin-top:26px;height:{sc.get("height", 440) if isinstance(sc, dict) else 440}px;padding:6px 10px">'
            f'{scene_slot(sc, 1000)}</div>'
            if sc
            else ""
        )
        cards = "".join(
            f'<div class="panel"><div class="strip">{strip_html(c["strip"])}</div>'
            f'<div class="pbody"><div class="v">{E(str(c["value"]))}</div>'
            f'<div class="c">{rich_inline(c["caption"])}</div></div></div>'
            for c in slide.get("cards", [])
        )
        note = f'<div class="note">{rich_inline(slide["note"])}</div>' if slide.get("note") else ""
        return (
            f'<section class="slide" id="{sid}">{h2}{scn_box}'
            f'<div class="bigstat">{cards}</div>{note}{foot}</section>'
        )

    if stype == "split":
        sc = slide.get("scene")
        chips = "".join(
            f'<span><b>{E(ch["code"])}</b>{E(ch["label"])}</span>' for ch in slide.get("chips", [])
        )
        chips_html = f'<div class="chips">{chips}</div>' if chips else ""
        left = (
            f'<div><div class="panel scn" style="height:640px;padding:6px 10px">'
            f'{scene_slot(sc, 1010) if sc else ""}</div>{chips_html}</div>'
        )
        right_cards = []
        for idx, st in enumerate(slide.get("stats", [])):
            mt = ' style="margin-top:22px"' if idx else ""
            right_cards.append(
                f'<div class="panel stat"{mt}><div class="strip">{strip_html(st["strip"])}</div>'
                f'<div class="pbody"><div class="v">{E(str(st["value"]))}</div>'
                f'<div class="c">{rich_inline(st["caption"])}</div></div></div>'
            )
        return (
            f'<section class="slide" id="{sid}">{h2}'
            f'<div class="split">{left}<div>{"".join(right_cards)}</div></div>{foot}</section>'
        )

    if stype == "cards":
        cols = []
        for col in slide.get("columns", []):
            wimg = (
                f'<div class="wimg scn"><div data-scene="{E(col["scene"])}" style="width:100%"></div></div>'
                if col.get("scene")
                else ""
            )
            bullets = "".join(f"<li>{rich_inline(b)}</li>" for b in col.get("bullets", []))
            cols.append(
                f'<div class="panel win"><div class="strip">{strip_html(col["strip"])}</div>'
                f'<div class="pbody"><div class="wtop"><div class="v">{E(str(col["value"]))}</div>{wimg}</div>'
                f'<div class="c">{rich_inline(col["caption"])}</div>'
                f'<ul class="b">{bullets}</ul></div></div>'
            )
        return (
            f'<section class="slide" id="{sid}">{h2}'
            f'<div class="grid3">{"".join(cols)}</div>{foot}</section>'
        )

    if stype == "list":
        lis = []
        for item in slide.get("items", []):
            if isinstance(item, dict) and item.get("title"):
                lis.append(f'<li><b>{E(item["title"])}:</b> {rich_inline(item["text"])}</li>')
            elif isinstance(item, dict):
                lis.append(f'<li>{rich_inline(item["text"])}</li>')
            else:
                lis.append(f"<li>{rich_inline(str(item))}</li>")
        alert_html = (
            f'<div style="margin-top:26px">{render_alert(slide["alert"])}</div>'
            if slide.get("alert")
            else ""
        )
        return (
            f'<section class="slide" id="{sid}">{h2}'
            f'<div class="panel" style="margin-top:34px"><div class="strip">{strip_html(slide["strip"])}</div>'
            f'<div class="pbody" style="padding:30px 34px"><ul class="b vis">{"".join(lis)}</ul></div></div>'
            f'{alert_html}{foot}</section>'
        )

    if stype == "bullets":
        lis = "".join(f"<li>{rich_inline(item)}</li>" for item in slide.get("items", []))
        return (
            f'<section class="slide" id="{sid}">{h2}'
            f'<ul class="b l" style="margin-top:44px">{lis}</ul>{foot}</section>'
        )

    raise ValueError(f"Unsupported slide type: {stype!r}")


def build_deck(spec: dict[str, Any], scenes_fragment: str = "") -> str:
    meta = spec.get("meta", {})
    brand_spec = meta.get("brand", "ops-orange")
    if isinstance(brand_spec, str):
        if brand_spec not in BRANDS:
            raise ValueError(f"Unknown brand preset {brand_spec!r}. Options: {', '.join(sorted(BRANDS))}")
        brand = BRANDS[brand_spec]
    else:
        brand = {
            "signal": brand_spec["signal"],
            "ink": brand_spec.get("ink", brand_spec["signal"]),
            "on": brand_spec.get("on", "#FFFFFF"),
            "strip": brand_spec.get("strip", brand_spec["signal"]),
        }
    css = CSS_TEMPLATE.format(**brand)
    slides_html = "\n".join(render_slide(s, i, meta) for i, s in enumerate(spec["slides"], 1))
    title = E(meta.get("title", "Presentation"))
    return (
        f'<!doctype html><html><head><meta charset="utf-8"><title>{title}</title>'
        f"<style>{css}</style></head><body>\n{slides_html}\n{scenes_fragment}</body></html>\n"
    )


def example_spec() -> dict[str, Any]:
    return {
        "meta": {
            "title": "Q3 platform delivery review",
            "owner": "Platform Engineering",
            "subtitle": "Delivery impact // Jul 1 to Sep 30",
            "brand": "ops-orange",
        },
        "slides": [
            {
                "type": "cover",
                "eyebrow": "Platform Engineering // Q3 review",
                "title": "6 core services shipped in 90 days",
            },
            {
                "type": "data",
                "title": "32 eng-weeks saved vs baseline estimates",
                "stats": [
                    {"strip": "Shipped", "value": "6", "caption": "production capabilities"},
                    {
                        "strip": "Spend // quarter",
                        "value": "$18.4k",
                        "caption": "tooling and compute",
                        "alert": {"label": "WARN", "text": "**$3.2k** came from an unguarded retry job in August."},
                    },
                    {"strip": "Baseline // team of 6", "value": "5 to 11 mo", "caption": "floor to typical estimate"},
                ],
                "chart": {
                    "strip": "Delivered // baseline weeks and tracked spend ($2.1k untied)",
                    "legend": [
                        {"name": "Developer tools", "color": "#17B6A8"},
                        {"name": "Platform delivery", "color": "#0961BB"},
                        {"name": "Security", "color": "#7347AF"},
                        {"name": "Operations", "color": "#A43068"},
                    ],
                    "rows": [
                        {"label": "Catalog: service index and search", "value": 18, "unit": "wk", "color": "#17B6A8", "note": "$3.8k"},
                        {"label": "Templates: one-command service setup", "value": 24, "unit": "wk", "color": "#0961BB", "note": "$4.1k"},
                        {"label": "Deploy pipeline: automated canary gates", "value": 20, "unit": "wk", "color": "#0961BB", "note": "$3.2k"},
                        {"label": "Policy checks: boundary auth at ingress", "value": 16, "unit": "wk", "color": "#7347AF", "note": "$2.9k"},
                        {"label": "Token audit: scoped short-lived creds", "value": 12, "unit": "wk", "color": "#7347AF", "note": "$1.1k"},
                        {"label": "Telemetry: SLO alerts and dashboards", "value": 14, "unit": "wk", "color": "#A43068", "note": "$1.2k"},
                    ],
                },
            },
            {
                "type": "pipeline",
                "title": "How the 5 to 11 month estimate was built",
                "cards": [
                    {"strip": "Floor // lean senior team", "value": "5 mo", "caption": "**62 eng-weeks** for a team of 6"},
                    {"strip": "Typical // mixed team", "value": "11 mo", "caption": "**104 eng-weeks** for a team of 6"},
                ],
                "note": "Calendar months follow the critical dependency path. Verified as of [REVIEW DATE].",
            },
            {
                "type": "split",
                "title": "19 teams already build on the platform",
                "chips": [
                    {"code": "GW", "label": "API Gateway"},
                    {"code": "BL", "label": "Build Runner"},
                    {"code": "CT", "label": "Catalog"},
                ],
                "stats": [
                    {"strip": "Teams building", "value": "19", "caption": "**410 commits** in Q3"},
                    {"strip": "Requests // 7 days", "value": "48.2k", "caption": "across **86 engineers**"},
                    {"strip": "Services live", "value": "14", "caption": "**11** owned by product teams"},
                ],
            },
            {
                "type": "cards",
                "title": "Operational work in the same 90 days",
                "columns": [
                    {
                        "strip": "Standards",
                        "value": "42",
                        "caption": "architecture records merged",
                        "bullets": ["Ingress policy spec approved", "Deprecated queue format retired", "Runbook checks added to CI"],
                    },
                    {
                        "strip": "Adoption",
                        "value": "19",
                        "caption": "product teams onboarded",
                        "bullets": ["**14 services** using new template", "Median setup down to 2 hours", "Zero manual IAM tickets"],
                    },
                    {
                        "strip": "Reliability",
                        "value": "99.9%",
                        "caption": "gateway uptime in Q3",
                        "bullets": ["Canary caught 3 bad rollouts", "Mean recovery under 8 minutes", "Alert noise cut by half"],
                    },
                ],
            },
            {
                "type": "list",
                "title": "Q4 goals",
                "strip": "Draft priorities // for review",
                "items": [
                    {"title": "Self-serve rollbacks", "text": "any service owner reverts a bad release in one click"},
                    {"title": "Shared test data", "text": "seeded sandbox fixtures for every new repo"},
                    "[MORE GOALS]",
                ],
            },
            {
                "type": "closing",
                "eyebrow": "Next step",
                "title": "Fund Q4 rollout across all teams",
                "lead": ["Approve shared sandbox accounts and **2 platform engineers**.", "Target start: **[START DATE]**."],
            },
        ],
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Build Ops Console HTML slides from JSON.")
    parser.add_argument("--input", type=Path, help="Input deck JSON path")
    parser.add_argument("--output", type=Path, help="Output HTML path")
    parser.add_argument("--scenes", type=Path, help="Optional ops-console-scenes scenes.fragment.html")
    parser.add_argument("--example", type=Path, help="Write an example deck HTML file to this path")
    args = parser.parse_args()

    if args.example:
        html_out = build_deck(example_spec())
        args.example.parent.mkdir(parents=True, exist_ok=True)
        args.example.write_text(html_out, encoding="utf-8")
        print(f"wrote example deck to {args.example} ({len(html_out)} bytes)")
        return 0

    if not args.input or not args.output:
        parser.error("--input and --output are required unless --example is passed")

    spec = json.loads(args.input.read_text(encoding="utf-8"))
    fragment = args.scenes.read_text(encoding="utf-8") if args.scenes else ""
    html_out = build_deck(spec, fragment)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(html_out, encoding="utf-8")
    print(f"wrote {len(spec['slides'])} slides to {args.output} ({len(html_out)} bytes)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

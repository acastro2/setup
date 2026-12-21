#!/usr/bin/env python3
"""Turn a promptfoo results JSON into one plain, static HTML report page.

No JavaScript, no CDN, stdlib only.
"""
import argparse
import html
import json
import os
import re
import statistics
import sys

EFFORT = {
    "low": "Low",
    "med": "Medium",
    "high": "High",
    "xhigh": "Extra high",
    "max": "Max",
}

LABEL_RE = re.compile(r"^([^-]+)-(low|med|high|xhigh|max)(-nt)?$")

CSS = """
body{margin:0;background:#fff;color:#1f2328;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5}
main{max-width:1100px;margin:0 auto;padding:24px 16px 48px}
h1{font-size:26px;margin:0 0 4px}
.sub{color:#59636e;margin:0 0 16px}
.callout{border:1px solid #d0d7de;border-left:4px solid #0969da;background:#f6f8fa;padding:10px 14px;margin:0 0 20px;border-radius:4px}
h2{font-size:18px;margin:28px 0 8px}
table{border-collapse:collapse;width:100%;font-variant-numeric:tabular-nums}
th,td{border:1px solid #d0d7de;padding:6px 10px;text-align:left;vertical-align:middle}
th{background:#f6f8fa;font-weight:600}
td.num,th.num{text-align:right}
.bar{display:inline-block;height:8px;background:#d0d7de;width:80px;vertical-align:middle;margin-left:8px;border-radius:2px;overflow:hidden}
.bar span{display:block;height:100%;background:#2ea043}
.mark{font-weight:700}
.tag{display:inline-block;font-size:11px;border:1px solid #0969da;color:#0969da;border-radius:10px;padding:0 6px;margin-left:6px;vertical-align:middle}
.grid{font-size:13px}
.grid th,.grid td{padding:6px 8px}
.grid th{overflow-wrap:normal;word-break:keep-all;hyphens:none;font-size:12px}
.grid td.c{text-align:center;white-space:nowrap}
td.all{background:#dafbe1}
td.none{background:#ffebe9}
td.some{background:#fff8c5}
.foot{color:#59636e;font-size:13px;margin-top:14px}
"""


def readable(label):
    m = LABEL_RE.match(label)
    if not m:
        return label
    model, effort, nt = m.group(1), m.group(2), m.group(3)
    out = model[:1].upper() + model[1:] + " · " + EFFORT[effort]
    if nt:
        out += " · no thinking"
    return out


def load_rows(path):
    with open(path, encoding="utf-8") as f:
        return json.load(f)["results"]["results"]


def summarize(rows):
    labels, tasks, domains = [], [], {}
    cells = {}
    per = {}
    for r in rows:
        lab = r["provider"]["label"]
        task = r["vars"]["task"]
        if lab not in labels:
            labels.append(lab)
        if task not in tasks:
            tasks.append(task)
            domains[task] = r["vars"].get("domain", "")
        ok = bool(r["success"])
        lat = (r.get("latencyMs") or 0) / 1000.0
        cost = r.get("cost") or 0
        c = cells.setdefault((lab, task), {"passes": 0, "runs": 0})
        c["runs"] += 1
        c["passes"] += ok
        p = per.setdefault(lab, {"passes": 0, "runs": 0, "lat": [], "cost": 0.0})
        p["runs"] += 1
        p["passes"] += ok
        p["lat"].append(lat)
        p["cost"] += cost

    ranking = []
    for lab in labels:
        p = per[lab]
        ranking.append({
            "label": lab,
            "passes": p["passes"],
            "runs": p["runs"],
            "failed": p["runs"] - p["passes"],
            "median_s": statistics.median(p["lat"]) if p["lat"] else 0.0,
            "cost": p["cost"],
        })
    ranking.sort(key=lambda x: (-x["passes"], x["cost"]))
    repeats = max((c["runs"] for c in cells.values()), default=0)
    return {
        "labels": [x["label"] for x in ranking],
        "tasks": tasks,
        "domains": domains,
        "cells": cells,
        "ranking": ranking,
        "repeats": repeats,
        "total_runs": len(rows),
    }


def render(data, src_name, title, verdict, marks):
    e = html.escape
    out = []
    out.append("<!DOCTYPE html>")
    out.append('<html lang="en"><head><meta charset="utf-8">')
    out.append("<title>%s</title>" % e(title))
    out.append('<meta name="viewport" content="width=device-width,initial-scale=1">')
    out.append("<style>%s</style>" % CSS)
    out.append("</head><body><main>")
    out.append("<h1>%s</h1>" % e(title))
    nv = len(data["labels"])
    nt = len(data["tasks"])
    out.append(
        '<p class="sub">%d runs · %d variants × %d tasks × %d repeats · source %s</p>'
        % (data["total_runs"], nv, nt, data["repeats"], e(src_name))
    )
    if verdict:
        out.append('<div class="callout">%s</div>' % e(verdict))

    # Ranking table
    out.append("<h2>Ranking</h2>")
    out.append("<table>")
    out.append(
        "<tr><th>Variant</th><th class=\"num\">Passed</th><th class=\"num\">Failed</th>"
        "<th class=\"num\">Median time (s)</th><th class=\"num\">Total cost ($)</th></tr>"
    )
    for r in data["ranking"]:
        rate = (r["passes"] / r["runs"] * 100) if r["runs"] else 0
        name = readable(r["label"])
        if r["label"] in marks:
            name_html = '<span class="mark">%s</span><span class="tag">in rule</span>' % e(name)
        else:
            name_html = e(name)
        out.append(
            "<tr><td>%s</td>"
            '<td class="num">%d/%d<span class="bar"><span style="width:%.1f%%"></span></span></td>'
            '<td class="num">%d</td>'
            '<td class="num">%.1f</td>'
            '<td class="num">%.3f</td></tr>'
            % (name_html, r["passes"], r["runs"], rate, r["failed"], r["median_s"], r["cost"])
        )
    out.append("</table>")

    # Per-task grid
    out.append("<h2>Per task</h2>")
    out.append('<table class="grid">')
    head = ["Task", "Domain"] + [readable(l) for l in data["labels"]]
    out.append("<tr>" + "".join("<th>%s</th>" % e(h) for h in head) + "</tr>")
    for t in data["tasks"]:
        tds = ["<td>%s</td>" % e(t), "<td>%s</td>" % e(str(data["domains"].get(t, "")))]
        for lab in data["labels"]:
            c = data["cells"].get((lab, t))
            if c is None:
                tds.append('<td class="c">-</td>')
                continue
            if c["passes"] == c["runs"]:
                cls = "all"
            elif c["passes"] == 0:
                cls = "none"
            else:
                cls = "some"
            tds.append('<td class="c %s">%d/%d</td>' % (cls, c["passes"], c["runs"]))
        out.append("<tr>" + "".join(tds) + "</tr>")
    out.append("</table>")

    out.append(
        '<p class="foot">Pass = the generated code passed every hidden test. '
        "%d runs per cell, so a 1–2 run gap is noise.</p>" % data["repeats"]
    )
    out.append("</main></body></html>")
    return "\n".join(out) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("results")
    ap.add_argument("out")
    ap.add_argument("--title", default="Pass rates: variant x task")
    ap.add_argument("--verdict", default=None)
    ap.add_argument("--mark", default="")
    a = ap.parse_args()
    marks = {m.strip() for m in a.mark.split(",") if m.strip()}
    data = summarize(load_rows(a.results))
    page = render(data, os.path.basename(a.results), a.title, a.verdict, marks)
    with open(a.out, "w", encoding="utf-8") as f:
        f.write(page)


if __name__ == "__main__":
    sys.exit(main())

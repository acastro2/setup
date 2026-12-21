"""Per-model table from a promptfoo JSON output: pass rate, mean score, latency, cost."""

import json
import statistics
import sys
from collections import defaultdict


def main(path):
    rows = json.load(open(path))["results"]["results"]
    by_model, by_cell = defaultdict(list), defaultdict(list)
    for r in rows:
        model, task = r["provider"]["label"], r["vars"]["task"]
        domain = r["vars"]["domain"]
        entry = {
            "pass": bool(r.get("success")),
            "score": r.get("score") or 0.0,
            "error": bool(r.get("error")) and not r.get("gradingResult"),
            "latency": (r.get("latencyMs") or 0) / 1000,
            "cost": r.get("cost") or 0.0,
        }
        by_model[model].append(entry)
        by_cell[(model, domain)].append(entry)
        by_cell[(model, task)].append(entry)

    models = sorted(by_model)
    print("| Model | Pass | Mean score | Errors | p50 latency | Est. cost |")
    print("|---|---|---|---|---|---|")
    for m in models:
        e = by_model[m]
        print(f"| {m} | {sum(x['pass'] for x in e)}/{len(e)} | {statistics.mean(x['score'] for x in e):.2f} | "
              f"{sum(x['error'] for x in e)} | {statistics.median(x['latency'] for x in e):.0f}s | ${sum(x['cost'] for x in e):.2f} |")

    keys = sorted({k for _, k in by_cell})
    print("\n| Domain or task | " + " | ".join(models) + " |")
    print("|---|" + "---|" * len(models))
    for k in keys:
        cells = []
        for m in models:
            e = by_cell.get((m, k), [])
            cells.append(f"{sum(x['pass'] for x in e)}/{len(e)} ({statistics.mean(x['score'] for x in e):.2f})" if e else "-")
        print(f"| {k} | " + " | ".join(cells) + " |")


if __name__ == "__main__":
    main(sys.argv[1])

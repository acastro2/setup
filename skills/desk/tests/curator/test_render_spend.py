#!/usr/bin/env python3
"""Unit tests for desk/scripts/curator/render_spend.py."""
from __future__ import annotations

import datetime as dt
import importlib.util
import json
import re
import sqlite3
import tempfile
import unittest
from pathlib import Path

SCRIPT_PATH = Path(__file__).resolve().parents[2] / "scripts" / "curator" / "render_spend.py"
SPEC = importlib.util.spec_from_file_location("render_spend", SCRIPT_PATH)
assert SPEC and SPEC.loader
render_spend = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(render_spend)


def _make_opencode_db(db_path: Path, sessions: list[tuple], messages: list[tuple]) -> None:
    conn = sqlite3.connect(db_path)
    try:
        cur = conn.cursor()
        cur.execute(
            "CREATE TABLE session_v2 (id TEXT PRIMARY KEY, directory TEXT, title TEXT, parent_id TEXT)"
        )
        cur.execute(
            "CREATE TABLE session_message (session_id TEXT, time_created INTEGER, type TEXT, data TEXT)"
        )
        cur.executemany("INSERT INTO session_v2 VALUES (?, ?, ?, ?)", sessions)
        cur.executemany("INSERT INTO session_message VALUES (?, ?, ?, ?)", messages)
        conn.commit()
    finally:
        conn.close()


def _base_config() -> dict:
    return {
        "monorepo": "core-monorepo",
        "monorepo_default_bucket": "Main Branch & General Ops",
        "monorepo_default_desc": "Direct main/HEAD sessions",
        "projects": [
            {"match": "core-monorepo", "name": "core-monorepo", "desc": "Primary monorepo"},
            {"match": "platform-api", "name": "platform-api", "desc": "Platform API service"},
        ],
        "workspace_root_suffixes": ["/Developer"],
        "monorepo_features": [
            {
                "name": "Feature Alpha",
                "desc": "Alpha workstream",
                "patterns": [r"alpha", r"gateway"],
            },
            {
                "name": "Feature Beta",
                "desc": "Beta workstream",
                "patterns": [r"beta", r"pipeline"],
            },
        ],
        "brand": "#00539B",
        "portfolio_label": "Acme Engineering Portfolio",
        "ask_status": "For visibility (no new approval needed).",
        "ci_feature_names": ["Feature Beta"],
    }


class TestRenderSpend(unittest.TestCase):
    def test_root_workstream_parity(self) -> None:
        """Child OpenCode sessions collapse to root rsid in standalone repos and monorepo features."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            db_path = tmp_path / "opencode.db"
            cc_dir = tmp_path / "claude"
            cc_dir.mkdir()

            ts_ms = int(dt.datetime(2026, 11, 25, 12, 0, tzinfo=dt.timezone.utc).timestamp() * 1000)
            sessions = [
                ("root_hub", "/work/acme/core-monorepo", "Build alpha gateway", None),
                ("child_hub_1", "/work/acme/core-monorepo", "subagent 1", "root_hub"),
                ("child_hub_2", "/work/acme/core-monorepo", "subagent 2", "child_hub_1"),
                ("root_api", "/work/acme/platform-api", "Refactor API", None),
                ("child_api_1", "/work/acme/platform-api", "subagent api", "root_api"),
            ]
            msg_cursor = json.dumps(
                {
                    "providerID": "cursor",
                    "modelID": "gemini-4-neon",
                    "cost": 10.0,
                    "tokens": {"input": 1000, "output": 500, "cache": {"read": 0, "write": 0}},
                }
            )
            messages = [
                ("root_hub", ts_ms, "assistant", msg_cursor),
                ("child_hub_1", ts_ms + 1000, "assistant", msg_cursor),
                ("child_hub_2", ts_ms + 2000, "assistant", msg_cursor),
                ("root_api", ts_ms + 3000, "assistant", msg_cursor),
                ("child_api_1", ts_ms + 4000, "assistant", msg_cursor),
            ]
            _make_opencode_db(db_path, sessions, messages)

            cfg = _base_config()
            since = dt.datetime(2026, 11, 8, tzinfo=dt.timezone.utc)
            until = dt.datetime(2026, 12, 8, tzinfo=dt.timezone.utc)
            summary = render_spend.collect_data(since, until, cfg, opencode_db=db_path, claude_dir=cc_dir)

            hub_proj = next(r for r in summary["projects"] if r["project"] == "core-monorepo")
            api_proj = next(r for r in summary["projects"] if r["project"] == "platform-api")
            alpha_feat = next(r for r in summary["monorepo_features"] if r["feature"] == "Feature Alpha")

            self.assertEqual(hub_proj["sessions"], 1)
            self.assertEqual(api_proj["sessions"], 1)
            self.assertEqual(alpha_feat["sessions"], 1)

            html_doc, _ = render_spend.render_html(summary, 0.0, 50.0, cfg)
            # Both tables use Workstreams header (not Sessions).
            self.assertEqual(html_doc.count('<th class="n">Workstreams</th>'), 2)
            self.assertNotIn('<th class="n">Sessions</th>', html_doc)
            # Subtotal row workstream count equals sum of portfolio rows (1 + 1 = 2).
            self.assertIn('<tr class="subtotal"><td><strong>Locally attributed subtotal</strong>', html_doc)
            m = re.search(
                r'<tr class="subtotal">.*?</td><td class="n">(\d+)</td>',
                html_doc,
                re.S,
            )
            self.assertIsNotNone(m)
            self.assertEqual(int(m.group(1)), 2)

    def test_branch_bleed_entrypoint_and_dedup(self) -> None:
        """Prompt beats gitBranch; entrypoint=='opencode' skipped; duplicate requestId keeps max output."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            db_path = tmp_path / "missing.db"
            cc_dir = tmp_path / "claude"
            proj_dir = cc_dir / "-work-acme-core-monorepo"
            proj_dir.mkdir(parents=True)

            lines = [
                # System reminder + prompt matching Feature Alpha, even though gitBranch says beta-pipeline.
                {
                    "type": "user",
                    "sessionId": "sess-1",
                    "message": {
                        "content": "<system-reminder>ignore beta pipeline</system-reminder> Implement alpha gateway"
                    },
                },
                # Skipped command-prefixed user prompt
                {
                    "type": "user",
                    "sessionId": "sess-1",
                    "message": {"content": "<local-command-stdout>beta pipeline</local-command-stdout>"},
                },
                # First assistant event for req-1 (smaller output_tokens = 100)
                {
                    "type": "assistant",
                    "sessionId": "sess-1",
                    "requestId": "req-1",
                    "gitBranch": "feat/beta-pipeline",
                    "timestamp": "2026-11-26T10:00:00Z",
                    "message": {
                        "model": "claude-opus-5-5",
                        "usage": {
                            "input_tokens": 1_000_000,
                            "output_tokens": 100,
                            "cache_read_input_tokens": 0,
                            "cache_creation_input_tokens": 0,
                        },
                    },
                },
                # Duplicate assistant event for req-1 (larger output_tokens = 500_000 -> wins!)
                {
                    "type": "assistant",
                    "sessionId": "sess-1",
                    "requestId": "req-1",
                    "gitBranch": "feat/beta-pipeline",
                    "timestamp": "2026-11-26T10:00:05Z",
                    "message": {
                        "model": "claude-opus-5-5",
                        "usage": {
                            "input_tokens": 1_000_000,
                            "output_tokens": 500_000,
                            "cache_read_input_tokens": 0,
                            "cache_creation_input_tokens": 0,
                        },
                    },
                },
                # entrypoint == "opencode" must be skipped completely
                {
                    "type": "assistant",
                    "entrypoint": "opencode",
                    "sessionId": "sess-oc",
                    "requestId": "req-oc",
                    "gitBranch": "feat/beta-pipeline",
                    "timestamp": "2026-11-26T10:01:00Z",
                    "message": {
                        "model": "claude-opus-5-5",
                        "usage": {
                            "input_tokens": 5_000_000,
                            "output_tokens": 1_000_000,
                            "cache_read_input_tokens": 0,
                            "cache_creation_input_tokens": 0,
                        },
                    },
                },
            ]
            jsonl_path = proj_dir / "sess-1.jsonl"
            jsonl_path.write_text("\n".join(json.dumps(x) for x in lines) + "\n", encoding="utf-8")

            cfg = _base_config()
            since = dt.datetime(2026, 11, 8, tzinfo=dt.timezone.utc)
            until = dt.datetime(2026, 12, 8, tzinfo=dt.timezone.utc)
            summary = render_spend.collect_data(since, until, cfg, opencode_db=db_path, claude_dir=cc_dir)

            # Opus: 1M input ($4) + 0.5M output ($10) = $14.00, attributed to Feature Alpha, NOT Feature Beta.
            self.assertEqual(len(summary["monorepo_features"]), 1)
            feat = summary["monorepo_features"][0]
            self.assertEqual(feat["feature"], "Feature Alpha")
            self.assertAlmostEqual(feat["claude"], 14.00, places=2)
            self.assertEqual(feat["sessions"], 1)
            self.assertAlmostEqual(summary["local_claude_total"], 14.00, places=2)

    def test_penny_reconciliation_and_single_denominator(self) -> None:
        """KPI cards, bars, and Section 1 table use total_spend = claude + cursor + local_other."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            db_path = tmp_path / "opencode.db"
            cc_dir = tmp_path / "claude"
            cc_dir.mkdir()

            ts_ms = int(dt.datetime(2026, 11, 27, 12, 0, tzinfo=dt.timezone.utc).timestamp() * 1000)
            sessions = [
                ("s1", "/work/acme/core-monorepo", "alpha work", None),
                ("s2", "/work/acme/core-monorepo", "beta pipeline", None),
                ("s3", "/work/acme/platform-api", "api work", None),
            ]
            messages = [
                (
                    "s1",
                    ts_ms,
                    "assistant",
                    json.dumps(
                        {
                            "providerID": "claude-agent",
                            "modelID": "claude-opus-5-5",
                            "tokens": {"input": 10_000_000, "output": 0, "cache": {"read": 0, "write": 0}},
                        }
                    ),
                ),  # $40.00 Claude
                (
                    "s2",
                    ts_ms + 1000,
                    "assistant",
                    json.dumps(
                        {
                            "providerID": "cursor",
                            "modelID": "gemini-4-neon",
                            "cost": 30.00,
                            "tokens": {"input": 0, "output": 0, "cache": {"read": 0, "write": 0}},
                        }
                    ),
                ),  # $30.00 Cursor
                (
                    "s3",
                    ts_ms + 2000,
                    "assistant",
                    json.dumps(
                        {
                            "providerID": "other-provider",
                            "modelID": "deepseek-v4.1-flash",
                            "cost": 10.00,
                            "tokens": {"input": 0, "output": 0, "cache": {"read": 0, "write": 0}},
                        }
                    ),
                ),  # $10.00 Other
            ]
            _make_opencode_db(db_path, sessions, messages)

            cfg = _base_config()
            since = dt.datetime(2026, 11, 8, tzinfo=dt.timezone.utc)
            until = dt.datetime(2026, 12, 8, tzinfo=dt.timezone.utc)
            summary = render_spend.collect_data(since, until, cfg, opencode_db=db_path, claude_dir=cc_dir)

            # monorepo_features sum == monorepo row
            hub_row = next(r for r in summary["projects"] if r["project"] == "core-monorepo")
            self.assertAlmostEqual(
                sum(f["total"] for f in summary["monorepo_features"]),
                hub_row["total"],
                places=2,
            )

            # claude_console=50, cursor_console=40, local_other=10 -> total_spend = 100.00
            # local_attributed = 40 + 30 + 10 = 80.00 (80.0%)
            # gap_total = 100 - 80 = 20.00 (20.0%)
            html_doc, prose_txt = render_spend.render_html(summary, 50.00, 40.00, cfg)

            self.assertIn('<div class="val">$100.00</div>', html_doc)
            self.assertIn('<div class="val">$80.00</div>', html_doc)
            self.assertIn('<div class="val">$20.00</div>', html_doc)
            # Bar chart percentages use total_spend ($100.00): $40 -> 40.0%, $30 -> 30.0%, $10 -> 10.0%, gap $20 -> 20.0%
            self.assertIn("$40 <span class=\"bsub\">(40.0%)</span>", html_doc)
            self.assertIn("$30 <span class=\"bsub\">(30.0%)</span>", html_doc)
            self.assertIn("$10 <span class=\"bsub\">(10.0%)</span>", html_doc)
            self.assertIn("$20 <span class=\"bsub\">(20.0%)</span>", html_doc)
            # Explicit ask_status begins the opening paragraph
            self.assertTrue(prose_txt.startswith("For visibility (no new approval needed)."))

    def test_security_unsafe_url_and_html_escaping(self) -> None:
        """Unsafe URL schemes are rejected with exit code 2 / ValueError; HTML is escaped."""
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            cfg_path = tmp_path / "spend.json"
            bad_cfg = _base_config()
            bad_cfg["related_brief_url"] = "javascript:alert(1)"
            cfg_path.write_text(json.dumps(bad_cfg), encoding="utf-8")

            with self.assertRaises(ValueError):
                render_spend.load_config(config_path=cfg_path)

            exit_code = render_spend.main(
                [
                    "--config",
                    str(cfg_path),
                    "--out-dir",
                    str(tmp_path / "out"),
                ]
            )
            self.assertEqual(exit_code, 2)

            # HTML escaping prevents script injection in portfolio label and project names
            safe_cfg = _base_config()
            safe_cfg["portfolio_label"] = "<script>alert('xss')</script>"
            summary = {
                "window_start": "2026-11-08",
                "window_end": "2026-12-07",
                "monorepo": "core-monorepo",
                "local_oc_range": ["n/a", "n/a"],
                "local_cc_range": ["n/a", "n/a"],
                "projects": [
                    {
                        "project": "<img src=x onerror=alert(1)>",
                        "desc": "<b>desc</b>",
                        "claude": 10.0,
                        "cursor": 0.0,
                        "other": 0.0,
                        "total": 10.0,
                        "sessions": 1,
                        "calls": 1,
                    }
                ],
                "monorepo_features": [],
                "local_claude_total": 10.0,
                "local_cursor_total": 0.0,
                "local_other_total": 0.0,
            }
            html_doc, _ = render_spend.render_html(summary, 10.0, 0.0, safe_cfg)
            self.assertNotIn("<script>alert('xss')</script>", html_doc)
            self.assertNotIn("<img src=x onerror=alert(1)>", html_doc)
            self.assertIn("&lt;script&gt;alert(&#x27;xss&#x27;)&lt;/script&gt;", html_doc)
            self.assertIn("&lt;img src=x onerror=alert(1)&gt;", html_doc)


if __name__ == "__main__":
    unittest.main()

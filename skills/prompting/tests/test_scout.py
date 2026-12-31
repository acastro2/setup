"""Black-box rules for scripts/scout.py. Only the model CLI is faked; no model is called."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

SCOUT = Path(__file__).resolve().parents[1] / "scripts" / "scout.py"

CHECK = "does-the-parser-reject-blank-names"
RECORD = "parser.py line 12 rejects blank names"
VALID = {"check": CHECK, "records": [RECORD]}
ANSWER = {"answer": "CHILD-TEXT-7f3a"}
ANSWER_JSON = json.dumps(ANSWER)

FAKE = """#!{python}
import json, os, sys
with open({log!r}, "a") as log:
    log.write(json.dumps({{"argv": sys.argv[1:], "stdin": sys.stdin.read(),
                          "cwd": os.path.realpath(os.getcwd()), "entries": os.listdir(".")}}) + "\\n")
sys.stderr.write("CHILD-STDERR-91c2\\n")
sys.stdout.write({stdout!r})
sys.exit({code})
"""


class ScoutTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        for name in ("bin", "home", "tmp", "caller"):
            (self.root / name).mkdir()
        (self.root / "caller" / "transcript.txt").write_text("earlier task talk")
        self.log = self.root / "calls.jsonl"

    def fake(self, client, result=ANSWER_JSON, code=0, events=None):
        envelope = {"type": "result", "subtype": "success", "is_error": False, "result": result}
        stdout = "".join(json.dumps(line) + "\n" for line in events or [envelope])
        path = self.root / "bin" / client
        path.write_text(FAKE.format(python=sys.executable, log=str(self.log),
                                    stdout=stdout, code=code))
        path.chmod(0o755)

    def scout(self, client, payload):
        env = {"PATH": f"{self.root / 'bin'}{os.pathsep}/usr/bin{os.pathsep}/bin",
               "HOME": str(self.root / "home"), "TMPDIR": str(self.root / "tmp")}
        return subprocess.run([sys.executable, "-B", str(SCOUT), client], input=json.dumps(payload),
                              capture_output=True, text=True, cwd=self.root / "caller", env=env,
                              timeout=10)

    def calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text().splitlines()]

    def assert_hidden(self, run, *secrets):
        for secret in secrets:
            self.assertNotIn(secret, run.stdout + run.stderr)

    def test_given_valid_input_when_claude_scouts_then_call_is_isolated(self):
        self.fake("claude")

        runs = [self.scout("claude", VALID), self.scout("claude", VALID)]

        for run in runs:
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertEqual(json.loads(run.stdout), ANSWER)
        first, second = self.calls()
        self.assertNotEqual(first["cwd"], second["cwd"], "working directory was reused")
        for call in (first, second):
            argv = call["argv"]
            self.assertIn(CHECK, call["stdin"])
            self.assertIn(RECORD, call["stdin"])
            self.assertNotIn(CHECK, " ".join(argv))
            self.assertNotIn(RECORD, " ".join(argv))
            self.assertEqual(call["entries"], [], "working directory was not empty")
            self.assertNotEqual(call["cwd"], str(self.root / "caller"))
            # `claude --help`: --tools "" removes built-in tools only; MCP needs its own switch.
            self.assertTrue("--tools=" in argv or ("--tools", "") in zip(argv, argv[1:]),
                            f"built-in tools not disabled: {argv}")
            self.assertTrue({"--strict-mcp-config", "--safe-mode"} & set(argv),
                            f"MCP tools not disabled: {argv}")
            self.assertNotIn("--mcp-config", argv)
            inherited = {"-c", "--continue", "-r", "--resume", "--fork-session", "--from-pr"}
            self.assertFalse(inherited & {arg.split("=")[0] for arg in argv},
                             f"earlier session inherited: {argv}")

    def test_given_bad_input_when_scouting_then_rejected_before_any_call(self):
        bad = {
            "extra field": {**VALID, "label": "PRIVATE-LABEL-55d0"},
            "no records": {"check": "PRIVATE-CHECK-55d0", "records": []},
            "empty record": {"check": "PRIVATE-CHECK-55d0", "records": [""]},
        }
        for client in ("claude", "opencode"):
            with self.subTest(client=client):
                self.fake(client)
                self.log.unlink(missing_ok=True)
                # Control: good input reaches this client, so "no call" below means something.
                self.scout(client, VALID)
                self.assertTrue(self.calls(), f"valid input never reached {client}")
                for name, payload in bad.items():
                    with self.subTest(name):
                        self.log.unlink(missing_ok=True)
                        run = self.scout(client, payload)
                        self.assertNotEqual(run.returncode, 0)
                        self.assertEqual(self.calls(), [])
                        self.assert_hidden(run, "PRIVATE-", CHECK, RECORD)

    def test_given_unusable_child_reply_when_claude_scouts_then_fails_silently(self):
        success = {"type": "result", "subtype": "success", "is_error": False, "result": ANSWER_JSON}
        searched = {"server_tool_use": {"web_search_requests": 1}}
        replies = {
            "two objects": {"result": f"{ANSWER_JSON}\n{ANSWER_JSON}"},
            "prose before object": {"result": f"Here it is:\n{ANSWER_JSON}"},
            "child failed": {"code": 1},
            "stopped for a tool": {"events": [{**success, "stop_reason": "tool_use"}]},
            "server searched the web": {"events": [{**success, "usage": searched}]},
        }
        for name, reply in replies.items():
            with self.subTest(name):
                self.fake("claude", **reply)
                self.log.unlink(missing_ok=True)

                run = self.scout("claude", VALID)

                self.assertEqual(len(self.calls()), 1, "child was not called exactly once")
                self.assertNotEqual(run.returncode, 0)
                self.assertEqual(run.stdout, "")
                self.assert_hidden(run, "CHILD-TEXT", "CHILD-STDERR", "Here it is", CHECK, RECORD)

    def test_given_opencode_events_when_scouting_then_only_one_tool_free_answer_passes(self):
        def event(kind, message, **part):
            return {"type": kind,
                    "part": {"type": kind.replace("_", "-"), "messageID": message, **part}}

        def reply(message):
            return [event("step_start", message), event("text", message, text=ANSWER_JSON),
                    event("step_finish", message, reason="stop")]

        self.fake("opencode", events=reply("msg_a"))
        run = self.scout("opencode", VALID)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout), ANSWER)
        argv = self.calls()[0]["argv"]
        self.assertIn(("--agent", "text-only"), zip(argv, argv[1:]))

        tool = event("tool_use", "msg_a", type="tool", tool="shell",
                     state={"status": "error", "error": "CHILD-TOOL-4b8e"})
        def stopped(**part):
            return [*reply("msg_a")[:-1], event("step_finish", "msg_a", reason="stop", **part)]

        bad = {"answered twice": reply("msg_a") + reply("msg_b"),
               "tool before answer": [tool, *reply("msg_a")],
               "stop from another message": reply("msg_a")[:-1] + reply("msg_b")[-1:],
               "stop with an error": stopped(error={}),
               "stop with an error state": stopped(state={"status": "error",
                                                          "error": "CHILD-TOOL-4b8e"})}
        for name, events in bad.items():
            with self.subTest(name):
                self.fake("opencode", events=events)
                self.log.unlink()

                run = self.scout("opencode", VALID)

                self.assertEqual(len(self.calls()), 1, "child was not called exactly once")
                self.assertNotEqual(run.returncode, 0)
                self.assertEqual(run.stdout, "")
                self.assert_hidden(run, "CHILD-TEXT", "CHILD-TOOL", "CHILD-STDERR", CHECK, RECORD)


if __name__ == "__main__":
    unittest.main()

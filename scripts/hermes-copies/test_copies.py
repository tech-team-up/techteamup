"""The kit for running one Hermes as several copies. Run: python3 scripts/hermes-copies/test_copies.py"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent


def load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


class History(unittest.TestCase):
    def setUp(self):
        self.h = load("shared_history", HERE / "shared_history" / "__init__.py")
        self.held = {"two": ["t1", "t2"], "three": ["h1", "a1"]}
        self.h.siblings = lambda: [Path("/x/two"), Path("/x/three")]

        def ask(home, args):
            if home.name not in self.held:
                raise OSError("away")
            if args.get("session_id"):
                return {"success": args["session_id"] in self.held[home.name], "from": home.name}
            return {"success": True, "results": [{"session_id": s, "started_at": int(s[1:]) + (home.name == "three") * 10} for s in self.held[home.name]]}
        self.h._ask = ask

    def ids(self, args, mine=("a1",), **extra):
        r = self.h.merge("session_search", args, json.dumps({"success": True, "results": [{"session_id": s, "started_at": 5} for s in mine], **extra}))
        return None if r is None else [x["session_id"] for x in json.loads(r)["results"]]

    def test_three_copies_are_joined_in_turn_without_repeats(self):
        self.assertEqual(self.ids({"query": "x", "limit": 9}), ["a1", "t1", "h1", "t2"])
        self.assertEqual(self.ids({"query": "x"}), ["a1", "t1", "h1"])

    def test_recent_ones_are_joined_by_date(self):
        self.assertEqual(self.ids({}), ["h1", "a1", "t2", "t1"])
        self.assertEqual(self.ids({"query": "x", "sort": "oldest", "limit": 9})[0], "t1")

    def test_nothing_here_but_something_there(self):
        self.assertEqual(self.ids({"query": "x"}, mine=()), ["t1", "h1", "t2"])

    def test_one_conversation_is_opened_from_the_copy_that_has_it(self):
        r = self.h.merge("session_search", {"session_id": "h1"}, json.dumps({"success": False, "error": "not found"}))
        self.assertEqual(json.loads(r)["from"], "three")
        self.assertIsNone(self.h.merge("session_search", {"session_id": "a1"}, json.dumps({"success": True})))
        self.assertIsNone(self.h.merge("session_search", {"session_id": "zz"}, json.dumps({"success": False})))

    def test_a_copy_that_is_away_is_said_and_spoils_nothing(self):
        del self.held["two"]
        r = json.loads(self.h.merge("session_search", {"query": "x"}, json.dumps({"success": True, "results": [{"session_id": "a1"}]})))
        self.assertEqual([x["session_id"] for x in r["results"]], ["a1", "h1"])
        self.assertIn("1 other", r["not_searched"])

    def test_other_tools_are_left_alone(self):
        self.assertIsNone(self.h.merge("terminal", {}, "{}"))
        self.assertIsNone(self.h.merge("session_search", {"query": "x"}, "not json"))


class Kit(unittest.TestCase):
    def run_kit(self, *args):
        env = {**os.environ, "HERMES_HOME": str(self.first), "HERMES_COPIES_ROOT": str(self.root), "HOME": str(self.tmp), "PATH": f"{self.tmp}/bin:{os.environ['PATH']}"}
        return subprocess.run([sys.executable, str(HERE / "hermes_copies.py"), *args], env=env, capture_output=True, text=True)

    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.tmp = Path(t.name).resolve()
        self.first, self.root = self.tmp / "first", self.tmp / "copies"
        self.first.mkdir()
        (self.tmp / "bin").mkdir()
        fake = self.tmp / "bin" / "systemctl"
        fake.write_text("#!/bin/sh\nexit 0\n")
        fake.chmod(0o755)
        (self.first / "config.yaml").write_text("model: {default: m}\nplugins: {enabled: [mine]}\ncron: {wrap_response: true}\n")
        (self.first / ".env").write_text("API_SERVER_KEY=0123456789abcdef0123\nTELEGRAM_BOT_TOKEN=t\nOPENAI_API_KEY=o\n")

    def test_a_copy_shares_what_makes_it_the_same_agent_and_leaves_the_chat_apps(self):
        r = self.run_kit("add", "--port", "39652", "--hermes", "/x/hermes")
        self.assertEqual(r.returncode, 0, r.stderr)
        two = self.root / "2"
        for d in ("memories", "skills", "cron", "scripts"):
            self.assertEqual((two / d).resolve(), self.first / d)
        env = (two / ".env").read_text()
        self.assertNotIn("TELEGRAM", env)
        self.assertIn("OPENAI_API_KEY=o", env)
        self.assertIn("API_SERVER_PORT=39652", env)
        self.assertEqual((two / ".env").stat().st_mode & 0o777, 0o600)
        self.assertIn(f"HERMES_COPIES={self.first}:{two}", (self.first / ".env").read_text())
        cfg = (two / "config.yaml").read_text()
        for line in ("provider: first_copy_schedules", "- mine", "- shared_history", "dispatch_in_gateway: false"):
            self.assertIn(line, cfg)
        self.assertNotIn("first_copy_schedules", (self.first / "config.yaml").read_text())
        self.assertIn("in use", self.run_kit("add", "--port", "39652", "--hermes", "/x/hermes").stderr)

    def test_refresh_follows_the_first_copy_and_keeps_the_copys_own_settings(self):
        self.run_kit("add", "--port", "39652", "--hermes", "/x/hermes")
        two = self.root / "2"
        (two / "copy.yaml").write_text("agent: {max_turns: 7}\n")
        (two / "SOUL.md").write_text("starter")  # Hermes' own, written when the first copy had none
        (self.first / "SOUL.md").write_text("mine")
        (self.first / "config.yaml").write_text("model: {default: newer}\n")
        r = self.run_kit("refresh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("default: newer", (two / "config.yaml").read_text())
        self.assertIn("max_turns: 7", (two / "config.yaml").read_text())
        self.assertEqual((two / "SOUL.md").read_text(), "mine")
        self.assertEqual((two / "SOUL.md.own").read_text(), "starter")


if __name__ == "__main__":
    unittest.main()

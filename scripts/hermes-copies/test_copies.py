"""The kit for running one Hermes as several copies. Run: python3 scripts/hermes-copies/test_copies.py"""
import contextlib
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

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
        self.limited, self.h._limited = self.h._limited, lambda _sid: False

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
        r = self.h.merge("session_search", {"session_id": "h1"}, json.dumps({"success": False, "error": "session_id not found: h1"}))
        self.assertEqual(json.loads(r)["from"], "three")
        self.assertIsNone(self.h.merge("session_search", {"session_id": "a1"}, json.dumps({"success": True})))
        self.assertIsNone(self.h.merge("session_search", {"session_id": "zz"}, json.dumps({"success": False, "error": "session_id not found: zz"})))

    def test_a_copy_that_is_away_is_said_and_spoils_nothing(self):
        del self.held["two"]
        r = json.loads(self.h.merge("session_search", {"query": "x"}, json.dumps({"success": True, "results": [{"session_id": "a1"}]})))
        self.assertEqual([x["session_id"] for x in r["results"]], ["a1", "h1"])
        self.assertIn("1 other", r["not_searched"])

    def test_other_tools_are_left_alone(self):
        self.assertIsNone(self.h.merge("terminal", {}, "{}"))
        self.assertIsNone(self.h.merge("session_search", {"query": "x"}, "not json"))

    def test_nothing_is_joined_to_a_search_that_was_refused_or_failed(self):
        refused = ({"error": "Past conversations hold other people's work"}, {"success": False, "error": "blocked"}, {"success": False, "results": []}, {"results": []})
        for r in refused:
            for args in ({"query": "x"}, {}, {"session_id": "h1"}):
                self.assertIsNone(self.h.merge("session_search", args, json.dumps(r)), (r, args))
        r = {"success": False, "error": "session store unavailable"}
        self.assertIsNone(self.h.merge("session_search", {"session_id": "h1"}, json.dumps(r)))

    def test_a_turn_hermes_limits_to_its_sender_gets_nothing_from_the_others(self):
        asked = []
        self.h._limited = lambda sid: asked.append(sid) or True
        self.assertIsNone(self.h.merge("session_search", {"query": "x"}, json.dumps({"success": True, "results": []}), session_id="now"))
        self.assertEqual(asked, ["now"])

    def test_whether_a_turn_is_limited_is_hermes_own_answer_and_doubt_is_a_yes(self):
        @contextlib.contextmanager
        def reader(_home):
            yield types.SimpleNamespace(ready=lambda: None)
        tool = types.SimpleNamespace(_recall_config=lambda: {}, _sender_recall_enabled=lambda c: on,
                                     _sender_recall_scope=lambda c, r, sid: "sender" if sid == "group" else None)
        config = types.SimpleNamespace(load_config_readonly=lambda: {"group_sessions": {"recall_scope": said}})
        mods = {"tools": types.SimpleNamespace(session_search_tool=tool), "persistence_assembly": types.SimpleNamespace(open_persistence_reader=reader),
                "hermes_cli": types.SimpleNamespace(config=config), "hermes_cli.config": config}
        self.h._own = lambda: Path("/x/one")
        with mock.patch.dict(sys.modules, mods):
            on = True
            self.assertEqual([self.limited("group"), self.limited("alone")], [True, False])
            on = False
            self.assertFalse(self.limited("group"))
            tool._recall_config = lambda: 1 / 0
            self.assertTrue(self.limited("alone"))
            del tool._recall_config  # a Hermes that names it differently
            said = None
            self.assertFalse(self.limited("alone"))
            said = "sender"
            self.assertTrue(self.limited("alone"))

    def test_only_a_home_in_the_list_is_joined(self):
        h = load("shared_history_2", HERE / "shared_history" / "__init__.py")
        got = {}
        with tempfile.TemporaryDirectory() as t, mock.patch.dict(os.environ):
            os.environ.pop("HERMES_COPIES", None)
            homes = [Path(t).resolve() / n for n in ("one", "two", "profile")]
            for p in homes:
                p.mkdir()
                (p / "state.db").write_text("")
                (p / ".env").write_text(f"HERMES_COPIES={homes[0]}:{homes[1]}\n")
            for p in homes:
                h._own = lambda p=p: p
                got[p.name] = [x.name for x in h.siblings()]
        self.assertEqual(got, {"one": ["two"], "two": ["one"], "profile": []})


class Addons(unittest.TestCase):
    """An add-on the first copy got after this one started."""
    def setUp(self):
        self.a = load("addons", HERE / "same_addons" / "addons.py")
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.first, self.own = Path(t.name) / "first", Path(t.name) / "2"
        for name, says in (("guard", "ctx.register_hook('pre_tool_call', f)"), ("looks", "ctx.register_hook('pre_llm_call', f)")):
            (self.first / "plugins" / name).mkdir(parents=True)
            (self.first / "plugins" / name / "__init__.py").write_text(says)
        self.own.mkdir()
        self.say(self.own, ["old"])
        self.say(self.first, ["old"])
        d = HERE / "same_addons"
        with mock.patch.dict(sys.modules):
            spec = importlib.util.spec_from_file_location("same", d / "__init__.py", submodule_search_locations=[str(d)])
            m = importlib.util.module_from_spec(spec)
            sys.modules["same"] = m
            spec.loader.exec_module(m)
        self.same = m.SameAddons(self.own, self.first, read=lambda home: json.loads((home / "config.yaml").read_text()))

    def say(self, home, on):
        (home / "config.yaml").write_text(json.dumps({"plugins": {"enabled": on}}))

    def test_one_that_can_refuse_a_tool_stops_every_tool_until_a_restart(self):
        self.assertIsNone(self.same.check(tool_name="terminal"))
        self.say(self.first, ["old", "looks"])
        self.assertIsNone(self.same.check(tool_name="terminal"))
        self.say(self.first, ["old", "looks", "guard"])
        no = self.same.check(tool_name="terminal")
        self.assertEqual(no["action"], "block")
        self.assertIn("guard", no["message"])
        self.assertIn("restart hermes-copy-2", no["message"])
        self.say(self.own, ["old", "looks", "guard"])  # in line on disk, not restarted: still what it started with
        self.assertIsNotNone(self.same.check())
        (self.first / "config.yaml").write_text("{half")
        self.assertIsNotNone(self.same.check())
        self.say(self.first, ["old"])
        self.assertIsNone(self.same.check())

    def test_one_left_out_on_purpose_and_one_nobody_can_find(self):
        on, none = ({"guard", "looks", "elsewhere"}, set()), (set(), set())
        self.assertEqual(self.a.missing(on, none, self.first), ["elsewhere", "guard"])
        self.assertEqual(self.a.missing(on, (set(), {"guard"}), self.first), ["elsewhere"])
        self.assertEqual(self.a.missing(on, none, self.first, only_refusers=False), ["elsewhere", "guard", "looks"])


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
        r = self.run_kit("add", "--port", "19652", "--hermes", "/x/hermes")
        self.assertEqual(r.returncode, 0, r.stderr)
        two = self.root / "2"
        for d in ("memories", "skills", "cron", "scripts"):
            self.assertEqual((two / d).resolve(), self.first / d)
        env = (two / ".env").read_text()
        self.assertNotIn("TELEGRAM", env)
        self.assertIn("OPENAI_API_KEY=o", env)
        self.assertIn("API_SERVER_PORT=19652", env)
        self.assertEqual((two / ".env").stat().st_mode & 0o777, 0o600)
        self.assertIn(f"HERMES_COPIES={self.first}:{two}", (self.first / ".env").read_text())
        cfg = (two / "config.yaml").read_text()
        for line in ("provider: first_copy_schedules", "- mine", "- shared_history", "dispatch_in_gateway: false", "misfire_grace_minutes: 0"):
            self.assertIn(line, cfg)
        self.assertNotIn("first_copy_schedules", (self.first / "config.yaml").read_text())
        self.assertIn("in use", self.run_kit("add", "--port", "19652", "--hermes", "/x/hermes").stderr)

    def test_refresh_follows_the_first_copy_and_keeps_the_copys_own_settings(self):
        self.run_kit("add", "--port", "19652", "--hermes", "/x/hermes")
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

    def add(self, *more):
        # Below 32768: Linux gives the ports above that to any outgoing connection, so one there is taken now and then.
        r = self.run_kit("add", "--port", "19652", "--hermes", "/x/hermes", *more)
        self.assertEqual(r.returncode, 0, r.stderr)
        return self.root / "2"

    def test_every_sign_in_and_allowed_hook_is_shared(self):
        for f in (".anthropic_oauth.json", "shell-hooks-allowlist.json"):
            (self.first / f).write_text("{}")
        two = self.add()
        for name in ("mcp-tokens", "hooks", ".anthropic_oauth.json", "shell-hooks-allowlist.json"):
            self.assertEqual((two / name).resolve(), self.first / name)

    def test_a_folder_from_before_it_was_shared_gives_way_and_what_it_held_is_kept(self):
        two = self.add()
        for name in ("hooks", "mcp-tokens"):
            (two / name).unlink()
            (two / name).mkdir()
        (two / "mcp-tokens" / "mail.json").write_text("mine")
        r = self.run_kit("refresh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((two / "mcp-tokens").resolve(), self.first / "mcp-tokens")
        self.assertEqual((two / "mcp-tokens.own" / "mail.json").read_text(), "mine")
        self.assertFalse((two / "hooks.own").exists())

    def test_a_copy_listens_where_the_first_one_does(self):
        self.assertNotIn("API_SERVER_HOST", (self.add() / ".env").read_text())
        with open(self.first / ".env", "a") as f:
            f.write("API_SERVER_HOST=0.0.0.0\n")
        self.run_kit("refresh")
        self.assertIn("API_SERVER_HOST=0.0.0.0\n", (self.root / "2" / ".env").read_text())

    def test_the_settings_file_is_read_as_hermes_reads_it(self):
        two, was = self.add(), (self.first / ".env").read_text()
        for lines, want in ((("API_SERVER_HOST=0.0.0.0", "API_SERVER_HOST=127.0.0.1"), "127.0.0.1"),  # Hermes takes the last one
                            (("API_SERVER_HOST=0.0.0.0", "API_SERVER_HOST="), None),
                            (("export API_SERVER_HOST=10.0.0.5",), "10.0.0.5"),
                            (("API_SERVER_HOST=127.0.0.1  # this machine only",), "127.0.0.1"),
                            (("API_SERVER_HOST='::1' # this machine only",), "::1")):
            (self.first / ".env").write_text(was + "\n".join(lines) + "\n")
            self.run_kit("refresh")
            got = [ln for ln in (two / ".env").read_text().splitlines() if "API_SERVER_HOST" in ln]
            self.assertEqual(got, [f"API_SERVER_HOST={want}"] if want else [], lines)

    def test_refresh_brings_the_first_copys_shared_history_up_to_date(self):
        self.add()
        p = self.first / "plugins" / "shared_history" / "__init__.py"
        p.write_text("old")
        self.run_kit("refresh")
        self.assertEqual(p.read_text(), (HERE / "shared_history" / "__init__.py").read_text())

    def test_each_start_brings_the_copy_in_line_first(self):
        self.add()
        unit = self.tmp / ".config/systemd/user/hermes-copy-2.service"
        made = unit.read_text()
        pre = next(ln for ln in made.splitlines() if ln.startswith("ExecStartPre="))
        self.assertIn("refresh --name 2", pre)
        self.assertLess(made.index("ExecStartPre="), made.index("ExecStart=/x/hermes"))
        unit.write_text(made.replace(pre + "\n", ""))  # one made before this
        self.run_kit("refresh")
        self.assertEqual(unit.read_text(), made)
        (self.first / "config.yaml").write_text("model: {default: newer}\nplugins: {enabled: [guard]}\n")
        self.assertIn("lacks guard", self.run_kit("list").stdout)
        env = {"HOME": str(self.tmp), "PATH": f"{self.tmp}/bin:/usr/bin:/bin"}
        r = subprocess.run(["sh", "-c", pre.split("=", 1)[1]], env=env, capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("- guard", (self.root / "2" / "config.yaml").read_text())
        self.assertNotIn("lacks", self.run_kit("list").stdout)

    def test_a_running_copy_is_left_as_it_is_until_it_restarts(self):
        two = self.add()
        said = (self.tmp / "bin" / "systemctl")
        held = [(two / f).read_text() for f in ("config.yaml", ".env")]
        (self.first / "config.yaml").write_text("model: {default: newer}\nplugins: {enabled: [guard]}\n")
        with open(self.first / ".env", "a") as f:
            f.write("NEW_KEY=1\n")
        said.write_text('#!/bin/sh\n[ "$2" = is-active ] && echo active\nexit 0\n')
        r = self.run_kit("refresh")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual([(two / f).read_text() for f in ("config.yaml", ".env")], held)
        self.assertIn("when it restarts", r.stdout)
        self.assertIn("systemctl --user restart hermes-copy-2\n", r.stdout)
        self.assertIn("lacks guard", self.run_kit("list").stdout)
        said.write_text('#!/bin/sh\n[ "$2" = is-active ] && echo activating\nexit 0\n')  # its own start
        self.assertEqual(self.run_kit("refresh", "--name", "2").returncode, 0)
        self.assertIn("NEW_KEY=1", (two / ".env").read_text())
        self.assertIn("default: newer", (two / "config.yaml").read_text())

    def test_nothing_is_changed_or_claimed_when_systemd_cant_be_reached(self):
        two = self.add()
        said, unit = self.tmp / "bin" / "systemctl", self.tmp / ".config/systemd/user/hermes-copy-2.service"
        (self.first / "config.yaml").write_text("model: {default: newer}\n")
        files = [p for p in (two / "config.yaml", two / ".env", self.first / ".env", unit)]
        held = [p.read_text() for p in files]
        said.write_text("#!/bin/sh\necho 'Failed to connect to bus: No medium found' >&2\nexit 1\n")
        for args in (("refresh",), ("refresh", "--name", "2"), ("remove", "--name", "2"), ("list",), ("add", "--port", "19653", "--hermes", "/x/hermes")):
            r = self.run_kit(*args)
            self.assertEqual((r.returncode, r.stdout), (1, ""), args)
            self.assertIn("export XDG_RUNTIME_DIR=/run/user/$(id -u)", r.stderr)
        self.assertEqual([p.read_text() for p in files], held)
        self.assertFalse((self.root / "3").exists())

    def test_a_removed_copy_says_so_and_comes_back(self):
        two = self.add("--share", "extra")
        (two / "state.db").write_text("conversations")
        self.assertEqual(self.run_kit("remove", "--name", "2").returncode, 0)
        self.assertIn("removed", self.run_kit("list").stdout)
        self.assertIn("no copy called", self.run_kit("remove", "--name", "2").stderr)
        r = self.run_kit("add", "--name", "2", "--hermes", "/x/hermes")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("Brought back", r.stdout)
        self.assertIn("API_SERVER_PORT=19652", (two / ".env").read_text())
        self.assertEqual((two / "state.db").read_text(), "conversations")
        self.assertEqual((two / "share.txt").read_text().split(), ["extra"])
        self.run_kit("remove", "--name", "2")
        self.assertEqual(self.run_kit("add", "--name", "3", "--port", "19652", "--hermes", "/x/hermes").returncode, 0)  # its port is free
        self.assertIn("say which port", self.run_kit("add", "--hermes", "/x/hermes").stderr)

    def test_chat_apps_stay_with_the_first_copy_and_the_keys_left_out_are_named(self):
        (self.first / "config.yaml").write_text(
            "telegram: {enabled: true, token: t, reactions: false}\ngateway: {platforms: {discord: {enabled: true}}}\n"
            "platforms: {irc: {enabled: true, server: s}, home_made: {enabled: true}, api_server: {enabled: true}}\n"
            "mcp_servers: {slack: {command: x, env: {TOKEN: '${SLACK_BOT_TOKEN}'}}}\n")
        with open(self.first / ".env", "a") as f:
            f.write("SLACK_BOT_TOKEN=s\nSLACK_APP_TOKEN=a\nIRC_SERVER=i\nGOOGLE_CHAT_SERVICE_ACCOUNT_JSON=g\nSIMPLEX_WS_URL=w\nMSGRAPH_WEBHOOK_ENABLED=1\nGATEWAY_RELAY_URL=r\n")
        r = self.run_kit("add", "--port", "19652", "--hermes", "/x/hermes")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("left with the first copy: TELEGRAM_BOT_TOKEN, SLACK_APP_TOKEN, IRC_SERVER, GOOGLE_CHAT_SERVICE_ACCOUNT_JSON, SIMPLEX_WS_URL, "
                      "MSGRAPH_WEBHOOK_ENABLED, GATEWAY_RELAY_URL\n", r.stdout)
        self.assertIn("curl http://127.0.0.1:19652/health", r.stdout)
        kit = load("kit", HERE / "hermes_copies.py")
        cfg = kit.Yaml().load((self.root / "2" / "config.yaml").read_text())
        on = {k for k, v in cfg["platforms"].items() if v.get("enabled") is not False}
        self.assertEqual(on, {"api_server"})
        self.assertLessEqual({"telegram", "discord", "irc", "home_made", "slack", "google_chat", "relay", "webhook"}, set(cfg["platforms"]))
        self.assertEqual((cfg["telegram"], cfg["gateway"]["platforms"]["discord"]), ({"token": "t", "reactions": False}, {}))
        env = (self.root / "2" / ".env").read_text()
        self.assertIn("SLACK_BOT_TOKEN=s", env)
        for name in ("SLACK_APP_TOKEN", "IRC_", "GOOGLE_CHAT", "SIMPLEX", "MSGRAPH", "RELAY", "TELEGRAM"):
            self.assertNotIn(name, env)

    def test_a_copys_own_packages_are_built_as_it_is_added(self):
        h = self.tmp / "bin" / "hermes"
        h.write_text(f'#!/bin/bash\necho "$@ $HERMES_HOME $HERMES_RUNTIME_DIR" >> {self.tmp}/ran\n')
        h.chmod(0o755)
        r = self.run_kit("add", "--port", "19652")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.tmp / "ran").read_text(), f"config path {self.root}/2 {self.first}/tools\n")

    def test_a_chat_app_hermes_got_since_is_left_out_too(self):
        d = self.first / "installs" / "k"
        (d / "inputs").mkdir(parents=True)
        (d / "inputs" / ".project-root").write_text(str(self.tmp / "app"))
        py = self.tmp / "venv" / "bin" / "python"
        py.parent.mkdir(parents=True)
        py.write_text("""#!/bin/sh\necho 'a warning'; echo '{"telegram": ["TELEGRAM_BOT_TOKEN"], "pigeon": ["COO_KEY"]}'\n""")
        py.chmod(0o755)
        (d / "facts.json").write_text(json.dumps({"packages": {"venv": {"environment": str(self.tmp / "venv")}}}))
        with open(self.first / ".env", "a") as f:
            f.write("COO_KEY=c\n")
        two = self.add()
        self.assertNotIn("COO_KEY", (two / ".env").read_text())
        self.assertIn("pigeon:", (two / "config.yaml").read_text())

    def test_a_copys_folder_is_never_in_hermes_own_start_command(self):
        tools, app = self.first / "tools", self.tmp / "app/.hermes/bin"
        (tools / "python-3").mkdir(parents=True)
        (tools / "facts.json").write_text("{}")
        app.mkdir(parents=True)
        short = self.tmp / "bin" / "hermes"
        short.write_text(f'#!/bin/sh\nexec {app}/hermes "$@"\n')
        short.chmod(0o755)
        say = lambda at: [(app / n).write_text(f"#!/bin/sh\nexec {at}/python-3/bin/python3 -I -c 'x'\n") for n in ("hermes", "hermes-acp")]  # noqa: E731
        runs = lambda: {(app / n).read_text().split()[2] for n in ("hermes", "hermes-acp")}  # noqa: E731
        say(tools)
        r = self.run_kit("add", "--port", "19652")
        self.assertEqual(r.returncode, 0, r.stderr)
        two, unit = self.root / "2", self.tmp / ".config/systemd/user/hermes-copy-2.service"
        self.assertFalse((two / "tools").exists() or (two / "installs").exists())
        self.assertIn(f"\nEnvironment=HERMES_RUNTIME_DIR={tools}\n", unit.read_text())
        made = unit.read_text()
        # one from before: both folders linked, no word of the tools folder, and Hermes rewrote its start command
        (two / "tools").symlink_to(tools)
        (two / "installs").symlink_to(self.first)
        unit.write_text(made.replace(f"Environment=HERMES_RUNTIME_DIR={tools}\n", ""))
        say(two / "tools")
        r = self.run_kit("refresh", "--name", "2")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(runs(), {f"{tools}/python-3/bin/python3"})
        self.assertEqual(unit.read_text(), made)
        self.assertFalse((two / "installs").exists())
        self.assertTrue((two / "tools/python-3").is_dir())  # a copy still running from there
        self.assertFalse((two / "tools").is_symlink() or (two / "tools/facts.json").exists())

    def test_a_word_yaml_would_read_as_false_stays_a_word(self):
        (self.first / "config.yaml").write_text("approvals: {mode: 'off', bare: off, when: '12:30', n: '1'}\n")
        text = (self.add() / "config.yaml").read_text()
        self.assertIn("mode: 'off'\n", text)
        self.assertEqual(load("kit", HERE / "hermes_copies.py").Yaml().load(text)["approvals"], {"mode": "off", "bare": False, "when": "12:30", "n": "1"})

    def test_a_python_without_yaml_is_told_what_to_install(self):
        (self.tmp / "no").mkdir()
        (self.tmp / "no" / "yaml.py").write_text("raise ImportError")
        with mock.patch.dict(os.environ, {"PYTHONPATH": str(self.tmp / "no")}):
            r = self.run_kit("add", "--port", "19652", "--hermes", "/x/hermes")
        self.assertIn("sudo apt install python3-yaml", r.stderr)


if __name__ == "__main__":
    unittest.main()

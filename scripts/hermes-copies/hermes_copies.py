#!/usr/bin/env python3
"""Run one Hermes Agent as several copies, so it uses more than one processor core.

    hermes_copies.py add --port 8652 [--name 2] [--share google_token.json ...] [--hermes PATH] [--dry-run]
    hermes_copies.py list             every copy, whether it is running, and any add-on it lacks
    hermes_copies.py refresh          bring stopped copies in line with the first one (a running one does it as it restarts)
    hermes_copies.py remove --name 2  stop a copy (its folder, with its conversations, is kept)
    hermes_copies.py add --name 2     bring a removed copy back

Each copy is a Hermes process of its own with its own home (~/.hermes-copies/<name>) and session database. What makes
them one agent is shared with the first copy, through links Hermes supports: its memory notes, skills, sign-ins,
scheduled jobs, scripts and personality. The first copy alone runs the scheduled jobs and the chat apps, so chat app
tokens are left out of the others. Three small plugins do the rest: shared_history (a history search on any copy finds
what every copy did), first_copy_schedules (an added copy never starts a scheduled job) and same_addons (below).

A copy is brought in line with the first one each time it starts. Until then, an add-on that can refuse a tool, turned on
in the first copy since, makes the running copy refuse every tool: it must never do what that add-on would have stopped.

Hermes' program is used from where the first copy has it. Its tools folder is named to the copy (HERMES_RUNTIME_DIR), and
never linked into it: Hermes writes the path it finds there into its own start command, so with a link the first Hermes
stopped starting once a copy's folder was deleted. The Python packages a copy runs on are its own (about 500 MB).

Then put the copy's address in TechTeamUp: Admin settings > Agents > Change settings > More copies of this agent.
https://techteamup.com/docs/connect-your-agent/#more-copies
"""
from __future__ import annotations

import argparse
import contextlib
import fcntl
import importlib.util
import os
import re
import shutil
import socket
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIRST = Path(os.environ.get("HERMES_HOME") or "~/.hermes").expanduser().resolve()
ROOT = Path(os.environ.get("HERMES_COPIES_ROOT") or "~/.hermes-copies").expanduser()
PLUGINS = ("shared_history", "first_copy_schedules", "same_addons")
FOLDERS = ("memories", "skills", "cron", "scripts", "hooks", "mcp-tokens")
FILES = ("auth.json", ".anthropic_oauth.json", "SOUL.md", "honcho.json", "shell-hooks-allowlist.json")
# The chat apps answer from the first copy only: two processes on one bot token would both reply. Each is switched off in
# a copy's settings, which Hermes puts before any token, and its keys are left out too, unless an MCP server uses them.
# These are the ones Hermes had in December 2026; its own list is asked as well (chat_apps.py), for any since.
APPS = ("a2a", "bluebubbles", "buzz", "dingtalk", "discord", "email", "feishu", "google_chat", "homeassistant", "irc", "line", "matrix",
        "mattermost", "ntfy", "photon", "push", "qqbot", "raft", "relay", "signal", "simplex", "slack", "sms", "teams", "telegram", "wecom",
        "wecom_callback", "weixin", "whatsapp", "whatsapp_cloud", "yuanbao")
LISTENERS = ("webhook", "msgraph_webhook")  # not chat apps, but two processes can't listen on one port
CHAT_APPS = re.compile(r"^(TELEGRAM|DISCORD|SLACK|WHATSAPP|SIGNAL|MATRIX|MATTERMOST|TWILIO|SMS|LINE|TEAMS|FEISHU|LARK|WECOM|WEIXIN|"
                       r"DINGTALK|QQ|QQBOT|YUANBAO|BLUEBUBBLES|IMESSAGE|EMAIL|NTFY|PHOTON|BUZZ|RAFT|HOMEASSISTANT|HASS|WEBHOOK|"
                       r"IRC|GOOGLE_CHAT|SIMPLEX|MSGRAPH_WEBHOOK|GATEWAY_RELAY)(_|$)")
OWN = re.compile(r"^(API_SERVER|HERMES_COPIES|HERMES_HOME)(_|$)")


def die(msg: str) -> None:
    sys.exit(f"hermes_copies: {msg}")


class Yaml:
    """PyYAML, which reads and writes settings as Hermes does (the word off is written in quotes: a bare one is false)."""
    def __init__(self) -> None:
        try:
            import yaml
        except ImportError:
            die("this Python can't read YAML. Install that first:  sudo apt install python3-yaml")
        self.load = yaml.safe_load
        self.dump = lambda d: yaml.safe_dump(d, sort_keys=False, allow_unicode=True)


def env_lines(home: Path) -> list[str]:
    p = home / ".env"
    return p.read_text().splitlines() if p.is_file() else []


def env_get(home: Path, name: str) -> str:
    """As Hermes reads it: the last line for a name counts, with or without `export` before it or a note after it."""
    said = ""
    for line in env_lines(home):
        if m := re.match(rf"\s*(?:export\s+)?{re.escape(name)}\s*=\s*(.*)", line):
            quoted = re.match(r"""(["'])(.*?)\1""", m[1])
            said = quoted[2] if quoted else re.sub(r"\s+#.*", "", m[1]).strip()
    return said


def copies() -> dict[str, Path]:
    return {p.name: p for p in sorted(ROOT.iterdir()) if (p / "config.yaml").is_file()} if ROOT.is_dir() else {}


def unit_file(name: str) -> Path:
    return Path("~/.config/systemd/user").expanduser() / unit(name)


def active() -> dict[str, Path]:
    """The copies that are set up to run; a removed one keeps only its folder."""
    return {n: h for n, h in copies().items() if unit_file(n).is_file()}


def running(name: str) -> bool:
    """Up now. One on its way up (bringing itself in line first) is 'activating', so it isn't."""
    return subprocess.run(["systemctl", "--user", "is-active", unit(name)], capture_output=True, text=True).stdout.strip() == "active"


def reach_systemd() -> None:
    """Asked before anything else. After `sudo -u` there is often no way to this user's systemd, and then a copy that is up
    would be taken for a stopped one: its settings changed under it, or said to be stopped while it carries on."""
    try:
        r = subprocess.run(["systemctl", "--user", "show-environment"], capture_output=True, text=True)
    except FileNotFoundError:
        die("the copies need Linux with systemd, and there is no systemctl here")
    if r.returncode:
        die(f"can't reach this user's systemd, so it can't tell which copies are running. Nothing was changed. ({r.stderr.strip()})\n"
            "Signed in with sudo or su? Run this, then try again:  export XDG_RUNTIME_DIR=/run/user/$(id -u)")


@contextlib.contextmanager
def one_at_a_time():
    """Two copies starting together both bring themselves in line, and both write the first copy's .env."""
    ROOT.mkdir(parents=True, exist_ok=True)
    with open(ROOT / ".lock", "w") as f:
        fcntl.flock(f, fcntl.LOCK_EX)
        yield


def lacking(home: Path) -> list[str]:
    spec = importlib.util.spec_from_file_location("addons", HERE / "same_addons" / "addons.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    load = Yaml().load
    mine = m.plugins_of(load((home / "config.yaml").read_text()))
    return m.missing(m.plugins_of(load((FIRST / "config.yaml").read_text())), mine, FIRST, only_refusers=False)


def write_private(p: Path, text: str) -> None:
    if p.is_file() and p.read_text() == text:
        return
    tmp = p.with_name(p.name + ".new")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(tmp, p)


def ask_apps(tools: Path | None) -> dict[str, list[str]]:
    """Hermes' own list of chat apps and the .env names that turn each on; {} when it can't be asked."""
    import json
    for facts in tools.parent.glob("installs/*/facts.json") if tools else ():
        try:
            venv = json.loads(facts.read_text())["packages"]["venv"]["environment"]
            app = (facts.parent / "inputs" / ".project-root").read_text().strip()
            r = subprocess.run([f"{venv}/bin/python", str(HERE / "chat_apps.py"), app], capture_output=True, text=True, timeout=120,
                               env={**os.environ, "HERMES_HOME": str(FIRST), "PYTHONDONTWRITEBYTECODE": "1"})
            got = json.loads(r.stdout.strip().splitlines()[-1])
            if isinstance(got, dict) and "telegram" in got:
                return got
        except (OSError, KeyError, ValueError, IndexError, TypeError, subprocess.TimeoutExpired):
            continue
    return {}


def apps_off(cfg: dict, known) -> None:
    """platforms.<app>.enabled: false for every chat app, and no `enabled` for one anywhere else, as Hermes' own switch does."""
    gateway = cfg.get("gateway") if isinstance(cfg.get("gateway"), dict) else {}
    sections = [s for s in (cfg.get("platforms"), gateway.get("platforms")) if isinstance(s, dict)]
    named = {k for s in sections for k in s if str(k).lower() not in ("api_server", "local")}
    for app in sorted({*APPS, *LISTENERS, *known, *map(str, named)}):
        for holder in (*sections, cfg, gateway):
            if isinstance(holder.get(app), dict):
                holder[app].pop("enabled", None)
        if not isinstance(cfg.get("platforms"), dict):
            cfg["platforms"] = {}
        if not isinstance(cfg["platforms"].get(app), dict):
            cfg["platforms"][app] = {}
        cfg["platforms"][app]["enabled"] = False


def config_for(home: Path, known=()) -> str:
    y = Yaml()
    cfg = y.load((FIRST / "config.yaml").read_text()) or {}
    own = {}
    if (home / "copy.yaml").is_file():  # this copy's own settings, kept through every refresh
        own = y.load((home / "copy.yaml").read_text()) or {}

    def put(path: str, value) -> None:
        d = cfg
        *parents, last = path.split(".")
        for k in parents:
            if not isinstance(d.get(k), dict):
                d[k] = {}
            d = d[k]
        d[last] = value
    put("cron.provider", "first_copy_schedules")
    put("cron.misfire_grace_minutes", 0)     # or Hermes starts any job over 10 minutes late here, outside the first copy's limit
    put("gateway.multiplex_profiles", False)
    put("kanban.dispatch_in_gateway", False)  # one dispatcher
    put("curator.enabled", False)             # one tidier of the shared skills
    apps_off(cfg, known)
    plugins = cfg.setdefault("plugins", {})
    on = [p for p in plugins.get("enabled") or []]
    plugins["enabled"] = on + [p for p in PLUGINS if p not in on]

    def merge(a: dict, b: dict) -> dict:
        for k, v in b.items():
            a[k] = merge(a[k], v) if isinstance(v, dict) and isinstance(a.get(k), dict) else v
        return a
    return ("# Made from the first copy's settings by hermes_copies.py refresh. Change copy.yaml here, or the first copy.\n"
            + y.dump(merge(cfg, own)))


def host() -> str:
    """Where the first copy listens, so TechTeamUp reaches the others from the same place."""
    return env_get(FIRST, "API_SERVER_HOST") or "127.0.0.1"


def used_by_mcp() -> set[str]:
    """The .env names the MCP servers' settings mention: those accounts work on every copy."""
    cfg = Yaml().load((FIRST / "config.yaml").read_text()) or {}
    return set(re.findall(r"\$\{?(?:env:)?([A-Za-z_][A-Za-z0-9_]*)", str(cfg.get("mcp_servers") or "")))


def env_for(port: int, known=None) -> tuple[str, list[str]]:
    """A copy's .env, and the names of the chat app keys left out of it."""
    names = {n for app in (known or {}).values() for n in app if not n.startswith("HERMES_")}
    mcp, keep, left = used_by_mcp(), [], []
    for ln in env_lines(FIRST):
        name = ln.split("=", 1)[0].replace("export ", "").strip()
        if "=" not in ln or ln.lstrip().startswith("#") or OWN.match(name):
            continue
        if (CHAT_APPS.match(name) or name in names) and name not in mcp:
            left.append(name)
        else:
            keep.append(ln)
    key = env_get(FIRST, "API_SERVER_KEY")
    if len(key) < 16:
        die("the first copy needs an API_SERVER_KEY of 16 characters or more in its .env: every copy uses the same key")
    said = env_get(FIRST, "API_SERVER_HOST")  # not said: the settings copied from the first one decide, as they do there
    return "\n".join([*keep, "API_SERVER_ENABLED=true", *([f"API_SERVER_HOST={said}"] if said else []), f"API_SERVER_PORT={port}", f"API_SERVER_KEY={key}", ""]), left


def settle(home: Path, port: int, share: list[str], tools: Path | None = None) -> None:
    """Links, plugins, settings and keys of one copy, made or brought up to date."""
    home.mkdir(parents=True, exist_ok=True)
    os.chmod(home, 0o700)
    for d in FOLDERS:
        (FIRST / d).mkdir(mode=0o700 if d == "mcp-tokens" else 0o777, exist_ok=True)
    for name in dict.fromkeys([*FOLDERS, *FILES, *share]):
        src, dst = FIRST / name, home / name
        if not src.exists():
            continue
        if dst.is_symlink():
            if dst.resolve() != src.resolve():
                die(f"{dst} is a link to somewhere else")
            continue
        if dst.exists():
            if name not in FILES and name not in FOLDERS:
                die(f"{dst} already holds something of its own: move it away first")
            # Hermes makes its own when the first copy had none yet, or before this one was shared.
            if dst.is_dir() and not any(dst.iterdir()):
                dst.rmdir()
            else:
                aside = next(p for i in range(1000) if not (p := dst.with_name(f"{dst.name}.own{i or ''}")).exists())
                dst.rename(aside)
                print(f"{dst} is now the first copy's; what was there is kept in {aside.name}")
        dst.symlink_to(src)
    (home / "plugins").mkdir(exist_ok=True)
    for p in (FIRST / "plugins").iterdir() if (FIRST / "plugins").is_dir() else ():
        if p.is_dir() and not p.name.startswith((".", "_")) and not (home / "plugins" / p.name).exists():
            (home / "plugins" / p.name).symlink_to(p)
    for p in PLUGINS:
        dst = home / "plugins" / p
        if not dst.is_symlink():
            shutil.rmtree(dst, True)
            shutil.copytree(HERE / p, dst, ignore=shutil.ignore_patterns("__pycache__"))
    known = ask_apps(tools)
    env, left = env_for(port, known)
    write_private(home / "config.yaml", config_for(home, known))
    write_private(home / ".env", env)
    if left:
        print(f"copy {home.name}: chat app keys left with the first copy: {', '.join(left)}")


def tell_everyone() -> None:
    """Each copy's .env names every home, for the shared history; the first copy gets the plugin too."""
    line = "HERMES_COPIES=" + ":".join(str(p) for p in [FIRST, *copies().values()])
    for home in [FIRST, *copies().values()]:
        lines = [ln for ln in env_lines(home) if not ln.startswith("HERMES_COPIES=")] + [line]
        write_private((home / ".env").resolve(), "\n".join(lines) + "\n")
    dst = FIRST / "plugins" / "shared_history"
    if not dst.is_symlink():
        dst.mkdir(parents=True, exist_ok=True)
        for src in (HERE / "shared_history").iterdir():  # file by file, so the running first copy never finds it gone
            if src.is_file() and not ((dst / src.name).is_file() and (dst / src.name).read_bytes() == src.read_bytes()):
                shutil.copy2(src, dst / (src.name + ".new"))
                os.replace(dst / (src.name + ".new"), dst / src.name)


def unit(name: str) -> str:
    return f"hermes-copy-{name}.service"


def in_line_first(name: str) -> str:
    """Brings the copy in line with the first one before it starts. When it can't, the copy doesn't start."""
    kit = HERE / "hermes_copies.py"
    return (f'ExecStartPre=/usr/bin/env "HERMES_HOME={FIRST}" "HERMES_COPIES_ROOT={ROOT}" "{lasting_python()}" -B '
            f'"{kit}" refresh --name {name}')


def lasting_python() -> str:
    """The system's Python where it can read YAML: one inside Hermes' own folders goes with a Hermes update."""
    p = "/usr/bin/python3"
    ok = os.access(p, os.X_OK) and subprocess.run([p, "-c", "import yaml"], capture_output=True).returncode == 0
    return p if ok else sys.executable


def unlink_program(home: Path) -> Path | None:
    """A copy made with the first release of this has the first one's `tools` and `installs` linked in. Returns where tools were.

    A running copy may have been started through that tools path, so it stays readable: a folder of links, without the
    facts.json that would make Hermes take it for a tools folder."""
    old = home / "tools"
    if not old.is_symlink():
        return None
    real = old.resolve()
    stand_in = home / "tools.new"
    shutil.rmtree(stand_in, True)
    stand_in.mkdir()
    for p in real.iterdir() if real.is_dir() else ():
        if p.is_dir():
            (stand_in / p.name).symlink_to(p)
    old.unlink()
    stand_in.rename(old)
    if (home / "installs").is_symlink():
        (home / "installs").unlink()
    return real


def mend_start_command(hermes: str, tools: Path) -> None:
    """Puts the first copy's tools back in Hermes' own start commands where one runs Python from a copy's folder."""
    p = Path(hermes).expanduser()
    for _ in range(3):  # `hermes` on the PATH can be a two-line script that starts the real one
        if not p.is_file():
            return
        try:
            m = re.match(r"#!/bin/sh\nexec (\S+/hermes) \"\$@\"", p.read_text())
        except UnicodeDecodeError:
            return
        if not m:
            break
        p = Path(m[1])
    for q in (p.resolve().with_name(n) for n in ("hermes", "hermes-acp")):
        if not q.is_file():
            continue
        text = q.read_text()
        new = re.sub(rf"(?m)^exec {re.escape(str(ROOT))}/[^/\s]+/tools/", lambda _m: f"exec {tools}/", text)
        if new != text:
            tmp = q.with_name(q.name + ".mended")
            tmp.write_text(new)
            shutil.copymode(q, tmp)
            os.replace(tmp, q)
            print(f"{q}: runs from {tools} again")


def write_unit(name: str, home: Path, hermes: str, tools: Path) -> Path:
    p = unit_file(name)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(f"""[Unit]
Description=Hermes Agent, copy {name}
After=network-online.target
[Service]
{in_line_first(name)}
Environment=HERMES_RUNTIME_DIR={tools}
ExecStart={hermes} gateway run --force
WorkingDirectory={home}
Environment=HERMES_HOME={home}
Environment=PATH={os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin")}
Restart=always
RestartSec=5
RestartForceExitStatus=75
SuccessExitStatus=75
KillMode=mixed
TimeoutStopSec=210
[Install]
WantedBy=default.target
""")
    return p


def add(a) -> None:
    if not (FIRST / "config.yaml").is_file():
        die(f"no Hermes at {FIRST} (set HERMES_HOME to the first copy's home)")
    if FIRST.is_relative_to(ROOT.resolve()):
        die("HERMES_HOME is itself an added copy: run this for the first one")
    name = a.name or next(str(i) for i in range(2, 1000) if str(i) not in copies())
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,30}", name):
        die("a copy's name is lower-case letters, digits and hyphens")
    if name in active():
        die(f"there is already a copy called {name}")
    home, back = ROOT / name, name in copies()
    if back:  # removed before: its folder and conversations are still here
        a.port = a.port or int(env_get(home, "API_SERVER_PORT") or 0)
        a.share = a.share or shared(home)
    if not a.port:
        die("say which port it should listen on, e.g. --port 8652")
    used = [env_get(h, "API_SERVER_PORT") or "8642" for h in [FIRST, *active().values()]]
    with socket.socket(socket.AF_INET6 if ":" in host() else socket.AF_INET) as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind((host(), a.port))
        except OSError:
            used.append(str(a.port))
    if str(a.port) in used:
        die(f"port {a.port} is in use")
    hermes = a.hermes or shutil.which("hermes") or die("no hermes command found: give its path with --hermes")
    if a.dry_run:
        print(f"would {'bring back' if back else 'make'} {home} on port {a.port} with {hermes}, sharing {', '.join([*FOLDERS, *FILES, *a.share])} from {FIRST}")
        return
    base = Path(a.install_home).expanduser().resolve() if a.install_home else FIRST
    tools = unlink_program(home) or base / "tools"
    settle(home, a.port, a.share, tools)
    (home / "share.txt").write_text("\n".join(a.share) + "\n")
    tell_everyone()
    write_unit(name, home, hermes, tools)
    mend_start_command(hermes, tools)
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
    prepare(name, home, hermes, tools)
    at = "this machine's address" if host() in ("0.0.0.0", "::") else host()
    print(f"{'Brought back' if back else 'Made'} copy {name}. Start it:  systemctl --user enable --now {unit(name)}\n"
          f"Check it answers (give it up to a minute):  curl http://{at if ' ' not in at else '127.0.0.1'}:{a.port}/health\n"
          f"Turn the shared history on in the first copy:  hermes plugins enable shared_history, then restart it\n"
          f"Then add http://{at}:{a.port} in TechTeamUp: Admin settings > Agents > More copies of this agent.")


def shared(home: Path) -> list[str]:
    return (home / "share.txt").read_text().split() if (home / "share.txt").is_file() else []


def prepare(name: str, home: Path, hermes: str, tools: Path) -> None:
    """Builds the copy's own Python packages now, where the wait can be seen, rather than in its first start."""
    if not os.access(hermes, os.X_OK):
        return
    print("Building this copy's own Python packages (about 500 MB, a minute or two)...", flush=True)
    env = {**os.environ, "HERMES_HOME": str(home), "HERMES_RUNTIME_DIR": str(tools)}
    if subprocess.run([hermes, "config", "path"], env=env, stdout=subprocess.DEVNULL).returncode:  # (--version builds nothing)
        print(f"That didn't finish. The copy tries again when it starts: journalctl --user -u {unit(name)[:-8]} shows how it goes.")


def refresh(a) -> None:
    if a.name and a.name not in active():
        die(f"no copy called {a.name}")
    changed, waiting = False, 0
    for name, home in active().items():
        if a.name and name != a.name:
            continue
        p = unit_file(name)
        old = p.read_text()
        said = re.search(r"(?m)^Environment=HERMES_RUNTIME_DIR=(.+)$", old)
        tools = Path(said[1]) if said else (home / "tools").resolve()
        # A running Hermes acts on its settings file as it changes, and can close its API to do so: TechTeamUp then loses
        # sight of every turn going on there. So a running copy is left as it is, and takes them over as it restarts.
        up = running(name)
        if not up:
            settle(home, int(env_get(home, "API_SERVER_PORT")), shared(home), tools)
        unlink_program(home)
        if start := re.search(r"(?m)^ExecStart=(\S+)", old):
            mend_start_command(start[1], tools)
        new = re.sub(r"(?m)^(ExecStartPre=.*hermes_copies\.py.*|Environment=HERMES_RUNTIME_DIR=.*)\n", "", old)
        new = new.replace("\nExecStart=", f"\n{in_line_first(name)}\nEnvironment=HERMES_RUNTIME_DIR={tools}\nExecStart=", 1)
        if new != old:
            p.write_text(new)
            changed = True
        print(f"copy {name}: running, so it takes over the first one's settings, links and plugins when it restarts" if up
              else f"copy {name}: settings, links and plugins are in line with {FIRST}")
        waiting += up
    tell_everyone()
    if changed:
        subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
    if waiting and not a.name:
        print("Restart them when they have nothing going on:  systemctl --user restart " + " ".join(unit(n)[:-8] for n in active() if running(n)))


def list_(_a) -> None:
    print(f"first\t{FIRST}\tport {env_get(FIRST, 'API_SERVER_PORT') or '8642'}")
    for name, home in copies().items():
        if name not in active():
            print(f"{name}\t{home}\tremoved, its conversations are kept (add --name {name} brings it back)")
            continue
        print(f"{name}\t{home}\tport {env_get(home, 'API_SERVER_PORT')}\t{'running' if running(name) else 'stopped'}")
        if gone := lacking(home):
            print(f"\tlacks {', '.join(gone)}, which the first copy has: systemctl --user restart {unit(name)[:-8]}")


def remove(a) -> None:
    home = active().get(a.name) or die(f"no copy called {a.name}")
    subprocess.run(["systemctl", "--user", "disable", "--now", unit(a.name)], check=False)
    unit_file(a.name).unlink(missing_ok=True)
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=False)
    print(f"Stopped copy {a.name}. Its folder {home} is kept: the shared history still reads its conversations.\n"
          "Take its address out of TechTeamUp first if you have not: its open tasks start a fresh conversation elsewhere.")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    s = p.add_subparsers(dest="cmd", required=True)
    q = s.add_parser("add")
    q.add_argument("--port", type=int, help="where it listens (a removed copy comes back on its old one)")
    q.add_argument("--name")
    q.add_argument("--share", nargs="*", default=[], help="more files or folders in the first copy's home to share")
    q.add_argument("--hermes", help="the hermes command this copy runs (default: the one on PATH)")
    q.add_argument("--install-home", help="the home that hermes was installed for, when it is not the first copy's")
    q.add_argument("--dry-run", action="store_true")
    s.add_parser("list")
    q = s.add_parser("refresh")
    q.add_argument("--name", help="only this one (each copy does this as it starts)")
    q = s.add_parser("remove")
    q.add_argument("--name", required=True)
    a = p.parse_args()
    reach_systemd()
    with one_at_a_time() if a.cmd != "list" else contextlib.nullcontext():
        {"add": add, "list": list_, "refresh": refresh, "remove": remove}[a.cmd](a)


if __name__ == "__main__":
    main()

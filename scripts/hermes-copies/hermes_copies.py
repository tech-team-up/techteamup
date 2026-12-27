#!/usr/bin/env python3
"""Run one Hermes Agent as several copies, so it uses more than one processor core.

    hermes_copies.py add --port 8652 [--name 2] [--share google_token.json ...] [--hermes PATH] [--dry-run]
    hermes_copies.py list
    hermes_copies.py refresh          bring every copy's settings back in line with the first one's
    hermes_copies.py remove --name 2  stop a copy (its folder, with its conversations, is kept)

Each copy is a Hermes process of its own with its own home (~/.hermes-copies/<name>) and session database. What makes
them one agent is shared with the first copy, through links Hermes supports: its memory notes, skills, sign-ins,
scheduled jobs, scripts and personality. The first copy alone runs the scheduled jobs and the chat apps, so chat app
tokens are left out of the others. Two small plugins do the rest: shared_history (a history search on any copy finds
what every copy did) and first_copy_schedules (an added copy never starts a scheduled job).

Then put the copy's address in TechTeamUp: Admin settings > Agents > Change settings > More copies of this agent.
https://techteamup.com/docs/connect-your-agent/#more-copies
"""
from __future__ import annotations

import argparse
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
PLUGINS = ("shared_history", "first_copy_schedules")
FOLDERS = ("memories", "skills", "cron", "scripts")
FILES = ("auth.json", "SOUL.md", "honcho.json")
# The chat apps answer from the first copy only: two processes on one bot token would both reply.
CHAT_APPS = re.compile(r"^(TELEGRAM|DISCORD|SLACK|WHATSAPP|SIGNAL|MATRIX|MATTERMOST|TWILIO|SMS|LINE|TEAMS|FEISHU|LARK|WECOM|WEIXIN|"
                       r"DINGTALK|QQ|QQBOT|YUANBAO|BLUEBUBBLES|IMESSAGE|EMAIL|NTFY|PHOTON|BUZZ|RAFT|HOMEASSISTANT|HASS|WEBHOOK|"
                       r"API_SERVER|HERMES_COPIES|HERMES_HOME)(_|$)")


def die(msg: str) -> None:
    sys.exit(f"hermes_copies: {msg}")


class Yaml:
    """PyYAML, or the YAML library Hermes brings with it: whichever this Python has."""
    def __init__(self) -> None:
        try:
            import yaml
            self.load = yaml.safe_load
            self.dump = lambda d: yaml.safe_dump(d, sort_keys=False, allow_unicode=True)
            return
        except ImportError:
            pass
        try:
            from ruamel.yaml import YAML
        except ImportError:
            die("this Python has no YAML library: run it with Hermes' own Python, or install python3-yaml")
        import io
        y = YAML(typ="safe", pure=True)
        y.default_flow_style, y.allow_unicode, y.sort_base_mapping_type_on_output = False, True, False
        self.load = y.load

        def dump(d) -> str:
            out = io.StringIO()
            y.dump(d, out)
            return out.getvalue()
        self.dump = dump


def env_lines(home: Path) -> list[str]:
    p = home / ".env"
    return p.read_text().splitlines() if p.is_file() else []


def env_get(home: Path, name: str) -> str:
    for line in env_lines(home):
        if line.startswith(name + "="):
            return line.split("=", 1)[1].strip().strip("\"'")
    return ""


def copies() -> dict[str, Path]:
    return {p.name: p for p in sorted(ROOT.iterdir()) if (p / "config.yaml").is_file()} if ROOT.is_dir() else {}


def write_private(p: Path, text: str) -> None:
    tmp = p.with_name(p.name + ".new")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(text)
    os.replace(tmp, p)


def config_for(home: Path) -> str:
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
    put("gateway.multiplex_profiles", False)
    put("kanban.dispatch_in_gateway", False)  # one dispatcher
    put("curator.enabled", False)             # one tidier of the shared skills
    plugins = cfg.setdefault("plugins", {})
    on = [p for p in plugins.get("enabled") or []]
    plugins["enabled"] = on + [p for p in PLUGINS if p not in on]

    def merge(a: dict, b: dict) -> dict:
        for k, v in b.items():
            a[k] = merge(a[k], v) if isinstance(v, dict) and isinstance(a.get(k), dict) else v
        return a
    return ("# Made from the first copy's settings by hermes_copies.py refresh. Change copy.yaml here, or the first copy.\n"
            + y.dump(merge(cfg, own)))


def env_for(port: int) -> str:
    keep = [ln for ln in env_lines(FIRST) if "=" in ln and not ln.lstrip().startswith("#") and not CHAT_APPS.match(ln.split("=", 1)[0].replace("export ", "").strip())]
    key = env_get(FIRST, "API_SERVER_KEY")
    if len(key) < 16:
        die("the first copy needs an API_SERVER_KEY of 16 characters or more in its .env: every copy uses the same key")
    return "\n".join([*keep, "API_SERVER_ENABLED=true", "API_SERVER_HOST=127.0.0.1", f"API_SERVER_PORT={port}", f"API_SERVER_KEY={key}", ""])


def settle(home: Path, port: int, share: list[str]) -> None:
    """Links, plugins, settings and keys of one copy, made or brought up to date."""
    home.mkdir(parents=True, exist_ok=True)
    os.chmod(home, 0o700)
    for d in FOLDERS:
        (FIRST / d).mkdir(exist_ok=True)
    for name in dict.fromkeys([*FOLDERS, *FILES, *share]):
        src, dst = FIRST / name, home / name
        if not src.exists():
            continue
        if dst.is_symlink():
            if dst.resolve() != src.resolve():
                die(f"{dst} is a link to somewhere else")
            continue
        if dst.exists():
            if name not in FILES:
                die(f"{dst} already holds something of its own: move it away first")
            # Hermes writes a starter file of its own when the first copy had none yet: kept beside the link.
            dst.rename(dst.with_name(dst.name + ".own"))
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
    write_private(home / "config.yaml", config_for(home))
    write_private(home / ".env", env_for(port))


def tell_everyone() -> None:
    """Each copy's .env names every home, for the shared history; the first copy gets the plugin too."""
    line = "HERMES_COPIES=" + ":".join(str(p) for p in [FIRST, *copies().values()])
    for home in [FIRST, *copies().values()]:
        lines = [ln for ln in env_lines(home) if not ln.startswith("HERMES_COPIES=")] + [line]
        write_private((home / ".env").resolve(), "\n".join(lines) + "\n")
    dst = FIRST / "plugins" / "shared_history"
    if not dst.exists():
        dst.parent.mkdir(exist_ok=True)
        shutil.copytree(HERE / "shared_history", dst, ignore=shutil.ignore_patterns("__pycache__"))


def unit(name: str) -> str:
    return f"hermes-copy-{name}.service"


def write_unit(name: str, home: Path, hermes: str) -> Path:
    p = Path("~/.config/systemd/user").expanduser() / unit(name)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(f"""[Unit]
Description=Hermes Agent, copy {name}
After=network-online.target
[Service]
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
    name = a.name or str(2 + len(copies()))
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,30}", name):
        die("a copy's name is lower-case letters, digits and hyphens")
    if name in copies():
        die(f"there is already a copy called {name}")
    used = [env_get(h, "API_SERVER_PORT") or "8642" for h in [FIRST, *copies().values()]]
    with socket.socket() as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", a.port))
        except OSError:
            used.append(str(a.port))
    if str(a.port) in used:
        die(f"port {a.port} is in use")
    hermes = a.hermes or shutil.which("hermes") or die("no hermes command found: give its path with --hermes")
    home = ROOT / name
    if a.dry_run:
        print(f"would make {home} on port {a.port} with {hermes}, sharing {', '.join([*FOLDERS, *FILES, *a.share])} from {FIRST}")
        return
    settle(home, a.port, a.share)
    # Hermes keeps its program parts in the home of the copy it was installed for.
    base = Path(a.install_home).expanduser().resolve() if a.install_home else FIRST
    for d in ("installs", "tools"):
        if (base / d).is_dir() and not (home / d).exists():
            (home / d).symlink_to(base / d)
    (home / "share.txt").write_text("\n".join(a.share) + "\n")
    tell_everyone()
    write_unit(name, home, hermes)
    subprocess.run(["systemctl", "--user", "daemon-reload"], check=True)
    print(f"Made copy {name}. Start it:  systemctl --user enable --now {unit(name)}\n"
          f"Turn the shared history on in the first copy:  hermes plugins enable shared_history, then restart it\n"
          f"Then add http://127.0.0.1:{a.port} in TechTeamUp: Admin settings > Agents > More copies of this agent.")


def refresh(_a) -> None:
    for name, home in copies().items():
        share = (home / "share.txt").read_text().split() if (home / "share.txt").is_file() else []
        settle(home, int(env_get(home, "API_SERVER_PORT")), share)
        print(f"copy {name}: settings, links and plugins are in line with {FIRST}")
    tell_everyone()


def list_(_a) -> None:
    for name, home in {"first": FIRST, **copies()}.items():
        print(f"{name}\t{home}\tport {env_get(home, 'API_SERVER_PORT') or '8642'}")


def remove(a) -> None:
    home = copies().get(a.name) or die(f"no copy called {a.name}")
    subprocess.run(["systemctl", "--user", "disable", "--now", unit(a.name)], check=False)
    (Path("~/.config/systemd/user").expanduser() / unit(a.name)).unlink(missing_ok=True)
    print(f"Stopped copy {a.name}. Its folder {home} is kept: the shared history still reads its conversations.\n"
          "Take its address out of TechTeamUp first if you have not: its open tasks start a fresh conversation elsewhere.")


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    s = p.add_subparsers(dest="cmd", required=True)
    q = s.add_parser("add")
    q.add_argument("--port", type=int, required=True)
    q.add_argument("--name")
    q.add_argument("--share", nargs="*", default=[], help="more files or folders in the first copy's home to share")
    q.add_argument("--hermes", help="the hermes command this copy runs (default: the one on PATH)")
    q.add_argument("--install-home", help="the home that hermes was installed for, when it is not the first copy's")
    q.add_argument("--dry-run", action="store_true")
    s.add_parser("list")
    s.add_parser("refresh")
    q = s.add_parser("remove")
    q.add_argument("--name", required=True)
    a = p.parse_args()
    {"add": add, "list": list_, "refresh": refresh, "remove": remove}[a.cmd](a)


if __name__ == "__main__":
    main()

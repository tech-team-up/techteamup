"""Keep teams apart on an agent several teams share.

TechTeamUp decides who may use what; this asks it, so nothing rests on what the model chooses:

- A connected account (an MCP server, or a hosted connector) is used only when TechTeamUp says this
  conversation's team may (POST /api/agent/may with the agent's own key). No answer is a no.
- Tools that read other conversations, or change notes, skills and jobs every team shares, are refused.
  The settings switch them off too; this holds if a setting is changed or a new release renames one.

A helper the agent starts has a conversation of its own, so it is answered for as the one that started it.
TechTeamUp's own tools pass: they check the run key themselves.
"""

from __future__ import annotations

import json
import os
import threading
import time
import urllib.error
import urllib.request
from typing import Any, Optional

OWN_SERVER = "techteamup"
MCP_PREFIX = "mcp__"
CONNECTOR_PREFIX = "connectors__"
# A job on the agent's own scheduler has no task, person or team behind it. TechTeamUp's own (task_repeat) do.
JOBS = "Your own scheduled jobs run outside any workspace, so they are off here. For work that repeats, use task_repeat on this task if you have it; if you don't, tell the person repeating jobs aren't available yet."
# Shared by every team: another team's conversations, the agent's own notes, skill files and jobs.
SHARED = {
    "session_search": "Past conversations hold other workspaces' work, so they can't be searched here. Look in TechTeamUp (task_list) for what this task may use.",
    "memory": "Notes kept here are read by every workspace. Save how a job is done with team_skill_save.",
    "skill_manage": "Skill files are read by every workspace. Save how a job is done with team_skill_save.",
    "cronjob_manage": JOBS,
    "cronjob": JOBS,
    "manage_connections": "A company owner connects accounts in TechTeamUp, Admin settings.",
}
# The web is asked about like an account, as an address can carry words out. Every team has it until an owner says otherwise.
WEB = {"web_search", "web_extract", "browser_exec", "web_crawl"}
# A browser can press any button and send any form, so where the settings switch it off this refuses it by name too.
BROWSER_OFF = "The browser is switched off here, as it could send things without a person's yes. Read pages with web_extract, and use action_request for anything that changes or sends something."
NO_ANSWER = "TechTeamUp didn't answer whether this workspace may use that account, so nothing was done. Try again shortly, or tell the person."

# One signed-in browser (an MCP server called "web-browser") serves every conversation, so they take turns: it is the
# conversation's that used it last, until that one has left it alone this long.
BROWSER_SERVER = "web-browser"   # not "browser": switching that toolset off would switch this off too
BROWSER_IDLE = 90
_browser = {"who": "", "at": 0.0}
_parents: dict[str, str] = {}
_lock = threading.Lock()


def _root(session_id: str) -> str:
    """The conversation a helper works for, however deep it was started."""
    seen = set()
    sid = str(session_id or "")
    with _lock:
        while sid in _parents and sid not in seen:
            seen.add(sid)
            sid = _parents[sid]
    return sid


def _server_of(tool_name: str) -> Optional[str]:
    """The MCP server a tool came from, as Hermes recorded it; never guessed from the name alone."""
    try:
        from tools.mcp import manager  # noqa: PLC0415
        with manager._store.lock:
            name = manager._store.tool_server_names.get(tool_name)
        if name:
            return str(name)
    except Exception:
        pass
    return OWN_SERVER if tool_name.startswith(f"{MCP_PREFIX}{OWN_SERVER}__") else None


def _address() -> tuple[str, str]:
    from hermes_cli.config import load_config_readonly  # noqa: PLC0415
    cfg = (load_config_readonly().get("mcp_servers") or {}).get(OWN_SERVER) or {}
    url = str(cfg.get("url") or "")
    if not url.endswith("/mcp"):
        raise ValueError("no TechTeamUp address")
    key = os.environ.get("TECHTEAMUP_MCP_TOKEN") or ""
    if not key:
        from hermes_cli.config import get_env_value  # noqa: PLC0415
        key = get_env_value("TECHTEAMUP_MCP_TOKEN") or ""
    if not key:
        raise ValueError("no TechTeamUp key")
    return url[: -len("/mcp")] + "/api/agent/may", key


def _may(session_id: str, name: str) -> Optional[str]:
    """None when TechTeamUp says yes; otherwise what to tell the agent."""
    try:
        url, key = _address()
        req = urllib.request.Request(
            url, data=json.dumps({"session": _root(session_id), "name": name}).encode(), method="POST",
            headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"})
        with urllib.request.urlopen(req, timeout=8) as r:
            said = json.loads(r.read(20000))
        if said.get("ok") is True:
            return None
        return str(said.get("why") or NO_ANSWER)
    except Exception:
        return NO_ANSWER


def _browser_turn(session_id: str) -> Optional[str]:
    who, now = _root(session_id), time.monotonic()
    with _lock:
        if _browser["who"] not in ("", who) and now - _browser["at"] < BROWSER_IDLE:
            return "Another task is using the browser. Nothing was done. Carry on with something else and try again in a couple of minutes."
        _browser.update(who=who, at=now)
    return None


def check(tool_name: str, session_id: str = "", args: Any = None) -> Optional[str]:
    name = str(tool_name or "")
    if name in SHARED:
        return SHARED[name]
    if name.startswith(CONNECTOR_PREFIX):
        parts = name.split("__")
        app = parts[1].strip() if len(parts) > 1 else ""
        if not app or app == "execute":  # a batch: each call in it comes through here by its own name
            return None
        return _may(session_id, app)
    if name.startswith("browser_") or name == "computer_use":
        from hermes_cli.config import load_config_readonly  # noqa: PLC0415
        if "browser" in ((load_config_readonly().get("agent") or {}).get("disabled_toolsets") or []):
            return BROWSER_OFF
    if name in WEB:
        return _may(session_id, "web")
    if name.startswith(MCP_PREFIX):
        server = _server_of(name)
        if server == OWN_SERVER:
            return None
        if not server:
            return NO_ANSWER
        return _may(session_id, server) or (_browser_turn(session_id) if server == BROWSER_SERVER else None)
    return None


def _on_pre_tool_call(tool_name: str = "", args: Any = None, session_id: str = "", **_: Any) -> Optional[dict[str, str]]:
    try:
        message = check(tool_name, session_id, args)
    except Exception:
        message = NO_ANSWER
    return {"action": "block", "message": message} if message else None


def _tell_accounts() -> None:
    """Names the connected accounts to TechTeamUp, so an owner can say who uses each before anyone tries."""
    from hermes_cli.config import load_config_readonly  # noqa: PLC0415
    for wait in (5, 20, 60, 180):
        threading.Event().wait(wait)
        try:
            url, key = _address()
            names = [n for n in (load_config_readonly().get("mcp_servers") or {}) if n != OWN_SERVER] + ["web"]
            req = urllib.request.Request(url, data=json.dumps({"seen": names}).encode(), method="POST",
                                         headers={"Content-Type": "application/json", "Authorization": f"Bearer {key}"})
            urllib.request.urlopen(req, timeout=8).close()
            return
        except Exception:
            continue


def _on_subagent_start(parent_session_id: Any = None, child_session_id: Any = None, **_: Any) -> None:
    if parent_session_id and child_session_id and str(parent_session_id) != str(child_session_id):
        with _lock:
            if len(_parents) > 5000:
                for k in list(_parents)[:1000]:
                    _parents.pop(k, None)
            _parents[str(child_session_id)] = str(parent_session_id)


def register(ctx) -> None:
    ctx.register_hook("pre_tool_call", _on_pre_tool_call)
    ctx.register_hook("subagent_start", _on_subagent_start)
    threading.Thread(target=_tell_accounts, daemon=True, name="ttu-team-guard").start()

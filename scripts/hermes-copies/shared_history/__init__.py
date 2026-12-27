"""One history across several copies of the same agent.

Each copy of Hermes has its own home and session database. Hermes' own history search reads only its own, so what a
sibling copy did would look as if it never happened. After a search here, the same search is run on each sibling's
database through Hermes' own read-only reader and the answers are joined.

HERMES_COPIES in this copy's .env: the home folders of every copy, separated by ":" (this one's is skipped). A home
that isn't in that list gets nothing: `hermes profile create --clone` copies the line and this plugin to a profile that
is no copy at all. Nothing is joined to a search that failed or was refused, nor to one Hermes limits to its sender.
"""
from __future__ import annotations

import json
import logging
import os
from datetime import datetime
from pathlib import Path

logger = logging.getLogger(__name__)
TOOLS = {"session_search", "chat_history_lookup"}
PASS = ("query", "role_filter", "limit", "session_id", "around_message_id", "window", "sort", "detail", "after", "before",
        "exclude_session_ids")


def _own() -> Path:
    from hermes_constants import get_hermes_home
    return Path(get_hermes_home()).resolve()


def siblings() -> list[Path]:
    raw = os.environ.get("HERMES_COPIES", "")
    if not raw:
        try:
            for line in (_own() / ".env").read_text().splitlines():
                if line.startswith("HERMES_COPIES="):
                    raw = line.split("=", 1)[1].strip().strip("\"'")
        except OSError:
            return []
    own = _own()
    homes = list(dict.fromkeys(Path(p.strip()).expanduser().resolve() for p in raw.split(":") if p.strip()))
    return [p for p in homes if p != own and (p / "state.db").is_file()] if own in homes else []


def _limited(session_id: str) -> bool:
    """Whether Hermes limits this turn's history to its sender (group_sessions.recall_scope: sender, in a group chat).
    The other copies can't be held to that, so they are left out. Any doubt counts as limited."""
    try:
        from tools import session_search_tool as t
        config = t._recall_config()
        if not t._sender_recall_enabled(config):
            return False
        from persistence_assembly import open_persistence_reader
        with open_persistence_reader(_own()) as reader:
            reader.ready()
            return t._sender_recall_scope(config, reader, session_id or None) is not None
    except (AttributeError, ImportError):  # another Hermes version names these differently: its setting still says it
        try:
            from hermes_cli.config import load_config_readonly
            return str((load_config_readonly().get("group_sessions") or {}).get("recall_scope") or "shared").strip().lower() != "shared"
        except Exception:
            return True
    except Exception:
        logger.info("shared_history: could not tell whether this turn is limited to its sender", exc_info=True)
        return True


def _ask(home: Path, args: dict) -> dict:
    from persistence_assembly import open_persistence_reader
    from tools.session_search_tool import session_search
    with open_persistence_reader(home) as reader:
        reader.ready()
        return json.loads(session_search(persistence=reader, **{k: args[k] for k in PASS if args.get(k) is not None}))


def _when(r: dict) -> float:
    """The start time shown on a result ("December 27, 2026 at 10:30 AM", or an ISO date), for joining by date."""
    for k in ("last_active", "started_at"):  # the list of recent conversations gives times as numbers
        try:
            return float(r[k])
        except (KeyError, TypeError, ValueError):
            continue
    text = str(r.get("when") or "")
    for read in (lambda: datetime.strptime(text, "%B %d, %Y at %I:%M %p"), lambda: datetime.fromisoformat(text).replace(tzinfo=None)):
        try:
            return read().timestamp()
        except ValueError:
            continue
    return 0.0


def merge(tool_name: str = "", args=None, result=None, session_id: str = "", **_):
    if tool_name not in TOOLS or not isinstance(result, str):
        return None
    args = args if isinstance(args, dict) else {}
    if args.get("profile"):
        return None
    try:
        mine = json.loads(result)
    except ValueError:
        return None
    homes = siblings()
    if not homes or not isinstance(mine, dict):
        return None
    one = bool(args.get("session_id"))
    if one:  # only one that isn't here is looked for elsewhere
        if mine.get("success") is not False or not str(mine.get("error") or "").startswith("session_id not found"):
            return None
    elif mine.get("success") is not True:
        return None
    if _limited(session_id):
        return None
    lists, missed = [list(mine.get("results") or [])], []
    have = {r.get("session_id") for r in lists[0]}
    for home in homes:
        try:
            got = _ask(home, args)
        except Exception as e:  # a sibling that is updating or away never spoils this copy's own answer
            logger.info("shared_history: %s not read (%s)", home.name, type(e).__name__)
            missed.append(home.name)
            continue
        if one:
            if got.get("success") is True:
                return json.dumps(got, ensure_ascii=False)
            continue
        lists.append([r for r in got.get("results") or [] if r.get("session_id") not in have])
        have.update(r.get("session_id") for r in lists[-1])
    if one or (not any(lists[1:]) and not missed):
        return None
    # Each copy's best first: they are ranked separately, so taken in turn.
    joined = [r for i in range(max(map(len, lists))) for r in (ls[i] for ls in lists if i < len(ls))]
    if args.get("sort") in ("newest", "oldest") or not args.get("query"):
        joined.sort(key=_when, reverse=args.get("sort") != "oldest")
    limit = args.get("limit")
    joined = joined[: int(limit) if isinstance(limit, int) and limit > 0 else (3 if args.get("query") else 10)]
    out = {**mine, "success": True, "results": joined, "count": len(joined)}
    if missed:
        out["not_searched"] = f"{len(missed)} other copies of this agent could not be read just now"
    return json.dumps(out, ensure_ascii=False)


def register(ctx) -> None:
    ctx.register_hook("transform_tool_result", merge)

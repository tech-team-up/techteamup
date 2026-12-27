"""The first copy decides which add-ons this agent has.

A copy takes them over when it starts, so one turned on since is missing here. When that add-on can refuse a tool
(TechTeamUp's team guard, say), this copy would do what the first one refuses, so it refuses every tool until it is
restarted. Not part of first_copy_schedules: Hermes loads a scheduler on its own and ignores any other hook it brings.
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Any, Callable, Optional

from .addons import missing, plugins_of


def _read(home: Path) -> Any:
    from ruamel.yaml import YAML
    return YAML(typ="safe", pure=True).load((home / "config.yaml").read_text())


class SameAddons:
    """Holds what this copy started with against what the first copy has now."""

    def __init__(self, own: Path, first: Path, read: Callable[[Path], Any] = _read) -> None:
        self.first, self.read, self.own = first, read, own
        self.here = plugins_of(read(own))
        self.seen: Any = None
        self.gone: Optional[list[str]] = None  # None: never yet read

    def check(self, **_: Any) -> Optional[dict[str, str]]:
        try:
            s = os.stat(self.first / "config.yaml")
            now = (s.st_mtime_ns, s.st_size, s.st_ino)
            if now != self.seen:
                self.gone, self.seen = missing(plugins_of(self.read(self.first)), self.here, self.first), now
        except Exception:  # half an edit: what was last read still holds
            if self.gone is None:
                return self._no("it can't read the first copy's settings")
        return self._no(f"it lacks {', '.join(self.gone)}, which the first copy has") if self.gone else None

    def _no(self, why: str) -> dict[str, str]:
        return {"action": "block", "message": f"This copy of the agent has to be restarted before it can use any tool: {why}. "
                f"Nothing was done. Tell the person to run: systemctl --user restart hermes-copy-{self.own.name}"}


def register(ctx) -> None:
    from hermes_constants import get_hermes_home
    own = Path(get_hermes_home()).resolve()
    said = [ln.split("=", 1)[1].strip() for ln in (own / ".env").read_text().splitlines() if ln.startswith("HERMES_COPIES=")]
    homes = [Path(p).resolve() for p in (said[-1] if said else "").split(":") if p.strip()]
    if own in homes[1:]:
        ctx.register_hook("pre_tool_call", SameAddons(own, homes[0]).check)

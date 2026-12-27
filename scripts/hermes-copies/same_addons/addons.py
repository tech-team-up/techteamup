"""Which add-ons the first copy has that another copy lacks. No Hermes imports: the set-up program uses it too."""
from __future__ import annotations

from pathlib import Path


def plugins_of(config) -> tuple[set[str], set[str]]:
    """The add-ons a config.yaml turns on, and the ones it turns off by name."""
    p = (config or {}).get("plugins") or {}
    off = {str(x) for x in p.get("disabled") or []}
    return {str(x) for x in p.get("enabled") or []} - off, off


def can_refuse(first: Path, name: str) -> bool:
    """Whether an add-on can stop a tool from running. One whose files aren't in the first copy's folder counts too."""
    d = Path(first) / "plugins" / name
    if not d.is_dir():
        return True
    for f in [*d.glob("*.y*ml"), *d.rglob("*.py")]:
        try:
            if "pre_tool_call" in f.read_text(errors="replace"):
                return True
        except OSError:
            return True
    return False


def missing(first_has: tuple[set[str], set[str]], here: tuple[set[str], set[str]], first: Path, only_refusers: bool = True) -> list[str]:
    """On in the first copy and not here. One this copy turns off by name (copy.yaml) is somebody's choice."""
    gone = sorted(first_has[0] - here[0] - here[1])
    return [n for n in gone if can_refuse(first, n)] if only_refusers else gone

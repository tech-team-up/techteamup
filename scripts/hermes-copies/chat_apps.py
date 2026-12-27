"""Which chat apps Hermes can answer, and the .env names that turn each on, as Hermes itself lists them.

Run by hermes_copies.py with Hermes' own Python: chat_apps.py <Hermes' program folder>. Prints JSON {id: [names]}.
"""
import json
import sys

sys.path.insert(0, sys.argv[1])

from hermes_cli.backup_keep_host.messaging import _bot_platforms  # noqa: E402

print("\n" + json.dumps({pid: list(names) for pid, (_label, names) in _bot_platforms().items()}))

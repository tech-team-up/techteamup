#!/usr/bin/env python3
"""Connect a Hermes agent's AI accounts for TechTeamUp (Admin settings > AI accounts).

TechTeamUp runs this as the command in AI_ACCOUNTS_COMMAND, as the user the agent runs as (on a
server where the app and the agent are separate users, through a sudo rule that allows this one
command and nothing else). It only drives Hermes' own commands: `hermes auth add`, `hermes auth
list` and `hermes auth remove`. Hermes does the sign-in and keeps the credentials in its own store;
this script never reads, writes or prints a token or a key.

  status                     the accounts Hermes holds, as JSON (names and kinds, never secrets)
  connect anthropic [NAME]   Claude sign-in: prints the sign-in link, then reads the code the person
                             pastes from standard input
  connect openai-codex [NAME] ChatGPT sign-in (device code): prints the link and the code, finishes
                             by itself once the person signs in
  key anthropic|openai-api   an API key, read from standard input
  remove PROVIDER ID         removes one account (ID from status)

Standard output is JSON, one object per line. Hermes' own output is never passed on: only a link
and a code that match the provider's known sign-in pages, and fixed messages. Python 3, standard
library only, no shell. Exit 0 means it worked.
"""
import errno
import json
import os
import pty
import re
import select
import shutil
import signal
import subprocess
import sys
import termios
import time

SIGN_IN = ("anthropic", "openai-codex")
KEY = ("anthropic", "openai-api")
LISTED = ("anthropic", "openai-codex", "openai-api")
SIGN_IN_WAIT = int(os.environ.get("TTU_SIGN_IN_WAIT") or 15 * 60)  # the longest a sign-in is kept open, in seconds
ANSI = re.compile(r"\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07|\r")
CLAUDE_LINK = re.compile(r"https://claude\.ai/oauth/authorize\?[A-Za-z0-9._~%&=+\-]+")
OPENAI_LINK = re.compile(r"https://auth\.openai\.com/codex/device\b")
DEVICE_CODE = re.compile(r"^\s*([A-Z0-9]{4,8}-[A-Z0-9]{4,8})\s*$", re.M)
PASTED_CODE = re.compile(r"^[A-Za-z0-9_\-]{8,400}(#[A-Za-z0-9_\-]{8,200})?$")
KEY_SHAPE = {"anthropic": re.compile(r"^sk-ant-[A-Za-z0-9_\-]{20,400}$"),
             "openai-api": re.compile(r"^sk-[A-Za-z0-9_\-]{20,400}$")}
LIST = re.compile(r"^([a-z0-9][a-z0-9_.:-]*) \((\d+) credentials?\):")
RESTING = re.compile(r"\([^()]*\d[smhd][^()]* left\)|\bexhausted\b|\bcooling\b|\brate-limited\b")
LIMIT = re.compile(r"\brate-limited\b")
SIGNED_OUT = re.compile(r"\bsigned out\b")
REFUSED = re.compile(r"re-auth may be required")
ROW = re.compile(r"^\s+#(\d+)\s+(.+?)\s+(oauth|api_key)\s+id=([A-Za-z0-9]+)\s+priority=\d+\s*(.*)$")


def say(**event):
    sys.stdout.write(json.dumps(event) + "\n")
    sys.stdout.flush()


def fail(why, code=1):
    say(event="failed", why=why)
    sys.exit(code)


def hermes():
    found = os.environ.get("HERMES_BIN") or shutil.which("hermes")
    if not found:
        home = os.path.expanduser("~/.local/bin/hermes")
        found = home if os.access(home, os.X_OK) else None
    if not found:
        fail("Hermes isn't installed for this user, so there is nothing to connect.", 3)
    return found


def child_env():
    env = {k: v for k, v in os.environ.items() if k in ("HOME", "USER", "LOGNAME", "PATH", "LANG", "HERMES_HOME", "XDG_RUNTIME_DIR")}
    env.setdefault("HOME", os.path.expanduser("~"))
    env["PATH"] = env.get("PATH") or "/usr/local/bin:/usr/bin:/bin"
    local = os.path.join(env["HOME"], ".local/bin")
    if local not in env["PATH"].split(":"):
        env["PATH"] = f"{local}:{env['PATH']}"
    env.update(NO_COLOR="1", TERM="dumb", PYTHONUNBUFFERED="1", COLUMNS="400", BROWSER="true")
    return env


def run(args, timeout=90):
    """A Hermes command that needs no answers. Returns (exit code, output with colours removed)."""
    try:
        p = subprocess.run([hermes(), *args], env=child_env(), stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout)
    except subprocess.TimeoutExpired:
        fail("Hermes took too long to answer.")
    return p.returncode, ANSI.sub("", (p.stdout or "") + (p.stderr or ""))


def accounts():
    """Every provider's accounts, from one reading (Hermes takes about a second to start, so never one each).
    How an account stands is the rest of its own line: resting until a time (`limit` when that is a usage limit, not
    some other error), signed out for good, refused last time (it may need signing in again, Hermes isn't sure), or
    nothing. A line under it about one model only is left out, since the account still works for the others."""
    code, out = run(["auth", "list"])
    if code != 0:
        fail("Hermes couldn't list its accounts.")
    found = {p: [] for p in LISTED}
    said = {}  # how many Hermes says each provider has
    rows = None
    for line in out.splitlines():
        head = LIST.match(line)
        if head:
            rows = found.get(head.group(1))
            said[head.group(1)] = int(head.group(2))
            continue
        m = ROW.match(line)
        if m and rows is not None:
            index, label, kind, ident, rest = m.groups()
            src = rest.replace("←", "").strip()
            gone = bool(SIGNED_OUT.search(src))
            rows.append({"index": int(index), "id": ident, "label": label.strip()[:80], "kind": "api_key" if kind == "api_key" else "sign_in",
                         "from_settings": src.startswith("env") or "env:" in src, "signed_out": gone,
                         "refused": not gone and bool(REFUSED.search(src)), "limit": bool(LIMIT.search(src)),
                         "resting": not gone and "ready to retry" not in src and not REFUSED.search(src) and bool(RESTING.search(src))})
    # A line this script can't read must never pass for an account that isn't there.
    if any(len(found[p]) != said.get(p, 0) for p in LISTED):
        fail("Hermes' list of accounts couldn't be read in full.")
    return found


class Session:
    """`hermes auth add ...` on a pseudo-terminal, so its prompts work as they do for a person."""

    def __init__(self, args):
        self.out = ""
        self.pid, self.fd = pty.fork()
        if self.pid == 0:
            try:
                os.execve(hermes(), [hermes(), *args], child_env())
            finally:
                os._exit(127)
        # Nothing typed in is echoed back, so a pasted code or key never appears in the output.
        attrs = termios.tcgetattr(self.fd)
        attrs[3] &= ~termios.ECHO
        termios.tcsetattr(self.fd, termios.TCSANOW, attrs)
        for s in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(s, self.stop)

    def stop(self, *_, why="The sign-in was cancelled."):
        try:
            os.killpg(self.pid, signal.SIGTERM)
        except OSError:
            pass
        say(event="failed", why=why)
        os._exit(1)

    def read(self, until, wait):
        """Reads until `until(out)` is true, Hermes exits or `wait` seconds pass. True if it matched."""
        end = time.monotonic() + wait
        while time.monotonic() < end:
            if until(self.out):
                return True
            ready, _, _ = select.select([self.fd], [], [], 0.5)
            if not ready:
                continue
            try:
                chunk = os.read(self.fd, 65536)
            except OSError as e:
                if e.errno == errno.EIO:
                    return until(self.out)
                raise
            if not chunk:
                return until(self.out)
            self.out = (self.out + ANSI.sub("", chunk.decode("utf-8", "replace")))[-200_000:]
        return until(self.out)

    def type(self, text):
        os.write(self.fd, (text + "\n").encode())

    def finish(self, wait):
        self.read(lambda _o: False, wait)
        end = time.monotonic() + 10
        while time.monotonic() < end:
            done, status = os.waitpid(self.pid, os.WNOHANG)
            if done:
                return os.waitstatus_to_exitcode(status)
            time.sleep(0.2)
        os.killpg(self.pid, signal.SIGKILL)
        return -1


def label_of(out, provider):
    """The name Hermes gave the account, for the page. Whether it was saved is Hermes' exit code, never these words: with
    echo off they follow the prompt on its own line, and a search from the start of a line once called a saved one failed."""
    m = re.search(rf"Added {re.escape(provider)} (?:OAuth )?credential #\d+: \"(.*)\"", out)
    return m.group(1)[:80] if m else ""


def connect(provider, name=""):
    if provider not in SIGN_IN:
        fail("That account can't be signed in to from here.", 2)
    if name and not re.fullmatch(r"[A-Za-z0-9-]{2,32}", name):
        fail("That name can't be used.", 2)
    # Which account this sign-in adds is told from the ones there before, by its name too, as two people may sign in at once.
    before = {r["id"] for r in accounts()[provider]} if name else set()
    s = Session(["auth", "add", provider, "--type", "oauth", "--no-browser", *(["--label", name] if name else [])])
    # One end for the whole sign-in, whatever it is waiting for: a connection that drops without a word closes nothing.
    signal.signal(signal.SIGALRM, lambda *_: s.stop(why="The sign-in ran out of time. Start again."))
    signal.alarm(SIGN_IN_WAIT)
    if provider == "anthropic":
        if not s.read(lambda o: CLAUDE_LINK.search(o) and "Authorization code:" in o, 60):
            fail("Hermes didn't start the Claude sign-in.")
        say(event="link", url=CLAUDE_LINK.search(s.out).group(0), needs_code=True)
        line = sys.stdin.readline().strip()
        if not line:
            s.stop()
        if not PASTED_CODE.match(line):
            os.killpg(s.pid, signal.SIGTERM)
            fail("That isn't the code from Claude's page. Start again and copy the whole code.")
        s.type(line)
        line = None
        code = s.finish(120)
    else:
        if not s.read(lambda o: OPENAI_LINK.search(o) and DEVICE_CODE.search(o.split("Enter this code", 1)[-1]) and "Enter this code" in o, 60):
            fail("Hermes didn't start the ChatGPT sign-in.")
        say(event="link", url=OPENAI_LINK.search(s.out).group(0), code=DEVICE_CODE.search(s.out.split("Enter this code", 1)[-1]).group(1), needs_code=False)
        code = s.finish(SIGN_IN_WAIT)
    if code == 0:
        new = [r["id"] for r in accounts()[provider] if r["id"] not in before and r["label"] == name] if name else []
        say(event="done", label=label_of(s.out, provider), same_account="same OpenAI account" in s.out, **({"id": new[-1]} if new else {}))
        return
    if "state mismatch" in s.out.lower() or "did not return credentials" in s.out:
        fail("Claude didn't accept that code. Start again and paste the code from the page that sign-in opened.")
    if "expired" in s.out.lower() or "timed out" in s.out.lower():
        fail("The sign-in ran out of time. Start again.")
    if "denied" in s.out.lower():
        fail("The sign-in was turned down on the provider's page.")
    fail("The sign-in didn't finish. Start again.")


def key(provider):
    if provider not in KEY:
        fail("That kind of key can't be added here.", 2)
    value = sys.stdin.readline().strip()
    if not KEY_SHAPE[provider].match(value):
        fail("That doesn't look like an Anthropic API key (it starts sk-ant-)." if provider == "anthropic" else "That doesn't look like an OpenAI API key (it starts sk-).", 2)
    s = Session(["auth", "add", provider, "--type", "api-key", "--label", "API key"])
    if not s.read(lambda o: "API key" in o and o.rstrip().endswith(":"), 60):
        fail("Hermes didn't ask for the key.")
    s.type(value)
    value = None
    code = s.finish(60)
    if code == 0:
        say(event="done")
        return
    fail("Hermes didn't save the key.")


def remove(provider, ident):
    if provider not in LISTED or not re.fullmatch(r"[A-Za-z0-9]{1,32}", ident or ""):
        fail("No such account.", 2)
    rows = accounts()[provider]
    if not any(r["id"] == ident for r in rows):
        fail("That account is already gone.", 4)
    # Hermes takes a word that is no id as a place in the list or a name, so an id that could be either is refused: if the
    # account went in the meantime, another one would go in its place.
    if (ident.isdecimal() and int(ident) < 1000) or any(r["label"].lower() == ident.lower() for r in rows):
        fail(f"This account can't be told apart from another by its id. Remove it on the agent's machine with hermes auth remove {provider}.")
    # By its id, never its place in the list: the order can change between the reading and the removal.
    code, _out = run(["auth", "remove", provider, ident])
    if code != 0 or any(r["id"] == ident for r in accounts()[provider]):
        fail("Hermes couldn't remove it.")
    say(event="done")


def main(argv):
    if not argv:
        fail("Say what to do: status, connect, key or remove.", 2)
    cmd, rest = argv[0], argv[1:]
    if cmd == "status" and not rest:
        say(event="status", accounts=accounts())
    elif cmd == "connect" and len(rest) in (1, 2):
        connect(*rest)
    elif cmd == "key" and len(rest) == 1:
        key(rest[0])
    elif cmd == "remove" and len(rest) == 2:
        remove(rest[0], rest[1])
    else:
        fail("Unknown command.", 2)


if __name__ == "__main__":
    main(sys.argv[1:])

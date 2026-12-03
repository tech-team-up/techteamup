#!/bin/sh
# Runs the given command (the test suite, from `npm test`) while holding a lock shared by every
# checkout on this machine, so test runs queue instead of running side by side. A full run starts
# dozens of headless browsers; several worktrees running it at once fill memory and swap and the
# disk's journal, and anything else on that disk (a live install's database) waits seconds on each
# write. The lock is a file in /tmp, so it covers every checkout and worktree on the machine.
# flock holds it until the command exits, however it ends; the command and its children never get
# the lock's descriptor (-o), so a browser left running after a test can't keep it.
#
#   TTU_TEST_LOCK=/path   use another lock file (the lock's own tests do)
#   TTU_TEST_LOCK=off     no lock (a machine that only ever runs one checkout's tests)
#
# Without flock (macOS) it runs straight away.
lock="${TTU_TEST_LOCK:-/tmp/techteamup-tests.lock}"
if [ -n "$TTU_TEST_LOCK_HELD" ] || [ "$lock" = off ] || ! command -v flock >/dev/null 2>&1; then
  exec "$@"
fi
export TTU_TEST_LOCK_HELD=1
# The lock file is shared between users, so anyone can open it.
( umask 000; : >>"$lock" ) 2>/dev/null
if ! flock -n -o "$lock" true; then
  echo "Waiting for another test run on this machine to finish (lock $lock)..." >&2
fi
exec flock -o "$lock" "$@"

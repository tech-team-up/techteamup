#!/bin/sh
# Runs the given command (the test suite, from `npm test`) while holding a lock shared by every
# checkout on this machine, so test runs queue instead of running side by side. A full run starts
# dozens of headless browsers; several worktrees running it at once fill memory and swap and the
# disk's journal, and anything else on that disk (a live install's database) waits seconds on each
# write. The lock is a file in /tmp, so it covers every checkout and worktree on the machine.
# flock holds it until the command exits, however it ends; the command and its children never get
# the lock's descriptor (-o), so a browser left running after a test can't keep it.
#
# Each run also gets its own scratch folder as TMPDIR (so os.tmpdir() inside every test), removed
# when the run ends, however it ends. Tests make folders with mkdtemp and many never remove them:
# by Dec 2026 they had left ~45,000 folders (2.6 GB) in the machine's /tmp, on the root disk,
# where nothing ever ages them.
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
# The random part is glued to the name (no dot or dash before it), so the folder can never read as a
# task's scratch folder named after its ref (ttu-testrun.ab1234 read as task AB-1234, src/timeline.js
# refsIn) and change what the tests under it see.
run_tmp=$(mktemp -d "${TMPDIR:-/tmp}/ttu-testrunXXXXXX") || exec flock -o "$lock" "$@"
trap 'rm -rf "$run_tmp"' EXIT
# The run goes in the background so a signal to this script reaches it at once (a shell waiting on
# a foreground command defers its traps until that command ends): INT or TERM is passed on as TERM,
# as `timeout` or a stopped release would deliver it, and the scratch folder still goes.
TMPDIR="$run_tmp" flock -o "$lock" "$@" &
child=$!
trap 'kill -TERM "$child" 2>/dev/null' INT TERM
wait "$child"
status=$?
while kill -0 "$child" 2>/dev/null; do
  wait "$child"
  status=$?
done
exit "$status"

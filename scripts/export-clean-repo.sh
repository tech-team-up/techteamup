#!/usr/bin/env bash
# Writes the current tracked tree (HEAD) as a fresh repository with a single commit and
# no history, for a public release. Ignored files (env, database, internal notes) are
# never included. Rotate anything a history scan found before publishing.
set -euo pipefail
dest="${1:?usage: scripts/export-clean-repo.sh <empty-destination-dir>}"
root="$(git -C "$(dirname "$0")/.." rev-parse --show-toplevel)"
if [ -e "$dest" ] && [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then echo "Destination is not empty: $dest" >&2; exit 1; fi
mkdir -p "$dest"
git -C "$root" archive --format=tar HEAD | tar -x -C "$dest"
git -C "$dest" init -q -b main
git -C "$dest" add -A
git -C "$dest" -c user.name="TechTeamUp" -c user.email="noreply@example.com" commit -q -m "TechTeamUp $(git -C "$root" rev-parse --short HEAD)"
echo "Clean repository written to $dest ($(git -C "$dest" ls-files | wc -l) files, 1 commit)."

// docs/internals.md names the code it describes, so a rename in the code leaves the notes pointing at
// something that has gone, and nothing else would say so. Every file, constant and function it names in
// backticks has to be somewhere in the repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const NOTES = 'docs/internals.md';
// Names that belong to other programs (Hermes' Honcho plugin, Codex' app server).
const NOT_OURS = new Set(['a2aSessions', 'developerInstructions']);

test('every file, constant and function docs/internals.md names is still in the code', () => {
  // New files not yet added count, and ones deleted but not yet committed don't.
  const files = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard'], { cwd: root }).toString().split('\n').filter((f) => f && fs.existsSync(path.join(root, f)));
  const words = new Set();
  for (const f of files) {
    if (f === NOTES || f === 'test/notes-names.test.js' || !/\.(js|mjs|cjs|css|md|ya?ml|sh|py|example|json|service|slice)$|^Dockerfile$/.test(f)) continue;
    for (const w of fs.readFileSync(path.join(root, f), 'utf8').match(/[A-Za-z_$][\w$]*/g) || []) words.add(w);
  }
  const have = new Set(files);
  const gone = [];
  fs.readFileSync(path.join(root, NOTES), 'utf8').split('\n').forEach((line, i) => {
    for (const [, p] of line.matchAll(/(?<![\w/.-])((?:src|test|scripts|public|voice|relay|docs|deploy|seed)\/[\w./-]+\.(?:js|mjs|cjs|py|sh|css|md|json))\b/g)) if (!have.has(p)) gone.push(`line ${i + 1}: ${p}`);
    for (const [, name] of line.matchAll(/`([A-Z][A-Z0-9]*_[A-Z0-9_]+|[a-z][a-z0-9]*[A-Z]\w*)\b(?:\([^`]*\))?`/g)) if (!words.has(name) && !NOT_OURS.has(name)) gone.push(`line ${i + 1}: ${name}`);
  });
  assert.deepEqual(gone, [], `${NOTES} names code that isn't there. Give each its new name, or take it out (a name from another program goes in NOT_OURS in this test).`);
});

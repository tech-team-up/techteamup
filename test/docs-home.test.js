// The documentation's one home is techteamup.com/docs. The repo keeps only short pointers where the
// user docs used to be (so old links still land), plus docs/internals.md for contributors. Nothing in
// the code, its messages or its config may send people to a pointer instead of the page itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { plainHttpWarning } from '../src/views.js';

const root = path.resolve(import.meta.dirname, '..');
const MOVED = ['install', 'how-it-works', 'agent-adapters', 'people-and-access', 'settings-and-connections', 'security', 'send-later', 'hold-all-work', 'voice-subscription-fallback'];
const tracked = () => execFileSync('git', ['ls-files'], { cwd: root }).toString().split('\n').filter(Boolean);

test('every moved docs page is a short pointer to its techteamup.com page', () => {
  for (const name of MOVED) {
    const text = fs.readFileSync(path.join(root, 'docs', `${name}.md`), 'utf8');
    assert.match(text, /This page has moved to \[techteamup\.com\/docs\/[a-z-]*\]\(https:\/\/techteamup\.com\/docs\/[a-z-]+\/(#[a-z-]+)?\)/, name);
    assert.ok(text.split('\n').length <= 6, `${name}.md stays a pointer`);
  }
});

test('nothing outside docs/ points at a moved docs page or the GitHub copy of the docs', () => {
  const moved = new RegExp(`docs/(${MOVED.join('|')})\\.md|github\\.com/tech-team-up/techteamup/blob/[^/]+/docs/`);
  const found = [];
  for (const file of tracked()) {
    if (file.startsWith('docs/') || file === 'test/docs-home.test.js' || !/\.(js|mjs|cjs|md|ya?ml|sh|py|example|json)$|^Dockerfile$/.test(file)) continue;
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    text.split('\n').forEach((line, i) => { if (moved.test(line)) found.push(`${file}:${i + 1}`); });
  }
  assert.deepEqual(found, []);
});

test('the in-app docs links open the techteamup.com pages in a new tab', () => {
  assert.match(plainHttpWarning(true), /<a href="https:\/\/techteamup\.com\/docs\/security\/#https" target="_blank" rel="noopener">/);
  const views = fs.readFileSync(path.join(root, 'src', 'views.js'), 'utf8');
  assert.match(views, /const SECURITY_DOC = 'https:\/\/techteamup\.com\/docs\/security\/#member-runs';/);
});

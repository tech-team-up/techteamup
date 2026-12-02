import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createErrorLog, fingerprint, gitBuildOrder, normaliseMessage } from '../src/errors.js';
import { setup } from './helpers.js';

// Real messages from the 22/10 03:45 UK Hermes restart: one fault, 41 rows before this fix.
const restart = [
  'worker 67: Hermes GET /api/sessions/20261021_201013_b07431/messages?inline_images=false&order=oldest&limit=500&offset=0 -> 502: ',
  'worker 64: Hermes GET /api/sessions/20261021_194613_5d0ecb/messages?inline_images=false&order=oldest&limit=500&offset=0 -> 502: ',
  'worker 48: Hermes GET /api/sessions/20261020_123523_b5f377/messages?inline_images=false&order=oldest&limit=500&offset=0 -> 502: ',
  'worker 15: Hermes GET /api/sessions/20261021_131920_4c5236/messages?inline_images=false&order=oldest&limit=500&offset=0 -> 502: ',
  'worker 56: Hermes GET /api/sessions/api_1792607115_02a98eee/messages?inline_images=false&order=oldest&limit=500&offset=0 -> 502: ',
  'worker 70: Hermes GET /api/sessions/claude_code:0f6b2a1e-9c1d-4e5f-8a7b-3c2d1e0f9a8b/messages?inline_images=false&order=oldest&limit=500&offset=0 -> 502: ',
  'worker 71: Hermes GET /api/sessions/claude_code:5d41c0e2-77aa-4b1b-9e0e-11ab22cd33ef/messages?inline_images=false&order=oldest&limit=500&offset=0 -> 502: ',
  'worker 53: Hermes GET /api/sessions/sa-0-91dc1595/messages?inline_images=false&order=oldest&limit=500&offset=0 -> 502: ',
];

test('session ids of every shape (date_time_hex, api_n_hex, claude_code:uuid, sa-n-hex) normalise the same', () => {
  const norm = new Set(restart.map(normaliseMessage));
  assert.deepEqual([...norm], ['worker #: Hermes GET /api/sessions/#/messages?inline_images=false&order=oldest&limit=#&offset=# -> #:']);
  assert.equal(normaliseMessage('labelling api_1792589779_01ad7b01 failed: no usable labels in reply'), 'labelling # failed: no usable labels in reply');
  assert.equal(normaliseMessage('session 01ad7b01e9 gone'), 'session # gone'); // bare hex id
  assert.equal(normaliseMessage('Live updates lost for 20s: /t/:ref/live'), 'Live updates lost for #s: /t/:ref/live'); // words untouched
});

test('a Hermes restart that fails every helper refresh is one error group', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const errors = createErrorLog({ db, build: '16a9e91' });
  const ids = new Set(restart.map((message) => errors.record({ source: 'server', kind: 'hermes', message, where: 'refresh src/workers.js' })));
  assert.equal(ids.size, 1);
  const [id] = ids;
  assert.equal(errors.group(id).count, restart.length);
  const one = fingerprint({ source: 'server', kind: 'hermes', message: restart[0], where: 'x' });
  assert.equal(one, fingerprint({ source: 'server', kind: 'hermes', message: restart[5], where: 'x' }));
});

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-builds-'));
  const git = (...a) => execFileSync('git', a, { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).toString().trim();
  git('init', '-q');
  const commit = (m) => (git('commit', '-q', '--allow-empty', '-m', m), git('rev-parse', '--short', 'HEAD'));
  const old = commit('old');
  const fixed = commit('fix');
  const later = commit('later');
  return { dir, old, fixed, later };
}

test('a fixed error reported again from a page still on an older build stays fixed but still counts', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const r = repo();
  const isOlderBuild = gitBuildOrder(r.dir);
  const atFix = createErrorLog({ db, build: r.fixed, isOlderBuild });
  const msg = { source: 'browser', kind: 'sse', message: 'Live updates lost for 20s: /events', where: '/t/:ref' };
  const id = atFix.record({ ...msg, build: r.old });
  atFix.mark([id], { status: 'fixed', task_ref: 'SYS-90' });
  assert.equal(atFix.group(id).fixed_build, r.fixed);

  // The owner's phone still had a page from before the release open.
  atFix.record({ ...msg, build: r.old });
  assert.equal(atFix.group(id).status, 'fixed');
  assert.equal(atFix.group(id).count, 2);
  assert.equal(atFix.group(id).last_build, r.old);

  atFix.record({ ...msg, build: r.fixed }); // the fixed build itself: still fixed
  assert.equal(atFix.group(id).status, 'fixed');

  atFix.record({ ...msg, build: r.later }); // back on a later build: open again
  assert.equal(atFix.group(id).status, 'new');
  assert.equal(atFix.group(id).count, 4);

  atFix.mark([id], { status: 'fixed' });
  atFix.record({ ...msg, build: 'dev' }); // a build nobody can place: reopen, to be safe
  assert.equal(atFix.group(id).status, 'new');
  atFix.mark([id], { status: 'fixed' });
  atFix.record({ ...msg, build: 'deadbee' }); // looks like a hash but is not in the history
  assert.equal(atFix.group(id).status, 'new');
  fs.rmSync(r.dir, { recursive: true, force: true });
});

test('the app orders its own builds by git history by default', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const head = execFileSync('git', ['rev-parse', '--short', 'HEAD']).toString().trim();
  const parent = execFileSync('git', ['rev-parse', '--short', 'HEAD~1']).toString().trim();
  const errors = createErrorLog({ db, build: head });
  const id = errors.record({ source: 'server', kind: 'log', message: 'boom on head' });
  errors.mark([id], { status: 'fixed' });
  errors.record({ source: 'server', kind: 'log', message: 'boom on head', build: parent });
  assert.equal(errors.group(id).status, 'fixed');
});

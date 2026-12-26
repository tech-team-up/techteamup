import { test } from 'node:test';
import assert from 'node:assert/strict';
import { taskTop } from '../src/views.js';

const base = { ref: 'T-1', title: 'A long task title', tags: [], summary: 'Doing it', needs: '', result: '', created_at: '2026-10-21T17:00:00Z' };

test('task header shows no working label or Working pill; the activity card is the only working signal', () => {
  const html = taskTop({ ...base, status: 'working' }, { running: true, options: [] });
  assert.doesNotMatch(html, /is on it/);
  assert.doesNotMatch(html, /class="pill s-working"/);
  assert.match(html, /<div class="task-head"[^>]* data-running>/);
});

test('task header still shows the status pill for other statuses', () => {
  for (const status of ['needs_you', 'waiting', 'done']) {
    const html = taskTop({ ...base, status, needs: 'Check it', result: 'Done it' }, { running: false, options: [] });
    assert.match(html, new RegExp(`class="pill s-${status}"`));
    assert.doesNotMatch(html, /data-running/);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setClock } from '../src/clock.js';
import { holdDialog, laterControl, pauseForm } from '../src/views.js';

// The install's clock short name (Admin settings > General) is text, wherever it shows.

test('the clock short name is escaped wherever a page shows it', (t) => {
  t.after(() => setClock({ zone: 'Europe/London', label: 'UK', language: 'UK English' }));
  setClock({ zone: 'Europe/London', label: '"><i id=x>hi</i>' });
  const now = Date.parse('2026-12-02T12:00:00Z');
  for (const html of [laterControl(), holdDialog({ on: false, suggest: null }, now), pauseForm({ ref: 'SC-1', status: 'working' }, now)]) {
    assert.doesNotMatch(html, /<i id=x>/);
    assert.match(html, /&quot;&gt;&lt;i id=x&gt;/);
  }
});

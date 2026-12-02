import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createConnections } from '../src/connections.js';
import { createSecretBox } from '../src/secretbox.js';
import { quiet, setup } from './helpers.js';

// Connection addresses lose their trailing slashes in time that grows with the length only.

test('a saved address ending in many slashes is cleaned without stalling the app', async () => {
  const { db, tasks } = setup();
  tasks.stop();
  const svc = { key: 'fake', name: 'Fake', gives: 'x', needs: 'x', fields: [{ name: 'url', label: 'Fake address', required: true }], env: {}, async test() { return { ok: true, message: 'ok' }; } };
  const c = createConnections({ db, box: createSecretBox(crypto.randomBytes(32)), services: [svc], log: quiet });
  await c.connect('fake', { url: 'http://a.test///' });
  assert.equal(c.config('fake').url, 'http://a.test');
  const started = Date.now();
  await assert.rejects(c.connect('fake', { url: `http://a.test${'/'.repeat(60_000)}x` }), /too long/);
  assert.ok(Date.now() - started < 1000, `took ${Date.now() - started} ms`);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHermes } from '../src/agents/hermes/client.js';

// The gateway's process id comes from /health/detailed (a new one = Hermes restarted).
const quiet = { log() {}, error() {} };
const reply = (body) => async (url, opts) => {
  reply.seen = { url: String(url), auth: opts?.headers?.Authorization };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};

test('gatewayPid reads the pid /health/detailed reports, with the API key', async () => {
  const adapter = createHermes({ url: 'https://hermes.test', key: 'k', fetchImpl: reply({ status: 'ok', pid: 3126714 }), log: quiet });
  assert.equal(await adapter.gatewayPid(), 3126714);
  assert.equal(reply.seen.url, 'https://hermes.test/health/detailed');
  assert.equal(reply.seen.auth, 'Bearer k');
});

test('gatewayPid is null when Hermes does not report one', async () => {
  const adapter = createHermes({ url: 'https://hermes.test', key: 'k', fetchImpl: reply({ status: 'ok' }), log: quiet });
  assert.equal(await adapter.gatewayPid(), null);
});

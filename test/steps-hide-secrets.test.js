import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { hideInStep, shownCall } from '../src/stepsecrets.js';
import { stepHtml } from '../src/views.js';
import { itemText, nowLine } from '../src/workers.js';
import { setup, until } from './helpers.js';

// Made-up values, joined so nothing here looks like a real key to a scanner.
const PW = ['Tea', 'pot', '-91x'].join('');
const KEY = ['sk', 'live', 'a1B2c3D4e5F6g7H8'].join('_');

test('a password or key is hidden however a step carries it', () => {
  for (const s of [
    `mysql --password ${PW} -e "select 1"`,
    `deploy --api-key=${PW}`,
    `sshpass -p '${PW}' ssh box`,
    `curl -s -u owner:${PW} https://x.example/a`,
    `psql postgres://app:${PW}@db.example:5432/shop`,
    `SMTP_PASS=${PW} node send.js`,
    `export API_KEY="${PW}"`,
    `{"login":{"username":"sam","password":"${PW}"}}`,
    JSON.stringify({ command: `curl -H "Authorization: Bearer ${PW}" https://x.example` }),
    `the password is ${PW}`,
    `signed in as shop, password ${PW} accepted`,
    `found ${KEY} in the settings`,
  ]) {
    const shown = hideInStep(s);
    assert.ok(!shown.includes(PW) && !shown.includes(KEY), shown);
    assert.match(shown, /\[hidden\]/);
  }
});

test('ordinary words and code stay readable', () => {
  for (const s of [
    'node send.js --port 8080 --name password-reset',
    'curl -H "Authorization: $API_TOKEN" https://x.example',
    'const secret = process.env.APP_SECRET;',
    '{"two_factor":true,"password":null,"total":480.5}',
    'Opened https://shop.example:8443/orders/77 and read 12 orders',
    'cp -p notes.txt backup/',
    'commit 4e03322 on main',
    'Asked for the password twice, then opened order 77',
  ]) assert.equal(hideInStep(s), s);
});

test('a value hidden in the command is hidden in its answer too, and the other way round', () => {
  const a = shownCall({ preview: '', args: { command: `curl -u shop:${PW} https://x.example` }, result: `hello shop, ${PW} is fine` });
  assert.ok(!JSON.stringify(a.result).includes(PW), a.result);
  const b = shownCall({ preview: `try ${PW}`, args: { text: `try ${PW}` }, result: `password: ${PW}` });
  assert.ok(![b.args, b.preview, b.result].join().includes(PW));
});

test('a long text takes no time to clean', () => {
  const at = performance.now();
  for (const x of ['a-', 'http://a:', '--password ', 'curl -u a:', 'A_', 'PASS=', '://', '"password":"']) hideInStep(x.repeat(40_000));
  assert.ok(performance.now() - at < 4000, `${Math.round(performance.now() - at)} ms`);
});

test('a step on the page shows none of it, folded or open', () => {
  const call = { id: 'c1', tool: 'Terminal', preview: `login --password ${PW}`, args: { command: `login --password ${PW}` }, result: `{"token":"${PW}"}\n${'x'.repeat(9000)} password=${PW}`, files: [] };
  const step = { kind: 'step', label: `Ran login --password ${PW}`, note: `Using password: ${PW}`, error: true, reason: `refused password=${PW}`, calls: [call], files: [] };
  for (const calls of ['', '/t/SC-1/calls']) assert.ok(!stepHtml(step, calls).includes(PW));
  const may = shownCall(call);
  assert.ok(![may.args, may.result, may.preview].join().includes(PW));
  assert.equal(call.args.command, `login --password ${PW}`, "the agent's own history is not changed");
});

test("a worker's last step and progress line show none of it", () => {
  assert.ok(!itemText(`{"site":"Cybo","password":"${PW}"}`).includes(PW));
  assert.ok(!itemText(`signed in, password: ${PW}`).includes(PW));
  assert.ok(!(nowLine([{ role: 'assistant', content: `Trying password: ${PW}`, tool_calls: [{ id: 'a', function: { name: 'terminal', arguments: '{}' } }] }]) || '').includes(PW));
});

test('live steps reach the page without it', async (t) => {
  const x = setup();
  t.after(() => x.tasks.stop());
  const seen = [];
  x.adapter.streamRun = async (id, onEvent) => {
    onEvent({ event: 'tool.started', tool: 'terminal', preview: `login --password ${PW}` });
    onEvent({ event: 'tool.completed', tool: 'terminal', preview: `{"output":"password=${PW}"}` });
    onEvent({ event: 'tool.completed', tool: 'terminal', preview: `welcome back, ${PW} still works` });
  };
  x.tasks.hub.on('any', (m) => seen.push(m));
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Sign in', brief: 'Sign in', notify: false });
  const id = x.db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref).id;
  await until(() => (x.tasks.liveEvents(id)?.events || []).length >= 3);
  const all = JSON.stringify([x.tasks.liveEvents(id).events, seen, x.tasks.currentStep(id)]);
  assert.ok(!all.includes(PW), all.slice(0, 400));
  assert.match(all, /\[hidden\]/);
});

test('every place a step is drawn or sent goes through the cleaner', () => {
  const views = readFileSync(new URL('../src/views.js', import.meta.url), 'utf8');
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(views, /esc\((?:noRefs\()?c\.(?:preview|result|args)/);
  assert.doesNotMatch(server, /found\.call\.(?:args|result)/);
});

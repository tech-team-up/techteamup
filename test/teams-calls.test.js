import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import * as T from '../src/teams.js';
import { createVoice } from '../src/voice.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
const TOKEN = 'v'.repeat(20) + 'Q7x2Lm9Rt4Kp8Wz3Bn6D';

test('a call brings up only what everyone who reads its task may know, and only an owner calls', async (t) => {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
  for (const x of T.allTeams(db)) if (x.name !== 'Company-wide') T.saveTeam(db, x.brand_id, { entry: 'closed' }, 1); // closed teams
  const team = Object.fromEntries(T.allTeams(db).map((x) => [x.name, x.brand_id]));
  const add = async (k, role) => Number(await addPerson(db, { email: `${k}@example.test`, name: k, role, password: PW }));
  const [fin, ops] = [await add('fin', 'member'), await add('ops', 'member')];
  const settings = await add('settings', 'admin');
  T.setPeople(db, team.Finance, [fin], 1);
  T.setPeople(db, team.Operations, [ops], 1);
  const mk = async (brand, title, owner, isPrivate = false) => db.prepare('SELECT * FROM tasks WHERE ref = ?').get((await tasks.create({ brand, title, brief: 'b', start: false, owner: String(owner), isPrivate })).ref);
  const [inOps, inFin, secret, mine] = [await mk('Operations', 'Pallet wrap order', ops), await mk('Finance', 'Zebra loan terms', fin), await mk('Finance', 'Zebra leaving date', fin, true), await mk('Sales', 'Zebra plan', 1, true)];
  const auth = createAuth({ db, log: quiet, delayMs: 1 });
  const voice = createVoice({ db, tasks, adapter, auth, url: 'http://127.0.0.1:9', token: TOKEN, log: { log() {}, error() {} } });
  const server = await new Promise((r) => {
    const s = createApp({ db, tasks, adapter, auth, voice, mcpToken: 'k', urgentToken: 'u', log: quiet }).listen(0, '127.0.0.1', () => r(s));
  });
  voice.attach(server);
  t.after(() => {
    voice.stop();
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (p) => (await fetch(base + p, { headers: { Authorization: `Bearer ${TOKEN}` } })).json();
  const heard = async (task, uid, q = 'zebra') => {
    const id = voice.start(task.id, uid);
    return (await get(`/api/voice/lookup?q=${q}&call=${id}`)).tasks.map((x) => x.title).sort();
  };
  assert.deepEqual(await heard(inOps, 1), [], 'on an Operations task');
  assert.deepEqual(await heard(inFin, 1), ['Zebra loan terms'], 'on a Finance task');
  assert.deepEqual(await heard(mine, 1), ['Zebra loan terms', 'Zebra plan'], 'on their own private task: never a colleague\'s');
  assert.deepEqual((await get(`/api/voice/lookup?q=${secret.ref}&call=${voice.start(mine.id, 1)}`)).tasks, [], 'by its number');
  assert.deepEqual((await get('/api/voice/lookup?q=zebra')).tasks, [], 'no call named');
  assert.deepEqual((await get(`/api/voice/lookup?q=zebra&call=${voice.start(mine.id)}`)).tasks.map((x) => x.title), ['Zebra plan'], 'a call from nobody known');

  const login = async (who) => (await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ email: `${who}@example.test`, password: PW, next: '/' }) })).headers.get('set-cookie').split(';')[0];
  const ring = async (who, ref) => {
    const cookie = await login(who);
    return new Promise((r) => {
      const q = http.request(`${base}/t/${ref}/call`, { headers: { Cookie: cookie, Origin: base, Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Key': 'x', 'Sec-WebSocket-Version': '13' } });
      q.on('response', (x) => (x.resume(), r(x.statusCode)));
      q.on('error', () => r(0));
      q.end();
    });
  };
  assert.equal(await ring('owner', inFin.ref), 502, 'let through (no voice service here)');
  assert.equal(await ring('owner', secret.ref), 404, 'a private task they haven\'t opened');
  assert.equal(await ring('settings', inFin.ref), 403, 'an admin who isn\'t a company owner');
  assert.equal(await ring('fin', inFin.ref), 403);

  // The task page offers Call only to someone whose call is let through.
  T.setPeople(db, team.Finance, [fin, settings], 1);
  const offered = async (who) => {
    const cookie = await login(who);
    const r = await fetch(`${base}/t/${inFin.ref}`, { headers: { Cookie: cookie, Accept: 'text/html' } });
    assert.equal(r.status, 200, who);
    return (await r.text()).includes('class="call-btn');
  };
  assert.deepEqual([await offered('owner'), await offered('settings'), await offered('fin')], [true, false, false]);
});

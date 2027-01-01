import test from 'node:test';
import assert from 'node:assert/strict';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import { startKnows } from '../src/knowsrun.js';
import { createLater } from '../src/later.js';
import { createApp } from '../src/server.js';
import * as T from '../src/teams.js';
import { askTeam, askTeams } from '../src/teamsviews.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
// Alex owns the company. Work is everybody's, Personal the owners' own.
async function company(t, { on = true } = {}) {
  const { db, tasks, adapter } = setup(); t.after(() => tasks.stop());
  await setOwner(db, 'alex@example.test', PW);
  const sam = Number(await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: PW }));
  let work; T.startTeams(db, 'one', (n) => (work = ensureTag(db, n, 'brand').brand_id), 1); T.setStanding(db, 1, 'owner', 1); T.setPeople(db, work, [sam], 1);
  for (const x of T.allTeams(db)) if (x.brand_id !== work) T.removeTeam?.(db, x.brand_id, 1);
  const home = ensureTag(db, 'Personal', 'brand').brand_id; T.saveTeam(db, home, { entry: 'hidden' }, 1);
  const put = () => db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('knows_on', '1')").run(); if (on) put();
  const sent = []; let place = { n: 0, sure: true }; let asked = 0; let down = false;
  const complete = async (system, user) => {
    if (!/which workspace it belongs in/.test(system)) return JSON.stringify({ facts: [], asks: [], clean: user.match(/Order boxes|Book my leave|Plan something/)?.[0] || 'Go', bare: 'Go' });
    asked++; if (down) throw new Error('away');
    return JSON.stringify(typeof place === 'function' ? place(user) : place);
  };
  const ask = { start: (text, o) => { sent.push({ text, team: o.team, own: o.own }); return o.id || 'x'; }, get: () => ({ status: 'running' }) };
  const knows = startKnows({ db, tasks, ask, adapter, complete, log: quiet });
  return { db, tasks, adapter, ask, knows, sam, work, home, sent, put, say: (p) => { place = p; }, fail: () => { down = true; }, asked: () => asked, at: (user, name) => Number(user.match(new RegExp(`(\\d+): ${name}\\.`))[1]) };
}
const last = (c) => { const { team, own } = c.sent.at(-1); return { team, own: !!own }; };

test('nobody says who it is for: staff in one workspace go there, an owner’s goes where it plainly belongs, and a doubt stays theirs', async (t) => {
  const c = await company(t);
  await c.ask.begin('Order boxes', { userId: c.sam }); assert.deepEqual(last(c), { team: c.work, own: false }); assert.equal(c.asked(), 0, 'one workspace: nothing to work out');
  c.say((u) => { assert.match(u, /Personal\. Read by (its writer alone|company owners only)/); assert.match(u, /staff included/); return { n: c.at(u, T.team(c.db, c.work).name), sure: true }; });
  await c.ask.begin('Order boxes', { userId: 1 }); assert.deepEqual(last(c), { team: c.work, own: false });
  c.say((u) => ({ n: c.at(u, 'Personal'), sure: true })); await c.ask.begin('Book my leave', { userId: 1, team: '' }); assert.equal(last(c).team, c.home);
  c.say((u) => ({ n: c.at(u, T.team(c.db, c.work).name), sure: false })); await c.ask.begin('Plan something', { userId: 1 }); assert.deepEqual(last(c), { team: c.work, own: true }, 'could be either: seen by its writer alone');
  for (const odd of [{ n: 99, sure: true }, { n: null }, {}]) { c.say(odd); await c.ask.begin('Plan something', { userId: 1 }); assert.deepEqual(last(c), { team: c.home, own: true }, JSON.stringify(odd)); }
  c.fail(); await c.ask.begin('Plan something', { userId: 1 }); assert.deepEqual(last(c), { team: c.home, own: true }, 'not worked out: theirs alone');
});
test('Private and a workspace somebody did choose are kept', async (t) => {
  const c = await company(t);
  await c.ask.begin('Order boxes', { userId: c.sam, own: true }); assert.deepEqual(last(c), { team: c.work, own: true });
  c.say((u) => ({ n: c.at(u, T.team(c.db, c.work).name), sure: true })); await c.ask.begin('Order boxes', { userId: 1, own: true }); assert.deepEqual(last(c), { team: c.work, own: true });
  const n = c.asked(); await c.ask.begin('Order boxes', { userId: 1, team: c.work }); assert.deepEqual(last(c), { team: c.work, own: false }); assert.equal(c.asked(), n);
});
test('the box and the Share page ask only while it is off; Send later keeps Private and works the place out as it goes', async (t) => {
  const c = await company(t, { on: false }); const alex = { id: 1, role: 'admin' }; const sam = { id: c.sam, role: 'member' };
  assert.match(askTeam(c.db, alex), /Who is this for\?/); assert.equal(askTeams(c.db, alex).length, T.startsIn(c.db, 1).length);
  c.put();
  for (const me of [alex, sam]) { const h = askTeam(c.db, me); assert.doesNotMatch(h, /Who is this for|name="team"/); assert.match(h, /data-chosen/); assert.match(h, /name="private"/); assert.doesNotMatch(h, /checked/); assert.deepEqual(askTeams(c.db, me), []); }
  const later = createLater({ db: c.db, tasks: c.tasks, ask: c.ask, log: quiet, attachments: async () => null, claim() {}, discard() {} }); t.after(() => later.stop?.());
  const server = createApp({ db: c.db, tasks: c.tasks, adapter: c.adapter, ask: c.ask, later, knows: c.knows, auth: createAuth({ db: c.db, log: quiet, secureCookies: false }), baseUrl: 'http://app.test', log: quiet }).listen(0); t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const login = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: base }, body: new URLSearchParams({ email: 'alex@example.test', password: PW }) });
  const cookie = login.headers.getSetCookie().map((x) => x.split(';')[0]).join('; ');
  const post = async (path, body) => { const r = await fetch(base + path, { method: 'POST', headers: { cookie, origin: base, 'content-type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };
  c.say((u) => ({ n: c.at(u, T.team(c.db, c.work).name), sure: true }));
  assert.equal((await post('/ask', { text: 'Order boxes' })).status, 200); assert.deepEqual(last(c), { team: c.work, own: false });
  for (const [priv, own] of [[undefined, false], ['1', true]]) {
    const r = await post('/later', { kind: 'ask', text: 'Order boxes', at: new Date(Date.now() + 3600e3).toISOString(), private: priv }); assert.equal(r.status, 200, JSON.stringify(r.body));
    const row = c.db.prepare("SELECT * FROM later WHERE status = 'pending'").get(); assert.equal(row.team_id, null); assert.equal(row.own, own ? 1 : null);
    const n = c.sent.length; await post(`/later/${row.id}/now`, {}); for (let i = 0; i < 40 && c.sent.length === n; i++) await new Promise((f) => setTimeout(f, 50));
    assert.deepEqual(last(c), { team: c.work, own });
  }
  const share = await (await fetch(`${base}/share`, { headers: { cookie, accept: 'text/html' } })).text(); assert.doesNotMatch(share, /data-ask data-team/); assert.match(share, /data-ask/);
});

test('a voice note is placed by its words, and one that couldn’t be typed up is its writer’s alone', async (t) => {
  const c = await company(t); const notes = { heard: { id: 'heard', kind: 'audio', name: 'a.m4a', transcript: null }, lost: { id: 'lost', kind: 'audio', name: 'b.m4a', transcript: null } };
  startKnows({ db: c.db, tasks: c.tasks, ask: c.ask, adapter: c.adapter, log: quiet, files: { row: (x) => notes[x], transcriber: { wait: async () => { notes.heard.transcript = 'Order boxes'; } } }, complete: async (s, u) => (/which workspace/.test(s) ? JSON.stringify({ n: c.at(u, T.team(c.db, c.work).name), sure: /Order boxes/.test(u) }) : JSON.stringify({ facts: [], asks: [], clean: 'Order boxes', bare: 'Order boxes' })) });
  await c.ask.begin('', { userId: 1, files: ['heard'] }); assert.deepEqual(last(c), { team: c.work, own: false });
  await c.ask.begin('', { userId: c.sam, files: ['lost'] }); assert.deepEqual(last(c), { team: c.work, own: true });
});

test('it switches on when every agent answers through its add-on, and says which one doesn’t', async (t) => {
  const c = await company(t, { on: false }); let ready = new Error('404');
  const agent = { ...c.adapter, plain: async () => { if (ready instanceof Error) throw ready; return ready; } };
  const k = startKnows({ db: c.db, tasks: { knowsBy() {} }, adapter: { ...agent, forAgent: () => agent }, log: quiet });
  await assert.rejects(k.setOn(1, true), /didn’t answer, or its TechTeamUp add-on/); assert.equal(k.on(), false);
  ready = { text: 'OK', in: 45, out: 4 }; await k.setOn(1, true); assert.equal(k.on(), true); // as the real add-on answers
  await k.setOn(1, false); delete agent.plain; await assert.rejects(k.setOn(1, true), /has no TechTeamUp add-on/); assert.equal(k.on(), false);
});

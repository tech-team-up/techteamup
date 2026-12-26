import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { getTask } from '../src/db.js';
import { createLater } from '../src/later.js';
import { NATIVE_SCHEMA } from '../src/nativeapp.js';
import { accessOf, removePerson, savePerson } from '../src/people.js';
import { peopleIn, setPeople, switchOn, teamsOf } from '../src/teams.js';
import { quiet, setup, tick, until } from './helpers.js';

// Access that has been taken away is gone everywhere at once: from a page left open, from a colleague's
// older copy of the same card, and from whoever is added next.

const PW = 'correct horse battery staple';

async function office(t) {
  const x = setup();
  await setOwner(x.db, 'olivia@example.test', PW);
  const add = (name, role = 'member') => addPerson(x.db, { email: `${name.toLowerCase()}@example.test`, name, role, password: PW });
  const auth = createAuth({ db: x.db, log: quiet, delayMs: 1 });
  const server = await new Promise((r) => {
    const s = createApp({ db: x.db, tasks: x.tasks, adapter: x.adapter, auth, mcpToken: 'secret', log: quiet }).listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    x.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const as = async (name) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: `${name.toLowerCase()}@example.test`, password: PW, next: '/' }) });
    const Cookie = r.headers.get('set-cookie').split(';')[0];
    return {
      get: async (path) => {
        const g = await fetch(base + path, { headers: { Cookie }, redirect: 'manual' });
        return { status: g.status, text: await g.text() };
      },
      save: async (path, fields) => {
        const p = await fetch(base + path, { method: 'POST', redirect: 'manual', headers: { Cookie, Origin: base, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields) });
        return { status: p.status, text: await p.text() };
      },
      act: async (path, body) => {
        const p = await fetch(base + path, { method: 'POST', headers: { Cookie, Origin: base, 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) });
        return { ...(await p.json().catch(() => ({}))), status: p.status };
      },
      listen: async (path) => {
        const ac = new AbortController();
        t.after(() => ac.abort());
        const s = await fetch(base + path, { headers: { Cookie }, signal: ac.signal });
        const o = { status: s.status, heard: '', open: true };
        void (async () => {
          try {
            for await (const c of s.body) o.heard += Buffer.from(c).toString();
          } catch {
            // closed by the test
          }
          o.open = false;
        })();
        return o;
      },
    };
  };
  const brand = (key) => x.db.prepare('SELECT id FROM brands WHERE key = ?').get(key).id;
  return { ...x, add, as, brand };
}
// The form a page holds, as the browser would send it untouched.
const formOf = (html, action) => {
  const f = html.match(new RegExp(`<form method="post" action="${action}"[\\s\\S]*?</form>`))[0];
  const out = [];
  for (const [tag] of f.matchAll(/<input [^>]*>/g)) {
    const name = tag.match(/name="([^"]*)"/)?.[1];
    if (name && (!/type="(checkbox|radio)"/.test(tag) || / checked/.test(tag))) out.push([name, tag.match(/value="([^"]*)"/)?.[1] ?? '']);
  }
  for (const [, name, body] of f.matchAll(/<select name="([^"]*)"[^>]*>([\s\S]*?)<\/select>/g)) out.push([name, body.match(/value="([^"]*)" selected/)?.[1] ?? '']);
  return out;
};

for (const teams of [false, true]) {
  test(`someone taken out of a workspace, or removed, hears nothing more on a task page left open (workspace access ${teams ? 'on' : 'off'})`, async (t) => {
    const x = await office(t);
    const sc = x.brand('SC');
    const ben = await x.add('Ben');
    const cat = await x.add('Cat');
    const dan = await x.add('Dan');
    for (const id of [ben, cat, dan]) savePerson(x.db, id, { access: { workspace: [String(sc)] } });
    if (teams) switchOn(x.db, 1);
    const { ref } = await x.tasks.create({ brand: 'SC', title: 'Pay review', brief: 'b' });
    const { id } = getTask(x.db, ref);
    const [b, c, d] = [await (await x.as('Ben')).listen(`/t/${ref}/live`), await (await x.as('Cat')).listen(`/t/${ref}/live`), await (await x.as('Dan')).listen(`/t/${ref}/live`)];
    const list = await (await x.as('Cat')).listen('/events');
    await until(() => b.heard && c.heard && d.heard && list.heard);
    const olivia = await x.as('Olivia');
    const card = formOf((await olivia.get('/admin/people')).text, `/people/${ben}`).filter(([k]) => k !== 'workspace' && k !== 'team');
    assert.equal((await olivia.save(`/people/${ben}`, card)).status, 303);
    assert.equal((await olivia.save(`/people/${cat}/remove`, [])).status, 303);
    x.tasks.hub.emit(`task:${id}`, { type: 'event', ev: { event: 'message.delta', delta: 'Salaries go up to 45000' } });
    x.tasks.hub.emit('any', { type: 'task', taskId: id });
    await until(() => /45000/.test(d.heard), 5000);
    await until(() => !b.open && !c.open && !list.open, 5000);
    for (const s of [b, c]) assert.doesNotMatch(s.heard, /45000/);
    for (const s of [b, c]) assert.match(s.heard, /"type":"gone"/, 'the page is told to leave for their own list');
    assert.doesNotMatch(d.heard, /"gone"/);
    assert.equal(d.open, true, 'whoever may still see it hears on');
  });
}

test('saving a person’s card from an older page does not give back a workspace a colleague has just taken away', async (t) => {
  const x = await office(t);
  const [sc, hc] = [x.brand('SC'), x.brand('HC')];
  const ben = await x.add('Ben');
  await x.add('Kate', 'admin');
  savePerson(x.db, ben, { access: { workspace: [String(sc), String(hc)] } });
  const [olivia, kate] = [await x.as('Olivia'), await x.as('Kate')];
  const old = formOf((await olivia.get('/admin/people')).text, `/people/${ben}`);
  assert.equal((await kate.save(`/people/${ben}`, old.filter(([k, v]) => !(k === 'workspace' && v === String(hc))))).status, 303);
  const r = await olivia.save(`/people/${ben}`, old.map(([k, v]) => (k === 'name' ? [k, 'Ben Marsh'] : [k, v])));
  assert.equal(r.status, 409);
  assert.match(r.text, /Someone else changed Ben’s card while you had it open, so nothing was saved/);
  assert.deepEqual(accessOf(x.db, ben).workspace, [String(sc)]);
  // From the page that answer brings, it saves.
  const fresh = formOf(r.text, `/people/${ben}`).map(([k, v]) => (k === 'name' ? [k, 'Ben Marsh'] : [k, v]));
  assert.equal((await olivia.save(`/people/${ben}`, fresh)).status, 303);
  assert.deepEqual(accessOf(x.db, ben).workspace, [String(sc)]);
});

test('the same with workspace access on, from the person’s card and from the workspace’s', async (t) => {
  const x = await office(t);
  const [sc, hc] = [x.brand('SC'), x.brand('HC')];
  const ben = await x.add('Ben');
  const kate = await x.add('Kate', 'admin');
  switchOn(x.db, 1);
  for (const w of [sc, hc]) setPeople(x.db, w, [ben], kate);
  const olivia = await x.as('Olivia');
  const card = formOf((await olivia.get('/admin/people')).text, `/people/${ben}`);
  const place = formOf((await olivia.get(`/admin/teams?team=${hc}`)).text, `/admin/teams/${hc}`);
  setPeople(x.db, hc, [], kate);
  assert.equal((await olivia.save(`/people/${ben}`, card)).status, 409);
  const r = await olivia.save(`/admin/teams/${hc}`, place);
  assert.equal(r.status, 409);
  assert.deepEqual(peopleIn(x.db, hc), []);
  assert.deepEqual(teamsOf(x.db, ben), [sc]);
  const now = formOf(r.text, `/admin/teams/${hc}`);
  assert.equal((await olivia.save(`/admin/teams/${hc}`, now)).status, 303);
  assert.deepEqual(peopleIn(x.db, hc), []);
});

test('rules typed on an agent’s card that someone else has changed are kept to copy, and theirs stay', async (t) => {
  const x = await office(t);
  await x.add('Kate', 'admin');
  const [olivia, kate] = [await x.as('Olivia'), await x.as('Kate')];
  const old = formOf((await olivia.get('/admin/agents')).text, '/admin/agents/1/about');
  assert.equal((await kate.save('/admin/agents/1/about', [...old, ['rules', 'Prices include VAT.']])).status, 303);
  const r = await olivia.save('/admin/agents/1/about', [...old, ['rules', 'Never phone a customer.']]);
  assert.equal(r.status, 409);
  assert.match(r.text, /What you typed[\s\S]*Never phone a customer\./);
  assert.equal(x.db.prepare('SELECT rules FROM agents WHERE id = 1').get().rules, 'Prices include VAT.');
});

test('a new person never takes the place of one who was removed: not their phone, not what they had scheduled', async (t) => {
  const x = await office(t);
  x.db.exec(NATIVE_SCHEMA);
  const sc = x.brand('SC');
  const ben = await x.add('Ben');
  savePerson(x.db, ben, { access: { workspace: [String(sc)] }, agents: [1] });
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Banners', brief: 'b', start: false });
  const later = createLater({ db: x.db, tasks: x.tasks, log: quiet });
  const held = later.add({ kind: 'message', ref, text: 'From Ben', at: Date.now() + 60_000, userId: ben });
  x.db.prepare("INSERT INTO native_devices (platform, token, user_id, created_at, last_seen_at) VALUES ('ios', 'ben-phone', ?, 1, 1)").run(ben);
  assert.equal((await (await x.as('Olivia')).save(`/people/${ben}/remove`, [])).status, 303);
  assert.equal(x.db.prepare('SELECT COUNT(*) AS n FROM native_devices').get().n, 0, 'their phone app is told nothing more');
  const dee = await x.add('Dee');
  assert.notEqual(dee, ben);
  savePerson(x.db, dee, { access: { workspace: [String(sc)] }, agents: [1] });
  assert.equal((await later.sendNow(held.id)).status, 'failed');
  await tick(30);
  assert.equal(x.adapter.runs.length, 0);
  // With nothing left that names them, the number is still not used again.
  removePerson(x.db, dee);
  x.db.prepare('DELETE FROM later').run();
  assert.ok((await x.add('Eve')) > dee);
});

test('answering one after another: everyone gets their own next task, never someone else’s', async (t) => {
  const x = await office(t);
  const ben = await x.add('Ben');
  savePerson(x.db, ben, { access: { workspace: [String(x.brand('SC'))] }, agents: [1] });
  const refs = {};
  for (const [title, owner] of [['Olivia’s', null], ['Ben’s first', 'Ben'], ['Ben’s second', 'Ben']]) {
    const { ref } = await x.tasks.create({ brand: 'SC', title, brief: 'b', start: false, ...(owner ? { owner } : {}) });
    x.tasks.update(ref, { status: 'needs_you', needs: 'Which one?', options: ['A', 'B'] });
    refs[title] = ref;
  }
  const mine = JSON.parse((await (await x.as('Ben')).get('/queue')).text);
  assert.deepEqual(mine.refs.sort(), [refs['Ben’s first'], refs['Ben’s second']].sort());
  const hers = JSON.parse((await (await x.as('Olivia')).get('/queue')).text);
  assert.deepEqual(hers.refs, [refs['Olivia’s']]);
});

test('someone who may no longer open a task cannot undo a change to it either', async (t) => {
  const x = await office(t);
  const sc = x.brand('SC');
  const ben = await x.add('Ben');
  savePerson(x.db, ben, { access: { workspace: [String(sc)] }, agents: [1] });
  const { ref } = await x.tasks.create({ brand: 'SC', title: 'Banners', brief: 'b', start: false, owner: 'Ben' });
  const { act } = await x.as('Ben');
  const gone = await act('/manage', { m: `task:${ref}`, do: 'delete' });
  assert.ok(gone.undo);
  x.db.prepare('UPDATE tasks SET owner_id = 1 WHERE ref = ?').run(ref);
  savePerson(x.db, ben, { access: {} });
  const undo = await act('/manage/undo', { id: gone.undo });
  assert.ok(undo.status >= 400, JSON.stringify(undo));
  assert.ok(getTask(x.db, ref).deleted_at);
});

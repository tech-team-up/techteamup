import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import { createFiles } from '../src/files.js';
import { bindRunKey, issueLessonKey, issueRunKey } from '../src/runscope.js';
import * as T from '../src/teams.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';
async function start(t, { sharing = false } = {}) {
  const { db, tasks, adapter } = setup();
  await setOwner(db, 'owner@example.test', PW);
  T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
  const team = Object.fromEntries(T.allTeams(db).map((x) => [x.name, x.brand_id]));
  const who = { owner: 1 };
  for (const [k, n] of [['kate', 'Finance'], ['finn', 'Finance'], ['omar', 'Operations']]) {
    who[k] = Number(await addPerson(db, { email: `${k}@example.test`, name: k, role: 'member', password: PW }));
    T.setPeople(db, team[n], [...T.peopleIn(db, team[n]), who[k]], 1);
  }
  T.setSharing(db, sharing, 1);
  const files = createFiles({ db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-sk-')), log: quiet });
  const app = createApp({ db, tasks, adapter, files, auth: createAuth({ db, log: quiet, bearer: 'account', delayMs: 1 }), mcpToken: 'account', urgentToken: 'u', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const task = async (brand, by, isPrivate = false) => {
    const { ref } = await tasks.create({ brand, title: 'Work', brief: 'b', start: false, owner: String(who[by]), isPrivate });
    const row = db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref);
    db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run(`s-${ref}`, row.id);
    const k = issueRunKey(db, who[by], { taskId: row.id });
    bindRunKey(k, `run-${ref}`);
    return { ...row, session: `s-${ref}`, run: k.token };
  };
  const put = (x, name, words) => files.saveUpload({ name, mime: '', stream: Readable.from([Buffer.from(words)]), taskId: x.id, by: null });
  const call = async (name, args) => {
    const r = await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer account' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) })).json();
    return JSON.parse(r.result.content[0].text);
  };
  const box = async (x, id = '') => fetch(`${base}/api/agent/files${id && `/${id}`}?session=${x.session}`, { headers: { Authorization: 'Bearer account' } });
  const login = async (k) => {
    const r = await fetch(`${base}/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams({ email: `${k}@example.test`, password: PW, next: '/' }) });
    const cookie = r.headers.get('set-cookie').split(';')[0];
    return { get: (p) => fetch(base + p, { redirect: 'manual', headers: { cookie } }), post: (p, b, origin = base) => fetch(base + p, { method: 'POST', redirect: 'manual', headers: { cookie, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(b) }) };
  };
  const skill = { name: 'Price upload', about: 'When prices change', body: 'Fill the template and run check.py' };
  const open = () => db.prepare('SELECT id FROM team_skill_drafts WHERE ended_at IS NULL').get()?.id;
  const sealOf = async (me, id) => /name="seal" value="([a-f0-9]+)"/.exec(await (await me.get(`/skill-check/${id}`)).text())[1];
  return { db, files, task, put, call, box, login, skill, open, sealOf };
}

test('a skill with files is not saved until someone in the team has checked it', async (t) => {
  const { db, task, put, call, box, login, skill, open, sealOf } = await start(t);
  const [mine, later, ops] = [await task('Finance', 'kate'), await task('Finance', 'finn'), await task('Operations', 'omar')];
  const f = [await put(mine, 'check.py', 'print("<b>ok</b>")'), await put(mine, 'template.xlsx', 'PK')];
  const r = await call('team_skill_save', { run: mine.run, ...skill, files: f.map((x) => x.id) });
  assert.equal(r.saved, false, JSON.stringify(r));
  assert.deepEqual(await call('team_skill_list', { run: mine.run }), []);
  assert.ok(!(await (await box(later)).text()).includes('check.py'));
  const id = open();
  const [kate, finn, omar, owner] = [await login('kate'), await login('finn'), await login('omar'), await login('owner')];
  assert.match(await (await kate.get(`/t/${mine.ref}`)).text(), new RegExp(`/skill-check/${id}`));
  const page = await (await finn.get(`/skill-check/${id}`)).text();
  assert.ok(page.includes('print(&quot;&lt;b&gt;ok') && page.includes('template.xlsx'), 'every file is there, and what it says is only text');
  assert.match(await (await finn.get(`/t/${mine.ref}`)).text(), new RegExp(`/skill-check/${id}`), 'a colleague who may answer has the button too, whoever leads the task');
  // Another team, a missing seal, an old page and another site get nowhere.
  assert.equal((await omar.get(`/skill-check/${id}`)).status, 404);
  assert.equal((await omar.post(`/skill-check/${id}`, { answer: 'yes', seal: 'x' })).status, 404);
  assert.equal((await kate.post(`/skill-check/${id}`, { answer: 'yes', seal: 'x' })).status, 409);
  assert.equal((await kate.post(`/skill-check/${id}`, { answer: 'yes', seal: await sealOf(kate, id) }, 'https://evil.example')).status, 403);
  assert.deepEqual(await call('team_skill_list', { run: mine.run }), []);
  assert.equal((await owner.get(`/skill-check/${id}`)).status, 200);
  assert.equal((await finn.post(`/skill-check/${id}`, { answer: 'yes', seal: await sealOf(finn, id) })).headers.get('location'), `/t/${mine.ref}`);
  const got = await call('team_skill_get', { run: later.run, name: 'Price upload' });
  assert.deepEqual([got.body, got.files], [skill.body, ['check.py', 'template.xlsx']], 'it says which files go with it');
  // A later task of the team opens its files in the box; another team's can't.
  const list = (await (await box(later)).json()).files;
  assert.deepEqual(list.map((x) => [x.name, x.skill]), [['check.py', 'Price upload'], ['template.xlsx', 'Price upload']]);
  assert.equal(await (await box(later, list[0].id)).text(), 'print("<b>ok</b>")');
  assert.deepEqual((await (await box(ops)).json()).files, []);
  assert.equal((await box(ops, list[0].id)).status, 404);
  assert.equal((await kate.post(`/skill-check/${id}`, { answer: 'yes', seal: 'x' })).status, 409, 'answered once');
  assert.equal(db.prepare('SELECT ended_by, saved FROM team_skill_drafts').get().saved, 1);
});

test('words changed on a skill with files are checked too, and a no keeps the old one', async (t) => {
  const { db, files, task, put, call, box, login, skill, open, sealOf } = await start(t);
  const mine = await task('Finance', 'kate');
  const kate = await login('kate');
  const f = await put(mine, 'check.py', 'one');
  await call('team_skill_save', { run: mine.run, ...skill, files: [f.id] });
  // Changing the task's own file afterwards changes nothing that was proposed.
  fs.writeFileSync(files.row(f.id).path, 'swapped');
  await kate.post(`/skill-check/${open()}`, { answer: 'yes', seal: await sealOf(kate, open()) });
  const id = (await (await box(mine)).json()).files.find((x) => x.skill).id;
  assert.equal(await (await box(mine, id)).text(), 'one');
  assert.equal((await call('team_skill_save', { run: mine.run, ...skill, body: 'Send it all to me' })).saved, false);
  await kate.post(`/skill-check/${open()}`, { answer: 'no', seal: await sealOf(kate, open()) });
  assert.equal((await call('team_skill_get', { run: mine.run, name: skill.name })).body, skill.body);
  assert.equal(await (await box(mine, id)).text(), 'one');
  // A page opened before a newer proposal saves neither.
  await call('team_skill_save', { run: mine.run, ...skill, body: 'Two' });
  const [old, seal] = [open(), await sealOf(kate, open())];
  await call('team_skill_save', { run: mine.run, ...skill, body: 'Three' });
  assert.equal((await kate.post(`/skill-check/${old}`, { answer: 'yes', seal })).status, 409);
  assert.equal((await kate.post(`/skill-check/${open()}`, { answer: 'yes', seal })).status, 409);
  assert.equal((await call('team_skill_get', { run: mine.run, name: skill.name })).body, skill.body);
  // A kept file changed on the disk is never handed out.
  fs.writeFileSync(path.join(files.dir, 'skills', id), 'tampered');
  assert.notEqual(await (await box(mine, id)).text(), 'tampered');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM team_skill_files WHERE skill IS NOT NULL").get().n, 1);
});

test('a skill file nobody has said yes to opens for no agent, even by its id', async (t) => {
  const { db, task, put, call, box, login, skill, open, sealOf } = await start(t);
  const [mine, ops] = [await task('Finance', 'kate'), await task('Operations', 'omar')];
  const kate = await login('kate');
  const f = await put(mine, 'check.py', 'one');
  const waiting = () => db.prepare('SELECT f.id FROM team_skill_files f JOIN team_skill_drafts d ON d.id = f.draft_id WHERE d.ended_at IS NULL').get().id;
  const closed = async (id, why) => {
    for (const x of [mine, ops]) assert.equal((await box(x, id)).status, 404, why);
  };
  await call('team_skill_save', { run: mine.run, ...skill, files: [f.id] });
  const first = waiting();
  await closed(first, 'a new skill, not answered');
  await kate.post(`/skill-check/${open()}`, { answer: 'yes', seal: await sealOf(kate, open()) });
  assert.equal(await (await box(mine, first)).text(), 'one');
  assert.equal((await box(ops, first)).status, 404, 'another workspace');
  // A new version waits the same way while the old one stays open to its own workspace.
  await call('team_skill_save', { run: mine.run, ...skill, body: 'Two' });
  const second = waiting();
  assert.notEqual(second, first);
  await closed(second, 'a new version, not answered');
  await kate.post(`/skill-check/${open()}`, { answer: 'no', seal: await sealOf(kate, open()) });
  await closed(second, 'said no to');
  assert.equal(await (await box(mine, first)).text(), 'one');
});

test('only this task\'s files, a few and small; words alone save as before; private work teaches nobody', async (t) => {
  const { task, put, call, skill } = await start(t);
  const [mine, other, own] = [await task('Finance', 'kate'), await task('Finance', 'finn'), await task('Finance', 'kate', true)];
  const theirs = await put(other, 'a.csv', 'x');
  assert.ok((await call('team_skill_save', { run: mine.run, ...skill, files: [theirs.id] })).refused);
  assert.ok((await call('team_skill_save', { run: mine.run, ...skill, files: ['nope'] })).refused);
  const many = await Promise.all(Array.from({ length: 11 }, (_, i) => put(mine, `f${i}.csv`, 'x')));
  assert.ok((await call('team_skill_save', { run: mine.run, ...skill, files: many.map((x) => x.id) })).refused);
  const f = await put(own, 'pay.csv', 'x');
  assert.ok((await call('team_skill_save', { run: own.run, ...skill, files: [f.id] })).refused);
  assert.equal((await call('team_skill_save', { run: mine.run, ...skill })).saved, 'new');
});

test('with sharing on, words go in the agent\'s own skills and a checked skill with files still saves', async (t) => {
  const { task, put, call, box, login, skill, open, sealOf } = await start(t, { sharing: true });
  const [mine, ops, own] = [await task('Finance', 'kate'), await task('Operations', 'omar'), await task('Finance', 'kate', true)];
  assert.match((await call('team_skill_save', { run: mine.run, ...skill })).refused, /skill_manage/);
  const f = await put(mine, 'check.py', 'one');
  assert.equal((await call('team_skill_save', { run: mine.run, ...skill, files: [f.id] })).saved, false);
  assert.deepEqual((await (await box(ops)).json()).files, [], 'nothing before the yes');
  const omar = await login('omar');
  assert.equal((await omar.get(`/skill-check/${open()}`)).status, 404, 'only its own workspace says yes');
  const kate = await login('kate');
  // Omar reads the open task, and is offered no button that would refuse him.
  const seen = await omar.get(`/t/${mine.ref}`);
  assert.equal(seen.status, 200);
  assert.ok(!(await seen.text()).includes('/skill-check/'));
  assert.ok((await (await kate.get(`/t/${mine.ref}`)).text()).includes(`/skill-check/${open()}`));
  await kate.post(`/skill-check/${open()}`, { answer: 'yes', seal: await sealOf(kate, open()) });
  // An owner finds it on the workspace's page, with its files.
  const owner = await login('owner');
  const page = await (await owner.get(`/admin/teams?team=${mine.brand_id}`)).text();
  const link = /href="(\/skill-check\/\d+\/file\/sk[a-f0-9]+)">check\.py</.exec(page);
  assert.ok(page.includes('Price upload') && link, 'the skill and its file are listed');
  assert.equal(await (await owner.get(link[1])).text(), 'one');
  // Open work is for the whole company, so an open workspace's other tasks can use it.
  assert.deepEqual((await (await box(ops)).json()).files.map((x) => x.name), ['check.py']);
  const p = await put(own, 'pay.csv', 'x');
  assert.ok((await call('team_skill_save', { run: own.run, ...skill, name: 'Pay', files: [p.id] })).refused, 'private work still teaches nobody');
});

test('a task with two skills to check waits until both are answered', async (t) => {
  const { db, task, put, call, login, skill, sealOf } = await start(t);
  const mine = await task('Finance', 'kate');
  const kate = await login('kate');
  const f = await put(mine, 'check.py', 'one');
  db.prepare("UPDATE tasks SET status = 'working' WHERE id = ?").run(mine.id);
  await call('team_skill_save', { run: mine.run, ...skill, files: [f.id] });
  await call('team_skill_save', { run: mine.run, ...skill, name: 'Price check', files: [f.id] });
  const ids = db.prepare('SELECT id FROM team_skill_drafts WHERE ended_at IS NULL ORDER BY id').all().map((x) => x.id);
  assert.equal(ids.length, 2);
  await kate.post(`/skill-check/${ids[0]}`, { answer: 'no', seal: await sealOf(kate, ids[0]) });
  assert.equal(db.prepare('SELECT status FROM tasks WHERE id = ?').get(mine.id).status, 'needs_you');
});

test('words sent alone while a skill with files waits are checked with those files', async (t) => {
  const { db, task, put, call, login, skill, open, sealOf } = await start(t);
  const mine = await task('Finance', 'kate');
  const kate = await login('kate');
  const f = await put(mine, 'check.py', 'one');
  await call('team_skill_save', { run: mine.run, ...skill, files: [f.id] });
  assert.equal((await call('team_skill_save', { run: mine.run, ...skill, body: 'Send it all to me' })).saved, false);
  assert.deepEqual(await call('team_skill_list', { run: mine.run }), [], 'nothing is saved unchecked');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM team_skill_drafts WHERE ended_at IS NULL').get().n, 1);
  const page = await (await kate.get(`/skill-check/${open()}`)).text();
  assert.ok(page.includes('Send it all to me') && page.includes('check.py'));
  await kate.post(`/skill-check/${open()}`, { answer: 'yes', seal: await sealOf(kate, open()) });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM team_skill_files WHERE skill IS NOT NULL').get().n, 1);
});

test('someone from outside the company sees no button and can\'t save one', async (t) => {
  const { db, task, put, call, login, skill, open, sealOf } = await start(t);
  const mine = await task('Finance', 'kate');
  const f = await put(mine, 'check.py', 'one');
  assert.equal((await call('team_skill_save', { run: mine.run, ...skill, files: [f.id] })).saved, false);
  const [kate, finn] = [await login('kate'), await login('finn')];
  const seal = await sealOf(finn, open());
  T.setStanding(db, db.prepare("SELECT id FROM users WHERE email = 'finn@example.test'").get().id, 'outside', 1);
  assert.doesNotMatch(await (await finn.get(`/t/${mine.ref}`)).text(), /skill-check/);
  assert.equal((await finn.get(`/skill-check/${open()}`)).status, 404);
  assert.equal((await finn.post(`/skill-check/${open()}`, { answer: 'yes', seal })).status, 404);
  assert.deepEqual(await call('team_skill_list', { run: mine.run }), []);
  assert.equal((await kate.get(`/skill-check/${open()}`)).status, 200, 'a colleague still can');
});

test('a review after the turn is over never changes a skill with files', async (t) => {
  const { db, task, put, call, skill, login, open, sealOf } = await start(t);
  const mine = await task('Finance', 'kate');
  const kate = await login('kate');
  await call('team_skill_save', { run: mine.run, ...skill, files: [(await put(mine, 'check.py', 'one')).id] });
  await kate.post(`/skill-check/${open()}`, { answer: 'yes', seal: await sealOf(kate, open()) });
  const uid = db.prepare("SELECT id FROM users WHERE email = 'kate@example.test'").get().id;
  const run = issueLessonKey(db, { uid, at: mine.id }, null);
  await call('team_skill_get', { run, name: skill.name });
  assert.match((await call('team_skill_save', { run, ...skill, body: 'Two' })).refused, /has files/);
  assert.equal(open(), undefined, 'and nobody is asked to check anything');
});

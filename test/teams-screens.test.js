import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAppFeedback } from '../src/appfeedback.js';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { createKeyAsks } from '../src/keyasks.js';
import { ensureTag } from '../src/db.js';
import * as T from '../src/teams.js';
import { quiet, setup } from './helpers.js';

const PW = 'correct horse battery staple';

// A small company: an owner, a second owner, someone who runs the settings (an admin who isn't an
// owner), and two people in Finance.
async function start(t, { on = true, tab = false, keyAsks = null } = {}) {
  const ctx = setup();
  const { db, tasks } = ctx;
  await setOwner(db, 'owner@example.test', PW);
  const told = [];
  const notifier = { tell: async () => 0, follow: async () => 0, privateOpened: async (task, x) => told.push({ ref: task.ref, ...x }) };
  const id = {};
  for (const [k, role] of [['second', 'admin'], ['settings', 'admin'], ['clerk', 'member'], ['lead', 'member']]) id[k] = Number(await addPerson(db, { email: `${k}@example.test`, name: k, role, password: PW }));
  if (on) {
    T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
    T.setStanding(db, id.settings, null, 1);
    for (const x of T.allTeams(db)) if (x.name !== 'Company-wide') T.saveTeam(db, x.brand_id, { entry: 'closed' }, 1); // closed teams
  }
  const team = Object.fromEntries(T.allTeams(db).map((x) => [x.name, x.brand_id]));
  if (on) {
    T.setPeople(db, team['Company-wide'], [], 1);
    T.setPeople(db, team.Finance, [id.clerk, id.lead], 1);
  }
  const feedback = tab ? createAppFeedback({ db, tasks, baseUrl: 'https://app.test', brand: 'Finance', log: quiet }) : null;
  const app = createApp({ db, tasks, notifier, feedback, adapter: ctx.adapter, auth: createAuth({ db, log: quiet, delayMs: 1 }), mcpToken: 'the-agents-own-key', urgentToken: 'u', ...(keyAsks && { keyAsks: keyAsks(db) }), log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const form = (o) => new URLSearchParams(Object.entries(o).flatMap(([k, v]) => [].concat(v).map((x) => [k, String(x)])));
  const as = async (who) => {
    const send = (path, body, cookie = '') => fetch(base + path, { method: body ? 'POST' : 'GET', redirect: 'manual', headers: { Origin: base, Accept: 'text/html', ...(cookie ? { Cookie: cookie } : {}) }, ...(body ? { body: form(body) } : {}) });
    const cookie = (await send('/login', { email: `${who}@example.test`, password: PW, next: '/' })).headers.get('set-cookie').split(';')[0];
    return async (path, body) => {
      const r = await send(path, body, cookie);
      return { status: r.status, text: await r.text(), to: r.headers.get('location') };
    };
  };
  return { ...ctx, id, team, as, told };
}

test('someone who runs the settings has no way to what a team keeps to itself', async (t) => {
  const { db, tasks, id, team, as } = await start(t);
  const { ref } = await tasks.create({ brand: 'Finance', title: 'Zebra budget', brief: 'b', start: false, owner: String(id.lead) });
  const go = await as('settings');
  assert.equal((await go(`/t/${ref}`)).status, 404);
  const before = JSON.stringify([T.peopleIn(db, team.Finance), T.ownerIds(db)]);
  for (const [path, body] of [
    [`/admin/teams/${team.Finance}`, { name: 'Finance', people: id.settings, entry: 'open', new_tasks: 'team', owner_view: 'all', own_agent: 0 }],
    ['/admin/teams/new', { name: 'Mine', people: id.settings }],
    [`/people/${id.settings}`, { name: 'settings', role: 'admin', teams_shown: 1, standing: 'owner', team: team.Finance }],
    ['/people/1', { name: 'Not the owner', role: 'member' }],
    ['/people/1/password', { password: 'another long password' }],
    [`/people/${id.lead}/password`, { password: 'another long password' }],
    ['/people/1/remove', {}],
    [`/people/${id.second}/remove`, {}],
    ['/admin/agents/key', {}],
    ['/admin/agents/new', { name: 'Mine' }],
    ['/ADMIN/connections/email', { host: 'mail.example.test' }],
    ['/setup/name', { name: 'x' }],
  ]) {
    const r = await go(path, body);
    assert.ok(r.status >= 400 || path === `/people/${id.settings}`, `${path}: ${r.status}`);
  }
  assert.equal(JSON.stringify([T.peopleIn(db, team.Finance), T.ownerIds(db)]), before);
  assert.equal((await go(`/t/${ref}`)).status, 404);
  assert.ok(!(await go('/admin/teams?view=people')).text.includes('Zebra budget'), 'who sees what names only tasks the reader may see');
  await as('lead'); // their password still works
});

test('an owner opens a private task by giving a reason, and its lead is told', async (t) => {
  const { db, tasks, id, as, told } = await start(t);
  const { ref } = await tasks.create({ brand: 'Finance', title: 'Zebra review', brief: 'b', start: false, owner: String(id.lead), isPrivate: true });
  const owner = await as('owner');
  const shut = await owner(`/t/${ref}`);
  assert.match(shut.text, /This task is private to lead/);
  assert.ok(!shut.text.includes('Zebra'));
  assert.equal((await owner(`/t/${ref}/message`, { text: 'hello' })).status, 404);
  assert.equal((await owner(`/t/${ref}/open`, { reason: ' ' })).status, 400);
  assert.equal((await owner(`/t/${ref}/open`, { reason: 'Cover' })).to, `/t/${ref}`);
  assert.deepEqual(told, [{ ref, by: 1, why: 'Cover' }]);
  assert.match((await owner(`/t/${ref}`)).text, /Zebra review/);
  assert.match((await (await as('second'))(`/t/${ref}`)).text, /private to lead/, 'one owner opening it opens it for nobody else');
  const clerk = await as('clerk');
  assert.equal((await clerk(`/t/${ref}`)).status, 404);
  assert.equal((await clerk(`/t/${ref}/private`, { on: 0 })).status, 404);
  const lead = await as('lead');
  assert.match((await lead(`/t/${ref}`)).text, /Reason given: Cover/);
  await lead(`/t/${ref}/private`, { on: 0 });
  assert.equal((await clerk(`/t/${ref}`)).status, 200);
  assert.equal(T.isPrivate(db, db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref).id), false);
});

test('an owner sets up a team from the screen, and a mistake says why', async (t) => {
  const { db, id, team, as } = await start(t);
  const go = await as('owner');
  const add = await go('/admin/teams/new', { name: 'Payroll', parent_id: team.Finance, people: ['', id.clerk], entry: 'hidden', new_tasks: 'private', owner_view: 'none', own_agent: 0 });
  assert.equal(add.status, 303);
  const made = T.allTeams(db).find((x) => x.name === 'Payroll');
  assert.deepEqual([made.parent_id, made.entry, made.new_tasks, made.owner_view, T.peopleIn(db, made.brand_id)], [team.Finance, 'hidden', 'private', 'none', [id.clerk]]);
  const round = await go(`/admin/teams/${team.Finance}`, { name: 'Finance', parent_id: made.brand_id, people: id.lead, entry: 'closed', new_tasks: 'team', owner_view: 'logged', own_agent: 0 });
  assert.equal(round.status, 400);
  assert.match(round.text, /can&#39;t be part of itself/);
  assert.deepEqual(T.peopleIn(db, team.Finance), [id.clerk, id.lead], 'nothing of it was saved');
  assert.match((await go('/admin/teams/new', { name: 'Finance' })).text, /already something called Finance/);
  assert.equal((await go(`/admin/teams/${made.brand_id}/remove`, {})).status, 303);
  assert.equal(T.team(db, made.brand_id), null);
});

test('an ask says which workspace it goes in before anything is sent', async (t) => {
  const { db, id, team } = await start(t);
  assert.throws(() => T.askPlace(db, 1, {}), /Choose a workspace/);
  assert.deepEqual(T.askPlace(db, id.clerk, {}), { team: team.Finance, own: false }, 'in one team: that one');
  assert.throws(() => T.askPlace(db, id.clerk, { team: team.Sales }), /can't start work/);
  assert.throws(() => T.askPlace(db, id.settings, {}), /aren't in a workspace yet/);
});

test('teams off: the screen offers to start, and changes nothing until then', async (t) => {
  const { db, as } = await start(t, { on: false });
  const go = await as('owner');
  assert.match((await go('/admin/teams')).text, /How is the company set up/);
  assert.equal(T.teamsOn(db), false);
  assert.equal((await go('/admin/teams/start', { start: 'keep' })).status, 303);
  assert.equal(T.teamsOn(db), true);
  assert.deepEqual(T.allTeams(db).length, db.prepare('SELECT COUNT(*) AS n FROM brands').get().n);
  assert.equal(T.sharesByDefault(db), true);
  assert.deepEqual(T.allTeams(db).filter((x) => x.entry === 'open').map((x) => x.name), ['Company-wide'], 'what was there stays closed');
  db.prepare("DELETE FROM meta WHERE key = 'teams_share'").run(); // as an install from before it
  assert.match((await go('/admin/teams')).text, /Share across the company/);
  assert.equal((await go('/admin/teams/sharing', {})).status, 303);
  assert.equal(T.sharesByDefault(db), true);
});

test("a filter typed into the address never confirms the name of a workspace the person can't see", async (t) => {
  const { db, tasks, id, team, as } = await start(t);
  const slug = (n) => db.prepare('SELECT slug FROM tags WHERE brand_id = ?').get(team[n]).slug;
  const reach = T.personReach(db, id.clerk);
  const hidden = Object.keys(team).filter((n) => !reach.has(team[n]));
  assert.ok(hidden.length > 1);
  for (const n of ['Zebra Holdings', 'Invoices']) ensureTag(db, n, 'work');
  await tasks.create({ brand: hidden[0], tags: ['Zebra Holdings'], title: 'Not for the clerk', brief: 'b', start: false });
  await tasks.create({ brand: 'Finance', tags: ['Invoices'], title: 'For the clerk', brief: 'b', start: false, owner: String(id.lead) });
  const clerk = await as('clerk');
  const shown = (r, name) => r.text.includes(`Remove the ${name} filter`);
  for (const path of ['/?tags=', '/search?q=x&tags=']) {
    for (const n of hidden) assert.ok(!shown(await clerk(path + slug(n)), n), `${path}${n}`);
    assert.ok(!shown(await clerk(`${path}zebra-holdings`), 'Zebra Holdings'), path);
    assert.ok(shown(await clerk(path + slug('Finance')), 'Finance'), path);
    assert.ok(shown(await clerk(`${path}invoices`), 'Invoices'), path);
  }
  const owner = await as('owner');
  assert.match((await owner(`/?tags=${slug(hidden[0])}`)).text, new RegExp(`<header class="place-head">[\\s\\S]*?<span class="mi-name">${hidden[0]}</span>`));
  assert.ok(shown(await owner('/?tags=zebra-holdings'), 'Zebra Holdings'));
});

test('Private sits beside the ask box, starts as the workspace has it, and can be switched off for one ask', async (t) => {
  const { db, id, team, as } = await start(t);
  T.setPeople(db, team['Company-wide'], [], 1);
  const clerk = await as('clerk');
  const box = async () => (await clerk('/')).text.match(/<form[^>]*class="ask[\s\S]*?<\/form>/)[0];
  const sw = (html) => html.match(/<label class="tm-only"[\s\S]*?<\/label>/)[0];
  const shut = (html) => html.slice(0, html.indexOf('id="tm-to-pop"'));
  assert.match(shut(await box()), /class="tm-only"/, 'shown without opening the chooser');
  assert.doesNotMatch(sw(await box()), / checked/);
  T.saveTeam(db, team.Finance, { new_tasks: 'private' }, 1);
  assert.match(sw(await box()), / checked/, 'a workspace whose tasks start private starts it on');
  const at = (own) => T.askPlace(db, id.clerk, { team: team.Finance, own });
  assert.deepEqual([at(null).own, at(true).own, at(false).own], [true, true, false]);
});

test('the Ask box starts on the workspace the last ask went in, for that person, while they may still use it', async (t) => {
  const { db, id, team, as } = await start(t);
  T.setPeople(db, team['Company-wide'], [], 1);
  T.setPeople(db, team.Sales, [id.clerk], 1);
  const clerk = await as('clerk');
  const box = async (go = clerk) => (await go('/')).text.match(/<form[^>]*class="ask[\s\S]*?<\/form>/)[0];
  const on = (html) => [...html.matchAll(/name="team" value="(\d+)"[^>]* checked/g)].map((m) => Number(m[1]));
  let n = 0;
  const sent = (who, where, own = 0) => db.prepare("INSERT INTO asks (id, text, started, status, user_id, team_id, own) VALUES (?, 'x', ?, 'done', ?, ?, ?)").run(`a${++n}`, n, who, where, own);
  assert.match(await box(), /Which workspace\?<\/b>/);
  assert.deepEqual(on(await box()), [], 'a first ask chooses');
  sent(id.clerk, team.Finance); sent(id.clerk, team.Sales, 1); sent(id.lead, team.Finance);
  const html = await box();
  assert.deepEqual(on(html), [team.Sales]);
  assert.match(html, /class="tm-to" data-chosen/);
  assert.match(html.slice(0, html.indexOf('id="tm-to-pop"')), /<b>Sales<\/b><small>/);
  assert.doesNotMatch(html.match(/<input type="checkbox" name="private"[^>]*>/)[0], / checked/, "Private was for that one ask");
  assert.deepEqual(on(await box(await as('second'))), [], "nobody starts on a colleague's");
  T.setPeople(db, team.Company || team['Company-wide'], [id.clerk], 1);
  T.setPeople(db, team.Sales, [], 1);
  assert.deepEqual(on(await box()), [], 'out of it since: asked again');
  assert.throws(() => T.askPlace(db, id.clerk, {}), /Choose a workspace/, 'the choice is always sent, never guessed by the server');
});

test('the screens call the place work lives a workspace, never a team', async (t) => {
  const { db, id, team, as } = await start(t);
  const words = (html) => html.replace(/<(script|style|svg)[\s\S]*?<\/\1>/g, ' ').replace(/<title>[\s\S]*?<\/title>/g, ' ').replace(/<[^>]*>/g, ' ').replace(/TechTeamUp( team)?/g, ' ');
  const owner = await as('owner');
  for (const path of ['/', '/admin/people', '/admin/teams', `/admin/teams?team=${team.Finance}`, '/admin/teams?team=new', `/admin/teams?view=people&as=${id.clerk}`, '/admin/teams?view=changes', '/admin/agents', '/settings']) {
    const r = await owner(path);
    assert.equal(r.status, 200, path);
    assert.doesNotMatch(words(r.text), /\bteams?\b/i, path);
  }
  db.prepare("DELETE FROM meta WHERE key = 'teams_on'").run();
  assert.doesNotMatch(words((await owner('/admin/teams')).text), /\bteams?\b/i, 'before it is switched on');
});

test('the Feedback tab shows only to people whose send is taken', async (t) => {
  for (const on of [true, false]) {
    const { as } = await start(t, { on, tab: true });
    for (const who of ['owner', 'settings', 'clerk']) {
      const go = await as(who);
      const sent = await go('/api/feedback', {});
      for (const path of ['/', '/admin/people']) {
        const r = await go(path);
        if (r.status !== 200) continue;
        assert.equal(r.text.includes('feedback/feedback-tab.js'), sent.status !== 403, `${who} on ${path}, workspace access ${on ? 'on' : 'off'}: send answers ${sent.status}`);
      }
      assert.equal(sent.status === 403, who === 'clerk' || (on && who === 'settings'), `${who}: ${sent.status}`);
    }
  }
});

test("settings only a company owner can change have nothing to press for an admin who isn't one", async (t) => {
  const { as } = await start(t);
  const [settings, owner] = [await as('settings'), await as('owner')];
  for (const tab of ['agents', 'keys', 'ai-accounts']) {
    const { status, text } = await settings(`/admin/${tab}`);
    assert.equal(status, 200);
    assert.match(text, /Only a company owner can change these\.<\/p><fieldset disabled class="set-form ppl-wrap admin-locked">/);
    assert.doesNotMatch((await owner(`/admin/${tab}`)).text, /admin-locked|Only a company owner can change/);
    assert.equal((await settings(`/admin/${tab}`, {})).status, 403);
  }
  assert.doesNotMatch((await settings('/admin/people')).text, /admin-locked/);
  // The instruction that joins the agent holds its key.
  assert.match((await owner('/admin/agents')).text, /the-agents-own-key/);
  for (const p of ['/admin/agents', '/setup', '/setup?step=agent', '/setup?step=join']) assert.doesNotMatch((await settings(p)).text, /the-agents-own-key/, p);
});

test("a task's request for an AI account's key is a company owner's to answer, and any other key is anyone's who sees the task", async (t) => {
  const given = [];
  const keyAsks = (db) => {
    const k = createKeyAsks({ db, deliver: [process.execPath, '-e', 'process.stdin.resume()'], log: quiet });
    const { give } = k;
    return Object.assign(k, { give: (id, ...a) => (given.push(k.get(id).name), give(id, ...a)) });
  };
  let keys;
  const { db, tasks, id, as } = await start(t, { keyAsks: (d) => (keys = keyAsks(d)) });
  const { ref } = await tasks.create({ brand: 'Finance', title: 'Needs keys', brief: 'b', start: false, owner: String(id.lead) });
  const taskId = db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref).id;
  const ask = (name) => keys.ask({ taskId, name, label: `The ${name}` }).id;
  const [ai, second, other] = [ask('ANTHROPIC_API_KEY'), ask('DEEPSEEK_API_KEY'), ask('WEATHER_TOKEN')];
  const lead = await as('lead');
  const shown = (await lead(`/keys/${ai}`)).text;
  assert.match(shown, /only a company owner can give it/);
  assert.doesNotMatch(shown, /name="value"/);
  const no = await lead(`/keys/${ai}`, { value: 'made-up' });
  assert.equal(no.status, 403);
  assert.match(no.text, /Nothing was saved/);
  assert.equal((await lead(`/keys/${second}`, { value: 'made-up' })).status, 403);
  assert.match((await lead(`/keys/${other}`, { value: 'made-up' })).text, /has it/);
  assert.deepEqual(given, ['WEATHER_TOKEN']);
});

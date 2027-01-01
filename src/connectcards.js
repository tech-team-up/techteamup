// Connecting a system from the task or chat it's needed in. The assistant asks for the card (mcp.js
// connection_request); the card takes the person through it a step at a time, and an owner's press is what connects,
// changes or disconnects (clientsystems.js, the same routes as Admin settings). Nothing typed on it reaches the
// assistant: it's told which step they are on, and what came of it.
import { browsersFor, choicesFor, chosenNow, otherConnections, startsAs, whoFills, whoUses, words } from './connectionuse.js';
import { asksOpen, saidOf, SYSTEMS } from './clientsystems.js';
import { isOwner, ownersOnly, teamsOn } from './teams.js';
import { listPeople, person } from './people.js';
import { getTaskById } from './db.js';

const bad = (m, status = 400) => Object.assign(new Error(m), { status });
export const KINDS = ['connect', 'who', 'login', 'disconnect'];
const TITLE = { connect: (n) => `Connect ${n}`, who: (n) => `Who can use ${n}`, login: (n) => `A new login for ${n}`, disconnect: (n) => `Disconnect ${n}` };
export const cardTitle = (c) => TITLE[c.kind](SYSTEMS[c.svc].name);

// Asking after one of them by name (connections, check). { test } is a system whose login can be tried now, { said } is
// the answer for one that can't, and neither is a name nobody here knows. It reads only what list() has already
// decided this run may hear, so it can't say more than that.
export function askedAfter({ connections, cards_open: open }, check) {
  const want = String(check).trim().toLowerCase();
  const host = want.replace(/^https?:\/\//, '').split(/[/?#:]/)[0];
  const rows = connections.filter((c) => [c.system, c.name].some((n) => String(n || '').toLowerCase() === want) || (c.site && (host === c.site || host.endsWith(`.${c.site}`))));
  const live = (c) => c.status === 'connected';
  const tried = rows.find((c) => live(c) && c.who_has_the_login);
  if (tried) return { test: tried };
  const it = rows.find(live) || rows[0];
  if (!it) {
    const known = Object.keys(SYSTEMS).find((s) => s === want || SYSTEMS[s].name.toLowerCase() === want);
    return known ? { said: { system: SYSTEMS[known].name, status: 'not switched on here', tested: false, said: 'These look-ups aren’t switched on here, so nothing was tested. If its website is enough, connect that with connection_request.' } } : {};
  }
  const base = { system: it.name || it.system, status: it.status, tested: false };
  if (it.site) return { said: { ...base, open_at: it.open_at, said: 'It’s a website, signed in in your browser, so there is no test for it here. Open it in your browser and look.' } };
  if (live(it)) return { said: { ...base, said: 'It’s connected, but it can’t be tested from here. Make one small look-up with it and see.' } };
  const card = open.find((c) => c.task && c.system === it.name);
  const where = it.status === 'not connected' ? 'It isn’t connected yet' : 'It isn’t set up for the people this work is for';
  return { said: { ...base, ...(card ? { card } : {}), said: `${where}, so nothing was tested. ${card ? `A card for it is already waiting on ${card.task}, for ${card.waiting_for}. Say so instead of asking for another.` : 'If the work needs it, use connection_request.'}` } };
}
export const checkable = ({ connections }) => words([...new Set(connections.map((c) => c.name || c.system))], 30);

export function setupCards(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS connect_cards (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    svc TEXT NOT NULL,
    kind TEXT NOT NULL,
    place TEXT NOT NULL DEFAULT '[]',
    on_agents TEXT NOT NULL DEFAULT '[]',
    by_user INTEGER,
    step INTEGER NOT NULL DEFAULT 0,
    asked_at INTEGER NOT NULL,
    ended_at INTEGER,
    said TEXT NOT NULL DEFAULT '',
    told_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS connect_cards_open ON connect_cards(ended_at, task_id);
  CREATE INDEX IF NOT EXISTS connect_cards_task ON connect_cards(task_id);`);
}

export function createConnectCards({ db, systems, owners, signers = () => [], now = Date.now }) {
  setupCards(db);
  const view = (r) => r && { id: r.id, taskId: r.task_id, svc: r.svc, kind: r.kind, place: JSON.parse(r.place), on: JSON.parse(r.on_agents), by: r.by_user, step: r.step, open: r.ended_at == null, said: r.said, svcName: SYSTEMS[r.svc].name };
  const get = (id) => view(db.prepare('SELECT * FROM connect_cards WHERE id = ?').get(Number(id)));
  const openOn = (taskId) => db.prepare('SELECT * FROM connect_cards WHERE task_id = ? AND ended_at IS NULL ORDER BY id').all(taskId).map(view);
  const openAll = () => db.prepare('SELECT * FROM connect_cards WHERE ended_at IS NULL ORDER BY id').all().map(view);
  const stop = (where, ...a) => db.prepare(`UPDATE connect_cards SET ended_at = ? WHERE ended_at IS NULL AND ${where}`).run(now(), ...a).changes;
  // Done, and the assistant not told yet: it hears once it has started again with the connection.
  const finish = (id, said) => db.prepare('UPDATE connect_cards SET ended_at = ?, said = ? WHERE id = ? AND ended_at IS NULL').run(now(), said, id);
  const untold = (taskId = null) => db.prepare("SELECT * FROM connect_cards WHERE said != '' AND told_at IS NULL AND (? IS NULL OR task_id = ?) ORDER BY id").all(taskId, taskId).map(view);
  const told = (id) => db.prepare('UPDATE connect_cards SET told_at = ? WHERE id = ? AND told_at IS NULL').run(now(), id).changes > 0;
  const step = (id, n) => db.prepare('UPDATE connect_cards SET step = ? WHERE id = ? AND ended_at IS NULL').run(Math.max(0, Math.min(20, Math.trunc(Number(n)) || 0)), Number(id));

  // Workspaces as somebody says them, as the card's ticks. An owner still sees and can change them before pressing.
  const places = (who) => {
    const all = choicesFor(db, systems.agents);
    return [].concat(who || []).map((w) => {
      const want = String(w).trim().toLowerCase();
      const c = all.find((x) => x.label.toLowerCase() === want || (x.ownersOnly && want === 'owners') || (x.value === 'owners' && want === 'owners'));
      if (!c) throw bad(`There’s no workspace called “${w}” to use it in. Choose from ${words(all.map((x) => x.label), 12)}. Nothing was asked.`);
      return c.value;
    });
  };
  async function ask({ task, svc, kind = 'connect', who = null, by = null }) {
    if (!Object.hasOwn(SYSTEMS, svc)) throw bad('No such system.', 404);
    const has = await systems.all();
    // One that fills in logins is for one assistant's browser: the one that does this task's work.
    const browser = SYSTEMS[svc].fills ? browsersFor(db, systems.agents).find((b) => !b.places.length || b.places.some((w) => w.id === task.brand_id)) : null;
    if (SYSTEMS[svc].fills && !browser) throw bad('No assistant’s browser works in this workspace. Nothing was asked.');
    const on = browser ? (has.on[svc] || []).includes(browser.value) : (has.on[svc] || []).length > 0;
    // Somebody who isn't an owner is never told whether an owner has it already.
    const theirs = !by || owners().some((p) => p.id === by);
    if (!theirs && kind !== 'connect') throw bad('Only a company owner can change that. Nothing was asked.');
    if (!has.offered.includes(svc)) throw bad(`${SYSTEMS[svc].name} isn’t switched on here. Nothing was asked.`);
    if (browser && kind === 'who') throw bad(`${SYSTEMS[svc].name} is for everyone whose work this assistant does. Nothing was asked.`);
    // Workspaces the assistant names count only when changing who can use one is what was asked for. A new connection
    // starts with company owners, and a new login changes nobody: either way the owner is the one who adds people.
    const named = kind === 'who' && who?.length ? places(who) : [];
    if (kind === 'connect' && on) kind = browser ? 'login' : 'who';
    if (kind !== 'connect' && !on) throw bad(`${SYSTEMS[svc].name} isn’t connected. Nothing was asked.`);
    const place = browser ? [browser.value] : named;
    const again = openOn(task.id).find((c) => c.svc === svc && c.kind === kind);
    if (again && (!place.length || JSON.stringify(again.place) === JSON.stringify(place))) return again;
    return db.transaction(() => {
      stop('task_id = ? AND svc = ?', task.id, svc);
      return get(db.prepare('INSERT INTO connect_cards (task_id, svc, kind, place, on_agents, by_user, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(task.id, svc, kind, JSON.stringify(place), JSON.stringify(has.on[svc] || []), by, now()).lastInsertRowid);
    })();
  }

  // The step they're on, in the words they see, so the assistant can help with that one.
  const at = (c) => {
    if (!['connect', 'login'].includes(c.kind)) return 'They choose and press the button on the card.';
    const asksWho = !SYSTEMS[c.svc].fills && c.kind === 'connect' && choicesFor(db, systems.agents).length > 1;
    const i = c.step - (asksWho ? 1 : 0);
    const s = i < 0 ? null : SYSTEMS[c.svc].steps[i];
    return s ? `${s.t}${s.go ? ` (${s.go[1]})` : ''}${s.f ? ` Boxes: ${s.f.map((x) => x.label + (x.hint ? `, ${x.hint}` : '')).join('; ')}` : ''}` : 'Choosing who can use it.';
  };
  const forAgent = (c, full = true) => ({ id: c.id, system: SYSTEMS[c.svc].name, asking: full ? cardTitle(c) : `Connect ${SYSTEMS[c.svc].name}`, on_step: at(c), waiting_for: waitingFor(c) });
  const waitingFor = (c) => {
    const a = asksOpen(db).find((x) => x.svc === c.svc);
    return a ? `${person(db, a.to_user)?.label || 'a colleague'} to add the login` : `a company owner (${words(owners().map((p) => p.label), 4)})`;
  };

  // What the assistant may say about connections in this run. Work other people can read, and anyone who isn't an
  // owner, hears only what works for them: the rest reads the same whether an owner has it or nobody does.
  async function list({ userId = null, at: where = null, taskId = null, sees = () => false } = {}) {
    const has = await systems.all();
    const all = !userId || (isOwner(db, userId) && ownersOnly(db, userId, where)) || !teamsOn(db);
    const mine = (u) => u.people.some((p) => p.id === userId);
    // In work others read: the people of that workspace, who all see each other there, and nobody else.
    const home = taskId ? db.prepare('SELECT brand_id FROM tasks WHERE id = ?').get(taskId)?.brand_id : null;
    const here = (u) => u.places.filter((w) => w.id === home).flatMap((w) => w.people.map((p) => p.name));
    const names = (u) => ({ people: words(u.people.map((p) => p.name), 12), workspaces: u.places.map((w) => w.name) });
    const rows = [...has.offered.map((svc) => ({ key: svc, name: SYSTEMS[svc].name, looks: SYSTEMS[svc].looks, on: (has.on[svc] || []).length > 0, uses: (SYSTEMS[svc].fills ? whoFills : (d, on) => whoUses(d, svc, on))(db, has.on[svc] || []) })),
      ...(teamsOn(db) ? otherConnections(db, Object.keys(SYSTEMS)) : []).map((c) => ({ key: c.name, name: c.title, looks: c.looks, on: true, fixed: true, uses: whoUses(db, c.name, c.on) }))];
    return {
      connections: rows.filter((r) => all || !r.fixed || mine(r.uses)).map((r) => {
        const yes = r.on && (all || mine(r.uses));
        return { system: r.key, name: r.name, looks_up: r.looks, status: yes ? 'connected' : all ? 'not connected' : 'not set up for them', ...(yes && all ? { can_use: names(r.uses), account: saidOf(db, r.key) || undefined } : yes && here(r.uses).length ? { can_use_in_this_workspace: words(here(r.uses), 12) } : {}), ...(r.fixed ? {} : { who_has_the_login: SYSTEMS[r.key].who }) };
      }),
      workspaces: all ? choicesFor(db, systems.agents).map((c) => ({ name: c.label, people: words(c.people.map((p) => p.name), 12) })) : undefined,
      cards_open: openAll().filter((c) => all || c.taskId === taskId).map((c) => {
        const t = getTaskById(db, c.taskId);
        return { ...forAgent(c, all), ...(t && sees(t) ? { task: t.ref } : {}) }; // which work, only where this run may read it
      }),
      anything_else: 'For a system not listed: if its website is enough, browser_sign_in has a person sign your browser in to it. If it gives out a key, see keys_list first: it may be saved already, and it says how your own commands use it. If not, find the steps in its own current guide and pass them to key_request (steps), so they are shown where to get it. Never send anybody to settings to look for it themselves.',
    };
  }

  // One card as one person sees it on a task. session: this device's, for the second step (null: not asked about).
  function shown(c, { user, passed, hasStep }) {
    const mayAnswer = !!user && owners().some((p) => p.id === user.id);
    const asked = asksOpen(db).find((a) => a.svc === c.svc) || null;
    const base = { ...c, title: cardTitle(c), s: SYSTEMS[c.svc], owners: words(owners().map((p) => p.label), 4) };
    if (asked && user && asked.to_user === user.id) return { ...base, as: 'colleague', ask: asked, askedBy: person(db, asked.by_user)?.label || 'An owner' };
    if (!mayAnswer) return { ...base, kind: 'connect', title: base.s.name, as: 'waiting', askedOf: asked ? person(db, asked.to_user)?.label || 'a colleague' : null };
    if (!passed) return { ...base, as: 'step', hasStep };
    if (base.s.fills) return { ...base, as: 'owner', browser: c.place[0], asker: null, askedOf: null, uses: whoFills(db, [c.place[0]]), signers: signers() };
    const asker = c.by && !owners().some((p) => p.id === c.by) ? person(db, c.by) : null;
    return { ...base, as: 'owner', asker: asker ? { id: asker.id, name: asker.label } : null, askedOf: asked ? person(db, asked.to_user)?.label : null, choices: choicesFor(db, systems.agents), chosen: c.kind === 'connect' ? startsAs(db, systems.agents, getTaskById(db, c.taskId)?.brand_id) : c.kind === 'who' && c.place.length ? c.place : chosenNow(db, c.svc, c.on), uses: whoUses(db, c.svc, c.on), people: listPeople(db).filter((p) => p.id !== user.id && p.role !== 'system').map((p) => ({ id: p.id, name: p.label })) };
  }
  return { owners, finish, untold, told, ask, get, openOn, openAll, stop, step, list, forAgent, shown, title: cardTitle };
}

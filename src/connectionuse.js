// Who can use each connection, worked out from what is enforced (teamuse.js mayUse) and said as people and
// workspaces. An owner chooses workspaces; which assistants need the connection follows from who works there, so
// nobody has to know there is more than one.
import { agentById, isMainAgent, listAgents, listPeople, mainAgent, mayUseAgent, teamAgent } from './people.js';
import { allOwners, allTeams, isOwner, personReach, startsIn, teamsOn } from './teams.js';
import { listConnections, setConnection } from './teamuse.js';

const bad = (message, status = 400) => Object.assign(new Error(message), { status });
export const keyOf = (a) => (isMainAgent(a) ? 'main' : a.key);
const agentOf = (db, key) => (key === 'main' ? mainAgent(db) : listAgents(db).find((a) => a.key === key));
const live = (db) => {
  const away = new Set(db.prepare('SELECT id FROM brands WHERE archived_at IS NOT NULL').all().map((r) => r.id));
  return allTeams(db).filter((t) => !away.has(t.brand_id));
};
// A guard in the agent has reported its connections, so the choice of who uses each is held to.
export const isHeld = (db, a) => !!a && teamsOn(db) && listConnections(db, a.id).length > 0;

const named = (p) => ({ id: p.id, name: p.label || p.email.split('@')[0] });
// The workspaces an assistant does the work of, each with the people who start work there.
function placesOf(db, a, people) {
  return live(db).filter((t) => teamAgent(db, t.brand_id)?.id === a.id).map((t) => ({
    id: t.brand_id, key: t.key, name: t.name,
    people: people.filter((p) => startsIn(db, p.id).some((x) => x.brand_id === t.brand_id) && mayUseAgent(db, p, a.id)).map(named),
    ownersOnly: people.every((p) => isOwner(db, p.id) || !personReach(db, p.id).has(t.brand_id)),
  }));
}

// Who can use a connection now. on: the assistants (keys) that have it.
// { owners: only company owners, places: [{ id, name, key, people }], people: everyone named once }
export function whoUses(db, name, on) {
  const people = listPeople(db);
  const places = [];
  const seen = new Map();
  let owners = false;
  const add = (list) => list.forEach((p) => seen.set(p.id, p));
  for (const k of on) {
    const a = agentOf(db, k);
    if (!a) continue;
    if (!teamsOn(db)) {
      add(people.filter((p) => mayUseAgent(db, p, a.id)).map(named));
      continue;
    }
    const mine = placesOf(db, a, people);
    const c = listConnections(db, a.id).find((x) => x.name === name);
    let ok = mine;
    if (isHeld(db, a) && !allOwners(db) && c?.used_by !== 'everyone') {
      if (c?.used_by === 'teams') ok = mine.filter((w) => c.teams.includes(w.id) || w.ownersOnly);
      else {
        owners = true;
        ok = mine.filter((w) => w.ownersOnly);
        add(people.filter((p) => isOwner(db, p.id)).map(named));
      }
    }
    for (const w of ok) {
      places.push(w);
      add(w.people);
    }
  }
  if (places.some((w) => !w.ownersOnly)) owners = false;
  return { owners, places: places.sort((x, y) => x.ownersOnly - y.ownersOnly), people: [...seen.values()].sort((x, y) => x.id - y.id) };
}

// Each assistant's own browser: the workspaces whose work uses it, and everyone who gets to use what it is signed in to.
// Nothing holds that to some of them, because a browser is signed in for all of its assistant's work.
export function browsersFor(db, keys) {
  const people = listPeople(db);
  return keys.map((k) => ({ k, a: agentOf(db, k) })).filter((x) => x.a).map(({ k, a }) => {
    if (!teamsOn(db)) return { value: k, label: a.name, places: [], people: people.filter((p) => mayUseAgent(db, p, a.id)).map(named) };
    const places = placesOf(db, a, people);
    return { value: k, label: words(places.map((w) => w.name)), places, people: [...new Map(places.flatMap((w) => w.people).map((p) => [p.id, p])).values()] };
  }).filter((b) => b.label);
}
export const whoFills = (db, on) => {
  const mine = browsersFor(db, on);
  return { owners: false, places: mine.flatMap((b) => b.places), people: [...new Map(mine.flatMap((b) => b.people).map((p) => [p.id, p])).values()] };
};

// What an owner can pick from. keys: the assistants that can have the connection.
// Each choice: { value, label, people, off: why it can't be picked }. An assistant with no guard can't tell its
// workspaces apart, so they are one choice.
export function choicesFor(db, keys) {
  const people = listPeople(db);
  const agents = keys.map((k) => agentOf(db, k)).filter(Boolean);
  if (!teamsOn(db)) return agents.map((a) => ({ value: `a${a.id}`, label: a.name, people: people.filter((p) => mayUseAgent(db, p, a.id)).map(named) }));
  const list = [];
  for (const a of agents) {
    const mine = placesOf(db, a, people);
    if (isHeld(db, a)) list.push(...mine.map((w) => ({ value: `w${w.id}`, agent: keyOf(a), label: w.name, key: w.key, people: w.people, ownersOnly: w.ownersOnly, staff: w.ownersOnly ? [] : w.people.filter((p) => !isOwner(db, p.id)) })));
    else if (mine.length) list.push({ value: `a${a.id}`, label: words(mine.map((w) => w.name)), people: [...new Map(mine.flatMap((w) => w.people).map((p) => [p.id, p])).values()], staff: [...new Map(mine.flatMap((w) => w.people).filter((p) => !isOwner(db, p.id)).map((p) => [p.id, p])).values()], together: mine.length > 1 });
  }
  const order = new Map(live(db).map((t, i) => [`w${t.brand_id}`, i]));
  list.sort((x, y) => !!x.ownersOnly - !!y.ownersOnly || (order.get(x.value) ?? 99) - (order.get(y.value) ?? 99));
  // Nowhere is for owners alone, so that is a choice of its own.
  const held = agents.filter((a) => isHeld(db, a)).sort((x, y) => isMainAgent(y) - isMainAgent(x))[0];
  if (held && !list.some((c) => c.ownersOnly)) list.push({ value: 'owners', agent: keyOf(held), label: 'Company owners only', note: 'In work nobody else can see', people: people.filter((p) => isOwner(db, p.id)).map(named) });
  return list;
}

// What is ticked before an owner has chosen: only work that owners alone can read, wherever it was asked for. A
// workspace is theirs to add, having read what its people could then ask about. Nothing where there is no such work.
export function startsAs(db, keys, home = null) {
  const own = choicesFor(db, keys).filter((c) => c.ownersOnly || c.value === 'owners');
  const first = own.find((c) => c.value === `w${home}`) || own[0];
  return own.filter((c) => c.agent === first.agent).map((c) => c.value);
}

// What is ticked now: the values above. Work that only owners see is always theirs on an assistant that has it.
export function chosenNow(db, name, on) {
  const people = listPeople(db);
  return on.map((k) => agentOf(db, k)).filter(Boolean).flatMap((a) => {
    if (!isHeld(db, a)) return [`a${a.id}`];
    const c = listConnections(db, a.id).find((x) => x.name === name);
    const mine = placesOf(db, a, people);
    const got = mine.filter((w) => w.ownersOnly || c?.used_by === 'everyone' || (c?.used_by === 'teams' && c.teams.includes(w.id))).map((w) => `w${w.id}`);
    return got.length ? got : ['owners'];
  });
}

// The choice as each assistant's part of it: Map of key -> { used_by, teams } (null: it has no guard to hold one).
// A workspace only owners see is held as owners only, so somebody added to it later isn't given the connection too.
export function planFor(db, keys, place = []) {
  const list = choicesFor(db, keys);
  const picked = list.length === 1 ? [list[0].value] : [].concat(place).map(String);
  const chosen = list.filter((c) => picked.includes(c.value));
  if (!chosen.length) throw bad('Choose who can use it.');
  const out = new Map();
  for (const c of chosen) {
    if (c.value[0] === 'a') {
      out.set(keyOf(agentById(db, c.value.slice(1))), null);
      continue;
    }
    const id = Number(c.value.slice(1));
    const k = c.value === 'owners' ? c.agent : keyOf(teamAgent(db, id));
    if (!out.has(k)) out.set(k, { used_by: 'owners', teams: [] });
    if (c.value !== 'owners' && !c.ownersOnly) {
      out.get(k).used_by = 'teams';
      out.get(k).teams.push(id);
    }
  }
  return out;
}
export function keepUse(db, key, name, part, by) {
  const a = agentOf(db, key);
  const c = a && part && listConnections(db, a.id).find((x) => x.name === name);
  if (c && (c.used_by !== part.used_by || c.teams.slice().sort().join() !== part.teams.slice().sort().join())) setConnection(db, a.id, name, part, by);
}

export function words(names, most = 6) {
  const n = names.length > most ? [...names.slice(0, most - 1), `${names.length - most + 1} more`] : names;
  return n.length > 1 ? `${n.slice(0, -1).join(', ')} and ${n.at(-1)}` : n[0] || '';
}

// --- The assistant's other connections (its MCP servers) ---------------------------------------------------
// The names a managed install gives them, as a person would say them. Two parts of one thing are one line.
const KNOWN = { web: ['The web', 'Searches the web and reads public pages.'], 'web-browser': ['The assistant’s browser', 'Opens websites, and reads the ones you’ve signed it in to.'], 'web-held': ['Sending from its browser', 'Fills in and sends forms on websites, once somebody says yes.'] };
const PAIRS = { 'web-browser': 'web-held' };
const plain = (n) => n.replace(/[-_.]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
// except: the company's own systems, which have lines of their own.
export function otherConnections(db, except = []) {
  const by = new Map();
  for (const a of listAgents(db)) for (const c of listConnections(db, a.id)) if (!except.includes(c.name)) by.set(c.name, [...(by.get(c.name) || []), keyOf(a)]);
  const same = (x, y) => by.has(x) && by.has(y) && JSON.stringify([by.get(x), chosenNow(db, x, by.get(x))]) === JSON.stringify([by.get(y), chosenNow(db, y, by.get(y))]);
  const out = [];
  for (const [name, on] of by) {
    if (Object.entries(PAIRS).some(([x, y]) => y === name && same(x, y))) continue;
    const pair = PAIRS[name] && same(name, PAIRS[name]) ? PAIRS[name] : null;
    out.push({ name, names: pair ? [name, pair] : [name], on, title: KNOWN[name]?.[0] || plain(name), looks: pair ? 'Opens websites, and fills in forms once somebody says yes.' : KNOWN[name]?.[1] || '' });
  }
  return out.sort((x, y) => (y.name in KNOWN) - (x.name in KNOWN));
}

// Processes: the standard ways the work is done. A process can sit in an area (Marketing,
// Fundraising, Year 7), and areas can be gathered under another area; both are the install's own,
// kept as data, and a small install needs none. A process can hold sub-processes; a process is
// steps in order, each done by a role and judged by a done-check. A process is defined once and can
// be reused by several projects and workspaces, but it runs only on the projects that are put on it
// by choice: nothing runs a process because of what kind of thing it is.
//
// One fact, one home. The app keeps the definitions (process, steps), the projects each process runs
// on (process_runs), and which routine or task does a step for a project (step_links). Everything else (a routine's schedule and
// health, a task's status, what needs the owner) is read live when a map is drawn, so the state of
// a step on a site is never typed in.
import { findBrand, getTask, slugify } from './db.js';
import { isOnce, migrateJobGone } from './jobgone.js';
import { findProject } from './projects.js';
import { projectInView } from './projectscope.js';
import { brandInstead, closestNames, lookupProject, readBrand } from './lookup.js';
import { routineHref } from './links.js';
import { names } from './names.js';
import { appClock, formatter } from './clock.js';
import { selfAgent } from './self.js';
import { noTask } from './unknownref.js';
import { refPattern } from './refs.js';

const now = () => Date.now();
// What the words of a process, its steps and its areas are kept to (each tool field says so).
export const PROCESS_TEXT = { name: 80, area: 60, about: 120, purpose: 300, done_when: 300, role: 20, key: 60, question: 200, cadence: 60, sop: 300, system: 80 };
const cleanText = (s, max) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, max).trim();

// --- Areas ---------------------------------------------------------------------------------------
// The stock keys: four groups and the areas under each. A process or an access grant stored under
// one of these keys with no area behind it gets the area at start-up (keepAreas), and an area asked
// for by one of these keys or names is made with them (ensureArea). No install is given them.
const FIRST_AREAS = [
  { key: 'ceo', name: 'CEO', about: 'Strategy and direction', areas: [['strategy', 'Strategy and planning']] },
  { key: 'customer', name: 'Customer', about: 'Win, sell to and look after customers', areas: [['marketing', 'Marketing'], ['sales', 'Sales'], ['aftersales', 'After-sales']] },
  { key: 'product', name: 'Product', about: 'Make and deliver what we sell', areas: [['rd', 'Product development'], ['production', 'Production'], ['fulfilment', 'Fulfilment']] },
  { key: 'business', name: 'Business', about: 'Keep the business running', areas: [['operations', 'Operations'], ['admin', 'Admin'], ['finance', 'Finance'], ['people', 'People'], ['legal', 'Legal'], ['it', 'IT'], ['purchasing', 'Purchasing']] },
];
const FIRST_AREA = new Map(FIRST_AREAS.flatMap((g, gi) => g.areas.map(([key, name], pos) => [key, { key, name, pos, group: { key: g.key, name: g.name, about: g.about, pos: gi } }])));

export const KINDS = { loop: 'Ongoing loop', once: 'Once per project', per_item: 'Each time one comes in' };
export const REQUIREMENTS = ['required', 'optional', 'decision'];

export const PROCESSES_SCHEMA = `
CREATE TABLE IF NOT EXISTS processes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  function TEXT NOT NULL, -- the key of the area it sits in ('' = none)
  parent_id INTEGER REFERENCES processes(id) ON DELETE CASCADE,
  purpose TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'loop',
  owner TEXT NOT NULL DEFAULT '',
  done_when TEXT NOT NULL DEFAULT '',
  pos INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS process_areas (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  about TEXT NOT NULL DEFAULT '',
  parent_id INTEGER REFERENCES process_areas(id) ON DELETE SET NULL,
  pos INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS process_steps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  process_id INTEGER NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  pos INTEGER NOT NULL,
  title TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  requirement TEXT NOT NULL DEFAULT 'required',
  question TEXT NOT NULL DEFAULT '',
  gate INTEGER NOT NULL DEFAULT 0,
  cadence TEXT NOT NULL DEFAULT '',
  sop TEXT NOT NULL DEFAULT '',
  sub_id INTEGER REFERENCES processes(id) ON DELETE SET NULL,
  UNIQUE (process_id, key)
);
CREATE INDEX IF NOT EXISTS process_steps_process ON process_steps(process_id, pos);
CREATE TABLE IF NOT EXISTS process_runs (
  process_id INTEGER NOT NULL REFERENCES processes(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (process_id, project_id)
);
CREATE TABLE IF NOT EXISTS step_links (
  id INTEGER PRIMARY KEY,
  step_id INTEGER NOT NULL REFERENCES process_steps(id) ON DELETE CASCADE,
  project_id INTEGER REFERENCES projects(id) ON DELETE CASCADE,
  type_id INTEGER REFERENCES task_types(id) ON DELETE CASCADE,
  task_ref TEXT NOT NULL DEFAULT '',
  system TEXT NOT NULL DEFAULT '',
  system_url TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS step_links_step ON step_links(step_id);
CREATE INDEX IF NOT EXISTS step_links_type ON step_links(type_id);
`;

export function setupProcesses(db) {
  // The first maps tied each process to one project. Standard processes replace them:
  // the old tables go (their routines are linked to standard steps again by process_link).
  const old = db.prepare("SELECT 1 FROM pragma_table_info('processes') WHERE name = 'brand_id'").get();
  if (old) db.exec('DROP TABLE IF EXISTS process_steps; DROP TABLE IF EXISTS processes;');
  db.exec(PROCESSES_SCHEMA);
  // Processes used to run on every project of the kinds they 'applied to'. They run only on
  // the projects put on them now: the kinds go, and each project with work linked to a process is put on it.
  if (db.prepare("SELECT 1 FROM pragma_table_info('processes') WHERE name = 'applies_to'").get()) onlyChosenProjects(db);
  if (db.prepare("SELECT 1 FROM pragma_table_info('projects') WHERE name = 'types'").get()) dropColumn(db, 'projects', 'types');
  // Ids start at 1000 so a new process's chat never takes an old process chat's ref (PCHAT-<id>).
  if (!db.prepare("SELECT 1 FROM sqlite_sequence WHERE name = 'processes'").get()) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('processes', 999)").run();
  const cols = new Set(db.prepare('PRAGMA table_info(task_types)').all().map((c) => c.name));
  if (!cols.has('job_state')) db.exec('ALTER TABLE task_types ADD COLUMN job_state TEXT');
  if (!cols.has('job_repeat_times')) db.exec('ALTER TABLE task_types ADD COLUMN job_repeat_times INTEGER');
  if (!cols.has('job_timezone')) db.exec('ALTER TABLE task_types ADD COLUMN job_timezone TEXT');
  if (!cols.has('job_paused_reason')) db.exec('ALTER TABLE task_types ADD COLUMN job_paused_reason TEXT');
  if (!cols.has('job_model')) db.exec('ALTER TABLE task_types ADD COLUMN job_model TEXT');
  migrateJobGone(db);
  const lcols = new Set(db.prepare('PRAGMA table_info(step_links)').all().map((c) => c.name));
  if (!lcols.has('system')) db.exec("ALTER TABLE step_links ADD COLUMN system TEXT NOT NULL DEFAULT ''");
  if (!lcols.has('system_url')) db.exec("ALTER TABLE step_links ADD COLUMN system_url TEXT NOT NULL DEFAULT ''");
  keepAreas(db);
}

// Every area a process sits in, or someone's access names, is a row of the install's own. One that
// has no row yet gets it here: one of the first areas with its name, group and place, anything else
// as a plain area named by its key. No process or grant is changed, so running it again adds
// nothing, and a database it can't read is left as it is (the map still draws a process whose
// area has no row, under the key).
function keepAreas(db) {
  try {
    db.transaction(() => {
      const have = new Map(db.prepare('SELECT key, id FROM process_areas').all().map((r) => [r.key, r.id]));
      const used = db.prepare("SELECT DISTINCT function FROM processes WHERE function != '' ORDER BY function").pluck().all();
      const granted = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'access'").get() ? db.prepare("SELECT DISTINCT value FROM access WHERE kind = 'function'").pluck().all() : [];
      const add = db.prepare('INSERT INTO process_areas (key, name, about, parent_id, pos) VALUES (?, ?, ?, ?, ?)');
      const wanted = new Set([...used, ...granted.filter((k) => FIRST_AREA.has(k))]);
      for (const a of FIRST_AREA.values()) {
        if (!wanted.has(a.key) || have.has(a.key)) continue;
        if (!have.has(a.group.key)) have.set(a.group.key, Number(add.run(a.group.key, a.group.name, a.group.about, null, a.group.pos).lastInsertRowid));
        have.set(a.key, Number(add.run(a.key, a.name, '', have.get(a.group.key), a.pos).lastInsertRowid));
      }
      let last = Math.max(FIRST_AREAS.length - 1, db.prepare('SELECT COALESCE(MAX(pos), -1) AS n FROM process_areas WHERE parent_id IS NULL').get().n);
      for (const key of used) {
        if (have.has(key)) continue;
        const g = FIRST_AREAS.findIndex((x) => x.key === key);
        have.set(key, Number((g < 0 ? add.run(key, cleanText(key, 60) || 'Other', '', null, ++last) : add.run(key, FIRST_AREAS[g].name, FIRST_AREAS[g].about, null, g)).lastInsertRowid));
      }
    })();
  } catch (e) {
    console.error(`process areas not set up: ${e.message}`);
  }
}

const AREAS_SQL = 'SELECT * FROM process_areas ORDER BY pos, name COLLATE NOCASE, id';
// The install's areas in map order: each top one, then the areas under it. An area is one level
// under another at most; a row filed deeper by hand reads as a top one.
export function processAreas(db) {
  const rows = db.prepare(AREAS_SQL).all();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const groupOf = (r) => {
    const g = r.parent_id ? byId.get(r.parent_id) : null;
    return g && !g.parent_id && g.id !== r.id ? g : null;
  };
  const shape = (r, g) => ({ id: r.id, key: r.key, name: r.name, about: r.about, pos: r.pos, group: g ? g.key : '', group_name: g ? g.name : '' });
  return rows.filter((r) => !groupOf(r)).flatMap((t) => [shape(t, null), ...rows.filter((r) => groupOf(r) === t).map((r) => shape(r, t))]);
}
// An area in words, with what it is under: "Customer > Marketing".
export const areaPath = (a) => (a ? [a.group_name, a.name].filter(Boolean).join(' > ') : '');

// The area a name means: its key, or its name in any case. "Customer > Marketing" reads as Marketing.
const areaWords = (s) => cleanText(String(s ?? '').split('>').pop(), PROCESS_TEXT.area);
function findArea(db, s) {
  const n = areaWords(s);
  if (!n) return null;
  return db.prepare('SELECT * FROM process_areas WHERE key = ?').get(n) || db.prepare('SELECT * FROM process_areas WHERE key = ?').get(n.toLowerCase()) || db.prepare('SELECT * FROM process_areas WHERE name = ? COLLATE NOCASE ORDER BY id').get(n) || null;
}
function newAreaKey(db, name) {
  const base = slugify(name).slice(0, 40) || 'area';
  let key = base;
  for (let i = 2; db.prepare('SELECT 1 FROM process_areas WHERE key = ?').get(key); i++) key = `${base}-${i}`;
  return key;
}
// The area a name means, made when the install has none by that name. One of the first areas, by
// key or name, comes with its key and name, under its group where the install has that group.
function ensureArea(db, s) {
  const found = findArea(db, s);
  if (found) return found;
  const n = areaWords(s);
  const first = FIRST_AREA.get(n.toLowerCase()) || [...FIRST_AREA.values()].find((a) => a.name.toLowerCase() === n.toLowerCase());
  const add = db.prepare('INSERT INTO process_areas (key, name, about, parent_id, pos) VALUES (?, ?, ?, ?, ?)');
  const lastPos = (parentId) => db.prepare('SELECT COALESCE(MAX(pos), -1) AS n FROM process_areas WHERE parent_id IS ?').get(parentId).n;
  let id;
  if (first && !db.prepare('SELECT 1 FROM process_areas WHERE key = ?').get(first.key)) {
    const group = db.prepare('SELECT id FROM process_areas WHERE key = ? AND parent_id IS NULL').get(first.group.key);
    id = add.run(first.key, first.name, '', group?.id ?? null, group ? first.pos : lastPos(null) + 1).lastInsertRowid;
  } else id = add.run(newAreaKey(db, n), n, '', null, lastPos(null) + 1).lastInsertRowid;
  return db.prepare('SELECT * FROM process_areas WHERE id = ?').get(id);
}

// process_area_set: make, rename, move, order or remove an area. Removing one is refused while
// anything sits in it, and takes with it the access that named it.
export function processAreaSet(db, a) {
  const name = cleanText(a.name, PROCESS_TEXT.area);
  if (!name) throw new Error('name is needed: the area to make or change.');
  const row = findArea(db, name);
  const under = (id) => db.prepare(AREAS_SQL.replace('ORDER', 'WHERE parent_id = ? ORDER')).all(id);
  const namesNow = () => processAreas(db).map(areaPath);
  if (a.remove) {
    if (!row) throw new Error(`No area called "${name}". The areas are ${namesNow().join(', ') || 'none yet'}.`);
    const inside = db.prepare('SELECT name FROM processes WHERE function = ? ORDER BY name').pluck().all(row.key);
    if (inside.length) throw new Error(`Nothing was removed: ${row.name} holds ${inside.join(', ')}. Move each to another area first (process_set area).`);
    const kids = under(row.id);
    if (kids.length) throw new Error(`Nothing was removed: ${kids.map((k) => k.name).join(', ')} sit under ${row.name}. Move or remove them first.`);
    db.transaction(() => {
      db.prepare('DELETE FROM process_areas WHERE id = ?').run(row.id);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'access'").get()) db.prepare("DELETE FROM access WHERE kind = 'function' AND value = ?").run(row.key);
    })();
    return { removed: row.name, areas: namesNow() };
  }
  const problems = [];
  const to = a.rename_to !== undefined ? cleanText(a.rename_to, PROCESS_TEXT.area) : '';
  if (a.rename_to !== undefined && !to) problems.push('rename_to is empty');
  if (to && !row) problems.push(`no area "${name}" to rename`);
  const taken = to ? findArea(db, to) : null;
  if (taken && taken.id !== row?.id) problems.push(`there is already an area called ${taken.name}`);
  let parent;
  if (a.part_of !== undefined) {
    parent = cleanText(a.part_of, PROCESS_TEXT.area) ? findArea(db, a.part_of) : null;
    if (cleanText(a.part_of, PROCESS_TEXT.area) && !parent) problems.push(`no area "${a.part_of}" to sit under (make it first)`);
    else if (parent && row && parent.id === row.id) problems.push("an area can't sit under itself");
    else if (parent?.parent_id) problems.push(`${parent.name} already sits under another area, and areas go one level deep`);
    else if (parent && row && under(row.id).length) problems.push(`${row.name} has areas under it, and areas go one level deep`);
  }
  if (problems.length) throw new Error(`Nothing was saved: ${problems.join('; ')}.`);
  let id;
  db.transaction(() => {
    id = (row || ensureArea(db, name)).id;
    const cur = db.prepare('SELECT * FROM process_areas WHERE id = ?').get(id);
    const parentId = parent !== undefined ? parent?.id ?? null : cur.parent_id;
    const moved = parentId !== cur.parent_id;
    const pos = a.pos !== undefined ? Math.round(Number(a.pos)) || 0 : moved ? db.prepare('SELECT COALESCE(MAX(pos), -1) + 1 AS n FROM process_areas WHERE parent_id IS ? AND id != ?').get(parentId, id).n : cur.pos;
    db.prepare('UPDATE process_areas SET name = ?, about = ?, parent_id = ?, pos = ? WHERE id = ?').run(to || cur.name, a.about !== undefined ? cleanText(a.about, PROCESS_TEXT.about) : cur.about, parentId, pos, id);
  })();
  const saved = processAreas(db).find((x) => x.id === id);
  return { area: saved.name, key: saved.key, ...(saved.group ? { part_of: saved.group_name } : {}), ...(saved.about ? { about: saved.about } : {}), ...(row ? {} : { made: true }), areas: namesNow() };
}

// The move to chosen projects, once. A project stays on a process only where real work for
// it is linked to one of the process's steps (or it was put on by hand); a project the owner had
// switched off stays off, and a link for a project not on the process goes (it claimed work the
// project doesn't run). Runs are kept on the top process: a sub-process runs where its top one does.
function onlyChosenProjects(db) {
  db.transaction(() => {
    const procs = new Map(db.prepare('SELECT id, parent_id FROM processes').all().map((p) => [p.id, p]));
    const rootId = (id) => {
      let p = procs.get(id);
      const seen = new Set();
      // A loop in the tree (pt1201-01) stops at the process already seen.
      while (p?.parent_id && procs.get(p.parent_id) && !seen.has(p.id)) {
        seen.add(p.id);
        p = procs.get(p.parent_id);
      }
      return p ? p.id : id;
    };
    const rows = db.prepare('SELECT * FROM process_runs').all();
    const off = new Set(rows.filter((r) => r.state === 'off').map((r) => `${rootId(r.process_id)}:${r.project_id}`));
    const on = new Set(rows.filter((r) => r.state === 'on').map((r) => `${rootId(r.process_id)}:${r.project_id}`));
    for (const l of db.prepare('SELECT ps.process_id, sl.project_id FROM step_links sl JOIN process_steps ps ON ps.id = sl.step_id WHERE sl.project_id IS NOT NULL').all()) {
      const k = `${rootId(l.process_id)}:${l.project_id}`;
      if (!off.has(k)) on.add(k);
    }
    db.prepare('DELETE FROM process_runs').run();
    const put = db.prepare("INSERT INTO process_runs (process_id, project_id, state, reason, updated_at) VALUES (?, ?, 'on', '', ?)");
    const t = now();
    for (const k of on) put.run(...k.split(':').map(Number), t);
    const gone = db.prepare('DELETE FROM step_links WHERE id = ?');
    for (const l of db.prepare('SELECT sl.id, ps.process_id, sl.project_id FROM step_links sl JOIN process_steps ps ON ps.id = sl.step_id WHERE sl.project_id IS NOT NULL').all()) {
      if (!on.has(`${rootId(l.process_id)}:${l.project_id}`)) gone.run(l.id);
    }
  })();
  dropColumn(db, 'processes', 'applies_to');
}

// SQLite refuses to drop a column a trigger still reads (search's index triggers read the process's
// text columns): those triggers go first, and search makes its own again when it sees the columns change.
function dropColumn(db, table, column) {
  for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND sql LIKE ?").all(`%${column}%`)) db.exec(`DROP TRIGGER IF EXISTS "${t.name}"`);
  db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
}

// A process's chat is stored like a task (its own session and thread) with this ref.
export const PROCESS_CHAT = 'PCHAT-';
export const processChatRef = (id) => `${PROCESS_CHAT}${id}`;
export const processIdOfChat = (task) => {
  const m = /^PCHAT-(\d+)$/i.exec(String(task?.ref || ''));
  return m ? Number(m[1]) : null;
};
export const processHref = (p, { chat = false, project = null } = {}) => (p ? `/processes/${p.slug}${project ? `/on/${project}` : chat ? '/chat' : ''}` : '/processes');

// --- Who does a step ---------------------------------------------------------------------------
// A step's who is a first name, kept in lower case. An agent's name (Admin settings > Agents) makes
// it an agent's step, which a routine or a task does; any other name is a person's, done as it comes
// up. The server says which agents there are (setAgentNames); until then only the main agent's name.
let agentNames = () => [names.assistant];
export function setAgentNames(fn) {
  agentNames = fn;
}
const lower = (w) => String(w || '').trim().toLowerCase();
export const mainWho = () => lower(names.assistant);
export const isAgent = (who) => {
  const w = lower(who);
  return !!w && agentNames().some((n) => lower(n) === w);
};
export const isMainAgent = (who) => !!lower(who) && lower(who) === mainWho();
export const isOwnerWho = (who) => !!lower(who) && lower(who) === lower(names.owner);
export const whoName = (who) => {
  const w = String(who || '').trim();
  if (!w) return '';
  const known = agentNames().find((n) => lower(n) === w.toLowerCase()) || (isOwnerWho(w) ? names.owner : '');
  return known || w.charAt(0).toUpperCase() + w.slice(1);
};
// The names a step's who can take, for the agent's tool: the agents, then the people.
export const whoChoices = (people = []) => [...new Set([...agentNames(), ...people].map(lower).filter(Boolean))];

// --- A step on a project: its state, in one place ---------------------------------------------
// Worst first: the order a cell, a bar and a count take them in.
export const STATES = {
  failing: { label: 'Failing', words: 'Its routine is failing' },
  gap: { label: 'Gap', words: 'Nothing does this step yet' },
  paused: { label: 'Off', words: 'Its routine is off' },
  needs: { label: 'Needs you', words: 'Waiting on you' },
  progress: { label: 'In progress', words: 'Being done now' },
  waiting: { label: 'Waiting', words: 'Waiting on somebody outside' },
  live: { label: 'Running', words: 'A routine does this' },
  done: { label: 'Done', words: 'Done' },
  person: { label: 'As it comes up', words: 'Done by a person, or in a task, as it comes up' },
  optional: { label: 'Not used', words: 'Optional, not used here' },
  na: { label: 'Not for this', words: 'Not for this project' },
};
export const STATE_ORDER = Object.keys(STATES);
const BAD = new Set(['failing', 'gap', 'paused']);
const GOOD = new Set(['live', 'done', 'needs', 'progress', 'waiting']);
export const isGood = (st) => GOOD.has(st);
export const isBad = (st) => BAD.has(st);

const REASON_REF = refPattern((ref) => `\\s*\\(?\\b${ref}\\)?:?`, 'g');
export const plainReason = (s) => String(s || '').replace(REASON_REF(), '').replace(/\s+/g, ' ').trim().replace(/^[;:,.\s]+/, '');

// --- When a step runs, in words ----------------------------------------------------------------
// Scheduled jobs keep their schedule in the host's clock (UTC); the owner reads UK time.
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const DOW_LONG = ['Sundays', 'Mondays', 'Tuesdays', 'Wednesdays', 'Thursdays', 'Fridays', 'Saturdays'];
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const nth = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
const pad = (n) => String(n).padStart(2, '0');

// Minutes the UK clock is ahead of UTC at a moment (0 in winter, 60 in summer). Clocks change only on
// a quarter hour of UTC, so the answer is kept per quarter hour: the process map asks thousands of
// times per page and formatting each was its biggest cost.
const offsets = new Map();
export function ukOffset(ms) {
  const k = `${appClock.zone}|${Math.floor(ms / 900_000)}`;
  let o = offsets.get(k);
  if (o === undefined) {
    if (offsets.size > 5000) offsets.clear();
    offsets.set(k, (o = offsetAt(ms)));
  }
  return o;
}
function offsetAt(ms) {
  const d = new Date(ms);
  const parts = formatter('en-GB', { timeZone: appClock.zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const h = Number(parts.find((p) => p.type === 'hour').value);
  const m = Number(parts.find((p) => p.type === 'minute').value);
  let diff = h * 60 + m - (d.getUTCHours() * 60 + d.getUTCMinutes());
  if (diff > 720) diff -= 1440;
  if (diff < -720) diff += 1440;
  return diff;
}

const nums = (f) => (/^\d+(,\d+)*$/.test(f) ? f.split(',').map(Number) : null);
const ukClock = (h, m, off) => {
  const t = (((h * 60 + m + off) % 1440) + 1440) % 1440;
  return `${pad(Math.floor(t / 60))}:${pad(t % 60)}`;
};
const ukHour = (h, off) => pad((((h * 60 + off) % 1440) + 1440) % 1440 / 60 | 0);
const listWords = (a) => (a.length <= 1 ? a.join('') : `${a.slice(0, -1).join(', ')} and ${a[a.length - 1]}`);
const ukDay = (ms) => formatter('en-GB', { timeZone: appClock.zone, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(ms));
const ukTime = (ms) => formatter('en-GB', { timeZone: appClock.zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(ms));

function dayWords(dom, mon, dow) {
  const months = mon === '*' ? null : nums(mon);
  if (dom === '*' && mon === '*') {
    if (dow === '*' || dow === '0-6' || dow === '1-7' || dow === '0-7') return 'Daily';
    if (dow === '1-5') return 'Weekdays';
    if (dow === '0,6' || dow === '6,0') return 'Weekends';
    const d = nums(dow);
    if (d && d.length === 1) return DOW_LONG[d[0] % 7];
    if (d) return listWords(d.map((x) => DOW[x % 7]));
    const r = /^(\d)-(\d)$/.exec(dow);
    if (r) return `${DOW[Number(r[1]) % 7]} to ${DOW[Number(r[2]) % 7]}`;
    return null;
  }
  if (dow !== '*') return null;
  const days = nums(dom);
  const range = /^(\d+)-(\d+)$/.exec(dom);
  const dayText = days ? listWords(days.map(nth)) : range ? `${nth(Number(range[1]))} to ${nth(Number(range[2]))}` : null;
  if (!dayText) return null;
  if (mon === '*') return `Monthly on the ${dayText}`;
  if (months && months.length === 1) return days && days.length === 1 ? `Yearly on ${days[0]} ${MON[months[0] - 1]}` : `${dayText} ${MON[months[0] - 1]}`;
  if (months) return `On the ${dayText} of ${listWords(months.map((x) => MON[x - 1]))}`;
  return null;
}

const ukMinuteOfDay = (ms) => {
  const parts = formatter('en-GB', { timeZone: appClock.zone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  return Number(parts.find((p) => p.type === 'hour').value) * 60 + Number(parts.find((p) => p.type === 'minute').value);
};
// Whether a cron field (*, n, a-b, lists, any of them /step) takes the value v.
function fieldHas(field, v, lo, hi) {
  return String(field).split(',').some((part) => {
    const [range, stepText] = part.split('/');
    const step = stepText ? Number(stepText) : 1;
    let a = lo;
    let b = hi;
    if (range !== '*') {
      const m = /^(\d+)(?:-(\d+))?$/.exec(range);
      if (!m) return false;
      a = Number(m[1]);
      b = m[2] != null ? Number(m[2]) : stepText ? hi : a;
    }
    return v >= a && v <= b && (v - a) % step === 0;
  });
}

// schedule: the job's schedule as Hermes shows it ("17 9 * * 1-5", "every 30m", "once at
// 2027-01-04 09:00"). nextRunAt fixes which UK clock (GMT or BST) it is read in.
export function scheduleWords(schedule, nextRunAt = null, nowMs = now(), timezone = undefined) {
  const s = String(schedule || '').trim();
  if (!s) return '';
  const next = Date.parse(nextRunAt || '');
  // A paused job keeps an old next run: read the clock as it is now unless the next run is ahead.
  const ahead = Number.isFinite(next) && next > nowMs;
  let off = ukOffset(ahead ? next : nowMs); // a job with no timezone of its own runs on the host's clock (UTC)
  let m = /^every (\d+)\s*m$/i.exec(s);
  if (m) {
    const n = Number(m[1]);
    if (n % 60 === 0) return n === 60 ? 'Every hour' : `Every ${n / 60} hours`;
    return `Every ${n} min`;
  }
  m = /^every (\d+)\s*h$/i.exec(s);
  if (m) return Number(m[1]) === 1 ? 'Every hour' : `Every ${m[1]} hours`;
  m = /^once at (\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/i.exec(s);
  if (m) {
    const at = Date.parse(`${m[1]}T${m[2]}:${m[3]}:00Z`);
    return `Once, ${ukDay(at)} ${ukTime(at)}`;
  }
  if (/^once/i.test(s)) return Number.isFinite(next) ? `Once, ${ukDay(next)} ${ukTime(next)}` : 'Once';
  let f = s.split(/\s+/);
  if (f.length === 6 && /^(\*|\d+)$/.test(f[5])) f = f.slice(0, 5); // a seconds field on the end
  if (f.length !== 5) return s;
  const [mi, hr, dom, mon, dow] = f;
  // A job can have its own timezone (e.g. Europe/London, run on the UK clock): its next run says
  // which clock it keeps. Whichever reading puts that run on the schedule's own minute and hour wins.
  if (timezone === appClock.zone) off = 0; // the job keeps the UK clock itself
  else if (timezone && timezone !== 'UTC' && timezone !== 'Etc/UTC') return s; // another country's clock: shown as written
  else if (timezone === undefined && ahead) {
    // Not known (another agent's job): whichever clock puts its next run on its own minute and hour.
    const uk = ukMinuteOfDay(next);
    const fits = (o) => {
      const t = (((uk - o) % 1440) + 1440) % 1440;
      return fieldHas(mi, t % 60, 0, 59) && fieldHas(hr, Math.floor(t / 60), 0, 23);
    };
    if (!fits(off) && fits(0)) off = 0;
  }
  const day = dayWords(dom, mon, dow);
  if (!day) return s;
  let mins = nums(mi);
  const hrs = nums(hr);
  // Minutes every n: */n, a-b/n, or an evenly spaced list (5,20,35,50).
  let step = /^(?:\*|\d+-\d+)\/(\d+)$/.exec(mi);
  if (!step && mins && mins.length > 1 && 60 % mins.length === 0 && mins.every((x, i) => i === 0 || x - mins[i - 1] === 60 / mins.length)) step = [mi, String(60 / mins.length)];
  if (step) mins = null;
  const hrRange = /^(\d+)-(\d+)$/.exec(hr);
  const hrStep = /^(?:\*|(\d+)-(\d+))\/(\d+)$/.exec(hr);
  const lead = day === 'Daily' ? '' : `${day}, `;
  const cap = (t) => t.charAt(0).toUpperCase() + t.slice(1);
  if (mins && hrs && hrs.length === 1 && mins.length > 1 && mins.length <= 6) {
    return day === 'Daily' ? `Daily ${listWords(mins.map((mm) => ukClock(hrs[0], mm, off)))}` : `${day} ${listWords(mins.map((mm) => ukClock(hrs[0], mm, off)))}`;
  }
  if (mins && hrs) {
    const times = [];
    for (const h of hrs) for (const mm of mins) times.push(ukClock(h, mm, off));
    times.sort();
    const shown = times.length > 6 ? `${times.length} times a day` : listWords(times);
    return day === 'Daily' ? `Daily ${shown}` : `${day} ${shown}`;
  }
  if (step && hr === '*') return cap(`${lead}every ${step[1]} min`);
  if (step && hrRange) return cap(`${lead}every ${step[1]} min, ${ukHour(Number(hrRange[1]), off)}:00 to ${ukHour(Number(hrRange[2]), off)}:59`);
  if (step && hrs) return cap(`${lead}every ${step[1]} min in the ${listWords(hrs.map((h) => `${ukHour(h, off)}:00`))} hour${hrs.length > 1 ? 's' : ''}`);
  if (mins && mins.length === 1 && hr === '*') return cap(`${lead}hourly at :${pad(mins[0])}`);
  if (mins && mins.length === 1 && hrRange) return cap(`${lead}hourly ${ukClock(Number(hrRange[1]), mins[0], off)} to ${ukClock(Number(hrRange[2]), mins[0], off)}`);
  if (mins && mins.length === 1 && hrStep) return cap(`${lead}every ${hrStep[3]} hours${hrStep[1] ? `, ${ukClock(Number(hrStep[1]), mins[0], off)} to ${ukClock(Number(hrStep[2]), mins[0], off)}` : ''}`);
  return s;
}

// The clock a routine keeps: its own timezone, the host's (UTC) for the assistant's own jobs with none, or
// unknown for another agent's job (their sync doesn't carry it).
const tzOf = (tt) => (tt.job_timezone ? tt.job_timezone : tt.cron_job_id && !String(tt.cron_job_id).includes(':') && tt.job_state ? 'UTC' : undefined);

// When a routine runs, in words. A job given one run reads as that one date, not its cron line.
function whenOf(tt) {
  const next = Date.parse(tt.next_run_at || '');
  if (tt.job_repeat_times === 1 && Number.isFinite(next)) return `Once, ${ukDay(next)} ${ukTime(next)}`;
  return scheduleWords(tt.schedule, tt.next_run_at, now(), tzOf(tt));
}

// --- Routine state, read live ------------------------------------------------------------------
export function routineGap(tt) {
  if (!tt) return null;
  if (tt.last_status === 'removed') return isOnce(tt) && tt.last_run_at ? 'ended' : 'removed';
  // A job that has used up the runs it was given has ended; one switched off is paused.
  if (tt.cron_job_id && tt.enabled === 0) return tt.job_state === 'completed' || (isOnce(tt) && tt.last_run_at) ? 'ended' : 'paused';
  if (tt.last_status === 'error') return 'failed';
  return null;
}
// The cron turn of the last run errored, but its run task (made at or after that run) went on to
// finish or is still going: the run was not lost.
const runCarriedOn = (tt, rt) => {
  const at = Date.parse(tt.last_run_at || '');
  return !!rt && Number.isFinite(at) && rt.created_at >= at - 10 * 60_000 && ['done', 'review', 'working', 'waiting', 'needs_you'].includes(rt.status);
};


// --- Reading -------------------------------------------------------------------------------------
const OPEN_RUNS_SQL = `SELECT task_type_id AS id, SUM(status = 'needs_you') AS needs, COUNT(*) AS open
  FROM tasks WHERE status IN ('needs_you', 'review', 'working', 'waiting') AND task_type_id IS NOT NULL GROUP BY task_type_id`;
const PROJECT_SQL = `SELECT pj.id, pj.name, pj.slug, pj.brand_id, pj.status, b.name AS brand_name, b.key AS brand_key, b.sort AS brand_sort, tg.slug AS brand_slug
  FROM projects pj JOIN brands b ON b.id = pj.brand_id LEFT JOIN tags tg ON tg.brand_id = b.id AND tg.kind = 'brand'`;

export function context(db) {
  const routines = new Map(db.prepare('SELECT tt.*, (SELECT y.project_id FROM type_projects y WHERE y.type_id = tt.id) AS project_id FROM task_types tt').all().map((r) => [r.id, r]));
  const runs = new Map(db.prepare(OPEN_RUNS_SQL).all().map((r) => [r.id, r]));
  const lastRunTask = db.prepare("SELECT status, created_at FROM tasks WHERE task_type_id = ? AND status != 'chat' ORDER BY created_at DESC LIMIT 1");
  const taskStmt = db.prepare("SELECT ref, title, status, needs FROM tasks WHERE ref = ? COLLATE NOCASE AND status != 'chat'");
  const procs = new Map(db.prepare('SELECT * FROM processes').all().map((p) => [p.id, p]));
  const areas = processAreas(db);
  const steps = new Map();
  for (const s of db.prepare('SELECT * FROM process_steps ORDER BY pos, id').all()) {
    if (!steps.has(s.process_id)) steps.set(s.process_id, []);
    steps.get(s.process_id).push(s);
  }
  const procRuns = new Map(db.prepare('SELECT * FROM process_runs').all().map((r) => [`${r.process_id}:${r.project_id}`, r]));
  const links = new Map();
  for (const l of db.prepare('SELECT * FROM step_links ORDER BY id').all()) {
    if (!links.has(l.step_id)) links.set(l.step_id, []);
    links.get(l.step_id).push(l);
  }
  const projects = db.prepare(`${PROJECT_SQL} WHERE pj.status != 'finished' ORDER BY b.sort, pj.name COLLATE NOCASE`).all();
  const tasks = new Map();
  return {
    routines,
    runs,
    procs,
    areas,
    areaByKey: new Map(areas.map((a) => [a.key, a])),
    steps: (pid) => steps.get(pid) || [],
    procRuns,
    links: (sid) => links.get(sid) || [],
    projects,
    lastRun: (id) => lastRunTask.get(id) || null,
    task: (ref) => {
      if (!ref) return null;
      if (!tasks.has(ref)) tasks.set(ref, taskStmt.get(ref) || null);
      return tasks.get(ref);
    },
  };
}

// The top of a process's tree: a project is put on (or taken off) a process there, for the whole tree.
const rootOf = (p, ctx) => {
  let r = p;
  const seen = new Set();
  // A loop in the tree (pt1201-01) stops at the process already seen.
  while (r.parent_id && ctx.procs.get(r.parent_id) && !seen.has(r.id)) {
    seen.add(r.id);
    r = ctx.procs.get(r.parent_id);
  }
  return r;
};
// A process and the ones above it (its parent, that one's parent...), by id, stopping at a loop.
function ancestorIds(db, id) {
  const out = new Set();
  let cur = id;
  while (cur != null && !out.has(cur)) {
    out.add(cur);
    cur = db.prepare('SELECT parent_id FROM processes WHERE id = ?').get(cur)?.parent_id ?? null;
  }
  return out;
}
// Does a process run on a project: only when the project has been put on it.
export function runOn(p, project, ctx) {
  return { on: ctx.procRuns.get(`${rootOf(p, ctx).id}:${project.id}`)?.state === 'on' };
}

function linkView(l, ctx) {
  if (l.type_id) {
    const tt = ctx.routines.get(l.type_id);
    if (!tt) return null;
    let gap = routineGap(tt);
    if (gap === 'failed' && runCarriedOn(tt, ctx.lastRun(tt.id))) gap = null;
    // A run cut off by a restart (or dropped from the queue by one) is not the routine failing: it runs
    // again on its schedule, and the map says the last run was cut.
    let cut = false;
    if (gap === 'failed' && CUT_RUN.test(String(tt.last_error || ''))) {
      gap = null;
      cut = true;
    }
    if (gap === 'removed' || gap === 'ended') return { kind: 'routine', state: null, gone: gap, name: tt.name, href: routineHref(tt) };
    const run = ctx.runs.get(tt.id);
    const state = gap === 'failed' ? 'failing' : gap === 'paused' ? 'paused' : run?.needs ? 'needs' : 'live';
    return {
      kind: 'routine',
      state,
      id: tt.id,
      name: tt.name,
      href: routineHref(tt),
      cron_job_id: tt.cron_job_id,
      when: tt.cron_job_id ? whenOf(tt) : 'Repeating task',
      next_run_at: state === 'live' || state === 'needs' ? tt.next_run_at || null : null,
      needs: run?.needs || 0,
      note: gap === 'paused' ? plainReason(tt.job_paused_reason) : gap === 'failed' ? 'Its last run failed' : cut ? 'Its last run was cut short by a restart; it runs again on schedule' : '',
      all: l.project_id == null,
    };
  }
  if (l.system) return { kind: 'system', state: 'live', name: l.system, href: l.system_url || '', all: l.project_id == null };
  if (l.task_ref) {
    const t = ctx.task(l.task_ref);
    if (!t) return null;
    const state = t.status === 'needs_you' ? 'needs' : t.status === 'working' ? 'progress' : t.status === 'waiting' ? 'waiting' : 'done';
    return { kind: 'task', state, ref: t.ref, name: t.title, href: `/t/${t.ref}`, status: t.status, needs: t.status === 'needs_you' ? t.needs || '' : '', all: l.project_id == null };
  }
  return null;
}

// What a run cut by a gateway restart leaves as its error: the turn was interrupted, the run was
// dropped while it waited for a slot, or the restarted scheduler no longer held the run's claim.
export const CUT_RUN = /^interrupted$|cancelled while waiting for a run slot|gateway (restart|shutdown)|fire (claim )?ownership/i;
// A step done inside tasks as work comes in (each order, each release), not by a routine.
const AS_IT_COMES = /^(each|every time|as it comes|in each|per )/i;
// One step on one project.
export function cell(step, project, ctx, depth = 0) {
  const p = ctx.procs.get(step.process_id);
  const run = runOn(p, project, ctx);
  if (!run.on) return { state: 'na', note: run.reason || '' };
  if (step.sub_id && ctx.procs.get(step.sub_id) && depth < 4) {
    const sub = ctx.procs.get(step.sub_id);
    const cells = ctx.steps(sub.id).map((s) => cell(s, project, ctx, depth + 1));
    const req = cells.filter((c) => c.state !== 'na' && c.state !== 'optional' && c.state !== 'person');
    const good = req.filter((c) => isGood(c.state)).length;
    // A sub-process on a project reads as its worst problem, else waiting on the owner, else waiting on
    // somebody outside when that is all there is, else running.
    const bad = STATE_ORDER.find((k) => BAD.has(k) && cells.some((c) => c.state === k));
    let state = !cells.length ? 'gap' : bad || (cells.some((c) => c.state === 'needs') ? 'needs' : good ? (req.every((c) => !isGood(c.state) || c.state === 'waiting') ? 'waiting' : 'live') : STATE_ORDER.find((k) => cells.some((c) => c.state === k)));
    // An optional sub-process nothing does on this project is not used here, not a gap.
    if (step.requirement !== 'required' && !good && cells.every((c) => !['failing', 'paused'].includes(c.state))) state = 'optional';
    return { state, sub: { slug: sub.slug, name: sub.name }, good, of: req.length, cells };
  }
  const links = ctx.links(step.id).filter((l) => l.project_id === project.id || l.project_id == null).map((l) => linkView(l, ctx)).filter(Boolean);
  const live = links.filter((l) => l.state);
  const has = (k) => live.some((l) => l.state === k);
  let state;
  if (has('failing')) state = 'failing';
  else if (has('needs')) state = 'needs';
  else if (has('progress')) state = 'progress';
  else if (has('waiting')) state = 'waiting';
  else if (has('live')) state = 'live';
  else if (has('done')) state = 'done';
  else if (has('paused')) state = 'paused';
  else if (!isAgent(step.role) || AS_IT_COMES.test(step.cadence)) state = 'person';
  else if (step.requirement !== 'required') state = 'optional';
  else state = 'gap';
  const note = state === 'paused' ? live.find((l) => l.state === 'paused')?.note || '' : '';
  return { state, links, note };
}

function stepView(s, ctx) {
  const sub = s.sub_id ? ctx.procs.get(s.sub_id) : null;
  return {
    id: s.id,
    key: s.key,
    pos: s.pos,
    title: s.title,
    role: s.role,
    who_name: whoName(s.role),
    person: !isAgent(s.role),
    requirement: s.requirement,
    question: s.question,
    gate: !!s.gate,
    cadence: s.cadence,
    sop: s.sop,
    sub: sub ? { id: sub.id, slug: sub.slug, name: sub.name, href: processHref(sub) } : null,
  };
}

// The area a process sits in, or null. A key with no area behind it reads as an area of that name.
const areaOf = (p, ctx) => ctx.areaByKey.get(p.function) || (p.function ? { key: p.function, name: p.function, about: '', group: '', group_name: '' } : null);

// A process with every project it runs on and each step's state there. brandIds: only those brands' projects.
export function getProcess(db, idOrSlug, { brandIds = null, ctx = context(db) } = {}) {
  const row = typeof idOrSlug === 'number' ? ctx.procs.get(idOrSlug) : [...ctx.procs.values()].find((p) => p.slug === String(idOrSlug || ''));
  if (!row) return null;
  return view(row, ctx, { brandIds });
}

function view(row, ctx, { brandIds = null } = {}) {
  const rawSteps = ctx.steps(row.id);
  const steps = rawSteps.map((s) => stepView(s, ctx));
  const parent = row.parent_id ? ctx.procs.get(row.parent_id) : null;
  const projects = [];
  for (const pj of ctx.projects) {
    if (brandIds && !brandIds.includes(pj.brand_id)) continue;
    if (!runOn(row, pj, ctx).on) continue;
    const cells = rawSteps.map((s) => cell(s, pj, ctx));
    const counted = cells.filter((c) => !['na', 'optional', 'person'].includes(c.state));
    projects.push({
      id: pj.id,
      name: pj.name,
      slug: pj.slug,
      brand: pj.brand_name,
      brand_key: pj.brand_key,
      brand_slug: pj.brand_slug,
      brand_id: pj.brand_id,
      cells,
      good: counted.filter((c) => isGood(c.state)).length,
      of: counted.length,
      bad: cells.filter((c) => isBad(c.state)).length,
      needs: cells.filter((c) => c.state === 'needs').length,
      href: processHref(row, { project: pj.slug }),
    });
  }
  const counts = steps.map((_, i) => {
    const c = {};
    for (const pj of projects) c[pj.cells[i].state] = (c[pj.cells[i].state] || 0) + 1;
    return c;
  });
  const total = {};
  for (const pj of projects) for (const c of pj.cells) total[c.state] = (total[c.state] || 0) + 1;
  const subs = [...ctx.procs.values()].filter((p) => p.parent_id === row.id).sort((a, b) => a.pos - b.pos || a.name.localeCompare(b.name));
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    area: areaOf(row, ctx),
    parent: parent ? { slug: parent.slug, name: parent.name, href: processHref(parent) } : null,
    subs: subs.map((s) => ({ slug: s.slug, name: s.name, href: processHref(s) })),
    purpose: row.purpose,
    kind: row.kind,
    kind_words: KINDS[row.kind] || '',
    owner: row.owner,
    owner_name: whoName(row.owner),
    done_when: row.done_when,
    steps,
    projects,
    counts,
    total,
    gaps: projects.reduce((n, p) => n + p.bad, 0),
    projects_with_gaps: projects.filter((p) => p.bad).length,
    needs: projects.reduce((n, p) => n + p.needs, 0),
    href: processHref(row),
    chat_href: processHref(row, { chat: true }),
    updated_at: row.updated_at,
  };
}

// One project on one process: where it is, step by step, sub-processes opened out.
export function processOnProject(db, slug, projectSlug, { ctx = context(db) } = {}) {
  const row = [...ctx.procs.values()].find((p) => p.slug === slug);
  const pj = ctx.projects.find((x) => x.slug === projectSlug) || db.prepare(`${PROJECT_SQL} WHERE pj.slug = ?`).get(projectSlug);
  if (!row || !pj) return null;
  const p = view(row, ctx, { brandIds: [pj.brand_id] });
  const here = p.projects.find((x) => x.id === pj.id) || null;
  const run = runOn(row, pj, ctx);
  const open = (s, c) => ({ ...s, cell: c, sub_steps: c?.cells ? ctx.steps(s.sub.id).map((ss, i) => open(stepView(ss, ctx), c.cells[i])) : null });
  return {
    process: p,
    project: { id: pj.id, name: pj.name, slug: pj.slug, brand: pj.brand_name, brand_key: pj.brand_key },
    on: run.on,
    good: here?.good || 0,
    of: here?.of || 0,
    bad: here?.bad || 0,
    steps: here ? p.steps.map((s, i) => open(s, here.cells[i])) : [],
    href: processHref(row, { project: pj.slug }),
  };
}

export const processRow = (db, id) => db.prepare('SELECT * FROM processes WHERE id = ?').get(id) || null;

// Scheduled jobs that do no step of any process: the work in no process. One-off checks, paused
// jobs and a task's follow-up checks are told apart.
function unlinked(db, ctx) {
  const placed = new Set(db.prepare('SELECT DISTINCT type_id FROM step_links WHERE type_id IS NOT NULL').all().map((r) => r.type_id));
  // A routine's workspace: the one it is tagged with, else its project's, else none.
  const brandOf = db.prepare("SELECT tg.brand_id FROM type_tags y JOIN tags tg ON tg.id = y.tag_id WHERE y.type_id = ? AND tg.kind = 'brand' ORDER BY y.pos LIMIT 1");
  const projectBrand = db.prepare('SELECT brand_id FROM projects WHERE id = ?');
  const followOf = new Map();
  for (const w of db.prepare("SELECT w.source_id, t.ref, t.title FROM workers w JOIN tasks t ON t.id = w.task_id WHERE w.kind = 'cron_job' ORDER BY w.id").all()) followOf.set(w.source_id, { ref: w.ref, title: w.title });
  const out = [];
  for (const tt of ctx.routines.values()) {
    if (!tt.cron_job_id || placed.has(tt.id) || tt.last_status === 'removed' || tt.job_state === 'completed') continue;
    const once = isOnce(tt);
    const paused = tt.enabled === 0;
    if (once && paused) continue;
    const follow = followOf.get(tt.cron_job_id) || null;
    const kind = paused ? 'paused' : follow ? 'followup' : once ? 'once' : 'recurring';
    out.push({ id: tt.id, name: tt.name, cron_job_id: tt.cron_job_id, brand_id: brandOf.get(tt.id)?.brand_id || (tt.project_id ? projectBrand.get(tt.project_id)?.brand_id : null) || null, href: routineHref(tt), when: whenOf(tt), kind, task: follow, failed: tt.last_status === 'error', agent: tt.agent || selfAgent.id });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// The process map: the top-level processes (each with its sub-processes) laid out by area, and the
// work in no process. `areas` is the map in order: the top areas, each with its own processes and
// the areas under it; an area holding no process is left out. `loose` is the processes in no area.
// brandIds: the map of those workspaces, which is only the processes their projects run (scoped).
export function processMap(db, { brandIds = null } = {}) {
  const ctx = context(db);
  const views = new Map([...ctx.procs.values()].map((r) => [r.id, view(r, ctx, { brandIds })]));
  const top = [...ctx.procs.values()]
    .filter((r) => !r.parent_id && (!brandIds || views.get(r.id).projects.length))
    .sort((a, b) => a.pos - b.pos || a.name.localeCompare(b.name))
    .map((r) => ({ ...views.get(r.id), sub_views: views.get(r.id).subs.map((x) => views.get([...ctx.procs.values()].find((q) => q.slug === x.slug).id)) }));
  const keys = [...new Set(top.map((p) => p.area?.key).filter((k) => k && !ctx.areaByKey.has(k)))];
  const all = [...ctx.areas, ...keys.map((key) => ({ key, name: key, about: '', group: '', group_name: '' }))];
  const inArea = (a) => ({ key: a.key, name: a.name, about: a.about, processes: top.filter((p) => p.area?.key === a.key) });
  const areas = all
    .filter((a) => !a.group)
    .map((a) => ({ ...inArea(a), areas: all.filter((x) => x.group === a.key).map(inArea).filter((x) => x.processes.length) }))
    .filter((a) => a.processes.length || a.areas.length);
  const brands = db.prepare("SELECT b.id, b.name, b.key, b.sort, tg.slug FROM brands b LEFT JOIN tags tg ON tg.brand_id = b.id AND tg.kind = 'brand' ORDER BY b.sort").all();
  const seen = new Set(brands.map((b) => b.id));
  const loose = unlinked(db, ctx).map((o) => (seen.has(o.brand_id) ? o : { ...o, brand_id: null })).filter((o) => !brandIds || brandIds.includes(o.brand_id));
  const looseGroups = [...brands, { id: null, name: 'No workspace', key: '', slug: '' }].map((b) => ({ brand: b, orphans: loose.filter((o) => o.brand_id === b.id) })).filter((g) => g.orphans.length);
  return { areas, loose: top.filter((p) => !p.area), top, scoped: !!brandIds, looseGroups, all: [...views.values()], byProject: byProject(ctx, views, { brandIds }) };
}

// Who runs what: every workspace, each of its projects with the processes it runs and how
// far along each one is. Projects on no process are listed too, so nothing reads as covered by default.
function byProject(ctx, views, { brandIds = null } = {}) {
  const tops = [...ctx.procs.values()].filter((r) => !r.parent_id).map((r) => views.get(r.id)).sort((a, b) => a.name.localeCompare(b.name));
  const brands = [];
  for (const pj of ctx.projects) {
    if (brandIds && !brandIds.includes(pj.brand_id)) continue;
    let b = brands.find((x) => x.id === pj.brand_id);
    if (!b) brands.push((b = { id: pj.brand_id, name: pj.brand_name, key: pj.brand_key, projects: [], idle: [] }));
    const runs = tops
      .map((p) => ({ p, here: p.projects.find((x) => x.id === pj.id) }))
      .filter((x) => x.here)
      .map(({ p, here }) => ({ name: p.name, slug: p.slug, area: p.area?.name || '', cells: here.cells, good: here.good, of: here.of, bad: here.bad, needs: here.needs, href: here.href }));
    if (runs.length) b.projects.push({ id: pj.id, name: pj.name, slug: pj.slug, processes: runs, bad: runs.reduce((n, r) => n + r.bad, 0) });
    else if (pj.name !== 'Other') b.idle.push({ id: pj.id, name: pj.name, slug: pj.slug });
  }
  return brands.filter((b) => b.projects.length || b.idle.length);
}

// The Overview's line: how many processes, and how many have a gap somewhere.
export function processCounts(db) {
  const ctx = context(db);
  const top = [...ctx.procs.values()].filter((p) => !p.parent_id).map((r) => view(r, ctx));
  return { total: top.length, gaps: top.filter((p) => p.gaps).length };
}

// A project's processes, for its page: each with where the project stands on it.
export function projectProcesses(db, projectId) {
  const ctx = context(db);
  const pj = ctx.projects.find((x) => x.id === projectId);
  if (!pj) return [];
  const out = [];
  for (const r of [...ctx.procs.values()].filter((p) => !p.parent_id).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!runOn(r, pj, ctx).on) continue;
    const cells = ctx.steps(r.id).map((s) => cell(s, pj, ctx));
    const counted = cells.filter((c) => !['na', 'optional', 'person'].includes(c.state));
    out.push({ name: r.name, slug: r.slug, area: areaOf(r, ctx)?.name || '', cells, steps: ctx.steps(r.id).map((s) => s.title), good: counted.filter((c) => isGood(c.state)).length, of: counted.length, bad: cells.filter((c) => isBad(c.state)).length, href: processHref(r, { project: pj.slug }) });
  }
  return out;
}

// --- The assistant's tools -----------------------------------------------------------------------

export function findProcess(db, s) {
  const n = cleanText(s, 80);
  if (!n) return null;
  return db.prepare('SELECT * FROM processes WHERE slug = ? OR name = ? COLLATE NOCASE').get(slugify(n), n) || db.prepare('SELECT * FROM processes WHERE slug = ?').get(n) || null;
}

function uniqueSlug(db, base, selfId = 0) {
  const b = slugify(base) || 'process';
  let slug = b;
  for (let i = 2; db.prepare('SELECT 1 FROM processes WHERE slug = ? AND id != ?').get(slug, selfId); i++) slug = `${b}-${i}`;
  return slug;
}

function resolveRoutine(db, ref) {
  const r = String(ref || '').trim();
  if (!r) return null;
  return (db.prepare('SELECT id FROM task_types WHERE cron_job_id = ?').get(r) || db.prepare("SELECT id FROM task_types WHERE cron_job_id LIKE '%:' || ?").get(r) || db.prepare('SELECT id FROM task_types WHERE name = ? COLLATE NOCASE').get(r) || null)?.id ?? null;
}

const toolStep = (s, c = null) => ({
  key: s.key,
  title: s.title,
  who: s.who_name,
  requirement: s.requirement,
  ...(s.question ? { question: s.question } : {}),
  ...(s.gate ? { gate: true } : {}),
  ...(s.cadence ? { cadence: s.cadence } : {}),
  ...(s.sop ? { sop: s.sop } : {}),
  ...(s.sub ? { sub_process: s.sub.name } : {}),
  ...(c ? { state: STATES[c.state].label, ...(c.links?.length ? { done_by: c.links.map((l) => (l.kind === 'routine' ? `routine ${l.cron_job_id || l.name}${l.all ? ' (all projects)' : ''}` : l.kind === 'system' ? `system ${l.name}${l.all ? ' (all projects)' : ''}` : `task ${l.ref}`)) } : {}), ...(c.sub ? { sub_progress: `${c.good} of ${c.of}` } : {}), ...(c.note ? { note: c.note } : {}) } : {}),
});

// The project a tool call names, in the workspace it names (brand) when it names one. A name that
// open projects in two workspaces share is refused without the workspace, never guessed. read: any
// name that plainly means one project or workspace will do (lookup.js).
function toolProject(db, name, brand, { read = false } = {}) {
  const b = brand ? (read ? readBrand : findBrand)(db, brand) : null;
  if (brand && !b) throw new Error(`No workspace called "${brand}".`);
  if (!b) {
    const same = db.prepare("SELECT p.brand_id, b.name FROM projects p JOIN brands b ON b.id = p.brand_id WHERE p.name = ? COLLATE NOCASE AND p.status != 'finished' ORDER BY b.sort, b.id").all(cleanText(name, 200)).filter(projectInView);
    if (same.length > 1) throw new Error(`${listWords(same.map((r) => r.name))} each have a project called "${cleanText(name, 200)}". Nothing was changed: send it again with brand, the workspace you mean.`);
  }
  return findProject(db, name, b?.id || null) || (read ? lookupProject(db, name, { brandId: b?.id || null }) : null);
}

// processes_list: the process map in brief; one process in full; or one process on one project.
// A name that is no process is an answer, not a fault: agents check whether a process
// exists before making one, so it answers none, with the closest names.
const readProject = (db, s, brand) => toolProject(db, s, brand, { read: true });
const noProject = (db, s) => {
  const b = brandInstead(db, s);
  if (b) {
    const own = db.prepare("SELECT name FROM projects WHERE brand_id = ? AND status != 'finished' AND archived_at IS NULL AND name != 'Other' ORDER BY name").all(b.id).map((r) => r.name);
    return new Error(`"${s}" is the brand ${b.name}, not a project. ${own.length ? `Its projects: ${own.join(', ')}.` : 'It has no projects yet.'}`);
  }
  const near = closestNames(db.prepare("SELECT name FROM projects WHERE status != 'finished' AND name != 'Other'").all().map((r) => r.name), s);
  return new Error(`No project called "${s}".${near.length ? ` Closest names: ${near.join(', ')}.` : ''} projects_list shows them all.`);
};
const noProcess = (db, name) => {
  const closest = closestNames(db.prepare('SELECT name FROM processes ORDER BY name').all().map((r) => r.name), name, { min: 0.4 });
  return { name: String(name), found: false, processes: [], closest, note: `No process called "${name}".${closest.length ? ` Closest: ${closest.join(', ')}.` : ''} processes_list without name lists them all; make one with process_set.` };
};

export function listProcesses(db, { name, project, brand } = {}) {
  if (project && !name) {
    const pj = readProject(db, project, brand);
    if (!pj) throw noProject(db, project);
    const procs = projectProcesses(db, pj.id);
    return { project: pj.name, runs: procs.map((p) => ({ process: p.name, progress: `${p.good} of ${p.of}`, ...(p.bad ? { gaps: p.bad } : {}), url: `${names.baseUrl}${p.href}` })), ...(procs.length ? {} : { note: 'It runs no process. Put it on one with process_run(state "on") only where it really runs it.' }) };
  }
  if (name && project) {
    const p = findProcess(db, name);
    if (!p) return noProcess(db, name);
    const pj = readProject(db, project, brand);
    if (!pj) throw noProject(db, project);
    const v = processOnProject(db, p.slug, pj.slug);
    return { process: v.process.name, project: v.project.name, runs_here: v.on, progress: `${v.good} of ${v.of}`, steps: v.steps.map((s) => ({ ...toolStep(s, s.cell), ...(s.sub_steps ? { steps: s.sub_steps.map((x) => toolStep(x, x.cell)) } : {}) })), url: `${names.baseUrl}${v.href}` };
  }
  if (name) {
    const p = findProcess(db, name);
    if (!p) return noProcess(db, name);
    const v = getProcess(db, p.id);
    return {
      name: v.name,
      ...(v.area ? { area: areaPath(v.area) } : {}),
      ...(v.parent ? { part_of: v.parent.name } : {}),
      purpose: v.purpose,
      kind: v.kind,
      owner: v.owner_name,
      done_when: v.done_when,
      sub_processes: v.subs.map((s) => s.name),
      steps: v.steps.map((s) => toolStep(s)),
      projects: v.projects.map((pj) => ({ project: pj.name, brand: pj.brand, progress: `${pj.good} of ${pj.of}`, steps: Object.fromEntries(v.steps.map((s, i) => [s.key, STATES[pj.cells[i].state].label])) })),
      url: `${names.baseUrl}${v.href}`,
    };
  }
  const m = processMap(db);
  const areas = processAreas(db);
  const known = new Set(areas.map((x) => x.key));
  const brief = (p) => ({ name: p.name, kind: p.kind, runs_on: p.projects.map((pj) => `${pj.name} (${pj.brand})`), projects_with_gaps: p.projects_with_gaps, sub_processes: p.subs.map((x) => x.name) });
  const inArea = (key) => m.top.filter((p) => p.area?.key === key).map(brief);
  const inNone = m.top.filter((p) => !p.area || !known.has(p.area.key)).map(brief);
  return {
    areas: areas.map((x) => ({ area: areaPath(x), processes: inArea(x.key) })),
    ...(inNone.length ? { processes_in_no_area: inNone } : {}),
    routines_in_no_process: m.looseGroups.flatMap((g) => g.orphans.filter((o) => o.kind === 'recurring').map((o) => ({ name: o.name, cron_job_id: o.cron_job_id, ...(g.brand.id ? { brand: g.brand.name } : {}) }))),
    paused_routines_in_no_process: m.looseGroups.flatMap((g) => g.orphans.filter((o) => o.kind === 'paused').map((o) => ({ name: o.name, cron_job_id: o.cron_job_id, ...(g.brand.id ? { brand: g.brand.name } : {}) }))),
    one_off_checks_in_no_process: m.looseGroups.reduce((n, g) => n + g.orphans.filter((o) => o.kind === 'once').length, 0),
    task_follow_ups: m.looseGroups.reduce((n, g) => n + g.orphans.filter((o) => o.kind === 'followup').length, 0),
    projects_on_no_process: m.byProject.flatMap((b) => b.idle.map((p) => `${p.name} (${b.name})`)),
  };
}

// process_set: make, change or remove a standard process. steps given = the whole list in order;
// a step keeps its links while its key stays (key = given, else made from the title).
export function processSet(db, a) {
  const name = cleanText(a.name, PROCESS_TEXT.name);
  if (!name) throw new Error('name is needed: the process to make or change.');
  let row = findProcess(db, name);
  if (a.remove) {
    if (!row) throw new Error(`No process called "${name}".`);
    db.prepare('DELETE FROM processes WHERE id = ?').run(row.id);
    return { removed: row.name };
  }
  const problems = [];
  // Its area, when one is given (function is the older name for area): '' takes it out of any.
  const given = a.area !== undefined ? a.area : a.function;
  const area = given === undefined || given === null ? null : areaWords(given);
  let parent = null;
  if (a.part_of) {
    parent = findProcess(db, a.part_of);
    if (!parent) problems.push(`no process "${a.part_of}" to be part of`);
  }
  // A process is never part of itself or of one of its own sub-processes (pt1201-01): the walks up
  // the tree would never end.
  if (parent && row && ancestorIds(db, parent.id).has(row.id)) problems.push(parent.id === row.id ? `a process can't be part of itself (a loop)` : `"${row.name}" can't be part of "${parent.name}": that is one of its own sub-processes, a loop`);
  if (a.kind && !KINDS[a.kind]) problems.push(`kind must be one of ${Object.keys(KINDS).join(', ')}`);
  let steps = null;
  if (a.steps !== undefined) {
    if (!Array.isArray(a.steps)) problems.push('steps must be a list in order');
    else {
      const seen = new Set();
      steps = a.steps.map((s, i) => {
        const n = i + 1;
        const sub = s?.sub_process ? findProcess(db, s.sub_process) : null;
        if (s?.sub_process && !sub) problems.push(`step ${n}: no process "${s.sub_process}" (make the sub-process first, with part_of)`);
        // Its sub-process becomes part of this one: never this process or one above it (a loop).
        if (sub) {
          const above = ancestorIds(db, a.part_of !== undefined || !row ? parent?.id ?? null : row.parent_id);
          if (sub.id === row?.id || above.has(sub.id)) problems.push(sub.id === row?.id ? `step ${n}: a process can't be a step of itself (a loop)` : `step ${n}: "${sub.name}" is above "${name}", so it can't be its sub-process (a loop)`);
        }
        const title = cleanText(s?.title || sub?.name, PROCESS_TEXT.name);
        if (!title) problems.push(`step ${n} has no title`);
        const key = slugify(s?.key || title).slice(0, PROCESS_TEXT.key);
        if (seen.has(key)) problems.push(`step ${n}: two steps have the key "${key}"`);
        seen.add(key);
        const role = cleanText(s?.who || mainWho(), PROCESS_TEXT.role).toLowerCase();
        if (!/^[a-z][a-z' -]*$/.test(role)) problems.push(`step ${n}: who "${s.who}" is not a first name`);
        const req = s?.requirement || 'required';
        if (!REQUIREMENTS.includes(req)) problems.push(`step ${n}: requirement is one of ${REQUIREMENTS.join(', ')}`);
        if (req === 'decision' && !cleanText(s?.question, PROCESS_TEXT.question)) problems.push(`step ${n}: a decision step needs its question`);
        return { key, pos: n, title, role, requirement: req, question: cleanText(s?.question, PROCESS_TEXT.question), gate: s?.gate ? 1 : 0, cadence: cleanText(s?.cadence, PROCESS_TEXT.cadence), sop: cleanText(s?.sop, PROCESS_TEXT.sop), sub_id: sub?.id ?? null };
      });
    }
  }
  if (problems.length) throw new Error(`Nothing was saved: ${problems.join('; ')}.`);
  const t = now();
  const newArea = !!area && !findArea(db, area);
  db.transaction(() => {
    const fields = {
      function: area !== null ? (area ? ensureArea(db, area).key : '') : parent ? parent.function : row?.function ?? '',
      parent_id: a.part_of !== undefined ? parent?.id ?? null : row?.parent_id ?? null,
      purpose: a.purpose !== undefined ? cleanText(a.purpose, PROCESS_TEXT.purpose) : row?.purpose || '',
      kind: a.kind || row?.kind || 'loop',
      owner: a.owner !== undefined ? cleanText(a.owner, PROCESS_TEXT.role).toLowerCase() : row?.owner || '',
      done_when: a.done_when !== undefined ? cleanText(a.done_when, PROCESS_TEXT.done_when) : row?.done_when || '',
      pos: a.pos !== undefined ? Number(a.pos) || 0 : row?.pos || 0,
    };
    if (!row) {
      const id = db.prepare('INSERT INTO processes (slug, name, function, parent_id, purpose, kind, owner, done_when, pos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(uniqueSlug(db, name), name, fields.function, fields.parent_id, fields.purpose, fields.kind, fields.owner, fields.done_when, fields.pos, t, t).lastInsertRowid;
      row = processRow(db, Number(id));
    } else {
      const to = a.rename_to ? cleanText(a.rename_to, PROCESS_TEXT.name) : row.name;
      db.prepare('UPDATE processes SET name = ?, slug = ?, function = ?, parent_id = ?, purpose = ?, kind = ?, owner = ?, done_when = ?, pos = ?, updated_at = ? WHERE id = ?')
        .run(to, to === row.name ? row.slug : uniqueSlug(db, to, row.id), fields.function, fields.parent_id, fields.purpose, fields.kind, fields.owner, fields.done_when, fields.pos, t, row.id);
    }
    if (steps) {
      const have = new Map(db.prepare('SELECT id, key FROM process_steps WHERE process_id = ?').all(row.id).map((s) => [s.key, s.id]));
      const keep = new Set(steps.map((s) => s.key));
      for (const [k, id] of have) if (!keep.has(k)) db.prepare('DELETE FROM process_steps WHERE id = ?').run(id);
      for (const s of steps) {
        if (have.has(s.key)) db.prepare('UPDATE process_steps SET pos = ?, title = ?, role = ?, requirement = ?, question = ?, gate = ?, cadence = ?, sop = ?, sub_id = ? WHERE id = ?').run(s.pos, s.title, s.role, s.requirement, s.question, s.gate, s.cadence, s.sop, s.sub_id, have.get(s.key));
        else db.prepare('INSERT INTO process_steps (process_id, key, pos, title, role, requirement, question, gate, cadence, sop, sub_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(row.id, s.key, s.pos, s.title, s.role, s.requirement, s.question, s.gate, s.cadence, s.sop, s.sub_id);
        if (s.sub_id) db.prepare('UPDATE processes SET parent_id = ? WHERE id = ?').run(row.id, s.sub_id);
      }
    }
  })();
  const saved = listProcesses(db, { name: processRow(db, row.id).name });
  return newArea ? { ...saved, note: `${saved.area} is a new area. process_area_set renames it, puts it under another or sets its place.` } : saved;
}

// A process's steps as `key ("Title")`, with a sub-process's own steps under its name, for refusals.
function stepsWords(db, processId, depth = 0) {
  return db.prepare('SELECT s.key, s.title, s.sub_id, q.name AS sub_name FROM process_steps s LEFT JOIN processes q ON q.id = s.sub_id WHERE s.process_id = ? ORDER BY s.pos').all(processId)
    .map((x) => (x.sub_id && x.sub_name && depth < 4 ? `${x.sub_name}: ${stepsWords(db, x.sub_id, depth + 1)}` : `${x.key} ("${x.title}")`))
    .join('; ');
}

// The step a caller means. A process's own step by key, title or number; failing that, a step of
// one of its sub-processes by key or title (agents read a sub-process step's title under its
// parent, e.g. a Link building step under SEO), as long as only one sub-process has it.
function stepOf(db, process, step) {
  const p = findProcess(db, process);
  if (!p) throw new Error(`No process called "${process}".`);
  const k = cleanText(step, 80);
  const s = db.prepare('SELECT * FROM process_steps WHERE process_id = ? AND (key = ? OR title = ? COLLATE NOCASE OR pos = ?)').get(p.id, slugify(k), k, Number(k) || -1);
  if (s) return { p, s };
  const found = [];
  const walk = (pid, trail, depth) => {
    for (const sub of db.prepare('SELECT q.id, q.name FROM process_steps s JOIN processes q ON q.id = s.sub_id WHERE s.process_id = ? ORDER BY s.pos').all(pid)) {
      const path = [...trail, sub.name];
      const hit = db.prepare('SELECT * FROM process_steps WHERE process_id = ? AND (key = ? OR title = ? COLLATE NOCASE)').get(sub.id, slugify(k), k);
      if (hit) found.push({ p: processRow(db, sub.id), s: hit, path });
      if (depth < 4) walk(sub.id, path, depth + 1);
    }
  };
  walk(p.id, [], 0);
  if (found.length === 1) return found[0];
  if (found.length > 1) throw new Error(`"${step}" is a step of more than one sub-process of ${p.name}: ${found.map((f) => `${f.path.join(' > ')} > ${f.s.title}`).join(', ')}. Nothing was linked: send it again with the sub-process as process.`);
  throw new Error(`No step "${step}" in ${p.name}. Its steps are ${stepsWords(db, p.id)}. Nothing was linked: send it again with one of these steps.`);
}

// process_link: a routine or task does a step for a project (or for every project, all_projects).
export function processLink(db, a) {
  const { p, s } = stepOf(db, a.process, a.step);
  if (s.sub_id) throw new Error(`"${s.title}" is a sub-process: link to one of its own steps instead (${stepsWords(db, s.sub_id)}). Nothing was linked: send it again with one of those steps.`);
  let projectId = null;
  if (!a.all_projects) {
    const pj = a.project ? toolProject(db, a.project, a.brand) : null;
    if (!pj) throw new Error(`project is needed (or all_projects: true): ${a.project ? `no project called "${a.project}"` : 'which project this does the step for'}.`);
    const ctx = context(db);
    if (!a.remove && !runOn(p, pj, ctx).on) throw new Error(`${pj.name} doesn't run ${rootOf(p, ctx).name}. Put it on with process_run(state "on") first, only if it really runs it.`);
    projectId = pj.id;
  }
  const typeId = a.routine ? resolveRoutine(db, a.routine) : null;
  if (a.routine && !typeId) throw new Error(`No routine "${a.routine}" (give its scheduled job id or exact name).`);
  const ref = a.task ? cleanText(a.task, 20).toUpperCase() : '';
  if (ref && !getTask(db, ref)) throw noTask(ref);
  const system = a.system ? cleanText(a.system, PROCESS_TEXT.system) : '';
  const url = a.system_url ? String(a.system_url).trim() : '';
  if (url && !/^https:\/\/[^\s"'<>]+$/i.test(url)) throw new Error('system_url must be a full https:// address.');
  if (!typeId && !ref && !system) throw new Error('Give a routine, a task, or the system that does this step (an automation in another app, a plugin).');
  if ([typeId, ref, system].filter(Boolean).length > 1) throw new Error('Give one of routine, task or system per link.');
  const same = db.prepare('SELECT id FROM step_links WHERE step_id = ? AND project_id IS ? AND type_id IS ? AND task_ref = ? AND system = ?').get(s.id, projectId, typeId, ref, system);
  if (a.remove) {
    if (same) db.prepare('DELETE FROM step_links WHERE id = ?').run(same.id);
    return { removed: !!same, process: p.name, step: s.title };
  }
  if (!same) db.prepare('INSERT INTO step_links (step_id, project_id, type_id, task_ref, system, system_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(s.id, projectId, typeId, ref, system, url, now());
  else if (system && url) db.prepare('UPDATE step_links SET system_url = ? WHERE id = ?').run(url, same.id);
  return { linked: true, process: p.name, step: s.title, project: projectId ? db.prepare('SELECT name FROM projects WHERE id = ?').pluck().get(projectId) : 'every project it runs on' };
}

// process_run: put a project on a process (it runs it) or take it off. Nothing runs a process by
// default; a sub-process runs where its top process runs. Taking a project off drops its links there.
export function processRun(db, a) {
  const found = findProcess(db, a.process);
  if (!found) throw new Error(`No process called "${a.process}".`);
  const p = rootOf(found, context(db));
  const pj = toolProject(db, a.project, a.brand);
  if (!pj) throw new Error(`No project called "${a.project}".`);
  if (!['on', 'off'].includes(a.state)) throw new Error('state is on (the project runs this process) or off (it does not).');
  db.transaction(() => {
    if (a.state === 'on') db.prepare("INSERT INTO process_runs (process_id, project_id, state, reason, updated_at) VALUES (?, ?, 'on', '', ?) ON CONFLICT(process_id, project_id) DO UPDATE SET state = 'on', updated_at = excluded.updated_at").run(p.id, pj.id, now());
    else {
      db.prepare('DELETE FROM process_runs WHERE process_id = ? AND project_id = ?').run(p.id, pj.id);
      const tree = [p.id];
      for (let i = 0; i < tree.length; i++) for (const r of db.prepare('SELECT id FROM processes WHERE parent_id = ?').all(tree[i])) tree.push(r.id);
      db.prepare(`DELETE FROM step_links WHERE project_id = ? AND step_id IN (SELECT id FROM process_steps WHERE process_id IN (${tree.map(() => '?').join(',')}))`).run(pj.id, ...tree);
    }
  })();
  return { process: p.name, project: pj.name, runs_it: a.state === 'on' };
}

// The processes with gaps, worst first, for the dashboard and a workspace page (brandIds
// = only that workspace's projects counted).
export function processGaps(db, { brandIds = null } = {}) {
  const ctx = context(db);
  return [...ctx.procs.values()]
    .filter((p) => !p.parent_id)
    .map((r) => view(r, ctx, { brandIds }))
    .filter((p) => p.projects.length && p.gaps)
    .sort((a, b) => b.gaps - a.gaps || a.name.localeCompare(b.name))
    .map((p) => ({ name: p.name, slug: p.slug, gaps: p.gaps, projects: p.projects.length, with_gaps: p.projects_with_gaps, href: processHref(p) }));
}

// The processes running on some projects, for staff to read: each step's title, who does it and where it
// stands. No how-to, links or reasons. A step whose only work is a task or routine this person can't see
// reads as if nothing were linked, but never as a gap, which would be wrong to tell them.
export function staffProcesses(db, { projectIds, seesTask, seesRoutine }) {
  const all = context(db);
  const hidden = new Set();
  const ctx = {
    ...all,
    links: (sid) => all.links(sid).filter((l) => {
      const ok = l.type_id ? seesRoutine(l.type_id) : l.task_ref ? seesTask(l.task_ref) : true;
      if (!ok) hidden.add(sid);
      return ok;
    }),
  };
  return [...ctx.procs.values()]
    .filter((p) => !p.parent_id)
    .map((r) => view(r, ctx, {}))
    .map((p) => ({
      name: p.name,
      projects: p.projects.filter((x) => projectIds.has(x.id)).map((x) => ({
        name: x.name === 'Other' ? '' : x.name,
        workspace: x.brand,
        steps: p.steps.map((s, i) => ({ title: s.title, who: s.who_name, state: x.cells[i].state === 'gap' && hidden.has(s.id) ? 'person' : x.cells[i].state })).filter((s) => s.state !== 'na'),
      })),
    }))
    .filter((p) => p.projects.length)
    .sort((a, b) => a.name.localeCompare(b.name));
}

// Projects: what each workspace is doing or responsible for. A project is ongoing (a client's
// monthly work, a site's SEO) or time-bound (an event, a range launch). Every task and routine
// belongs to one project; the assistant files them, writes each project's one-line state and
// keeps its dates. Projects replaced the reference tags (one way to group, not two); brands and
// types of work stay tags.
import { projectCard } from './cards.js';
import { viewer } from './viewer.js';
import { notTest } from './testview.js';
import { atWorkSql, brandAliases, brandTag, cleanTagName, defaultBrand, findBrand, findTag, getMeta, mineSql, nameKey, setMeta, slugify } from './db.js';
import { GROUP, listStrategies, unknownBrand } from './strategy.js';
import { isGroupWord, nameList as namesFrom, plainBrand, projectAliases, readBrand, recordedTag } from './lookup.js';
import { appClock, formatter, localeDate } from './clock.js';
import { inView } from './projectscope.js';

export const PROJECT_STATUSES = ['open', 'review', 'finished'];
export const OTHER = 'Other'; // each brand's catch-all for one-off tasks
const now = () => Date.now();
const hasColumn = (db, table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name);

// Created after the old one-time migration (db.js migrateProjects), which drops any table
// called projects that it finds next to old project_id columns.
export const PROJECTS_SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL REFERENCES brands(id),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  ongoing INTEGER NOT NULL DEFAULT 1,
  ends_on TEXT,
  purpose TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  result TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE TABLE IF NOT EXISTS task_projects (
  task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS task_projects_project ON task_projects(project_id);
CREATE TABLE IF NOT EXISTS type_projects (
  type_id INTEGER PRIMARY KEY REFERENCES task_types(id) ON DELETE CASCADE,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS type_projects_project ON type_projects(project_id);
CREATE TABLE IF NOT EXISTS project_dates (
  id INTEGER PRIMARY KEY,
  project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  on_date TEXT NOT NULL,
  at_time TEXT,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS project_dates_project ON project_dates(project_id, on_date);
`;

export function setupProjects(db) {
  db.exec(PROJECTS_SCHEMA);
  // A project's other names (the sites, companies or clients it covers): JSON list, set with
  // project_set aliases, read wherever a project or brand is looked up by name (lookup.js).
  if (!hasColumn(db, 'projects', 'state_at')) db.exec('ALTER TABLE projects ADD COLUMN state_at INTEGER'); // when the state line was last written; not known for older ones
  if (!hasColumn(db, 'projects', 'aliases')) db.exec("ALTER TABLE projects ADD COLUMN aliases TEXT NOT NULL DEFAULT '[]'");
  refsToProjects(db);
}

// --- Finding and making projects ----------------------------------------------------------

// What a project's words are kept to (each tool field says so).
export const PROJECT_TEXT = { name: 60, alias: 80, purpose: 400, state: 160, result: 1000, date: 120 };
const cleanName = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, PROJECT_TEXT.name).trim();

function uniqueSlug(db, base, selfId = 0) {
  const b = slugify(base) || 'project';
  let slug = b;
  for (let i = 2; db.prepare('SELECT 1 FROM projects WHERE slug = ? AND id != ?').get(slug, selfId); i++) slug = `${b}-${i}`;
  return slug;
}

// A project by slug, or by name (within a brand when one is given; a name shared by two
// brands needs the brand).
export function findProject(db, s, brandId = null) {
  const n = cleanName(s);
  if (!n) return null;
  const bySlug = db.prepare('SELECT * FROM projects WHERE slug = ?').get(slugify(n)) || db.prepare('SELECT * FROM projects WHERE slug = ?').get(n);
  if (bySlug && (!brandId || bySlug.brand_id === brandId)) return bySlug;
  const rows = db.prepare('SELECT * FROM projects WHERE name = ? COLLATE NOCASE').all(n);
  if (brandId) return rows.find((r) => r.brand_id === brandId) || null;
  return rows.length === 1 ? rows[0] : rows.find((r) => r.status !== 'finished') || rows[0] || null;
}

export function ensureProject(db, name, brandId) {
  const n = cleanName(name);
  if (!n) throw new Error('A project needs a name.');
  const found = findProject(db, n, brandId);
  if (found) return found;
  const brand = db.prepare('SELECT * FROM brands WHERE id = ?').get(brandId);
  const isOther = n.toLowerCase() === OTHER.toLowerCase();
  const info = db
    .prepare('INSERT INTO projects (brand_id, name, slug, ongoing, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)')
    .run(brandId, isOther ? OTHER : n, uniqueSlug(db, isOther ? `${brand?.name || 'brand'} other` : n), now(), now());
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(info.lastInsertRowid);
}

export const otherProject = (db, brandId) => ensureProject(db, OTHER, brandId);

const LINK = { task: ['task_projects', 'task_id'], type: ['type_projects', 'type_id'] };

export function projectOf(db, which, id) {
  const [table, col] = LINK[which];
  return db.prepare(`SELECT p.* FROM ${table} x JOIN projects p ON p.id = x.project_id WHERE x.${col} = ?`).get(id) || null;
}

export function fileInto(db, which, id, project) {
  const [table, col] = LINK[which];
  db.prepare(`INSERT INTO ${table} (${col}, project_id) VALUES (?, ?) ON CONFLICT(${col}) DO UPDATE SET project_id = excluded.project_id`).run(id, project.id);
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now(), project.id);
  // A task in another workspace's project is that workspace's work too: without its tag the project would
  // say it needs the owner while the workspace says nothing does.
  if (which === 'task' && project.brand_id) {
    db.prepare(`INSERT OR IGNORE INTO task_tags (task_id, tag_id, pos)
      SELECT ?, tg.id, (SELECT COALESCE(MAX(pos), -1) + 1 FROM task_tags WHERE task_id = ?) FROM tags tg WHERE tg.kind = 'brand' AND tg.brand_id = ?`).run(id, id, project.brand_id);
  }
}

// The home brand of a routine: its first brand tag (defaultBrand when it has none).
function typeBrandId(db, typeId) {
  return (
    db.prepare("SELECT tg.brand_id FROM type_tags x JOIN tags tg ON tg.id = x.tag_id WHERE x.type_id = ? AND tg.kind = 'brand' ORDER BY x.pos LIMIT 1").get(typeId)?.brand_id ||
    defaultBrand(db)?.id
  );
}

// A project named in a call: an existing one (any brand the call may see) or a new one under brandId.
export function resolveProject(db, name, brandId) {
  const n = cleanName(name);
  if (!n) return null;
  return findProject(db, n, brandId) || inView(findProject(db, n)) || ensureProject(db, n, brandId);
}

// Names in a tags list that are not brands or types of work name a project (agents still
// pass clients, events and sites as tags). Returns { tags, project }. A brand's recorded names are
// the brand; its address or company name is refused, never made into a project of that name.
export function splitTagNames(db, names) {
  const tags = [];
  let project = null;
  for (const raw of names || []) {
    const n = cleanTagName(raw);
    if (!n) continue;
    const own = findTag(db, n);
    const isProject = !own && inView(findProject(db, n));
    const t = own || (isProject ? null : recordedTag(db, n));
    if (t && t.kind !== 'ref') {
      tags.push(t.name);
      continue;
    }
    const b = t || isProject ? null : plainBrand(db, n);
    if (b) throw new Error(`"${n}" means the brand ${b.name}, so no project of that name was made. Nothing was saved: use "${b.name}" in the tags, and project for a project in it (projects_list).`);
    if (!project) project = n;
  }
  return { tags, project };
}

// --- The one-time move from reference tags to projects ---------------------------------------
// Each reference tag becomes a project under the brand most of its tasks have; every task and
// routine with a reference is filed into one (the most used of its references), the rest into
// their brand's Other. The reference tags then go.
function refsToProjects(db) {
  if (getMeta(db, 'refs_to_projects')) return false;
  db.transaction(() => {
    const refs = db
      .prepare(`SELECT tg.*, (SELECT COUNT(*) FROM task_tags x WHERE x.tag_id = tg.id) + (SELECT COUNT(*) FROM type_tags y WHERE y.tag_id = tg.id) AS uses FROM tags tg WHERE tg.kind = 'ref' ORDER BY uses DESC, tg.name COLLATE NOCASE`)
      .all();
    const projectOfTag = new Map();
    for (const r of refs) {
      const brandId =
        db.prepare('SELECT t.brand_id, COUNT(*) AS n FROM task_tags x JOIN tasks t ON t.id = x.task_id WHERE x.tag_id = ? GROUP BY t.brand_id ORDER BY n DESC LIMIT 1').get(r.id)?.brand_id ||
        db.prepare('SELECT y.type_id FROM type_tags y WHERE y.tag_id = ? LIMIT 1').get(r.id)?.type_id && typeBrandId(db, db.prepare('SELECT y.type_id FROM type_tags y WHERE y.tag_id = ? LIMIT 1').get(r.id).type_id);
      if (!brandId) continue;
      projectOfTag.set(r.id, ensureProject(db, r.name, brandId));
    }
    const pick = (tagIds) => tagIds.map((id) => projectOfTag.get(id)).find(Boolean) || null; // refs come most used first
    const order = new Map(refs.map((r, i) => [r.id, i]));
    for (const t of db.prepare('SELECT id, brand_id FROM tasks').all()) {
      const ids = db.prepare("SELECT x.tag_id FROM task_tags x JOIN tags tg ON tg.id = x.tag_id WHERE x.task_id = ? AND tg.kind = 'ref'").all(t.id).map((r) => r.tag_id).sort((a, b) => order.get(a) - order.get(b));
      fileInto(db, 'task', t.id, pick(ids) || otherProject(db, t.brand_id));
    }
    for (const tt of db.prepare('SELECT id FROM task_types').all()) {
      const ids = db.prepare("SELECT y.tag_id FROM type_tags y JOIN tags tg ON tg.id = y.tag_id WHERE y.type_id = ? AND tg.kind = 'ref'").all(tt.id).map((r) => r.tag_id).sort((a, b) => order.get(a) - order.get(b));
      fileInto(db, 'type', tt.id, pick(ids) || otherProject(db, typeBrandId(db, tt.id)));
    }
    db.prepare("DELETE FROM tags WHERE kind = 'ref'").run();
    setMeta(db, 'refs_to_projects', new Date().toISOString());
  })();
  return true;
}

// New tasks and routines with no project go to their brand's Other.
export function fileTask(db, taskId, brandId, projectName) {
  fileInto(db, 'task', taskId, projectName ? resolveProject(db, projectName, brandId) : otherProject(db, brandId));
}
export function fileType(db, typeId, projectName) {
  const brandId = typeBrandId(db, typeId);
  if (projectName) return fileInto(db, 'type', typeId, resolveProject(db, projectName, brandId));
  if (!projectOf(db, 'type', typeId)) fileInto(db, 'type', typeId, otherProject(db, brandId));
}

// --- Dates --------------------------------------------------------------------------------------
export const ukToday = (ms = now()) => localeDate(ms, 'en-CA', { timeZone: appClock.zone });
const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || '')) && !Number.isNaN(Date.parse(`${s}T12:00:00Z`));
const isTime = (s) => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(s || ''));

// UK wall time to epoch ms (handles BST/GMT).
export function ukMs(date, time = '00:00') {
  const guess = Date.parse(`${date}T${time}:00Z`);
  const parts = Object.fromEntries(formatter('en-GB', { timeZone: appClock.zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(guess).map((p) => [p.type, p.value]));
  const shown = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:00Z`);
  return guess - (shown - guess);
}

export function projectDate(db, { project, brand, date, time, label, remove = false }) {
  const b = brand ? findBrand(db, brand) : null;
  if (brand && !b) throw unknownBrand(db, brand);
  const p = findProject(db, project, b?.id || null);
  if (!p) throw new Error(`No project "${project}". projects_list shows them.`);
  if (!isDate(date)) throw new Error(`date must be YYYY-MM-DD (${appClock.label} date), not "${date}".`);
  if (time && !isTime(time)) throw new Error(`time must be HH:MM (${appClock.label} time), not "${time}".`);
  const l = String(label || '').replace(/\s+/g, ' ').trim().slice(0, PROJECT_TEXT.date);
  if (remove) {
    const n = db.prepare('DELETE FROM project_dates WHERE project_id = ? AND on_date = ? AND (? = \'\' OR label = ? COLLATE NOCASE)').run(p.id, date, l, l).changes;
    return { project: p.name, removed: n };
  }
  if (!l) throw new Error('label is required: what happens on that date, e.g. "Show opens".');
  const same = db.prepare('SELECT id FROM project_dates WHERE project_id = ? AND on_date = ? AND label = ? COLLATE NOCASE').get(p.id, date, l);
  if (same) db.prepare('UPDATE project_dates SET at_time = ? WHERE id = ?').run(time || null, same.id);
  else db.prepare('INSERT INTO project_dates (project_id, on_date, at_time, label, created_at) VALUES (?, ?, ?, ?, ?)').run(p.id, date, time || null, l, now());
  db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now(), p.id);
  return { project: p.name, date, ...(time ? { time } : {}), label: l };
}

// A routine runs on a date (not on a repeat): "once at …", or a cron with a fixed day and month.
export function isDatedSchedule(s) {
  const v = String(s || '').trim();
  if (/^once\b/i.test(v)) return true;
  const f = v.split(/\s+/);
  return f.length === 5 && /^\d+$/.test(f[2]) && /^\d+$/.test(f[3]);
}

// --- Changing a project -----------------------------------------------------------------------

// A project's other names as sent, checked: each one names this project only, never a brand or
// another project (a name two things answer to would be read as neither).
function checkAliases(db, p, aliases) {
  const list = [];
  for (const a of namesFrom(aliases).map((x) => String(x).replace(/\s+/g, ' ').trim().slice(0, PROJECT_TEXT.alias))) {
    if (!nameKey(a) || nameKey(a) === nameKey(p.name) || list.some((x) => nameKey(x) === nameKey(a))) continue;
    list.push(a);
  }
  for (const a of list) {
    const brand = findBrand(db, a) || db.prepare('SELECT * FROM brands').all().find((b) => [b.name, b.key, ...brandAliases(b)].some((n) => nameKey(n) === nameKey(a)));
    if (brand) throw new Error(`Nothing in this update was applied: "${a}" is the brand ${brand.name}'s name, and a brand is read by its own names. Take it out of aliases. Send it again changed, not the same text.`);
    const other = db
      .prepare('SELECT * FROM projects WHERE id != ?')
      .all(p.id)
      .find((r) => r.slug === slugify(a) || [r.name, ...projectAliases(r)].some((n) => nameKey(n) === nameKey(a)));
    if (other) throw new Error(`Nothing in this update was applied: "${a}" already names the project "${other.name}". A name goes on one project only: take it out of aliases, or merge the two (merge_into). Send it again changed, not the same text.`);
  }
  return list;
}

export function projectSet(db, { name, brand, rename_to, merge_into, ongoing, ends_on, purpose, state, status, result, aliases }) {
  return db.transaction(() => {
    const b = brand ? findBrand(db, brand) : null;
    if (brand && !b) throw unknownBrand(db, brand);
    // By name in this brand; else (not for Other, which every brand has) the one of that name
    // anywhere, which brand then moves.
    const isOther = cleanName(name).toLowerCase() === OTHER.toLowerCase();
    let p = findProject(db, name, b?.id || null) || (b && isOther ? null : findProject(db, name));
    let created = false;
    if (!p) {
      if (merge_into || rename_to) throw new Error(`No project "${name}". projects_list shows them.`);
      if (!b) throw new Error(`brand is needed to make a new project ("${name}").`);
      p = ensureProject(db, name, b.id);
      created = true;
    }
    if (merge_into) {
      const target = findProject(db, merge_into, b?.id || p.brand_id) || findProject(db, merge_into);
      if (!target) throw new Error(`No project "${merge_into}" to merge into.`);
      if (target.id === p.id) throw new Error('A project cannot be merged into itself.');
      for (const [table] of Object.values(LINK)) db.prepare(`UPDATE ${table} SET project_id = ? WHERE project_id = ?`).run(target.id, p.id);
      // Its names stay findable: its name and other names become the target's other names.
      const kept = [...projectAliases(target)];
      for (const n of [p.name, ...projectAliases(p)]) if (nameKey(n) !== nameKey(target.name) && !kept.some((k) => nameKey(k) === nameKey(n)) && p.name !== OTHER) kept.push(n);
      db.prepare('UPDATE projects SET aliases = ? WHERE id = ?').run(JSON.stringify(kept), target.id);
      db.prepare('UPDATE project_dates SET project_id = ? WHERE project_id = ?').run(target.id, p.id);
      // What its processes knew: links move; a process switched on or off keeps the target's own setting.
      db.prepare('UPDATE step_links SET project_id = ? WHERE project_id = ?').run(target.id, p.id);
      db.prepare('UPDATE OR IGNORE process_runs SET project_id = ? WHERE project_id = ?').run(target.id, p.id);
      db.prepare('DELETE FROM projects WHERE id = ?').run(p.id);
      db.prepare('UPDATE projects SET updated_at = ? WHERE id = ?').run(now(), target.id);
      return { ...projectInfo(db, target.id), merged: p.name };
    }
    const set = {};
    if (b && b.id !== p.brand_id && !created) set.brand_id = b.id;
    if (rename_to != null) {
      const n = cleanName(rename_to);
      if (!n) throw new Error('rename_to is empty.');
      const other = findProject(db, n, set.brand_id || p.brand_id);
      if (other && other.id !== p.id) throw new Error(`There is already a project "${other.name}". To combine them, use merge_into.`);
      set.name = n;
      set.slug = uniqueSlug(db, n, p.id);
    }
    if (ongoing != null) set.ongoing = ongoing ? 1 : 0;
    if (ends_on !== undefined) {
      if (ends_on && !isDate(ends_on)) throw new Error(`ends_on must be YYYY-MM-DD, not "${ends_on}".`);
      set.ends_on = ends_on || null;
      if (ends_on && ongoing == null) set.ongoing = 0;
    }
    if (purpose != null) set.purpose = String(purpose).trim().slice(0, PROJECT_TEXT.purpose);
    if (state != null) set.state = String(state).replace(/\s+/g, ' ').trim().slice(0, PROJECT_TEXT.state);
    if (set.state != null) set.state_at = now();
    if (status != null) {
      const s = String(status).trim().toLowerCase();
      if (s === 'finished' || s === 'done') throw new Error('Only the owner finishes a project: send it for review (status "review" with result), and they approve it.');
      if (!['open', 'review'].includes(s)) throw new Error('status is "open" or "review".');
      if (s === 'review' && !String(result ?? p.result ?? '').trim()) throw new Error('A project sent for review needs result: what was achieved, in plain words.');
      set.status = s;
      if (s === 'open') set.finished_at = null;
    }
    if (result != null) set.result = String(result).trim().slice(0, PROJECT_TEXT.result);
    if (aliases != null) set.aliases = JSON.stringify(checkAliases(db, { ...p, name: set.name || p.name }, aliases));
    const keys = Object.keys(set);
    if (keys.length) db.prepare(`UPDATE projects SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = ? WHERE id = ?`).run(...keys.map((k) => set[k]), now(), p.id);
    return { ...projectInfo(db, p.id), ...(created ? { created: true } : {}), ...(set.status === 'review' && p.status !== 'review' ? { sent_for_review: true } : {}) };
  })();
}

// The owner's answers on a project ready for review.
// card: what the page showed (cards.js). An approval of an older result, or after someone pressed Not finished, counts for nothing.
export function approveProject(db, id, card = null) {
  const p = db.prepare('SELECT status, result FROM projects WHERE id = ?').get(id);
  if (p?.status !== 'review' || (card && card !== projectCard(p))) return;
  db.prepare("UPDATE projects SET status = 'finished', finished_at = ?, updated_at = ? WHERE id = ?").run(now(), now(), id);
}
export function reopenProject(db, id) {
  db.prepare("UPDATE projects SET status = 'open', finished_at = NULL, updated_at = ? WHERE id = ?").run(now(), id);
}

// --- Reading -------------------------------------------------------------------------------
const OPEN = "('needs_you', 'review', 'working', 'waiting')";
const SNOOZED = "((t.status IN ('needs_you', 'review') AND COALESCE(t.snoozed_until, 0) > ?) OR COALESCE(t.paused_at, 0) > 0)";

// Open tasks, and how many of them need the owner, for every project that has any: id -> { open, needs }. One
// reading of the open tasks, whatever number of projects is asked about. Asked project by project it read every
// task each one ever had, and worked out which cards stand aside (atWorkSql) once more for each of them.
function openCounts(db, { at = now(), mine = { sql: '', args: [] } } = {}) {
  const rows = db.prepare(`SELECT x.project_id AS id, SUM(NOT ${SNOOZED}) AS open, SUM(t.status IN ('needs_you', 'review') AND NOT ${SNOOZED} AND NOT ${atWorkSql(db)}${mine.sql}) AS needs FROM tasks t JOIN task_projects x ON x.task_id = t.id WHERE t.status IN ${OPEN} AND ${notTest()} GROUP BY x.project_id`).all(at, at, ...mine.args);
  return new Map(rows.map((r) => [r.id, { open: r.open || 0, needs: r.needs || 0 }]));
}

// counts: openCounts, which a list of projects reads once for all of them.
export function projectInfo(db, id, counts = openCounts(db)) {
  const p = db.prepare('SELECT p.*, b.name AS brand_name, b.key AS brand_key FROM projects p JOIN brands b ON b.id = p.brand_id WHERE p.id = ?').get(id);
  if (!p) return null;
  const routines = db.prepare('SELECT COUNT(*) AS n FROM type_projects y JOIN task_types tt ON tt.id = y.type_id WHERE y.project_id = ? AND tt.enabled = 1').get(id).n;
  const dates = db.prepare('SELECT on_date AS date, at_time AS time, label FROM project_dates WHERE project_id = ? AND on_date >= ? ORDER BY on_date, COALESCE(at_time, \'\')').all(id, ukToday());
  return {
    name: p.name,
    slug: p.slug,
    brand: p.brand_name,
    kind: p.ongoing ? 'ongoing' : 'time-bound',
    ...(p.ends_on ? { ends_on: p.ends_on } : {}),
    ...(projectAliases(p).length ? { aliases: projectAliases(p) } : {}),
    purpose: p.purpose,
    state: p.state,
    status: p.status,
    ...(p.result ? { result: p.result } : {}),
    open_tasks: counts.get(id)?.open || 0,
    needs_owner: counts.get(id)?.needs || 0,
    routines,
    dates,
  };
}

// brand "group" (or "all") is every workspace, the same word strategy_get takes.
export function listProjects(db, { brand, include_finished = false } = {}) {
  if (isGroupWord(brand)) brand = null;
  const b = brand ? readBrand(db, brand) : null;
  if (brand && !b) throw unknownBrand(db, brand);
  const counts = openCounts(db);
  return db
    .prepare(`SELECT p.id FROM projects p JOIN brands b ON b.id = p.brand_id WHERE (? IS NULL OR p.brand_id = ?) AND (? OR p.status != 'finished') AND p.archived_at IS NULL AND b.archived_at IS NULL ORDER BY b.sort, p.name = '${OTHER}', p.name COLLATE NOCASE`)
    .all(b?.id ?? null, b?.id ?? null, include_finished ? 1 : 0)
    .map((r) => projectInfo(db, r.id, counts));
}

// What the Overview and a project page show. nowMs fixes "now" for tests.
// coming: dated items soonest first: the project's own dates and routines that run on a date.
// line = the run line (slots.queue()): a routine run or a Done/Review task waiting in it is an open
// task of its project like any other, so the project's count matches what it lists.
export function overview(db, { nowMs = now(), line = [] } = {}) {
  const today = ukToday(nowMs);
  const projects = db.prepare('SELECT p.*, b.name AS brand_name, b.key AS brand_key, b.sort AS brand_sort, tg.slug AS brand_slug FROM projects p JOIN brands b ON b.id = p.brand_id LEFT JOIN tags tg ON tg.brand_id = b.id WHERE p.archived_at IS NULL AND b.archived_at IS NULL').all();
  const byId = new Map(projects.map((p) => [p.id, { ...p, open: 0, needs: 0, routines: 0, coming: [] }]));
  const mine = mineSql(db, viewer()); // "needs you" is what waits on the person looking, as on the Tasks tabs
  for (const [id, c] of openCounts(db, { at: nowMs, mine })) if (byId.has(id)) Object.assign(byId.get(id), c);
  const typeProject = db.prepare('SELECT project_id FROM type_projects WHERE type_id = ? LIMIT 1');
  const closedTaskProject = db.prepare(`SELECT x.project_id FROM task_projects x JOIN tasks t ON t.id = x.task_id WHERE x.task_id = ? AND t.status NOT IN ${OPEN} AND t.status != 'chat' LIMIT 1`);
  for (const w of line) {
    const pid = w.routine ? (w.routine.typeId != null ? typeProject.get(w.routine.typeId)?.project_id : null) : Number.isFinite(w.taskId) ? closedTaskProject.get(w.taskId)?.project_id : null;
    const p = pid != null && byId.get(pid);
    if (p) p.open += 1;
  }
  const coming = [];
  for (const d of db.prepare('SELECT * FROM project_dates WHERE on_date >= ? ORDER BY on_date, COALESCE(at_time, \'\')').all(today)) {
    const p = byId.get(d.project_id);
    if (!p || p.status === 'finished') continue;
    const item = { kind: 'date', date: d.on_date, time: d.at_time, at: ukMs(d.on_date, d.at_time || '00:00'), label: d.label, project: p };
    p.coming.push(item);
    coming.push(item);
  }
  for (const tt of db.prepare('SELECT tt.*, y.project_id FROM task_types tt JOIN type_projects y ON y.type_id = tt.id WHERE tt.enabled = 1 AND COALESCE(tt.last_status, \'\') != \'removed\'').all()) {
    const p = byId.get(tt.project_id);
    if (!p) continue;
    p.routines++;
    const next = Date.parse(tt.next_run_at || '');
    if (!next || !isDatedSchedule(tt.schedule) || p.status === 'finished') continue;
    const item = { kind: 'routine', at: next, date: ukToday(next), label: tt.name, typeId: tt.id, typeCode: tt.link_code, project: p };
    p.coming.push(item);
    coming.push(item);
  }
  const byTime = (a, b) => a.at - b.at || a.label.localeCompare(b.label);
  coming.sort(byTime);
  for (const p of byId.values()) p.coming.sort(byTime);
  const list = [...byId.values()];
  const live = list.filter((p) => p.status !== 'finished');
  // Brands in their order; in each, what needs the owner first, then the soonest next date,
  // then A to Z; Other last. Other shows only while it holds open work.
  const brands = [];
  for (const p of live.sort((a, b) => a.brand_sort - b.brand_sort || (a.name === OTHER) - (b.name === OTHER) || (b.needs > 0) - (a.needs > 0) || (a.coming[0]?.at ?? Infinity) - (b.coming[0]?.at ?? Infinity) || a.name.localeCompare(b.name))) {
    if (p.name === OTHER && !p.open && !p.coming.length) continue;
    let g = brands[brands.length - 1];
    if (!g || g.id !== p.brand_id) brands.push((g = { id: p.brand_id, name: p.brand_name, key: p.brand_key, slug: p.brand_slug, projects: [] }));
    g.projects.push(p);
  }
  // The owner's standing strategy: the group's, and each brand's (shown even when the brand has
  // no live project yet, so a strategy always has its place).
  const strategies = listStrategies(db);
  const group = strategies.find((s) => s.brand_id === GROUP) || null;
  for (const s of strategies) {
    if (s.brand_id === GROUP) continue;
    let g = brands.find((x) => x.id === s.brand_id);
    if (!g) {
      const b = db.prepare('SELECT b.*, tg.slug AS tag_slug FROM brands b LEFT JOIN tags tg ON tg.brand_id = b.id WHERE b.id = ?').get(s.brand_id);
      if (!b) continue;
      g = { id: b.id, name: b.name, key: b.key, slug: b.tag_slug, sort: b.sort, projects: [] };
      const at = brands.findIndex((x) => (db.prepare('SELECT sort FROM brands WHERE id = ?').get(x.id)?.sort ?? 0) > b.sort);
      brands.splice(at < 0 ? brands.length : at, 0, g);
    }
    g.strategy = s;
  }
  return {
    coming,
    brands,
    strategy: group,
    strategies,
    review: live.filter((p) => p.status === 'review').sort((a, b) => b.updated_at - a.updated_at),
    finished: list.filter((p) => p.status === 'finished').sort((a, b) => (b.finished_at || 0) - (a.finished_at || 0)),
    byId,
  };
}

export const projectReviewCount = (db) => db.prepare("SELECT COUNT(*) AS n FROM projects WHERE status = 'review'").get().n;

export function getProjectBySlug(db, slug) {
  const read = (where, v) => db.prepare(`SELECT p.*, b.name AS brand_name, b.key AS brand_key, tg.slug AS brand_slug FROM projects p JOIN brands b ON b.id = p.brand_id LEFT JOIN tags tg ON tg.brand_id = b.id WHERE ${where}`).get(v) || null;
  const s = String(slug || '');
  const found = read('p.slug = ?', s);
  if (found || !s) return found;
  // An old name, so a link from before a rename still opens it.
  const was = db.prepare("SELECT id, aliases FROM projects WHERE aliases != '[]'").all().find((p) => projectAliases(p).some((a) => slugify(a) === s));
  return was ? read('p.id = ?', was.id) : null;
}

// Each brand's tag (for links back to the brand's tasks).
export const brandTagOf = (db, brandId) => brandTag(db, brandId);

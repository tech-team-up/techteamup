import { appClock } from './clock.js';
// Goals and the scorecard: each workspace's strategy, top down, the way Dr Tamer Shahin,
// EOS and OKRs lay it out. Values, vision and the strategy itself (its few choices) are words on the
// strategy row (src/strategy.js). The goals sit under them: 3 years, then 1 year, then this quarter,
// each measurable and dated, each quarter goal part of a year goal and each year goal part of a
// 3-year one. The scorecard is the few numbers checked weekly that lead to the goals.
//
// Every task and routine serves one goal of its workspace (or the group's), or keeps things running:
// tasks.goal_id / task_types.goal_id hold the goal's id, 0 for "Keeping things running" and NULL for
// not linked yet. So the workspace page can show the work behind each goal, and the monthly check
// what serves no goal and which goals have no work behind them.
const now = () => Date.now();
export const UPKEEP = 0;
export const UPKEEP_LABEL = 'Keeping things running';
export const HORIZONS = ['3y', '1y', 'quarter'];
export const HORIZON_LABELS = { '3y': '3 years', '1y': 'This year', quarter: 'This quarter' };
export const GOAL_STATUSES = ['active', 'met', 'missed', 'dropped'];

export const GOALS_SCHEMA = `
CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_id INTEGER NOT NULL,
  horizon TEXT NOT NULL,
  title TEXT NOT NULL,
  measure TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT '',
  baseline REAL,
  baseline_source TEXT NOT NULL DEFAULT '',
  target REAL,
  current REAL,
  current_at INTEGER,
  source TEXT NOT NULL DEFAULT '',
  due_on TEXT,
  parent_id INTEGER REFERENCES goals(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'active',
  basis TEXT NOT NULL DEFAULT '',
  pos INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS goals_brand ON goals(brand_id, horizon, pos);
CREATE TABLE IF NOT EXISTS scorecard (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  brand_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  target REAL,
  current REAL,
  as_of TEXT,
  source TEXT NOT NULL DEFAULT '',
  goal_id INTEGER REFERENCES goals(id) ON DELETE SET NULL,
  pos INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS scorecard_brand ON scorecard(brand_id, pos);
`;

const hasColumn = (db, table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name);
export function setupGoals(db) {
  db.exec(GOALS_SCHEMA);
  for (const t of ['tasks', 'task_types']) if (!hasColumn(db, t, 'goal_id')) db.exec(`ALTER TABLE ${t} ADD COLUMN goal_id INTEGER`);
  // The work behind each goal is counted, and the work serving no goal listed, on every page and run
  // that shows a strategy: each read only its own rows (no full scans of tasks).
  db.exec(`CREATE INDEX IF NOT EXISTS tasks_goal ON tasks(goal_id) WHERE goal_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS tasks_goal_open ON tasks(goal_id) WHERE goal_id IS NOT NULL AND status NOT IN ('done', 'chat');
CREATE INDEX IF NOT EXISTS tasks_unlinked ON tasks(brand_id) WHERE goal_id IS NULL AND status NOT IN ('done', 'chat');`);
}

const num = (v, what) => {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  const n = Number(String(v).replace(/[,£$%\s]/g, ''));
  if (!Number.isFinite(n)) throw new Error(`${what} must be a number (got "${v}"). Nothing was saved.`);
  return n;
};
const day = (v, what) => {
  if (v === undefined) return undefined;
  if (v === null || v === '') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v))) throw new Error(`${what} must be a date like 2027-03-31 (got "${v}"). Nothing was saved.`);
  return String(v);
};

// The longest each text of a goal or scorecard number may be (pt1201-03). Goals go into every run's
// instructions in their workspace and on every page that shows its plan, so a tool call can't make
// them any size: a short line each, like a process step's text.
export const GOAL_TEXT_MAX = { title: 200, measure: 300, unit: 20, baseline_source: 300, source: 300, basis: 600, name: 120 };
// Only a text the call gives is checked, so a goal saved before the limit still takes a new figure.
const text = (a, have, k) => {
  if (a[k] == null) return k === 'title' || k === 'name' ? String(have?.[k] ?? '').trim() : have?.[k] ?? '';
  const v = a[k];
  const t = String(v).trim();
  if (t.length > GOAL_TEXT_MAX[k]) throw new Error(`${k} is ${t.length.toLocaleString('en-GB')} characters; the limit is ${GOAL_TEXT_MAX[k]}. Keep it to one plain line. Nothing was saved.`);
  return k === 'title' || k === 'name' ? t : String(v);
};

// How far a goal has come, 0..1, or null when it can't be told (no target or no current figure).
export function progressOf(g) {
  if (g.target == null || g.current == null) return null;
  const from = g.baseline ?? 0;
  if (g.target === from) return g.current >= g.target ? 1 : 0;
  return Math.max(0, Math.min(1, (g.current - from) / (g.target - from)));
}

const goalRow = (g) => (g ? { id: g.id, horizon: g.horizon, horizon_label: HORIZON_LABELS[g.horizon], title: g.title, measure: g.measure, unit: g.unit, baseline: g.baseline, baseline_source: g.baseline_source, target: g.target, current: g.current, current_at: g.current_at ? new Date(g.current_at).toISOString() : null, source: g.source, due_on: g.due_on, part_of: g.parent_id, status: g.status, basis: g.basis, progress: progressOf(g) } : null);

export const getGoal = (db, id) => goalRow(db.prepare('SELECT * FROM goals WHERE id = ?').get(id));

// The goals of one workspace (brand_id; 0 = the group), top down, with the work linked to each.
export function goalsOf(db, brandId, { all = false } = {}) {
  const rows = db.prepare(`SELECT * FROM goals WHERE brand_id = ?${all ? '' : " AND status = 'active'"} ORDER BY CASE horizon WHEN '3y' THEN 0 WHEN '1y' THEN 1 ELSE 2 END, pos, id`).all(brandId);
  const tasks = db.prepare("SELECT goal_id, COUNT(*) AS n FROM tasks WHERE goal_id IS NOT NULL AND status NOT IN ('done', 'chat') GROUP BY goal_id").all();
  const routines = db.prepare("SELECT goal_id, COUNT(*) AS n FROM task_types WHERE goal_id IS NOT NULL AND enabled = 1 GROUP BY goal_id").all();
  const count = (list, id) => list.find((r) => r.goal_id === id)?.n || 0;
  return rows.map((g) => ({ ...goalRow(g), open_tasks: count(tasks, g.id), routines: count(routines, g.id) }));
}

export function scorecardOf(db, brandId) {
  return db.prepare('SELECT * FROM scorecard WHERE brand_id = ? ORDER BY pos, id').all(brandId).map((s) => ({ id: s.id, name: s.name, unit: s.unit, target: s.target, current: s.current, as_of: s.as_of, source: s.source, goal: s.goal_id }));
}

// Make or change a goal. id given = change that goal (only the fields given); else a new one.
export function goalSet(db, brandId, a) {
  const at = now();
  if (a.remove) {
    const g = db.prepare('SELECT * FROM goals WHERE id = ? AND brand_id = ?').get(Number(a.id), brandId);
    if (!g) throw new Error(`No goal ${a.id} in this workspace. Nothing was removed.`);
    db.transaction(() => {
      db.prepare('UPDATE tasks SET goal_id = NULL WHERE goal_id = ?').run(g.id);
      db.prepare('UPDATE task_types SET goal_id = NULL WHERE goal_id = ?').run(g.id);
      db.prepare('DELETE FROM goals WHERE id = ?').run(g.id);
    })();
    return { removed: g.id, title: g.title, note: 'Work linked to it is now not linked: link it to another goal.' };
  }
  const have = a.id != null ? db.prepare('SELECT * FROM goals WHERE id = ? AND brand_id = ?').get(Number(a.id), brandId) : null;
  if (a.id != null && !have) throw new Error(`No goal ${a.id} in this workspace. Leave id out to make a new one. Nothing was saved.`);
  const horizon = a.horizon ?? have?.horizon;
  if (!HORIZONS.includes(horizon)) throw new Error(`horizon must be one of ${HORIZONS.join(', ')}. Nothing was saved.`);
  if (a.status != null && !GOAL_STATUSES.includes(a.status)) throw new Error(`status must be one of ${GOAL_STATUSES.join(', ')}. Nothing was saved.`);
  const title = text(a, have, 'title');
  if (!title) throw new Error('title is required: the goal in a short plain line, e.g. "40 orders a month". Nothing was saved.');
  let parent = a.part_of === undefined ? have?.parent_id ?? null : a.part_of === null || a.part_of === '' ? null : Number(a.part_of);
  if (parent != null) {
    const p = db.prepare('SELECT * FROM goals WHERE id = ?').get(parent);
    if (!p || (p.brand_id !== brandId && p.brand_id !== 0)) throw new Error(`part_of ${a.part_of} is not a goal of this workspace or the group. Nothing was saved.`);
    if (HORIZONS.indexOf(p.horizon) >= HORIZONS.indexOf(horizon)) throw new Error(`A ${HORIZON_LABELS[horizon]} goal is part of a longer one (a quarter goal of a 1-year goal, a 1-year goal of a 3-year goal), not of "${p.title}" (${HORIZON_LABELS[p.horizon]}). Nothing was saved.`);
  }
  const v = {
    title,
    measure: text(a, have, 'measure'),
    unit: text(a, have, 'unit'),
    baseline: num(a.baseline, 'baseline') !== undefined ? num(a.baseline, 'baseline') : have?.baseline ?? null,
    baseline_source: text(a, have, 'baseline_source'),
    target: num(a.target, 'target') !== undefined ? num(a.target, 'target') : have?.target ?? null,
    current: num(a.current, 'current') !== undefined ? num(a.current, 'current') : have?.current ?? null,
    source: text(a, have, 'source'),
    due_on: day(a.due_on, 'due_on') !== undefined ? day(a.due_on, 'due_on') : have?.due_on ?? null,
    status: a.status ?? have?.status ?? 'active',
    basis: text(a, have, 'basis'),
  };
  const currentAt = a.current !== undefined ? at : have?.current_at ?? null;
  if (have) {
    db.prepare('UPDATE goals SET horizon = ?, title = ?, measure = ?, unit = ?, baseline = ?, baseline_source = ?, target = ?, current = ?, current_at = ?, source = ?, due_on = ?, parent_id = ?, status = ?, basis = ?, updated_at = ? WHERE id = ?')
      .run(horizon, v.title, v.measure, v.unit, v.baseline, v.baseline_source, v.target, v.current, currentAt, v.source, v.due_on, parent, v.status, v.basis, at, have.id);
    return getGoal(db, have.id);
  }
  const pos = db.prepare('SELECT COALESCE(MAX(pos), 0) + 1 AS p FROM goals WHERE brand_id = ? AND horizon = ?').get(brandId, horizon).p;
  const id = db.prepare('INSERT INTO goals (brand_id, horizon, title, measure, unit, baseline, baseline_source, target, current, current_at, source, due_on, parent_id, status, basis, pos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(brandId, horizon, v.title, v.measure, v.unit, v.baseline, v.baseline_source, v.target, v.current, currentAt, v.source, v.due_on, parent, v.status, v.basis, pos, at, at).lastInsertRowid;
  return getGoal(db, Number(id));
}

// Make or change a scorecard number. id given = change it; else a new one.
export function scorecardSet(db, brandId, a) {
  const at = now();
  if (a.remove) {
    const r = db.prepare('DELETE FROM scorecard WHERE id = ? AND brand_id = ?').run(Number(a.id), brandId);
    if (!r.changes) throw new Error(`No scorecard number ${a.id} in this workspace. Nothing was removed.`);
    return { removed: Number(a.id) };
  }
  const have = a.id != null ? db.prepare('SELECT * FROM scorecard WHERE id = ? AND brand_id = ?').get(Number(a.id), brandId) : null;
  if (a.id != null && !have) throw new Error(`No scorecard number ${a.id} in this workspace. Nothing was saved.`);
  const name = text(a, have, 'name');
  if (!name) throw new Error('name is required, e.g. "Orders this week". Nothing was saved.');
  let goal = a.goal === undefined ? have?.goal_id ?? null : a.goal === null || a.goal === '' ? null : Number(a.goal);
  if (goal != null) {
    const g = db.prepare('SELECT brand_id FROM goals WHERE id = ?').get(goal);
    if (!g || (g.brand_id !== brandId && g.brand_id !== 0)) throw new Error(`goal ${a.goal} is not a goal of this workspace or the group. Nothing was saved.`);
  }
  const v = {
    unit: text(a, have, 'unit'),
    target: num(a.target, 'target') !== undefined ? num(a.target, 'target') : have?.target ?? null,
    current: num(a.current, 'current') !== undefined ? num(a.current, 'current') : have?.current ?? null,
    as_of: day(a.as_of, 'as_of') !== undefined ? day(a.as_of, 'as_of') : a.current !== undefined ? new Date(at).toLocaleDateString('en-CA', { timeZone: appClock.zone }) : have?.as_of ?? null,
    source: text(a, have, 'source'),
  };
  if (have) {
    db.prepare('UPDATE scorecard SET name = ?, unit = ?, target = ?, current = ?, as_of = ?, source = ?, goal_id = ?, updated_at = ? WHERE id = ?').run(name, v.unit, v.target, v.current, v.as_of, v.source, goal, at, have.id);
    return scorecardOf(db, brandId).find((s) => s.id === have.id);
  }
  const pos = db.prepare('SELECT COALESCE(MAX(pos), 0) + 1 AS p FROM scorecard WHERE brand_id = ?').get(brandId).p;
  const id = db.prepare('INSERT INTO scorecard (brand_id, name, unit, target, current, as_of, source, goal_id, pos, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(brandId, name, v.unit, v.target, v.current, v.as_of, v.source, goal, pos, at).lastInsertRowid;
  return scorecardOf(db, brandId).find((s) => s.id === Number(id));
}

// The goal a task or routine serves, from what a call gives: a goal's id, its exact title, or
// "upkeep" / "Keeping things running". It must be a goal of the work's own workspace or the group's.
export function resolveGoal(db, brandIds, goal) {
  const s = String(goal ?? '').trim();
  if (!s) return null;
  if (/^(upkeep|keeping things running|0)$/i.test(s)) return UPKEEP;
  const ids = [...new Set([0, ...brandIds])];
  const mine = db.prepare(`SELECT id, title, brand_id, horizon FROM goals WHERE status = 'active' AND brand_id IN (${ids.map(() => '?').join(', ')})`).all(...ids);
  const hit = /^\d+$/.test(s) ? mine.find((g) => g.id === Number(s)) : mine.find((g) => g.title.toLowerCase() === s.toLowerCase());
  if (hit) return hit.id;
  const list = mine.length ? mine.map((g) => `${g.id} "${g.title}" (${HORIZON_LABELS[g.horizon]})`).join('; ') : 'none yet';
  throw new Error(`goal "${s}" is not an active goal of this work's workspace or the group. Its goals: ${list}. Or "upkeep" for keeping things running. Nothing was saved.`);
}

// Whether a workspace (or the group) has any active goal for work to be linked to.
export const hasGoals = (db, brandIds) => !!db.prepare(`SELECT 1 FROM goals WHERE status = 'active' AND brand_id IN (${[0, ...brandIds].map(() => '?').join(', ')}) LIMIT 1`).get(0, ...brandIds);
export const goalLabel = (db, id) => (id == null ? null : id === UPKEEP ? UPKEEP_LABEL : db.prepare('SELECT title FROM goals WHERE id = ?').get(id)?.title || null);

// The open tasks and live routines of a workspace (its brand tag) that serve no goal yet.
export function unlinkedWork(db, brandId) {
  const tasks = db.prepare(`SELECT t.ref, t.title, t.status FROM tasks t
    WHERE t.brand_id = ? AND t.goal_id IS NULL AND t.status NOT IN ('done', 'chat') AND t.ref NOT LIKE 'RUN-%' AND t.ref NOT LIKE 'TEST-%' ORDER BY t.updated_at DESC`).all(brandId);
  const routines = db.prepare(`SELECT tt.id, tt.name FROM task_types tt JOIN type_tags y ON y.type_id = tt.id JOIN tags tg ON tg.id = y.tag_id AND tg.kind = 'brand'
    WHERE tg.brand_id = ? AND tt.goal_id IS NULL AND tt.enabled = 1 GROUP BY tt.id ORDER BY tt.name`).all(brandId);
  return { tasks, routines };
}

const fmt = (n, unit) => (n == null ? '?' : `${Number(n).toLocaleString('en-GB')}${unit ? ` ${unit}` : ''}`);
// One goal as a line for run instructions and tool answers.
export const goalLine = (g) => `${g.id}: ${g.title}${g.target != null ? ` (target ${fmt(g.target, g.unit)}${g.due_on ? ` by ${g.due_on}` : ''}; now ${fmt(g.current ?? g.baseline, g.unit)})` : g.due_on ? ` (by ${g.due_on})` : ''}`;

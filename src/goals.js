import { textMax } from './limits.js';
import { brandInView, workspaceInView } from './projectscope.js';
import { scopeFor } from './people.js';
import { viewer } from './viewer.js';
import { appClock, localeDate } from './clock.js';
// Goals and the scorecard: each workspace's strategy, top down.
// Values, vision and the strategy itself (its few choices) are words on the
// strategy row (src/strategy.js). The goals sit under them: 3 years, then 1 year, then this quarter,
// each measurable and dated, each quarter goal part of a year goal and each year goal part of a
// 3-year one. The scorecard is the few numbers checked weekly that lead to the goals.
//
// Every task and routine serves one goal (its workspace's, the group's, or another workspace's when that
// is what the work is for: a link won for a shop is the shop's goal, whoever does it), or keeps things running:
// tasks.goal_id / task_types.goal_id hold the goal's id, 0 for "Keeping things running" and NULL for
// not linked yet. So the workspace page can show the work behind each goal, and the monthly check
// what serves no goal and which goals have no work behind them.
const now = () => Date.now();
export const UPKEEP = 0;
export const UPKEEP_LABEL = 'Keeping things running';
export const HORIZONS = ['3y', '1y', 'quarter'];
export const HORIZON_LABELS = { '3y': '3 years', '1y': 'This year', quarter: 'This quarter' };
export const GOAL_STATUSES = ['active', 'met', 'missed', 'dropped'];
// What a goal's target is: a figure to get to (reach), or a line to stay on the right side of until its
// date (stay_above, stay_below; on the line counts as holding it). '' = not said, which reads as reach.
export const GOAL_AIMS = ['reach', 'stay_above', 'stay_below'];
const holdsLine = (g) => g?.aim === 'stay_above' || g?.aim === 'stay_below';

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
  if (!hasColumn(db, 'goals', 'aim')) db.exec("ALTER TABLE goals ADD COLUMN aim TEXT NOT NULL DEFAULT ''");
  for (const t of ['tasks', 'task_types']) if (!hasColumn(db, t, 'goal_id')) db.exec(`ALTER TABLE ${t} ADD COLUMN goal_id INTEGER`);
  // When a goal reached its target (hit_at) and when it was marked met (met_at), kept as they happen so
  // the page and the Overview's wins can say when. Goals already at their target when this was added
  // are dated by the figure that showed it (current_at): the earliest date the stored figures prove.
  if (!hasColumn(db, 'goals', 'hit_at')) {
    db.exec('ALTER TABLE goals ADD COLUMN hit_at INTEGER');
    const set = db.prepare('UPDATE goals SET hit_at = ? WHERE id = ?');
    for (const g of db.prepare('SELECT * FROM goals WHERE target IS NOT NULL AND current IS NOT NULL').all()) if (goalHit(g)) set.run(g.current_at ?? g.updated_at, g.id);
  }
  if (!hasColumn(db, 'goals', 'met_at')) {
    db.exec('ALTER TABLE goals ADD COLUMN met_at INTEGER');
    db.exec("UPDATE goals SET met_at = updated_at WHERE status = 'met'");
  }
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
export const GOAL_TEXT = Object.fromEntries(Object.entries({ title: 200, measure: 300, unit: 20, baseline_source: 300, source: 300, basis: 600, name: 120 }).map(([k, max]) => [k, textMax(k, max, { rest: 'it is one short plain line, and detail belongs in the task or the source itself' })]));
// Only a text the call gives is checked, so a goal saved before the limit still takes a new figure.
const text = (a, have, k) => {
  if (a[k] == null) return k === 'title' || k === 'name' ? String(have?.[k] ?? '').trim() : have?.[k] ?? '';
  const v = a[k];
  const t = String(v).trim();
  GOAL_TEXT[k].check(t);
  return k === 'title' || k === 'name' ? t : String(v);
};

// How far a goal has come, 0..1, or null when it can't be told (no target or no current figure) or
// there is no way to go: a line to stay above or below is held or it isn't (goalState).
export function progressOf(g) {
  if (g.target == null || g.current == null || holdsLine(g)) return null;
  const from = g.baseline ?? 0;
  if (g.target === from) return g.current >= g.target ? 1 : 0;
  return Math.max(0, Math.min(1, (g.current - from) / (g.target - from)));
}

// Which way a goal moves, read from its own figures: up (target above where it started, or above
// zero with no start), down (target below the start) or flat (the target is the start). null without
// a target.
export function directionOf(g) {
  if (g?.target == null) return null;
  const from = g.baseline ?? 0;
  return g.target > from ? 'up' : g.target < from ? 'down' : 'flat';
}

// Where a goal that is a line to stay above or below stands: 'on track' while its figure holds the line,
// 'behind' when it doesn't, 'missed' once its date has passed with the line broken. null for any other
// goal, and with no figure yet.
export function goalState(g, nowMs = now()) {
  if (!holdsLine(g) || g.target == null || g.current == null) return null;
  if (g.aim === 'stay_above' ? g.current >= g.target : g.current <= g.target) return 'on track';
  return g.due_on && g.due_on < localeDate(nowMs, 'en-CA', { timeZone: appClock.zone }) ? 'missed' : 'behind';
}

// Whether a goal has reached its target, in its own direction. A line to hold is never hit: it is won
// when its date comes and it is marked met. A goal coming down to a figure other than zero counts only
// when its aim says it is one to reach: without that its figures can't tell "cut to 60%" from "hold cash
// above £15k" (a floor that starts above its target), and a floor dropping through its target must not
// look like a win. Coming down to zero (repay a loan) can only mean getting there.
export function goalHit(g) {
  if (g?.target == null || g.current == null || holdsLine(g)) return false;
  const dir = directionOf(g);
  if (dir === 'up') return g.current >= g.target;
  if (dir === 'down') return (g.target <= 0 || g.aim === 'reach') && g.current <= g.target;
  return g.target > 0 ? g.current >= g.target : g.current <= g.target;
}

const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
const goalRow = (g) => (g ? { id: g.id, horizon: g.horizon, horizon_label: HORIZON_LABELS[g.horizon], title: g.title, measure: g.measure, unit: g.unit, baseline: g.baseline, baseline_source: g.baseline_source, target: g.target, current: g.current, current_at: iso(g.current_at), source: g.source, due_on: g.due_on, part_of: g.parent_id, status: g.status, basis: g.basis, aim: g.aim || null, state: goalState(g), progress: progressOf(g), hit: goalHit(g), hit_at: goalHit(g) ? iso(g.hit_at) : null, met_at: g.status === 'met' ? iso(g.met_at) : null } : null);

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

// A workspace's goals marked met, newest first: they leave the plan's live goals but stay on its page.
export function metGoalsOf(db, brandId) {
  return db.prepare("SELECT * FROM goals WHERE brand_id = ? AND status = 'met' ORDER BY COALESCE(met_at, updated_at) DESC, id DESC").all(brandId).map(goalRow);
}

// Whether two units name the same measure ("clicks" and "clicks a month", "%" and "% claimed", "£"
// and "£"): a word in common once the time words are set aside.
const TIME_WORDS = new Set(['a', 'an', 'the', 'per', 'of', 'and', 'in', 'last', 'this', 'each', 'week', 'month', 'year', 'quarter', 'to', 'date']);
const unitWords = (u) => new Set(String(u || '').toLowerCase().replace(/percent/g, '%').match(/[£$€%]|[a-z0-9]+/g)?.map((w) => (w.length > 3 ? w.replace(/s$/, '') : w)).filter((w) => !TIME_WORDS.has(w)) || []);
export const sameMeasure = (a, b) => [...unitWords(a)].some((w) => unitWords(b).has(w));

// A scorecard number counts up to its target when the goal it leads to measures the same thing and
// rises. The scorecard keeps no start figure of its own, so its goal's start and target are the only
// sign of which way it should go; a number with no such goal, one that should fall (borrowing paid down
// to 0) or a target of 0 or less gets no bar, so nothing reads as progress that isn't.
export function scoreCountsUp(s, goal) {
  return !!goal && !holdsLine(goal) && s.target != null && s.target > 0 && directionOf(goal) === 'up' && sameMeasure(s.unit, goal.unit);
}
// How far a count-up number is towards its target (from zero), 0..1; null when it isn't one.
export function scoreProgress(s, goal) {
  if (!scoreCountsUp(s, goal) || s.current == null) return null;
  return Math.max(0, Math.min(1, s.current / s.target));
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
  if (!title) throw new Error(`title is required: the goal in a short plain line (${GOAL_TEXT.title.most}), e.g. "40 orders a month". Nothing was saved.`);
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
    aim: a.aim === undefined ? have?.aim ?? '' : a.aim ?? '',
  };
  if (v.aim && !GOAL_AIMS.includes(v.aim)) throw new Error(`aim must be one of ${GOAL_AIMS.join(', ')}. Nothing was saved.`);
  if (holdsLine(v) && v.target == null) throw new Error(`aim ${v.aim} needs a target: the line to hold, e.g. 15000. Nothing was saved.`);
  // A target below the start is read two opposite ways (a floor to keep above, a figure to come down to),
  // so whoever sets those figures says which. A goal saved without it still takes a new current figure.
  const setsFigures = !have || v.baseline !== have.baseline || v.target !== have.target || (a.aim !== undefined && v.aim !== have.aim);
  if (!v.aim && setsFigures && v.target !== 0 && directionOf(v) === 'down') throw new Error(`The target (${v.target}) is below where it starts (${v.baseline ?? 0}), so say which it is with aim: "stay_above" when the figure must not fall under it (hold cash above £15k), "stay_below" when it must not go over it, "reach" when it should come down to it (cut a share to 60%). Nothing was saved. Send it again with aim.`);
  const currentAt = a.current !== undefined ? at : have?.current_at ?? null;
  // Reached now: kept from when it was first reached while it stays reached; a goal that falls back
  // short loses it, and gets a new one when it is reached again.
  const hitAt = goalHit({ ...v, horizon }) ? (have?.hit_at != null && goalHit(have) ? have.hit_at : at) : null;
  const metAt = v.status === 'met' ? (have?.status === 'met' && have.met_at != null ? have.met_at : at) : null;
  if (have) {
    db.prepare('UPDATE goals SET horizon = ?, title = ?, measure = ?, unit = ?, baseline = ?, baseline_source = ?, target = ?, current = ?, current_at = ?, source = ?, due_on = ?, parent_id = ?, status = ?, basis = ?, aim = ?, hit_at = ?, met_at = ?, updated_at = ? WHERE id = ?')
      .run(horizon, v.title, v.measure, v.unit, v.baseline, v.baseline_source, v.target, v.current, currentAt, v.source, v.due_on, parent, v.status, v.basis, v.aim, hitAt, metAt, at, have.id);
    return getGoal(db, have.id);
  }
  const pos = db.prepare('SELECT COALESCE(MAX(pos), 0) + 1 AS p FROM goals WHERE brand_id = ? AND horizon = ?').get(brandId, horizon).p;
  const id = db.prepare('INSERT INTO goals (brand_id, horizon, title, measure, unit, baseline, baseline_source, target, current, current_at, source, due_on, parent_id, status, basis, aim, hit_at, met_at, pos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .run(brandId, horizon, v.title, v.measure, v.unit, v.baseline, v.baseline_source, v.target, v.current, currentAt, v.source, v.due_on, parent, v.status, v.basis, v.aim, hitAt, metAt, pos, at, at).lastInsertRowid;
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
  if (!name) throw new Error(`name is required (${GOAL_TEXT.name.most}), e.g. "Orders this week". Nothing was saved.`);
  let goal = a.goal === undefined ? have?.goal_id ?? null : a.goal === null || a.goal === '' ? null : Number(a.goal);
  if (goal != null) {
    const g = db.prepare('SELECT brand_id FROM goals WHERE id = ?').get(goal);
    if (!g || (g.brand_id !== brandId && g.brand_id !== 0)) throw new Error(`goal ${a.goal} is not a goal of this workspace or the group. Nothing was saved.`);
  }
  const v = {
    unit: text(a, have, 'unit'),
    target: num(a.target, 'target') !== undefined ? num(a.target, 'target') : have?.target ?? null,
    current: num(a.current, 'current') !== undefined ? num(a.current, 'current') : have?.current ?? null,
    as_of: day(a.as_of, 'as_of') !== undefined ? day(a.as_of, 'as_of') : a.current !== undefined ? localeDate(at, 'en-CA', { timeZone: appClock.zone }) : have?.as_of ?? null,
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
// "upkeep" / "Keeping things running". Any active goal of a workspace the caller sees is taken, whatever
// workspace the work is in (brandIds: its own, which come first when a title is in several). A goal
// out of the caller's sight is refused in the words used for one that doesn't exist.
export const GOAL_ARG = 'The goal this work serves: the id of an active goal, or "upkeep" for keeping things running (maintenance, fixes, admin that serves no goal). Usually a goal of its own workspace or the group (in your instructions). When the work is really for another workspace\'s goal, give that goal\'s id: it is taken as it is, with no extra tag (strategy_get with that workspace\'s name lists its goals). Every task and routine has one.';
export function resolveGoal(db, brandIds, goal) {
  const s = String(goal ?? '').trim();
  if (!s) return null;
  if (/^(upkeep|keeping things running|0)$/i.test(s)) return UPKEEP;
  const own = new Set([0, ...brandIds]);
  // Its own workspace's and the group's as before; anyone else's only where the caller sees that workspace.
  const all = db.prepare('SELECT g.id, g.title, g.brand_id, g.horizon, g.status, b.name AS workspace FROM goals g LEFT JOIN brands b ON b.id = g.brand_id ORDER BY g.id').all().filter((g) => brandInView(g.brand_id) && (own.has(g.brand_id) || workspaceInView(g.brand_id)));
  const named = all.filter((g) => (/^\d+$/.test(s) ? g.id === Number(s) : g.title.toLowerCase() === s.toLowerCase()));
  const live = named.filter((g) => g.status === 'active');
  const hits = live.some((g) => own.has(g.brand_id)) ? live.filter((g) => own.has(g.brand_id)).slice(0, 1) : live;
  if (hits.length === 1) return hits[0].id;
  // Only what the caller may read is named, and none of it goes in the log, which groups by wording.
  const read = (g) => workspaceInView(g.brand_id);
  const no = (message, logged) => Object.assign(new Error(message), { logged });
  if (hits.length) throw no(`goal "${s}" is a goal of several workspaces, so give the id of the one meant: ${hits.map((g) => `${g.id} (${g.workspace})`).join(', ')}. Nothing was saved.`, 'goal is a title several workspaces have');
  const mine = all.filter((g) => g.status === 'active' && own.has(g.brand_id) && read(g));
  const list = mine.length ? mine.map((g) => `${g.id} "${g.title}" (${HORIZON_LABELS[g.horizon]})`).join('; ') : 'none here';
  const next = `Nothing was saved. Send it again with an active goal's id. The goals of this work's own workspace and the group: ${list}. Another workspace's goal is taken too, when that is what the work is for (strategy_get with its name lists them). Or "upkeep" for keeping things running.`;
  const over = named.find(read);
  if (over) throw no(`goal ${over.id} "${over.title}" (${over.workspace || 'the group'}) is ${over.status}, so no work is linked to it. ${next}`, `goal is ${over.status}, not active`);
  throw no(`goal "${s}" is not an active goal of any workspace you can see here. ${next}`, 'goal is not an active goal of any workspace in view');
}

// Whether a workspace (or the group) has any active goal for work to be linked to.
export const hasGoals = (db, brandIds) => !!db.prepare(`SELECT 1 FROM goals WHERE status = 'active' AND brand_id IN (${[0, ...brandIds].map(() => '?').join(', ')}) LIMIT 1`).get(0, ...brandIds);
export const goalLabel = (db, id) => (id == null ? null : id === UPKEEP ? UPKEEP_LABEL : db.prepare('SELECT title FROM goals WHERE id = ?').get(id)?.title || null);
// The same for a tool's answer: a goal of a workspace the caller doesn't see is not named to them.
export const goalInView = (db, id) => (id == null || id === UPKEEP || workspaceInView(db.prepare('SELECT brand_id FROM goals WHERE id = ?').get(id)?.brand_id) ? goalLabel(db, id) : null);
// And for a run's own rules: another workspace's goal says whose it is, as it is in none of the lists the
// run is given and would look like a mistake to put right.
export function goalServed(db, id, brandId) {
  const title = goalLabel(db, id);
  const g = title && id !== UPKEEP ? db.prepare('SELECT g.brand_id, b.name FROM goals g JOIN brands b ON b.id = g.brand_id WHERE g.id = ?').get(id) : null;
  return g && g.brand_id !== brandId ? `${title} (a goal of ${g.name})` : title;
}

// The open tasks and live routines of a workspace (its brand tag) that serve no goal yet.
export function unlinkedWork(db, brandId) {
  const see = scopeFor(db, viewer());
  const tasks = db.prepare(`SELECT t.ref, t.title, t.status FROM tasks t
    WHERE t.brand_id = ? AND t.goal_id IS NULL AND t.status NOT IN ('done', 'chat') AND t.ref NOT LIKE 'RUN-%' AND t.ref NOT LIKE 'TEST-%'${see ? ` AND ${see.sql}` : ''} ORDER BY t.updated_at DESC`).all(brandId, ...(see?.args || []));
  const routines = db.prepare(`SELECT tt.id, tt.name FROM task_types tt JOIN type_tags y ON y.type_id = tt.id JOIN tags tg ON tg.id = y.tag_id AND tg.kind = 'brand'
    WHERE tg.brand_id = ? AND tt.goal_id IS NULL AND tt.enabled = 1 GROUP BY tt.id ORDER BY tt.name`).all(brandId);
  return { tasks, routines };
}

const fmt = (n, unit) => (n == null ? '?' : `${Number(n).toLocaleString('en-GB')}${unit ? ` ${unit}` : ''}`);
// One goal as a line for run instructions and tool answers.
export const goalLine = (g) => `${g.id}: ${g.title}${g.target != null ? ` (${holdsLine(g) ? `stay at or ${g.aim === 'stay_above' ? 'above' : 'below'}` : 'target'} ${fmt(g.target, g.unit)}${g.due_on ? ` by ${g.due_on}` : ''}; now ${fmt(g.current ?? g.baseline, g.unit)}${goalState(g) ? `, ${goalState(g)}` : ''})` : g.due_on ? ` (by ${g.due_on})` : ''}`;

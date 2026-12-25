// The Overview for someone who isn't an owner or admin: the work of the workspaces they are in, to read.
//
// It is its own reading of the data, not the owners' Overview with parts taken out, so something added to
// that page never reaches staff by itself. Everything here is named from what this person can already see:
// their workspaces (visibleWorkspaces) and their tasks (scopeFor). Left out on purpose: strategy, goals,
// wins, usage, chats, errors, a process's how-to, and any routine, project or step whose work is private
// to someone else.
import { appClock, localeDate } from './clock.js';
import { doneSince } from './db.js';
import { weekStart, workspaces } from './dashboard.js';
import { scopeFor, visibleWorkspaces } from './people.js';
import { staffProcesses } from './processes.js';
import { isDatedSchedule, ukMs } from './projects.js';
import { ruleWords } from './repeats.js';
import { isOutside, teamsOf, teamsOn } from './teams.js';
import { notTest } from './testview.js';

export const STAFF_DAYS = 14;
const DAY = 86400000;
const list = (ids) => [...ids].map(Number).filter(Number.isInteger).join(', ') || '-1';

// Staff have one; someone from outside the company keeps to their tasks.
export const hasStaffOverview = (db, user) => user?.role === 'member' && !(teamsOn(db) && isOutside(db, user.id));

export function staffOverview(db, user, { nowMs = Date.now() } = {}) {
  // With workspace access on, the ones they are in: work open to the whole company is theirs to look up in
  // Tasks, not to follow here.
  const reach = teamsOn(db) ? new Set(teamsOf(db, user.id)) : visibleWorkspaces(db, user) || new Set();
  const scope = scopeFor(db, user) || { sql: '1', args: [] };
  const ids = list(reach);
  const places = workspaces(db).filter((w) => reach.has(w.id));
  const placeOf = new Map(places.map((w) => [w.id, w]));

  // Work that exists but none of which they can open: a colleague's private routine or project keeps its
  // name to itself. (Nothing in it yet is no secret: a new project shows.)
  const kept = (from, id) => {
    const has = db.prepare(`SELECT 1 FROM ${from} AND t.status != 'chat' LIMIT 1`).get(id);
    return !!has && !db.prepare(`SELECT 1 FROM ${from} AND t.status != 'chat' AND ${scope.sql} LIMIT 1`).get(id, ...scope.args);
  };
  const keptProject = new Map();
  const projectKept = (id) => {
    if (!keptProject.has(id)) keptProject.set(id, kept('task_projects x JOIN tasks t ON t.id = x.task_id WHERE x.project_id = ?', id));
    return keptProject.get(id);
  };
  const projects = new Map(db.prepare(`SELECT id, name, brand_id FROM projects WHERE archived_at IS NULL AND status != 'finished' AND brand_id IN (${ids})`).all().filter((p) => placeOf.has(p.brand_id) && !projectKept(p.id)).map((p) => [p.id, p]));

  const where = (p) => ({ workspace: placeOf.get(p.brand_id).name, project: p.name === 'Other' ? '' : p.name });
  const routines = [];
  const coming = [];
  for (const tt of db.prepare("SELECT tt.*, y.project_id FROM task_types tt JOIN type_projects y ON y.type_id = tt.id WHERE tt.enabled = 1 AND COALESCE(tt.last_status, '') != 'removed'").all()) {
    const p = projects.get(tt.project_id);
    if (!p || kept('tasks t WHERE t.task_type_id = ?', tt.id)) continue;
    const next = Date.parse(tt.next_run_at || '') || null;
    if (isDatedSchedule(tt.schedule)) {
      if (next && next >= nowMs) coming.push({ at: next, time: true, label: tt.name, ...where(p), brand_id: p.brand_id });
      continue;
    }
    routines.push({ name: tt.name, schedule: tt.schedule, next, failed: tt.last_status === 'error', ...where(p), brand_id: p.brand_id });
  }
  // Jobs that repeat in a task: named by the task, which opens.
  for (const r of db.prepare(`SELECT r.rule, COALESCE(r.due_at, r.next_at) AS next_at, t.ref, t.title, t.brand_id, pj.name AS project FROM repeats r JOIN tasks t ON t.id = r.task_id LEFT JOIN task_projects x ON x.task_id = t.id LEFT JOIN projects pj ON pj.id = x.project_id
    WHERE r.status = 'on' AND COALESCE(r.due_at, r.next_at) IS NOT NULL AND t.brand_id IN (${ids}) AND ${notTest()} AND ${scope.sql} ORDER BY 2`).all(...scope.args)) {
    const w = placeOf.get(r.brand_id);
    if (!w) continue;
    const rule = JSON.parse(r.rule);
    const row = { workspace: w.name, project: r.project === 'Other' ? '' : r.project || '', brand_id: w.id, ref: r.ref };
    if (rule.every === 'once') coming.push({ at: r.next_at, time: true, label: r.title, ...row });
    else routines.push({ name: r.title, words: ruleWords(rule), next: r.next_at, failed: false, ...row });
  }
  const today = localeDate(nowMs, 'en-CA', { timeZone: appClock.zone });
  for (const d of db.prepare(`SELECT d.* FROM project_dates d JOIN projects p ON p.id = d.project_id WHERE p.brand_id IN (${ids}) AND d.on_date >= ?`).all(today)) {
    const p = projects.get(d.project_id);
    if (p) coming.push({ at: ukMs(d.on_date, d.at_time || '00:00'), time: !!d.at_time, label: d.label, ...where(p), brand_id: p.brand_id });
  }
  coming.sort((a, b) => a.at - b.at || a.label.localeCompare(b.label));
  routines.sort((a, b) => (a.next ?? Infinity) - (b.next ?? Infinity) || a.name.localeCompare(b.name));

  const seesTask = db.prepare(`SELECT 1 FROM tasks t WHERE t.ref = ? COLLATE NOCASE AND ${scope.sql}`);
  return {
    nowMs,
    doneWeek: doneSince(db, weekStart(nowMs), [], scope),
    workspaces: places.map((w) => ({ id: w.id, key: w.key, name: w.name, slug: w.slug, routines: routines.filter((r) => r.brand_id === w.id).length, next: coming.find((c) => c.brand_id === w.id) || null })),
    coming: coming.filter((c) => c.at <= nowMs + STAFF_DAYS * DAY),
    routines,
    processes: staffProcesses(db, { projectIds: new Set(projects.keys()), seesTask: (ref) => !!seesTask.get(ref, ...scope.args), seesRoutine: (id) => !kept('tasks t WHERE t.task_type_id = ?', id) }),
  };
}

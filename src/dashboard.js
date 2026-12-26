// The Overview dashboard and the workspace pages.
//
// The Overview is a dashboard: a row of figures (what needs the owner, what is ready for review,
// working and waiting, routine runs that failed today, the Claude pool left), each opening the list
// behind it; then one card per workspace, what is coming up in the next two days and the processes
// with gaps. No chat and no long text on it.
//
// A workspace (a brands row, plus the Group above them all) has its own page: where it is heading
// (its strategy), its projects, its processes and what is coming up, with its own chat beside it.
// Big picture thinking belongs to a company, so it lives on that company's page rather than in one
// chat for everything. Everything here is read live when a page is drawn; nothing is stored.
import { countsForMe, needsCounts, doneSince, brandAliases, slugify } from './db.js';
import { GROUP, getStrategy } from './strategy.js';
import { CUT_RUN, processGaps } from './processes.js';
import { metGoalsOf, unlinkedWork } from './goals.js';
import { appClock, localeDate } from './clock.js';
import { ukParts, ukToMs } from './snooze.js';

export const GROUP_SLUG = 'group';
export const GROUP_KEY = 'GROUP';
export const GROUP_NAME = 'Group';
const HOUR = 3600000;
export const COMING_HOURS = 48;

// Every workspace in its order, with the tag its tasks carry.
export const workspaces = (db) => everyWorkspace(db).filter((w) => !w.archived_at);
function everyWorkspace(db) {
  return db.prepare("SELECT b.id, b.key, b.name, b.sort, b.aliases, b.archived_at, tg.slug FROM brands b JOIN tags tg ON tg.brand_id = b.id AND tg.kind = 'brand' ORDER BY b.sort, b.id").all();
}

export const groupWorkspace = () => ({ id: GROUP, key: GROUP_KEY, name: GROUP_NAME, slug: GROUP_SLUG, group: true });

// A workspace by its slug (its tag's), key or name; "group" is the Group.
export function findWorkspace(db, s) {
  const k = String(s ?? '').trim().toLowerCase();
  if (!k) return null;
  if (k === GROUP_SLUG || k === GROUP_KEY.toLowerCase()) return groupWorkspace();
  const all = everyWorkspace(db);
  // Its old names too, so a link from before a rename still opens it.
  return all.find((w) => w.slug === k || w.key.toLowerCase() === k || w.name.toLowerCase() === k) || all.find((w) => brandAliases(w).some((a) => slugify(a) === k)) || null;
}
export const workspaceById = (db, id) => (id === GROUP ? groupWorkspace() : everyWorkspace(db).find((w) => w.id === id) || null);
export const workspaceHref = (w, { chat = false } = {}) => `/w/${w.slug}${chat ? '/chat' : ''}`;

// Open = needs the owner, ready for review, working or waiting: the dashboard's four figures, so a
// workspace's open count and the Group's add up to what the tiles show.
const openOf = (c) => c.needs_you + c.review + c.working + c.waiting;

// The routines whose last run failed today (UK day), newest first. A run a gateway restart cut short
// is not a failing routine (the Processes map's rule): it runs again next time.
export function failedToday(db, nowMs = Date.now()) {
  const day = localeDate(nowMs, 'en-CA', { timeZone: appClock.zone });
  return db
    .prepare("SELECT id, name, link_code, last_run_at, last_error FROM task_types WHERE enabled = 1 AND last_status = 'error' AND COALESCE(last_status, '') != 'removed' AND last_run_at IS NOT NULL ORDER BY last_run_at DESC")
    .all()
    .filter((t) => {
      const at = Date.parse(t.last_run_at);
      return at && localeDate(at, 'en-CA', { timeZone: appClock.zone }) === day && !CUT_RUN.test(String(t.last_error || '').trim());
    });
}

// Waiting tasks whose give-up date has passed (the app is about to bring them to the owner).
export const pastGiveUp = (db, nowMs = Date.now()) => db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'waiting' AND give_up_at IS NOT NULL AND give_up_at < ?").get(nowMs).n;

// One workspace's card / page figures. ov = projects.overview(db).
function figures(db, w, ov, needs, nowMs) {
  const g = w.group ? null : ov.brands.find((b) => b.id === w.id);
  const projects = w.group ? ov.brands.flatMap((b) => b.projects) : g?.projects || [];
  const counts = countsForMe(db, w.group ? [] : [w.slug], { done: false }); // no card shows Done
  const coming = (w.group ? ov.coming : ov.coming.filter((it) => it.project?.brand_id === w.id)).filter((it) => it.at >= nowMs - HOUR);
  return {
    ...w,
    strategy: getStrategy(db, w.id),
    met: metGoalsOf(db, w.id),
    projects: projects.filter((p) => p.name !== 'Other' || p.open),
    needs: w.group ? needs.total : needs.byTag[w.slug] || 0,
    open: openOf(counts),
    counts,
    next: coming[0] || null,
    coming,
  };
}

// The start of the week holding a moment: Monday 00:00 on the install's clock (UK time here), right
// either side of the clocks changing.
export function weekStart(ms) {
  const p = ukParts(ms);
  const back = (new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay() + 6) % 7; // days since Monday
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day - back));
  return ukToMs(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), 0);
}

// What was won, newest first, grouped by week: goals that reached their target, goals marked met and
// projects finished. Read from what the goals and projects already keep (hit_at, met_at, finished_at).
export function winsOf(db, { ov }) {
  const names = new Map([[GROUP, groupWorkspace()], ...workspaces(db).map((w) => [w.id, w])]);
  const goals = db.prepare("SELECT id, brand_id, title, status, target, current, baseline, hit_at, met_at FROM goals WHERE (hit_at IS NOT NULL AND status IN ('active', 'met')) OR (met_at IS NOT NULL AND status = 'met')").all();
  const list = [];
  for (const g of goals) {
    const w = names.get(g.brand_id);
    if (!w) continue;
    if (g.hit_at != null) list.push({ kind: 'hit', at: g.hit_at, title: g.title, workspace: w.name, href: workspaceHref(w) });
    if (g.status === 'met' && g.met_at != null) list.push({ kind: 'met', at: g.met_at, title: g.title, workspace: w.name, href: workspaceHref(w) });
  }
  for (const p of ov.finished) if (p.finished_at) list.push({ kind: 'finished', at: p.finished_at, title: p.name, workspace: names.get(p.brand_id)?.name || '', href: `/projects/${p.slug}` });
  list.sort((a, b) => b.at - a.at);
  const weeks = [];
  for (const it of list) {
    const start = weekStart(it.at);
    if (weeks.at(-1)?.start !== start) weeks.push({ start, items: [] });
    weeks.at(-1).items.push(it);
  }
  return weeks;
}

// The dashboard: figures, workspace cards, the next two days, process gaps.
export function dashboardData(db, { ov, usage = null, nowMs = Date.now() }) {
  const needs = needsCounts(db);
  const counts = countsForMe(db, [], { done: false });
  return {
    counts,
    needs: needs.total,
    urgent: needs.urgent,
    doneWeek: doneSince(db, weekStart(nowMs)),
    overdue: pastGiveUp(db, nowMs),
    failed: failedToday(db, nowMs),
    usage,
    group: { ...figures(db, groupWorkspace(), ov, needs, nowMs), count: workspaces(db).length, urgent: needs.urgent },
    workspaces: workspaces(db).map((w) => figures(db, w, ov, needs, nowMs)),
    coming: ov.coming.filter((it) => it.at >= nowMs - HOUR && it.at <= nowMs + COMING_HOURS * HOUR),
    review: ov.review,
    wins: winsOf(db, { ov }),
    gaps: processGaps(db),
    processes: db.prepare('SELECT COUNT(*) FROM processes').pluck().get(),
    nowMs,
  };
}

// A workspace's page: its figures, projects (with the ones for review and finished), coming up and
// its processes with gaps. The Group's page lists the workspaces instead of projects.
export function workspaceData(db, w, { ov, nowMs = Date.now() }) {
  const needs = needsCounts(db);
  const f = figures(db, w, ov, needs, nowMs);
  if (w.group) return { ...f, workspaces: workspaces(db).map((x) => figures(db, x, ov, needs, nowMs)), gaps: processGaps(db), finished: [], review: ov.review };
  return {
    ...f,
    unlinked: unlinkedWork(db, w.id),
    review: ov.review.filter((p) => p.brand_id === w.id),
    finished: ov.finished.filter((p) => p.brand_id === w.id),
    gaps: processGaps(db, { brandIds: [w.id] }),
  };
}

// A workspace's chat is a task row with status 'chat' and ref WCHAT-<workspace id>; the Group's is
// the old big picture chat, CHAT-0 (its history kept). The workspace id of a chat, or null.
export function workspaceIdOfChat(t) {
  const ref = String(t?.ref || '');
  // The Group chat, and each other agent's all-work chat (it sees the whole group the same way).
  if (/^CHAT-0$/i.test(ref) || /^ACHAT-\d+$/i.test(ref)) return GROUP;
  const m = ref.match(/^WCHAT-(\d+)$/i);
  return m ? Number(m[1]) : null;
}
export const workspaceChatRef = (id) => `WCHAT-${id}`;
// An agent's all-work chat (a Call about all your work with an agent other than the main one).
export const agentChatRef = (id) => `ACHAT-${id}`;

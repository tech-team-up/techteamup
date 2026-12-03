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
import { needsCounts, statusCounts } from './db.js';
import { GROUP, getStrategy } from './strategy.js';
import { CUT_RUN, processGaps } from './processes.js';
import { unlinkedWork } from './goals.js';
import { appClock, localeDate } from './clock.js';

export const GROUP_SLUG = 'group';
export const GROUP_KEY = 'GROUP';
export const GROUP_NAME = 'Group';
const HOUR = 3600000;
export const COMING_HOURS = 48;

// Every workspace in its order, with the tag its tasks carry.
export function workspaces(db) {
  return db.prepare("SELECT b.id, b.key, b.name, b.sort, tg.slug FROM brands b JOIN tags tg ON tg.brand_id = b.id AND tg.kind = 'brand' ORDER BY b.sort, b.id").all();
}

export const groupWorkspace = () => ({ id: GROUP, key: GROUP_KEY, name: GROUP_NAME, slug: GROUP_SLUG, group: true });

// A workspace by its slug (its tag's), key or name; "group" is the Group.
export function findWorkspace(db, s) {
  const k = String(s ?? '').trim().toLowerCase();
  if (!k) return null;
  if (k === GROUP_SLUG || k === GROUP_KEY.toLowerCase()) return groupWorkspace();
  return workspaces(db).find((w) => w.slug === k || w.key.toLowerCase() === k || w.name.toLowerCase() === k) || null;
}
export const workspaceById = (db, id) => (id === GROUP ? groupWorkspace() : workspaces(db).find((w) => w.id === id) || null);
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
  const counts = w.group ? statusCounts(db) : statusCounts(db, [w.slug]);
  const coming = (w.group ? ov.coming : ov.coming.filter((it) => it.project?.brand_id === w.id)).filter((it) => it.at >= nowMs - HOUR);
  return {
    ...w,
    strategy: getStrategy(db, w.id),
    projects: projects.filter((p) => p.name !== 'Other' || p.open),
    needs: w.group ? needs.total : needs.byTag[w.slug] || 0,
    open: openOf(counts),
    counts,
    next: coming[0] || null,
    coming,
  };
}

// The dashboard: figures, workspace cards, the next two days, process gaps.
export function dashboardData(db, { ov, usage = null, nowMs = Date.now() }) {
  const needs = needsCounts(db);
  const counts = statusCounts(db);
  return {
    counts,
    needs: needs.total,
    urgent: needs.urgent,
    overdue: pastGiveUp(db, nowMs),
    failed: failedToday(db, nowMs),
    usage,
    group: { ...figures(db, groupWorkspace(), ov, needs, nowMs), count: workspaces(db).length, urgent: needs.urgent },
    workspaces: workspaces(db).map((w) => figures(db, w, ov, needs, nowMs)),
    coming: ov.coming.filter((it) => it.at >= nowMs - HOUR && it.at <= nowMs + COMING_HOURS * HOUR),
    review: ov.review,
    gaps: processGaps(db),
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

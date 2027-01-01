// A project's or a workspace's chat shows that work's cards in its conversation, so the owner can work
// from one chat all day: a card that needs them (or work ready for their review) shows live at the foot
// of the conversation and is answered right there, by the same route and with the same checks as in
// Tasks; a card once answered stays in the conversation at the time it ended, with what was offered
// and how it ended; and a task that is finished comes back as one line with its link. It is the same
// task wherever it is seen: nothing here is stored, it is all read from the tasks themselves.
//
// What a chat covers: a project's chat, the tasks in that project; a workspace's chat, the tasks
// carrying that workspace's tag (its Tasks tab). The Group chat, routine and process chats show none
// (the Group's would be the whole inbox again). Routine runs show only while they need the owner (a
// run that failed asks them), never as finished lines, so a chat stays quiet about routine work.
import { names } from './names.js';
import { atWorkSql, listedAt, listTasks, mineSql } from './db.js';
import { notTest } from './testview.js';
import { workspaceById, workspaceIdOfChat, workspaces } from './dashboard.js';
import { processIdOfChat } from './processes.js';
import { GROUP } from './strategy.js';
import { scopeFor } from './people.js';
import { viewer } from './viewer.js';

// How many earlier entries (answered cards, finished tasks) a chat carries: its newest ones. The
// conversation itself holds the full record; each task keeps its own history in full.
export const CHAT_HISTORY_MAX = 40;

// The work a chat covers, or null for a chat that shows no cards.
export function chatScope(db, chat) {
  if (!chat || chat.status !== 'chat' || chat.task_type_id || processIdOfChat(chat)) return null;
  if (chat.project) {
    const id = db.prepare('SELECT project_id FROM task_projects WHERE task_id = ?').get(chat.id)?.project_id;
    return id ? { kind: 'project', id, slug: chat.project.slug, since: chat.created_at || 0 } : null;
  }
  const wid = workspaceIdOfChat(chat);
  if (wid == null || wid === GROUP) return null;
  const w = workspaceById(db, wid);
  return w ? { kind: 'workspace', id: w.id, slug: w.slug, since: chat.created_at || 0 } : null;
}

// SQL for "task t is in this chat's work" (alias t).
export function scopeSql(db, scope) {
  // Only what the person looking may see (null = all of it).
  const see = scopeFor(db, viewer());
  const own = see ? ` AND ${see.sql}` : '';
  const its = scope.kind === 'project'
    ? { sql: 't.id IN (SELECT task_id FROM task_projects WHERE project_id = ?)', args: [scope.id] }
    : { sql: "EXISTS (SELECT 1 FROM task_tags x JOIN tags g ON g.id = x.tag_id AND g.kind = 'brand' WHERE x.task_id = t.id AND g.brand_id = ?)", args: [scope.id] };
  return { sql: `(${its.sql}${own})`, args: [...its.args, ...(see?.args || [])] };
}

// Whether a task is in this chat's work.
export function inScope(db, scope, taskId) {
  if (!scope) return false;
  const s = scopeSql(db, scope);
  return !!db.prepare(`SELECT 1 FROM tasks t WHERE t.id = ? AND t.status != 'chat' AND ${s.sql}`).get(taskId, ...s.args);
}

// What the chat shows now: its open cards (needs you, then ready for review, oldest first, as the
// Tasks list's own rows), the cards that ended and the tasks that finished since the chat began.
export function chatCards(db, scope, { me = null } = {}) {
  if (!scope) return { open: [], ended: [], done: [] };
  const where = scope.kind === 'project' ? { project: scope.slug } : { tags: [scope.slug] };
  const mine = me ? { mine: me } : {};
  const open = ['needs_you', 'review']
    .flatMap((status) => listTasks(db, { ...where, status, snoozed: false, ...mine, limit: 50 }))
    .sort((a, b) => (a.status === b.status ? listedAt(a) - listedAt(b) : a.status === 'needs_you' ? -1 : 1));
  const s = scopeSql(db, scope);
  const ended = db
    .prepare(`SELECT d.id, d.task_id, d.asked_at, d.needs, d.context, d.action, d.options, d.outcome, d.answer, d.reply, d.via, d.answered_at, d.ended_status, t.ref, t.title
      FROM decisions d INDEXED BY decisions_ended CROSS JOIN tasks t ON t.id = d.task_id
      WHERE d.outcome IS NOT NULL AND COALESCE(d.ended_status, '') != 'question' AND COALESCE(d.answered_at, d.asked_at) >= ? AND ${s.sql} AND ${notTest()}
      ORDER BY COALESCE(d.answered_at, d.asked_at) DESC LIMIT ?`)
    .all(scope.since, ...s.args, CHAT_HISTORY_MAX)
    .reverse();
  const done = db
    .prepare(`SELECT t.id, t.ref, t.title, t.summary, t.done_at FROM tasks t INDEXED BY tasks_done_own
      WHERE t.status = 'done' AND t.done_at IS NOT NULL AND t.done_at >= ? AND t.run_key IS NULL AND ${s.sql} AND ${notTest()}
      ORDER BY t.done_at DESC LIMIT ?`)
    .all(scope.since, ...s.args, CHAT_HISTORY_MAX)
    .reverse();
  return { open, ended, done };
}

// When something last came back in each project and each workspace: a card raised, work sent for review
// or finished. One read answers every chat's dot in the Chats list. (Asking chat by chat went through
// every task that chat covers, for a list drawn again after each change.) since: the oldest time any of the
// chats was last looked at, so finished work before it is never read.
function newestBack(db, since) {
  // Only what the person looking may see (null = all of it).
  const see = scopeFor(db, viewer());
  const own = see ? ` AND ${see.sql}` : '';
  const mine = see?.args || [];
  const back = `WITH back AS MATERIALIZED (
      SELECT t.id, COALESCE(t.needs_at, t.updated_at) AS at FROM tasks t WHERE t.status IN ('needs_you', 'review') AND ${notTest()}${own}
      UNION ALL
      SELECT t.id, t.done_at FROM tasks t INDEXED BY tasks_done_own WHERE t.status = 'done' AND t.run_key IS NULL AND t.done_at > ? AND ${notTest()}${own})`;
  const read = (sql) => new Map(db.prepare(`${back} ${sql}`).all(...mine, since, ...mine).map((r) => [r.id, r.at]));
  return {
    project: read('SELECT p.project_id AS id, MAX(b.at) AS at FROM back b JOIN task_projects p ON p.task_id = b.id GROUP BY p.project_id'),
    workspace: read("SELECT g.brand_id AS id, MAX(b.at) AS at FROM back b JOIN task_tags x ON x.task_id = b.id JOIN tags g ON g.id = x.tag_id AND g.kind = 'brand' GROUP BY g.brand_id"),
  };
}

// The Chats list (sidebar > Chats): the Group, then each workspace with its projects, each with how
// many of its tasks need the owner (questions and work to review, as in Tasks) and whether anything
// came back since its chat was last opened. A workspace lists the projects whose chat has been
// used and any with something needing the owner; every other project's chat opens from its page.
const openNeeds = (db) => `t.status IN ('needs_you', 'review') AND COALESCE(t.snoozed_until, 0) <= ? AND COALESCE(t.paused_at, 0) = 0 AND NOT ${atWorkSql(db)}`;
export function chatsList(db, nowMs = Date.now()) {
  const own = mineSql(db, viewer()); // what waits on the person looking, as in Tasks
  const OPEN_NEEDS = `${openNeeds(db)}${own.sql}`;
  const byProject = new Map(db.prepare(`SELECT tp.project_id id, COUNT(*) n FROM tasks t JOIN task_projects tp ON tp.task_id = t.id WHERE ${OPEN_NEEDS} AND ${notTest()} GROUP BY tp.project_id`).all(nowMs, ...own.args).map((r) => [r.id, r.n]));
  const byBrand = new Map(db.prepare(`SELECT g.brand_id id, COUNT(DISTINCT t.id) n FROM tasks t JOIN task_tags x ON x.task_id = t.id JOIN tags g ON g.id = x.tag_id AND g.kind = 'brand' WHERE ${OPEN_NEEDS} AND ${notTest()} GROUP BY g.brand_id`).all(nowMs, ...own.args).map((r) => [r.id, r.n]));
  const total = db.prepare(`SELECT COUNT(*) n FROM tasks t WHERE ${OPEN_NEEDS} AND ${notTest()}`).get(nowMs, ...own.args).n;
  const chats = new Map(db.prepare("SELECT id, ref, seen_at, created_at, updated_at FROM tasks WHERE status = 'chat'").all().map((c) => [c.ref, c]));
  const seen = (c) => Math.max(c.seen_at || 0, c.created_at || 0);
  const used = (c) => !!c && (c.updated_at || 0) > (c.created_at || 0);
  const projects = db.prepare("SELECT id, brand_id, name, slug FROM projects WHERE status != 'finished' ORDER BY name COLLATE NOCASE").all();
  const group = chats.get('CHAT-0');
  const listed = [...workspaces(db).map((w) => chats.get(`WCHAT-${w.id}`)), ...projects.map((p) => chats.get(`CHAT-${p.id}`))].filter(Boolean);
  const newest = newestBack(db, listed.length ? Math.min(...listed.map(seen)) : nowMs);
  const cameBack = (chat, at) => !!chat && (at || 0) > seen(chat);
  const rows = [{ key: 'group', chat: group?.id, name: 'Group', group: true, needs: total, back: false, at: group?.updated_at || 0 }];
  for (const w of workspaces(db)) {
    const wc = chats.get(`WCHAT-${w.id}`);
    const kids = [];
    for (const p of projects.filter((x) => x.brand_id === w.id)) {
      const pc = chats.get(`CHAT-${p.id}`);
      const needs = byProject.get(p.id) || 0;
      if (!used(pc) && !needs) continue;
      kids.push({ key: `p/${p.slug}`, chat: pc?.id, name: p.name, needs, back: cameBack(pc, newest.project.get(p.id)), at: Math.max(pc?.updated_at || 0, pc?.seen_at || 0) });
    }
    kids.sort((a, b) => b.needs - a.needs || b.at - a.at || a.name.localeCompare(b.name));
    rows.push({ key: `w/${w.slug}`, chat: wc?.id, name: w.name, wkey: w.key, needs: byBrand.get(w.id) || 0, back: cameBack(wc, newest.workspace.get(w.id)), projects: kids });
  }
  return rows;
}

// Whether a task_message comes from the Ask box: its ask id, or a via naming the box ("Ask box", or
// "Ask <assistant>", as the box itself is labelled).
export const fromAskBox = (a) => {
  const via = String(a.via || '').trim().toLowerCase();
  return !!a.ask || /\bask box$/.test(via) || ` ${via}`.endsWith(` ask ${names.assistant.toLowerCase()}`);
};

const plain = (s) => String(s || '').replace(/["'\u2018\u2019\u201c\u201d]/g, '').replace(/\s+/g, ' ').trim().replace(/[.?!:]+$/, '').toLowerCase();
// Whether the sender of an answer read the question it is for: its words are the card's own.
export const sameQuestion = (given, needs) => !!plain(needs) && plain(given) === plain(needs);

// Whether a task_message's via names one of the app's own chats (the Group chat, a workspace's, a
// project's, a routine's or a process's chat, as their run rules write it: "<name> chat"). Words from
// these never answer a card: the card is in front of the owner to tap (mcp.js task_message).
export function inAppChatVia(db, via) {
  const v = String(via || '').trim().toLowerCase();
  if (!v.endsWith(' chat')) return false;
  if (v === 'big picture chat' || v === 'group chat') return true;
  const name = v.slice(0, -' chat'.length).trim();
  if (!name) return false;
  return !!db
    .prepare('SELECT 1 FROM projects WHERE lower(name) = ? UNION ALL SELECT 1 FROM brands WHERE lower(name) = ? UNION ALL SELECT 1 FROM task_types WHERE lower(name) = ? UNION ALL SELECT 1 FROM processes WHERE lower(name) = ? LIMIT 1')
    .get(name, name, name, name);
}

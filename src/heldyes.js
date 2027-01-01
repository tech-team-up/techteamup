// A yes waits a few seconds before it starts anything, with Undo on the line that says it was taken. The wait is kept here, in the
// database, so closing the app, losing the signal or a restart changes nothing: it still goes once, by itself.
// Undo and the send each claim the row with one UPDATE, so exactly one of them wins and both screens are told which.
//
// Only a page that can show that Undo asks for the wait (undo in what it sends), so one opened before this, a
// notification or a form without script goes at once. What waits: a tapped answer that starts the assistant (tasks.startsWork), and a yes to something TechTeamUp does itself
// (gated.js), after the second sign-in step. Words somebody types, "I'll do it" and urgent requests go at once.
import crypto from 'node:crypto';
import { getTaskById, watchAnswered } from './db.js';
import { canSee, isAdmin, mayUseAgent, ownerIdOf, person, workerOf } from './people.js';
import { workHold } from './workhold.js';

export const WAIT_MS = 5000;
// The page counts its five seconds from hearing back, so the send leaves a moment more: an Undo tapped while it
// is still showing is in time.
const GRACE_MS = 1000;
// Why one didn't go stays on its task for this long.
const SAY_MS = 10 * 60_000;
export const TOO_LATE = 'Too late to undo. It has already started.';
// Words that open by taking the yes back, after any "sorry" or "please". Anything else written after it follows it.
// Where it could be read either way it stops: a yes can be given again, a payment can't be taken back.
export const takesItBack = (text) => /^\W*(?:(?:sorry|oh|oops|ah|ok|okay|please|actually|hey|um)\W+)*(no(?! (?:problem|worries)\b)\b|nope\b|nah\b|stop\b|wait\b|cancel\b|undo\b|pause\b|hang on\b|hold (?:on|off|it|fire)\b|never ?mind\b|leave (?:it|that)\b|scrap (?:it|that)\b|do ?n.?t\b|do not\b|not (?:yet|now|that)\b)/i.test(String(text || ''));
const CHOSEN = (label) => `“${label}” was chosen a moment ago and is about to go.`;

export function setupHeldYes(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS held_yes (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    about TEXT NOT NULL,
    task_id INTEGER REFERENCES tasks(id) ON DELETE CASCADE,
    user_id INTEGER,
    label TEXT NOT NULL,
    body TEXT NOT NULL,
    asked_at INTEGER NOT NULL,
    due_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'undone', 'refused')),
    error TEXT NOT NULL DEFAULT '',
    ended_at INTEGER
  );
  CREATE UNIQUE INDEX IF NOT EXISTS held_yes_one ON held_yes(about) WHERE status = 'pending';
  CREATE INDEX IF NOT EXISTS held_yes_task ON held_yes(task_id);
  CREATE INDEX IF NOT EXISTS held_yes_status ON held_yes(status);`);
}

const refuse = (message, status = 409) => Object.assign(new Error(message), { status, stale: true });

// A tapped answer, once its wait is over: said by whoever tapped it, with the access they have now, about the card
// they tapped it on (message() refuses it when that card has changed).
export const answerSender = ({ db, tasks }) => async (r, body) => {
  const t = getTaskById(db, r.task_id);
  if (!t || t.deleted_at) throw refuse('Its task has gone.');
  const by = r.user_id == null ? null : person(db, r.user_id);
  const w = workerOf(db, t);
  if (r.user_id != null && (!by || !canSee(db, by, t) || !(isAdmin(by) || ownerIdOf(db, t) === by.id) || (w.type === 'agent' && !mayUseAgent(db, by, w.id)))) throw refuse('Whoever said yes no longer has access to this task.', 403);
  // All work put on hold since: it waits for that like everything else, and is not lost.
  const hold = workHold(db);
  await tasks.message(t.ref, body.text, { ...body.on, tap: true, waited: true, receipt: r.id, user: by, answeredAt: r.asked_at, byHand: !(hold && hold.since > r.asked_at) });
};

// send: { answer: async (row, body) => {}, gated: async (row, body) => {} }, each throwing when it can't go.
export function createHeldYes({ db, send = {}, onChange = () => {}, log = console, waitMs = WAIT_MS, graceMs = GRACE_MS, now = () => Date.now() }) {
  setupHeldYes(db);
  const row = (id) => db.prepare('SELECT * FROM held_yes WHERE id = ?').get(String(id)) || null;
  const pendingOn = (about) => db.prepare("SELECT * FROM held_yes WHERE about = ? AND status = 'pending'").get(about) || null;
  const timers = new Map();
  const going = new Map(); // id -> the send under way
  // What the lists and pages show, by what it is about: the one waiting or going, and why the last didn't go.
  const shown = new Map(db.prepare("SELECT * FROM held_yes WHERE status IN ('pending', 'sending') OR (status = 'refused' AND ended_at > ?) ORDER BY rowid").all(now() - SAY_MS).map((r) => [r.about, r]));
  const show = (id) => {
    const r = row(id);
    if (['pending', 'sending', 'refused'].includes(r.status)) shown.set(r.about, r);
    else if (shown.get(r.about)?.id === r.id) shown.delete(r.about);
    onChange(r);
    return r;
  };
  watchAnswered(db, () => [...shown.values()].filter((r) => r.kind === 'answer' && r.task_id && r.status !== 'refused').map((r) => r.task_id));
  let stopped = false;
  const view = (r) => (r ? { id: r.id, kind: r.kind, label: r.label, status: r.status, left_ms: r.status === 'pending' ? Math.max(0, r.due_at - graceMs - now()) : 0, ...(r.error ? { error: r.error } : {}) } : null);
  const end = (id, status, error = '') => db.prepare("UPDATE held_yes SET status = ?, error = ?, body = '{}', ended_at = ? WHERE id = ?").run(status, error, now(), id);

  function plan(r) {
    clearTimeout(timers.get(r.id));
    const t = setTimeout(() => void go(r.id), Math.max(0, r.due_at - now()));
    t.unref?.();
    timers.set(r.id, t);
  }

  // id: the page's own id for the tap, so one sent again on a bad connection is the same yes.
  function hold({ id = crypto.randomUUID(), kind = 'answer', about, taskId = null, userId = null, label, body = {} }) {
    const known = row(id);
    if (known) return view(known);
    const open = pendingOn(about);
    if (open) {
      if (open.label === label) return view(open);
      throw refuse(CHOSEN(open.label));
    }
    const at = now();
    db.prepare('INSERT INTO held_yes (id, kind, about, task_id, user_id, label, body, asked_at, due_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(id, kind, about, taskId, userId, label, JSON.stringify(body), at, at + waitMs + graceMs);
    const r = show(id);
    plan(r);
    return view(r);
  }

  function undo(id) {
    const r = row(id);
    if (!r) throw refuse('Not found.', 404);
    if (db.prepare("UPDATE held_yes SET status = 'undone', body = '{}', ended_at = ? WHERE id = ? AND status = 'pending'").run(now(), r.id).changes) {
      clearTimeout(timers.get(r.id));
      timers.delete(r.id);
      log.log?.(`held yes ${r.id}: undone`);
      show(r.id);
      return { undone: true, text: 'Undone. Nothing was sent.' };
    }
    const is = row(r.id).status;
    if (is === 'undone') return { undone: true, text: 'Undone. Nothing was sent.' };
    return { undone: false, text: is === 'refused' ? 'It didn’t go, so there is nothing to undo.' : TOO_LATE };
  }

  // Sends one now, unless Undo had it first.
  async function go(id) {
    clearTimeout(timers.get(id));
    timers.delete(id);
    if (stopped || !db.open) return false;
    if (!db.prepare("UPDATE held_yes SET status = 'sending' WHERE id = ? AND status = 'pending'").run(id).changes) {
      await going.get(id);
      return false;
    }
    await deliver(row(id));
    return true;
  }
  function deliver(r) {
    const work = (async () => {
      try {
        await send[r.kind](r, JSON.parse(r.body));
        if (db.open) end(r.id, 'sent');
      } catch (e) {
        if (!db.open) return; // stopping: start-up finishes it
        log.error(`held yes ${r.id} didn't go: ${e.message}`);
        end(r.id, 'refused', e.status ? e.message : 'Something went wrong. Check the task before trying again.');
      }
      show(r.id);
    })().finally(() => going.delete(r.id));
    going.set(r.id, work);
    return work;
  }

  return {
    hold,
    undo,
    row,
    view: (id) => view(row(id)),
    pending: (about) => view(pendingOn(about)),
    // The person acted on the task again: what they said yes to goes first, in the order they did it,
    // or not at all when they asked for the task to stop.
    first: async (about) => {
      const r = pendingOn(about);
      return r ? go(r.id) : false;
    },
    drop: (about) => {
      const r = pendingOn(about);
      return r ? undo(r.id).undone : false;
    },
    // Everything said yes to on one task, its approval pages too (a payment, an order): the task was told to stop.
    // by: only what this person said yes to.
    stopTask(taskId, by = null) {
      for (const r of db.prepare("SELECT id, user_id FROM held_yes WHERE task_id = ? AND status = 'pending'").all(taskId)) if (by == null || r.user_id === by) undo(r.id);
    },
    on(about) {
      const r = shown.get(about);
      if (r?.status === 'refused' && r.ended_at <= now() - SAY_MS) shown.delete(about);
      return view(shown.get(about));
    },
    // How one kind is sent, where that isn't known until the app is up.
    sends: (kind, fn) => (send[kind] = fn),
    // One cut off half way is finished (each send is safe to repeat), and one still waiting gets its whole wait
    // again: the page may only now be back to press Undo.
    start() {
      for (const r of db.prepare("SELECT * FROM held_yes WHERE status = 'sending'").all()) void deliver(r);
      db.prepare("UPDATE held_yes SET due_at = ? WHERE status = 'pending'").run(now() + waitMs + graceMs);
      for (const r of db.prepare("SELECT * FROM held_yes WHERE status = 'pending'").all()) plan(r);
    },
    stop() {
      stopped = true;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
  };
}

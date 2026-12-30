// Messages with a voice note. Whisper types a note up at about a third of its length, so
// a message carrying a long note used to keep the phone's request open for half a minute while it
// did: a release restart, the phone changing network or locking in that time lost the send ("Not
// sent. Try again"). Now the message is written down here the moment it arrives and the page is
// answered at once. It goes to the task, exactly as if sent then, once its notes are typed up (or
// the wait for them runs out: then the words follow on their own). It survives restarts: start-up
// finishes every one still held. A task's messages keep their order: one sent after a held one
// waits behind it. Each goes with a receipt, so a retry or a restart never sends it twice.
// The task goes back to Working as the message is written down, as it does for a typed one, not when
// the words are ready: its card would otherwise still ask for an answer already given.
import { getTaskById } from './db.js';

const TRIES = 5;

export function setupVoiceSends(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS voice_sends (
    id TEXT PRIMARY KEY,
    task_id INTEGER NOT NULL,
    text TEXT NOT NULL DEFAULT '',
    files TEXT NOT NULL DEFAULT '[]',
    device TEXT,
    created_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'holding',
    tries INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    sent_at INTEGER,
    follow TEXT NOT NULL DEFAULT '[]'
  );
  CREATE INDEX IF NOT EXISTS voice_sends_task ON voice_sends(task_id, status, created_at);`);
  // The card that was up when it was sent (cards.js), so words that take a while never answer a later one.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('voice_sends') WHERE name = 'card'").get()) db.exec('ALTER TABLE voice_sends ADD COLUMN card TEXT');
  // How the task stood when it went back to Working for these words (tasks.wordsComing), as JSON.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('voice_sends') WHERE name = 'was'").get()) db.exec('ALTER TABLE voice_sends ADD COLUMN was TEXT');
}

// Is a message to this task written down here and still to reach it? Then the task isn't idle: its words
// start the next turn, so nothing nudges, reviews or parks it meanwhile.
export const wordsOnWay = (db, taskId) => !!db.prepare("SELECT 1 FROM voice_sends WHERE task_id = ? AND status = 'holding'").get(taskId);

export function createVoiceSends({ db, tasks, files, baseUrl = '', onChange = () => {}, log = console, retryMs = 3000, now = Date.now }) {
  const baseOf = typeof baseUrl === 'function' ? baseUrl : () => baseUrl; // live: the setup can change it
  const row = (id) => db.prepare('SELECT * FROM voice_sends WHERE id = ?').get(String(id)) || null;
  const list = (s) => {
    try {
      return JSON.parse(s || '[]');
    } catch {
      return [];
    }
  };
  const pending = (ids) => ids.filter((id) => files.row(id)?.transcript_status === 'pending');
  const holding = (taskId) => db.prepare("SELECT * FROM voice_sends WHERE task_id = ? AND status = 'holding' ORDER BY created_at, rowid").all(taskId);
  let stopped = false;
  const chains = new Map(); // task id -> the drain going on for it

  // Should this message wait here? When a voice note in it is still being typed up, or an earlier
  // message to the task is still waiting (so the two reach the assistant in the order sent).
  const holds = (taskId, ids) => pending(ids).length > 0 || holding(taskId).length > 0;

  function hold({ id, taskId, text = '', ids = [], device = null, card = null }) {
    db.prepare('INSERT OR IGNORE INTO voice_sends (id, task_id, text, files, device, created_at, card) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, taskId, String(text || ''), JSON.stringify(ids), device, now(), card);
    reopen(id);
    onChange(taskId);
    kick(taskId);
    return row(id);
  }

  // The task goes back to Working for these words; how it stood is kept until they have reached it.
  function reopen(id) {
    const r = row(id);
    if (r?.status !== 'holding' || r.was) return;
    const was = tasks.wordsComing(r.task_id, { text: r.text, card: r.card });
    if (was) db.prepare('UPDATE voice_sends SET was = ? WHERE id = ?').run(JSON.stringify(was), r.id);
  }

  // One that can't be sent: the task stands as it did, so its card is there to answer again.
  function failed(r, tries, why) {
    db.prepare("UPDATE voice_sends SET status = 'failed', tries = ?, error = ?, was = NULL WHERE id = ?").run(tries, why, r.id);
    if (r.was && !wordsOnWay(db, r.task_id)) tasks.wordsLost(r.task_id, JSON.parse(r.was));
  }

  // The question it answered, when it answered one: { id } of the record of that answer.
  const answered = (r) => {
    const was = r.was ? JSON.parse(r.was) : null;
    return was?.status === 'needs_you' ? { id: was.asked } : null;
  };

  function kick(taskId) {
    if (stopped) return Promise.resolve();
    const going = chains.get(taskId);
    if (going) {
      going.again = true;
      return going.p;
    }
    const c = { again: false };
    c.p = (async () => {
      do {
        c.again = false;
        for (const r of holding(taskId)) {
          if (stopped) return;
          if (!(await deliver(r))) break; // not sent yet (tried again later): later ones wait behind it
        }
      } while (c.again && !stopped);
    })()
      .catch((e) => log.error(`voice send ${taskId}: ${e.message}`))
      .finally(() => chains.delete(taskId));
    chains.set(taskId, c);
    return c.p;
  }

  async function deliver(r) {
    const ids = list(r.files);
    if (files.transcriber) await files.transcriber.wait(ids);
    if (stopped) return false;
    const task = getTaskById(db, r.task_id);
    if (!task) {
      db.prepare("UPDATE voice_sends SET status = 'failed', error = ? WHERE id = ?").run('Its task no longer exists.', r.id);
      return true;
    }
    const still = pending(ids);
    try {
      const att = ids.length ? await files.attachments(ids, baseOf(), { wait: false }) : null;
      await tasks.message(task.ref, r.text, { files: att, device: r.device, receipt: r.id, card: r.card, answers: answered(r) });
      db.prepare("UPDATE voice_sends SET status = 'sent', sent_at = ?, error = NULL, follow = ? WHERE id = ?").run(now(), JSON.stringify(still), r.id);
      log.log?.(`voice send ${task.ref}: delivered${still.length ? ' (a note still being typed up: its words follow)' : ''}`);
      onChange(r.task_id);
      // Typed up between the check and the send: its words go now.
      for (const f of still) if (files.row(f)?.transcript_status !== 'pending') await typed(f);
      return true;
    } catch (e) {
      if (stopped) return false;
      const tries = r.tries + 1;
      log.error(`voice send ${task.ref} (try ${tries}): ${e.message}`);
      if (tries >= TRIES || e.status === 404) {
        failed(r, tries, e.message);
        onChange(r.task_id);
        return true;
      }
      db.prepare('UPDATE voice_sends SET tries = ?, error = ? WHERE id = ?').run(tries, e.message, r.id);
      await new Promise((ok) => setTimeout(ok, retryMs * tries).unref?.());
      return deliver(row(r.id));
    }
  }

  // A note typed up after its message went (the wait ran out): its words follow now.
  async function typed(fileId) {
    const line = files.lineFor(fileId, baseOf());
    if (!line || files.row(fileId)?.transcript_status === 'pending') return 0;
    let n = 0;
    for (const r of db.prepare("SELECT * FROM voice_sends WHERE status = 'sent' AND follow LIKE ?").all(`%"${fileId}"%`)) {
      const left = list(r.follow).filter((x) => x !== fileId);
      // Taken off the list first: a stop in between can only lose a repeat of words the thread shows.
      if (!db.prepare('UPDATE voice_sends SET follow = ? WHERE id = ? AND follow = ?').run(JSON.stringify(left), r.id, r.follow).changes) continue;
      const task = getTaskById(db, r.task_id);
      if (task) await tasks.voiceFollow(task.id, line, { said: files.row(fileId)?.transcript, answers: answered(r)?.id });
      n++;
    }
    return n;
  }

  // Start-up: every message still held is sent, and words typed up while the app was stopped follow.
  async function recover() {
    const ids = db.prepare("SELECT DISTINCT task_id FROM voice_sends WHERE status = 'holding'").all().map((r) => r.task_id);
    for (const t of ids) kick(t);
    for (const r of db.prepare("SELECT follow FROM voice_sends WHERE status = 'sent' AND follow != '[]'").all()) for (const f of list(r.follow)) await typed(f);
    return ids.length;
  }

  // Try again (the page's button on one that could not be sent).
  function retry(id) {
    const r = row(id);
    if (!r) throw Object.assign(new Error('Not found.'), { status: 404 });
    if (r.status !== 'failed') return r;
    db.prepare("UPDATE voice_sends SET status = 'holding', tries = 0, error = NULL WHERE id = ?").run(r.id);
    reopen(r.id);
    onChange(r.task_id);
    kick(r.task_id);
    return row(id);
  }

  // What the task page shows: those still on their way, and any that could not be sent.
  function forTask(taskId) {
    return db
      .prepare("SELECT * FROM voice_sends WHERE task_id = ? AND (status = 'holding' OR (status = 'failed' AND created_at > ?)) ORDER BY created_at, rowid")
      .all(taskId, now() - 7 * 86400_000)
      .map((r) => ({ id: r.id, text: r.text, status: r.status, error: r.error, created_at: r.created_at, files: list(r.files).map((id) => files.row(id)).filter(Boolean).map((f) => ({ id: f.id, kind: f.kind, name: f.name, duration: f.duration, transcript: f.transcript, tstatus: f.transcript_status })) }));
  }

  return {
    holds,
    hold,
    typed,
    recover,
    retry,
    forTask,
    row,
    idle: () => Promise.all([...chains.values()].map((c) => c.p)),
    stop() {
      stopped = true;
    },
  };
}

// What a task's page has shown the owner, kept once it is replaced, so nothing they read disappears.
//
// A Needs you card is kept in decisions (feedback.js) with how it ended. Everything else the page
// shows from the task row is kept here: the note on the card (context sent with any other status),
// the result and the summary. One row per thing shown; ended_at is set when something else took
// its place. A trigger on the tasks row writes it, so every path that changes a task (task_update,
// an answer, an approval, a hold check, a question set) keeps what it replaced, without each one
// having to remember to.
//
// Times are the task's updated_at as written by the change (the app's own clock); a change that
// leaves updated_at alone is stamped with the last update before it.

export const SHOWN_SCHEMA = `
CREATE TABLE IF NOT EXISTS shown_log (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT '',
  shown_at INTEGER NOT NULL,
  ended_at INTEGER,
  ended_status TEXT
);
CREATE INDEX IF NOT EXISTS shown_log_task ON shown_log(task_id, kind, ended_at);
`;

// The note is the context while the task is anything but Needs you (a Needs you context is the
// card's, kept in decisions with its answer).
const NOTE = "(CASE WHEN NEW.status = 'needs_you' THEN '' ELSE COALESCE(NEW.context, '') END)";
const keep = (kind, value) => `
  UPDATE shown_log SET ended_at = COALESCE(NEW.updated_at, OLD.updated_at), ended_status = NEW.status
    WHERE task_id = NEW.id AND kind = '${kind}' AND ended_at IS NULL AND text IS NOT ${value};
  INSERT INTO shown_log (task_id, kind, text, status, shown_at)
    SELECT NEW.id, '${kind}', ${value}, NEW.status, COALESCE(NEW.updated_at, OLD.updated_at)
    WHERE ${value} != '' AND NOT EXISTS (SELECT 1 FROM shown_log WHERE task_id = NEW.id AND kind = '${kind}' AND ended_at IS NULL);`;

// Made afresh on every start, so a changed trigger replaces the one an older build left.
const TRIGGER = `
DROP TRIGGER IF EXISTS tasks_keep_shown;
DROP TRIGGER IF EXISTS tasks_keep_shown_new;
CREATE TRIGGER tasks_keep_shown AFTER UPDATE OF status, context, result, summary ON tasks
BEGIN${keep('note', NOTE)}${keep('result', "COALESCE(NEW.result, '')")}${keep('summary', "COALESCE(NEW.summary, '')")}
END;
CREATE TRIGGER tasks_keep_shown_new AFTER INSERT ON tasks
BEGIN
  INSERT INTO shown_log (task_id, kind, text, status, shown_at)
    SELECT NEW.id, 'summary', NEW.summary, NEW.status, COALESCE(NEW.updated_at, NEW.created_at) WHERE COALESCE(NEW.summary, '') != '';
  INSERT INTO shown_log (task_id, kind, text, status, shown_at)
    SELECT NEW.id, 'result', NEW.result, NEW.status, COALESCE(NEW.updated_at, NEW.created_at) WHERE COALESCE(NEW.result, '') != '';
END;
`;

// Tasks from before the log: what they show now becomes the open row, so its first replacement
// is kept too. Once per database (meta flag).
export function setupShown(db, { getMeta, setMeta }) {
  db.exec(SHOWN_SCHEMA);
  db.exec(TRIGGER);
  if (getMeta(db, 'shown_log_seeded')) return;
  db.transaction(() => {
    for (const [kind, col] of [['summary', 'summary'], ['result', 'result']]) {
      db.prepare(`INSERT INTO shown_log (task_id, kind, text, status, shown_at)
        SELECT id, '${kind}', ${col}, status, COALESCE(updated_at, created_at) FROM tasks WHERE COALESCE(${col}, '') != ''`).run();
    }
    setMeta(db, 'shown_log_seeded', '1');
  })();
}

// What was shown and later replaced (oldest first), and when the note now on the card was put there.
export function shownHistory(db, taskId) {
  const ended = db.prepare('SELECT kind, text, status, shown_at, ended_at, ended_status FROM shown_log WHERE task_id = ? AND ended_at IS NOT NULL ORDER BY id').all(taskId);
  const note = db.prepare("SELECT shown_at FROM shown_log WHERE task_id = ? AND kind = 'note' AND ended_at IS NULL").get(taskId);
  return {
    notes: ended.filter((r) => r.kind === 'note'),
    results: ended.filter((r) => r.kind === 'result'),
    summaries: ended.filter((r) => r.kind === 'summary').reverse(),
    noteAt: note?.shown_at ?? null,
  };
}

// Needs you cards that have ended (answered, replaced, withdrawn, or the task moved on), oldest
// first. Moving between the questions of an open set ends nothing: the set still holds them.
export function endedCards(db, taskId) {
  return db.prepare("SELECT id, asked_at, needs, context, action, options, outcome, answer, reply, via, answered_at, ended_status FROM decisions WHERE task_id = ? AND outcome IS NOT NULL ORDER BY id")
    .all(taskId)
    .filter((d) => d.ended_status !== 'question');
}

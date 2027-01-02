import { setupAiPeople } from './aipeople.js';
import { brandInView } from './projectscope.js';
import { notTest } from './testview.js';
import { ALERT_ACTIONS_SCHEMA } from './alertactions.js';
import { NATIVE_SCHEMA } from './nativeapp.js';
import { checkIcon, checkColour } from './workspaces.js';
import { fileType, findProject, setupProjects } from './projects.js';
import { setupStrategy } from './strategy.js';
import { setupProcesses } from './processes.js';
import { holdCheckAt } from './pause.js';
import { setupRuns } from './runs.js';
import { setupLinkCodes, setupRunLinks } from './links.js';
import { setupRunTasks } from './runtasks.js';
import { setupTeamUse } from './teamuse.js';
import { setupRepeats } from './repeats.js';
import { setupKnows } from './knows.js';
import { needsAsking, setupTeams, teamsOn } from './teams.js';
import { setupPersonSet } from './personset.js';
import { setupPeople, accountOwnerId, scopeFor } from './people.js';
import { migrateQuiet } from './quiet.js';
import { CONNECTIONS_SCHEMA } from './connections.js';
import { viewer } from './viewer.js';
import Database from 'better-sqlite3';
import { inMemoryFolder, sizeCache } from './dbcache.js';
import { useCachedReads } from './cachedreads.js';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { dropOldAfter, FEEDBACK_SCHEMA } from './feedback.js';
import { GRANTS_SCHEMA, activeGrants } from './grants.js';
import { ERRORS_SCHEMA } from './errors.js';
import { QUESTIONS_SCHEMA } from './questions.js';
import { setupShown } from './shown.js';
import { setupEstimates } from './estimates.js';
import { URGENT_SCHEMA, urgentCount } from './urgent.js';
import { KEYS_SCHEMA } from './keyasks.js';
import { GATED_SCHEMA } from './gated.js';
import { SECOND_STEP_SCHEMA } from './secondstep.js';
import { TOKEN_SCHEMA } from './tokens.js';
import { setupVoiceSends } from './voicesend.js';
import { folderRefs, noteKeys, otherKeys } from './refs.js';

// review = the assistant thinks it is finished and the owner checks it: Approve makes it Done,
// "Not done" (any message) puts it back to Working. Only the owner sets Done.
export const STATUSES = ['needs_you', 'review', 'working', 'waiting', 'done'];
export const STATUS_LABELS = {
  needs_you: 'Needs you',
  review: 'Ready for review',
  working: 'Working',
  waiting: 'Waiting',
  done: 'Done',
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS brands (
  id INTEGER PRIMARY KEY,
  key TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  next_num INTEGER NOT NULL DEFAULT 1,
  sort INTEGER NOT NULL DEFAULT 0
);
-- Tags group the work: brands (each tag of kind brand is one brands row, which keeps
-- the ref counter), types of work, and references (a client, an event, a site).
CREATE TABLE IF NOT EXISTS tags (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  slug TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL CHECK (kind IN ('brand', 'work', 'ref')),
  brand_id INTEGER UNIQUE REFERENCES brands(id),
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS task_types (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  cron_job_id TEXT UNIQUE,
  job_name TEXT,
  schedule TEXT,
  enabled INTEGER,
  last_run_at TEXT,
  last_status TEXT,
  last_error TEXT,
  next_run_at TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY,
  ref TEXT NOT NULL UNIQUE,
  brand_id INTEGER NOT NULL REFERENCES brands(id),
  task_type_id INTEGER REFERENCES task_types(id),
  title TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'working',
  summary TEXT NOT NULL DEFAULT '',
  needs TEXT NOT NULL DEFAULT '',
  result TEXT NOT NULL DEFAULT '',
  options TEXT NOT NULL DEFAULT '[]',
  request TEXT NOT NULL DEFAULT '',
  session_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status, updated_at);
-- The newest first, for a list with no status (MCP task_list, the runs list): without it every task
-- was read, priced and sorted to keep 50, 27 MB from disk when the host had dropped it.
CREATE INDEX IF NOT EXISTS tasks_updated ON tasks(updated_at);
CREATE TABLE IF NOT EXISTS task_tags (
  task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  pos INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (task_id, tag_id)
);
CREATE INDEX IF NOT EXISTS task_tags_tag ON task_tags(tag_id);
CREATE TABLE IF NOT EXISTS type_tags (
  type_id INTEGER NOT NULL REFERENCES task_types(id) ON DELETE CASCADE,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  pos INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (type_id, tag_id)
);
CREATE INDEX IF NOT EXISTS type_tags_tag ON type_tags(tag_id);
-- Projects became tags; an old /p/<id> link opens the filter of its tags (its brand, and the
-- type of work or reference it became).
CREATE TABLE IF NOT EXISTS project_link_tags (
  project_id INTEGER NOT NULL,
  tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
  PRIMARY KEY (project_id, tag_id)
);
CREATE TABLE IF NOT EXISTS task_runs (
  run_id TEXT PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  kind TEXT NOT NULL,
  input TEXT,
  status TEXT NOT NULL DEFAULT 'running',
  error TEXT,
  created_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS task_runs_task_end ON task_runs(task_id, created_at, ended_at);
CREATE TABLE IF NOT EXISTS queued (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
-- Send now: when the owner pressed it and what it did - went into the going run (steer)
-- or started a new run (new_run) - so the message says so afterwards. When the run read it is the
-- session's own record (the steer row's time), not kept here.
CREATE TABLE IF NOT EXISTS sent_now (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  queued_id INTEGER,
  text TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  run_id TEXT,
  how TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sent_now_task ON sent_now(task_id, sent_at);
CREATE TABLE IF NOT EXISTS cron_runs (
  session_id TEXT PRIMARY KEY,
  cron_job_id TEXT NOT NULL,
  started_at REAL NOT NULL,
  ended_at REAL,
  last_active REAL,
  title TEXT,
  message_count INTEGER,
  final_text TEXT,
  checked INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS cron_runs_job ON cron_runs(cron_job_id, started_at);
CREATE TABLE IF NOT EXISTS step_labels (
  id INTEGER PRIMARY KEY,
  session_id TEXT NOT NULL,
  first_call_id TEXT NOT NULL,
  last_call_id TEXT NOT NULL,
  label TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS step_labels_session ON step_labels(session_id, id);
CREATE TABLE IF NOT EXISTS workers (
  id INTEGER PRIMARY KEY,
  task_id INTEGER NOT NULL REFERENCES tasks(id),
  n INTEGER NOT NULL,
  kind TEXT NOT NULL,
  source_id TEXT NOT NULL,
  title TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'running',
  note TEXT,
  now_line TEXT,
  model TEXT,
  manual INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  created_at INTEGER NOT NULL,
  UNIQUE (task_id, n),
  UNIQUE (task_id, kind, source_id)
);
CREATE TABLE IF NOT EXISTS push_subs (
  endpoint TEXT PRIMARY KEY,
  sub TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER,
  last_error TEXT
);
-- Which notifications (tag = task ref) each device is showing, so a handled task's can be closed there.
CREATE TABLE IF NOT EXISTS push_shown (
  endpoint TEXT NOT NULL,
  tag TEXT NOT NULL,
  shown_at INTEGER NOT NULL,
  PRIMARY KEY (endpoint, tag)
);
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  pass_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS password_links (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  path TEXT NOT NULL,
  name TEXT NOT NULL,
  mime TEXT,
  kind TEXT NOT NULL,
  size INTEGER,
  duration REAL,
  status TEXT NOT NULL DEFAULT 'unknown',
  cached TEXT,
  task_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_path ON files(source, path);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
-- A routine run's place in the run-slot line (slots.js moveInLine), the routine run's
-- counterpart of tasks.line_key: kept through a restart of the app, forgotten once the run goes or
-- leaves the line. moved = the owner moved this run itself, so its routine's priority no longer
-- re-places it.
CREATE TABLE IF NOT EXISTS routine_line (key TEXT PRIMARY KEY, line_key REAL NOT NULL, priority TEXT NOT NULL, moved INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL);
-- The quick chat's asks: kept here so one survives a restart while the assistant answers it.
CREATE TABLE IF NOT EXISTS asks (
  id TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  files TEXT NOT NULL DEFAULT '[]',
  started INTEGER NOT NULL,
  status TEXT NOT NULL,
  session_id TEXT,
  run_id TEXT,
  ref TEXT,
  title TEXT,
  answer TEXT,
  error TEXT,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS asks_status ON asks(status);
-- Notes a routine posts on a task (task_note): information for its session, never the owner's words, so
-- never an answer to an open question, never a resume or reopen. Held (delivered_at NULL) while the task is
-- paused or has questions open, then delivered on the minute tick.
CREATE TABLE IF NOT EXISTS notes (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL REFERENCES tasks(id), source TEXT NOT NULL, text TEXT NOT NULL, created_at INTEGER NOT NULL, delivered_at INTEGER);
CREATE TABLE IF NOT EXISTS message_receipts (id TEXT PRIMARY KEY, task_id INTEGER NOT NULL, created_at INTEGER NOT NULL);
-- Lookups that run many times on every page. A task is looked up by ref with COLLATE NOCASE,
-- which the binary UNIQUE index can't serve, so each one scanned every task (~0.9 ms at 7k tasks, and a
-- page names hundreds of refs). The run slots ask which turns and workers are running many times a page;
-- only a handful ever are, so these partial indexes hold just those rows.
CREATE INDEX IF NOT EXISTS tasks_ref_nocase ON tasks(ref COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS task_runs_running ON task_runs(task_id) WHERE status = 'running';
CREATE INDEX IF NOT EXISTS workers_running ON workers(task_id) WHERE status = 'running';
`;

export const TAG_KINDS = ['brand', 'work', 'ref'];
export const KIND_LABELS = { brand: 'Workspaces', work: 'Work', ref: 'References' };
const KIND_ORDER = "CASE tg.kind WHEN 'brand' THEN 0 WHEN 'work' THEN 1 ELSE 2 END";
const now = () => Date.now();

// The data folder and the database files keep no access times (Linux file attribute A, chattr +A).
// With relatime, the first read after each write updates a file's access time, and that takes an
// entry in the filesystem's journal: when the host's disk is busy and its journal is full, a plain
// read on the app's thread waited 1-1.5 s for it (pread64 in wait_transaction_locked). The folder's
// flag is inherited by every file made in it, so each new -wal and -shm gets it too. Filesystems
// without file attributes, or no chattr: nothing changes. The app calls it once as it starts (server.js),
// not from openDb: the tests open thousands of databases, and a chattr process each was load enough to
// slow the suite's own timing checks.
export function noAccessTimes(file) {
  if (process.platform !== 'linux') return;
  const targets = [path.dirname(file), file, `${file}-wal`, `${file}-shm`].filter((f) => fs.existsSync(f));
  spawnSync('chattr', ['+A', ...targets], { stdio: 'ignore', timeout: 5000 });
}

// journal_size_limit for a database file: 0 (cut the WAL back when it starts again) on a disk
// filesystem, -1 (keep it at its size) when the file really lives in memory (tmpfs).
export const walSizeLimit = (file, statfs) => (file !== ':memory:' && inMemoryFolder(file, statfs) ? -1 : 0);

// checkpoints: false = this connection never copies its WAL back by itself, from its first write (ramdb.js:
// the copier does, and a WAL started again before it has run would be one it never saw).
export function openDb(file, { checkpoints = true } = {}) {
  if (file !== ':memory:') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // Long values are read through the app's own cache too, not straight from the file (cachedreads.js).
    useCachedReads(Database);
  }
  const db = new Database(file);
  // Each statement is compiled once and reused: compiling the same SQL on every call was a fifth
  // of the time a list page took. Statements made from changing SQL can't pile up (bounded).
  const prepare = db.prepare.bind(db);
  const statements = new Map();
  db.prepare = (sql) => {
    let st = statements.get(sql);
    if (!st) {
      if (statements.size >= 2000) statements.clear();
      st = prepare(sql);
      statements.set(sql, st);
    }
    return st;
  };
  db.pragma('journal_mode = WAL');
  if (!checkpoints) db.pragma('wal_autocheckpoint = 0');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  // The whole database in the app's own memory, so a busy host dropping its file cache can't make a
  // point read wait on the disk; memory-mapped reads stay off (dbcache.js).
  sizeCache(db, file);
  // Each time the WAL starts again (after a checkpoint), it is cut back to what that write needs, so
  // every later write appends to fresh space. Without a limit the WAL stays at
  // its largest size ever (52 MB live, from one burst) and each cycle writes over blocks last written
  // minutes before. A WAL frame is a page plus a 24-byte header, so every frame write covers part of a
  // 4 KB filesystem block; when the host had dropped that block from its cache the kernel read it from
  // disk before the write could go ahead, on the app's thread (pwrite64 in __wait_on_buffer, 1-17 s on
  // a busy disk). Appending past the end needs no read. In a lab on a busy disk with the WAL dropped
  // from the cache every 3 s: 90-102 of ~140 writes over 50 ms (15 s frozen in 30 s) before, 1-3 now.
  //
  // Except in memory (a tmpfs folder, DB_RAM_DIR): there a write has no block to read, but appending
  // past the end needs a new page of memory, taken on the app's thread. On a host short of memory that
  // allocation makes the thread free memory itself (direct reclaim), and that can mean writing other
  // programs' memory out to swap and waiting behind the disk: pwrite64 of the WAL in rq_qos_wait, 1-10 s
  // in a lab under a 26 GB burst. A WAL kept at its size writes into pages it already has.
  db.pragma(`journal_size_limit = ${walSizeLimit(file)}`);
  // Temporary files (a statement's own undo journal inside a transaction once it passes 64 KB, big
  // sorts) stay in memory. On disk each was a file created, written and deleted on the app's thread,
  // three filesystem journal entries every task update, each of which waits when the host's disk is busy.
  db.pragma('temp_store = MEMORY');
  db.exec(SCHEMA);
  db.exec(FEEDBACK_SCHEMA);
  dropOldAfter(db);
  db.exec(GRANTS_SCHEMA);
  db.exec(ERRORS_SCHEMA);
  db.exec(QUESTIONS_SCHEMA);
  db.exec(URGENT_SCHEMA); // urgent requests: codes and confirmations the owner gives right now
  db.exec(GATED_SCHEMA); // actions only a person can set off (gated.js)
  db.exec(SECOND_STEP_SCHEMA); // the second sign-in step (secondstep.js)
  db.exec(KEYS_SCHEMA); // keys the agent asked for: names only, never values (keyasks.js)
  db.exec(TOKEN_SCHEMA); // token usage per model call (tokens.js)
  setupVoiceSends(db); // messages waiting for a voice note to be typed up (voicesend.js)
  // Columns added after the first release.
  const addColumn = (table, name, def) => {
    if (!hasColumn(db, table, name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`);
  };
  addColumn('task_runs', 'input', 'TEXT');
  addColumn('task_runs', 'for_user', 'INTEGER'); // whose work it was, so a turn that carries on from it is theirs too
  addColumn('decisions', 'ended_status', 'TEXT'); // how a card that went unanswered ended (feedback.js)
  addColumn('notes', 'act', 'INTEGER NOT NULL DEFAULT 0'); // the finding needs the session to act
  addColumn('notes', 'kept_at', 'INTEGER'); // kept on a Done / Ready for review task's page, no turn
  addColumn('notes', 'from_user', 'INTEGER'); // whose work left it (0: nobody's): the turn it starts is for them, never for whoever was last
  addColumn('notes', 'by_user', 'INTEGER'); // whose doing it is, so a turn it starts later is theirs too
  addColumn('urgent_asks', 'doing', "TEXT NOT NULL DEFAULT '{}'"); // armed requests
  // Which token raised it: a request raised with the urgent-only token is the only kind that token
  // can read, cancel or report on (security).
  addColumn('urgent_asks', 'raised_with', "TEXT NOT NULL DEFAULT 'mcp'");
  // A queued message the owner pushed into the going run (Send now): which run it went to. It stays
  // in the queue until that run ends and its delivery is confirmed, else it goes in the next run.
  addColumn('queued', 'steered_run', 'TEXT');
  // 1 = a routine's note (task_note), not the owner's words: it never changes the task's status.
  addColumn('queued', 'note', 'INTEGER NOT NULL DEFAULT 0');
  // Who wrote it in the app (a person's id), so only they, the task's owner or an admin change it.
  // NULL: written by the agent, a routine or before this was kept.
  addColumn('queued', 'author_id', 'INTEGER');
  addColumn('queued', 'edited_by', 'INTEGER'); // whose the words are now: somebody else changed them, or another person's work left them (0: nobody's)
  // What a person pressed (Approve, Mark as done) while words on the task had not been read yet, and when:
  // told to the agent with those words (tasks.js wordsFirst), then cleared.
  addColumn('tasks', 'pressed_over', 'TEXT');
  addColumn('tasks', 'options', "TEXT NOT NULL DEFAULT '[]'");
  // A brand's other names agents use for it, e.g. its company name: JSON list, set with tag_set.
  addColumn('brands', 'aliases', "TEXT NOT NULL DEFAULT '[]'");
  // A workspace's icon and colour, set with tag_set (or in the seed file).
  addColumn('brands', 'icon', "TEXT NOT NULL DEFAULT ''");
  addColumn('brands', 'colour', "TEXT NOT NULL DEFAULT ''");
  addColumn('brands', 'archived_at', 'INTEGER');
  // The workspace work goes in when nobody has said which (defaultBrand). An install from before this
  // could be chosen used a workspace called Systems where it had one, so that one is marked, once.
  if (!hasColumn(db, 'brands', 'is_default')) {
    addColumn('brands', 'is_default', 'INTEGER NOT NULL DEFAULT 0');
    db.exec("UPDATE brands SET is_default = 1 WHERE id = (SELECT id FROM brands WHERE key = 'SYS' OR name = 'Systems' COLLATE NOCASE ORDER BY key = 'SYS' DESC, sort, id LIMIT 1)");
  }
  addColumn('tasks', 'request', "TEXT NOT NULL DEFAULT ''");
  addColumn('tasks', 'seen_at', 'INTEGER');
  // The Done tab's unread count reads only the unread Done tasks, not all of them (9,700 and
  // growing; every list render counts them).
  addColumn('tasks', 'notify', 'INTEGER NOT NULL DEFAULT 1');
  addColumn('tasks', 'context', "TEXT NOT NULL DEFAULT ''");
  addColumn('tasks', 'action', "TEXT NOT NULL DEFAULT ''");
  addColumn('tasks', 'recent_files', 'TEXT');
  // An upload's place in the conversation: 'request' (sent with the ask or feedback that filed the
  // task, shown in Your request) or 'message' (sent with a later message). The file itself has one
  // home (files/uploads); this only says which message it belongs to.
  if (!hasColumn(db, 'files', 'sent_with')) {
    db.exec('ALTER TABLE files ADD COLUMN sent_with TEXT');
    db.exec(`UPDATE files SET sent_with = CASE
      WHEN id IN (SELECT j.value FROM asks a, json_each(a.files) j WHERE a.ref IS NOT NULL) THEN 'request'
      WHEN name LIKE 'feedback-screenshot-%' THEN 'request'
      ELSE 'message' END
      WHERE source = 'upload' AND task_id IS NOT NULL`);
  }
  // Voice notes typed up: pending / done / failed / off (no speech service), the words,
  // and why it failed.
  addColumn('files', 'transcript_status', 'TEXT');
  addColumn('files', 'transcript', 'TEXT');
  addColumn('files', 'transcript_error', 'TEXT');
  // Which speech-to-text service typed it up (what the assistant is told); null = the own Whisper.
  addColumn('files', 'transcript_by', 'TEXT');
  // Who uploaded a file (a person's id; null for the agent's files and uploads from before this was
  // kept): only they, or an admin, open, send or discard it before it joins a task.
  addColumn('files', 'uploaded_by', 'INTEGER');
  // A zero-byte file on the agent's host is empty, not a picture; ones checked before
  // that was known were marked ok.
  // Run at every start: through an index of just those rows, not the whole files table (6.6 MB).
  db.exec("CREATE INDEX IF NOT EXISTS files_remote_empty ON files(id) WHERE source = 'remote' AND status = 'ok' AND (size = 0 OR mime = 'inode/x-empty')");
  db.exec("UPDATE files INDEXED BY files_remote_empty SET status = 'empty' WHERE source = 'remote' AND status = 'ok' AND (size = 0 OR mime = 'inode/x-empty')");
  addColumn('tasks', 'check_at', 'INTEGER');
  // Waiting: who or what outside it waits on, since when, the date the wait is given up
  // (it then comes to the owner), and, when the main job is delivered, the one outside step left.
  addColumn('tasks', 'waiting_on', "TEXT NOT NULL DEFAULT ''");
  addColumn('tasks', 'waiting_since', 'INTEGER');
  addColumn('tasks', 'give_up_at', 'INTEGER');
  addColumn('tasks', 'done_except', "TEXT NOT NULL DEFAULT ''");
  // Every change to a wait's give-up date, and every time the app put a task back to Waiting, with why.
  db.exec(`CREATE TABLE IF NOT EXISTS waiting_log (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id),
    at INTEGER NOT NULL,
    what TEXT NOT NULL,
    reason TEXT NOT NULL DEFAULT '',
    by TEXT NOT NULL DEFAULT 'assistant'
  )`);
  addColumn('tasks', 'review_requested_at', 'INTEGER');
  // When a task last moved to Done: the Overview counts the work done this week from it. Kept by a
  // trigger, so every path that finishes a task (task_update, Approve, a hold's Drop it) records it.
  // Done tasks from before it was kept take their last change, which for a Done task is its finish.
  if (!hasColumn(db, 'tasks', 'done_at')) {
    db.exec('ALTER TABLE tasks ADD COLUMN done_at INTEGER');
    db.exec("UPDATE tasks SET done_at = updated_at WHERE status = 'done'");
  }
  db.exec(`DROP TRIGGER IF EXISTS tasks_done_at_update;
CREATE TRIGGER tasks_done_at_update AFTER UPDATE OF status ON tasks WHEN NEW.status = 'done' AND OLD.status != 'done'
BEGIN UPDATE tasks SET done_at = COALESCE(NEW.updated_at, CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)) WHERE id = NEW.id; END;
DROP TRIGGER IF EXISTS tasks_done_at_insert;
CREATE TRIGGER tasks_done_at_insert AFTER INSERT ON tasks WHEN NEW.status = 'done' AND NEW.done_at IS NULL
BEGIN UPDATE tasks SET done_at = COALESCE(NEW.updated_at, NEW.created_at) WHERE id = NEW.id; END;`);
  addColumn('tasks', 'needs_at', 'INTEGER');
  // With Ready for review: what the owner's request was for, and how that is now achieved.
  addColumn('tasks', 'purpose', "TEXT NOT NULL DEFAULT ''");
  // 1 while a task's first run waits for a free run slot in Hermes (tasks.js startFirst).
  addColumn('tasks', 'start_pending', 'INTEGER NOT NULL DEFAULT 0');
  // 1 until the task's Hermes session exists. Its id is chosen when the task is filed, so
  // task_create answers at once and the session is made in the background (tasks.js ensureSession).
  addColumn('tasks', 'session_pending', 'INTEGER NOT NULL DEFAULT 0');
  // A turn the app owes the task (carry on, nudge, results, worker, resume) while it waits for
  // Hermes to take it, e.g. through a restart or drain: {kind, input, key} (tasks.js startRun), so
  // an app restart starts it again with the same Idempotency-Key (resume). NULL once it started.
  addColumn('tasks', 'turn_pending', 'TEXT');
  // The request a keyed start was last sent with ({kind, key, sessionId, instructions, author,
  // input}), written just before it goes: Hermes fingerprints the whole request under an
  // Idempotency-Key, so a start resumed after an app restart sends exactly this again (rebuilt
  // instructions would differ and be refused 409). NULL once the start is taken or has failed.
  addColumn('tasks', 'run_sent', 'TEXT');
  // The run rules each task's conversation started on, sent the same on every turn (runrules.js):
  // lines = the text's lines in order, a shared one as [hash] into rule_lines; told = the changes last
  // said to the agent, view = where its view of the conversation started then, hint = the estimate line.
  db.exec(`CREATE TABLE IF NOT EXISTS run_rules (task_id INTEGER PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, session_id TEXT NOT NULL, audience TEXT NOT NULL, lines TEXT NOT NULL,
    told TEXT NOT NULL DEFAULT '', view TEXT NOT NULL DEFAULT '', hint TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL)`);
  db.exec('CREATE TABLE IF NOT EXISTS rule_lines (hash TEXT PRIMARY KEY, text TEXT NOT NULL) WITHOUT ROWID');
  // How important the task is when run slots are limited: high, normal or low (slots.js).
  addColumn('tasks', 'priority', "TEXT NOT NULL DEFAULT 'normal'");
  // Work for the stronger model (strong.js): strong = its turns run on it; strong_go = marked during a
  // turn, so the next one starts as that ends; strong_miss = the model that answered the last turn
  // instead, when the stronger one was not available. On a run: it was asked to run on it.
  addColumn('tasks', 'strong', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('tasks', 'strong_go', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('tasks', 'strong_miss', "TEXT NOT NULL DEFAULT ''");
  addColumn('task_runs', 'strong', 'INTEGER NOT NULL DEFAULT 0');
  // With an action: the wider approval the assistant offers for repeat asks of it (grants.js):
  // 'task' or 'today', shown as one more button; empty = the usual one-off approval.
  addColumn('tasks', 'grant_offer', "TEXT NOT NULL DEFAULT ''");
  // When words from the Ask box last reached the task while its card stayed open (tasks.js message, aside).
  addColumn('tasks', 'aside_at', 'INTEGER');
  // The live view of the browser the assistant is working in (a Browserbase session), shown on the
  // task page so the owner can watch it and take over a human-only step.
  addColumn('tasks', 'browser_url', "TEXT NOT NULL DEFAULT ''");
  // A routine's priority in the same line: its runs wait as work the app did not get
  // from the owner, at this priority.
  addColumn('task_types', 'priority', "TEXT NOT NULL DEFAULT 'normal'");
  // Set while one of the task's turns waits in line for a free run slot (slots.js); cleared when it
  // goes, and at start-up (the turns that were waiting are started again by resume).
  addColumn('tasks', 'slot_wait_since', 'INTEGER');
  // The few tasks waiting for a slot, for the start-up reset (tasks.js): not every task (19.6 MB).
  db.exec('CREATE INDEX IF NOT EXISTS tasks_slot_wait ON tasks(id) WHERE slot_wait_since IS NOT NULL');
  // When the agent last said the card already up still stands (task_update with that status again), so it
  // stays with the owner while the turn goes on (atWork).
  addColumn('tasks', 'card_ok_at', 'INTEGER');
  // The task's place in that line when the owner moved it up or down (slots.js moveInLine):
  // kept through a restart of the app, forgotten once it goes or is paused. NULL: by priority and time.
  addColumn('tasks', 'line_key', 'REAL');
  // The Ask box ask whose intake filed a task, as soon as task_create(ask=...) files it (ask.js).
  addColumn('asks', 'filed_ref', 'TEXT');
  // Teams on: the team chosen for an ask, and whether it is private (teams.js askPlace).
  addColumn('asks', 'team_id', 'INTEGER');
  addColumn('asks', 'own', 'INTEGER');
  // A task made the moment its words were sent from the Ask box, while the intake works out where it
  // belongs: that ask's id (tasks.js holdAsk). NULL once it is filed.
  addColumn('tasks', 'sorting', 'TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS tasks_sorting ON tasks(sorting) WHERE sorting IS NOT NULL');
  // The ref such a task had until it was filed, and the task it is now, so its link keeps working.
  db.exec('CREATE TABLE IF NOT EXISTS moved_refs (ref TEXT PRIMARY KEY COLLATE NOCASE, task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE)');
  db.exec('CREATE INDEX IF NOT EXISTS moved_refs_task ON moved_refs(task_id)');
  // Shown on the Ask card while it waits for Claude (rate-limited).
  addColumn('asks', 'note', 'TEXT');
  // The rules an ask's start was last sent with, {key, rules} (ask.js startAsk): a start resumed
  // after an app restart sends them again unchanged, since Hermes refuses a changed request under
  // a key it already took (409).
  addColumn('asks', 'sent_rules', 'TEXT');
  // 1 once the ask's files went with its words into a task that was there before it (mcp.js task_message).
  addColumn('asks', 'files_sent', 'INTEGER NOT NULL DEFAULT 0');
  // A task filed from a reply in the Ask box: the earlier exchange it continued, shown above the
  // owner's words on the task ([{who: 'owner'|'assistant', text}], JSON). NULL otherwise.
  addColumn('tasks', 'request_thread', 'TEXT');
  // Snoozed by the owner: off Needs you until this time (snooze.js).
  addColumn('tasks', 'snoozed_until', 'INTEGER');
  // Pause / Delay (pause.js): when it was paused, until when (null = until resumed), what was going on.
  addColumn('tasks', 'paused_at', 'INTEGER');
  addColumn('tasks', 'paused_until', 'INTEGER');
  addColumn('tasks', 'paused_note', 'TEXT');
  // Hold check: when an open-ended pause comes back to the owner, and when it did.
  addColumn('tasks', 'hold_check_at', 'INTEGER');
  addColumn('tasks', 'hold_asked_at', 'INTEGER');
  // Pauses made before the hold check existed get theirs: a week after they started (one already
  // past comes back at once), so none stays held unseen.
  for (const r of db.prepare('SELECT id, paused_at FROM tasks WHERE paused_at IS NOT NULL AND paused_until IS NULL AND hold_check_at IS NULL').all()) {
    db.prepare('UPDATE tasks SET hold_check_at = ? WHERE id = ?').run(holdCheckAt(r.paused_at), r.id);
  }
  addColumn('tasks', 'resumed_at', 'INTEGER');
  // Explicit owner Resume/message, never a delay wake or bulk assistant restoration.
  addColumn('tasks', 'owner_resumed_at', 'INTEGER');
  // The owner pressed Run now; kept until a turn of the task really ends (a restart
  // cutting it, or the app restarting, never loses it).
  addColumn('tasks', 'run_now_at', 'INTEGER');
  addColumn('tasks', 'strip_at', 'INTEGER');
  db.prepare("UPDATE tasks SET needs_at = updated_at WHERE status = 'needs_you' AND needs_at IS NULL").run();
  addColumn('task_runs', 'outcome', 'TEXT');
  addColumn('task_runs', 'review_before', 'TEXT');
  // An owner-message run on a Waiting task: the Waiting it had, so a reply that leaves it Working
  // with nothing running puts it back.
  addColumn('task_runs', 'status_before', 'TEXT');
  // The Hermes gateway process the run started under: a different one when the run ends means a
  // restart cut it, even when the forced exit came before Hermes wrote its notice.
  addColumn('task_runs', 'gateway_pid', 'INTEGER');
  // The run failed because the agent's own software broke, not over the task (tasks.js waitOutFault).
  addColumn('task_runs', 'agent_fault', 'INTEGER NOT NULL DEFAULT 0');
  // The stop a pause or Mark as done still owes the task's work, until its agent has taken it (tasks.js sendStop).
  addColumn('tasks', 'stopping', 'TEXT');
  // The Waiting a task had when the owner's message reopened it, until that message's run starts.
  addColumn('tasks', 'reopened_from', 'TEXT');
  // The wait a Waiting task had when its own worker started and moved it to Working.
  addColumn('tasks', 'held_wait', 'TEXT');
  addColumn('tasks', 'of_nobody', 'INTEGER'); // made by a turn with nobody behind it: its first turn is nobody's too, never its lead's
  // What a task let go from a pause is owed until its turn is on its way (tasks.js unpause):
  // { info, via, checks } as JSON, so an app that stops in between still carries it on.
  addColumn('tasks', 'carry_on', 'TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS tasks_carry_on ON tasks(id) WHERE carry_on IS NOT NULL');
  // Waiting for an AI account to be connected (tasks.js aiWait): { since, first } as JSON.
  addColumn('tasks', 'ai_wait', 'TEXT');
  // A test task an automated check filed: never in the owner's lists, counts or alerts.
  addColumn('tasks', 'test', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('cron_runs', 'files_json', 'TEXT');
  // When the run's work began (seconds): later than started_at when it first waited in line for a slot.
  addColumn('cron_runs', 'began_at', 'REAL');
  // When a worker's final state and times were recorded; settled workers are not polled again.
  addColumn('workers', 'settled_at', 'INTEGER');
  // A settled helper's files for the card strip, worked out once from its finished transcript
  // (JSON: k = parser + settled time it was read for, files, made). Kept so the strip never reads it again.
  addColumn('workers', 'strip_work', 'TEXT');
  // Background process workers: when the process started (ms; tells it from a later one given the
  // same PID) and, for a hermes -z run, the Hermes session it writes (its steps and its end).
  addColumn('workers', 'proc_start', 'INTEGER');
  addColumn('workers', 'run_session', 'TEXT');
  // Live state: every hermes -z run a process started (JSON list; one that outlives its
  // launcher is still followed), when it was last active and what Hermes says it is doing, what it
  // declared at attach (a progress file, how many items, when it should end) and how far it is,
  // which attention its task was last given a turn for (quiet:<since> / overrun:<at> / cut:<at>),
  // and when its line was last redrawn.
  addColumn('workers', 'run_sessions', 'TEXT');
  addColumn('workers', 'active_at', 'INTEGER');
  addColumn('workers', 'doing', 'TEXT');
  addColumn('workers', 'progress_path', 'TEXT');
  addColumn('workers', 'total', 'INTEGER');
  addColumn('workers', 'done', 'INTEGER');
  addColumn('workers', 'last_item', 'TEXT');
  addColumn('workers', 'expected_end', 'INTEGER');
  addColumn('workers', 'alerted', 'TEXT');
  addColumn('workers', 'drawn_at', 'INTEGER');
  // When the app last read the worker through to its live state, whether it is queued on a
  // lock, the attention it needs as of that read (what the list rows count), and when its task was
  // last given a look for it.
  addColumn('workers', 'read_at', 'INTEGER');
  addColumn('workers', 'waiting', 'TEXT');
  addColumn('workers', 'attention', 'TEXT');
  addColumn('workers', 'alerted_at', 'INTEGER');
  // A send for review refused while this scheduled check was mid-run: the task gets a
  // turn when that run ends, so it can send it again. Cleared once that turn starts or it leaves Working.
  addColumn('workers', 'review_held_at', 'INTEGER');
  // The review itself (its task_update fields), applied by the app when that run ends.
  addColumn('workers', 'review_held_args', 'TEXT');
  // A recurring scheduled check's first run after it was attached woke its task.
  addColumn('workers', 'first_run_at', 'INTEGER');
  // The device's service worker understands clear-up pushes (it has reported its tray).
  addColumn('push_subs', 'clears', 'INTEGER NOT NULL DEFAULT 0');
  addColumn('push_subs', 'device', 'TEXT'); // e.g. "Android Chrome", from its tray reports
  if (migrateProjects(db)) db.exec(SCHEMA); // the rebuilt tables get their indexes back
  // The first tags release kept one tag per old project link.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_links'").get()) {
    db.exec('INSERT OR IGNORE INTO project_link_tags (project_id, tag_id) SELECT project_id, tag_id FROM project_links; DROP TABLE project_links;');
  }
  ensureBrandTags(db);
  // Projects (after the old migration above, which drops an old-style projects table).
  setupProjects(db);
  // The owner's standing strategy per brand and for the whole group (strategy.js).
  setupStrategy(db);
  // The processes, each a map of steps over live routines and tasks (processes.js).
  setupProcesses(db);
  // Every run on every agent with what it used, and other agents' routines (runs.js).
  setupRuns(db);
  // Readable links: a short code per routine and per run.
  setupLinkCodes(db, 'task_types');
  setupLinkCodes(db, 'error_groups');
  setupRunLinks(db);
  // Routine runs as tasks (runtasks.js).
  setupRunTasks(db);
  // People, access, and each task's owner, worker and watchers (people.js).
  setupPeople(db);
  setupTeams(db);
  setupTeamUse(db);
  setupAiPeople(db); // whose each AI account is (aipeople.js)
  setupKnows(db);
  setupRepeats(db);
  setupPersonSet(db);
  // Each person's own settings: the account owner's old quiet hours move into theirs.
  migrateQuiet(db);
  // Connections to outside services and agents, keys sealed (connections.js).
  db.exec(CONNECTIONS_SCHEMA);
  // The phone apps' devices, for notifications through the push relay (nativeapp.js).
  db.exec(NATIVE_SCHEMA);
  addColumn('native_devices', 'buttons', 'INTEGER NOT NULL DEFAULT 0'); // its app can show an alert's buttons
  db.exec(ALERT_ACTIONS_SCHEMA); // the buttons on alerts already sent (alertactions.js)
  // delegate_task's own ids for a helper (sa-N-xxxxxxxx) and its delegation id (deleg_xxxxxxxx),
  // mapped to the helper's real session as its events arrive, so an attach by either id lands on
  // the real helper instead of making a second row that never resolves.
  // A task's chat started again clean: the one before it, which the page still shows and the agent no longer holds.
  db.exec('CREATE TABLE IF NOT EXISTS chat_before (session_id TEXT PRIMARY KEY, earlier_id TEXT NOT NULL)');
  db.exec('CREATE TABLE IF NOT EXISTS subagent_ids (subagent_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, delegation_id TEXT, task_id INTEGER, created_at INTEGER NOT NULL)');
  db.exec('CREATE INDEX IF NOT EXISTS subagent_ids_delegation ON subagent_ids (delegation_id)');
  queuedIdsOnce(db);
  // "Which task owns this session?" The usage sync asks it for every session it attributes
  // and every call it reads, and the labeller for every freshly worded step. Unindexed, each one
  // scanned every task (~11 ms at 9k tasks, wide rows) or worker, so one usage sync every two minutes
  // held the server's only thread for 5-13 s: every page, stream and heartbeat stalled with it.
  db.exec(`CREATE INDEX IF NOT EXISTS tasks_session ON tasks(session_id);
    CREATE INDEX IF NOT EXISTS workers_source ON workers(source_id);
    CREATE INDEX IF NOT EXISTS workers_run_session ON workers(run_session);
    CREATE INDEX IF NOT EXISTS asks_session ON asks(session_id);
    CREATE INDEX IF NOT EXISTS subagent_ids_session ON subagent_ids(session_id);
    CREATE INDEX IF NOT EXISTS queued_task ON queued(task_id, steered_run);
    CREATE INDEX IF NOT EXISTS notes_task ON notes(task_id);
    CREATE INDEX IF NOT EXISTS waiting_log_task ON waiting_log(task_id, id);`);
  // The background passes read only the rows they look for. Every minute the snooze,
  // delay and hold wakers, the review sweep and worker discovery (every 20 s) each read the whole
  // tasks table to find a few snoozed, paused, open or recently active tasks, and the cron checks
  // walked every run of every job: about 35,000 pages a pass. The 20 MB tasks table is bigger than
  // SQLite's own cache, so each pass pushed the rest out and read it all again from the host, and
  // when the host had evicted those pages (memory pressure, a busy disk) the app's only thread
  // waited on the disk for 1-1.7 s. Small partial indexes hold just the rows each one
  // wants, so a pass reads a few pages and they stay in SQLite's cache.
  // Since replaced: tasks_open (status) by tasks_open_refs, which the workers' settle joins read alone.
  db.exec('DROP INDEX IF EXISTS tasks_open');
  db.exec(`CREATE INDEX IF NOT EXISTS tasks_open_refs ON tasks(status, ref, session_id) WHERE status != 'done';
    CREATE INDEX IF NOT EXISTS tasks_session_updated ON tasks(updated_at, ref, session_id) WHERE session_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS tasks_snoozed ON tasks(snoozed_until) WHERE snoozed_until IS NOT NULL;
    CREATE INDEX IF NOT EXISTS tasks_paused ON tasks(paused_until) WHERE paused_at IS NOT NULL;
    CREATE INDEX IF NOT EXISTS cron_runs_unchecked ON cron_runs(started_at) WHERE checked = 0;
    CREATE INDEX IF NOT EXISTS cron_runs_no_files ON cron_runs(started_at) WHERE files_json IS NULL;
    CREATE INDEX IF NOT EXISTS cron_runs_open ON cron_runs(cron_job_id, started_at) WHERE ended_at IS NULL;
    CREATE INDEX IF NOT EXISTS notes_undelivered ON notes(id) WHERE delivered_at IS NULL AND kept_at IS NULL;
    CREATE INDEX IF NOT EXISTS workers_reopen ON workers(id) WHERE status = 'finished' AND manual = 0 AND kind IN ('claude_code', 'codex');
    CREATE INDEX IF NOT EXISTS files_task ON files(task_id, source);
    CREATE INDEX IF NOT EXISTS task_runs_kind ON task_runs(task_id, kind, created_at);
    CREATE INDEX IF NOT EXISTS workers_cron ON workers(task_id) WHERE kind = 'cron_job';
    CREATE INDEX IF NOT EXISTS workers_unsettled ON workers(task_id) WHERE settled_at IS NULL;`);
  db.exec('DROP INDEX IF EXISTS workers_polled');
  // task_runs_task_end (the schema) carries each turn's end, so when a task last moved is read from
  // the index alone: through the old one every turn of a busy task was read, 0.9 MB each.
  db.exec('DROP INDEX IF EXISTS task_runs_task');
  // Helpers attached by a provisional id (sa-…) that never became a session: duplicates of the
  // real helper rows, left reading as running (fixed in workers.js fromEvent).
  db.exec("CREATE INDEX IF NOT EXISTS workers_provisional ON workers(id) WHERE kind = 'hermes_subagent' AND source_id LIKE 'sa-%'");
  db.exec("DELETE FROM workers WHERE kind = 'hermes_subagent' AND source_id LIKE 'sa-%'");
  // Task lists pick their tasks from these alone: status, run_key and type sit
  // beside updated_at, so a list by tag, project, type or search walks the newest first, tests each
  // task without reading its row and stops at the limit. Through tasks_status/tasks_updated a tag
  // list read and priced every task with the tag (18 MB from disk for Systems) and a done list read
  // every done row to see whether it was a routine run.
  // test and deleted_at sit there too: lists leave those tasks out without reading their rows.
  for (const name of ['tasks_list', 'tasks_by_status', 'tasks_unread_done', 'tasks_done_at']) {
    const cols = db.prepare(`PRAGMA index_info(${name})`).all().map((c) => c.name);
    if (cols.length && !cols.includes('deleted_at')) db.exec(`DROP INDEX ${name}`);
  }
  // Finished work that is not a routine's run, by when it finished (chatcards.js newestBack).
  db.exec("CREATE INDEX IF NOT EXISTS tasks_done_own ON tasks(done_at, test, deleted_at) WHERE status = 'done' AND run_key IS NULL");
  // The Done list, newest finished first, carrying what a list tests as the others do.
  db.exec("CREATE INDEX IF NOT EXISTS tasks_done_at ON tasks(done_at, status, run_key, task_type_id, test, deleted_at) WHERE status = 'done'");
  db.exec(`CREATE INDEX IF NOT EXISTS tasks_list ON tasks(updated_at, status, run_key, task_type_id, test, deleted_at);
    CREATE INDEX IF NOT EXISTS tasks_by_status ON tasks(status, updated_at, run_key, task_type_id, test, deleted_at);
    CREATE INDEX IF NOT EXISTS tasks_unread_done ON tasks(updated_at, seen_at, test, deleted_at) WHERE status = 'done' AND updated_at > COALESCE(seen_at, 0);`);
  // A task page adds up what its attached scheduled checks used since they were attached (taskUsage).
  // Carrying tokens and cost, the sum reads the index alone: through runs_job it read every run's row
  // (usage detail included), 15 MB from disk for one busy routine's 8,200 runs on each refresh.
  db.exec('CREATE INDEX IF NOT EXISTS runs_job_usage ON runs(job_id, started_at, tokens, cost)');
  setupTaskText(db);
  // What the page showed and later replaced: notes, results, summaries (shown.js).
  setupShown(db, { getMeta, setMeta });
  // How far each Working task is and when it should be done (estimates.js).
  setupEstimates(db, { getMeta, setMeta });
  noteKeys(db.prepare('SELECT key FROM brands').all().map((b) => b.key));
  filesByFolderOnce(db);
  return db;
}

function hasColumn(db, table, name) {
  return db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name);
}

export function getMeta(db, key) {
  return db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
}

export function setMeta(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
}

// Project names that say nothing a brand tag doesn't already say.
const GENERIC = new Set(['general', 'unsorted', 'misc', 'miscellaneous', 'other', 'others', 'inbox', 'default', 'none', 'admin', 'various']);
export const genericName = (name, brandName = '') => {
  const n = String(name || '').trim().toLowerCase();
  return !n || GENERIC.has(n) || n === String(brandName).trim().toLowerCase();
};

// One-time move from brand > project to tags: every project becomes a reference tag on
// its tasks and routines (generic names are skipped), then the project columns go.
function migrateProjects(db) {
  if (!hasColumn(db, 'tasks', 'project_id') && !hasColumn(db, 'task_types', 'project_id')) return false;
  db.pragma('foreign_keys = OFF');
  try {
    db.transaction(() => {
      ensureBrandTags(db);
      const hasProjects = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'projects'").get();
      const projects = hasProjects ? db.prepare('SELECT p.*, b.name AS brand_name FROM projects p JOIN brands b ON b.id = p.brand_id').all() : [];
      const tagOf = new Map();
      const used = (col, table) => (hasColumn(db, table, col) ? db.prepare(`SELECT DISTINCT ${col} AS id FROM ${table}`).all().map((r) => r.id) : []);
      const inUse = new Set([...used('project_id', 'tasks'), ...used('project_id', 'task_types')]);
      for (const p of projects) {
        // Empty projects become no tag; their old links open the brand.
        const tag = genericName(p.name, p.brand_name) || !inUse.has(p.id) ? null : ensureTag(db, p.name, 'ref');
        tagOf.set(p.id, { brandTag: brandTag(db, p.brand_id), tag });
        for (const t of [brandTag(db, p.brand_id), tag].filter(Boolean)) db.prepare('INSERT OR IGNORE INTO project_link_tags (project_id, tag_id) VALUES (?, ?)').run(p.id, t.id);
      }
      if (hasColumn(db, 'tasks', 'project_id')) {
        for (const t of db.prepare('SELECT id, brand_id, project_id FROM tasks').all()) {
          addTags(db, 'task', t.id, [brandTag(db, t.brand_id), tagOf.get(t.project_id)?.tag].filter(Boolean));
        }
      }
      if (hasColumn(db, 'task_types', 'project_id')) {
        for (const tt of db.prepare('SELECT id, project_id FROM task_types').all()) {
          const m = tagOf.get(tt.project_id);
          addTags(db, 'type', tt.id, [m?.brandTag || brandTag(db, defaultBrand(db).id), m?.tag].filter(Boolean));
        }
      }
      rebuildWithout(db, 'task_types', 'project_id');
      rebuildWithout(db, 'tasks', 'project_id');
      db.exec('DROP TABLE IF EXISTS projects');
      const bad = db.pragma('foreign_key_check');
      if (bad.length) throw new Error(`tags migration left ${bad.length} broken references`);
    })();
  } finally {
    db.pragma('foreign_keys = ON');
  }
  return true;
}

// A waiting message's id is never used again. The queue empties all the time and a plain
// INTEGER PRIMARY KEY hands a freed id straight back out, so a page still showing a message that had
// gone could cancel or edit the next one. An older database is rebuilt once with AUTOINCREMENT
// (nothing refers to this table), its next id past every one still on record; at least 1000, since
// cancelled messages leave no record of theirs.
function queuedIdsOnce(db) {
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'queued'").get();
  if (/AUTOINCREMENT/i.test(sql)) return;
  db.transaction(() => {
    const cols = db.prepare('PRAGMA table_info(queued)').all().map((c) => c.name).join(', ');
    db.exec(sql.replace(/^CREATE TABLE\s+"?queued"?/i, 'CREATE TABLE queued_new').replace(/id INTEGER PRIMARY KEY/i, '$& AUTOINCREMENT'));
    db.exec(`INSERT INTO queued_new (${cols}) SELECT ${cols} FROM queued; DROP TABLE queued; ALTER TABLE queued_new RENAME TO queued;`);
    db.exec(`DELETE FROM sqlite_sequence WHERE name = 'queued';
      INSERT INTO sqlite_sequence (name, seq) SELECT 'queued', MAX(1000, COALESCE((SELECT MAX(id) FROM queued), 0), COALESCE((SELECT MAX(queued_id) FROM sent_now), 0));`);
  })();
}

// Files seen before a key with a number in it was recognised (refs.js): the folder of ABC2-12 read as
// ABC-2's, so its files were recorded as that task's or nobody's. Once, each goes to its own.
function filesByFolderOnce(db) {
  if (getMeta(db, 'files_by_folder')) return;
  if (otherKeys().length) {
    const set = db.prepare('UPDATE files SET task_id = ? WHERE id = ?');
    const byRef = db.prepare('SELECT id FROM tasks WHERE ref = ? COLLATE NOCASE');
    const isOther = new Set(otherKeys());
    let n = 0;
    db.transaction(() => {
      for (const f of db.prepare("SELECT f.id, f.path, t.ref FROM files f LEFT JOIN tasks t ON t.id = f.task_id WHERE f.source = 'remote' AND f.path LIKE '%/tmp/%'").all()) {
        const m = /\/tmp\/([A-Za-z0-9][\w.-]{0,40})(?=\/)/.exec(f.path);
        const ref = m && folderRefs(m[1]).find((r) => isOther.has(r.slice(0, r.lastIndexOf('-'))));
        // ABC2-12's file: moved when nobody has it, or ABC-2 does.
        if (!ref || (f.ref && f.ref !== ref.replace(/^(\D+)(\d+)-\d+$/, '$1-$2'))) continue;
        const t = byRef.get(ref);
        if (t) n += set.run(t.id, f.id).changes;
      }
    })();
    if (n) console.log(`files: ${n} recorded under the task whose folder they are in`);
  }
  setMeta(db, 'files_by_folder', '1');
}

// SQLite cannot drop a column that is a foreign key, so the table is rebuilt without it.
function rebuildWithout(db, table, col) {
  if (!hasColumn(db, table, col)) return;
  const { sql } = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name).filter((c) => c !== col).join(', ');
  const next = sql.replace(new RegExp(`\\n?[ \\t]*${col}\\s[^,\\n]*,`), '').replace(/^CREATE TABLE\s+"?\w+"?/i, `CREATE TABLE ${table}_new`);
  if (new RegExp(`\\b${col}\\b`).test(next)) throw new Error(`could not remove ${table}.${col}`);
  db.exec(next);
  db.exec(`INSERT INTO ${table}_new (${cols}) SELECT ${cols} FROM ${table}`);
  db.exec(`DROP TABLE ${table}`);
  db.exec(`ALTER TABLE ${table}_new RENAME TO ${table}`);
}

// Seed import runs once; afterwards the app's DB is the source of truth.
// { brands: [{ key, name, default }], tags: [{ name, kind }], task_types: [{ cron_job_id, brand, tags, project, name }] }
export function importSeed(db, seed) {
  if (getMeta(db, 'seeded')) return false;
  db.transaction(() => {
    (seed.brands || []).forEach((b, i) => {
      db.prepare('INSERT OR IGNORE INTO brands (key, name, sort, icon, colour, is_default) VALUES (?, ?, ?, ?, ?, ?)').run(b.key, b.name, i, checkIcon(b.icon), checkColour(b.colour), b.default ? 1 : 0);
      brandTag(db, db.prepare('SELECT id FROM brands WHERE key = ?').get(b.key).id);
    });
    for (const t of seed.tags || []) if (t.kind !== 'ref') ensureTag(db, t.name, t.kind);
    for (const t of seed.task_types || []) {
      const brand = findBrand(db, t.brand) || defaultBrand(db);
      const info = db.prepare('INSERT OR IGNORE INTO task_types (name, cron_job_id) VALUES (?, ?)').run(t.name, t.cron_job_id);
      if (!info.changes) continue;
      // Brands and types of work are tags; a client, event or site name is the routine's project.
      const tags = (t.tags || []).map((n) => findTag(db, n)).filter((x) => x && x.kind !== 'ref');
      const project = (genericName(t.project, brand.name) ? null : t.project) || (t.tags || []).find((n) => !tags.some((x) => x.id === findTag(db, n)?.id)) || null;
      addTags(db, 'type', info.lastInsertRowid, [brandTag(db, brand.id), ...tags]);
      fileType(db, info.lastInsertRowid, project);
    }
    setMeta(db, 'seeded', new Date().toISOString());
  })();
  noteKeys((seed.brands || []).map((b) => b.key));
  return true;
}

// --- Brands ------------------------------------------------------------------

// A brand by its key, slug, name or another of its recorded names, "&" and punctuation aside. The one
// exact lookup writes use; names people make up around it are lookup.js's, for reading only.
export function findBrand(db, keyOrName) {
  const s = String(keyOrName || '').trim();
  if (!s) return null;
  const b =
    db.prepare('SELECT * FROM brands WHERE key = ? COLLATE NOCASE OR name = ? COLLATE NOCASE').get(s, s) ||
    db.prepare('SELECT b.* FROM brands b JOIN tags tg ON tg.brand_id = b.id WHERE tg.slug = ?').get(slugify(s)) ||
    onlyOne(nameKey(s) ? db.prepare('SELECT * FROM brands ORDER BY sort, id').all().filter((x) => [x.name, ...brandAliases(x)].some((a) => nameKey(a) === nameKey(s))) : []) ||
    null;
  // A workspace outside a limited agent's own is not found by its calls (projectscope.js).
  return b && brandInView(b.id) ? b : null;
}

const onlyOne = (rows) => (rows.length === 1 ? rows[0] : null);

// Words only, so "H&C Trading", "h-and-c-trading" and "hc-trading" are the same name.
export const nameKey = (s) => String(s ?? '').toLowerCase().replace(/&|\band\b/g, ' ').replace(/[^a-z0-9]/g, '');

// A brand's other names: what agents call it besides its name, e.g. the company's legal name.
export function brandAliases(b) {
  try {
    const a = JSON.parse(b?.aliases || '[]');
    return Array.isArray(a) ? a.map(String) : [];
  } catch {
    return [];
  }
}

// The one rule for where work goes when nobody has said which workspace: new scheduled jobs, an ask
// the agent couldn't file, and the app's own chats about everything. It is the workspace an admin chose
// (Admin settings, Time and language), else the first in the sidebar. An archived one is passed over.
// Never look for a workspace by a name or key here: every install has its own.
export function defaultBrand(db) {
  return db.prepare('SELECT * FROM brands ORDER BY archived_at IS NOT NULL, is_default DESC, sort, id LIMIT 1').get();
}

// Choose it; nothing = back to the first in the sidebar.
export function setDefaultBrand(db, id = null) {
  const b = id ? db.prepare('SELECT id FROM brands WHERE id = ? AND archived_at IS NULL').get(Number(id)) : null;
  if (id && !b) throw Object.assign(new Error('That workspace has gone. Choose another.'), { status: 400 });
  db.prepare('UPDATE brands SET is_default = (id = ?)').run(b?.id ?? 0);
}

function newBrandKey(db, name) {
  const words = String(name).toUpperCase().replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  let base = (words.length > 1 ? words.map((w) => w[0]).join('') : words[0] || 'B').slice(0, 4);
  if (base.length < 2) base = (words[0] || 'BR').slice(0, 3);
  let key = base;
  // ASK is the Ask box's own, for a task not yet filed in a workspace (tasks.js holdAsk).
  for (let i = 2; key === 'ASK' || db.prepare('SELECT 1 FROM brands WHERE key = ?').get(key); i++) key = `${base.slice(0, 3)}${i}`;
  return key;
}

function createBrand(db, name) {
  const sort = db.prepare('SELECT COALESCE(MAX(sort), -1) + 1 AS s FROM brands').get().s;
  const key = newBrandKey(db, name);
  const info = db.prepare('INSERT INTO brands (key, name, sort) VALUES (?, ?, ?)').run(key, name, sort);
  noteKeys([key]);
  // Teams on: a new workspace is a team nobody but the owners is in, until they put people in it.
  if (teamsOn(db)) db.prepare('INSERT OR IGNORE INTO teams (brand_id) VALUES (?)').run(info.lastInsertRowid); // closed, whoever made it: open is a person's choice (teams.js)
  return db.prepare('SELECT * FROM brands WHERE id = ?').get(info.lastInsertRowid);
}

export function nextRef(db, brandId) {
  const b = db.prepare('UPDATE brands SET next_num = next_num + 1 WHERE id = ? RETURNING key, next_num - 1 AS num').get(brandId);
  return `${b.key}-${b.num}`;
}

// --- Tags --------------------------------------------------------------------

export const slugify = (s) =>
  String(s ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

export const TAG_NAME_MAX = 40;
export const BRAND_ALIAS_MAX = 80;
export const cleanTagName = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, TAG_NAME_MAX).trim();

// A tag by name, slug or (for brands) brand key.
export function findTag(db, s) {
  const n = cleanTagName(s);
  if (!n) return null;
  const t =
    db.prepare('SELECT * FROM tags WHERE name = ? COLLATE NOCASE OR slug = ?').get(n, slugify(n)) ||
    db.prepare('SELECT tg.* FROM tags tg JOIN brands b ON b.id = tg.brand_id WHERE b.key = ? COLLATE NOCASE').get(n) ||
    null;
  return t && (t.brand_id == null || brandInView(t.brand_id)) ? t : null;
}

export const uniqueTagSlug = (db, name, selfId) => uniqueSlug(db, name, selfId);
function uniqueSlug(db, name, selfId = 0) {
  const base = slugify(name) || 'tag';
  let slug = base;
  for (let i = 2; db.prepare('SELECT 1 FROM tags WHERE slug = ? AND id != ?').get(slug, selfId); i++) slug = `${base}-${i}`;
  return slug;
}

// An existing tag, else a new one of this kind (a new brand gets its own ref key).
export function ensureTag(db, name, kind = 'ref') {
  const existing = findTag(db, name);
  if (existing) return existing;
  if (!TAG_KINDS.includes(kind)) throw new Error(`Unknown tag kind "${kind}": use brand, work or ref.`);
  const n = cleanTagName(name);
  if (!n) throw new Error('A tag needs a name.');
  const brandId = kind === 'brand' ? createBrand(db, n).id : null;
  const info = db.prepare('INSERT INTO tags (name, slug, kind, brand_id, created_at) VALUES (?, ?, ?, ?, ?)').run(n, uniqueSlug(db, n), kind, brandId, now());
  return db.prepare('SELECT * FROM tags WHERE id = ?').get(info.lastInsertRowid);
}

// The brand tag of a brands row (made on first use).
// The chats a conversation was started again from, oldest first.
export function chatsBefore(db, sessionId) {
  const out = [];
  for (let id = String(sessionId); out.length < 50; ) {
    const r = db.prepare('SELECT earlier_id FROM chat_before WHERE session_id = ?').get(id);
    if (!r || out.includes(r.earlier_id)) break;
    out.unshift((id = r.earlier_id));
  }
  return out;
}
export function brandTag(db, brandId) {
  const t = db.prepare('SELECT * FROM tags WHERE brand_id = ?').get(brandId);
  if (t) return t;
  const b = db.prepare('SELECT * FROM brands WHERE id = ?').get(brandId);
  const same = db.prepare('SELECT * FROM tags WHERE name = ? COLLATE NOCASE').get(b.name);
  if (same) db.prepare("UPDATE tags SET kind = 'brand', brand_id = ? WHERE id = ?").run(b.id, same.id);
  else db.prepare("INSERT INTO tags (name, slug, kind, brand_id, created_at) VALUES (?, ?, 'brand', ?, ?)").run(b.name, uniqueSlug(db, b.name), b.id, now());
  return db.prepare('SELECT * FROM tags WHERE brand_id = ?').get(brandId);
}

export function ensureBrandTags(db) {
  for (const b of db.prepare('SELECT id FROM brands').all()) brandTag(db, b.id);
}

const LINKS = { task: ['task_tags', 'task_id'], type: ['type_tags', 'type_id'] };

export function addTags(db, which, id, tags) {
  const [table, col] = LINKS[which];
  let pos = db.prepare(`SELECT COALESCE(MAX(pos), -1) + 1 AS p FROM ${table} WHERE ${col} = ?`).get(id).p;
  for (const t of tags) {
    if (db.prepare(`INSERT OR IGNORE INTO ${table} (${col}, tag_id, pos) VALUES (?, ?, ?)`).run(id, t.id, pos).changes) pos++;
  }
}

export function removeTags(db, which, id, tags) {
  const [table, col] = LINKS[which];
  for (const t of tags) db.prepare(`DELETE FROM ${table} WHERE ${col} = ? AND tag_id = ?`).run(id, t.id);
  pruneTags(db, tags.map((t) => t.id));
}

export function setTags(db, which, id, tags) {
  const [table, col] = LINKS[which];
  const before = db.prepare(`SELECT tag_id FROM ${table} WHERE ${col} = ?`).all(id).map((r) => r.tag_id);
  db.prepare(`DELETE FROM ${table} WHERE ${col} = ?`).run(id);
  addTags(db, which, id, tags);
  pruneTags(db, before);
}

// A reference nothing uses any more is gone; brands and types of work stay (the short list to reuse).
export function pruneTags(db, ids) {
  for (const id of ids) {
    db.prepare("DELETE FROM tags WHERE id = ? AND kind = 'ref' AND NOT EXISTS (SELECT 1 FROM task_tags WHERE tag_id = ?) AND NOT EXISTS (SELECT 1 FROM type_tags WHERE tag_id = ?)").run(id, id, id);
  }
}

// Tag names to tags: existing ones are reused (by name, slug or brand key); new names become
// tags of this kind (references by default). Returns the tags and the names that were new.
export function resolveTags(db, list, { create = true, kind = 'ref' } = {}) {
  const tags = [];
  const created = [];
  for (const raw of list || []) {
    const n = cleanTagName(raw);
    if (!n) continue;
    let t = findTag(db, n);
    if (!t) {
      if (!create) throw new Error(`No tag "${n}". tags_list shows the tags.`);
      t = ensureTag(db, n, kind);
      created.push(t.name);
    }
    if (!tags.some((x) => x.id === t.id)) tags.push(t);
  }
  return { tags, created };
}

// Every tag with how much uses it: brands in their order, then work and references, most used first.
export const tagList = (db) => everyTag(db).filter((t) => t.brand_id == null || brandInView(t.brand_id));
function everyTag(db) {
  return db
    .prepare(`SELECT tg.*, b.key AS brand_key, b.sort AS brand_sort, b.aliases AS brand_aliases, b.icon AS brand_icon, b.colour AS brand_colour, b.archived_at,
      (SELECT COUNT(*) FROM task_tags x WHERE x.tag_id = tg.id) AS tasks,
      (SELECT COUNT(*) FROM type_tags y WHERE y.tag_id = tg.id) AS routines
      FROM tags tg LEFT JOIN brands b ON b.id = tg.brand_id
      ORDER BY ${KIND_ORDER}, b.sort, (tasks + routines) DESC, tg.name COLLATE NOCASE`)
    .all();
}

// The workspaces' tags in their order, without counting what uses each: a list only wants the order.
export function brandTags(db) {
  return db
    .prepare("SELECT tg.id, tg.slug, tg.name, tg.brand_id, b.key AS brand_key FROM tags tg LEFT JOIN brands b ON b.id = tg.brand_id WHERE tg.kind = 'brand' ORDER BY b.sort, tg.name COLLATE NOCASE")
    .all()
    .filter((t) => t.brand_id == null || brandInView(t.brand_id));
}
// Whether any type of work or reference is in use, so there is something to filter by.
export const tagsInUse = (db) => !!db.prepare("SELECT 1 FROM tags tg WHERE tg.kind != 'brand' AND (EXISTS (SELECT 1 FROM task_tags x WHERE x.tag_id = tg.id) OR EXISTS (SELECT 1 FROM type_tags y WHERE y.tag_id = tg.id)) LIMIT 1").get();

// How many open tasks carry each tag (tag id -> count), test and held ones left out as the lists do.
export function openTagCounts(db) {
  const f = scopeFor(db, viewer());
  return new Map(db.prepare(`SELECT tt.tag_id AS id, COUNT(*) AS n FROM tasks t JOIN task_tags tt ON tt.task_id = t.id
    WHERE t.status IN ('needs_you', 'review', 'working', 'waiting') AND NOT (${SNOOZED_SQL}) AND ${notTest()}${f ? ` AND ${f.sql}` : ''} GROUP BY tt.tag_id`)
    .all(Date.now(), ...(f ? f.args : [])).map((r) => [r.id, r.n]));
}

// Change a tag: create it, change its kind, rename it, or merge it into another.
export function tagSet(db, { name, kind, rename_to, merge_into, aliases, icon, colour }) {
  const look = { ...(icon != null ? { icon: checkIcon(icon) } : {}), ...(colour != null ? { colour: checkColour(colour) } : {}) };
  return db.transaction(() => {
    let tag = findTag(db, name);
    if (!tag) {
      if (merge_into || rename_to) throw new Error(`No tag "${name}". tags_list shows the tags.`);
      const known = findBrand(db, name);
      if (known) throw new Error(`"${name}" is another name of ${known.name}, which is there already. Nothing was saved: use name "${known.name}".`);
      if (!kind) throw new Error('kind is needed to make a new tag: brand, work or ref.');
      tag = ensureTag(db, name, kind);
      if (Object.keys(look).length && tag.brand_id) for (const [col, v] of Object.entries(look)) db.prepare(`UPDATE brands SET ${col} = ? WHERE id = ?`).run(v, tag.brand_id);
      return { ...tagInfo(db, tag), created: true };
    }
    const homeOf = (t) => (t.brand_id ? db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE brand_id = ?').get(t.brand_id).n : 0);
    if (merge_into) {
      const target = findTag(db, merge_into);
      if (!target) throw new Error(`No tag "${merge_into}" to merge into.`);
      if (target.id === tag.id) throw new Error('A tag cannot be merged into itself.');
      if (homeOf(tag)) throw new Error(`${tag.name} is the home brand of ${homeOf(tag)} tasks (their refs use it), so it stays.`);
      for (const [table, col] of Object.values(LINKS)) {
        db.prepare(`INSERT OR IGNORE INTO ${table} (${col}, tag_id, pos) SELECT ${col}, ?, pos FROM ${table} WHERE tag_id = ?`).run(target.id, tag.id);
      }
      db.prepare('INSERT OR IGNORE INTO project_link_tags (project_id, tag_id) SELECT project_id, ? FROM project_link_tags WHERE tag_id = ?').run(target.id, tag.id);
      db.prepare('DELETE FROM tags WHERE id = ?').run(tag.id);
      if (tag.brand_id) db.prepare('DELETE FROM brands WHERE id = ?').run(tag.brand_id);
      return { ...tagInfo(db, target), merged: tag.name };
    }
    if (kind && kind !== tag.kind) {
      if (!TAG_KINDS.includes(kind)) throw new Error(`Unknown tag kind "${kind}": use brand, work or ref.`);
      if (tag.kind === 'brand') {
        if (homeOf(tag)) throw new Error(`${tag.name} is the home brand of ${homeOf(tag)} tasks (their refs use it), so it stays a brand.`);
        db.prepare('UPDATE tags SET kind = ?, brand_id = NULL WHERE id = ?').run(kind, tag.id);
        db.prepare('DELETE FROM brands WHERE id = ?').run(tag.brand_id);
      } else if (kind === 'brand') {
        db.prepare("UPDATE tags SET kind = 'brand', brand_id = ? WHERE id = ?").run(createBrand(db, tag.name).id, tag.id);
      } else {
        db.prepare('UPDATE tags SET kind = ? WHERE id = ?').run(kind, tag.id);
      }
    }
    if (rename_to) {
      const n = cleanTagName(rename_to);
      if (!n) throw new Error('rename_to is empty.');
      const other = findTag(db, n);
      if (other && other.id !== tag.id) throw new Error(`There is already a tag "${other.name}". To combine them, use merge_into.`);
      db.prepare('UPDATE tags SET name = ?, slug = ? WHERE id = ?').run(n, uniqueSlug(db, n, tag.id), tag.id);
      if (tag.brand_id) db.prepare('UPDATE brands SET name = ? WHERE id = ?').run(n, tag.brand_id);
    }
    if (aliases != null) setBrandAliases(db, db.prepare('SELECT * FROM tags WHERE id = ?').get(tag.id), aliases);
    if (Object.keys(look).length) {
      const t = db.prepare('SELECT * FROM tags WHERE id = ?').get(tag.id);
      if (!t.brand_id) throw new Error(`Only workspaces (brands) have an icon and colour; ${t.name} is a type of work. Nothing was saved.`);
      for (const [col, v] of Object.entries(look)) db.prepare(`UPDATE brands SET ${col} = ? WHERE id = ?`).run(v, t.brand_id);
    }
    return tagInfo(db, db.prepare('SELECT * FROM tags WHERE id = ?').get(tag.id));
  })();
}

function tagInfo(db, t) {
  // Every tag: a workspace made in this very call isn't among those the run was told of when it began.
  const r = everyTag(db).find((x) => x.id === t.id);
  return { name: r.name, kind: r.kind, ...(r.brand_key ? { key: r.brand_key, aliases: brandAliases({ aliases: r.brand_aliases }), icon: r.brand_icon || '', colour: r.brand_colour || '' } : {}), tasks: r.tasks, routines: r.routines };
}

// A brand's other names, the whole list ([] clears). Each must not already name another brand.
export const setAliases = (db, brandId, list) => db.prepare('UPDATE brands SET aliases = ? WHERE id = ?').run(JSON.stringify(list), brandId);
function setBrandAliases(db, tag, aliases) {
  if (!tag.brand_id) throw new Error(`Only brands have other names; ${tag.name} is a type of work.`);
  const list = (Array.isArray(aliases) ? aliases : String(aliases).split(','))
    .map((a) => String(a).trim().slice(0, BRAND_ALIAS_MAX))
    .filter((a, i, all) => nameKey(a) && all.findIndex((x) => nameKey(x) === nameKey(a)) === i);
  for (const a of list) {
    const other = [findBrand(db, a), ...db.prepare('SELECT * FROM brands WHERE id != ?').all(tag.brand_id).filter((b) => [b.name, b.key, ...brandAliases(b)].some((n) => nameKey(n) === nameKey(a)))].find((b) => b && b.id !== tag.brand_id);
    if (other) throw new Error(`"${a}" already names the brand ${other.name}. Nothing was saved.`);
  }
  db.prepare('UPDATE brands SET aliases = ? WHERE id = ?').run(JSON.stringify(list), tag.brand_id);
}

// One row's tags as JSON: the home brand first, then the other brands in the order given, then work and references A to Z.
const tagsJson = (table, col, idExpr, homeExpr) =>
  `(SELECT json_group_array(json_object('name', g.name, 'slug', g.slug, 'kind', g.kind, 'key', g.key)) FROM (SELECT tg.name, tg.slug, tg.kind, (SELECT b.key FROM brands b WHERE b.id = tg.brand_id) AS key FROM ${table} x JOIN tags tg ON tg.id = x.tag_id WHERE x.${col} = ${idExpr} ORDER BY ${homeExpr ? `(tg.brand_id IS ${homeExpr}) DESC, ` : ''}${KIND_ORDER}, CASE WHEN tg.kind = 'brand' THEN x.pos ELSE 0 END, tg.name COLLATE NOCASE) g)`;
export const TYPE_TAGS_SQL = tagsJson('type_tags', 'type_id', 'tt.id', null);

export function parseTags(json) {
  try {
    const v = JSON.parse(json || '[]');
    return Array.isArray(v) ? v.filter((t) => t && t.name) : [];
  } catch {
    return [];
  }
}

// SQL for "carries every one of these tags".
export function withAllTags(col, which, ids) {
  if (!ids.length) return null;
  const [table, idCol] = LINKS[which];
  return { sql: `${col} IN (SELECT ${idCol} FROM ${table} WHERE tag_id IN (${ids.map(() => '?').join(', ')}) GROUP BY ${idCol} HAVING COUNT(*) = ${ids.length})`, args: ids };
}

// Filter names/slugs to tags; null when one of them doesn't exist (so nothing matches).
export function filterTags(db, list) {
  const out = [];
  for (const s of list || []) {
    const t = findTag(db, s);
    if (!t) return null;
    if (!out.some((x) => x.id === t.id)) out.push(t);
  }
  return out;
}

// --- Tasks -------------------------------------------------------------------

export function normaliseStatus(s) {
  if (s == null || s === '') return null;
  const v = String(s).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (STATUSES.includes(v)) return v;
  if (v === 'needs' || v === 'needs_tom') return 'needs_you';
  if (v.startsWith('waiting')) return 'waiting';
  if (v === 'in_progress' || v === 'running') return 'working';
  if (v === 'finished' || v === 'complete' || v === 'completed') return 'done';
  if (['ready', 'ready_for_review', 'for_review', 'in_review', 'needs_review', 'review_ready'].includes(v)) return 'review';
  throw new Error(`Unknown status "${s}". Use one of: ${STATUSES.join(', ')}.`);
}

// workers_attention counts the attention each worker's last read found (workers.js attentionOf,
// saved by the poll), while that read is recent (READ_STALE_MS).
const READ_STALE_SQL_MS = 5 * 60_000;
// A global hold is execution state, not a rewrite of the task's workflow or its own pause.
// Read it in the same query as the task so lists, counts and pages cannot drift apart.
const GLOBAL_HOLD_SINCE = `(SELECT CASE WHEN json_valid(value) THEN json_extract(value, '$.since') END FROM meta WHERE key = 'work_hold')`;
const GLOBAL_HELD_SQL = `(t.status NOT IN ('done', 'chat') AND ${GLOBAL_HOLD_SINCE} IS NOT NULL AND COALESCE(t.owner_resumed_at, 0) < ${GLOBAL_HOLD_SINCE})`;
const TASK_SELECT = `
SELECT t.*, CASE WHEN ${GLOBAL_HELD_SQL} THEN ${GLOBAL_HOLD_SINCE} END AS global_held_since,
  -- A step booked on it that has come due and is kept back by that hold (repeats.js).
  CASE WHEN ${GLOBAL_HELD_SQL} THEN (SELECT MIN(r.due_at) FROM repeats r WHERE r.task_id = t.id AND r.status = 'on') END AS held_step_due, b.key AS brand_key, b.name AS brand_name, tt.name AS type_name, tt.link_code AS type_code, pj.name AS project_name, pj.slug AS project_slug, ${tagsJson('task_tags', 'task_id', 't.id', 't.brand_id')} AS tags_json,
  (SELECT COUNT(*) FROM workers w WHERE w.task_id = t.id AND w.status = 'running') AS workers_running,
  (SELECT COUNT(*) FROM workers w WHERE w.task_id = t.id AND w.status = 'running' AND w.kind != 'cron_job' AND w.attention IS NOT NULL
    AND w.read_at > CAST(strftime('%s', 'now') AS INTEGER) * 1000 - ${READ_STALE_SQL_MS}) AS workers_attention,
  (COALESCE((SELECT SUM(r.cost) FROM runs r WHERE r.owner_kind = 'task' AND r.owner_id = t.id), 0) + COALESCE((SELECT SUM(r.cost) FROM runs r WHERE t.run_session IS NOT NULL AND r.root_id = t.run_session), 0)) AS used_cost,
  qs.id AS q_set, qs.title AS q_title, qs.pos AS q_pos, qq.recommended AS q_rec, qq.answer AS q_answer,
  (SELECT COUNT(*) FROM questions x WHERE x.set_id = qs.id) AS q_total,
  EXISTS (SELECT 1 FROM questions x WHERE x.set_id = qs.id AND x.n != qs.pos AND x.answer IS NULL AND NOT COALESCE(x.skipped, 0)) AS q_more,
  ql.n AS q_last_n, ql.question AS q_last_q, ql.answer AS q_last_answer
FROM tasks t JOIN brands b ON b.id = t.brand_id
LEFT JOIN task_types tt ON tt.id = t.task_type_id
LEFT JOIN task_projects tpj ON tpj.task_id = t.id
LEFT JOIN projects pj ON pj.id = tpj.project_id
LEFT JOIN question_sets qs ON qs.id = (SELECT MAX(id) FROM question_sets WHERE task_id = t.id AND status = 'open')
LEFT JOIN questions qq ON qq.set_id = qs.id AND qq.n = qs.pos
LEFT JOIN questions ql ON ql.id = (SELECT id FROM questions WHERE set_id = qs.id AND answer IS NOT NULL AND n != qs.pos ORDER BY answered_at DESC, n DESC LIMIT 1)`;

// A task waiting on the owner that they snoozed, or any open task they paused or delayed: it is held
// by the owner (out of Needs you and Working) until the snooze ends or the task carries on. Held is
// not Waiting: it is listed in its own section on the Waiting tab and not counted as a wait.
// A held task whose hold check has put the question to the owner is not held from view.
const SNOOZED_SQL = `((t.status IN ('needs_you', 'review') AND COALESCE(t.snoozed_until, 0) > ?) OR (t.status NOT IN ('done', 'chat') AND COALESCE(t.paused_at, 0) > 0 AND COALESCE(t.hold_asked_at, 0) = 0) OR (t.status = 'working' AND ${GLOBAL_HELD_SQL}))`;

// A card steps aside while newer work goes on. A turn the app starts beside an open card (a routine's note,
// a worker's result, a repeating job, words from the Ask box, a check) may change what it asks, so until
// that turn ends the task is shown under Working, not Needs you, and then comes back by itself if the card
// is still up. Nothing is stored and the card isn't touched: it can still be answered on the task's page.
// Only work newer than the card counts. The turn that put it up, or has since said it still stands
// (card_ok_at), leaves it with the owner, so a long turn can't hide a live question. So does an open set of
// questions (the owner may be part-way through it), and a turn that can't start yet: one held in the line
// (lineHeld), or with all work on hold.
const heldInLine = new WeakMap();
// lineHeld(ids): those of these tasks whose turn waits in the line but is held there (slots.js heldAmong).
export const watchLine = (db, lineHeld) => heldInLine.set(db, lineHeld);
// A card somebody has just answered, in its few seconds of Undo (heldyes.js), steps aside too: its answer is given,
// so it leaves Needs you as it is tapped and comes back if it is undone.
const answeredNow = new WeakMap(); // db -> () => the ids of those tasks
export const watchAnswered = (db, ids) => answeredNow.set(db, ids);
export function atWork(db) {
  const answered = answeredNow.get(db)?.() || [];
  const since = 'MAX(COALESCE(t.needs_at, t.updated_at), COALESCE(t.card_ok_at, 0))';
  const going = "SELECT 1 FROM task_runs r WHERE r.task_id = t.id AND r.status = 'running' AND r.kind != 'pause'";
  const rows = db.prepare(`SELECT t.id, EXISTS (${going}) AS going FROM tasks t WHERE t.status IN ('needs_you', 'review') AND NOT ${GLOBAL_HELD_SQL}
    AND NOT EXISTS (SELECT 1 FROM question_sets q WHERE q.task_id = t.id AND q.status = 'open')
    AND (EXISTS (${going} AND r.created_at > ${since})
      OR (NOT EXISTS (${going}) AND (COALESCE(t.slot_wait_since, 0) > ${since} OR EXISTS (SELECT 1 FROM queued w WHERE w.task_id = t.id AND w.created_at > ${since}))))`).all();
  if (!rows.length) return new Set(answered);
  const waiting = rows.filter((r) => !r.going).map((r) => r.id);
  const held = waiting.length ? heldInLine.get(db)?.(waiting) : null;
  return new Set([...answered, ...rows.filter((r) => r.going || !held?.has(r.id)).map((r) => r.id)]);
}
// The same, as SQL for a query on tasks (alias t). The ids are the database's own whole numbers. It is worked
// out afresh each time: a list of anything asks once, never once per row (projects.js openCounts).
export const atWorkSql = (db) => {
  const ids = [...atWork(db)];
  return ids.length ? `t.id IN (${ids.join(', ')})` : '0';
};

const withTags = (row) => (row ? { ...row, tags: parseTags(row.tags_json), project: row.project_slug ? { name: row.project_name, slug: row.project_slug } : null } : null);

// Answer buttons the assistant offered with a Needs you question.
export function taskOptions(t) {
  try {
    const v = JSON.parse(t?.options || '[]');
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string' && x.trim()) : [];
  } catch {
    return [];
  }
}

// What needs the owner, in total and per tag.
// How many tasks sit in each status, with the same tag filter as the list.
// scope (people.js scopeFor): only the tasks a member may see; null = all. By default, whoever is
// looking (viewer.js): no one outside a request.
// done: false leaves Done out (0). Counting it reads every Done task there has ever been, so only a
// caller that shows the figure asks for it.
export function statusCounts(db, tags = [], scope = scopeFor(db, viewer()), { done = true } = {}) {
  const counts = Object.fromEntries([...STATUSES, 'held'].map((s) => [s, 0]));
  const wanted = filterTags(db, Array.isArray(tags) ? tags : [tags]);
  if (!wanted) return counts;
  // The open tasks are few: each is asked for its tags, rather than listing every task with the tag.
  const f = withScope(wanted.length ? { sql: wanted.map(() => 'EXISTS (SELECT 1 FROM task_tags x WHERE x.task_id = t.id AND x.tag_id = ?)').join(' AND '), args: wanted.map((t) => t.id) } : null, scope);
  // A Done task is never held, so Done is counted straight from the status index and only the open
  // tasks (a hundred or so, not every task ever) are checked for being held.
  const open = STATUSES.filter((s) => s !== 'done');
  const rows = db.prepare(`SELECT CASE WHEN ${SNOOZED_SQL} THEN 'held' WHEN ${atWorkSql(db)} THEN 'working' ELSE t.status END AS s, COUNT(*) AS n FROM tasks t
    WHERE t.status IN (${open.map(() => '?').join(', ')}) AND ${notTest()}${f ? ` AND ${f.sql}` : ''} GROUP BY s`).all(Date.now(), ...open, ...(f ? f.args : []));
  for (const r of rows) if (r.s in counts) counts[r.s] += r.n;
  if (!done) return counts;
  const d = withScope(withAllTags('t.id', 'task', wanted.map((t) => t.id)), scope);
  counts.done += db.prepare(`SELECT COUNT(*) AS n FROM tasks t WHERE t.status = 'done' AND ${notTest()}${d ? ` AND ${d.sql}` : ''}`).get(...(d ? d.args : [])).n;
  return counts;
}

// The counts for the person looking, on the Tasks tabs and the Overview alike: what waits on them, and what
// waits on someone else under Waiting.
export function countsForMe(db, tags = [], opts = {}) {
  const me = viewer();
  const counts = statusCounts(db, tags, undefined, opts);
  if (!me) return counts;
  const own = mineSql(db, me);
  const sc = scopeFor(db, me);
  const mine = statusCounts(db, tags, { sql: [sc?.sql, own.sql.replace(/^ AND /, '')].filter(Boolean).join(' AND '), args: [...(sc?.args || []), ...own.args] }, { done: false });
  counts.waiting += counts.needs_you + counts.review - mine.needs_you - mine.review;
  counts.needs_you = mine.needs_you;
  counts.review = mine.review;
  return counts;
}

// Tasks moved to Done since a moment (the Overview's Done this week). A routine's own runs close
// themselves by the hundred a day, so they are left out: the figure is the work finished.
export function doneSince(db, since, tags = [], scope = scopeFor(db, viewer())) {
  const wanted = filterTags(db, Array.isArray(tags) ? tags : [tags]);
  if (!wanted) return 0;
  const f = withScope(withAllTags('t.id', 'task', wanted.map((t) => t.id)), scope);
  return db.prepare(`SELECT COUNT(*) AS n FROM tasks t INDEXED BY tasks_done_at WHERE t.status = 'done' AND t.done_at >= ? AND t.run_key IS NULL AND ${notTest()}${f ? ` AND ${f.sql}` : ''}`).get(since, ...(f ? f.args : [])).n;
}

// Done tasks that changed since the owner last opened them (unread), optionally within a tag filter.
function unreadDone(db, tags, scope = scopeFor(db, viewer())) {
  const wanted = filterTags(db, Array.isArray(tags) ? tags : [tags]);
  if (!wanted) return null;
  const f = withScope(withAllTags('t.id', 'task', wanted.map((t) => t.id)), scope);
  return { sql: `t.status = 'done' AND t.updated_at > COALESCE(t.seen_at, 0) AND ${notTest()}${f ? ` AND ${f.sql}` : ''}`, args: f ? f.args : [] };
}

export function unreadDoneCount(db, tags = [], scope = scopeFor(db, viewer())) {
  const f = unreadDone(db, tags, scope);
  return f ? db.prepare(`SELECT COUNT(*) AS n FROM tasks t INDEXED BY tasks_unread_done WHERE ${f.sql}`).get(...f.args).n : 0;
}

// Mark all as read: every unread Done task (within the tag filter) counts as opened now.
export function markDoneRead(db, tags = [], at = Date.now(), scope = scopeFor(db, viewer())) {
  const f = unreadDone(db, tags, scope);
  return f ? db.prepare(`UPDATE tasks AS t SET seen_at = ? WHERE ${f.sql}`).run(at + 1, ...f.args).changes : 0;
}

// A task list's tag filter (or none) with a member's scope added.
function withScope(f, scope) {
  if (!scope) return f;
  return f ? { sql: `${f.sql} AND ${scope.sql}`, args: [...f.args, ...scope.args] } : scope;
}

// The tasks a person owns: owner_id, or none set and they are the account's owner.
export function mineSql(db, user) {
  if (!user?.id) return { sql: '', args: [] };
  return { sql: ' AND COALESCE(t.owner_id, ?) = ?', args: [accountOwnerId(db), user.id] };
}

// Everything waiting on the owner: questions and work ready for their review.
// Snoozed tasks are left out until their snooze ends.
// With a person: only what waits on them, the tasks they own (a task with no owner set is
// the account owner's). Without one: everything, as the app itself counts it.
export function needsCounts(db, user = viewer()) {
  const at = Date.now();
  const m = mineSql(db, user);
  const busy = atWorkSql(db);
  const total = db.prepare(`SELECT COUNT(*) AS n FROM tasks t WHERE t.status IN ('needs_you', 'review') AND NOT ${SNOOZED_SQL} AND NOT ${busy} AND ${notTest()}${m.sql}`).get(at, ...m.args).n;
  const rows = db.prepare(`SELECT tg.slug, COUNT(*) AS n FROM task_tags x JOIN tags tg ON tg.id = x.tag_id JOIN tasks t ON t.id = x.task_id WHERE t.status IN ('needs_you', 'review') AND NOT ${SNOOZED_SQL} AND NOT ${busy} AND ${notTest()}${m.sql} GROUP BY tg.id`).all(at, ...m.args);
  // Urgent requests count as needing the owner too: the Inbox badge and the tab title show them.
  const urgent = urgentCount(db, at, user?.id ?? null);
  // So does a workspace an assistant made, until an owner says who sees it (whosees.js).
  const asks = needsAsking(db, user).length;
  return { total: total + urgent + asks, urgent, byTag: Object.fromEntries(rows.map((r) => [r.slug, r.n])) };
}

// With the task's standing approvals (grants.js), so the task page can show them.
const withGrants = (db, t) => (t ? Object.assign(t, { grants: activeGrants(db, t.id) }) : t);

// What a task_list query looks in: ref, title, summary and brief, kept in two indexes by triggers.
// tasks_text, a trigram index, finds any piece of text of SEARCH_PART or more
// characters in any case, as LIKE '%text%' did, without reading the tasks: LIKE had to read every
// task's brief, the whole 20 MB tasks table (21 MB from disk when the host had dropped it), so one
// agent's search that matched nothing froze the app for 24 s on a busy disk.
// tasks_words, a word index, finds two-character words (QA, T2, HR), which trigrams can't hold: as
// whole words only, since a piece that short is in half of all text ("hr" in "through").
const SEARCH_PART = 3;
export const SEARCH_RULE = '3 or more characters match any piece of the text; 2 letters or digits (QA, T2) match only as a whole word; 1 is refused';
export const SEARCH_SHORT = `That search text is too short to look up: ${SEARCH_RULE}. Nothing was listed, which does not mean there is no such task: send a longer query, or leave query out and filter by tags, project or status.`;
// Scripts written without spaces between words: a word index can't pick two characters out of them.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const isShortWord = (q) => /^[\p{L}\p{N}]{2}$/u.test(q) && !UNSPACED.test(q);

function setupTaskText(db) {
  taskTextIndex(db, 'tasks_text', "tokenize='trigram'"); // first fill about 5 s on the live data
  taskTextIndex(db, 'tasks_words', "tokenize='unicode61 remove_diacritics 2', detail='none'"); // half a second
}
// Made and filled in one go: an index left empty by a stop in between would never be filled.
const taskTextIndex = (db, name, options) => db.transaction(() => {
  const had = db.prepare('SELECT 1 FROM sqlite_master WHERE name = ?').get(name);
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS ${name} USING fts5(ref, title, summary, brief, content='tasks', content_rowid='id', ${options});
    CREATE TRIGGER IF NOT EXISTS ${name}_ai AFTER INSERT ON tasks BEGIN
      INSERT INTO ${name}(rowid, ref, title, summary, brief) VALUES (new.id, new.ref, new.title, new.summary, new.brief);
    END;
    CREATE TRIGGER IF NOT EXISTS ${name}_ad AFTER DELETE ON tasks BEGIN
      INSERT INTO ${name}(${name}, rowid, ref, title, summary, brief) VALUES ('delete', old.id, old.ref, old.title, old.summary, old.brief);
    END;
    CREATE TRIGGER IF NOT EXISTS ${name}_au AFTER UPDATE OF ref, title, summary, brief ON tasks BEGIN
      INSERT INTO ${name}(${name}, rowid, ref, title, summary, brief) VALUES ('delete', old.id, old.ref, old.title, old.summary, old.brief);
      INSERT INTO ${name}(rowid, ref, title, summary, brief) VALUES (new.id, new.ref, new.title, new.summary, new.brief);
    END;`);
  if (!had) db.exec(`INSERT INTO ${name}(${name}) VALUES ('rebuild')`);
})();

export function getTask(db, ref) {
  const r = String(ref || '').trim();
  const row = db.prepare(`${TASK_SELECT} WHERE t.ref = ? COLLATE NOCASE`).get(r);
  if (row) return withGrants(db, withTags(row));
  // The ref it had while the Ask box was still filing it.
  const moved = r && db.prepare('SELECT task_id FROM moved_refs WHERE ref = ?').get(r);
  return moved ? getTaskById(db, moved.task_id) : withGrants(db, withTags(undefined));
}

// A deleted task (manage.js) by its ref: what its page needs to offer it back. Null for any other.
export const deletedTask = (db, ref) => db.prepare('SELECT ref, title, deleted_at FROM tasks WHERE ref = ? COLLATE NOCASE AND deleted_at IS NOT NULL').get(String(ref || '').trim()) || null;

// Just a task's title by ref, for turning refs in text into titles (views.js noRefs). It runs for
// every ref on every page, so it reads one column through the ref index, never the full task row with
// its counts, tags and grants. Only a task the person looking may see gives its title (people.js
// scopeFor); for anyone else the ref stays a bare ref. scope: that person's, by default this request's.
const titleStmts = new WeakMap();
export function taskTitleByRef(db, ref, scope = scopeFor(db, viewer())) {
  if (scope) return db.prepare(`SELECT t.title FROM tasks t WHERE t.ref = ? COLLATE NOCASE AND ${scope.sql}`).get(String(ref || '').trim(), ...scope.args)?.title || null;
  let st = titleStmts.get(db);
  if (!st) titleStmts.set(db, (st = db.prepare('SELECT title FROM tasks WHERE ref = ? COLLATE NOCASE')));
  return st.get(String(ref || '').trim())?.title || null;
}

export function getTaskById(db, id) {
  return withGrants(db, withTags(db.prepare(`${TASK_SELECT} WHERE t.id = ?`).get(id)));
}

// Several tasks read in full in one statement, in the order of ids given (each once): for pages
// that first pick the few tasks they show from the indexes, then read only those (projectTaskIds).
export function getTasksByIds(db, ids) {
  const want = [...new Set((ids || []).filter(Number.isFinite))];
  if (!want.length) return [];
  const byId = new Map();
  const busy = atWork(db);
  for (const row of db.prepare(`${TASK_SELECT} WHERE t.id IN (SELECT value FROM json_each(?))`).all(JSON.stringify(want))) {
    if (!byId.has(row.id)) byId.set(row.id, { ...row, at_work: busy.has(row.id) });
  }
  return want.filter((id) => byId.has(id)).map((id) => withGrants(db, withTags(byId.get(id))));
}

// The tasks a project's page shows, picked from the indexes without reading any task row: every open
// one (Needs you, Review, Working, Waiting), its newest Done ones, and any of its tasks waiting in the
// run line (lineIds), whatever their status. Reading every task of a project in full to keep these
// froze the app for a second on a project of 900 tasks (3,400 on the biggest).
// The newest Done ones: a small project is read through its own tasks; a big one walks the Done
// tasks newest first and stops at the first `done` of its own (a small project's Done tasks may sit
// anywhere in the 20,000, a big one's are met at once).
const OPEN_STATUSES = ['needs_you', 'review', 'working', 'waiting'];
const PROJECT_SMALL = 1000;
export function projectTaskIds(db, projectId, { lineIds = [], done = 5 } = {}) {
  const ids = new Set();
  for (const r of db
    .prepare(`SELECT t.id FROM tasks t INDEXED BY tasks_by_status WHERE t.status IN (${OPEN_STATUSES.map(() => '?').join(', ')})
      AND EXISTS (SELECT 1 FROM task_projects tp WHERE tp.task_id = t.id AND tp.project_id = ?)`)
    .all(...OPEN_STATUSES, projectId))
    ids.add(r.id);
  const line = lineIds.filter(Number.isFinite);
  if (line.length) {
    for (const r of db.prepare('SELECT task_id AS id FROM task_projects WHERE project_id = ? AND task_id IN (SELECT value FROM json_each(?))').all(projectId, JSON.stringify(line))) ids.add(r.id);
  }
  if (done > 0) {
    const size = db.prepare('SELECT COUNT(*) AS n FROM task_projects WHERE project_id = ?').get(projectId).n;
    const sql =
      size <= PROJECT_SMALL
        ? `SELECT t.id FROM task_projects tp INDEXED BY task_projects_project CROSS JOIN tasks t ON t.id = tp.task_id
            WHERE tp.project_id = ? AND t.status = 'done' ORDER BY t.done_at DESC, t.id LIMIT ?`
        : `SELECT t.id FROM tasks t INDEXED BY tasks_done_at WHERE t.status = 'done'
            AND EXISTS (SELECT 1 FROM task_projects tp WHERE tp.task_id = t.id AND tp.project_id = ?) ORDER BY t.done_at DESC, t.id LIMIT ?`;
    for (const r of db.prepare(sql).all(projectId, done)) ids.add(r.id);
  }
  // In the order the project holds them (by id), as the page has always had them before sorting.
  return [...ids].sort((a, b) => a - b);
}

// When a task came to the list it shows in: when it was put to the owner (a question, or work for review;
// a snooze ending puts it to them again), since when it has waited, or when it was finished. updated_at
// moves with every note, check and summary, so sorting and dating a list by it sends an old task to the top
// with a time of a few minutes ago. A Working task has no such moment: its last change is what counts there.
const LISTED_COLUMN = { needs_you: 'needs_at', review: 'needs_at', waiting: 'waiting_since', done: 'done_at' };
export const listedAt = (t) => t[LISTED_COLUMN[t.status]] || t.updated_at || 0;
export const byListed = (a, b) => listedAt(b) - listedAt(a) || b.id - a.id;

// tags: every one must be on the task (names, slugs or brand keys). brand is the old filter
// and means the same as a tag; project = the task's project (name or slug).
// snoozed: true = only snoozed tasks, false = none of them, unset = both. false is a list as the owner sees
// it, so there a card with newer work going on is under Working (atWork); unset goes by the status alone.
// runs: false = leave out routine runs (runtasks.js), true = only them, unset = both.
export function listTasks(db, opts = {}) {
  const picked = taskIds(db, opts);
  if (!picked.length) return [];
  const place = new Map(picked.map((id, i) => [id, i]));
  const busy = atWork(db);
  return db
    .prepare(`${TASK_SELECT} WHERE t.id IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(picked))
    .sort((a, b) => place.get(a.id) - place.get(b.id))
    .map((row) => ({ ...withTags(row), at_work: busy.has(row.id) }));
}

// Just the ids of the tasks listTasks would list, newest first, from the indexes: for a caller that
// only asks which tasks they are.
// listed: newest in that status's list first (listedAt), as the pages show it; else by last change.
// project: by slug or name; projectId: that one project, for a name several workspaces use ("Other").
export function taskIds(db, { tags = [], brand, project, projectId, status, query, typeId, snoozed, runs, ids, scope = scopeFor(db, viewer()), mine = null, listed = false, limit = 200 } = {}) {
  const where = [];
  const args = [];
  // scope: only what a member may see (people.js scopeFor); mine: only a person's own tasks.
  if (scope) {
    where.push(scope.sql);
    args.push(...scope.args);
  }
  if (mine?.id) {
    // mine.not: the tasks someone else owns (waiting on them, from this person's side).
    const m = mineSql(db, mine);
    where.push(mine.not ? `NOT (${m.sql.replace(/^ AND /, '')})` : m.sql.replace(/^ AND /, ''));
    args.push(...m.args);
  }
  // ids: only these tasks (e.g. the ones waiting in line for a run slot), still within the tags.
  if (Array.isArray(ids)) {
    if (!ids.length) return [];
    where.push(`t.id IN (${ids.map(() => '?').join(', ')})`);
    args.push(...ids);
  }
  const wanted = filterTags(db, [...(Array.isArray(tags) ? tags : [tags]), brand].filter(Boolean));
  if (!wanted) return [];
  const q = query == null ? '' : String(query).trim();
  const short = [...q].length < SEARCH_PART;
  if (q && short && !isShortWord(q)) throw new Error(SEARCH_SHORT);
  if (project || projectId) {
    const pid = projectId ?? findProject(db, project)?.id;
    if (!pid) return [];
    where.push('t.id IN (SELECT task_id FROM task_projects WHERE project_id = ?)');
    args.push(pid);
  }
  // Each tag is a lookup of (task, tag) per task walked, not a list of every task with the tag to
  // read and sort.
  for (const t of wanted) {
    where.push('EXISTS (SELECT 1 FROM task_tags x WHERE x.task_id = t.id AND x.tag_id = ?)');
    args.push(t.id);
  }
  // Test tasks only in a test view (the assistant's task_list is one).
  where.push(notTest());
  const st = status && (status === 'chat' ? 'chat' : normaliseStatus(status));
  const col = listed && !Array.isArray(ids) ? LISTED_COLUMN[st] : null;
  // Written out for Done: an index of only the finished tasks is used only when the query says so itself.
  if (col === 'done_at') where.push("t.status = 'done'");
  else if (st === 'working' && snoozed === false) where.push(`t.status IN ('working', 'needs_you', 'review') AND (t.status = 'working' OR ${atWorkSql(db)})`);
  else if (st) {
    where.push('t.status = ?');
    args.push(st);
    if (snoozed === false && (st === 'needs_you' || st === 'review')) where.push(`NOT ${atWorkSql(db)}`);
  } else where.push("t.status != 'chat'"); // chats are not tasks
  if (typeId) {
    where.push('t.task_type_id = ?');
    args.push(typeId);
  }
  if (runs != null) where.push(runs ? 't.run_key IS NOT NULL' : 't.run_key IS NULL');
  if (snoozed != null) {
    where.push(snoozed ? SNOOZED_SQL : `NOT ${SNOOZED_SQL}`);
    args.push(Date.now());
    // Only an open task can be held: the held list reads those, not every Done task.
    if (snoozed && !status) where.push(`t.status IN (${STATUSES.filter((s) => s !== 'done').map((s) => `'${s}'`).join(', ')})`);
  }
  if (q) {
    const index = short ? 'tasks_words' : 'tasks_text';
    where.push(`t.id IN (SELECT rowid FROM ${index} WHERE ${index} MATCH ?)`);
    args.push(`"${q.replace(/"/g, '""')}"`);
  }
  // First the tasks to show, newest first, from the indexes: the walk tests each task's
  // status, routine run and type from the index and its tags, project and search from theirs, and
  // stops at the limit. Only the tasks kept are then read in full with their counts, cost and
  // questions: worked out in the sort, they were worked out for every task that matched.
  const by = Array.isArray(ids) ? '' : col === 'done_at' ? 'INDEXED BY tasks_done_at' : status ? 'INDEXED BY tasks_by_status' : 'INDEXED BY tasks_list';
  return db
    .prepare(`SELECT t.id FROM tasks t ${by} WHERE ${where.join(' AND ')} ORDER BY ${col === 'done_at' ? 't.done_at DESC' : col ? `COALESCE(t.${col}, t.updated_at) DESC, t.id DESC` : 't.updated_at DESC'} LIMIT ?`)
    .all(...args, limit)
    .map((r) => r.id);
}

// Search: one search over everything in the app, answering as the owner types.
//
// What it finds, best first:
//   1. a task's ref typed exactly, or a title typed exactly;
//   2. titles and names whose words match every word typed: whole words, the start of a word
//      ("neur" finds NeuronWriter), a piece inside a word, or a word with a typo in it ("grenwich",
//      "stnad central", "nueronwriter");
//   3. everything written in or about a task: its brief, summary, result, notes, the questions and
//      cards put to the owner with his answers, and the owner's own messages; and the purpose and
//      steps of projects, processes and routines. Typos are put right from the words the app holds.
// Open and recently changed tasks come before old and done ones; routine runs come last (their
// routine is listed instead), and chats are not tasks.
//
// Titles and names (about 3,000: tasks, projects, processes, routines, workspaces and pages, never
// the 8,600 routine runs) are matched in memory. Text is matched in search_docs, a word index kept
// up to date by triggers on each table it reads, so nothing is read row by row. Typos in
// text are put right from that index's own word list, read off the server's thread by a worker.
import { Worker } from 'node:worker_threads';
import { STATUS_LABELS } from './db.js';
import { waitsFor } from './people.js';
import { routineHref } from './links.js';
import { processHref } from './processes.js';
import { projectAliases } from './lookup.js';
import { typedRefs } from './refs.js';

// Bump when the sources below change: the index and its triggers are made again.
export const SEARCH_VERSION = '2';
const META_KEY = 'search_docs_version';

// What each kind of text is, and where a match in it is said to be.
export const KINDS = { task: 1, note: 2, question: 3, decision: 4, message: 5, ask: 6, voice: 7, project: 8, process: 9, routine: 10 };
const WHERE = { 2: 'Note', 3: 'Question', 4: 'Card', 5: 'Your message', 6: 'Your message', 7: 'Your message', 8: '', 9: '', 10: '' };

// Each source: its table, the document's title and body, the task it belongs to. `$` is the row
// (new. in a trigger, s. in the first fill).
const SOURCES = [
  {
    kind: KINDS.task, table: 'tasks',
    title: '$.title',
    body: "COALESCE($.ref, '') || ' ' || COALESCE($.summary, '') || ' ' || COALESCE($.result, '') || ' ' || COALESCE($.purpose, '') || ' ' || COALESCE($.needs, '') || ' ' || COALESCE($.brief, '')",
    task: '$.id',
    cols: ['ref', 'title', 'summary', 'result', 'purpose', 'needs', 'brief'],
  },
  { kind: KINDS.note, table: 'notes', title: "''", body: '$.text', task: '$.task_id', cols: ['text', 'task_id'] },
  {
    kind: KINDS.question, table: 'questions', title: "''",
    body: "COALESCE($.question, '') || ' ' || COALESCE($.context, '') || ' ' || COALESCE($.answer, '')",
    task: '(SELECT qs.task_id FROM question_sets qs WHERE qs.id = $.set_id)',
    cols: ['question', 'context', 'answer', 'set_id'],
    requires: ['question_sets'],
  },
  {
    kind: KINDS.decision, table: 'decisions', title: "''",
    body: "COALESCE($.needs, '') || ' ' || COALESCE($.context, '') || ' ' || COALESCE($.answer, '') || ' ' || COALESCE($.reply, '')",
    task: '$.task_id',
    cols: ['needs', 'context', 'answer', 'reply', 'task_id'],
  },
  { kind: KINDS.message, table: 'sent_now', title: "''", body: '$.text', task: '$.task_id', cols: ['text', 'task_id'] },
  {
    kind: KINDS.ask, table: 'asks', title: "''",
    body: "COALESCE($.text, '') || ' ' || COALESCE($.answer, '')",
    task: '(SELECT t.id FROM tasks t WHERE t.ref = COALESCE($.filed_ref, $.ref) COLLATE NOCASE)',
    cols: ['text', 'answer', 'ref', 'filed_ref'],
  },
  { kind: KINDS.voice, table: 'voice_sends', title: "''", body: '$.text', task: '$.task_id', cols: ['text', 'task_id'] },
  {
    kind: KINDS.project, table: 'projects', title: '$.name',
    body: "COALESCE($.purpose, '') || ' ' || COALESCE($.state, '') || ' ' || COALESCE($.result, '')",
    task: 'NULL',
    cols: ['name', 'purpose', 'state', 'result'],
  },
  {
    // Processes change shape as they are reworked: the text is built from the columns the
    // tables have, and the index is made again whenever those change (signature below).
    kind: KINDS.process, table: 'processes', title: '$.name',
    body: (cols, stepCols) => {
      const own = ['purpose', 'cycle', 'done_when', 'applies_to', 'owner'].filter((c) => cols.has(c)).map((c) => `COALESCE($.${c}, '')`);
      const step = ['title', 'who', 'role', 'question', 'sop', 'cadence'].filter((c) => stepCols.has(c)).map((c) => `COALESCE(ps.${c}, '')`);
      if (step.length && stepCols.has('process_id')) own.push(`COALESCE((SELECT group_concat(${step.join(" || ' ' || ")}, ' ') FROM process_steps ps WHERE ps.process_id = $.id), '')`);
      return own.length ? own.join(" || ' ' || ") : "''";
    },
    task: 'NULL',
    cols: ['name'],
    requires: ['process_steps'],
  },
  { kind: KINDS.routine, table: 'task_types', title: '$.name', body: "COALESCE($.job_name, '') || ' ' || COALESCE($.schedule, '')", task: 'NULL', cols: ['name', 'job_name', 'schedule'] },
];

const has = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name);
const columnsOf = (db, table) => new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name));
const at = (expr, row) => expr.replaceAll('$.', `${row}.`);
// Every table here has SQLite's own rowid (asks' id is text, so never the id column).
const docId = (kind, row) => `(${row}.rowid * 16 + ${kind})`;
const COLS = 'INSERT INTO search_docs(rowid, title, body, kind, task_id, src)';
// The document for one row, as SELECT columns (row = new, old or an alias).
const docCols = (s, row) => `${docId(s.kind, row)}, ${at(s.title, row)}, ${at(s.body, row)}, ${s.kind}, ${at(s.task, row)}, ${row}.rowid`;
const insertDoc = (s, row) => `${COLS} SELECT ${docCols(s, row)};`;
// The index and its triggers. A table not made yet (a test database, a feature not set up) is
// skipped and picked up next time; triggers are named after the version, so a new version replaces
// them all.
// The sources this database can index, each with its text worked out from the columns it has.
function resolveSources(db) {
  const out = [];
  for (const src of SOURCES) {
    if (![src.table, ...(src.requires || [])].every((t) => has(db, t))) continue;
    const cols = columnsOf(db, src.table);
    if (!src.cols.every((c) => cols.has(c))) continue;
    out.push(typeof src.body === 'function' ? { ...src, body: src.body(cols, columnsOf(db, 'process_steps')) } : src);
  }
  return out;
}
// The version plus exactly what the index reads: only a change to that (a new version, a source
// table appearing, or a process column it uses coming or going) makes the index again. A column added
// to tasks for something else leaves it alone (a rebuild rewrites ~20 MB).
const signature = (ready) => [SEARCH_VERSION, ...ready.map((s) => `${s.table}:${s.title}:${s.body}:${s.task}`)].join('|');

export function setupSearch(db) {
  const version = db.prepare('SELECT value FROM meta WHERE key = ?').get(META_KEY)?.value;
  const resolved = resolveSources(db);
  const sig = signature(resolved);
  // "2 tasks(...) ..." is the first release's record of this same index (every column of every
  // table): kept, so moving to the narrower record doesn't rebuild ~20 MB for nothing.
  const firstRelease = version?.startsWith(`${SEARCH_VERSION} `) && SEARCH_VERSION === '2';
  if (version !== sig && !firstRelease) {
    for (const t of db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'search\\_%' ESCAPE '\\'").all()) db.exec(`DROP TRIGGER IF EXISTS "${t.name}"`);
    db.exec('DROP TABLE IF EXISTS search_docs_vocab; DROP TABLE IF EXISTS search_docs;');
    db.prepare("DELETE FROM meta WHERE key LIKE 'search_fill_%'").run();
  }
  db.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS search_docs USING fts5(title, body, kind UNINDEXED, task_id UNINDEXED, src UNINDEXED, tokenize = 'unicode61 remove_diacritics 2', prefix = '2 3 4');
    CREATE VIRTUAL TABLE IF NOT EXISTS search_docs_vocab USING fts5vocab(search_docs, row);`);
  db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(META_KEY, sig);
  // Recently opened tasks for the empty search box.
  db.exec('CREATE INDEX IF NOT EXISTS tasks_seen ON tasks(seen_at) WHERE seen_at IS NOT NULL');
  const ready = [];
  for (const s of resolved) {
    const n = `search_v${SEARCH_VERSION}_${s.table}`;
    const del = (row) => `DELETE FROM search_docs WHERE rowid = ${docId(s.kind, row)};`;
    db.exec(`CREATE TRIGGER IF NOT EXISTS "${n}_ai" AFTER INSERT ON ${s.table} BEGIN ${insertDoc(s, 'new')} END;
      CREATE TRIGGER IF NOT EXISTS "${n}_ad" AFTER DELETE ON ${s.table} BEGIN ${del('old')} END;
      CREATE TRIGGER IF NOT EXISTS "${n}_au" AFTER UPDATE${s.kind === KINDS.process ? '' : ` OF ${s.cols.join(', ')}`} ON ${s.table} BEGIN ${del('old')} ${insertDoc(s, 'new')} END;`);
    ready.push(s);
  }
  // A process's steps (what is done and who does it) are part of its text.
  const proc = ready.find((s) => s.kind === KINDS.process);
  if (proc) {
    const redo = (row) => `DELETE FROM search_docs WHERE rowid = ${row}.process_id * 16 + ${proc.kind};
      ${COLS} SELECT ${docCols(proc, 'p')} FROM processes p WHERE p.id = ${row}.process_id;`;
    const n = `search_v${SEARCH_VERSION}_process_steps`;
    db.exec(`CREATE TRIGGER IF NOT EXISTS "${n}_ai" AFTER INSERT ON process_steps BEGIN ${redo('new')} END;
      CREATE TRIGGER IF NOT EXISTS "${n}_ad" AFTER DELETE ON process_steps BEGIN ${redo('old')} END;
      CREATE TRIGGER IF NOT EXISTS "${n}_au" AFTER UPDATE ON process_steps BEGIN ${redo('old')} ${redo('new')} END;`);
  }
  return ready;
}

// The first fill of what was written before the index: a slice at a time, so the server keeps
// answering (about 20 MB of text on the live data). Rows written meanwhile are put in by the
// triggers and skipped here. Returns true once everything is in.
export function fillSome(db, sources, { budgetMs = 25 } = {}) {
  const t0 = Date.now();
  for (const s of sources) {
    const key = `search_fill_${s.table}`;
    const done = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value;
    if (done === 'done') continue;
    let from = Number(done) || 0;
    const step = db.prepare(`${COLS} SELECT ${docCols(s, 's')} FROM ${s.table} s
      WHERE s.rowid > ? AND s.rowid <= ? AND NOT EXISTS (SELECT 1 FROM search_docs d WHERE d.rowid = ${docId(s.kind, 's')})`);
    const max = db.prepare(`SELECT MAX(rowid) AS m FROM ${s.table}`).get().m || 0;
    const save = db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    while (from < max) {
      const to = from + 50;
      db.transaction(() => {
        step.run(from, to);
        save.run(key, String(to));
      })();
      from = to;
      if (Date.now() - t0 > budgetMs) return false;
    }
    save.run(key, 'done');
  }
  return true;
}

// --- Words -------------------------------------------------------------------------------------
// Lower case, accents off, split on anything that isn't a letter or a digit.
export const fold = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');
export const wordsOf = (s) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);

// Edit distance with swaps of two letters counted as one (optimal string alignment), giving up once
// it is past `max`.
export function editDistance(a, b, max = 2) {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  let prev2 = null;
  let prev = Array.from({ length: lb + 1 }, (_, j) => j);
  for (let i = 1; i <= la; i++) {
    const cur = [i];
    let low = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < low) low = v;
    }
    if (low > max) return max + 1;
    prev2 = prev;
    prev = cur;
  }
  return prev[lb];
}

// How many typos a word may have and still count.
// Words with digits in (refs, dates, amounts) must be typed right.
const allowed = (n, t = '') => (/\d/.test(t) ? 0 : n >= 8 ? 2 : n >= 4 ? 1 : 0);

// Scores a typo earns; anything else is a real match.
const TYPO1 = 0.6;
const TYPO2 = 0.45;
const isTypo = (x) => x === TYPO1 || x === TYPO2;

// How well one typed word matches one word of a title (0 = not at all).
export function wordScore(t, w) {
  if (w === t) return 1;
  if (w.startsWith(t)) return t.length >= 2 ? 0.8 + 0.15 * (t.length / w.length) : 0.55;
  if (t.length >= 3 && w.includes(t)) return 0.55;
  const max = allowed(t.length, t);
  if (!max) return 0;
  const d = editDistance(t, w, max);
  if (d <= max) return d === 1 ? TYPO1 : TYPO2;
  // A typo in the start of a longer word ("greenw" -> greenwich is a prefix; "grenwi" is a typo of one).
  if (w.length > t.length && editDistance(t, w.slice(0, t.length), 1) <= 1) return TYPO2;
  if (w.length > t.length + 1 && editDistance(t, w.slice(0, t.length + 1), 1) <= 1) return TYPO2;
  return 0;
}

// A title against the typed words: null when any word has no match.
export function scoreTitle(entry, tokens, phrase, memo = new Map()) {
  let sum = 0;
  let typoOnly = true;
  let weakest = 1;
  const pos = [];
  for (const t of tokens) {
    let seen = memo.get(t);
    if (!seen) memo.set(t, (seen = new Map()));
    let best = 0;
    let where = -1;
    const words = entry.words;
    for (let i = 0; i < words.length; i++) {
      const w = words[i];
      let s = seen.get(w);
      if (s === undefined) seen.set(w, (s = wordScore(t, w)));
      if (s > best) {
        best = s;
        where = i;
      }
    }
    // Words run together ("harbourcoffee", "samplecompany") or a piece across two words.
    if (best < 0.5 && t.length >= 4 && entry.joined.includes(t)) best = 0.5;
    if (!best) return null;
    if (!isTypo(best)) typoOnly = false;
    if (best < weakest) weakest = best;
    sum += best;
    pos.push(where);
  }
  let score = sum / tokens.length;
  if (entry.norm === phrase || entry.names?.includes(phrase)) score += 1;
  else if (entry.norm.startsWith(phrase)) score += 0.2;
  else if (phrase.length >= 4 && entry.norm.includes(phrase)) score += 0.15;
  if (pos.length > 1 && pos.every((p, i) => !i || p === pos[i - 1] + 1)) score += 0.15;
  score -= Math.min(0.12, (entry.size ?? entry.words.length) * 0.006);
  // strong: every word typed is a word of the title or the start of one
  return { score, typoOnly, strong: weakest >= 0.8 };
}

// Where the typed words matched in a title, for marking: [start, end] pairs.
export function highlights(title, tokens) {
  const out = [];
  const re = /[\p{L}\p{N}]+/gu;
  let m;
  while ((m = re.exec(title))) {
    const w = fold(m[0]);
    if (w.length !== m[0].length) {
      // accents folded away change lengths: mark the whole word if it matched at all
      if (tokens.some((t) => wordScore(t, w))) out.push([m.index, m.index + m[0].length]);
      continue;
    }
    let mark = null;
    for (const t of tokens) {
      const s = wordScore(t, w);
      if (!s) continue;
      const span = w.startsWith(t) ? [0, t.length] : t.length >= 3 && w.includes(t) ? [w.indexOf(t), w.indexOf(t) + t.length] : [0, w.length];
      if (!mark || span[1] - span[0] > mark[1] - mark[0]) mark = span;
    }
    if (mark) out.push([m.index + mark[0], m.index + mark[1]]);
  }
  return out;
}

// --- Typos in text: the index's own words ------------------------------------------------------
// Read in a worker thread on its own read-only connection (a full read of the word list takes a
// few hundred milliseconds on the live data), refreshed every few minutes.
const VOCAB_SQL = "SELECT term, doc FROM search_docs_vocab WHERE length(term) BETWEEN 4 AND 30 AND term GLOB '*[a-z]*'";
export function readVocab(db) {
  return db.prepare(VOCAB_SQL).all().map((r) => [r.term, r.doc]);
}
const WORKER_SRC = `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require(workerData.driver);
const db = new Database(workerData.file, { readonly: true, fileMustExist: true });
const rows = db.prepare(${JSON.stringify(VOCAB_SQL)}).raw().all();
db.close();
parentPort.postMessage(rows);
`;
function vocabIndex(rows) {
  const byLen = new Map();
  const doc = new Map();
  for (const [term, n] of rows) {
    doc.set(term, n);
    let a = byLen.get(term.length);
    if (!a) byLen.set(term.length, (a = []));
    a.push(term);
  }
  return { byLen, doc, size: rows.length };
}

// --- The search ---------------------------------------------------------------------------------
const OPEN = new Set(['needs_you', 'working', 'waiting', 'review']);
const PAGES = [
  ['Overview', '/overview', 'overview projects big picture strategy'],
  ['Tasks', '/', 'tasks home inbox'],
  ['Routines', '/routines', 'routines scheduled jobs crons'],
  ['Processes', '/processes', 'processes maps loops'],
  ['Projects', '/projects', 'projects'],
  ['Usage', '/usage', 'usage tokens cost spend'],
  ['Runs and limits', '/runs', 'runs running now limits settings agents helpers at once slots line'],
  ['Settings', '/settings', 'settings account working hours quiet'],
  ['Errors', '/errors', 'errors faults app'],
];
const DAY = 86400_000;

export function createSearch({ db, log = console, workerVocab = true, driver = 'better-sqlite3' } = {}) {
  let sources = [];
  let filling = false;
  let filled = false;
  const ensure = () => {
    if (!sources.length || sources.length < SOURCES.length) sources = setupSearch(db);
    if (!filled && !filling) {
      filling = true;
      const tick = () => {
        try {
          filled = fillSome(db, sources);
        } catch (e) {
          log.error?.(`search fill: ${e.message}`);
          filled = true;
        }
        if (filled) {
          filling = false;
          vocabAt = 0; // the first full word list
        } else setImmediate(tick);
      };
      tick();
    }
  };

  // Titles and names, kept in memory and topped up by what changed since.
  const cat = new Map(); // key -> entry
  let titled = null; // the entries matched by title (no routine runs), made again after a change
  let taskMark = 0;
  let otherAt = 0;
  const entry = (e) => {
    // Routine runs are never matched by title (their routine is), so their words aren't worked out.
    if (e.run) return e;
    const norm = fold(e.title).replace(/\s+/g, ' ').trim();
    e.norm = norm;
    const own = wordsOf(e.title);
    e.size = own.length;
    // Other names it goes by (a workspace's key and aliases), each one typed in full counts as its name.
    e.names = (e.alt || []).map((n) => fold(n).replace(/[^\p{L}\p{N}]+/gu, ' ').trim()).filter(Boolean);
    e.words = own.concat(e.extra ? wordsOf(e.extra) : [], ...e.names.map(wordsOf));
    e.joined = e.words.join('');
    return e;
  };
  const refs = new Map(); // lower-case ref -> key
  let taskAllAt = 0;
  function keepTask(r) {
    const key = `t${r.id}`;
    if (r.status === 'chat' || r.deleted_at) return void cat.delete(key);
    refs.set(String(r.ref).toLowerCase(), key);
    cat.set(key, entry({ kind: 'task', key, id: r.id, ref: r.ref, title: r.title || r.ref, status: r.status, at: r.updated_at, run: !!r.run_key, brand: r.brand, url: `/t/${r.ref}` }));
  }
  // The first read of every task's title, a slice at a time with the thread given back in between: all
  // 26,000 in one go held every page for a quarter of a second after each start. A search made
  // meanwhile reads them all itself (refresh), and this stops. Tasks changed while it goes are newer than
  // the mark it ends on, so the next refresh reads them again.
  const FILL_TASKS = 1000;
  async function fillTasks() {
    const upTo = db.prepare('SELECT MAX(updated_at) AS at FROM tasks').get().at || 0;
    for (let last = 0; db.open && !taskMark; ) {
      const rows = db.prepare(`SELECT t.id, t.ref, t.title, t.status, t.updated_at, t.run_key, t.deleted_at, b.key AS brand FROM tasks t LEFT JOIN brands b ON b.id = t.brand_id
        WHERE t.id > ? ORDER BY t.id LIMIT ?`).all(last, FILL_TASKS);
      for (const r of rows) keepTask(r);
      if (rows.length < FILL_TASKS) {
        taskMark = upTo;
        taskAllAt = Date.now();
        titled = null;
        return;
      }
      last = rows.at(-1).id;
      await new Promise((r) => setImmediate(r));
    }
  }
  function refresh(now = Date.now()) {
    const size = cat.size;
    const before = taskMark;
    // Every ten minutes, tasks deleted since go too (their ids, from the index alone).
    if (taskMark && Math.abs(now - taskAllAt) > 10 * 60_000) {
      taskAllAt = now;
      const ids = new Set(db.prepare('SELECT id FROM tasks').pluck().all());
      for (const [k, e] of cat) {
        if (k[0] === 't' && !ids.has(e.id)) {
          cat.delete(k);
          refs.delete(String(e.ref).toLowerCase());
        }
      }
    }
    if (!taskMark) taskAllAt = now;
    const rows = db
      .prepare(`SELECT t.id, t.ref, t.title, t.status, t.updated_at, t.run_key, t.deleted_at, b.key AS brand FROM tasks t INDEXED BY tasks_list LEFT JOIN brands b ON b.id = t.brand_id
        WHERE t.updated_at >= ? ORDER BY t.updated_at`)
      .all(taskMark);
    for (const r of rows) {
      keepTask(r);
      if (r.updated_at > taskMark) taskMark = r.updated_at;
    }
    if (Math.abs(now - otherAt) > 30_000) {
      otherAt = now;
      for (const k of [...cat.keys()]) if (k[0] !== 't') cat.delete(k);
      if (has(db, 'projects')) {
        for (const p of db.prepare(`SELECT p.id, p.name, p.slug, p.status, p.updated_at, ${columnsOf(db, 'projects').has('aliases') ? 'p.aliases' : "'[]' AS aliases"}, b.key AS brand FROM projects p LEFT JOIN brands b ON b.id = p.brand_id`).all()) {
          cat.set(`p${p.id}`, entry({ kind: 'project', key: `p${p.id}`, id: p.id, title: p.name, status: p.status, at: p.updated_at, brand: p.brand, alt: projectAliases(p), url: `/projects/${p.slug}` }));
        }
      }
      if (has(db, 'processes')) {
        const pc = columnsOf(db, 'processes');
        for (const p of db.prepare(`SELECT p.id, p.name, p.slug, p.updated_at, ${pc.has('brand_id') ? 'b.key' : 'NULL'} AS brand FROM processes p${pc.has('brand_id') ? ' LEFT JOIN brands b ON b.id = p.brand_id' : ''}`).all()) {
          cat.set(`c${p.id}`, entry({ kind: 'process', key: `c${p.id}`, id: p.id, title: p.name, at: p.updated_at, brand: p.brand, url: processHref(p) }));
        }
      }
      const tcols = columnsOf(db, 'task_types');
      for (const r of db.prepare(`SELECT id, name, ${tcols.has('link_code') ? 'link_code' : 'NULL AS link_code'}, ${tcols.has('last_run_at') ? 'last_run_at' : 'NULL AS last_run_at'}, ${tcols.has('enabled') ? 'enabled' : '1 AS enabled'} FROM task_types`).all()) {
        cat.set(`r${r.id}`, entry({ kind: 'routine', key: `r${r.id}`, id: r.id, title: r.name, at: r.last_run_at ? Number(new Date(r.last_run_at)) || 0 : 0, off: !r.enabled, url: routineHref(r) }));
      }
      for (const t of db.prepare("SELECT t.id, t.name, t.slug, t.kind, b.key AS brand, b.aliases FROM tags t LEFT JOIN brands b ON b.id = t.brand_id WHERE t.kind IN ('brand', 'work')").all()) {
        let aliases = [];
        try {
          aliases = JSON.parse(t.aliases || '[]');
        } catch {
          // no other names
        }
        cat.set(`w${t.id}`, entry({ kind: t.kind === 'brand' ? 'workspace' : 'tag', key: `w${t.id}`, id: t.id, title: t.name, alt: [t.brand, ...aliases].filter(Boolean), brand: t.brand, url: `/?tags=${encodeURIComponent(t.slug)}` }));
      }
      for (const [title, url, extra] of PAGES) cat.set(`g${url}`, entry({ kind: 'page', key: `g${url}`, title, extra, url }));
      titled = null;
    }
    if (cat.size !== size || taskMark !== before) titled = null;
    if (!titled) titled = [...cat.values()].filter((e) => !e.run);
  }

  // The word list for typos in text.
  let vocab = { byLen: new Map(), doc: new Map(), size: 0 };
  let vocabAt = -1;
  let vocabBusy = false;
  const file = db.name && db.name !== ':memory:' && !db.memory ? db.name : null;
  function loadVocab(now = Date.now()) {
    if (vocabBusy || (vocabAt >= 0 && now - vocabAt < 5 * 60_000) || !has(db, 'search_docs_vocab')) return;
    vocabAt = now;
    if (!workerVocab || !file) {
      vocab = vocabIndex(readVocab(db));
      return;
    }
    vocabBusy = true;
    try {
      const w = new Worker(WORKER_SRC, { eval: true, workerData: { file, driver: import.meta.resolve ? new URL(import.meta.resolve(driver)).pathname : driver } });
      w.once('message', (rows) => {
        vocab = vocabIndex(rows);
        vocabBusy = false;
        w.terminate();
      });
      w.once('error', (e) => {
        vocabBusy = false;
        log.error?.(`search words: ${e.message}`);
      });
      w.once('exit', () => {
        vocabBusy = false;
      });
    } catch (e) {
      vocabBusy = false;
      log.error?.(`search words: ${e.message}`);
    }
  }
  // Words the index holds that a typed word may have meant (none when it is a word already).
  const fixes = new Map();
  function corrections(t) {
    const max = allowed(t.length, t);
    if (!max || !vocab.size) return [];
    if ((vocab.doc.get(t) || 0) >= 2) return [];
    const key = `${vocab.size}:${t}`;
    if (fixes.has(key)) return fixes.get(key);
    const found = [];
    for (let len = t.length - max; len <= t.length + max; len++) {
      for (const w of vocab.byLen.get(len) || []) {
        // A typo rarely changes both of the first two letters (a swap of them is allowed).
        if (w[0] !== t[0] && w[1] !== t[1] && !(w[0] === t[1] && w[1] === t[0])) continue;
        const d = editDistance(t, w, max);
        if (d <= max) found.push([w, d, vocab.doc.get(w)]);
      }
    }
    found.sort((a, b) => a[1] - b[1] || b[2] - a[2]);
    const out = found.slice(0, 4).map((f) => f[0]);
    if (fixes.size > 2000) fixes.clear();
    fixes.set(key, out);
    return out;
  }

  // What text matches each typed word: its start, or a word it may have meant.
  // whole: two letters are found in text as a whole word, so only that is marked there.
  const textTerms = (tokens, inText = false) => tokens.filter((t) => t.length >= 2).map((t) => ({ prefix: t, exact: corrections(t), whole: inText && t.length === 2 }));
  const quote = (w) => `"${w.replace(/"/g, '""')}"`;
  function textQuery(tokens, mode) {
    const parts = tokens
      .filter((t) => t.length >= 2)
      .map((t) => {
        // Two or three letters as a whole word ("qa", "tax"); longer as the start of one ("neur").
        // One letter finds plenty by title and is left out of text.
        const alts = [t.length >= 4 ? `${quote(t)}*` : quote(t), ...corrections(t).map(quote)];
        return alts.length > 1 ? `(${alts.join(' OR ')})` : alts[0];
      });
    return parts.length ? parts.join(mode === 'any' ? ' OR ' : ' AND ') : '';
  }

  // The text of one document (a plain rowid lookup: with MATCH, FTS5 ignores the rowid and snippet()
  // gave every result the first match's text).
  const bodyStmt = () => db.prepare('SELECT body FROM search_docs WHERE rowid = ?');
  const taskTagStmt = () => db.prepare('SELECT 1 FROM task_tags x JOIN tags g ON g.id = x.tag_id WHERE x.task_id = ? AND g.slug = ?');
  // An ask with no task, as a result: its question as the title, opening its conversation on the
  // Asks page. A cancelled one, or one gone since, is no result.
  const askEntry = (rowid) => {
    const a = db.prepare("SELECT id, text, files, started, status FROM asks WHERE rowid = ? AND status != 'cancelled'").get(rowid);
    if (!a) return null;
    const title = String(a.text || '').replace(/\s+/g, ' ').trim();
    return { kind: 'ask', key: `a${rowid}`, id: a.id, title: title.length > 120 ? `${title.slice(0, 119)}…` : title || 'Files', url: `/asks/${encodeURIComponent(a.id)}#a-${encodeURIComponent(a.id)}`, at: a.started };
  };

  // The status as the person looking reads it: another person's card is waiting for them.
  const statusLabel = (t) => (waitsFor(db, t) ? `Waiting for ${waitsFor(db, t)}` : STATUS_LABELS[t.status] || t.status);

  // Recently opened tasks, for the empty box.
  function recent(limit) {
    return db
      .prepare("SELECT t.id, t.ref, t.title, t.status, t.owner_id, t.updated_at, t.summary, b.key AS brand FROM tasks t INDEXED BY tasks_seen LEFT JOIN brands b ON b.id = t.brand_id WHERE t.seen_at IS NOT NULL AND t.run_key IS NULL AND t.status != 'chat' AND t.deleted_at IS NULL ORDER BY t.seen_at DESC LIMIT ?")
      .all(limit)
      .map((r) => ({ kind: 'task', ref: r.ref, title: r.title, url: `/t/${r.ref}`, status: r.status, label: statusLabel(r), brand: r.brand, at: r.updated_at, line: plain(r.summary), hl: [] }));
  }

  // The search itself. Returns { results, more, took }.
  function search(q, { limit = 20, tags = [], now = Date.now() } = {}) {
    const t0 = performance.now();
    ensure();
    loadVocab(now);
    refresh(now);
    const ph = { ready: performance.now() - t0 };
    const raw = String(q ?? '').trim().slice(0, 200);
    if (!raw) {
      const rec = recent(8);
      const pages = PAGES.slice(0, 5).map(([title, url]) => ({ kind: 'page', title, url, hl: [] }));
      return { results: rec, pages, more: false, took: performance.now() - t0, empty: true };
    }
    const tokens = [...new Set(wordsOf(raw))].slice(0, 8);
    const phrase = fold(raw).replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (!tokens.length) return { results: [], more: false, took: performance.now() - t0 };
    const found = new Map(); // key -> { e, score, where, docRow }
    const boost = (e) => {
      let b = 0;
      if (e.kind === 'task') {
        if (OPEN.has(e.status)) b += 12;
        b += 8 * Math.exp(-Math.max(0, now - (e.at || 0)) / (14 * DAY));
        if (e.run) b -= 60;
      } else if (e.kind === 'project') b += OPEN.has(e.status) || e.status === 'active' || !e.status ? 6 : 2;
      else if (e.kind === 'workspace') b += 35; // typing a workspace's name or key means the workspace
      else if (e.kind === 'routine') b += e.off ? -12 : -2; // one-offs that ran, and stopped jobs, after live ones
      else if (e.kind === 'page') b += 15;
      else if (e.kind === 'ask') b += 3 + 8 * Math.exp(-Math.max(0, now - (e.at || 0)) / (14 * DAY)); // newer asks first, like tasks
      else b += 3;
      return b;
    };

    // 1. An exact ref.
    for (const refLike of typedRefs(raw)) {
      const exact = cat.get(refs.get(refLike));
      if (exact) found.set(exact.key, { e: exact, score: 1000, title: true });
      // The start of a ref ("hc-103"): those tasks, newest first.
      for (const [r, key] of refs) {
        if (r !== refLike && r.startsWith(refLike)) {
          const e = cat.get(key);
          if (e && !e.run) found.set(key, { e, score: 150 + boost(e), title: true });
        }
      }
    }

    // 2. Titles and names.
    const memo = new Map();
    for (const e of titled) {
      const m = scoreTitle(e, tokens, phrase, memo);
      if (!m) continue;
      // Every word whole or begun in the title: above anything found only in text. A title matched
      // through typos or pieces of words competes with text matches on how good each is.
      const score = (m.strong ? 100 : 10) + 100 * m.score + boost(e);
      const had = found.get(e.key);
      if (!had || had.score < score) found.set(e.key, { e, score, title: true });
    }

    ph.titles = performance.now() - t0;
    const gone = new Set(db.prepare('SELECT id FROM tasks WHERE deleted_at IS NOT NULL').all().map((t) => t.id));
    // 3. Text: every word, else any word when every word finds nothing at all.
    const hits = [];
    for (const mode of ['all', 'any']) {
      const expr = textQuery(tokens, mode);
      if (!expr) break;
      try {
        hits.push(...db.prepare('SELECT rowid, kind, task_id, src, bm25(search_docs, 6.0, 1.0) AS r FROM search_docs WHERE search_docs MATCH ? ORDER BY rank LIMIT 400').all(expr).map((h) => ({ ...h, expr, mode })));
      } catch (e) {
        log.error?.(`search text "${expr}": ${e.message}`);
      }
      if (hits.length || found.size || tokens.length === 1) break;
    }
    ph.text = performance.now() - t0;
    const bestR = hits.length ? Math.min(...hits.map((h) => h.r)) : -1;
    for (const h of hits) {
      const key = h.task_id != null ? `t${h.task_id}` : h.kind === KINDS.project ? `p${h.src}` : h.kind === KINDS.process ? `c${h.src}` : h.kind === KINDS.routine ? `r${h.src}` : h.kind === KINDS.ask ? `a${h.src}` : null;
      // An ask that became no task (a plain answer) is a result of its own: it opens on the Asks page.
      if (h.task_id != null && gone.has(h.task_id)) continue;
      const e = key && (key[0] === 'a' ? askEntry(h.src) : cat.get(key));
      if (!e) continue; // a chat, or something deleted since
      const rel = bestR < 0 ? h.r / bestR : 0; // 1 = the best match
      const score = 60 * rel * (h.mode === 'any' ? 0.5 : 1) + boost(e);
      const had = found.get(key);
      if (had?.title || had?.score >= 1000) {
        // Its text matches too: a little more, once, for the best of its matches.
        const more = 8 * rel;
        if (more > (had.textBonus || 0)) {
          had.score += more - (had.textBonus || 0);
          had.textBonus = more;
        }
        continue;
      }
      if (!had || had.score < score) found.set(key, { e, score, hit: h });
    }

    let list = [...found.values()];
    if (tags.length) {
      const st = taskTagStmt();
      list = list.filter((f) => f.e.kind === 'task' && tags.every((slug) => st.get(f.e.id, slug)));
    }
    list.sort((a, b) => b.score - a.score || (b.e.at || 0) - (a.e.at || 0));
    // Routine runs: two at most, after everything else.
    let runs = 0;
    list = list.filter((f) => !f.e.run || runs++ < 2);
    const more = list.length > limit;
    list = list.slice(0, limit);

    // What each result shows: the title (marked where it matched) and the line under it.
    const bodyOf = bodyStmt();
    const terms = textTerms(tokens);
    const inText = textTerms(tokens, true);
    const summaries = new Map(
      db
        .prepare('SELECT id, status, owner_id, summary, needs FROM tasks WHERE id IN (SELECT value FROM json_each(?))')
        .all(JSON.stringify(list.filter((f) => f.e.kind === 'task').map((f) => f.e.id)))
        .map((r) => [r.id, { line: r.status === 'needs_you' && r.needs ? r.needs : r.summary || r.needs, label: statusLabel(r) }]),
    );
    const results = list.map((f) => {
      const e = f.e;
      let line = '';
      let where = '';
      if (f.hit && !f.title) {
        line = snippet(bodyOf.get(f.hit.rowid)?.body, inText);
        where = e.kind === 'ask' ? '' : WHERE[f.hit.kind] || '';
      }
      // A title match shows the task's summary, its matches marked too.
      if (!line && e.kind === 'task') line = snippet(summaries.get(e.id)?.line, terms);
      return {
        kind: e.kind,
        ref: e.kind === 'task' ? e.ref : undefined,
        title: e.title,
        hl: highlights(e.title, tokens),
        url: e.url,
        status: e.kind === 'task' ? e.status : undefined,
        label: e.kind === 'task' ? summaries.get(e.id)?.label || STATUS_LABELS[e.status] || e.status : undefined,
        brand: e.brand || undefined,
        at: e.kind === 'task' || e.kind === 'ask' ? e.at : undefined,
        ask: e.kind === 'ask' ? e.id : undefined,
        run: e.run || undefined,
        where: where || undefined,
        line: line ? line.slice(0, 400) : undefined,
        score: Math.round(f.score * 10) / 10,
      };
    });
    ph.lines = performance.now() - t0;
    return { results, more, took: performance.now() - t0, phases: ph };
  }

  // The first fill and word list start soon after start-up rather than on the first search.
  const warm = async () => {
    try {
      ensure();
      await fillTasks();
      if (db.open) refresh();
    } catch (e) {
      log.error?.(`search: ${e.message}`);
    }
  };
  return { search, warm, refresh, vocab: () => vocab, filled: () => filled, ensure };
}

// The piece of a long text around its best match: the 160 characters holding the most of the typed
// words, with each match between \u0001 and \u0002 (the page marks them). terms: [{ prefix, exact, whole }].
export function snippet(text, terms, width = 160) {
  const body = plain(text, 100_000);
  if (!body) return '';
  const hits = [];
  const re = /[\p{L}\p{N}]+/gu;
  let m;
  while ((m = re.exec(body)) && hits.length < 400) {
    const w = fold(m[0]);
    const i = terms.findIndex((t) => (t.whole ? w === t.prefix : w.startsWith(t.prefix)) || t.exact.includes(w));
    if (i >= 0) hits.push({ at: m.index, end: m.index + m[0].length, term: i });
  }
  if (!hits.length) return body.length > width ? `${body.slice(0, width).replace(/\s+\S*$/, '')}…` : body;
  let best = 0;
  let bestN = 0;
  for (let a = 0; a < hits.length; a++) {
    const seen = new Set();
    for (let b = a; b < hits.length && hits[b].end - hits[a].at <= width; b++) seen.add(hits[b].term);
    if (seen.size > bestN) {
      bestN = seen.size;
      best = a;
    }
  }
  // From the start when the match is near it; else a little before the match.
  // A line shows ~70 characters on a computer and two short lines on a phone, so the match sits
  // near the start: from the beginning when it is early, else a few words before it.
  let start = hits[best].at < 40 ? 0 : Math.max(0, hits[best].at - 24);
  if (start > 0) {
    const sp = body.indexOf(' ', start);
    start = sp >= 0 && sp < hits[best].at ? sp + 1 : start;
  }
  let end = Math.min(body.length, start + width);
  if (end < body.length) {
    const sp = body.lastIndexOf(' ', end);
    if (sp > hits[best].end) end = sp;
  }
  let out = '';
  let pos = start;
  for (const h of hits) {
    if (h.at < start || h.end > end) continue;
    out += `${body.slice(pos, h.at)}\u0001${body.slice(h.at, h.end)}\u0002`;
    pos = h.end;
  }
  out += body.slice(pos, end);
  return `${start > 0 ? '…' : ''}${out}${end < body.length ? '…' : ''}`;
}

// One line of plain text from markdown-ish text.
export const plain = (s, max = 300) => (s ? String(s).replace(/```\w*/g, ' ').replace(/[*_`#>]+/g, '').replace(/\s+/g, ' ').trim().slice(0, max) : '');

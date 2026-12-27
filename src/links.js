// Readable links: every record a person opens has its own path,
// /<things>/<code>/<words>. The code is a short random per-record code (6 characters from 30 letters
// and digits, no 0/1/i/l/o/u) that identifies the record; the words come from its name and are
// decoration: ignored when the link is read, and corrected to the current name by the page.
// Old links (/type/298, /run/local-<hash>, /errors/203, /runs/none%3Aagent%3Astep_labels) keep
// working forever and redirect here.
import crypto from 'node:crypto';
import { zoned } from './clock.js';
import { refPattern } from './refs.js';

export const CODE_ALPHABET = '23456789abcdefghjkmnpqrstvwxyz';
const CODE_RE = /^[2-9a-hjkmnp-tv-z]{6}$/i;
export const isLinkCode = (s) => CODE_RE.test(String(s || ''));

// Each letter equally likely (a byte % 30 favoured the first 16).
export function newCode() {
  let out = '';
  for (let i = 0; i < 6; i++) out += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return out;
}

// One random code in SQL, for the insert triggers (a code that happens to be taken is skipped
// there and filled from here, with retries, when the app starts or the record is first opened).
const pick = `substr('${CODE_ALPHABET}', (abs(random()) % 30) + 1, 1)`;
export const RANDOM_CODE_SQL = Array(6).fill(pick).join(' || ');

// Task refs in a name (SYS-49, (SC-15)) mean nothing to a person reading an address.
const REFS = refPattern((ref) => `\\(?\\b${ref}\\b\\)?`, 'g');

// The words: lower-case ASCII from the name, at most ~60 characters cut at a word break.
export function slugify(text, max = 60) {
  const s = String(text || '')
    .replace(REFS(), ' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1);
  const at = cut.lastIndexOf('-');
  return (at > 20 ? cut.slice(0, at) : s.slice(0, max)).replace(/-+$/, '');
}

const UK_DAY = zoned({ day: 'numeric', month: 'short' }, 'en-GB');

// --- Routines: /routines/<code>/<words>, its chat /routines/<code>/<words>/chat --------------

// A routine called "Chat" must not read as its own chat page.
// Kept per name: every list and process map links each routine, many times per render.
const wordsOf = new Map();
const routineWords = (name) => {
  let w = wordsOf.get(name);
  if (w === undefined) {
    if (wordsOf.size > 5000) wordsOf.clear();
    w = slugify(name) || 'routine';
    if (w === 'chat') w = 'chat-routine';
    wordsOf.set(name, w);
  }
  return w;
};
// t: { id, link_code, name }. Without a code yet, the old address (it redirects once there is one).
export function routineHref(t, { chat = false } = {}) {
  if (!t) return '/routines';
  const base = t.link_code ? `/routines/${t.link_code}/${routineWords(t.name)}` : `/type/${t.id}`;
  return chat ? `${base}/chat` : base;
}

// --- Errors: /errors/<code>/<words of the message> -----------------------------------------
export function errorHref(g) {
  if (!g) return '/errors';
  return g.link_code ? `/errors/${g.link_code}/${slugify(g.message, 50) || 'error'}` : `/errors/${g.id}`;
}

// --- Runs: /runs/<code>/<routine or run name>-<day> ----------------------------------------
// run: { session_id, link_code, name, started_at (seconds) }
export function runWords(run) {
  const name = slugify(String(run.name || '').replace(/\s+·\s+[A-Z][a-z]{2} \d{1,2} \d{1,2}:\d{2}$/, ''), 48) || 'run';
  const day = run.started_at ? slugify(UK_DAY.format(new Date(run.started_at * 1000))) : '';
  return day ? `${name}-${day}` : name;
}
export const runHref = (run) => (run.link_code ? `/runs/${run.link_code}/${runWords(run)}` : `/run/${encodeURIComponent(run.session_id)}`);

// --- Groups of runs tied to no task (Runs and limits): /runs/ask, /runs/<agent>-<group words> ----------
// The stored key is 'ask' or 'none:<agent>:<source>' (lower-case letters and underscores).
export function runGroupHref(key) {
  const k = String(key || '');
  if (k === 'ask') return '/runs/ask';
  const m = /^none:([a-z]+):([a-z_]+)$/.exec(k);
  return m ? `/runs/${m[1]}-${m[2].replace(/_/g, '-')}` : `/runs/${encodeURIComponent(k)}`;
}
// The address part back to the stored key; null when it is no group.
export function runGroupKey(part) {
  const p = String(part || '');
  if (p === 'ask') return 'ask';
  if (/^none:[a-z]+:[a-z_]+$/.test(p)) return p;
  const m = /^([a-z]+)-([a-z][a-z-]*)$/.exec(p);
  return m ? `none:${m[1]}:${m[2].replace(/-/g, '_')}` : null;
}

// --- Database --------------------------------------------------------------------------------

const hasColumn = (db, table, name) => db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === name);

// Gives every row in the table a code: nullable column (a missing code means "use the old
// address"), unique index, insert trigger, backfill.
export function setupLinkCodes(db, table) {
  if (!hasColumn(db, table, 'link_code')) db.exec(`ALTER TABLE ${table} ADD COLUMN link_code TEXT`);
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${table}_link_code ON ${table}(link_code);
    CREATE TRIGGER IF NOT EXISTS ${table}_link_code AFTER INSERT ON ${table} WHEN new.link_code IS NULL
    BEGIN UPDATE OR IGNORE ${table} SET link_code = ${RANDOM_CODE_SQL} WHERE rowid = new.rowid; END;`);
  fillLinkCodes(db, table);
}

export function fillLinkCodes(db, table, where = '', ...args) {
  const rows = db.prepare(`SELECT rowid AS r FROM ${table} WHERE link_code IS NULL${where ? ` AND ${where}` : ''}`).all(...args);
  if (!rows.length) return 0;
  const set = db.prepare(`UPDATE ${table} SET link_code = ? WHERE rowid = ? AND link_code IS NULL`);
  db.transaction(() => {
    for (const { r } of rows) {
      for (let i = 0; i < 20; i++) {
        try {
          set.run(newCode(), r);
          break;
        } catch (e) {
          if (!/UNIQUE/.test(e.message)) throw e;
        }
      }
    }
  })();
  return rows.length;
}

// Runs are in two tables (runs, cron_runs) under one session id: one code per session id.
export function setupRunLinks(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS run_links (session_id TEXT PRIMARY KEY, link_code TEXT NOT NULL UNIQUE);
    CREATE TRIGGER IF NOT EXISTS runs_link_code AFTER INSERT ON runs
    BEGIN INSERT OR IGNORE INTO run_links (session_id, link_code) VALUES (new.session_id, ${RANDOM_CODE_SQL}); END;
    CREATE TRIGGER IF NOT EXISTS cron_runs_link_code AFTER INSERT ON cron_runs
    BEGIN INSERT OR IGNORE INTO run_links (session_id, link_code) VALUES (new.session_id, ${RANDOM_CODE_SQL}); END;`);
  // Runs added since the last start that have no code (a trigger's random code was taken, or rows
  // from before the triggers): only those, from where the last start left off. Reading every run at
  // each start read 14 MB, a freeze when the host had dropped them from its cache. NOT INDEXED
  // keeps SQLite on the rows after the mark (else it reads every session id in the key index).
  const mark = (k) => Number(db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value) || 0;
  const from = { runs: mark('run_links_runs_rowid'), cron_runs: mark('run_links_cron_rowid') };
  const top = {
    runs: db.prepare('SELECT MAX(rowid) m FROM runs').get().m || 0,
    cron_runs: db.prepare('SELECT MAX(rowid) m FROM cron_runs').get().m || 0,
  };
  const missing = db.prepare(`SELECT session_id FROM runs NOT INDEXED WHERE rowid > ? AND session_id NOT IN (SELECT session_id FROM run_links)
    UNION SELECT session_id FROM cron_runs NOT INDEXED WHERE rowid > ? AND session_id NOT IN (SELECT session_id FROM run_links)`).all(from.runs, from.cron_runs);
  const save = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  db.transaction(() => {
    missing.forEach((r) => ensureRunCode(db, r.session_id));
    save.run('run_links_runs_rowid', String(top.runs));
    save.run('run_links_cron_rowid', String(top.cron_runs));
  })();
}

// The run's code, made now if it has none (a run that has only just started, or whose random
// code in the trigger was taken).
export function ensureRunCode(db, sid) {
  const get = db.prepare('SELECT link_code FROM run_links WHERE session_id = ?');
  const have = get.get(sid);
  if (have) return have.link_code;
  const add = db.prepare('INSERT OR IGNORE INTO run_links (session_id, link_code) VALUES (?, ?)');
  for (let i = 0; i < 20; i++) {
    if (add.run(sid, newCode()).changes) break;
    if (get.get(sid)) break;
  }
  return get.get(sid)?.link_code || null;
}

// What a run's readable address needs, from the database: its code, a name (its routine's name,
// else its own title, else what it belongs to: the routine, the task, or the group) and when it
// started.
export function runLinkRow(db, sid) {
  return db.prepare(`SELECT @sid AS session_id, (SELECT link_code FROM run_links WHERE session_id = @sid) AS link_code,
      COALESCE((SELECT tt.name FROM cron_runs c JOIN task_types tt ON tt.cron_job_id = c.cron_job_id WHERE c.session_id = @sid),
        NULLIF((SELECT title FROM cron_runs WHERE session_id = @sid), ''), NULLIF((SELECT title FROM runs WHERE session_id = @sid), ''),
        (SELECT tt.name FROM runs r JOIN task_types tt ON tt.id = r.owner_id WHERE r.session_id = @sid AND r.owner_kind = 'routine'),
        (SELECT t.title FROM runs r JOIN tasks t ON t.id = r.owner_id WHERE r.session_id = @sid AND r.owner_kind = 'task'),
        (SELECT REPLACE(SUBSTR(owner_key, INSTR(SUBSTR(owner_key, 6), ':') + 6), '_', ' ') FROM runs
          WHERE session_id = @sid AND owner_kind = 'none' AND owner_key LIKE 'none:%:%')) AS name,
      COALESCE((SELECT started_at FROM cron_runs WHERE session_id = @sid), (SELECT started_at FROM runs WHERE session_id = @sid)) AS started_at`)
    .get({ sid });
}
export const runPathFor = (db, sid) => runHref(runLinkRow(db, sid));
export const sidOfRunCode = (db, code) => (isLinkCode(code) ? db.prepare('SELECT session_id FROM run_links WHERE link_code = ?').get(String(code).toLowerCase())?.session_id || null : null);

// Token usage: every model call the assistant makes, attributed to the work it was for, with the
// waste patterns made visible.
//
// Source: the host's usage ledger (a Hermes plugin writes one row per model call: session,
// platform, model, provider, pool account, input / output / cache read / cache write tokens,
// tool-call hash) read through a read-only forced command (ttu_usage_ledger_serve.py, key
// LEDGER_SSH_KEY). The weeks before the ledger existed come once from Hermes' per-session totals,
// apportioned to days by the session's step times ('history', approximate by nature).
//
// Cost = what the same use would cost at API list prices: each token type at its model's own
// price (Hermes' price table, agent/usage_pricing.py; Codex models at OpenAI's prices), kept in
// model_prices by the runs sync (runs.js). The plans are subscriptions, so it is not a bill: it is
// the one figure that compares work across models and accounts. Load (input + 1.25 x cache write
// + 0.1 x cache read + 5 x output) is the older price-shaped weight, kept for callers that use it.
import { spawn } from './spawner.js'; // never from the app itself
import { describeEnd, endError, isHostDown, isStopped, runSsh } from './bridge.js';
import { claudeAccountId } from './runs.js';
import { routineHref } from './links.js';
import { isSelfAgent, selfAgent } from './self.js';
import { zoned } from './clock.js';
import { maybeRefs } from './refs.js';

export const TOKEN_SCHEMA = `
CREATE TABLE IF NOT EXISTS token_calls (
  id INTEGER PRIMARY KEY,            -- the ledger's own id
  ts REAL NOT NULL,                  -- epoch seconds (call end)
  day TEXT NOT NULL,                 -- calendar day on the install's clock
  session_id TEXT NOT NULL,
  platform TEXT, turn_id TEXT, call_n INTEGER,
  kind TEXT NOT NULL,                -- main | background_review | aux
  aux_task TEXT NOT NULL DEFAULT '', tag TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '', provider TEXT NOT NULL DEFAULT '', account TEXT NOT NULL DEFAULT '',
  input INTEGER NOT NULL DEFAULT 0, output INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0, cache_write INTEGER NOT NULL DEFAULT 0, reasoning INTEGER NOT NULL DEFAULT 0,
  ctx INTEGER NOT NULL DEFAULT 0,    -- input + cache read + cache write: the context sent
  run_kind TEXT NOT NULL DEFAULT '', -- the task run it belonged to (message, start, review, ...)
  tool_names TEXT, tool_sig TEXT, finish_reason TEXT, duration REAL
);
CREATE INDEX IF NOT EXISTS token_calls_ts ON token_calls(ts);
CREATE INDEX IF NOT EXISTS token_calls_session ON token_calls(session_id, ts);
-- The Usage report reads a window of days; without this each of its queries walked every call.
CREATE INDEX IF NOT EXISTS token_calls_day ON token_calls(day);
CREATE TABLE IF NOT EXISTS token_daily (
  day TEXT NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL, aux_task TEXT NOT NULL, tag TEXT NOT NULL,
  model TEXT NOT NULL, provider TEXT NOT NULL, account TEXT NOT NULL, run_kind TEXT NOT NULL, src TEXT NOT NULL,
  calls REAL NOT NULL DEFAULT 0, input REAL NOT NULL DEFAULT 0, output REAL NOT NULL DEFAULT 0,
  cache_read REAL NOT NULL DEFAULT 0, cache_write REAL NOT NULL DEFAULT 0, reasoning REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (day, session_id, kind, aux_task, tag, model, provider, account, run_kind, src)
);
CREATE INDEX IF NOT EXISTS token_daily_session ON token_daily(session_id);
CREATE INDEX IF NOT EXISTS token_daily_model ON token_daily(model);
CREATE TABLE IF NOT EXISTS token_sessions (
  id TEXT PRIMARY KEY, source TEXT, parent_id TEXT, title TEXT, started_at REAL, ended_at REAL, end_reason TEXT,
  category TEXT, task_id INTEGER, type_id INTEGER, brand_id INTEGER, project_id INTEGER, cron_job_id TEXT,
  resolved_at INTEGER,
  job_hint TEXT                      -- the cron job the host says ran this session (local-<hash> runs)
);
CREATE INDEX IF NOT EXISTS token_sessions_task ON token_sessions(task_id);
-- What each usage sync re-reads: sessions not attributed yet, recent unattributed ones and
-- recent untitled ones, not all 30,000 sessions every two minutes.
CREATE INDEX IF NOT EXISTS token_sessions_unresolved ON token_sessions(id) WHERE resolved_at IS NULL;
CREATE INDEX IF NOT EXISTS token_sessions_unattributed ON token_sessions(started_at) WHERE task_id IS NULL AND type_id IS NULL;
CREATE INDEX IF NOT EXISTS token_sessions_started ON token_sessions(started_at);
-- USD per million tokens at API list prices, per model (filled by the runs sync).
CREATE TABLE IF NOT EXISTS model_prices (
  model TEXT PRIMARY KEY,
  input REAL NOT NULL, output REAL NOT NULL, cache_read REAL NOT NULL, cache_write REAL NOT NULL,
  updated_at INTEGER NOT NULL
);
`;

export const LOAD_SQL = (a = '') => `(${a}input + 1.25 * ${a}cache_write + 0.1 * ${a}cache_read + 5 * ${a}output)`;
// USD at API list prices; 'p' is the model_prices row joined as mp.
export const COST_SQL = (a = '', p = 'mp.') =>
  `((${a}input * COALESCE(${p}input, 0) + ${a}output * COALESCE(${p}output, 0) + ${a}cache_read * COALESCE(${p}cache_read, 0) + ${a}cache_write * COALESCE(${p}cache_write, 0)) / 1e6)`;
export const PRICE_JOIN = 'LEFT JOIN model_prices mp ON mp.model = d.model';
export const load = (r) => (r.input || 0) + 1.25 * (r.cache_write || 0) + 0.1 * (r.cache_read || 0) + 5 * (r.output || 0);

// Where the tokens went, in the words the page uses (order = display order).
export const CATEGORIES = {
  task: 'Task chats',
  ask: 'Ask box',
  helper: 'Helpers',
  routine: 'Routines',
  worker: 'Workers (one-shot runs)',
  labels: 'Step labels',
  learning: 'Learning review',
  aux: 'Auxiliary calls',
  telegram: 'Telegram',
  team: 'Team agents',
  oneshot: 'Other one-shot runs',
  cli: 'Terminal (CLI)',
  api: 'Other API runs',
  unknown: 'Not attributed',
};
export const CATEGORY_NOTES = {
  task: 'Turns in a task’s own chat: the owner’s messages and the app’s own turns (reviews, nudges, results).',
  ask: 'The Ask box answering and filing.',
  helper: 'Helpers the assistant starts to do part of a job in parallel, from any task, routine or chat.',
  routine: 'Scheduled jobs, including scheduled checks attached to tasks.',
  worker: 'Separate assistant runs started for a task (shown on the task as workers).',
  labels: 'Wording finished runs’ steps for the timeline.',
  learning: 'Hermes’ background memory and skill review after turns (replays the turn on a cached prefix).',
  aux: 'Compression summaries, titles, vision and other side calls.',
  telegram: 'Chats on Telegram.',
  team: 'The other agents on the same host, on the same accounts.',
};
export const RUN_KINDS = {
  message: 'Owner messages', start: 'New tasks', results: 'Helper results', review: 'Status reviews', nudge: 'Still-working nudges',
  worker: 'Worker ended', continue: 'Carry on after a stop', stale: 'Stale checks', pause: 'Pause', resume: 'Resume', other: 'Outside a run',
};
// The day the app became the main way of working: the baseline split.
export const TTU_START_DAY = '2026-10-20';

const ukDayFmt = zoned({ year: 'numeric', month: '2-digit', day: '2-digit' }, 'en-CA');
export const ukDay = (sec) => ukDayFmt.format(new Date(sec * 1000));

// Reads the host's ledger bridge over ssh with its own key; one JSON document per request.
export function sshLedgerReader({ host, key, timeoutSec = 20, spawnImpl = spawn }) {
  return async (request) => {
    const { out, end } = await runSsh(spawnImpl, ['-i', key, '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${timeoutSec}`, host, request], { timeoutMs: 300_000, timeoutSec: 300 });
    let doc;
    try {
      doc = JSON.parse(out.toString('utf8'));
    } catch {
      throw await endError(`ledger host answered ${describeEnd(end)} without JSON`, end);
    }
    if (end.code !== 0 || doc.error) throw await endError(`ledger host: ${doc.error || describeEnd(end)}`, end);
    return doc;
  };
}

export function setupTokenUse(db) {
  db.exec(TOKEN_SCHEMA);
  if (!db.prepare("SELECT 1 FROM pragma_table_info('token_sessions') WHERE name = 'job_hint'").get()) db.exec('ALTER TABLE token_sessions ADD COLUMN job_hint TEXT');
}

// Which work a session was for: its own nature (category) and the task / routine it serves,
// found along its parent chain (compression continuations and helpers point at their parent).
// The team agents' sessions are stored as '<agent>:<session id>' (their ledgers are read separately).
//
// Which team agents exist is the ledger bridge's to say, not the app's: the main agent's read
// carries 'agents' (the bridge's own AGENTS) and only those are polled, so adding or retiring an
// agent is one change on the host. Each agent ever seen keeps a slot for good: its ledger ids are
// stored as slot x 1e12 + id, so a retired agent's past use still reads under its name and a new
// agent takes the next free slot (meta token_agent_slots).
const AGENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;
const readMeta = (db, k) => db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value;
const writeMeta = (db, k, v) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(k, String(v));
const readJson = (db, k) => {
  try {
    return JSON.parse(readMeta(db, k) || 'null');
  } catch {
    return null;
  }
};
export function agentSlots(db) {
  return { ...(readJson(db, 'token_agent_slots') || {}) };
}
function agentSlot(db, agent) {
  const slots = agentSlots(db);
  if (slots[agent]) return slots[agent];
  if (!AGENT_NAME.test(String(agent))) return 0;
  slots[agent] = Math.max(0, ...Object.values(slots)) + 1;
  writeMeta(db, 'token_agent_slots', JSON.stringify(slots));
  return slots[agent];
}
const teamOf = (db, id) => {
  const pre = String(id).match(/^([a-z][a-z0-9_-]*):/)?.[1];
  return pre && agentSlots(db)[pre] ? pre : null;
};

// Statements compiled once per database: attribution runs hundreds of lookups a sync.
const stmtCache = new WeakMap();
const cached = (db) => {
  let m = stmtCache.get(db);
  if (!m) stmtCache.set(db, (m = new Map()));
  return { prepare: (sql) => m.get(sql) || m.set(sql, db.prepare(sql)).get(sql) };
};

export function attributeSession(dbIn, id) {
  if (teamOf(dbIn, id)) return { category: 'team', task_id: null, type_id: null, brand_id: null, project_id: null, cron_job_id: null };
  const db = cached(dbIn);
  const sess = (sid) => db.prepare('SELECT * FROM token_sessions WHERE id = ?').get(sid);
  const self = sess(id) || { id };
  const chain = [];
  for (let cur = id, n = 0; cur && n < 40 && !chain.includes(cur); n++) {
    chain.push(cur);
    cur = sess(cur)?.parent_id || null;
  }
  const cronJob = (sid) => String(sid).match(/^cron_([0-9a-f]{6,})_/)?.[1] || sess(sid)?.job_hint || null;
  let taskId = null;
  let jobId = null;
  let viaAsk = false;
  for (const sid of chain) {
    const t = db.prepare('SELECT id FROM tasks WHERE session_id = ?').get(sid);
    if (t) {
      taskId = t.id;
      break;
    }
    const w = db.prepare("SELECT task_id FROM workers WHERE (kind IN ('hermes_subagent', 'hermes_session') AND source_id = ?) OR (kind = 'process' AND run_session = ?) ORDER BY id DESC LIMIT 1").get(sid, sid)
      || db.prepare('SELECT task_id FROM subagent_ids WHERE session_id = ? AND task_id IS NOT NULL').get(sid);
    if (w) {
      taskId = w.task_id;
      break;
    }
    const a = db.prepare('SELECT ref, filed_ref FROM asks WHERE session_id = ?').get(sid);
    if (a) {
      viaAsk = true;
      const ref = a.filed_ref || a.ref;
      taskId = ref ? db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref)?.id || null : null;
      break;
    }
    jobId = cronJob(sid);
    if (jobId) break;
  }
  // A run that names its task in its title ("Execute SC-79 lane ...") but was never attached.
  if (!taskId && !jobId && self.source !== 'telegram') {
    const named = db.prepare('SELECT id FROM tasks WHERE ref = ?');
    for (const ref of maybeRefs(self.title)) if ((taskId = named.get(ref)?.id || null)) break;
  }
  // A scheduled check attached to a task counts towards that task.
  if (jobId && !taskId) taskId = db.prepare("SELECT task_id FROM workers WHERE kind = 'cron_job' AND source_id = ? ORDER BY id DESC LIMIT 1").get(jobId)?.task_id || null;
  const typeId = jobId ? db.prepare('SELECT id FROM task_types WHERE cron_job_id = ?').get(jobId)?.id || null : null;

  const src = self.source || '';
  let category;
  if (String(id).startsWith('ttu-ask-') || (viaAsk && chain[0] === id && src !== 'subagent')) category = 'ask';
  else if (src === 'subagent') category = 'helper';
  else if (src === 'cron' || cronJob(id) || (jobId && src !== 'oneshot')) category = 'routine';
  else if (src === 'oneshot') category = taskId ? 'worker' : 'oneshot';
  else if (src === 'telegram' || chain.some((s) => sess(s)?.source === 'telegram')) category = 'telegram';
  else if (taskId && (src === 'api_server' || src === '')) category = 'task';
  else if (src === 'api_server') category = 'api';
  else if (src === 'cli') category = 'cli';
  else category = src ? 'oneshot' : 'unknown';

  let brandId = null;
  let projectId = null;
  if (taskId) {
    brandId = db.prepare('SELECT brand_id FROM tasks WHERE id = ?').get(taskId)?.brand_id ?? null;
    projectId = db.prepare('SELECT project_id FROM task_projects WHERE task_id = ? LIMIT 1').get(taskId)?.project_id ?? null;
  } else if (typeId) {
    brandId = db.prepare("SELECT tg.brand_id FROM type_tags yt JOIN tags tg ON tg.id = yt.tag_id AND tg.kind = 'brand' WHERE yt.type_id = ? ORDER BY yt.pos LIMIT 1").get(typeId)?.brand_id ?? null;
    if (hasTable(dbIn, 'type_projects')) projectId = db.prepare('SELECT project_id FROM type_projects WHERE type_id = ? LIMIT 1').get(typeId)?.project_id ?? null;
  }
  return { category, task_id: taskId, type_id: typeId, brand_id: brandId, project_id: projectId, cron_job_id: jobId };
}

const tableCache = new WeakMap();
function hasTable(db, name) {
  let m = tableCache.get(db);
  if (!m) tableCache.set(db, (m = new Map()));
  if (!m.has(name)) m.set(name, !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  return m.get(name);
}

const DAILY_KEYS = ['day', 'session_id', 'kind', 'aux_task', 'tag', 'model', 'provider', 'account', 'run_kind', 'src'];
const SUMS = ['calls', 'input', 'output', 'cache_read', 'cache_write', 'reasoning'];
function addDaily(db, row) {
  db.prepare(`INSERT INTO token_daily (${[...DAILY_KEYS, ...SUMS].join(',')}) VALUES (${[...DAILY_KEYS, ...SUMS].map(() => '?').join(',')})
    ON CONFLICT (${DAILY_KEYS.join(',')}) DO UPDATE SET ${SUMS.map((k) => `${k} = ${k} + excluded.${k}`).join(', ')}`).run(
    ...DAILY_KEYS.map((k) => row[k] ?? ''),
    ...SUMS.map((k) => row[k] || 0),
  );
}

// A session read again with nothing new is left as it is: each sync re-reads the recent
// untitled sessions for their titles, and rewriting all ~400 (and so attributing them again) every two
// minutes was most of the writes that held the app's thread on a busy disk.
function upsertSessions(db, sessions) {
  const st = db.prepare(`INSERT INTO token_sessions (id, source, parent_id, title, started_at, ended_at, end_reason, job_hint) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (id) DO UPDATE SET source = excluded.source, parent_id = excluded.parent_id, title = COALESCE(excluded.title, title),
      started_at = excluded.started_at, ended_at = excluded.ended_at, end_reason = excluded.end_reason, job_hint = COALESCE(excluded.job_hint, job_hint), resolved_at = NULL
    WHERE source IS NOT excluded.source OR parent_id IS NOT excluded.parent_id OR (excluded.title IS NOT NULL AND title IS NOT excluded.title)
      OR started_at IS NOT excluded.started_at OR ended_at IS NOT excluded.ended_at OR end_reason IS NOT excluded.end_reason
      OR (excluded.job_hint IS NOT NULL AND job_hint IS NOT excluded.job_hint)`);
  for (const [id, s] of Object.entries(sessions || {})) st.run(id, s.source || '', s.parent_session_id || null, s.title || null, s.started_at || null, s.ended_at || null, s.end_reason || null, s.cron_job_id || null);
}

const ATTRIBUTION = ['category', 'task_id', 'type_id', 'brand_id', 'project_id', 'cron_job_id'];
function resolvePending(db, nowMs) {
  const st = db.prepare('UPDATE token_sessions SET category = ?, task_id = ?, type_id = ?, brand_id = ?, project_id = ?, cron_job_id = ?, resolved_at = ? WHERE id = ?');
  // New or changed sessions, and recent unattributed ones again (a helper is attached, an ask files
  // its task, a routine syncs in after the call arrived): a day of retries, every sync.
  // (Two indexed reads: as one OR, every session was read.)
  // A retry that finds the same answer writes nothing: every sync
  // rewrote each of the day's ~400 unattributed sessions though none had changed, and on a busy disk
  // those writes and their reads held the app's only thread for up to 7 s. Unchanged, a session keeps
  // its old resolved_at, so it is still retried each sync for its day.
  const cols = 'id, resolved_at, category, task_id, type_id, brand_id, project_id, cron_job_id';
  const ids = db.prepare(`SELECT ${cols} FROM token_sessions WHERE resolved_at IS NULL
      UNION SELECT ${cols} FROM token_sessions INDEXED BY token_sessions_unattributed WHERE task_id IS NULL AND type_id IS NULL AND started_at > ? AND resolved_at < ?`).all(nowMs / 1000 - 86400, nowMs - 120_000);
  for (const r of ids) {
    const a = attributeSession(db, r.id);
    if (r.resolved_at != null && ATTRIBUTION.every((k) => (a[k] ?? null) === (r[k] ?? null))) continue;
    st.run(a.category, a.task_id, a.type_id, a.brand_id, a.project_id, a.cron_job_id, nowMs, r.id);
  }
  return ids.length;
}

// The task run a call belonged to (by time), so the app's own turns can be told from the owner's.
function runKindOf(dbIn, sessionId, ts) {
  const db = cached(dbIn);
  const t = db.prepare('SELECT id FROM tasks WHERE session_id = ?').get(sessionId);
  if (!t) return '';
  const ms = ts * 1000;
  const r = db.prepare('SELECT kind FROM task_runs WHERE task_id = ? AND created_at <= ? AND (ended_at IS NULL OR ended_at >= ?) ORDER BY created_at DESC LIMIT 1').get(t.id, ms + 5000, ms - 120_000);
  return r?.kind || 'other';
}

// A team agent's ledger has its own ids and sessions: they are kept apart by an id offset and a
// session prefix, so one table holds every agent.
function namespaced(db, doc) {
  const slot = doc.agent && !isSelfAgent(doc.agent) ? agentSlot(db, doc.agent) : 0;
  if (!slot) return doc;
  const pre = (sid) => (sid ? `${doc.agent}:${sid}` : sid);
  const sessions = {};
  for (const [id, s] of Object.entries(doc.sessions || {})) sessions[pre(id)] = { ...s, parent_session_id: pre(s.parent_session_id) };
  return { ...doc, sessions, calls: (doc.calls || []).map((c) => ({ ...c, id: slot * 1e12 + c.id, session_id: pre(c.session_id || '(none)') })) };
}

export function ingestCalls(db, raw, nowMs = Date.now()) {
  const doc = namespaced(db, raw);
  const calls = doc.calls || [];
  const tx = db.transaction(() => {
    upsertSessions(db, doc.sessions);
    for (const s of new Set(calls.map((c) => c.session_id))) {
      if (s) db.prepare('INSERT OR IGNORE INTO token_sessions (id) VALUES (?)').run(s);
    }
    const ins = db.prepare(`INSERT OR IGNORE INTO token_calls (id, ts, day, session_id, platform, turn_id, call_n, kind, aux_task, tag, model, provider, account,
      input, output, cache_read, cache_write, reasoning, ctx, run_kind, tool_names, tool_sig, finish_reason, duration)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let added = 0;
    for (const c of calls) {
      if (!c.session_id && c.kind !== 'aux') c.session_id = '(none)';
      const day = ukDay(c.ts);
      const runKind = c.kind === 'main' ? runKindOf(db, c.session_id || '', c.ts) : '';
      const ctx = (c.input || 0) + (c.cache_read || 0) + (c.cache_write || 0);
      const row = {
        day, session_id: c.session_id || '(none)', kind: c.kind || 'main', aux_task: c.aux_task || '', tag: c.tag || '', model: c.model || '', provider: c.provider || '',
        account: c.account || '', run_kind: runKind, src: 'ledger', calls: 1, input: c.input, output: c.output, cache_read: c.cache_read, cache_write: c.cache_write, reasoning: c.reasoning,
      };
      const r = ins.run(c.id, c.ts, day, row.session_id, c.platform || '', c.turn_id || '', c.call_n ?? null, row.kind, row.aux_task, row.tag, row.model, row.provider, row.account,
        c.input || 0, c.output || 0, c.cache_read || 0, c.cache_write || 0, c.reasoning || 0, ctx, runKind, c.tool_names || '', c.tool_sig || '', c.finish_reason || '', c.duration ?? null);
      if (r.changes) {
        added++;
        addDaily(db, row);
      }
    }
    return added;
  });
  const added = tx();
  resolvePending(db, nowMs);
  return added;
}

export function ingestHistory(db, doc, nowMs = Date.now()) {
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM token_daily WHERE src = 'history'").run();
    upsertSessions(db, doc.sessions);
    for (const r of doc.rows || []) {
      db.prepare('INSERT OR IGNORE INTO token_sessions (id) VALUES (?)').run(r.session_id);
      const task = r.aux_task || '';
      const kind = task === 'background_review' ? 'background_review' : task ? 'aux' : 'main';
      addDaily(db, { ...r, kind, aux_task: kind === 'aux' ? task : '', tag: '', account: '', run_kind: '', src: 'history' });
    }
  });
  tx();
  resolvePending(db, nowMs);
}

export function createTokenUse({ db, read = null, log = console, everyMs = 120_000, keepDays = 45, now = () => Date.now() }) {
  setupTokenUse(db);
  const meta = (k, v) => (v === undefined ? db.prepare('SELECT value FROM meta WHERE key = ?').get(k)?.value : db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').run(k, String(v)));
  let timer = null;
  let busy = null;
  let lastError = '';
  // One log line per distinct fault per agent: an agent's fault is logged when it starts or
  // changes, and again only after that agent has read cleanly in between.
  const agentErrors = new Map();
  // The team agents to poll: the bridge's own list from this sync's first read; an older bridge
  // without one -> the last list it gave, else every agent with a slot. 'unknown agent' from the
  // bridge means it was retired there: it drops out of the list quietly (its history stays).
  const teamToPoll = (listed) => {
    if (Array.isArray(listed)) {
      const team = [...new Set(listed.filter((a) => !isSelfAgent(a) && AGENT_NAME.test(String(a))))];
      meta('token_team_agents', JSON.stringify(team));
      return team;
    }
    return readJson(db, 'token_team_agents') || Object.keys(agentSlots(db));
  };
  const retire = (agent) => {
    meta('token_team_agents', JSON.stringify(teamToPoll(null).filter((a) => a !== agent)));
    agentErrors.delete(agent);
    log.log?.(`token usage: ${agent} is no longer on the host (unknown agent); stopped reading it, its past use stays`);
  };
  async function syncOnce() {
    // (lastError: one log line per distinct fault of the sync as a whole)
    if (!read) return 0;
    if (busy) return busy;
    busy = (async () => {
      let total = 0;
      let listed;
      const readAgent = async (agent) => {
        const own = isSelfAgent(agent);
        const key = own ? 'token_cursor' : `token_cursor:${agent}`;
        for (let i = 0; i < 50; i++) {
          const after = Number(meta(key) || 0);
          const doc = await read(own ? `calls ${after} 20000` : `calls ${after} 20000 ${agent}`);
          if (own && listed === undefined) listed = doc.agents;
          const added = ingestCalls(db, own ? doc : { ...doc, agent }, now());
          const last = doc.calls?.length ? doc.calls[doc.calls.length - 1].id : after;
          meta(key, last);
          if (own && doc.ledger_start && !meta('token_ledger_start')) meta('token_ledger_start', doc.ledger_start);
          total += added;
          if (!doc.calls?.length || last >= doc.max_id) break;
        }
      };
      await readAgent(selfAgent.id);
      for (const agent of teamToPoll(listed)) {
        try {
          await readAgent(agent);
          agentErrors.delete(agent);
        } catch (e) {
          if (isStopped(e) || isHostDown(e)) throw e; // nobody else can be read either
          const why = String(e?.message || e);
          if (/\bunknown agent\b/.test(why)) {
            retire(agent);
            continue;
          }
          const msg = `token usage (${agent}): ${why.slice(0, 160)}`;
          if (agentErrors.get(agent) !== msg) log.error?.(msg); // a team agent's fault never holds up the rest
          agentErrors.set(agent, msg);
        }
      }
      // Once: the time before the ledger, from Hermes' per-session totals (takes ~2 minutes on the host).
      const start = meta('token_ledger_start');
      if (start && !meta('token_history_at')) {
        const doc = await read(`history ${start}`);
        ingestHistory(db, doc, now());
        meta('token_history_at', now());
        log.log?.(`token usage: history imported (${doc.rows?.length || 0} session-days)`);
      }
      // Titles arrive after a session starts: refresh the recent untitled ones.
      const untitled = db.prepare("SELECT id FROM token_sessions WHERE (title IS NULL OR title = '') AND started_at > ? LIMIT 400").all(now() / 1000 - 3 * 86400).map((r) => r.id);
      if (untitled.length) {
        const doc = await read(`sessions ${untitled.join(',')}`);
        db.transaction(() => upsertSessions(db, doc.sessions))();
        resolvePending(db, now());
      }
      db.prepare('DELETE FROM token_calls WHERE ts < ?').run(now() / 1000 - keepDays * 86400);
      lastError = '';
      meta('token_synced_at', now());
      return total;
    })()
      .catch((e) => {
        if (isStopped(e) || isHostDown(e)) return 0; // the app's own restart, or the host away (reported by the bridge)
        const msg = String(e?.message || e).slice(0, 200);
        if (msg !== lastError) log.error?.(`token usage: ${msg}`);
        lastError = msg;
        return 0;
      })
      .finally(() => (busy = null));
    return busy;
  }
  return {
    enabled: !!read,
    syncOnce,
    syncedAt: () => Number(meta('token_synced_at') || 0) || null,
    ledgerStart: () => Number(meta('token_ledger_start') || 0) || null,
    start() {
      if (!read || timer) return;
      syncOnce();
      timer = setInterval(syncOnce, everyMs);
      timer.unref?.();
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
    report: (opts) => tokenReport(db, { nowMs: now(), ...opts }),
  };
}

// ---------------------------------------------------------------------------------------------
// The report behind the Usage page.

const CAT_SQL = `CASE WHEN d.kind = 'aux' THEN 'aux' WHEN d.kind = 'background_review' THEN 'learning'
  WHEN d.tag = 'ttu-step-labels' THEN 'labels' ELSE COALESCE(s.category, 'unknown') END`;
const SUM_COLS = `SUM(d.calls) calls, SUM(d.input) input, SUM(d.output) output, SUM(d.cache_read) cache_read,
  SUM(d.cache_write) cache_write, SUM(d.reasoning) reasoning, SUM(${COST_SQL('d.')}) cost,
  SUM(d.input * COALESCE(mp.input, 0)) / 1e6 cost_input, SUM(d.output * COALESCE(mp.output, 0)) / 1e6 cost_output,
  SUM(d.cache_read * COALESCE(mp.cache_read, 0)) / 1e6 cost_cache_read, SUM(d.cache_write * COALESCE(mp.cache_write, 0)) / 1e6 cost_cache_write`;
const addDays = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);

// By account rows keyed '<provider>|<account as recorded>', folded so one account is one row with
// its full figure: the same account arrives under several recorded names.
function sameAccount(rows) {
  const m = new Map();
  for (const r of rows) {
    const [provider, ...rest] = String(r.k).split('|');
    const raw = rest.join('|');
    const k = `${provider}|${provider === 'anthropic' ? claudeAccountId(raw) : raw.replace(/^[a-z]+:/, '')}`;
    const a = m.get(k);
    if (!a) m.set(k, { ...r, k });
    else for (const [f, v] of Object.entries(r)) if (f !== 'k' && typeof v === 'number') a[f] = (a[f] || 0) + v;
  }
  return [...m.values()].sort((a, b) => (b.cost || 0) - (a.cost || 0));
}

export function tokenReport(db, { days = 7, brandKey = '', cat = '', nowMs = Date.now(), setup = true } = {}) {
  if (setup) setupTokenUse(db); // a read-only connection (the report worker) skips it
  const today = ukDay(nowMs / 1000);
  const from = addDays(today, -(days - 1));
  const prevFrom = addDays(from, -days);
  const brand = brandKey ? db.prepare('SELECT id, key, name FROM brands WHERE key = ? COLLATE NOCASE').get(brandKey) : null;
  const where = [];
  const args = [];
  if (brand) {
    where.push('s.brand_id = ?');
    args.push(brand.id);
  }
  if (cat && CATEGORIES[cat]) {
    where.push(`${CAT_SQL} = ?`);
    args.push(cat);
  }
  const extra = where.length ? ` AND ${where.join(' AND ')}` : '';
  const base = `FROM token_daily d LEFT JOIN token_sessions s ON s.id = d.session_id ${PRICE_JOIN}`;
  const q = (select, range, group = '', order = '') =>
    db.prepare(`SELECT ${select} ${base} WHERE d.day >= ? AND d.day <= ?${extra} ${group} ${order}`).all(range[0], range[1], ...args);
  const cur = [from, today];
  const prev = [prevFrom, addDays(from, -1)];
  const total = q(SUM_COLS, cur)[0];
  const before = q(SUM_COLS, prev)[0];

  const group = (expr, n = 50) => q(`${expr} k, ${SUM_COLS}`, cur, 'GROUP BY k', `ORDER BY cost DESC LIMIT ${n}`);
  const byCategory = group(CAT_SQL, 20);
  // Hermes names the Codex route 'codex' for side calls and 'openai-codex' for turns: one provider.
  const PROV = "CASE d.provider WHEN 'codex' THEN 'openai-codex' ELSE d.provider END";
  const byModel = group(`d.model || '|' || ${PROV}`, 20);
  const byAccount = sameAccount(q(`${PROV} || '|' || d.account k, ${SUM_COLS}`, cur, "AND d.src = 'ledger' GROUP BY k", 'ORDER BY cost DESC'));
  const byAux = q(`d.aux_task k, ${SUM_COLS}`, cur, "AND d.kind = 'aux' GROUP BY k", 'ORDER BY cost DESC');
  const byRunKind = q(`d.run_kind k, ${SUM_COLS}`, cur, `AND ${CAT_SQL} = 'task' AND d.src = 'ledger' GROUP BY k`, 'ORDER BY cost DESC');
  const byBrand = db.prepare(`SELECT COALESCE(b.key, '') k, b.name name, ${SUM_COLS} ${base} LEFT JOIN brands b ON b.id = s.brand_id
      WHERE d.day >= ? AND d.day <= ?${extra} GROUP BY k ORDER BY cost DESC`).all(...cur, ...args);
  const byProject = db.prepare(`SELECT p.slug k, p.name name, (SELECT key FROM brands WHERE id = p.brand_id) brand, ${SUM_COLS} ${base} JOIN projects p ON p.id = s.project_id WHERE d.day >= ? AND d.day <= ?${extra} GROUP BY p.id ORDER BY cost DESC LIMIT 15`).all(...cur, ...args);
  const byWork = db.prepare(`SELECT tg.slug k, tg.name name, ${SUM_COLS} ${base}
      JOIN task_tags tt ON tt.task_id = s.task_id JOIN tags tg ON tg.id = tt.tag_id AND tg.kind = 'work'
      WHERE d.day >= ? AND d.day <= ?${extra} GROUP BY tg.id ORDER BY cost DESC LIMIT 15`).all(...cur, ...args);
  const byTask = db.prepare(`SELECT t.ref k, t.title name, ${SUM_COLS}, COUNT(DISTINCT d.session_id) sessions,
      SUM(CASE WHEN ${CAT_SQL} = 'helper' THEN ${COST_SQL('d.')} ELSE 0 END) helper_cost ${base} JOIN tasks t ON t.id = s.task_id
      WHERE d.day >= ? AND d.day <= ?${extra} GROUP BY t.id ORDER BY cost DESC LIMIT 20`).all(...cur, ...args);
  const byRoutine = db.prepare(`SELECT tt.id k, tt.name name, tt.link_code code, MAX(rb.name) brand, ${SUM_COLS}, COUNT(DISTINCT d.session_id) runs ${base} JOIN task_types tt ON tt.id = s.type_id LEFT JOIN brands rb ON rb.id = s.brand_id
      WHERE d.day >= ? AND d.day <= ?${extra} AND s.category = 'routine' GROUP BY tt.id ORDER BY cost DESC LIMIT 15`).all(...cur, ...args);

  // Trend: per day (per week beyond 31 days), split by category.
  const weekly = days > 31;
  const bucket = weekly ? "date(d.day, '-' || ((strftime('%w', d.day) + 6) % 7) || ' days')" : 'd.day';
  const trendRows = q(`${bucket} b, ${CAT_SQL} c, SUM(${COST_SQL('d.')}) cost, SUM(d.calls) calls`, cur, 'GROUP BY b, c', 'ORDER BY b');
  const trend = [];
  for (const r of trendRows) {
    let t = trend[trend.length - 1];
    if (!t || t.b !== r.b) trend.push((t = { b: r.b, total: 0, calls: 0, cats: {} }));
    t.cats[r.c] = (t.cats[r.c] || 0) + r.cost;
    t.total += r.cost;
    t.calls += r.calls;
  }
  const ledgerFrom = db.prepare("SELECT MIN(day) d FROM token_daily WHERE src = 'ledger'").get()?.d || null;
  const unpriced = q('d.model k, SUM(d.input + d.output + d.cache_read + d.cache_write) tokens', cur, 'AND mp.model IS NULL GROUP BY k', 'ORDER BY tokens DESC');
  // Every agent, from Hermes' own per-session totals (runs.js).
  const byAgent = hasTable(db, 'usage_days') && hasTable(db, 'runs')
    ? db.prepare(`SELECT r.agent k, SUM(u.cost) cost, SUM(u.tokens) tokens, COUNT(DISTINCT u.session_id) sessions
        FROM usage_days u JOIN runs r ON r.session_id = u.session_id WHERE u.day >= ? AND u.day <= ? GROUP BY r.agent ORDER BY cost DESC`).all(...cur)
    : [];
  return {
    days, from, to: today, brand, cat, total, before, byCategory, byModel, byAccount, byAux, byRunKind, byBrand, byProject, byWork, byTask, byRoutine,
    trend, weekly, ledgerFrom, unpriced, byAgent, baseline: baseline(db), waste: waste(db, { from: cur[0], to: cur[1], extra, args, total }),
  };
}

// The Telegram era against the TechTeamUp era: per day and per model call, whole history.
function baseline(db) {
  const rows = db.prepare(`SELECT CASE WHEN d.day < ? THEN 'before' ELSE 'after' END era, COUNT(DISTINCT d.day) days, ${SUM_COLS},
      SUM(CASE WHEN d.kind = 'main' THEN d.calls ELSE 0 END) main_calls,
      SUM(CASE WHEN d.kind = 'main' THEN d.input + d.cache_read + d.cache_write ELSE 0 END) main_ctx
    FROM token_daily d LEFT JOIN token_sessions s ON s.id = d.session_id ${PRICE_JOIN}
    WHERE d.model LIKE 'claude%' AND d.day >= date(?, '-42 days') GROUP BY era`).all(TTU_START_DAY, TTU_START_DAY);
  const cats = db.prepare(`SELECT CASE WHEN d.day < ? THEN 'before' ELSE 'after' END era, ${CAT_SQL} c, SUM(${COST_SQL('d.')}) cost
    FROM token_daily d LEFT JOIN token_sessions s ON s.id = d.session_id ${PRICE_JOIN}
    WHERE d.model LIKE 'claude%' AND d.day >= date(?, '-42 days') GROUP BY era, c`).all(TTU_START_DAY, TTU_START_DAY);
  const out = {};
  for (const r of rows) out[r.era] = { ...r, cats: {} };
  for (const c of cats) if (out[c.era]) out[c.era].cats[c.c] = c.cost;
  return out;
}

const WASTE_CTX = 400_000; // context per call that counts as a heavy re-read
const WASTE_REWRITE = 50_000; // a mid-session cache write this big = the cached context expired and was re-read
const WASTE_MARATHON = 200; // helper calls that make a marathon helper
const WASTE_COMPRESSIONS = 3; // compressions of one session in the window
const WASTE_REPEATS = 4; // the same tool call, same arguments, this many times in one session

function sessionLabel(db, sid) {
  const s = db.prepare(`SELECT s.*, t.ref, t.title task_title, tt.name type_name, tt.link_code type_code FROM token_sessions s LEFT JOIN tasks t ON t.id = s.task_id
    LEFT JOIN task_types tt ON tt.id = s.type_id WHERE s.id = ?`).get(sid);
  if (!s || sid === '(none)') return { label: sid === '(none)' ? 'Side calls with no session' : sid, href: null };
  const title = String(s.title || '').replace(/^Subagent:\s*/, '');
  if (s.category === 'helper') return { label: `Helper: ${title || sid}`, href: s.ref ? `/t/${s.ref}` : null, sub: s.ref ? `${s.ref} ${s.task_title}` : s.type_name || '' };
  if (s.category === 'routine') return { label: s.type_name || title || sid, href: s.type_id ? routineHref({ id: s.type_id, link_code: s.type_code, name: s.type_name }) : null, sub: 'Routine run' };
  if (s.ref) return { label: `${s.ref} ${s.task_title}`, href: `/t/${s.ref}`, sub: CATEGORIES[s.category] || '' };
  return { label: title || sid, href: null, sub: CATEGORIES[s.category] || s.source || '' };
}

function waste(db, { from, to, extra, args, total }) {
  const inWin = 'd.day >= ? AND d.day <= ?';
  const base = `FROM token_calls d LEFT JOIN token_sessions s ON s.id = d.session_id ${PRICE_JOIN} WHERE ${inWin}${extra}`;
  const A = [from, to, ...args];
  const pct = (x) => (total?.cost ? x / total.cost : 0);
  const coverage = db.prepare(`SELECT MIN(d.day) first FROM token_calls d WHERE ${inWin}`).get(from, to)?.first || null;
  const items = [];
  const top = (rows, f) => rows.map((r) => ({ ...sessionLabel(db, r.session_id), ...f(r) }));

  // 1. Heavy context: every step re-sends the whole conversation; past 400k that is most of the cost.
  const heavy = db.prepare(`SELECT SUM(${COST_SQL('d.')}) cost, COUNT(*) n ${base} AND d.ctx >= ${WASTE_CTX}`).get(...A);
  const heavyTop = db.prepare(`SELECT d.session_id, COUNT(*) n, AVG(d.ctx) ctx, SUM(${COST_SQL('d.')}) cost ${base} AND d.ctx >= ${WASTE_CTX} GROUP BY d.session_id ORDER BY cost DESC LIMIT 6`).all(...A);
  items.push({ key: 'heavy', title: 'Very long contexts', what: `Steps sent with more than ${WASTE_CTX / 1000}k tokens of conversation: every step re-reads all of it.`, cost: heavy.cost || 0, share: pct(heavy.cost || 0), count: heavy.n, unit: ['step', 'steps'],
    top: top(heavyTop, (r) => ({ cost: r.cost, detail: `${r.n} steps, ${Math.round(r.ctx / 1000)}k average context` })) });

  // 2. Cache expiries: a mid-session step that had to write its whole context again (pause > 5 min,
  // or the cached prefix changed). The extra over a cache hit is what was rewritten at the write price less the read price.
  const rw = db.prepare(`SELECT SUM(d.cache_write * (COALESCE(mp.cache_write, 0) - COALESCE(mp.cache_read, 0)) / 1e6) cost, COUNT(*) n ${base} AND d.cache_write >= ${WASTE_REWRITE}
      AND EXISTS (SELECT 1 FROM token_calls p WHERE p.session_id = d.session_id AND p.ts < d.ts AND p.kind = d.kind)`).get(...A);
  const rwTop = db.prepare(`SELECT d.session_id, COUNT(*) n, SUM(d.cache_write * (COALESCE(mp.cache_write, 0) - COALESCE(mp.cache_read, 0)) / 1e6) cost ${base} AND d.cache_write >= ${WASTE_REWRITE}
      AND EXISTS (SELECT 1 FROM token_calls p WHERE p.session_id = d.session_id AND p.ts < d.ts AND p.kind = d.kind) GROUP BY d.session_id ORDER BY cost DESC LIMIT 6`).all(...A);
  items.push({ key: 'rewrite', title: 'Context re-read after the cache expired', what: `Mid-session steps that wrote ${WASTE_REWRITE / 1000}k+ tokens to the cache again (a long pause or a changed prompt). Figure = the extra over a cache hit.`, cost: rw.cost || 0, share: pct(rw.cost || 0), count: rw.n, unit: ['rewrite', 'rewrites'],
    top: top(rwTop, (r) => ({ cost: r.cost, detail: `${r.n} rewrites` })) });

  // 3. Marathon helpers.
  const mh = db.prepare(`SELECT d.session_id, COUNT(*) n, AVG(d.ctx) ctx, SUM(${COST_SQL('d.')}) cost ${base} AND s.category = 'helper' GROUP BY d.session_id HAVING n >= ${WASTE_MARATHON} ORDER BY cost DESC`).all(...A);
  items.push({ key: 'marathon', title: 'Marathon helpers', what: `Helpers that ran ${WASTE_MARATHON}+ steps: the later steps carry the whole run's history.`, cost: mh.reduce((a, r) => a + r.cost, 0), share: pct(mh.reduce((a, r) => a + r.cost, 0)), count: mh.length, unit: ['helper', 'helpers'],
    top: top(mh.slice(0, 6), (r) => ({ cost: r.cost, detail: `${r.n} steps, ${Math.round(r.ctx / 1000)}k average context` })) });

  // 4. Routine runs that found nothing to report ([SILENT]).
  const silent = db.prepare(`SELECT s.type_id, COUNT(DISTINCT d.session_id) runs, SUM(${COST_SQL('d.')}) cost ${base} AND s.category = 'routine'
      AND EXISTS (SELECT 1 FROM cron_runs cr WHERE cr.session_id = d.session_id AND (TRIM(COALESCE(cr.final_text, '')) = '' OR TRIM(cr.final_text) LIKE '%[SILENT]'))
      GROUP BY s.type_id ORDER BY cost DESC`).all(...A);
  const allRuns = new Map(db.prepare(`SELECT s.type_id, COUNT(DISTINCT d.session_id) runs ${base} AND s.category = 'routine' GROUP BY s.type_id`).all(...A).map((r) => [r.type_id, r.runs]));
  const silentLoad = silent.reduce((a, r) => a + r.cost, 0);
  items.push({ key: 'silent', title: 'Routine runs with nothing to report', what: 'Scheduled runs that ended silent: the agent woke, checked and found nothing. A quick check first (monitor gate) skips these.', cost: silentLoad, share: pct(silentLoad), count: silent.reduce((a, r) => a + r.runs, 0), unit: ['run', 'runs'],
    top: silent.slice(0, 6).map((r) => {
      const tt = r.type_id ? db.prepare('SELECT id, name, link_code FROM task_types WHERE id = ?').get(r.type_id) : null;
      return { label: tt?.name || 'Routine not in the app', href: tt ? routineHref(tt) : null, cost: r.cost, detail: `${r.runs} of ${allRuns.get(r.type_id) || r.runs} ${(allRuns.get(r.type_id) || r.runs) === 1 ? 'run' : 'runs'} silent` };
    }) });

  // 5. Compression churn.
  const comp = db.prepare(`SELECT d.session_id, COUNT(*) n, SUM(${COST_SQL('d.')}) cost ${base} AND d.kind = 'aux' AND d.aux_task = 'compression' GROUP BY d.session_id ORDER BY n DESC`).all(...A);
  const churn = comp.filter((r) => r.n >= WASTE_COMPRESSIONS);
  const compLoad = comp.reduce((a, r) => a + r.cost, 0);
  items.push({ key: 'compression', title: 'Compression', what: 'Summarising long conversations as they near the context limit. The same session compressed again and again is churn.', cost: compLoad, share: pct(compLoad), count: comp.reduce((a, r) => a + r.n, 0), unit: ['compression', 'compressions'], extra: churn.length ? `${churn.length} session${churn.length === 1 ? '' : 's'} compressed ${WASTE_COMPRESSIONS}+ times` : '',
    top: top(comp.slice(0, 6), (r) => ({ cost: r.cost, detail: `${r.n} compression${r.n === 1 ? '' : 's'}` })) });

  // 6. Learning review (memory/skill review fork after turns).
  const lr = db.prepare(`SELECT d.session_id, COUNT(*) n, SUM(${COST_SQL('d.')}) cost ${base} AND d.kind = 'background_review' GROUP BY d.session_id ORDER BY cost DESC`).all(...A);
  const lrLoad = lr.reduce((a, r) => a + r.cost, 0);
  items.push({ key: 'learning', title: 'Learning review', what: 'Hermes replays a turn in the background to decide what to save to memory and skills. Real work, but it re-reads the whole conversation.', cost: lrLoad, share: pct(lrLoad), count: lr.reduce((a, r) => a + r.n, 0), unit: ['step', 'steps'],
    top: top(lr.slice(0, 6), (r) => ({ cost: r.cost, detail: `${r.n} steps` })) });

  // 7. Loops: the same tool call with the same arguments again and again in one session.
  const loops = db.prepare(`SELECT d.session_id, d.tool_names, COUNT(*) n, SUM(${COST_SQL('d.')}) cost, MIN(d.ts) t0, MAX(d.ts) t1 ${base} AND d.tool_sig != ''
      GROUP BY d.session_id, d.tool_sig HAVING n >= ${WASTE_REPEATS} ORDER BY cost DESC`).all(...A);
  const loopLoad = loops.reduce((a, r) => a + (r.cost * (r.n - 1)) / r.n, 0);
  items.push({ key: 'loops', title: 'Repeated identical steps', what: `The same tool call with the same arguments ${WASTE_REPEATS}+ times in one session (polling, waiting, retrying). Figure = all but the first.`, cost: loopLoad, share: pct(loopLoad), count: loops.length, unit: ['loop', 'loops'],
    top: top(loops.slice(0, 6), (r) => ({ cost: (r.cost * (r.n - 1)) / r.n, detail: `${r.tool_names || 'tool'} x${r.n} over ${Math.max(1, Math.round((r.t1 - r.t0) / 60))} min` })) });

  // 8. Overlapping turns in one task chat (two runs at once on the same task).
  const turns = db.prepare(`SELECT d.session_id, d.turn_id, MIN(d.ts) t0, MAX(d.ts) t1, COUNT(*) n, SUM(${COST_SQL('d.')}) cost ${base}
      AND s.category = 'task' AND d.kind = 'main' AND d.turn_id != '' GROUP BY d.session_id, d.turn_id HAVING n >= 2 ORDER BY d.session_id, t0`).all(...A);
  const dup = [];
  let session = null;
  let end = 0;
  for (const b of turns) {
    if (b.session_id !== session) {
      session = b.session_id;
      end = 0;
    }
    if (b.t0 < end - 5) dup.push(b); // started while an earlier turn on the same chat was still stepping
    end = Math.max(end, b.t1);
  }
  const dupLoad = dup.reduce((a, r) => a + r.cost, 0);
  items.push({ key: 'overlap', title: 'Overlapping runs on one task', what: 'A second turn started on a task while another was still going (duplicate work, or a restart).', cost: dupLoad, share: pct(dupLoad), count: dup.length, unit: ['turn', 'turns'],
    top: top(dup.slice(0, 6), (r) => ({ cost: r.cost, detail: `${r.n} steps overlapping` })) });

  return { coverage, items: items.sort((a, b) => b.cost - a.cost) };
}

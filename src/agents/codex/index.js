// The Codex adapter (https://techteamup.com/docs/agent-adapters/): TechTeamUp's link to OpenAI
// Codex through its app-server (`codex app-server --listen ws://IP:PORT`), Codex's own documented
// interface for programs that drive it. Nothing is installed in or changed about Codex.
//
// How the contract maps onto Codex:
// - A task's conversation is a Codex thread. Codex picks thread ids itself, so the app's id
//   ("ttu-task-<uuid>") is kept against the thread's id in a small table in the app's database
//   (codex_threads). Codex has nowhere else to keep it: a thread's metadata holds only git details,
//   and its name is the task's title, shown in Codex's own list.
// - A run is one turn (run id "<thread id>:<turn id>"). The run's rules reach the model as a
//   developer message added to the thread just before the turn (thread/inject_items), only when they
//   changed, so they are the agent's instructions, not the owner's words.
// - TechTeamUp's MCP server is attached to each thread when it is made or reopened (its config,
//   with the account's MCP key and tool approvals on), so the owner pastes nothing into Codex.
// - Approvals are off for every turn (approval policy "never"), so a run never waits on a person;
//   what Codex may do on its machine is the connection's sandbox setting.
//
// Settings (Admin settings > Agents): the app-server's address and capability token, and the
// sandbox. AGENT_URL / AGENT_KEY in the env file are read into them once at start-up.
import crypto from 'node:crypto';
import { createRunGate, createOutage, isUnreachable } from '../shared.js';
import { createCodexConnection, upgradeStatus } from './client.js';

export { MIN_CODEX } from './client.js';

export const CODEX_SCHEMA = `
CREATE TABLE IF NOT EXISTS codex_threads (
  scope TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scope, session_id)
);
CREATE TABLE IF NOT EXISTS codex_runs (
  idem TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS codex_sending (
  idem TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  before_turn TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;

// Where the app's conversation ids meet Codex's thread ids, and which start key made which run.
// scope is the app-server's address, so two Codex agents holding the same task each keep their
// own thread. Without a database (tests, a quick script) it is kept in memory.
export function codexStore(db = null, now = Date.now) {
  if (!db) {
    const threads = new Map();
    const runs = new Map();
    const sending = new Map();
    return {
      get: (scope, sid) => threads.get(`${scope}\u0000${sid}`) || [...threads.entries()].find(([k]) => k.endsWith(`\u0000${sid}`))?.[1] || null,
      put: (scope, sid, tid) => threads.set(`${scope}\u0000${sid}`, tid),
      del: (sid) => {
        for (const k of [...threads.keys()]) if (k.endsWith(`\u0000${sid}`)) threads.delete(k);
      },
      run: (idem) => runs.get(idem) || null,
      putRun: (idem, runId) => runs.set(idem, runId),
      sending: (idem) => sending.get(idem) || null,
      putSending: (idem, threadId, before) => sending.set(idem, { threadId, before }),
    };
  }
  db.exec(CODEX_SCHEMA);
  return {
    get(scope, sid) {
      const own = db.prepare('SELECT thread_id FROM codex_threads WHERE scope = ? AND session_id = ?').get(scope, sid);
      if (own) return own.thread_id;
      // The address changed (a new port): the thread is the same.
      const any = db.prepare('SELECT thread_id FROM codex_threads WHERE session_id = ? ORDER BY created_at DESC LIMIT 1').get(sid);
      return any?.thread_id || null;
    },
    put: (scope, sid, tid) => db.prepare('INSERT INTO codex_threads (scope, session_id, thread_id, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (scope, session_id) DO UPDATE SET thread_id = excluded.thread_id').run(scope, sid, tid, now()),
    del: (sid) => db.prepare('DELETE FROM codex_threads WHERE session_id = ?').run(sid),
    run: (idem) => db.prepare('SELECT run_id FROM codex_runs WHERE idem = ?').get(idem)?.run_id || null,
    putRun: (idem, runId) => db.prepare('INSERT OR IGNORE INTO codex_runs (idem, run_id, created_at) VALUES (?, ?, ?)').run(idem, runId, now()),
    // A keyed start about to go: its thread and the thread's newest turn before it. A turn newer
    // than that, found when the same key comes again with no run written down, is this start's.
    sending(idem) {
      const r = db.prepare('SELECT thread_id, before_turn FROM codex_sending WHERE idem = ?').get(idem);
      return r ? { threadId: r.thread_id, before: r.before_turn } : null;
    },
    putSending: (idem, threadId, before) => db.prepare('INSERT INTO codex_sending (idem, thread_id, before_turn, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (idem) DO UPDATE SET thread_id = excluded.thread_id, before_turn = excluded.before_turn').run(idem, threadId, before, now()),
  };
}

// What Codex may do on its own machine during a run (thread sandbox mode, turn sandbox policy).
export const SANDBOXES = [
  ['workspace-write', 'Change files in its working folder only (recommended)'],
  ['read-only', 'Read only: it can look but not change anything'],
  ['danger-full-access', 'No limits: anything its user account can do'],
];
const SANDBOX_POLICY = {
  'read-only': { type: 'readOnly', networkAccess: false },
  'workspace-write': { type: 'workspaceWrite', writableRoots: [], networkAccess: false, excludeTmpdirEnvVar: false, excludeSlashTmp: false },
  'danger-full-access': { type: 'dangerFullAccess' },
};
const sandboxOf = (v) => (SANDBOX_POLICY[v] ? v : 'workspace-write');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const runIdOf = (threadId, turnId) => `${threadId}:${turnId}`;
export function parseRunId(runId) {
  const [threadId, turnId] = String(runId).split(':');
  if (!threadId || !turnId) throw Object.assign(new Error(`Not a Codex run id: ${runId}`), { status: 404 });
  return { threadId, turnId };
}

const RULES_HEAD = "TechTeamUp's rules for this turn (they replace any earlier TechTeamUp rules in this conversation):";

// The owner's words as Codex user input: text, and pictures by address.
export function toInput(input) {
  if (typeof input === 'string') return [{ type: 'text', text: input, text_elements: [] }];
  const out = [];
  for (const p of Array.isArray(input) ? input : []) {
    if (p?.type === 'text' && p.text) out.push({ type: 'text', text: String(p.text), text_elements: [] });
    else if (p?.type === 'image_url' && (p.image_url?.url || p.image_url)) out.push({ type: 'image', url: String(p.image_url?.url || p.image_url) });
  }
  return out.length ? out : [{ type: 'text', text: '', text_elements: [] }];
}
const inputText = (content) => (content || []).filter((c) => c?.type === 'text').map((c) => c.text).join('\n');

const json = (v) => {
  try {
    return JSON.stringify(v ?? {});
  } catch {
    return '{}';
  }
};

// A Codex item that is a step (a tool call), as { tool, args, result, error }; null for words.
// MCP tools are named mcp__<server>__<tool> so the app knows its own (task_update and the rest).
export function stepOf(item) {
  switch (item?.type) {
    case 'commandExecution':
      return { tool: 'terminal', args: { command: item.command, ...(item.cwd ? { workdir: item.cwd } : {}) }, result: `${item.aggregatedOutput || ''}${item.exitCode != null && item.exitCode !== 0 ? `\n[exit code ${item.exitCode}]` : ''}`, error: item.status === 'failed' || item.status === 'declined' || (item.exitCode != null && item.exitCode !== 0) };
    case 'mcpToolCall': {
      const text = item.error?.message || (item.result?.content || []).map((c) => (c?.type === 'text' ? c.text : `[${c?.type}]`)).join('\n') || (item.result?.structuredContent ? json(item.result.structuredContent) : '');
      return { tool: `mcp__${item.server}__${item.tool}`, args: item.arguments ?? {}, result: text, error: item.status === 'failed' || !!item.error };
    }
    case 'fileChange': {
      const paths = (item.changes || []).map((c) => c.path).filter(Boolean);
      return { tool: 'patch', args: { path: paths[0] || '', ...(paths.length > 1 ? { paths } : {}), changes: (item.changes || []).map((c) => ({ path: c.path, kind: c.kind?.type || c.kind })) }, result: `${item.status}: ${paths.join(', ')}`, error: item.status === 'failed' || item.status === 'declined' };
    }
    case 'webSearch':
      return { tool: 'web_search', args: { query: item.query || item.action?.query || '' }, result: item.query ? `Searched: ${item.query}` : 'Searched the web', error: false };
    case 'dynamicToolCall':
      return { tool: item.tool, args: item.arguments ?? {}, result: (item.contentItems || []).map((c) => c.text || '').join('\n'), error: item.success === false };
    case 'imageView':
      return { tool: 'vision_analyze', args: { image: item.path }, result: item.path, error: false };
    case 'collabAgentToolCall':
      return { tool: 'delegate_task', args: { goal: item.prompt || '', tool: item.tool }, result: String(item.status || ''), error: item.status === 'failed' };
    case 'imageGeneration':
      return { tool: 'image_generate', args: { prompt: item.revisedPrompt || '' }, result: item.savedPath || item.status || '', error: item.status === 'failed' };
    default:
      return null;
  }
}

// What a step was given, short, for the live step (tool.started's preview).
function previewOf(step) {
  const a = step.args || {};
  const v = a.command || a.query || a.path || a.title || a.ref || a.goal || Object.values(a).find((x) => typeof x === 'string') || '';
  return String(v).replace(/\s+/g, ' ').slice(0, 200);
}

const secs = (ms, fallback) => (Number.isFinite(ms) && ms > 0 ? ms / 1000 : fallback);

// A thread's items (oldest first, as thread/items/list gives them: { turnId, item, startedAtMs,
// completedAtMs }) as chat messages. Words the owner sent into a going turn (Send now, turn/steer)
// are user items after the turn's first one: they carry the app's mid-turn marker so the page shows
// them where the agent read them. Reasoning, plans and compaction notes are left out.
export function toMessages(rows) {
  const out = [];
  const seenTurn = new Set();
  for (const r of rows) {
    const it = r.item || r;
    const turnId = r.turnId || '';
    const first = !seenTurn.has(turnId);
    seenTurn.add(turnId);
    const ts = secs(it.startedAtMs ?? r.startedAtMs, null);
    const end = secs(it.completedAtMs ?? r.completedAtMs, ts);
    const at = ts ?? end ?? Date.now() / 1000;
    if (it.type === 'userMessage') {
      const text = inputText(it.content);
      out.push({ id: it.id, role: 'user', content: first ? text : `[OUT-OF-BAND USER MESSAGE]\n${text}\n[/OUT-OF-BAND USER MESSAGE]`, timestamp: at });
    } else if (it.type === 'agentMessage') {
      if (it.text) out.push({ id: it.id, role: 'assistant', content: it.text, timestamp: end ?? at });
    } else {
      const s = stepOf(it);
      if (!s) continue;
      out.push({ id: `${it.id}:call`, role: 'assistant', content: '', tool_calls: [{ id: it.id, type: 'function', function: { name: s.tool, arguments: json(s.args) } }], timestamp: at });
      if (it.status !== 'inProgress') out.push({ id: `${it.id}:result`, role: 'tool', tool_call_id: it.id, tool_name: s.tool, content: s.error ? `Error: ${s.result}` : s.result, timestamp: end ?? at });
    }
  }
  return out;
}

const TURN_STATUS = { completed: 'completed', failed: 'failed', interrupted: 'interrupted', inProgress: 'running' };

// How Admin settings > Agents connects Codex: the app-server's address and its capability token
// (kept encrypted in the database), and what Codex may do on its machine.
export const CODEX_CONNECTION = Object.freeze({
  needs: "the Codex app-server's address and token",
  docs: 'https://techteamup.com/docs/connect-your-agent#codex',
  fields: [
    // where: the token goes to this address (a changed address needs the token again), but it is a
    // ws:// address, not a web one.
    { name: 'url', label: 'App-server address', required: true, where: true, check: (v) => (/^wss?:\/\/[^\s/]+/i.test(v) ? '' : 'App-server address starts with ws:// (for example ws://127.0.0.1:4510).'), placeholder: 'ws://127.0.0.1:4510', help: 'Where Codex listens. In the folder Codex should work in, start it with: codex app-server --listen ws://127.0.0.1:4510 --ws-auth capability-token --ws-token-file /full/path/to/codex-token' },
    { name: 'key', label: 'Token', secret: true, required: true, help: 'The secret in that token file. Make one first with: openssl rand -hex 32 > codex-token' },
    { name: 'sandbox', label: 'What Codex may do on its machine', type: 'select', default: 'workspace-write', options: SANDBOXES, help: 'Codex works with no one there to approve each step, so it stays inside this limit. Its working folder is the one its app-server was started in. TechTeamUp\'s own tools work whatever you choose.' },
  ],
  env: { url: ['AGENT_URL', 'CODEX_APP_SERVER_URL'], key: ['AGENT_KEY', 'CODEX_APP_SERVER_TOKEN'] },
  // A thread's MCP servers are set when it is loaded, not per turn, so one run can't carry its own
  // credential: a member run's key goes in the run's rules (https://techteamup.com/docs/security/#member-runs).
  runCredential: false,
  // The main agent gets TechTeamUp's MCP server on every thread TechTeamUp starts: nothing to paste.
  joinsItself: true,
  // An added Codex agent has its own key, shown once in its join instruction: it goes in Codex's config.
  joinHelp: ({ url, name, tokenVar }) => [
    `Codex: set ${tokenVar}=<the token> in the environment your Codex app-server starts with, then add this to ~/.codex/config.toml and restart the app-server:`,
    `[mcp_servers.${name}]`,
    `url = "${url}"`,
    `bearer_token_env_var = "${tokenVar}"`,
    'default_tools_approval_mode = "approve"',
  ],
  async test(cfg, { WebSocketImpl } = {}) {
    const c = createCodexConnection({ url: cfg.url, key: cfg.key, ...(WebSocketImpl ? { WebSocketImpl } : {}), connectTimeoutMs: 10_000, callTimeoutMs: 10_000 });
    try {
      if (!/^wss?:\/\//i.test(String(cfg.url || ''))) return { ok: false, message: 'The address starts with ws:// (for example ws://127.0.0.1:4510).' };
      const info = await c.connect();
      const acct = await c.call('account/read', {}).catch(() => null);
      const who = acct?.account?.type === 'chatgpt' ? `signed in with ChatGPT${acct.account.planType ? ` (${acct.account.planType})` : ''}` : acct?.account?.type === 'apiKey' ? 'using an API key' : null;
      if (!who && acct?.requiresOpenaiAuth) return { ok: false, message: `Codex ${info.version || ''} answered but is not signed in: run codex login on its machine, then Connect again.`.replace('  ', ' ') };
      const sandboxNote = sandboxOf(cfg.sandbox) !== 'danger-full-access' && c.warnings().some((w) => /bubblewrap|namespace|sandbox/i.test(w)) ? " Note: Codex's sandbox can't run on its machine, so Codex can't run commands there unless you choose No limits below. TechTeamUp's own tools work either way." : '';
      return { ok: true, message: `Codex ${info.version || ''} answered${who ? `, ${who}` : ''}.${sandboxNote}`.replace('Codex  ', 'Codex ') };
    } catch (e) {
      if (e.mismatch) return { ok: false, message: String(e.message).slice(0, 300) };
      const up = await upgradeStatus(cfg.url, cfg.key);
      if (up.status === 401 || up.status === 403) return { ok: false, message: 'Codex is up but did not accept that token.' };
      return { ok: false, message: `Codex did not answer at ${cfg.url}${up.error ? ` (${up.error})` : up.status ? ` (it said ${up.status})` : ''}. Is codex app-server running with --listen ${cfg.url}?`.slice(0, 300) };
    } finally {
      c.close();
    }
  },
});

// env: AGENT_URL, AGENT_KEY (the app fills them from Admin settings > Agents).
// settings: the connection's saved fields (sandbox). db: the app's database, for the id table.
// mcp: { url(), token() } TechTeamUp's MCP endpoint and key, attached to every thread made here.
// WebSocketImpl, log and the timing options are for tests.
export function createCodexAgent({ env = process.env, settings = null, db = null, mcp = null, WebSocketImpl, log = console, labelTimeoutMs = 240_000, busyBaseMs = 2000, busyMaxMs = 15_000, busyTickMs = 250, outageGraceMs = 60_000, version = 'dev' } = {}) {
  let url = String(settings?.url || env.AGENT_URL || env.CODEX_APP_SERVER_URL || '').trim();
  let key = String(settings?.key || env.AGENT_KEY || env.CODEX_APP_SERVER_TOKEN || '');
  let sandbox = sandboxOf(settings?.sandbox || env.CODEX_SANDBOX);
  const store = codexStore(db);
  const outage = createOutage({ name: 'Codex', log, graceMs: outageGraceMs });
  const gate = createRunGate({ baseMs: busyBaseMs, maxMs: busyMaxMs, tickMs: busyTickMs });
  // Threads this connection follows (resumed or started on it): their turns' events reach us.
  const subscribed = new Map();
  // Each run's events as they came, numbered, so a reopened stream carries on (runIdOf -> log).
  const runs = new Map();
  const RUNS_HELD = 300;
  const stopped = new Set();
  // The rules last given to each thread (a hash): a turn with the same rules adds nothing.
  const ruled = new Map();
  const creating = new Map();
  let conn = null;

  const scope = () => url;
  function logOf(runId) {
    let l = runs.get(runId);
    if (!l) {
      l = { events: [], seq: 0, done: false, listeners: new Set(), streamed: new Set(), output: '', error: null, status: 'running' };
      runs.set(runId, l);
      if (runs.size > RUNS_HELD) {
        for (const [k, v] of runs) {
          if (runs.size <= RUNS_HELD) break;
          if (v.done) runs.delete(k);
        }
      }
    }
    return l;
  }
  function push(runId, ev) {
    const l = logOf(runId);
    if (l.done && !ev.event.startsWith('run.')) return;
    const e = { ...ev, seq: l.seq++, timestamp: ev.timestamp ?? Date.now() / 1000 };
    l.events.push(e);
    for (const f of l.listeners) f(e);
  }
  function end(runId, status, { error = null, output = '' } = {}) {
    const l = logOf(runId);
    if (l.done) return;
    if (status === 'interrupted' && stopped.has(runId)) status = 'cancelled';
    l.status = status;
    l.error = error;
    l.output = output || l.output;
    push(runId, { event: `run.${status}`, ...(error ? { error } : {}), output: l.output });
    l.done = true;
    for (const f of l.listeners) f(null);
  }

  function onNotify(m) {
    const p = m.params || {};
    const tid = p.threadId;
    switch (m.method) {
      case 'turn/started':
        logOf(runIdOf(tid, p.turn?.id));
        if (subscribed.has(tid)) subscribed.set(tid, { status: 'active' });
        return;
      case 'item/started': {
        const s = stepOf(p.item);
        if (s) push(runIdOf(tid, p.turnId), { event: 'tool.started', tool: s.tool, preview: previewOf(s), timestamp: secs(p.startedAtMs) });
        return;
      }
      case 'item/agentMessage/delta': {
        const r = runIdOf(tid, p.turnId);
        logOf(r).streamed.add(p.itemId);
        push(r, { event: 'message.delta', delta: p.delta || '' });
        return;
      }
      case 'item/completed': {
        const r = runIdOf(tid, p.turnId);
        const it = p.item || {};
        if (it.type === 'agentMessage') {
          const l = logOf(r);
          if (it.phase === 'commentary') push(r, { event: 'message.interim', text: it.text || '', already_streamed: l.streamed.has(it.id) });
          else {
            if (!l.streamed.has(it.id) && it.text) push(r, { event: 'message.delta', delta: it.text });
            l.output = it.text || l.output;
          }
          return;
        }
        const s = stepOf(it);
        if (s) push(r, { event: 'tool.completed', tool: s.tool, ...(s.error ? { error: true } : {}), timestamp: secs(p.completedAtMs) });
        return;
      }
      case 'error':
        if (!p.willRetry && p.turnId) logOf(runIdOf(tid, p.turnId)).error = p.error?.message || 'Codex reported an error';
        return;
      case 'turn/completed': {
        const t = p.turn || {};
        const r = runIdOf(tid, t.id);
        if (subscribed.has(tid)) subscribed.set(tid, { status: 'idle' });
        const status = TURN_STATUS[t.status] || 'failed';
        const last = (t.items || []).filter((i) => i.type === 'agentMessage' && i.text).at(-1);
        end(r, status === 'running' ? 'interrupted' : status, { error: t.error?.message || (status === 'failed' ? logOf(r).error : null), output: last?.text || '' });
        return;
      }
      case 'thread/closed':
        subscribed.delete(tid);
        return;
      case 'thread/status/changed':
        if (subscribed.has(tid)) subscribed.set(tid, { status: p.status?.type || 'idle' });
        return;
      default:
    }
  }
  // The connection dropped (Codex restarting, the network): events are missed until we follow the
  // threads again, so every going run says so (the page shows it from the stored conversation).
  function onClose() {
    subscribed.clear();
    for (const [r, l] of runs) {
      if (l.done) continue;
      push(r, { event: 'replay.truncated' });
      for (const f of l.listeners) f(null);
    }
  }
  function connection() {
    if (!conn) conn = createCodexConnection({ url, key, onNotify, onClose, clientVersion: version, ...(WebSocketImpl ? { WebSocketImpl } : {}) });
    return conn;
  }
  async function call(method, params, timeoutMs) {
    const started = Date.now();
    try {
      const r = await connection().call(method, params, timeoutMs);
      outage.up();
      return r;
    } catch (e) {
      if (isUnreachable(e) && !e.notConnected) outage.down(e, started);
      else if (!isUnreachable(e)) outage.up();
      throw e;
    }
  }

  const mcpConfig = () => {
    // mcp() as the app gives it ({ url, token }), or { url, token } given as values or functions.
    const m = typeof mcp === 'function' ? mcp() || {} : mcp || {};
    const u = typeof m.url === 'function' ? m.url() : m.url;
    const t = typeof m.token === 'function' ? m.token() : m.token;
    if (!u || !t) return {};
    return { mcp_servers: { techteamup: { url: u, http_headers: { Authorization: `Bearer ${t}` }, default_tools_approval_mode: 'approve' } } };
  };
  const threadOpts = () => ({ approvalPolicy: 'never', sandbox, config: mcpConfig() });

  function threadOf(sessionId) {
    const sid = String(sessionId);
    const t = store.get(scope(), sid);
    if (t) return t;
    if (UUID.test(sid)) return sid;
    throw Object.assign(new Error(`Codex holds no thread for ${sid} (session_not_found)`), { status: 404, gone: true });
  }
  // Follow a thread on this connection (thread/resume loads it if Codex had put it away, with
  // TechTeamUp's MCP server and the sandbox; on a loaded thread it only rejoins).
  async function follow(threadId) {
    if (subscribed.has(threadId) && connection().connected()) return subscribed.get(threadId);
    const r = await call('thread/resume', { threadId, excludeTurns: true, ...threadOpts() });
    const status = r?.thread?.status?.type || 'idle';
    subscribed.set(threadId, { status });
    return { status };
  }

  async function readItems(threadId) {
    const rows = [];
    let cursor = null;
    for (let page = 0; page < 500; page++) {
      let d;
      try {
        d = await call('thread/items/list', { threadId, limit: 200, ...(cursor ? { cursor } : {}) });
      } catch (e) {
        if (page || !/not loaded/i.test(e.message)) throw e;
        await follow(threadId);
        d = await call('thread/items/list', { threadId, limit: 200 });
      }
      rows.push(...(d?.data || []));
      cursor = d?.nextCursor;
      if (!cursor) return rows;
    }
    throw new Error(`Codex thread ${threadId} is too long to read`);
  }
  // A turn's record (status, error, final words), newest turns first.
  async function findTurn(threadId, turnId) {
    let cursor = null;
    for (let page = 0; page < 20; page++) {
      const d = await call('thread/turns/list', { threadId, limit: 20, sortDirection: 'desc', itemsView: 'summary', ...(cursor ? { cursor } : {}) });
      const t = (d?.data || []).find((x) => x.id === turnId);
      if (t) return t;
      cursor = d?.nextCursor;
      if (!cursor) return null;
    }
    return null;
  }

  const pendingReads = new Map();
  const adapter = {
    id: 'codex',
    name: 'Codex',
    async createSession(title, { id = null } = {}) {
      const sid = id ? String(id) : null;
      if (sid) {
        const had = store.get(scope(), sid);
        if (had) return sid;
        if (creating.has(sid)) return creating.get(sid);
      }
      const make = (async () => {
        const r = await call('thread/start', { ...threadOpts(), serviceName: 'TechTeamUp' });
        const threadId = r?.thread?.id;
        if (!threadId) throw new Error('Codex thread/start answered without a thread id');
        subscribed.set(threadId, { status: 'idle' });
        if (sid) store.put(scope(), sid, threadId);
        if (title) await call('thread/name/set', { threadId, name: String(title).slice(0, 200) }).catch((e) => log.error?.(`codex: naming thread ${threadId}: ${e.message}`));
        return sid || threadId;
      })();
      if (sid) creating.set(sid, make);
      try {
        return await make;
      } finally {
        if (sid) creating.delete(sid);
      }
    },
    // One turn. The run's rules go first as a developer message when they changed; approvals are
    // off and the sandbox is the connection's. An owner or work start waits in the run gate while
    // Codex is unreachable; a background one is refused at once.
    async startRun({ input, sessionId, instructions = '', idempotencyKey = null, priority = 'work', signal = null, onWait = null, onSend = null, urgent = null }) {
      const idem = idempotencyKey || crypto.randomUUID();
      const had = store.run(idem);
      if (had) return had;
      const threadId = threadOf(sessionId);
      let told = false;
      const newest = async () => (await call('thread/turns/list', { threadId, limit: 1, sortDirection: 'desc', itemsView: 'summary' }))?.data?.[0]?.id || '';
      const post = async () => {
        const f = await follow(threadId);
        // Sent with this key before an app restart and taken by Codex, but its run never written
        // down (the answer was lost with the process): the turn Codex started then is this start,
        // going or done, so it is followed, not refused as busy or started a second time.
        const was = idempotencyKey ? store.sending(idem) : null;
        if (was?.threadId === threadId) {
          const last = await newest();
          if (last && last !== was.before) return runIdOf(threadId, last);
        }
        const going = [...runs.entries()].find(([k, l]) => k.startsWith(`${threadId}:`) && !l.done);
        if (going || f.status === 'active') throw Object.assign(new Error('Codex is already running a turn in this conversation'), { status: 409 });
        if (idempotencyKey) store.putSending(idem, threadId, await newest());
        onSend?.(true);
        try {
          const rules = String(instructions || '').trim();
          const hash = rules ? crypto.createHash('sha256').update(rules).digest('hex') : '';
          if (rules && ruled.get(threadId) !== hash) {
            await call('thread/inject_items', { threadId, items: [{ type: 'message', role: 'developer', content: [{ type: 'input_text', text: `${RULES_HEAD}\n\n${rules}` }] }] });
            ruled.set(threadId, hash);
          }
          const r = await call('turn/start', { threadId, input: toInput(input), approvalPolicy: 'never', sandboxPolicy: SANDBOX_POLICY[sandbox] });
          const turnId = r?.turn?.id;
          if (!turnId) throw new Error('Codex turn/start answered without a turn id');
          return runIdOf(threadId, turnId);
        } catch (e) {
          if (e.code === -32600 || e.status === 409 || e.notConnected || /Could not connect/.test(e.message)) onSend?.(false);
          throw e;
        }
      };
      const runId = await gate.run(priority, post, { signal, urgent, onWait: (why) => { if (!told) { told = true; onWait?.(why); } } });
      logOf(runId);
      store.putRun(idem, runId);
      return runId;
    },
    runEnded() {
      gate.freed();
    },
    async getRun(runId) {
      const l = runs.get(runId);
      if (l?.done) return { status: l.status, ...(l.error ? { error: l.error } : {}), output: l.output };
      const { threadId, turnId } = parseRunId(runId);
      const t = await findTurn(threadId, turnId);
      if (!t) return { status: 'unknown' };
      let status = TURN_STATUS[t.status] || 'failed';
      const output = (t.items || []).filter((i) => i.type === 'agentMessage' && i.text).at(-1)?.text || '';
      if (status === 'running' && !(l && subscribed.has(threadId) && connection().connected())) {
        // Not followed live here: ask Codex afresh whether the thread is really busy. Codex
        // restarted while the turn went: its record says in progress, but nothing runs it.
        subscribed.delete(threadId);
        const f = await follow(threadId);
        if (f.status !== 'active') {
          end(runId, 'interrupted', { error: 'Codex restarted before the turn finished' });
          return { status: 'interrupted', error: 'Codex restarted before the turn finished' };
        }
      }
      if (status !== 'running') {
        if (status === 'interrupted' && stopped.has(runId)) status = 'cancelled';
        end(runId, status, { error: t.error?.message || null, output });
      }
      return { status, ...(t.error?.message ? { error: t.error.message } : {}), output };
    },
    // The run's events from after afterSeq: those already had (in this process), then live until
    // it ends, the signal aborts, or the connection drops (the app reopens it).
    async streamRun(runId, onEvent, signal, afterSeq = -1) {
      const { threadId } = parseRunId(runId);
      await follow(threadId);
      let l = runs.get(runId);
      if (!l) {
        // Not started by this process (the app restarted mid-run): its earlier events are gone.
        const r = await adapter.getRun(runId);
        l = logOf(runId);
        if (!l.done && r.status === 'running') push(runId, { event: 'replay.truncated' });
      }
      for (const e of l.events) if (e.seq > afterSeq) onEvent(e);
      if (l.done || signal?.aborted) return;
      let lastSeq = l.events.at(-1)?.seq ?? afterSeq;
      await new Promise((resolve) => {
        const stop = () => {
          l.listeners.delete(f);
          signal?.removeEventListener('abort', stop);
          resolve();
        };
        const f = (e) => {
          if (!e) return stop();
          if (e.seq <= lastSeq) return;
          lastSeq = e.seq;
          try {
            onEvent(e);
          } catch {
            // the caller's fault is its own
          }
          if (String(e.event).startsWith('run.')) stop();
        };
        l.listeners.add(f);
        signal?.addEventListener('abort', stop, { once: true });
        if (!connection().connected()) stop();
      });
    },
    async stopRun(runId) {
      const { threadId, turnId } = parseRunId(runId);
      stopped.add(runId);
      if (runs.get(runId)?.done) return { ok: true };
      try {
        await follow(threadId);
        await call('turn/interrupt', { threadId, turnId });
      } catch (e) {
        if (isUnreachable(e)) throw e;
        // Already ended, or no longer held: nothing to stop.
      }
      return { ok: true };
    },
    // Send now: the owner's words join the going turn (Codex reads them after its current step).
    async steerRun(runId, text) {
      const { threadId, turnId } = parseRunId(runId);
      if (runs.get(runId)?.done) throw Object.assign(new Error('The run has ended'), { status: 409 });
      await follow(threadId);
      try {
        await call('turn/steer', { threadId, expectedTurnId: turnId, input: toInput(text) });
        return { ok: true };
      } catch (e) {
        if (isUnreachable(e)) throw e;
        throw Object.assign(new Error(`Codex did not take the words into the turn: ${e.message}`), { status: 409 });
      }
    },
    messages(sessionId) {
      const key = String(sessionId);
      if (pendingReads.has(key)) return pendingReads.get(key);
      const p = (async () => toMessages(await readItems(threadOf(key))))().finally(() => pendingReads.delete(key));
      pendingReads.set(key, p);
      return p;
    },
    async forkSession(sourceId, { id = null, title = null } = {}) {
      const src = threadOf(sourceId);
      const r = await call('thread/fork', { threadId: src, excludeTurns: true, ...threadOpts() });
      const threadId = r?.thread?.id;
      if (!threadId) throw new Error('Codex thread/fork answered without a thread id');
      subscribed.set(threadId, { status: 'idle' });
      if (id) store.put(scope(), String(id), threadId);
      if (title) await call('thread/name/set', { threadId, name: String(title).slice(0, 200) }).catch(() => {});
      return id ? String(id) : threadId;
    },
    async renameSession(id, title) {
      return call('thread/name/set', { threadId: threadOf(id), name: String(title).slice(0, 200) });
    },
    async deleteSession(id) {
      const threadId = threadOf(id);
      try {
        await call('thread/delete', { threadId });
      } catch (e) {
        if (!e.gone) throw e;
      }
      subscribed.delete(threadId);
      store.del(String(id));
      return { ok: true };
    },
    async session(id) {
      const threadId = threadOf(id);
      const d = await call('thread/list', { includedThreadIds: [threadId], limit: 1 });
      const t = d?.data?.[0];
      if (!t) throw Object.assign(new Error(`Codex has no thread ${threadId} (session_not_found)`), { status: 404, gone: true });
      return { id: String(id), title: t.name || t.preview || '', started_at: t.createdAt, last_active: t.updatedAt, ended_at: null, thread_id: t.id };
    },
    // A one-off answer (step labels): a throwaway thread Codex keeps no record of, with the system
    // text as its only instructions, read-only and no TechTeamUp tools. Background work: refused at
    // once while owner work waits.
    async complete(system, user) {
      return gate.run('background', async () => {
        const r = await call('thread/start', { ephemeral: true, baseInstructions: String(system || ''), approvalPolicy: 'never', sandbox: 'read-only', serviceName: 'TechTeamUp labels' });
        const threadId = r?.thread?.id;
        try {
          const t = await call('turn/start', { threadId, input: toInput(String(user || '')), approvalPolicy: 'never', sandboxPolicy: SANDBOX_POLICY['read-only'] });
          const runId = runIdOf(threadId, t?.turn?.id);
          const l = logOf(runId);
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              l.listeners.delete(f);
              call('turn/interrupt', { threadId, turnId: t.turn.id }).catch(() => {});
              reject(Object.assign(new Error(`label model unavailable: no answer within ${Math.round(labelTimeoutMs / 1000)}s`), { modelUnavailable: true }));
            }, labelTimeoutMs);
            const f = (e) => {
              if (e && !String(e.event).startsWith('run.')) return;
              clearTimeout(timer);
              l.listeners.delete(f);
              resolve();
            };
            if (l.done) f({ event: 'run.done' });
            else l.listeners.add(f);
          });
          runs.delete(runId);
          if (l.status !== 'completed' || !l.output) throw Object.assign(new Error(`label model unavailable: ${l.error || l.status}`), { modelUnavailable: true });
          return l.output;
        } finally {
          subscribed.delete(threadId);
          call('thread/unsubscribe', { threadId }).catch(() => {});
        }
      });
    },
    gate,
    outage,
    connection: CODEX_CONNECTION,
    // New settings from Admin settings > Agents: a new address or token reconnects; a new sandbox
    // applies from the next turn.
    configure(cfg = {}) {
      const u = cfg.url ? String(cfg.url).trim() : url;
      const k = cfg.key ? String(cfg.key) : key;
      if (cfg.sandbox) sandbox = sandboxOf(cfg.sandbox);
      if (u !== url || k !== key) {
        url = u;
        key = k;
        conn?.close();
        conn = null;
        subscribed.clear();
      }
    },
    // For tests and shutdown.
    close() {
      conn?.close();
      conn = null;
    },
  };
  return adapter;
}


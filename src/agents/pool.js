// Several agents in one workspace (https://techteamup.com/docs/people-and-access/#agents).
//
// The app talks to "the agent" through one object kept to ./contract.js. With several agents
// connected, that object is this pool: it holds one adapter per agent (each with its own address and
// key, made by the agent's own adapter) and passes every call to the right one:
// - a conversation (session) goes to the agent that holds it. A task's conversation is made on the
//   agent that works the task; when the task is handed to another agent, the same conversation id is
//   made on that agent too, and from then on it holds it. Reading the conversation back gives what
//   was said on every agent that held it, oldest first, so the task page shows the whole history.
// - a run goes to the agent it was started on.
// - helpers (subagents) an agent starts are read from that agent.
// - scheduled jobs (routines) come from the main agent, and step labels too (a limited agent words its own).
//
// Which agent holds which conversation, and which agent each run went to, are kept in the database,
// so a restart of the app keeps every task on its own agent. With one agent the pool passes every call
// straight to it: a one-agent install behaves exactly as before.
import { CAPABILITIES, REQUIRED } from './contract.js';
import { isUnreachable } from './shared.js';
import { chatsBefore } from '../db.js';
import { agentWorkspaces } from '../people.js';

export const POOL_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_sessions (
  session_id TEXT NOT NULL,
  agent_id INTEGER NOT NULL,
  since INTEGER NOT NULL,
  PRIMARY KEY (session_id, agent_id)
);
CREATE INDEX IF NOT EXISTS agent_sessions_since ON agent_sessions(session_id, since);
CREATE TABLE IF NOT EXISTS agent_runs (
  run_id TEXT PRIMARY KEY,
  agent_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
`;

// What a removed (or never connected) agent answers: the conversation can't be read or carried on there.
export const goneAgent = (name = 'That agent') => Object.assign(new Error(`${name} is no longer connected to this workspace.`), { status: 404, gone: true, code: 'agent_gone' });
const notOffered = (what) => Object.assign(new Error(`This agent can't ${what}.`), { status: 501 });

// main: the main agent's adapter (the one the app always had). mainId: its row in agents.
export function createAgentPool({ db, main, mainId, now = Date.now, log = console }) {
  db.exec(POOL_SCHEMA);
  const adapters = new Map([[mainId, main]]);
  const runs = new Map(); // run id -> agent id (also kept in agent_runs)
  const holders = new Map(); // session id -> agent id, the current holder (cache of agent_sessions)

  const of = (agentId) => {
    const a = adapters.get(Number(agentId));
    if (!a) throw goneAgent(db.prepare('SELECT name FROM agents WHERE id = ?').get(Number(agentId))?.name);
    return a;
  };
  // The agent holding a conversation now: the newest to take it, else the main agent (every
  // conversation made before the pool, and any the app did not make itself, are the main agent's).
  function holderOf(sessionId) {
    const sid = String(sessionId);
    if (holders.has(sid)) return holders.get(sid);
    const r = db.prepare('SELECT agent_id FROM agent_sessions WHERE session_id = ? ORDER BY since DESC, rowid DESC LIMIT 1').get(sid);
    const id = r ? r.agent_id : mainId;
    holders.set(sid, id);
    return id;
  }
  // Every agent that held it, oldest first.
  const holdersOf = (sessionId) => {
    const rows = db.prepare('SELECT agent_id FROM agent_sessions WHERE session_id = ? ORDER BY since, rowid').all(String(sessionId)).map((r) => r.agent_id);
    return rows.length ? rows : [mainId];
  };
  function hold(sessionId, agentId) {
    const id = Number(agentId);
    const sid = String(sessionId);
    // The main agent's own conversations need no row while it is their only holder.
    if (id === mainId && !db.prepare('SELECT 1 FROM agent_sessions WHERE session_id = ?').get(sid)) {
      holders.set(sid, id);
      return;
    }
    db.prepare('INSERT INTO agent_sessions (session_id, agent_id, since) VALUES (?, ?, ?) ON CONFLICT (session_id, agent_id) DO UPDATE SET since = excluded.since').run(sid, id, now());
    holders.set(sid, id);
  }
  const forSession = (sessionId) => of(holderOf(sessionId));
  function agentOfRun(runId) {
    const id = String(runId);
    if (runs.has(id)) return runs.get(id);
    const r = db.prepare('SELECT agent_id FROM agent_runs WHERE run_id = ?').get(id);
    const a = r ? r.agent_id : mainId;
    runs.set(id, a);
    return a;
  }
  const forRun = (runId) => of(agentOfRun(runId));
  function noteRun(runId, agentId) {
    if (runId == null) return;
    runs.set(String(runId), agentId);
    if (agentId !== mainId) db.prepare('INSERT OR IGNORE INTO agent_runs (run_id, agent_id, created_at) VALUES (?, ?, ?)').run(String(runId), agentId, now());
  }
  // A helper session an agent started lives on that agent.
  const noteChild = (childId, agentId) => {
    if (!childId || agentId === mainId) return;
    if (holderOf(childId) !== agentId) hold(childId, agentId);
  };

  const said = async (sessionId) => {
    const list = holdersOf(sessionId);
    if (list.length === 1) return of(list[0]).messages(sessionId);
    const parts = [];
    for (const a of list) {
      try {
        // Each message carries the agent that said it, so the page names who did each turn.
        const name = db.prepare('SELECT name FROM agents WHERE id = ?').get(a)?.name || '';
        parts.push((await of(a).messages(sessionId)).map((m) => (name && m && typeof m === 'object' ? { ...m, agent_name: name } : m)));
      } catch (e) {
        // An earlier agent that was removed or no longer has it: what the rest said still shows.
        if (a === holderOf(sessionId) || !(e.gone || e.status === 404)) throw e;
      }
    }
    return mergeByTime(parts);
  };

  const pool = {
    id: main.id,
    get name() {
      return main.name;
    },
    // What the app may use: the main agent's capabilities. Every agent added is of a kind the app has
    // an adapter for; a call an agent can't take is refused (501), as if it were missing.
    capabilities: main.capabilities || new Set(),
    can: (cap) => !!main.can?.(cap),
    connection: main.connection,
    configure: main.configure,
    // --- several agents -------------------------------------------------------------------------
    mainId,
    holderOf,
    // An agent's adapter: set when it is connected or its settings change, null when it is removed
    // or disconnected.
    setAgent(agentId, adapter) {
      const id = Number(agentId);
      if (id === mainId) return;
      if (adapter) adapters.set(id, adapter);
      else adapters.delete(id);
    },
    hasAgent: (agentId) => adapters.has(Number(agentId)),
    // Before a conversation changes hands: the agent holding it now is written down as its first
    // holder, so what was said there stays part of its history.
    keepHistory(sessionId) {
      const sid = String(sessionId);
      if (db.prepare('SELECT 1 FROM agent_sessions WHERE session_id = ?').get(sid)) return;
      db.prepare('INSERT OR IGNORE INTO agent_sessions (session_id, agent_id, since) VALUES (?, ?, 0)').run(sid, holderOf(sid));
    },
    forAgent: (agentId) => of(agentId),
    // Where a conversation is: one agent, or one copy of it, that can't be reached holds up only its own.
    placeOf(sessionId) {
      const a = holderOf(sessionId);
      return `${a} ${adapters.get(a)?.placeOf?.(sessionId) ?? ''}`;
    },
    agentOfRun,
    // --- the core ---------------------------------------------------------------------------------
    // agent: which agent makes it (default the main agent). The same id on another agent hands the
    // conversation to that agent from now on.
    async createSession(title, { id = null, agent = null } = {}) {
      const a = agent == null ? mainId : Number(agent);
      const sid = await of(a).createSession(title, id ? { id } : undefined);
      hold(sid, a);
      return sid;
    },
    async startRun(opts) {
      const a = holderOf(opts.sessionId);
      const runId = await of(a).startRun(opts);
      noteRun(runId, a);
      return runId;
    },
    getRun: (runId) => forRun(runId).getRun(runId),
    async streamRun(runId, onEvent, signal, afterSeq) {
      const a = agentOfRun(runId);
      const wrapped = a === mainId ? onEvent : (ev) => {
        noteChild(ev?.child_session_id || (ev?.event?.startsWith?.('subagent.') ? ev.session_id : null), a);
        return onEvent(ev);
      };
      return of(a).streamRun(runId, wrapped, signal, afterSeq);
    },
    stopRun: (runId) => forRun(runId).stopRun(runId),
    // The whole conversation: what was said on each agent that held it, in time order.
    // One started again with a clean chat shows what was said before it too. The agent itself holds only the new one.
    async messages(sessionId) {
      const parts = [];
      for (const sid of chatsBefore(db, sessionId)) parts.push(await said(sid).catch((e) => { if (e.gone || e.status === 404) return []; throw e; }));
      const last = await said(sessionId);
      return parts.length ? mergeByTime([...parts, last]) : last;
    },
    recentMessages: (sessionId, n) => forSession(sessionId).recentMessages(sessionId, n),
    lastMessage: (sessionId) => forSession(sessionId).lastMessage(sessionId),
    viewStart: async (sessionId) => (await forSession(sessionId).viewStart?.(sessionId)) ?? null,
    runEnded() {
      for (const a of adapters.values()) a.runEnded?.();
    },
  };

  // --- capabilities: routed the same way, offered when the main agent offers them ---------------
  const route = {
    steerRun: (runId, text) => [agentOfRun(runId), 'steerRun', [runId, text]],
    resolveUnknownRun: (runId, ...rest) => [agentOfRun(runId), 'resolveUnknownRun', [runId, ...rest]],
    renameSession: (id, title) => [holderOf(id), 'renameSession', [id, title]],
    deleteSession: (id) => [holderOf(id), 'deleteSession', [id]],
    session: (id) => [holderOf(id), 'session', [id]],
  };
  for (const [name, pick] of Object.entries(route)) {
    if (!main[name]) continue;
    pool[name] = (...args) => {
      const [a, m, rest] = pick(...args);
      const ad = of(a);
      if (!ad[m]) return Promise.reject(notOffered(m));
      return ad[m](...rest);
    };
  }
  // A routine run's conversation is copied on the agent that ran it; a copy is never made across agents.
  if (main.forkSession) {
    pool.forkSession = async (sourceId, { id, title, agent = null } = {}) => {
      const src = holderOf(sourceId);
      if (agent != null && Number(agent) !== src) throw Object.assign(new Error('A conversation is copied only on the agent that holds it.'), { status: 400 });
      const sid = await of(src).forkSession(sourceId, { id, title });
      hold(sid || id, src);
      return sid;
    };
  }
  // Which agent process took a run (restarts): asked of the agent the run went to.
  if (main.instanceId) pool.instanceId = (runId = null) => (runId == null ? main.instanceId() : (forRun(runId).instanceId?.() ?? Promise.resolve(null)));
  // Helpers on every agent, each remembered on its own agent.
  if (main.children) {
    pool.children = async () => {
      const out = [];
      for (const [id, a] of adapters) {
        if (!a.children) continue;
        try {
          for (const s of await a.children()) {
            noteChild(s.id, id);
            out.push(s);
          }
        } catch (e) {
          if (id === mainId) throw e;
          if (!isUnreachable(e)) log.error?.(`helpers of agent ${id}: ${e.message}`); // restarting: its helpers are asked for again next time
        }
      }
      return out;
    };
  }
  // Step labels are worded by the main agent, except a limited agent's own work: what it did, and what
  // members asked of it, is worded by that agent, never read into the main agent's session.
  if (main.complete) {
    pool.complete = (system, user, { sessionId = null } = {}) => {
      const a = sessionId == null ? mainId : holderOf(sessionId);
      if (a === mainId || !agentWorkspaces(db, a)) return main.complete(system, user, { sessionId });
      const own = adapters.get(a);
      return own?.complete ? own.complete(system, user, { sessionId }) : Promise.reject(Object.assign(new Error('this agent words no steps'), { badRequest: true }));
    };
  }
  // Sorting is the company's, not one conversation's, so the main agent answers it, else any that can.
  const plainOf = () => [main, ...adapters.values()].find((a) => a?.plain);
  if (plainOf()) pool.plain = (...a) => plainOf().plain(...a);
  // The main agent's alone:  scheduled jobs and their runs.
  for (const name of ['jobs', 'pauseJob', 'resumeJob', 'jobRuns', 'jobOfSession', 'gate', 'outage']) {
    if (main[name] !== undefined) pool[name] = typeof main[name] === 'function' ? (...args) => main[name](...args) : main[name];
  }
  return pool;
}

// Several conversations' messages as one, oldest first (each kept in its own order when two have no times).
export function mergeByTime(parts) {
  const all = [];
  parts.forEach((msgs, p) => (msgs || []).forEach((m, i) => all.push({ m, p, i, t: Number(m?.timestamp) || 0 })));
  all.sort((a, b) => (a.t && b.t && a.t !== b.t ? a.t - b.t : a.p !== b.p ? a.p - b.p : a.i - b.i));
  return all.map((x) => x.m);
}

// Every method of the contract the pool passes on (for tests and the docs).
export const POOL_ROUTES = [...Object.keys(REQUIRED), ...Object.values(CAPABILITIES).flatMap((c) => c.methods)];

// Several copies of one Hermes Agent. One Hermes process works on about one processor core, however
// many the machine has, so a busy agent is run as several processes, each with its own home and its
// own session database (https://techteamup.com/docs/connect-your-agent/#more-copies). To everyone
// using the app they are one agent: a conversation is made on the least busy copy and stays there,
// and everything about it (its runs, history, helpers) goes to the copy that holds it.
//
// The first copy is the address the agent was connected with. It alone has the scheduled jobs, and
// it holds every conversation made before there were copies. With no other copy, every call goes
// straight to it.
import { isUnreachable } from '../shared.js';

export const COPIES_SCHEMA = `
CREATE TABLE IF NOT EXISTS agent_copy_sessions (
  session_id TEXT NOT NULL,
  copy TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, copy)
);
CREATE TABLE IF NOT EXISTS agent_copy_runs (
  run_id TEXT PRIMARY KEY,
  copy TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
`;
const RUNS_KEPT_MS = 30 * 86_400_000;
// A conversation just placed on a copy counts towards its load this long: the copy does not report
// it as working until its first run has started.
export const PLACED_MS = 45_000;

const trim = (u) => String(u || '').trim().replace(/\/+$/, '');
// The addresses typed in one box, by space, comma or line; the first copy's own address is left out.
export function copyAddresses(text, first = '') {
  const out = [];
  for (const u of String(text || '').split(/[\s,]+/).map(trim)) if (u && u !== trim(first) && !out.includes(u)) out.push(u);
  return out;
}

// make(address, key): a Hermes client (client.js). db: where each conversation's copy is kept.
export function createCopies({ url, key, copies = '', make, db = null, log = console, now = Date.now }) {
  const first = make(url, key);
  let firstUrl = trim(url);
  const others = new Map(); // address -> client
  const placed = []; // { copy, at }: conversations placed in the last moments
  const sessions = new Map(); // session id -> address ('' = the first copy)
  const runs = new Map();
  if (db) db.exec(COPIES_SCHEMA);

  function setCopies(text, k) {
    const want = db ? copyAddresses(text, firstUrl) : [];
    for (const u of [...others.keys()]) if (!want.includes(u)) others.delete(u);
    for (const u of want) {
      if (others.has(u)) others.get(u).configure({ url: u, key: k });
      else others.set(u, make(u, k));
    }
    sessions.clear();
    runs.clear();
  }
  setCopies(copies, key);

  const clientOf = (copy) => (copy && others.get(copy)) || first;
  const all = () => [['', first], ...others];
  // null: not written down (made before there were copies, or on a copy since taken away): the first has it.
  function lookup(cache, sql, id) {
    if (!others.size) return null;
    const k = String(id);
    if (cache.has(k)) return cache.get(k);
    const copy = db.prepare(sql).all(k).map((r) => r.copy).find((c) => c === '' || others.has(c)) ?? null;
    cache.set(k, copy);
    if (cache.size > 5000) cache.delete(cache.keys().next().value);
    return copy;
  }
  const copyOf = (sid) => lookup(sessions, 'SELECT copy FROM agent_copy_sessions WHERE session_id = ? ORDER BY created_at DESC', sid);
  const copyOfRun = (rid) => lookup(runs, 'SELECT copy FROM agent_copy_runs WHERE run_id = ?', rid);
  function hold(sid, copy) {
    if (!others.size || copyOf(sid) === copy) return;
    db.prepare('INSERT OR REPLACE INTO agent_copy_sessions (session_id, copy, created_at) VALUES (?, ?, ?)').run(String(sid), copy, now());
    sessions.set(String(sid), copy);
  }
  const bySession = (name) => (sid, ...rest) => clientOf(copyOf(sid))[name](sid, ...rest);
  const byRun = (name) => (rid, ...rest) => clientOf(copyOfRun(rid))[name](rid, ...rest);

  // The copy with the least going on, from what each says it is working on now (every run, helper
  // and scheduled job in it). One that is not answering, or is shutting down, gets nothing new.
  // When they are level an added copy goes before the first, which has the scheduled jobs and chats.
  async function leastBusy() {
    if (!others.size) return '';
    const t = now();
    while (placed.length && t - placed[0].at > PLACED_MS) placed.shift();
    const loads = await Promise.all(all().map(async ([copy, c]) => {
      try {
        const l = await c.load();
        return l.taking ? { copy, n: l.active } : null;
      } catch {
        return null;
      }
    }));
    let best = null;
    for (const l of loads) {
      if (!l) continue;
      const n = l.n + placed.filter((p) => p.copy === l.copy).length;
      if (!best || n < best.n || (n === best.n && best.copy === '')) best = { copy: l.copy, n };
    }
    const copy = best ? best.copy : '';
    placed.push({ copy, at: now() });
    return copy;
  }

  return {
    ...first,
    configure(cfg) {
      first.configure(cfg);
      if (cfg.url) firstUrl = trim(cfg.url);
      setCopies(cfg.copies, cfg.key);
    },
    async createSession(title, opts = {}) {
      // Asked again for a conversation already made (a restart, a timeout): the copy that has it.
      const known = opts?.id ? copyOf(opts.id) : null;
      const copy = known ?? (await leastBusy());
      // Written down before it is made: if the app stops in between, the next try goes to the same copy.
      if (opts?.id) hold(opts.id, copy);
      const sid = await clientOf(copy).createSession(title, opts);
      hold(sid, copy);
      return sid;
    },
    async startRun(opts) {
      const copy = copyOf(opts.sessionId);
      const runId = await clientOf(copy).startRun(opts);
      if (copy && runId != null) {
        db.prepare('INSERT OR IGNORE INTO agent_copy_runs (run_id, copy, created_at) VALUES (?, ?, ?)').run(String(runId), copy, now());
        db.prepare('DELETE FROM agent_copy_runs WHERE created_at < ?').run(now() - RUNS_KEPT_MS);
        runs.set(String(runId), copy);
      }
      return runId;
    },
    getRun: byRun('getRun'),
    stopRun: byRun('stopRun'),
    steerRun: byRun('steerRun'),
    resolveUnknownRun: byRun('resolveUnknownRun'),
    streamRun(runId, onEvent, signal, afterSeq) {
      const copy = copyOfRun(runId);
      return clientOf(copy).streamRun(runId, copy ? (ev) => {
        const child = ev?.child_session_id || (ev?.event?.startsWith?.('subagent.') ? ev.session_id : null);
        if (child) hold(child, copy);
        return onEvent(ev);
      } : onEvent, signal, afterSeq);
    },
    messages: bySession('messages'),
    recentMessages: bySession('recentMessages'),
    lastMessage: bySession('lastMessage'),
    viewStart: bySession('viewStart'),
    session: bySession('session'),
    renameSession: bySession('renameSession'),
    deleteSession: bySession('deleteSession'),
    // A copy of a conversation is made beside it: no copy can read another's.
    async forkSession(sourceId, opts = {}) {
      const copy = copyOf(sourceId) || '';
      const sid = await clientOf(copy).forkSession(sourceId, opts);
      hold(sid || opts.id, copy);
      return sid;
    },
    // The process a run went to; with no run, the first copy's.
    gatewayPid: (runId = null) => clientOf(runId == null ? '' : copyOfRun(runId)).gatewayPid(),
    // One copy that is down is asked again next time; with none answering, the caller hears why.
    async children() {
      const failed = [];
      const lists = await Promise.all(all().map(async ([copy, c]) => {
        try {
          const list = await c.children();
          if (copy) for (const s of list) hold(s.id, copy);
          return list;
        } catch (e) {
          failed.push(e);
          if (others.size && !isUnreachable(e)) log.error?.(`helpers of ${copy ? `the copy at ${copy}` : 'the first copy'}: ${e.message}`);
          return [];
        }
      }));
      if (failed.length === lists.length) throw failed[0];
      return lists.flat();
    },
    runEnded() {
      for (const [, c] of all()) c.runEnded();
    },
    // Which copy has a conversation ('' = the first): one that can't be reached holds up only its own.
    placeOf: (sid) => copyOf(sid) || '',
    // How many copies there are, the first included.
    copyCount: () => 1 + others.size,
  };
}

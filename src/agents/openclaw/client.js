import crypto from 'node:crypto';
import { createOutage, createRunGate, isUnreachable } from '../shared.js';
import { trimSlashes } from '../../slashes.js';

// The OpenClaw Gateway's client: what the OpenClaw adapter (./index.js) is made from. It speaks the
// Gateway's own WebSocket protocol (https://docs.openclaw.ai/gateway/protocol), the documented way
// for an outside app to start agent runs, follow their events, stop them and read a conversation.
// Everything that knows OpenClaw's methods, events and message records lives here.

const PROTOCOL = 4;
const SCOPES = ['operator.read', 'operator.write', 'operator.admin'];
const CLIENT = { id: 'gateway-client', mode: 'backend', platform: 'linux' };
// How long a run's events are kept after it ends (a page opened just after still sees them).
const KEEP_ENDED_MS = 10 * 60_000;
const MAX_EVENTS = 5000;

// OpenClaw names a session by key; one made with our id is kept as "agent:<agent>:<id>". Either
// form is accepted wherever a key is asked for, so the app's id is used as is.
const bareKey = (k) => String(k || '').replace(/^agent:[^:]+:/, '');

// A run's id is the idempotency key it was started with (OpenClaw uses it as the run id). The
// adapter starts every run with "<session id>~<key>", so the session a run belongs to can be read
// back from its id alone, after an app restart too.
export const runSession = (runId) => {
  const s = String(runId || '');
  const i = s.lastIndexOf('~');
  return i > 0 ? s.slice(0, i) : null;
};

// The Ed25519 device identity the Gateway asks every client to sign its challenge with. It is made
// from the Gateway token, so it stays the same across restarts (a Gateway on another machine
// approves it once with `openclaw devices approve`) and changes when the token does. Nothing is
// stored.
export function deviceIdentity(token) {
  const seed = crypto.createHash('sha256').update(`techteamup-openclaw-device\u0000${token}`).digest();
  const der = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const privateKey = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
  const raw = crypto.createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).subarray(-32);
  return { id: crypto.createHash('sha256').update(raw).digest('hex'), publicKey: raw.toString('base64url'), privateKey };
}

// The signed proof for a connect (the Gateway's v3 device payload).
export function signConnect({ identity, token, nonce, ts, role = 'operator', scopes = SCOPES, client = CLIENT }) {
  const payload = ['v3', identity.id, client.id, client.mode, role, scopes.join(','), String(ts), token || '', nonce, client.platform.toLowerCase(), ''].join('|');
  return crypto.sign(null, Buffer.from(payload), identity.privateKey).toString('base64url');
}

const text = (content) => {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return content == null ? '' : String(content);
  return content.filter((p) => p && (p.type === 'text' || p.type === 'input_text' || p.type === 'output_text')).map((p) => p.text || '').join('');
};
const resultText = (content) => (typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => (p?.type === 'text' ? p.text : p?.type === 'tool_reference' ? p.tool_name : p?.type ? `[${p.type}]` : '')).filter(Boolean).join('\n') : JSON.stringify(content ?? ''));
const args = (a) => (typeof a === 'string' ? a : JSON.stringify(a ?? {}));
const seconds = (ms) => (Number.isFinite(ms) ? ms / 1000 : undefined);
// MCP tools reach a Claude CLI turn as mcp__<server>__<tool>, and an OpenClaw-native turn as
// <server>__<tool>: the step reads better with the tool's own name.
export const toolName = (name) => String(name || '').replace(/^mcp__openclaw__/, '');

// One OpenClaw conversation (chat.history rows, oldest first) as chat-completions messages: the
// owner's words, the agent's words with its tool calls, and each call's result as a tool message.
// OpenClaw keeps a call and its result in one assistant row (Claude CLI turns) or the result in its
// own toolResult row (OpenClaw's own runtime); both come out the same.
export function toChatMessages(rows) {
  const out = [];
  for (const m of rows || []) {
    if (!m || m.display === false) continue;
    const ts = seconds(m.timestamp);
    const id = m.__openclaw?.id;
    if (m.role === 'user') {
      const t = text(m.content);
      if (t) out.push({ role: 'user', content: t, timestamp: ts, ...(id ? { id } : {}) });
      continue;
    }
    if (m.role === 'toolResult' || m.role === 'tool') {
      out.push({ role: 'tool', tool_call_id: m.toolCallId || m.tool_call_id, tool_name: toolName(m.toolName || m.tool_name), content: resultText(m.content), timestamp: ts });
      continue;
    }
    if (m.role !== 'assistant') continue;
    const parts = Array.isArray(m.content) ? m.content : [{ type: 'text', text: String(m.content ?? '') }];
    const calls = parts.filter((p) => p?.type === 'toolcall' || p?.type === 'toolCall' || p?.type === 'tool_use');
    const results = parts.filter((p) => p?.type === 'tool_result');
    const said = text(parts);
    if (!said && !calls.length && !results.length) continue;
    const msg = { role: 'assistant', content: said, timestamp: ts, ...(id ? { id } : {}) };
    if (calls.length) msg.tool_calls = calls.map((c) => ({ id: c.id, type: 'function', function: { name: toolName(c.name), arguments: args(c.arguments ?? c.input) } }));
    out.push(msg);
    for (const r of results) out.push({ role: 'tool', tool_call_id: r.tool_use_id, tool_name: toolName(r.name), content: resultText(r.content), timestamp: ts });
  }
  return out;
}

// A short line of what a tool was given, for the step while it runs.
export function preview(a) {
  if (a == null) return '';
  if (typeof a === 'string') return a.slice(0, 200);
  const first = a.command || a.url || a.path || a.query || a.title || a.ref || Object.values(a).find((v) => typeof v === 'string');
  return String(first || JSON.stringify(a)).slice(0, 200);
}

// The Gateway's error frame as a thrown error, marked the way the app reads errors
// (../shared.js): unreachable, full, gone.
export function rpcError(method, e) {
  const code = e?.code || 'ERROR';
  const err = new Error(`OpenClaw ${method} -> ${code}: ${e?.message || 'failed'}`.slice(0, 400));
  err.code = code;
  err.details = e?.details;
  if (code === 'UNAVAILABLE') {
    err.status = 503;
    err.unreachable = true;
  }
  if (code === 'RATE_LIMITED' || code === 'BUSY') err.status = 429;
  if (code === 'UNAUTHORIZED' || code === 'NOT_PAIRED' || code === 'FORBIDDEN') err.status = 401;
  if (code === 'NOT_FOUND' || /session (?:not found|.*not found)|unknown session|no session/i.test(e?.message || '')) {
    err.status = 404;
    err.gone = true;
  }
  return err;
}

// url: the Gateway's address (ws:// or wss://; http(s):// is taken to mean the same place).
// key: the Gateway token (gateway.auth.token) or password. agentId: which OpenClaw agent works
// the runs (its default agent when unset). WebSocketImpl, now and the timings are for tests.
export function createOpenClaw({ url, key, agentId = null, WebSocketImpl = globalThis.WebSocket, log = console, outageGraceMs = 60_000, requestTimeoutMs = 60_000, connectTimeoutMs = 30_000, busyBaseMs = 2000, busyMaxMs = 15_000, busyTickMs = 250, historyPage = 200, maxHistoryPages = 200 } = {}) {
  let base = '';
  let token = '';
  let identity = null;
  const setAddress = (u) => {
    base = trimSlashes(u || '').replace(/^http(s?):\/\//i, 'ws$1://');
  };
  const setKey = (k) => {
    token = String(k || '').trim();
    identity = token ? deviceIdentity(token) : null;
  };
  setAddress(url);
  setKey(key);
  const outage = createOutage({ name: 'OpenClaw', log, graceMs: outageGraceMs });
  const gate = createRunGate({ baseMs: busyBaseMs, maxMs: busyMaxMs, tickMs: busyTickMs });

  let ws = null;
  let ready = null; // promise of the hello once connecting
  let seq = 0;
  const pending = new Map();
  // Runs this app started or followed: id -> { session, events, ended, status, output, error, listeners, at }.
  const runs = new Map();

  const unreachable = (msg, cause) => Object.assign(new Error(msg, cause ? { cause } : undefined), { unreachable: true });
  const notConnected = () => Object.assign(new Error('No agent connected yet: connect it in Admin settings > Agents.'), { unreachable: true, notConnected: true });

  function drop(reason) {
    const sock = ws;
    ws = null;
    ready = null;
    for (const [, p] of pending) p.reject(unreachable(`OpenClaw connection closed (${reason})`));
    pending.clear();
    try {
      sock?.close();
    } catch {
      // already closed
    }
    // Runs being followed: their stream ends and the app reopens it, which reads where they got to.
    for (const r of runs.values()) if (!r.ended) for (const l of [...r.listeners]) l.closed?.(reason);
  }

  function onFrame(f) {
    if (f.type === 'res') {
      const p = pending.get(f.id);
      // The agent method answers twice (accepted, then done); the first answer is the one waited on.
      if (!p) return;
      pending.delete(f.id);
      clearTimeout(p.timer);
      if (f.ok) p.resolve(f.payload);
      else p.reject(rpcError(p.method, f.error));
      return;
    }
    if (f.type === 'event' && f.event === 'agent') onAgentEvent(f.payload || {});
  }

  function connect() {
    if (ready) return ready;
    if (!base || !token) return Promise.reject(notConnected());
    const started = Date.now();
    ready = new Promise((resolve, reject) => {
      let sock;
      try {
        sock = new WebSocketImpl(base);
      } catch (e) {
        reject(unreachable(`OpenClaw ${base} could not be reached: ${e.message}`, e));
        return;
      }
      ws = sock;
      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (err.unreachable) outage.down(err, started);
        if (ws === sock) drop(err.message);
        reject(err);
      };
      const timer = setTimeout(() => fail(unreachable(`OpenClaw ${base} did not finish connecting within ${Math.round(connectTimeoutMs / 1000)}s`)), connectTimeoutMs);
      sock.onerror = (e) => fail(unreachable(`OpenClaw ${base} could not be reached${e?.message ? `: ${e.message}` : ''}`));
      sock.onclose = (e) => {
        if (!settled) fail(unreachable(`OpenClaw closed the connection${e?.reason ? ` (${e.reason})` : ''}`));
        else if (ws === sock) drop(`closed${e?.code ? ` ${e.code}` : ''}`);
      };
      sock.onmessage = (m) => {
        let f;
        try {
          f = JSON.parse(typeof m.data === 'string' ? m.data : Buffer.from(m.data).toString('utf8'));
        } catch {
          return;
        }
        if (f.type === 'event' && f.event === 'connect.challenge' && !settled) {
          const { nonce, ts } = f.payload || {};
          const params = {
            minProtocol: PROTOCOL,
            maxProtocol: PROTOCOL,
            client: { id: CLIENT.id, version: '1.0.0', platform: CLIENT.platform, mode: CLIENT.mode, displayName: 'TechTeamUp' },
            role: 'operator',
            scopes: SCOPES,
            caps: ['tool-events'],
            auth: { token },
            userAgent: 'techteamup',
            device: { id: identity.id, publicKey: identity.publicKey, signature: signConnect({ identity, token, nonce, ts }), signedAt: ts, nonce },
          };
          send('connect', params, connectTimeoutMs, sock).then(
            (h) => {
              settled = true;
              clearTimeout(timer);
              outage.up();
              resolve(h);
            },
            (e) => {
              // A refused connect (wrong token, not approved) is an answer, not an outage.
              const err = e.unreachable ? e : Object.assign(e, { refused: true });
              if (!e.unreachable) {
                settled = true;
                clearTimeout(timer);
                if (ws === sock) drop('refused');
                reject(err);
              } else fail(err);
            },
          );
          return;
        }
        onFrame(f);
      };
    });
    ready.catch(() => {});
    return ready;
  }

  function send(method, params, timeoutMs = requestTimeoutMs, sock = ws) {
    return new Promise((resolve, reject) => {
      if (!sock || sock.readyState !== 1) {
        reject(unreachable('OpenClaw connection is not open'));
        return;
      }
      const id = String(++seq);
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(unreachable(`OpenClaw ${method} got no answer within ${Math.round(timeoutMs / 1000)}s`), { name: 'TimeoutError' }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      try {
        sock.send(JSON.stringify({ type: 'req', id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(unreachable(`OpenClaw ${method} could not be sent: ${e.message}`, e));
      }
    });
  }

  async function call(method, params = {}, timeoutMs) {
    const started = Date.now();
    try {
      await connect();
      const r = await send(method, params, timeoutMs);
      outage.up();
      return r;
    } catch (e) {
      if (isUnreachable(e) && !e.notConnected) outage.down(e, started);
      throw e;
    }
  }

  // ---- runs and their events ----
  function runRecord(id, session = runSession(id)) {
    let r = runs.get(id);
    if (!r) {
      r = { id, session, events: [], ended: false, status: 'queued', output: null, error: null, listeners: new Set(), at: Date.now() };
      runs.set(id, r);
    }
    return r;
  }
  function prune() {
    const now = Date.now();
    for (const [id, r] of runs) if (r.ended && !r.listeners.size && now - r.at > KEEP_ENDED_MS) runs.delete(id);
  }
  function emit(r, ev) {
    if (r.events.length >= MAX_EVENTS) r.events.shift();
    r.events.push(ev);
    for (const l of [...r.listeners]) l.event(ev);
  }
  function end(r, status, { output = null, error = null, seq: s, ts } = {}) {
    if (r.ended) return;
    r.ended = true;
    r.status = status;
    r.output = output;
    r.error = error;
    r.at = Date.now();
    emit(r, { event: `run.${status}`, ...(output ? { output } : {}), ...(error ? { error } : {}), seq: s ?? (r.events.at(-1)?.seq ?? 0) + 1, timestamp: seconds(ts ?? Date.now()) });
    prune();
  }
  // OpenClaw's agent event stream -> the app's run events (https://techteamup.com/docs/agent-adapters/#events).
  function onAgentEvent(p) {
    const id = p.runId;
    if (!id) return;
    const known = runs.get(id);
    // Only our runs (and runs we were asked to follow) are kept.
    if (!known && !runSession(id)) return;
    const r = known || runRecord(id);
    if (r.ended) return;
    const d = p.data || {};
    const s = Number.isFinite(p.seq) ? p.seq : undefined;
    const timestamp = seconds(p.ts);
    if (r.status === 'queued') r.status = 'running';
    if (p.stream === 'tool') {
      if (d.phase === 'start') emit(r, { event: 'tool.started', tool: toolName(d.name), preview: preview(d.args), tool_call_id: d.toolCallId, seq: s, timestamp });
      else if (d.phase === 'result') emit(r, { event: 'tool.completed', tool: toolName(d.name), tool_call_id: d.toolCallId, error: d.isError || undefined, seq: s, timestamp });
      return;
    }
    if (p.stream === 'assistant' && typeof d.delta === 'string' && d.delta) {
      emit(r, { event: 'message.delta', delta: d.delta, seq: s, timestamp });
      return;
    }
    if (p.stream === 'lifecycle') {
      if (d.phase === 'end') {
        const out = d.terminalReply?.text || null;
        if (d.aborted) end(r, 'cancelled', { output: out, seq: s, ts: p.ts });
        else end(r, 'completed', { output: out, seq: s, ts: p.ts });
      } else if (d.phase === 'error') end(r, d.aborted ? 'cancelled' : 'failed', { error: String(d.error || d.message || 'the run failed').slice(0, 500), seq: s, ts: p.ts });
    }
  }

  // agent.wait's answer -> a run status.
  function waitStatus(w) {
    if (!w) return null;
    if (w.status === 'ok') return { status: 'completed', output: w.terminalReply?.text || null };
    if (w.status === 'error') {
      const stopped = ['aborted', 'superseded', 'rpc', 'user'].includes(w.stopReason) || /abort|cancel/i.test(String(w.error || ''));
      return stopped ? { status: 'cancelled', error: w.error || null } : { status: 'failed', error: String(w.error || 'the run failed').slice(0, 500) };
    }
    if (w.status === 'pending') return { status: 'queued' };
    return null;
  }

  async function activeIn(session) {
    if (!session) return null;
    try {
      const d = await call('sessions.describe', { key: session, ...(agentId ? { agentId } : {}) });
      return d?.session || null;
    } catch (e) {
      if (e.gone) return { gone: true };
      throw e;
    }
  }

  const api = {
    outage,
    gate,
    // New address and token from Admin settings > Agents: the next call reconnects with them.
    configure({ url: u, key: k } = {}) {
      const before = `${base}\u0000${token}`;
      if (u) setAddress(u);
      if (k) setKey(k);
      if (`${base}\u0000${token}` !== before) drop('settings changed');
    },
    // A live check for the Agents page: the Gateway answers and accepts the token.
    async check() {
      const h = await connect();
      const health = await call('health', {}, 15_000);
      return { version: h?.server?.version || null, agents: (health?.agents || []).map((a) => a.agentId), defaultAgent: health?.defaultAgentId || null };
    },
    // The Gateway's boot id: a new one means it restarted in between.
    async instanceId() {
      const h = await connect();
      return h?.server?.bootId || h?.server?.connId || null;
    },
    async createSession(title, { id = null } = {}) {
      const key = id || `ttu-${crypto.randomUUID()}`;
      // Creating an existing key returns that session, never a second one.
      await call('sessions.create', { key, ...(agentId ? { agentId } : {}) });
      if (title) await call('sessions.patch', { key, label: String(title).slice(0, 200) }).catch(() => {});
      return key;
    },
    async renameSession(id, title) {
      try {
        return await call('sessions.patch', { key: id, label: String(title).slice(0, 200), ...(agentId ? { agentId } : {}) });
      } catch (e) {
        // OpenClaw keeps each label unique: a second task with the same title gets its reference kept.
        if (/label already in use/i.test(e.message)) return call('sessions.patch', { key: id, label: `${String(title).slice(0, 180)} (${bareKey(id).slice(-8)})` });
        throw e;
      }
    },
    async deleteSession(id) {
      return call('sessions.delete', { key: id, deleteTranscript: true, ...(agentId ? { agentId } : {}) });
    },
    async forkSession(sourceId, { id, title } = {}) {
      const key = id || `ttu-${crypto.randomUUID()}`;
      await call('sessions.create', { key, fork: true, parentSessionKey: sourceId, ...(agentId ? { agentId } : {}) });
      if (title) await call('sessions.patch', { key, label: String(title).slice(0, 200) }).catch(() => {});
      return key;
    },
    // When the conversation started, and when it was last active.
    async session(id) {
      const s = await activeIn(id);
      if (!s || s.gone) throw Object.assign(new Error(`OpenClaw session ${id} not found`), { status: 404, gone: true });
      return { id: bareKey(s.key || id), title: s.label || s.displayName || null, started_at: seconds(s.createdAt), last_active: seconds(s.updatedAt), ended_at: s.archived ? seconds(s.updatedAt) : null, model: s.model || null, active: !!s.hasActiveRun };
    },
    // One turn: OpenClaw's agent method, with TechTeamUp's rules for the run as extra system prompt
    // (they reach the model as system instructions, not as the owner's words). The run id is the
    // idempotency key, so a start retried with the same key never starts a second run.
    async startRun({ input, sessionId, instructions, idempotencyKey = null, priority = 'work', signal = null, onWait = null, onSend = null, author = null, urgent = null }) {
      const runId = `${sessionId}~${idempotencyKey || crypto.randomUUID()}`;
      const message = typeof input === 'string' ? input : text(input) || JSON.stringify(input);
      const attachments = Array.isArray(input) ? input.filter((p) => p?.type === 'image_url' && p.image_url?.url?.startsWith('data:')).map((p) => {
        const m = p.image_url.url.match(/^data:([^;]+);base64,(.*)$/);
        return m ? { type: 'image', mimeType: m[1], content: m[2] } : null;
      }).filter(Boolean) : [];
      const params = {
        message: message || '(no words)',
        sessionKey: sessionId,
        ...(agentId ? { agentId } : {}),
        ...(instructions ? { extraSystemPrompt: instructions } : {}),
        ...(attachments.length ? { attachments } : {}),
        deliver: false,
        idempotencyKey: runId,
      };
      void author;
      const r = runRecord(runId, sessionId);
      r.listeners.size || (r.at = Date.now());
      let told = false;
      const post = async () => {
        onSend?.(true);
        try {
          const d = await call('agent', params);
          return d;
        } catch (e) {
          if (!isUnreachable(e) || e.code === 'ECONNREFUSED' || e.notConnected) onSend?.(false);
          throw e;
        }
      };
      await gate.run(priority, post, { signal, urgent, onWait: (why) => { if (!told) { told = true; onWait?.(why); } } });
      if (r.status === 'queued') r.status = 'running';
      return runId;
    },
    runEnded() {
      gate.freed();
    },
    async getRun(runId) {
      const r = runs.get(runId);
      if (r?.ended) return { status: r.status, ...(r.output ? { output: r.output } : {}), ...(r.error ? { error: r.error } : {}) };
      const w = waitStatus(await call('agent.wait', { runId, timeoutMs: 0 }, 15_000).catch((e) => {
        if (isUnreachable(e)) throw e;
        return null;
      }));
      if (w && w.status !== 'queued') {
        if (r) end(r, w.status, w);
        return w;
      }
      // Still going, or lost: the session says which runs it is working on.
      const s = await activeIn(r?.session || runSession(runId));
      if (s?.gone) return { status: 'failed', error: 'OpenClaw no longer has this conversation' };
      if (w?.status === 'queued') return { status: 'queued' };
      if (s && (s.activeRunIds || []).includes(runId)) return { status: 'running' };
      if (s && s.hasActiveRun && !Array.isArray(s.activeRunIds)) return { status: 'running' };
      // Not active and no ending recorded: a run we only just started is still getting going;
      // otherwise OpenClaw lost it (a restart mid-turn).
      if (r && Date.now() - r.at < 30_000) return { status: r.status === 'queued' ? 'queued' : 'running' };
      // A run stopped a moment ago has its ending recorded a moment later: wait for it briefly.
      const late = waitStatus(await call('agent.wait', { runId, timeoutMs: 3000 }, 15_000).catch(() => null));
      if (late && late.status !== 'queued') return late;
      return { status: 'unknown' };
    },
    // The run's events, oldest first, after afterSeq. Resolves when the run ends or the connection
    // drops (the app opens it again and carries on from the last seq it had).
    async streamRun(runId, onEvent, signal, afterSeq = -1) {
      await connect();
      const r = runRecord(runId);
      let last = afterSeq;
      const give = (ev) => {
        if (ev.seq != null && ev.seq <= last) return;
        if (ev.seq != null) last = ev.seq;
        try {
          onEvent(ev);
        } catch {
          // the caller's handler is its own business
        }
      };
      // A run this app did not see from its start (an app restart): what came before is in the
      // stored conversation, which the page shows.
      if (!r.events.length && afterSeq < 0 && !r.ended && Date.now() - r.at > 5000) give({ event: 'replay.truncated' });
      for (const ev of r.events) give(ev);
      if (r.ended) return;
      // Ended while nobody was listening, or before we connected: ask once.
      if (!r.events.length) {
        const st = await api.getRun(runId).catch(() => null);
        if (st && ['completed', 'failed', 'cancelled', 'interrupted'].includes(st.status)) {
          if (!r.ended) end(r, st.status, st);
          for (const ev of r.events) give(ev);
          return;
        }
        if (st?.status === 'unknown') {
          give({ event: 'run.interrupted', error: 'OpenClaw lost this run (it may have restarted)', seq: last + 1, timestamp: Date.now() / 1000 });
          return;
        }
      }
      await new Promise((resolve) => {
        const l = {
          event: (ev) => {
            give(ev);
            if (ev.event?.startsWith('run.')) finish();
          },
          closed: () => finish(),
        };
        const finish = () => {
          r.listeners.delete(l);
          signal?.removeEventListener?.('abort', finish);
          resolve();
        };
        r.listeners.add(l);
        if (signal?.aborted) finish();
        signal?.addEventListener?.('abort', finish, { once: true });
      });
    },
    // Stops the run. Safe on a run that has already ended: one that has is left alone (asking
    // OpenClaw to abort a run in its last moments marks a finished reply as stopped).
    async stopRun(runId) {
      const r = runs.get(runId);
      const session = r?.session || runSession(runId);
      if (!session || r?.ended) return { ok: true, status: 'no-active-run' };
      const w = waitStatus(await call('agent.wait', { runId, timeoutMs: 0 }, 15_000).catch(() => null));
      if (w && w.status !== 'queued') return { ok: true, status: 'no-active-run' };
      return call('chat.abort', { sessionKey: session, runId, userInitiated: true, ...(agentId ? { agentId } : {}) });
    },
    // Mid-turn words: OpenClaw's steer queue mode hands them to the going run after its current
    // step. Refused (409) when the run is no longer going, so the app sends them as the next turn
    // instead (a steer to an idle session would otherwise start a turn of its own).
    async steerRun(runId, words) {
      const session = runs.get(runId)?.session || runSession(runId);
      const r = runs.get(runId);
      const notGoing = () => Object.assign(new Error('OpenClaw run is no longer taking input'), { status: 409 });
      if (!session || r?.ended) throw notGoing();
      // OpenClaw lists the session's going runs (activeRunIds) or only says one is going.
      const s = await activeIn(session);
      const going = s && !s.gone && (Array.isArray(s.activeRunIds) && s.activeRunIds.length ? s.activeRunIds.includes(runId) : !!s.hasActiveRun);
      if (!going) throw notGoing();
      return call('chat.send', { sessionKey: session, message: String(words), queueMode: 'steer', deliver: false, idempotencyKey: `${runId}~steer-${crypto.randomUUID()}`, ...(agentId ? { agentId } : {}) });
    },
    // The whole conversation, oldest first (chat.history pages, read back to the start).
    async messages(sessionId) {
      let rows = [];
      let cursor = null;
      for (let pages = 0; ; pages++) {
        if (pages >= maxHistoryPages) throw new Error(`OpenClaw session ${sessionId} history is too long to read (over ${maxHistoryPages} pages).`);
        let d;
        try {
          d = await call('chat.history', { sessionKey: sessionId, limit: historyPage, toolResultMaxChars: 20_000, ...(cursor ? { cursor } : {}), ...(agentId ? { agentId } : {}) });
        } catch (e) {
          if (e.gone) throw e;
          throw e;
        }
        rows = (d.messages || []).concat(rows);
        if (!d.hasMore || !d.olderCursor) break;
        cursor = d.olderCursor;
      }
      return toChatMessages(rows);
    },
    // One-off completion for step labels: a turn in a throwaway session with only these
    // instructions, deleted afterwards. Background work: refused at once while owner work waits.
    async complete(system, user) {
      const key = `ttu-label-${crypto.randomUUID()}`;
      const runId = `${key}~label`;
      try {
        await gate.run('background', () => call('agent', { message: user, sessionKey: key, extraSystemPrompt: system, promptMode: 'minimal', deliver: false, idempotencyKey: runId, ...(agentId ? { agentId } : {}) }));
        const w = await call('agent.wait', { runId, timeoutMs: 240_000 }, 250_000);
        if (w?.status !== 'ok') throw Object.assign(new Error(`label model unavailable: ${w?.error || w?.status || 'no answer'}`), { modelUnavailable: true });
        return w.terminalReply?.text || '';
      } finally {
        call('sessions.delete', { key, deleteTranscript: true }).catch(() => {});
        runs.delete(runId);
      }
    },
    // TechTeamUp's MCP server added to OpenClaw's own MCP servers (config.patch), so its tools reach
    // every turn and the owner never pastes a join instruction. A changed address or key replaces it.
    async joinWorkspace({ url: mcpUrl, name = 'techteamup', token: mcpToken }) {
      const want = { url: mcpUrl, transport: 'streamable-http', enabled: true, headers: { Authorization: `Bearer ${mcpToken}` } };
      const cfg = await call('config.get', {});
      const have = cfg?.config?.mcp?.servers?.[name];
      // The token comes back redacted, so a server with the same address is replaced only when asked.
      const patch = { mcp: { servers: { [name]: want } } };
      await call('config.patch', { raw: JSON.stringify(patch), baseHash: cfg?.hash, note: 'TechTeamUp workspace tools', response: 'summary' }, 120_000);
      return { replaced: !!have };
    },
    close() {
      drop('closed by the app');
    },
  };
  return api;
}

import crypto from 'node:crypto';
import { readCapped } from '../../outbound.js';
import { RETRY_MAX_MS, UNREACHABLE_STATUS, abortableSleep, causeOf, createOutage, createRunGate, isUnreachable } from '../shared.js';
import { dropEndSlashes } from '../../slashes.js';

// The OpenCode server's client (`opencode serve`, https://opencode.ai/docs/server/): what the
// OpenCode adapter (./index.js) is made from. Everything that knows OpenCode's routes, its session
// and message records and its event stream lives here. Plain fetch against the documented HTTP API,
// so nothing new is installed in the app.
//
// How TechTeamUp's ideas map onto OpenCode's:
// - A task's conversation is an OpenCode session. OpenCode picks its own session ids (ses_...), so
//   the app's id (ttu-task-<uuid>) is kept in the session's own metadata (metadata.ttu_id) and found
//   again by listing sessions: nothing extra is stored in the app, and the link survives either side
//   restarting.
// - A run is one prompt in a session. OpenCode has no run records, so a run id is the session's id
//   plus a tag (`ses_x.r<tag>`) that rides on the prompt's text part (metadata.ttu_run). The run's
//   state is read back from the session: busy or idle, and how its last reply ended.
// - The run's rules (instructions) go as the prompt's `system`, so they reach the model as system
//   instructions for that turn and never show as the owner's words.
// - Send now (steer): a prompt sent while a session is busy is taken by the running turn after its
//   current step (tested on OpenCode 1.19.6), tagged metadata.ttu_steer so it belongs to that run.

export const MCP_NAME = 'techteamup';
const SECONDS = (ms) => (Number.isFinite(ms) ? ms / 1000 : undefined);
// A prompt the server took but has not written yet: it counts as running this long, then as lost.
const TAKE_MS = 30_000;
const textOf = (parts) => parts.filter((p) => p.type === 'text' && !p.synthetic && !p.ignored && p.text).map((p) => p.text).join('\n\n');
const errText = (e) => (e ? String(e.data?.message || e.message || e.name || 'error').slice(0, 500) : '');
export const ABORTED = 'MessageAbortedError';
// OpenCode names an MCP server's tools <server>_<tool>. TechTeamUp's own come back in the usual
// MCP form (mcp__techteamup__task_update), so the app words its steps and spots hand-overs as it
// does for every agent.
export const toolOf = (name) => String(name || 'tool').replace(new RegExp(`^${MCP_NAME}_`), `mcp__${MCP_NAME}__`);

// OpenCode's messages (each { info, parts }) as chat-completions messages, oldest first. A user
// message is its text; an assistant message is its words, and each tool call becomes an assistant
// message carrying tool_calls followed by a tool message with the result. Reasoning, step markers
// and snapshots are left out; a compaction summary is kept but hidden.
export function toChat(list) {
  const out = [];
  for (const { info, parts = [] } of list || []) {
    const at = SECONDS(info.time?.created);
    if (info.role === 'user') {
      const content = textOf(parts);
      const files = parts.filter((p) => p.type === 'file' && !p.synthetic);
      if (!content && !files.length) continue;
      out.push({ id: info.id, role: 'user', content: content || files.map((f) => `[${f.filename || f.mime || 'file'}]`).join(' '), timestamp: at });
      continue;
    }
    if (info.role !== 'assistant') continue;
    const hidden = info.summary ? { display_kind: 'hidden' } : {};
    let words = [];
    let wordsAt = at;
    let calls = [];
    const flushCalls = () => {
      if (!calls.length) return;
      out.push({ id: `${info.id}:${calls[0].part.id}`, role: 'assistant', content: words.join('\n\n'), tool_calls: calls.map(({ part }) => ({ id: part.callID, type: 'function', function: { name: toolOf(part.tool), arguments: JSON.stringify(part.state?.input ?? {}) } })), timestamp: wordsAt ?? SECONDS(calls[0].part.state?.time?.start) ?? at, ...hidden });
      for (const { part } of calls) {
        const s = part.state || {};
        if (s.status !== 'completed' && s.status !== 'error') continue;
        out.push({ id: part.id, role: 'tool', tool_call_id: part.callID, tool_name: toolOf(part.tool), content: s.status === 'error' ? `Error: ${s.error || 'the tool failed'}` : String(s.output ?? ''), timestamp: SECONDS(s.time?.end) ?? at, ...hidden });
      }
      words = [];
      wordsAt = undefined;
      calls = [];
    };
    for (const p of parts) {
      if (p.type === 'text' && !p.synthetic && !p.ignored && p.text) {
        flushCalls();
        if (!words.length) wordsAt = SECONDS(p.time?.start) ?? at;
        words.push(p.text);
      } else if (p.type === 'tool') calls.push({ part: p });
    }
    flushCalls();
    if (words.length) out.push({ id: info.id, role: 'assistant', content: words.join('\n\n'), timestamp: wordsAt ?? at, ...hidden });
    else if (info.error && info.error.name !== ABORTED) out.push({ id: info.id, role: 'assistant', content: `The turn failed: ${errText(info.error)}`, timestamp: at, ...hidden });
  }
  return out;
}

// The run's part of a session: its prompt (tagged ttu_run) and everything up to the next prompt
// that is not a Send now for it. null when the prompt is not in the session.
export function runSpan(list, tag) {
  const meta = (m) => (m.parts || []).find((p) => p.metadata && (p.metadata.ttu_run || p.metadata.ttu_steer))?.metadata || {};
  const start = (list || []).findIndex((m) => m.info.role === 'user' && meta(m).ttu_run === tag);
  if (start < 0) return null;
  let end = start + 1;
  while (end < list.length && !(list[end].info.role === 'user' && meta(list[end]).ttu_steer !== tag)) end++;
  return list.slice(start, end);
}

// A run's state from its part of the session and whether the session is busy now.
export function runState(span, busy, { startedAt = 0, now = Date.now() } = {}) {
  if (!span) return { status: now - startedAt < TAKE_MS ? 'running' : 'unknown', error: startedAt ? 'OpenCode has no record of the turn (it may have restarted before taking it)' : 'OpenCode has no record of this turn' };
  if (busy) return { status: 'running' };
  const replies = span.filter((m) => m.info.role === 'assistant');
  const last = replies.at(-1);
  const prompted = span.filter((m) => m.info.role === 'user').at(-1);
  if (!last || last.info.time?.created < prompted.info.time?.created) {
    // Taken but not started yet (the session reads idle for a moment), or cut off before a reply.
    const since = prompted.info.time?.created || startedAt;
    return now - since < TAKE_MS ? { status: 'running' } : { status: 'unknown', error: 'the turn was cut off before OpenCode answered (OpenCode may have restarted)' };
  }
  const output = textOf(last.parts || []);
  if (last.info.error) {
    if (last.info.error.name === ABORTED) return { status: 'cancelled', output };
    return { status: 'failed', error: errText(last.info.error), output };
  }
  if (!last.info.time?.completed || last.info.finish === 'tool-calls') return { status: 'unknown', error: 'the turn stopped before it finished (OpenCode may have restarted)', output };
  return { status: 'completed', output };
}

// Thin client for an OpenCode server.
// url: its address (http://127.0.0.1:4096); key: OPENCODE_SERVER_PASSWORD (HTTP basic auth, user
// `opencode` unless user is given); mcp(): where TechTeamUp's MCP server is and its key ({ url, token }),
// added to OpenCode through its API so the user never pastes a join instruction.
export function createOpenCode({ url, key, user = 'opencode', fetchImpl = fetch, log = console, outageGraceMs = 60_000, retryBaseMs = 2000, busyBaseMs = retryBaseMs, busyMaxMs = 15_000, busyTickMs = 250, maxAnswerBytes = 64 * 1024 * 1024, maxLineBytes = 8 * 1024 * 1024, idleCheckMs = 1000, now = Date.now }) {
  let base = dropEndSlashes(String(url || ''));
  const authOf = (k) => (k ? { Authorization: `Basic ${Buffer.from(`${user}:${k}`).toString('base64')}` } : {});
  let headers = authOf(key);
  const outage = createOutage({ name: 'OpenCode', log, graceMs: outageGraceMs });
  // OpenCode has no limit of its own on runs at once; the gate is there so the owner's and the
  // app's starts wait out OpenCode restarting, owner first.
  const gate = createRunGate({ baseMs: busyBaseMs, maxMs: busyMaxMs, tickMs: busyTickMs });
  // app id -> OpenCode session id, filled from sessions' metadata.
  const ids = new Map();
  const creating = new Map();
  // run id -> { at, instructions } for runs started by this process (Send now carries the rules).
  const started = new Map();
  // One start at a time per session: OpenCode hands a prompt sent while a session is busy to the
  // turn already running (that is how Send now works), so a new turn waits for the session to be idle.
  const lanes = new Map();
  let mcpGetter = null;
  let mcpAttached = '';
  let mcpWarned = '';

  async function call(method, path, body, timeoutMs = 60_000) {
    if (!base) throw Object.assign(new Error('No agent connected yet: connect it in Admin settings > Agents.'), { unreachable: true, notConnected: true });
    const at = now();
    let res;
    let text;
    try {
      res = await fetchImpl(base + path, {
        method,
        headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = (await readCapped(res, maxAnswerBytes)).toString('utf8');
    } catch (e) {
      const why = causeOf(e);
      const err = new Error(`OpenCode ${method} ${path} failed: ${e.message}${why ? ` (${why})` : ''}`, { cause: e });
      err.name = e.name;
      err.code = e.cause?.code || e.code;
      if (isUnreachable(e)) {
        err.unreachable = true;
        outage.down(err, at);
      }
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`OpenCode ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status;
      if (UNREACHABLE_STATUS.includes(res.status)) {
        err.unreachable = true;
        outage.down(err, at);
      } else outage.up();
      throw err;
    }
    outage.up();
    if (!text) return {};
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  const gone = (id) => Object.assign(new Error(`OpenCode has no conversation for ${id} (session_not_found)`), { status: 404, gone: true });
  const goneOn404 = (id) => (e) => {
    if (e.status === 404) throw gone(id);
    throw e;
  };

  // Every session's app id, read from the list OpenCode keeps (the newest first).
  async function scan() {
    const list = await call('GET', '/session?roots=true&limit=100000');
    for (const s of Array.isArray(list) ? list : []) {
      const appId = s.metadata?.ttu_id;
      if (appId && !ids.has(appId)) ids.set(appId, s.id);
    }
  }
  // OpenCode's id for a session: an OpenCode id as it is, an app id through its metadata. null when
  // OpenCode holds no such conversation.
  async function find(id) {
    const k = String(id || '');
    if (/^ses_/.test(k)) return k;
    if (ids.has(k)) return ids.get(k);
    await scan();
    return ids.get(k) || null;
  }
  async function resolve(id) {
    const sid = await find(id);
    if (!sid) throw gone(id);
    return sid;
  }
  const readSession = (sid, id = sid) => call('GET', `/session/${encodeURIComponent(sid)}/message`, null, 120_000).catch(goneOn404(id));
  async function busy(sid) {
    const st = await call('GET', '/session/status');
    const t = st?.[sid]?.type;
    return t === 'busy' || t === 'retry';
  }
  const parseRun = (runId) => {
    const m = String(runId || '').match(/^(ses_[A-Za-z0-9]+)\.(r[A-Za-z0-9_-]+)$/);
    if (!m) throw Object.assign(new Error(`Not an OpenCode run id: ${runId}`), { status: 404 });
    return { sid: m[1], tag: m[2] };
  };

  // input: the owner's words, as a string or chat content parts (text and image_url).
  const partsOf = (input, meta) => {
    const list = Array.isArray(input) ? input : [{ type: 'text', text: String(input ?? '') }];
    const parts = [];
    for (const p of list) {
      if (typeof p === 'string') parts.push({ type: 'text', text: p });
      else if (p?.type === 'text') parts.push({ type: 'text', text: String(p.text ?? '') });
      else if (p?.type === 'image_url' && p.image_url?.url) {
        const u = String(p.image_url.url);
        const mime = u.match(/^data:([^;,]+)/)?.[1] || 'image/png';
        parts.push({ type: 'file', mime, url: u, filename: 'image' });
      }
    }
    const first = parts.find((p) => p.type === 'text');
    if (first) first.metadata = meta;
    else parts.unshift({ type: 'text', text: '(see attached)', metadata: meta });
    return parts;
  };

  // TechTeamUp's MCP server in OpenCode, added through its API (POST /mcp). OpenCode keeps a server
  // added this way until it restarts, so it is checked before each run and added again when missing
  // or when the address or key changed. A failure is logged, not thrown: the run still goes.
  async function ensureMcp() {
    const want = mcpGetter?.();
    if (!want?.url || !want?.token) return null;
    const sig = crypto.createHash('sha256').update(`${want.url}\n${want.token}\n${base}`).digest('hex');
    const st = await call('GET', '/mcp', null, 15_000).catch(() => null);
    if (mcpAttached === sig && st?.[MCP_NAME]?.status === 'connected') return 'connected';
    const r = await call('POST', '/mcp', { name: MCP_NAME, config: { type: 'remote', url: want.url, headers: { Authorization: `Bearer ${want.token}` }, oauth: false, enabled: true } }, 60_000);
    const status = r?.[MCP_NAME]?.status || 'unknown';
    if (status === 'connected') {
      mcpAttached = sig;
      mcpWarned = '';
      log.log?.(`OpenCode: TechTeamUp's tools added (${want.url})`);
    } else if (mcpWarned !== status) {
      mcpWarned = status;
      log.error(`OpenCode could not reach TechTeamUp's tools at ${want.url}: ${r?.[MCP_NAME]?.error || status}`);
    }
    return status;
  }

  async function createSession(title, { id = null } = {}) {
    if (id && creating.has(id)) return creating.get(id);
    const go = (async () => {
      if (id && (await find(id))) return id;
      // OpenCode's question tool waits for an answer in OpenCode's own screens, which nobody here
      // sees: questions go to the owner as a TechTeamUp card instead (task_update), so it is off.
      const s = await call('POST', '/session', { title: String(title || id || 'TechTeamUp task').slice(0, 200), ...(id ? { metadata: { ttu_id: id } } : {}), permission: [{ permission: 'question', pattern: '*', action: 'deny' }] });
      if (id) ids.set(id, s.id);
      return id || s.id;
    })();
    if (id) creating.set(id, go);
    try {
      return await go;
    } finally {
      if (id) creating.delete(id);
    }
  }

  async function getRun(runId) {
    const { sid, tag } = parseRun(runId);
    let list;
    try {
      list = await readSession(sid);
    } catch (e) {
      if (e.gone) return { status: 'failed', error: 'the conversation is no longer in OpenCode' };
      throw e;
    }
    const span = runSpan(list, tag);
    // Busy counts only while the run's part is the newest: a later turn's busy is not this run's.
    const newest = span && list.at(-1) === span.at(-1);
    return runState(span, newest ? await busy(sid) : false, { startedAt: started.get(runId)?.at || 0, now: now() });
  }

  return {
    outage,
    gate,
    // New address and key from Admin settings > Agents: every later call uses them, and TechTeamUp's
    // tools are added to the newly connected OpenCode.
    configure({ url: u, key: k }) {
      if (u) base = dropEndSlashes(String(u));
      if (k !== undefined) headers = authOf(k);
      mcpAttached = '';
      if (mcpGetter) ensureMcp().catch((e) => log.error(`OpenCode: adding TechTeamUp's tools: ${e.message}`));
    },
    // Where TechTeamUp's MCP server is, and its key: added to OpenCode now and checked before each run.
    useMcp(getter) {
      mcpGetter = typeof getter === 'function' ? getter : null;
      mcpAttached = '';
      if (mcpGetter && base) ensureMcp().catch((e) => log.error(`OpenCode: adding TechTeamUp's tools: ${e.message}`));
    },
    ensureMcp,
    // A live check for the Agents page: the server answers, and takes this password.
    async check() {
      const h = await call('GET', '/global/health', null, 10_000);
      await call('GET', '/config', null, 10_000);
      return { version: h?.version || null };
    },
    createSession,
    async renameSession(id, title) {
      const sid = await resolve(id);
      return call('PATCH', `/session/${encodeURIComponent(sid)}`, { title: String(title || '').slice(0, 200) }).catch(goneOn404(id));
    },
    async deleteSession(id) {
      const sid = await find(id);
      if (!sid) return {};
      const r = await call('DELETE', `/session/${encodeURIComponent(sid)}`).catch((e) => {
        if (e.status === 404) return {};
        throw e;
      });
      for (const [k, v] of ids) if (v === sid) ids.delete(k);
      return r;
    },
    // A new session with a copy of another's messages (OpenCode's fork), under the app's id.
    async forkSession(sourceId, { id, title } = {}) {
      const src = await resolve(sourceId);
      const s = await call('POST', `/session/${encodeURIComponent(src)}/fork`, {}).catch(goneOn404(sourceId));
      await call('PATCH', `/session/${encodeURIComponent(s.id)}`, { ...(title ? { title: String(title).slice(0, 200) } : {}), ...(id ? { metadata: { ttu_id: id } } : {}) });
      if (id) ids.set(id, s.id);
      return id || s.id;
    },
    async session(id) {
      const sid = await resolve(id);
      const s = await call('GET', `/session/${encodeURIComponent(sid)}`).catch(goneOn404(id));
      return { id, opencode_id: s.id, title: s.title, started_at: SECONDS(s.time?.created), last_active: SECONDS(s.time?.updated), ended_at: null, message_count: undefined };
    },

    // One turn: the owner's words as a prompt, the run's rules as its system prompt. OpenCode
    // answers at once (prompt_async) and works in the background. The same idempotencyKey gives the
    // same run id, and a prompt already in the session under it is never sent again.
    async startRun({ input, sessionId, instructions, idempotencyKey = null, priority = 'work', signal = null, onWait = null, onSend = null, urgent = null }) {
      const tag = `r${crypto.createHash('sha256').update(String(idempotencyKey || crypto.randomUUID())).digest('hex').slice(0, 24)}`;
      let told = false;
      let sid = null;
      let runId = null;
      const post = async () => {
        sid ||= await resolve(sessionId);
        runId = `${sid}.${tag}`;
        await ensureMcp().catch((e) => log.error(`OpenCode: adding TechTeamUp's tools: ${e.message}`));
        // Sent before (an answer lost on the way back, or this app restarted mid-start): it is already there.
        if (started.has(runId) || idempotencyKey) {
          const recent = await call('GET', `/session/${encodeURIComponent(sid)}/message?limit=20`).catch(goneOn404(sessionId));
          if (runSpan(recent, tag)) return runId;
        }
        // The session's own turn first: wait for it to be idle (another turn, or someone working in
        // OpenCode itself), so this prompt starts a turn of its own instead of joining that one.
        const prev = lanes.get(sid) || Promise.resolve();
        let done;
        const mine = new Promise((r) => { done = r; });
        const lane = prev.then(() => mine);
        lanes.set(sid, lane);
        try {
          await prev;
          while (await busy(sid)) {
            if (!told) { told = true; onWait?.(); }
            await abortableSleep(idleCheckMs, signal);
          }
          onSend?.(true);
          started.set(runId, { at: now(), instructions: instructions || '' });
          try {
            await call('POST', `/session/${encodeURIComponent(sid)}/prompt_async`, { ...(instructions ? { system: String(instructions) } : {}), parts: partsOf(input, { ttu_run: tag }) });
          } catch (e) {
            if (e.status === 404) throw gone(sessionId);
            if (e.status === 429 || e.status === 503 || (e.status >= 400 && e.status < 500 && e.status !== 408) || e.code === 'ECONNREFUSED') onSend?.(false);
            throw e;
          }
          // Held until OpenCode shows the turn going, so the next start in this session waits behind it.
          for (const end = now() + TAKE_MS; now() < end; ) {
            if (await busy(sid).catch(() => true)) break;
            const span = runSpan(await call('GET', `/session/${encodeURIComponent(sid)}/message?limit=20`).catch(() => []), tag);
            if (span && span.some((m) => m.info.role === 'assistant')) break;
            await abortableSleep(idleCheckMs, null);
          }
          return runId;
        } finally {
          done();
          if (lanes.get(sid) === lane) lanes.delete(sid);
        }
      };
      for (let attempt = 0; ; attempt++) {
        try {
          return await gate.run(priority, post, { signal, urgent, onWait: (why) => { if (!told) { told = true; onWait?.(why); } } });
        } catch (e) {
          if (e.gone || e.busy || e.name === 'AbortError' || signal?.aborted) throw e;
          const retryable = e.status >= 500 || e.name === 'TimeoutError' || !e.status;
          if (!retryable || attempt >= 5) throw e;
          await abortableSleep(Math.min(RETRY_MAX_MS, retryBaseMs * 2 ** Math.min(attempt, 16)), signal);
        }
      }
    },
    runEnded() {
      gate.freed();
    },
    getRun,
    // OpenCode's abort: the session's running turn stops. Safe when it is idle.
    async stopRun(runId) {
      const { sid } = parseRun(runId);
      return call('POST', `/session/${encodeURIComponent(sid)}/abort`, {}).catch((e) => {
        if (e.status === 404) return {};
        throw e;
      });
    },
    // Send now: the words go to the busy session, and OpenCode's running turn reads them after its
    // current step. Refused (409) once the turn has ended, so they start the next turn instead.
    async steerRun(runId, text) {
      const { sid, tag } = parseRun(runId);
      if (!(await busy(sid))) throw Object.assign(new Error('OpenCode: the turn has ended, so it takes no more words'), { status: 409 });
      let rules = started.get(runId)?.instructions;
      if (rules === undefined) rules = runSpan(await readSession(sid), tag)?.[0]?.info?.system || '';
      await call('POST', `/session/${encodeURIComponent(sid)}/prompt_async`, { ...(rules ? { system: rules } : {}), parts: partsOf(text, { ttu_steer: tag }) });
      return { ok: true };
    },
    // The run's events from OpenCode's event stream, for its session only, ending with run.<status>.
    // OpenCode does not number its events, so seq is a clock-based number that only goes up: a
    // reopened stream carries on after afterSeq. A run that has ended by the time the stream is
    // connected gives its steps and words after afterSeq from the stored conversation, then its end:
    // the stream's own events for it may already have gone by (it can end between the stream
    // connecting and the first check), and the stored conversation holds every one of them.
    async streamRun(runId, onEvent, signal, afterSeq = -1) {
      const { sid, tag } = parseRun(runId);
      if (!base) throw Object.assign(new Error('No agent connected yet'), { unreachable: true });
      const res = await fetchImpl(`${base}/event`, { headers: { ...headers, Accept: 'text/event-stream' }, signal, redirect: 'error' });
      if (!res.ok || !res.body) throw Object.assign(new Error(`OpenCode events -> ${res.status}`), { status: res.status === 404 ? 500 : res.status });
      let seq = Math.max(Number(afterSeq) || 0, 0);
      const emit = (ev, at = now()) => {
        seq = Math.max(seq + 1, Math.floor(at));
        try {
          onEvent({ ...ev, seq, timestamp: at / 1000 });
        } catch (e) {
          log.error(`OpenCode event handler: ${e.message}`);
        }
      };
      const assistant = new Set();
      const words = new Map(); // text part id -> { text, ended }
      const tools = new Map(); // callID -> status sent
      let ended = false;
      // The ended run's steps and words after afterSeq, as the stream would have given them.
      const replay = async () => {
        const span = runSpan(await readSession(sid), tag) || [];
        const since = Number(afterSeq);
        const at = (ms, fallback) => (Number.isFinite(ms) ? ms : fallback);
        for (const { info, parts = [] } of span) {
          if (info.role !== 'assistant') continue;
          const made = at(info.time?.created, 0);
          const said = [];
          for (const part of parts) {
            if (part.type === 'tool') {
              const s = part.state || {};
              if (s.status !== 'running' && s.status !== 'completed' && s.status !== 'error') continue;
              const start = at(s.time?.start, made);
              if (start > since) {
                const preview = s.input && Object.keys(s.input).length ? JSON.stringify(s.input) : s.title || '';
                emit({ event: 'tool.started', tool: toolOf(part.tool), preview: String(preview).slice(0, 300) }, start);
              }
              const done = at(s.time?.end, start);
              if ((s.status === 'completed' || s.status === 'error') && done > since) {
                emit({ event: 'tool.completed', tool: toolOf(part.tool), ...(s.status === 'error' ? { error: String(s.error || '').slice(0, 300) } : {}) }, done);
              }
            } else if (part.type === 'text' && !part.synthetic && !part.ignored && part.text) {
              const when = at(part.time?.end, at(part.time?.start, made));
              if (when > since) {
                emit({ event: 'message.delta', delta: part.text }, when);
                said.push(part.text);
              }
            } else if (part.type === 'step-finish' && part.reason === 'tool-calls') {
              // Words said before this step's tools: said between steps.
              for (const text of said.splice(0)) emit({ event: 'message.interim', text, already_streamed: true });
            }
          }
        }
      };
      const end = async ({ fromStore = false } = {}) => {
        if (ended) return true;
        const r = await getRun(runId).catch(() => null);
        if (!r || !['completed', 'failed', 'cancelled', 'interrupted'].includes(r.status)) return false;
        ended = true;
        if (fromStore) await replay().catch((e) => log.error(`OpenCode replay ${runId}: ${e.message}`));
        emit({ event: `run.${r.status}`, ...(r.error ? { error: r.error } : {}), ...(r.output ? { output: r.output } : {}) });
        return true;
      };
      const handle = async (e) => {
        const p = e?.properties || {};
        if (p.sessionID !== sid) return false;
        switch (e.type) {
          case 'message.updated':
            if (p.info?.role === 'assistant') assistant.add(p.info.id);
            return false;
          case 'message.part.delta':
            if (p.field === 'text' && words.has(p.partID)) {
              words.get(p.partID).text += p.delta || '';
              emit({ event: 'message.delta', delta: p.delta || '' });
            }
            return false;
          case 'message.part.updated': {
            const part = p.part || {};
            const at = Number(p.time) || now();
            if (part.type === 'text' && assistant.has(part.messageID) && !part.synthetic) {
              if (!words.has(part.id)) words.set(part.id, { text: '', ended: false });
              const w = words.get(part.id);
              // Words not streamed as deltas (a provider that sends them whole) still reach the page.
              if (part.text && part.text.length > w.text.length && part.text.startsWith(w.text)) {
                emit({ event: 'message.delta', delta: part.text.slice(w.text.length) }, at);
                w.text = part.text;
              }
              if (part.time?.end) w.ended = true;
            } else if (part.type === 'step-finish' && part.reason === 'tool-calls') {
              // Words said before this step's tools: said between steps.
              for (const w of words.values()) {
                if (w.ended && w.text && !w.interim) {
                  w.interim = true;
                  emit({ event: 'message.interim', text: w.text, already_streamed: true }, at);
                }
              }
            } else if (part.type === 'tool') {
              const s = part.state || {};
              const had = tools.get(part.callID);
              if ((s.status === 'running' || s.status === 'completed' || s.status === 'error') && !had) {
                tools.set(part.callID, 'started');
                const preview = s.title || (s.input && Object.keys(s.input).length ? JSON.stringify(s.input) : '');
                emit({ event: 'tool.started', tool: toolOf(part.tool), preview: String(preview).slice(0, 300) }, SECONDS(s.time?.start) ? s.time.start : at);
              }
              if ((s.status === 'completed' || s.status === 'error') && tools.get(part.callID) !== 'done') {
                tools.set(part.callID, 'done');
                emit({ event: 'tool.completed', tool: toolOf(part.tool), ...(s.status === 'error' ? { error: String(s.error || '').slice(0, 300) } : {}) }, s.time?.end || at);
              }
            }
            return false;
          }
          // Nobody can answer OpenCode's own approval prompts from here: turned down with a note, so
          // the turn carries on instead of waiting for ever (allow what it needs in OpenCode's config).
          case 'permission.asked':
            await call('POST', `/permission/${encodeURIComponent(p.id)}/reply`, { reply: 'reject', message: 'Nobody can approve this from TechTeamUp. Carry on without it, or ask the owner with task_update (needs) if it is required.' }).catch((err) => log.error(`OpenCode permission ${p.id}: ${err.message}`));
            return false;
          case 'question.asked':
            await call('POST', `/question/${encodeURIComponent(p.id)}/reject`, {}).catch((err) => log.error(`OpenCode question ${p.id}: ${err.message}`));
            return false;
          case 'session.idle':
            return end();
          case 'session.status':
            return p.status?.type === 'idle' ? end() : false;
          default:
            return false;
        }
      };
      const decoder = new TextDecoder();
      let buf = '';
      let skipping = false;
      let checked = false;
      for await (const chunk of res.body) {
        buf += decoder.decode(chunk, { stream: true });
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i).replace(/\r$/, '');
          buf = buf.slice(i + 1);
          if (skipping) {
            skipping = false;
            continue;
          }
          if (!line.startsWith('data:')) continue;
          let e;
          try {
            e = JSON.parse(line.slice(5).trim());
          } catch {
            continue;
          }
          // Once connected, a run that already ended gives what it did from the stored conversation
          // and says so at once.
          if (!checked) {
            checked = true;
            if (await end({ fromStore: true })) return;
          }
          if (await handle(e)) return;
        }
        if (buf.length > maxLineBytes) {
          buf = '';
          skipping = true;
        }
      }
    },
    // The whole conversation, oldest first, in the chat-completions shape.
    async messages(sessionId) {
      const sid = await resolve(sessionId);
      return toChat(await readSession(sid, sessionId));
    },
    async recentMessages(sessionId, n = 20) {
      const sid = await resolve(sessionId);
      const list = await call('GET', `/session/${encodeURIComponent(sid)}/message?limit=${Math.max(1, Math.min(200, Number(n) || 20))}`).catch(goneOn404(sessionId));
      return toChat(list).slice(-n).reverse();
    },
    async lastMessage(sessionId) {
      const sid = await resolve(sessionId);
      const list = await call('GET', `/session/${encodeURIComponent(sid)}/message?limit=2`).catch(goneOn404(sessionId));
      return toChat(list).at(-1) || null;
    },
  };
}

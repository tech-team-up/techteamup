import { sameTurn } from '../../aipeople.js';
import crypto from 'node:crypto';
import { selfEnded } from '../contract.js';
import { readCapped } from '../../outbound.js';
import { APP_AUTHOR, RETRY_MAX_MS, UNREACHABLE_STATUS, abortableSleep, causeOf, createOutage, createRunGate, isSessionGone, isUnreachable } from '../shared.js';

// The Hermes API server's client: what the Hermes adapter (./index.js) is made from. Everything
// that knows Hermes' routes, its session and message records and its run events lives here.
// A compacted conversation read back whole: each compaction re-adds shortened copies of a few
// earlier tool results and calls after the boundary, plus rows Hermes marks hidden. Keep the
// first (full) copy of every tool result and call, and leave the hidden rows out.
export function fullHistory(messages) {
  const results = new Set();
  const calls = new Set();
  const said = new Set();
  const out = [];
  for (const m of messages) {
    if (m.display_kind === 'hidden') continue;
    // When Hermes compacts a session it stores the conversation's opening messages again, with
    // their original times, after the newest one: the same words at the same moment are one
    // message, never two (otherwise the brief shows a second time as the owner's bubble).
    if ((m.role === 'user' || m.role === 'assistant') && m.timestamp && typeof m.content === 'string' && m.content && !(Array.isArray(m.tool_calls) && m.tool_calls.length)) {
      const k = `${m.role}\u0000${m.timestamp}\u0000${m.content}`;
      if (said.has(k)) continue;
      said.add(k);
    }
    if (m.role === 'tool' && m.tool_call_id) {
      if (results.has(m.tool_call_id)) continue;
      results.add(m.tool_call_id);
    }
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const ids = m.tool_calls.map((c) => c.id || c.call_id).filter(Boolean);
      if (ids.length && ids.every((id) => calls.has(id))) continue;
      ids.forEach((id) => calls.add(id));
    }
    out.push(m);
  }
  return out;
}

// A turn that ended because Hermes itself broke (its code failed before or around the model, or its own
// database was held), in the words of its locales/en.yaml: gateway.errors.generic_failed and the busy and
// unavailable session storage lines. No model said it couldn't do the work, so the same turn works once
// Hermes does. A hint after the first sentence (generic_failed_with_hint) means the model service refused
// the request or the account, and a full disk needs somebody: waiting puts neither right.
const OWN_FAULT = /^⚠️ (?:Something went wrong and I couldn't finish this reply\.\s+Use \/retry\b|(?:No reply: )?the turn was stopped because session storage was busy\b|Session storage was temporarily unavailable\b(?!.*check available disk space))/;
const withFault = (r, status) => (status === 'failed' && [r.error, r.last_error, r.output].some((t) => OWN_FAULT.test(String(t || '').trim())) ? { ...r, agentFault: true } : r);

// A turn Hermes ended itself comes back cancelled, just like one somebody stopped. Its exit reason tells
// them apart: it names the part of Hermes that ended it (agent/interrupt_control.py interrupt_issuer),
// as in interrupted_by_system(session_turn_lease_lost), and names nothing for a person's stop.
const BY_ITSELF = /^interrupted_(?:by_system|during_api_call)\(([^)]+)\)/;
const withSelfEnded = (r, status) => {
  const by = status === 'cancelled' && BY_ITSELF.exec(String(r.turn_exit_reason || r.error || ''));
  return by ? { ...r, error: selfEnded(by[1].replace(/_/g, ' ')) } : null;
};
// How a run ended, for its status and for the event that closes its stream.
const endOf = (r) => {
  const self = withSelfEnded(r, r?.status);
  return self ? { ...self, status: 'interrupted' } : withFault(r, r?.status);
};
const endEvent = (ev) => {
  const self = withSelfEnded(ev, ev.event === 'run.cancelled' ? 'cancelled' : '');
  return self ? { ...self, event: 'run.interrupted' } : withFault(ev, ev.event === 'run.failed' ? 'failed' : '');
};

// A chat completion Hermes answered without the model: the run failed (finish_reason "error",
// its reason in `hermes.error`), or the provider refused before any model call (rate-limited or
// no credentials). The last comes back as a 200 whose content is Hermes' own "⚠️ <label>:
// <error>" line with no tokens used. Returns the reason, or '' for a real reply.
export function modelFailure(d) {
  const choice = d?.choices?.[0];
  const content = String(choice?.message?.content || '').trim();
  if (choice?.finish_reason === 'error' || d?.hermes?.failed) return String(d?.hermes?.error || content || 'the run failed').slice(0, 300);
  const used = d?.usage?.total_tokens;
  if (used === 0 && content.startsWith('⚠️')) return content.replace(/^⚠️\s*/, '').slice(0, 300);
  return '';
}

// Safety net for the 7 Dec 2026 slowdown: the card strip re-read every finished helper's history (and
// asked again each pass about sessions Hermes had pruned), 140-620 whole re-reads of sessions already
// read in the last hour per 10 minutes, against 3-48 when healthy. Hermes builds each answer on its
// own thread, so the flood slowed page opens, the Ask box and routine starts for everyone. Two windows
// in a row over the line log one error (the error log and its review pick it up), naming what asked
// (readerOf) and the sessions asked for most, so the next caller doing this is found from the log, not
// from the slowness. The error's own stack is only whoever read next once the window was over.
export const REREAD_ALERT = 100;
export const REREAD_WINDOW_MS = 10 * 60_000;

// What asked for a history: the nearest three functions in the call stack outside the agent adapters,
// e.g. "readTranscript (src/server.js) < warmWaiting (src/server.js)".
const APP_ROOT = new URL('../../../', import.meta.url).href;
export function readerOf() {
  const was = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  const { stack } = new Error();
  Error.stackTraceLimit = was;
  const frames = [];
  for (const line of stack.split('\n').slice(1)) {
    const at = line.indexOf(APP_ROOT);
    const file = at < 0 ? '' : line.slice(at + APP_ROOT.length).replace(/[:)].*$/, '');
    if (!file || /^(src\/agents|node_modules)\//.test(file)) continue;
    const name = line.match(/at (?:async )?(?:Object\.)?(.+?) \(/)?.[1] || '(unnamed)';
    frames.push(`${name} (${file})`);
    if (frames.length === 3) break;
  }
  return frames.join(' < ') || 'unknown';
}

// Thin client for the Hermes API server (the assistant).
// retryBaseMs: first wait before retrying a start after a server error (doubles; 5 retries,
// capped at 30s apart). An owner or work start waits out Hermes being unreachable in the run gate.
// busyBaseMs/busyMaxMs/busyTickMs: the run gate's back-off when Hermes is full or unreachable (createRunGate).
// maxAnswerBytes / maxHistoryPages / maxLineBytes: how much of Hermes' answers is read (one answer, a
// session's history in pages, one line of a run's event stream), so an address that answers without
// end can't fill the app's memory. Redirects are refused: the key goes only to the address given.
export function createHermes({ url, key, labelModel = 'claude-sonnet-5-6', labelProvider = 'anthropic', labelComplete = null, strongModel = null, fetchImpl = fetch, log = console, outageGraceMs = 60_000, agentName = 'Hermes', retryBaseMs = 2000, busyBaseMs = retryBaseMs, busyMaxMs = 15_000, busyTickMs = 250, maxAnswerBytes = 64 * 1024 * 1024, maxHistoryPages = 400, maxLineBytes = 8 * 1024 * 1024, rereadAlert = REREAD_ALERT, rereadWindowMs = REREAD_WINDOW_MS, now = Date.now }) {
  // Address and key can change while the app runs (Admin settings > Agents): configure().
  let base = String(url || '').replace(/\/$/, '');
  const outage = createOutage({ name: agentName, log, graceMs: outageGraceMs });
  const gate = createRunGate({ baseMs: busyBaseMs, maxMs: busyMaxMs, tickMs: busyTickMs });
  // Each session's history as last read from Hermes (raw rows, before fullHistory), newest-used last.
  const history = new Map();
  const HISTORY_HELD = 150;
  // Step-label sessions (complete) still to be removed from Hermes.
  const labelSessions = new Set();
  const PAGE = 500;
  const page = (sessionId, offset) => call('GET', `/api/sessions/${encodeURIComponent(sessionId)}/messages?inline_images=false&order=oldest&limit=${PAGE}&offset=${offset}&include_compacted=true`);
  // Whole reads of a session already read whole within the hour (see REREAD_ALERT).
  const wholeAt = new Map();
  const reread = { start: now(), count: 0, gone: 0, by: new Map(), readers: new Map(), over: 0 };
  const most = (counts, n) => [...counts].sort((a, b) => b[1] - a[1]).slice(0, n);
  const listed = (counts) => counts.map(([what, n]) => `${what} x${n}`).join(', ');
  function noteWholeRead(sessionId) {
    const t = now();
    if (t - reread.start >= rereadWindowMs) {
      if (reread.count >= rereadAlert) {
        if (++reread.over >= 2) {
          // A caller with under a tenth of them is not what makes the flood.
          const readers = most(reread.readers, 3).filter(([, n]) => n >= reread.count / 10);
          log.error(`Hermes history re-read flood: ${reread.count} whole re-reads of sessions already read in the last hour within ${Math.round(rereadWindowMs / 60_000)} min (${reread.gone} of them sessions Hermes no longer has); something is asking again for history that has not changed. Asked by: ${listed(readers) || 'many callers, none with a tenth of them'}. Most asked: ${listed(most(reread.by, 5))}`);
          reread.over = 0;
        }
      } else reread.over = 0;
      reread.start = t;
      reread.count = 0;
      reread.gone = 0;
      reread.by.clear();
      reread.readers.clear();
      for (const [id, at] of wholeAt) if (t - at > 3_600_000) wholeAt.delete(id);
    }
    const before = wholeAt.get(sessionId);
    wholeAt.set(sessionId, t);
    if (before != null && t - before <= 3_600_000) {
      reread.count++;
      reread.by.set(sessionId, (reread.by.get(sessionId) || 0) + 1);
      const reader = readerOf();
      reread.readers.set(reader, (reread.readers.get(reader) || 0) + 1);
      return true;
    }
    return false;
  }
  async function readHistory(sessionId, raw) {
    let all = [];
    let offset = 0;
    // Carry on from the last row held, read again so a reply still being written is current.
    if (raw?.length && raw[raw.length - 1]?.id != null) {
      const from = raw.length - 1;
      const d = await page(sessionId, from);
      if (d.data[0]?.id === raw[from].id) {
        all = raw.slice(0, from).concat(d.data);
        if (d.data.length < PAGE) return all;
        offset = from + d.data.length;
      }
    }
    if (!all.length) {
      offset = 0;
      const again = noteWholeRead(sessionId);
      if (again) {
        try {
          return await readPages(sessionId, all, offset);
        } catch (e) {
          if (e.status === 404) reread.gone++;
          throw e;
        }
      }
    }
    return readPages(sessionId, all, offset);
  }
  async function readPages(sessionId, all, offset) {
    for (let pages = 0; ; offset += PAGE) {
      if (++pages > maxHistoryPages) throw new Error(`Hermes session ${sessionId} history is too long to read (over ${maxHistoryPages * PAGE} rows).`);
      const d = await page(sessionId, offset);
      all.push(...d.data);
      if (d.data.length < PAGE) return all;
    }
  }
  let headers = { Authorization: `Bearer ${key}` };

  async function call(method, path, body, extra = {}, timeoutMs = 60_000) {
    // A new install starts with no agent connected (Admin settings > Agents, or the setup): work
    // waits for it the way it waits out an outage, without counting as one.
    if (!base) throw Object.assign(new Error('No agent connected yet: connect it in Admin settings > Agents.'), { unreachable: true, notConnected: true });
    const started = Date.now();
    let res;
    let text;
    try {
      res = await fetchImpl(base + path, {
        method,
        headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}), ...extra },
        body: body ? JSON.stringify(body) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = (await readCapped(res, maxAnswerBytes)).toString('utf8');
    } catch (e) {
      const why = causeOf(e);
      const err = new Error(`Hermes ${method} ${path} failed: ${e.message}${why ? ` (${why})` : ''}`, { cause: e });
      err.name = e.name;
      err.code = e.cause?.code || e.code;
      if (isUnreachable(e)) {
        err.unreachable = true;
        outage.down(err, started);
      }
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`Hermes ${method} ${path} -> ${res.status}: ${text.slice(0, 300)}`);
      err.status = res.status;
      if (res.status === 404 && /session_not_found/.test(text)) err.gone = true;
      // Hermes keeps a deleted session's id retired: a run on it is refused 409 not_found.
      if (res.status === 409 && path === '/v1/runs' && /"code":\s*"not_found"/.test(text)) err.gone = true;
      // A start under a key Hermes already took with another request: Hermes holds that start
      // (it is no refusal of this one), and it answers no run id for it (tasks.js startOwed).
      if (res.status === 409 && path === '/v1/runs' && /"code":\s*"idempotency_key_conflict"/.test(text)) err.taken = true;
      if (UNREACHABLE_STATUS.includes(res.status)) {
        err.unreachable = true;
        outage.down(err, started);
      } else outage.up();
      throw err;
    }
    outage.up();
    return text ? JSON.parse(text) : {};
  }

  return {
    // New address and key from Admin settings > Agents: every later call uses them.
    configure({ url: u, key: k }) {
      if (u) base = String(u).replace(/\/$/, '');
      if (k) headers = { Authorization: `Bearer ${k}` };
    },
    // A live check for the Agents page: the API server answers with this key.
    async check() {
      const d = await call('GET', '/health/detailed', null, {}, 10_000);
      return { pid: Number.isInteger(d?.pid) ? d.pid : null, version: d?.version || d?.hermes_version || null };
    },
    // How much it has going now (runs, helpers and scheduled jobs in this process) and whether it takes
    // new work, for sharing conversations between copies (copies.js).
    async load() {
      const d = await call('GET', '/health/detailed', null, {}, 5_000);
      return { active: Math.max(0, Number(d?.active_agents) || 0), taking: !d?.gateway_state || d.gateway_state === 'running' };
    },
    outage,
    async createSession(title, { id = null } = {}) {
      try {
        const d = await call('POST', '/api/sessions', { title, ...(id ? { id } : {}) });
        return d.session.id;
      } catch (e) {
        // A caller-chosen ID makes an ambiguous create safe across process restarts.
        // A 409 alone is NOT success (deleted IDs also conflict): read that exact row.
        if (!id || e.status !== 409) throw e;
        const d = await call('GET', `/api/sessions/${encodeURIComponent(id)}`);
        if (d.session?.id !== id) throw e;
        return d.session.id;
      }
    },
    // A new session holding a copy of another's messages (Hermes' /fork): a routine run's task
    // carries on from the run with its whole history. The source keeps its own record.
    async forkSession(sourceId, { id, title } = {}) {
      const d = await call('POST', `/api/sessions/${encodeURIComponent(sourceId)}/fork`, { ...(id ? { id } : {}), ...(title ? { title } : {}) });
      return d.session?.id || id;
    },
    async renameSession(id, title) {
      return call('PATCH', `/api/sessions/${encodeURIComponent(id)}`, { title });
    },
    async deleteSession(id) {
      return call('DELETE', `/api/sessions/${encodeURIComponent(id)}`);
    },
    // priority: who this run is for (PRIORITY). When Hermes is full or not answering (restarting,
    // draining) an owner or work start waits in the run gate until it is back (onWait is told once,
    // so the caller can answer "queued" instead of holding its caller); a background start is
    // refused at once.
    // Every attempt reuses one Idempotency-Key, so a start Hermes did take is never doubled.
    // author: who wrote the input, for the agent's memory attribution only (Hermes runs API).
    // onSend(true) is told just before a start request goes out, onSend(false) when Hermes plainly
    // did not take it (it answered with an error, or refused the connection), so the caller knows
    // when the input can still be changed or withdrawn without a run already going with it.
    async startRun({ input, sessionId, instructions, idempotencyKey = null, priority = 'work', signal = null, onWait = null, onSend = null, author = null, urgent = null, strong = false }) {
      const idem = idempotencyKey || crypto.randomUUID();
      const body = { input, session_id: sessionId, instructions, ...(author ? { author } : {}), ...(strong && strongModel ? { model: strongModel.id, ...(strongModel.provider ? { provider: strongModel.provider } : {}) } : {}) };
      let told = false;
      const post = async () => {
        onSend?.(true);
        try {
          return await call('POST', '/v1/runs', body, { 'Idempotency-Key': idem });
        } catch (e) {
          // Refused outright: full (429), restarting (503), or the request itself turned down (4xx).
          // A timeout or other server error may have been taken, so the input stays fixed.
          if (e.status === 429 || e.status === 503 || (e.status >= 400 && e.status < 500 && e.status !== 408) || e.code === 'ECONNREFUSED') onSend?.(false);
          throw e;
        }
      };
      for (let attempt = 0; ; attempt++) {
        try {
          const d = await gate.run(priority, post, { signal, urgent, onWait: (why) => { if (!told) { told = true; onWait?.(why); } } });
          return d.run_id;
        } catch (e) {
          if (e.busy || e.name === 'AbortError' || signal?.aborted) throw e;
          // An owner or work start waits out Hermes not answering in the run gate, however long
          // (a restart or a drain before one). What reaches here is a background
          // start Hermes didn't answer, or another server error: a few retries, then the caller decides.
          const retryable = e.status >= 500 || e.name === 'TimeoutError' || !e.status;
          if (!retryable || attempt >= 5) throw e;
          await abortableSleep(Math.min(RETRY_MAX_MS, retryBaseMs * 2 ** Math.min(attempt, 16)), signal);
        }
      }
    },
    // A run of ours ended: a slot is probably free, so waiting starts try again now.
    runEnded() {
      gate.freed();
    },
    gate,
    // Interrupts a run. A run that has already ended (or that this Hermes no longer holds) is
    // simply reported, so stopping is safe to call whatever state it is in.
    async stopRun(runId) {
      return call('POST', `/v1/runs/${encodeURIComponent(runId)}/stop`, {});
    },
    // Mid-turn steering: Hermes hands the text to the going turn as the owner's message after its
    // current tool step. Text it could not hand over before the turn ended comes back on the run's
    // end as pending_steer. Refused (409) when the run is no longer taking input.
    async steerRun(runId, text) {
      return call('POST', `/v1/runs/${encodeURIComponent(runId)}/steer`, { input: text });
    },
    async getRun(runId) {
      const r = await call('GET', `/v1/runs/${encodeURIComponent(runId)}`);
      return endOf(r);
    },
    // A run Hermes lost when it restarted mid-turn reads 'unknown'. That is not an ending: the
    // session's later turns wait behind it until someone says it will not finish, which this does.
    async resolveUnknownRun(runId, admissionId, generation) {
      return call('POST', `/v1/runs/${encodeURIComponent(runId)}/resolve-unknown`, { admission_id: admissionId, execution_generation: generation });
    },
    // Opens the run's SSE stream; calls onEvent for each parsed event. Resolves when the stream ends.
    // afterSeq: the last event already had (Hermes numbers them), so a reopened stream carries on
    // from there. A 404 means Hermes no longer holds the run's events (error.status says so).
    async streamRun(runId, onEvent, signal, afterSeq = -1) {
      const res = await fetchImpl(`${base}/v1/runs/${encodeURIComponent(runId)}/events`, { headers: afterSeq >= 0 ? { ...headers, 'Last-Event-ID': String(afterSeq) } : headers, signal, redirect: 'error' });
      if (!res.ok || !res.body) throw Object.assign(new Error(`Hermes events ${runId} -> ${res.status}`), { status: res.status });
      const decoder = new TextDecoder();
      let buf = '';
      // A line longer than maxLineBytes is dropped (up to its end), not held: the events after it
      // still arrive.
      let skipping = false;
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
          try {
            const ev = JSON.parse(line.slice(5).trim());
            onEvent(endEvent(ev));
          } catch {
            // ignore malformed lines
          }
        }
        if (buf.length > maxLineBytes) {
          buf = '';
          skipping = true;
        }
      }
    },
    // The whole conversation, including what context compaction took out of the model's view
    // (Hermes keeps it, marked compacted): without it a long task's thread starts at the last
    // compaction and the owner's earlier messages seem to vanish.
    // Read again, only what is new is fetched: a long task's history is several 500-row
    // pages (1-3 MB) and re-reading all of it on every open made each page wait on every page in
    // turn. The copy held is extended from its last row, checked against that row's id (anything
    // removed or reordered before it moves the anchor, and the whole history is read again).
    // Callers asking at the same moment share one fetch.
    messages(sessionId) {
      const held = history.get(sessionId);
      if (held?.pending) return held.pending;
      const pending = readHistory(sessionId, held?.raw).then(
        (raw) => {
          history.delete(sessionId);
          history.set(sessionId, { raw, at: Date.now() });
          if (history.size > HISTORY_HELD) history.delete(history.keys().next().value);
          return fullHistory(raw);
        },
        (e) => {
          if (held?.raw) history.set(sessionId, { raw: held.raw, at: held.at });
          else history.delete(sessionId);
          // Hermes no longer has it: nothing to keep.
          if (isSessionGone(e)) history.delete(sessionId);
          throw e;
        },
      );
      history.set(sessionId, { ...held, pending });
      return pending;
    },
    // The newest n messages, newest first.
    async recentMessages(sessionId, n = 20) {
      const d = await call('GET', `/api/sessions/${encodeURIComponent(sessionId)}/messages?inline_images=false&order=latest&limit=${n}`);
      return d.data;
    },
    // The gateway's process id (/health/detailed): a new one means Hermes restarted in between.
    // null when this Hermes does not report it.
    async gatewayPid() {
      const d = await call('GET', '/health/detailed');
      return Number.isInteger(d?.pid) ? d.pid : null;
    },
    // The first message still in the model's view: another one once Hermes has compacted the session.
    async viewStart(sessionId) {
      const d = await call('GET', `/api/sessions/${encodeURIComponent(sessionId)}/messages?inline_images=false&limit=1`);
      return d.data?.[0]?.id ?? null;
    },
    async lastMessage(sessionId) {
      const d = await call('GET', `/api/sessions/${encodeURIComponent(sessionId)}/messages?inline_images=false&order=latest&limit=1`);
      return d.data[0] || null;
    },
    // One-off completion in a throwaway session (deleted afterwards). Used for step labels.
    // A reply the model never wrote (see modelFailure) is thrown with modelUnavailable set.
    // It takes a run slot like any run, so it is background work: refused at once (busy) while
    // owner work waits or Hermes has just said it is full.
    // With labelComplete (the host's lean label bridge, src/labelbridge.js) the request never
    // becomes an agent turn: no system prompt, memory or tool schemas ride along, and it takes no
    // run slot. Without it, the API server route below (a full agent turn, ~10x the tokens).
    // Step labels quote every task's work, so they go to Hermes as the app's own words (APP_AUTHOR): its
    // memory files nothing from a bot-authored turn, and labels never pool everyone's words under one
    // shared "user". Hermes' session chat is the call that takes an author; a Hermes without it (404 or
    // 405) gets the chat completions call as before.
    // sessionId: the conversation it is about, whose person's AI account it then runs on (aipeople.js).
    async complete(system, user, { sessionId = null } = {}) {
      if (labelComplete) return labelComplete(system, user);
      // Each session has a name of its own: Hermes allows a title on one session at a time, so a shared
      // one was refused whenever the session before was still there (its removal under way, or lost).
      // Without a title Hermes would spend a second model call on naming it.
      const uid = crypto.randomUUID();
      const sid = `ttu-label-${uid}`;
      sameTurn(sid, sessionId);
      try {
        const d = await gate.run('background', async () => {
          let chat = null;
          try {
            await call('POST', '/api/sessions', { title: `Step labels ${uid}`, id: sid });
            chat = await call('POST', `/api/sessions/${sid}/chat`, { message: user, system_message: system, author: APP_AUTHOR, model: labelModel, provider: labelProvider }, {}, 240_000);
          } catch (e) {
            if (e.status !== 404 && e.status !== 405) throw e;
          }
          if (chat) {
            const failed = chat.status === 'failed';
            return { choices: [{ message: chat.message || {}, finish_reason: failed ? 'error' : 'stop' }], usage: chat.usage, ...(failed ? { hermes: { failed: true, error: chat.error || chat.message?.content || 'the run failed' } } : {}) };
          }
          return call('POST', '/v1/chat/completions', {
            model: labelModel,
            provider: labelProvider,
            messages: [
              { role: 'system', content: system },
              { role: 'user', content: user },
            ],
          }, { 'X-Hermes-Session-Id': sid }, 240_000);
        });
        const failure = modelFailure(d);
        if (failure) throw Object.assign(new Error(`label model unavailable: ${failure}`), { modelUnavailable: true });
        return d.choices?.[0]?.message?.content || '';
      } finally {
        // Not waited for. One whose removal didn't get through is tried again after the next request.
        labelSessions.add(sid);
        for (const id of labelSessions) {
          call('DELETE', `/api/sessions/${id}`).then(() => labelSessions.delete(id), (e) => {
            if (e.status === 404 || e.status === 405) labelSessions.delete(id);
          });
        }
      }
    },
    // One answer with nothing attached: no tools, files, memory or conversation (scripts/hermes-team-guard, /answer).
    // images: data: addresses. The agent's own AI account answers. Needs the add-on, and says so when it isn't there.
    async plain(system, user, { images = [] } = {}) {
      const d = await call('POST', '/plugins/ttu-team-guard/answer', { system, user, images }, {}, 180_000).catch((e) => { throw e.status === 404 ? Object.assign(new Error('The agent is still starting, or its TechTeamUp add-on is missing or out of date. Try again in a minute.'), { status: 409, noAddon: true }) : e; });
      if (typeof d?.text !== 'string' || !d.text.trim()) throw new Error(`no answer: ${String(d?.error || 'empty').slice(0, 200)}`);
      return d;
    },
    async session(id) {
      const d = await call('GET', `/api/sessions/${encodeURIComponent(id)}`);
      return d.session || d;
    },
    // Child sessions (subagents) across recent sessions.
    async children() {
      const d = await call('GET', '/api/sessions?include_children=true&limit=200');
      return d.data.filter((s) => s.parent_session_id);
    },
    // Paused jobs too: the default list leaves them out, and a job missing from the list counts as removed.
    async jobs() {
      return (await call('GET', '/api/jobs?include_disabled=true')).jobs;
    },
    // A scheduled job paused while the task it watches is paused, and turned back on when it carries on.
    async pauseJob(id) {
      return call('POST', `/api/jobs/${encodeURIComponent(id)}/pause`, {});
    },
    async resumeJob(id) {
      return call('POST', `/api/jobs/${encodeURIComponent(id)}/resume`, {});
    },
    async cronSessions(limit, offset) {
      return call('GET', `/api/sessions?source=cron&limit=${limit}&offset=${offset}`);
    },
  };
}

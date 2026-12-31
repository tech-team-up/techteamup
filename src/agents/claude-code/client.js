// Claude Code through its own Agent SDK (@anthropic-ai/claude-agent-sdk): what the Claude Code
// adapter (./index.js) is made from. Everything that knows the SDK's options, its message stream
// and its stored sessions lives here.
//
// There is no Claude Code server to call: each run is one query() of the SDK, which starts Claude
// Code on this machine (through the app's process helper, ../../spawner.js) in the working folder,
// with TechTeamUp's rules added to its system prompt and TechTeamUp's MCP server attached for that
// run alone. Conversations are Claude Code's own sessions, read back with the SDK's session
// functions, so TechTeamUp never reads Claude Code's files itself.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createOutage, createRunGate, isUnreachable } from '../shared.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const secs = (ms = Date.now()) => ms / 1000;

// Claude Code names a session by a UUID, and lets the caller choose it. A task's id is
// "ttu-task-<uuid>", so its session is that uuid: the same id always gives the same session, with
// no table of which is which. Any other id (an ask, a label) gets a UUID made from it the same way
// every time.
export function claudeSessionId(id) {
  const s = String(id || '');
  if (UUID.test(s)) return s.toLowerCase();
  const m = s.match(/^ttu-task-(.{36})$/i);
  if (m && UUID.test(m[1])) return m[1].toLowerCase();
  const h = crypto.createHash('sha256').update(`techteamup:${s}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

// What Claude Code is given of the app's environment: what a program needs to run (paths, home,
// locale, proxies) and the person's own Claude Code settings (CLAUDE_*, ANTHROPIC_*, cloud
// provider sign-ins). Never the app's own secrets (its master key, MCP key, mail password): the
// agent runs commands, and anything in its environment is readable by them.
const PASS = /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LANGUAGE|LC_[A-Z_]+|TERM|TZ|TMPDIR|XDG_[A-Z_]+|HTTPS?_PROXY|NO_PROXY|https?_proxy|no_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR)|CLAUDE_[A-Z0-9_]+|ANTHROPIC_[A-Z0-9_]+|AWS_[A-Z0-9_]+|GOOGLE_APPLICATION_CREDENTIALS|CLOUD_ML_REGION|VERTEX_[A-Z0-9_]+|DISABLE_[A-Z0-9_]+)$/;
export function agentEnv(token, from = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(from)) if (PASS.test(k) && v != null) env[k] = v;
  const t = String(token || '').trim();
  if (t) {
    // A token from `claude setup-token` (a Claude subscription) or an Anthropic API key.
    if (/^sk-ant-oat/i.test(t)) {
      env.CLAUDE_CODE_OAUTH_TOKEN = t;
      delete env.ANTHROPIC_API_KEY;
    } else {
      env.ANTHROPIC_API_KEY = t;
      delete env.CLAUDE_CODE_OAUTH_TOKEN;
    }
  }
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'techteamup';
  return env;
}

// Claude Code started through the app's process helper (never forked from the app itself, which
// holds the app's whole memory map: ../../spawner.js). Its error output is kept, the last few KB,
// for a run that fails before saying why.
export function helperSpawner(spawnImpl, onStderr) {
  return ({ command, args, cwd, env, signal }) => {
    const child = spawnImpl(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stderr?.on('data', (d) => onStderr?.(String(d)));
    if (signal) {
      const kill = () => {
        try {
          child.kill('SIGTERM');
        } catch {
          // already gone
        }
      };
      if (signal.aborted) kill();
      else signal.addEventListener('abort', kill, { once: true });
    }
    return child;
  };
}

// A queue the SDK reads the run's input from: the owner's words first, then any Send now.
function inputQueue() {
  const items = [];
  let wake = null;
  let closed = false;
  return {
    push(x) {
      if (closed) return false;
      items.push(x);
      wake?.();
      return true;
    },
    close() {
      closed = true;
      wake?.();
    },
    get closed() {
      return closed;
    },
    async *[Symbol.asyncIterator]() {
      for (;;) {
        while (items.length) yield items.shift();
        if (closed) return;
        await new Promise((r) => (wake = r));
        wake = null;
      }
    },
  };
}

// The app's input (a string, or chat content parts with pictures) as Claude message content.
export function toContent(input) {
  if (!Array.isArray(input)) return String(input ?? '');
  const out = [];
  for (const p of input) {
    if (typeof p === 'string') out.push({ type: 'text', text: p });
    else if (p?.type === 'text') out.push({ type: 'text', text: String(p.text ?? '') });
    else if (p?.type === 'image_url' || p?.type === 'input_image') {
      const url = String(p.image_url?.url ?? p.image_url ?? p.url ?? '');
      const m = url.match(/^data:([^;,]+);base64,(.*)$/s);
      if (m) out.push({ type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } });
      else if (/^https?:\/\//.test(url)) out.push({ type: 'image', source: { type: 'url', url } });
    }
  }
  return out.length ? out : '';
}

const userMessage = (content, uuid = crypto.randomUUID()) => ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, session_id: '', uuid });

// A step's short preview: the command, file, address or search it was given.
export function previewOf(input) {
  if (input == null) return '';
  if (typeof input !== 'object') return String(input).slice(0, 300);
  const v = input.command ?? input.file_path ?? input.path ?? input.url ?? input.query ?? input.pattern ?? input.description ?? input.prompt;
  return String(v != null ? v : JSON.stringify(input)).slice(0, 300);
}

const textOf = (c) => {
  if (c == null) return '';
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b) => (typeof b === 'string' ? b : b?.type === 'text' ? b.text : b?.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
  return typeof c === 'object' && c.text ? String(c.text) : JSON.stringify(c);
};

// Claude Code's stored session (getSessionMessages) as chat messages, oldest first
// (https://techteamup.com/docs/agent-adapters/#messages). Claude Code stores each content block of
// one model reply as its own entry: entries of the same reply are one assistant message again.
// Tool results come back in user entries; each becomes a tool message named after its call.
export function toChat(entries) {
  const out = [];
  const names = new Map();
  let last = null; // the assistant message being added to, and its reply id
  for (const e of entries || []) {
    if (e?.parent_tool_use_id) continue;
    const ts = e.timestamp ? Date.parse(e.timestamp) / 1000 : undefined;
    const msg = e.message || {};
    const hidden = e.isMeta || e.isCompactSummary || e.isVisibleInTranscriptOnly ? { display_kind: 'hidden' } : {};
    if (e.type === 'assistant') {
      const rid = msg.id || e.uuid;
      let a = last && last.rid === rid ? last.m : null;
      if (!a) {
        a = { role: 'assistant', content: '', id: e.uuid, ...(ts ? { timestamp: ts } : {}) };
        out.push(a);
        last = { rid, m: a };
      }
      for (const b of Array.isArray(msg.content) ? msg.content : [{ type: 'text', text: textOf(msg.content) }]) {
        if (b?.type === 'text' && b.text) a.content = a.content ? `${a.content}\n\n${b.text}` : b.text;
        else if (b?.type === 'tool_use') {
          names.set(b.id, b.name);
          (a.tool_calls ||= []).push({ id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } });
        }
      }
      continue;
    }
    if (e.type !== 'user') continue;
    last = null;
    const c = msg.content;
    if (typeof c === 'string') {
      out.push({ role: 'user', content: c, id: e.uuid, ...(ts ? { timestamp: ts } : {}), ...hidden });
      continue;
    }
    const said = [];
    for (const b of Array.isArray(c) ? c : []) {
      if (b?.type === 'tool_result') {
        out.push({ role: 'tool', tool_call_id: b.tool_use_id, tool_name: names.get(b.tool_use_id) || 'tool', content: textOf(b.content), ...(b.is_error ? { is_error: true } : {}), ...(ts ? { timestamp: ts } : {}) });
      } else if (b?.type === 'text' && b.text) said.push(b.text);
      else if (b?.type === 'image') said.push('[image]');
    }
    if (said.length) out.push({ role: 'user', content: said.join('\n'), id: e.uuid, ...(ts ? { timestamp: ts } : {}), ...hidden });
  }
  return out;
}

// What a failed run or test said, in words a person can act on.
export function failureText(raw) {
  const m = String(raw || '').trim();
  if (/authentication_failed|not logged in|please run \/login|invalid api key|oauth token|401|unauthori[sz]ed|credit balance/i.test(m)) {
    return "Claude Code isn't signed in for the user TechTeamUp runs as. Run `claude setup-token` and paste the token here, or sign in once with `claude` as that user.";
  }
  if (/ENOENT|spawn .*claude|native binary|executable/i.test(m)) return `Claude Code could not be started on this machine (${m.slice(0, 200)}).`;
  return m.slice(0, 400) || 'Claude Code stopped without saying why.';
}

// sdk: the Agent SDK module (or a stand-in in tests). folder(): the working folder now.
// maxRuns: runs going at once (each is a Claude Code process); more wait their turn in the run gate.
export function createClaudeCode({ sdk, folder, token = '', mode = 'edits', model = '', labelModel = 'haiku', mcp = null, spawnImpl, maxRuns = 4, maxEvents = 5000, steerGraceMs = 10_000, stopGraceMs = 2000, log = console, busyBaseMs = 2000, busyMaxMs = 15_000, busyTickMs = 250 }) {
  let settings = { folder, token, mode, model };
  const outage = createOutage({ name: 'Claude Code', log });
  const gate = createRunGate({ baseMs: busyBaseMs, maxMs: busyMaxMs, tickMs: busyTickMs });
  const runs = new Map(); // run id -> run
  const byKey = new Map(); // idempotency key -> run id
  const live = new Map(); // Claude session uuid -> the run going in it
  const titles = new Map(); // Claude session uuid -> title for its first run
  const known = new Set(); // Claude sessions that have a stored conversation
  let connected = !!folder;

  const dir = () => {
    if (!settings.folder) throw Object.assign(new Error('No agent connected yet: connect it in Admin settings > Agents.'), { unreachable: true, notConnected: true });
    return settings.folder;
  };
  // The folder, there to work in. Reading a conversation doesn't need it.
  const workDir = async () => {
    const d = dir();
    await fs.promises.mkdir(d, { recursive: true });
    return d;
  };
  const loadSdk = async () => (typeof sdk === 'function' ? sdk() : sdk);
  const permission = () =>
    settings.mode === 'full'
      ? { permissionMode: 'bypassPermissions', allowDangerouslySkipPermissions: true }
      : { permissionMode: 'acceptEdits' };

  async function exists(api, uuid) {
    if (known.has(uuid)) return true;
    const info = await api.getSessionInfo(uuid, { dir: dir() }).catch(() => undefined);
    const has = !!info || (await api.getSessionMessages(uuid, { dir: dir(), limit: 1 }).catch(() => [])).length > 0;
    if (has) known.add(uuid);
    return has;
  }

  function emit(run, ev) {
    const e = { ...ev, seq: ++run.seq, timestamp: secs() };
    run.events.push(e);
    if (run.events.length > maxEvents) {
      run.events.splice(0, run.events.length - maxEvents);
      run.truncated = true;
    }
    for (const fn of run.listeners) fn(e);
  }

  function end(run, status, { error = null, output = null } = {}) {
    if (run.ended) return;
    run.ended = true;
    run.status = status;
    run.error = error;
    run.output = output;
    const pending = run.steers.filter((s) => !s.taken).map((s) => s.text).join('\n\n');
    emit(run, { event: `run.${status}`, ...(error ? { error } : {}), ...(output != null ? { output } : {}), ...(pending ? { pending_steer: pending } : {}) });
    if (live.get(run.uuid) === run) live.delete(run.uuid);
    run.input.close();
    run.resolveDone();
    gate.freed();
  }

  const liveCount = () => [...runs.values()].filter((r) => r.launched && !r.ended).length;

  // One run: the query, read to its end. Its events are kept (up to maxEvents) for streamRun.
  async function drive(run, api) {
    const stderr = [];
    const onStderr = (d) => {
      stderr.push(d);
      while (stderr.join('').length > 8000) stderr.shift();
    };
    const resume = await exists(api, run.uuid);
    const ac = new AbortController();
    run.abort = ac;
    const s = settings;
    const bearer = run.scope?.token || mcp?.()?.token || '';
    // The app on this machine (localUrl): Claude Code runs here, beside it.
    const mcpUrl = mcp?.()?.localUrl || mcp?.()?.url;
    const options = {
      cwd: await workDir(),
      ...(resume ? { resume: run.uuid } : { sessionId: run.uuid, ...(titles.get(run.uuid) ? { title: titles.get(run.uuid) } : {}) }),
      // TechTeamUp's rules for this run, added to Claude Code's own system prompt.
      // Not recorded once for the whole conversation (snapshot), so each run's rules are the ones used.
      systemPrompt: { type: 'preset', preset: 'claude_code', snapshot: false, ...(run.instructions ? { append: run.instructions } : {}) },
      // The workspace's tools for this run alone, with this run's key (a member run's own key).
      ...(mcpUrl && bearer ? { mcpServers: { techteamup: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${bearer}` } } } } : {}),
      // The workspace's own tools, and reading the web (search and pages): office work needs both,
      // and neither changes anything on this machine. Commands stay behind the connection's setting.
      allowedTools: ['mcp__techteamup', 'WebSearch', 'WebFetch'],
      ...permission(),
      // Nobody is there to answer a permission question: what the mode and the person's own allow
      // rules don't cover is refused at once, and Claude is told so.
      permissionPrompts: 'none',
      includePartialMessages: true,
      env: agentEnv(s.token),
      abortController: ac,
      stderr: onStderr,
      ...(s.model ? { model: s.model } : {}),
      ...(spawnImpl ? { spawnClaudeCodeProcess: helperSpawner(spawnImpl, onStderr) } : {}),
    };
    run.input.push(userMessage(toContent(run.inputText)));
    let q;
    try {
      q = api.query({ prompt: run.input, options });
    } catch (e) {
      return end(run, 'failed', { error: failureText(e.message) });
    }
    run.q = q;
    if (run.status === 'queued') run.status = 'running';
    let streamed = ''; // words of the current reply already sent as message.delta
    const open = new Map(); // tool call id -> name
    let result = null;
    let quietTimer = null;
    const taken = (ids) => {
      for (const id of ids || []) {
        const st = run.steers.find((x) => x.uuid === id);
        if (st) st.taken = true;
      }
    };
    try {
      for await (const m of q) {
        clearTimeout(quietTimer);
        if (m.user_message_uuids) taken(m.user_message_uuids);
        else if (m.user_message_uuid) taken([m.user_message_uuid]);
        if (m.type === 'system' && m.subtype === 'init') {
          known.add(run.uuid);
          outage.up();
        } else if (m.type === 'stream_event' && !m.parent_tool_use_id) {
          const ev = m.event;
          if (ev?.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
            streamed += ev.delta.text;
            emit(run, { event: 'message.delta', delta: ev.delta.text });
          } else if (ev?.type === 'message_start') streamed = '';
        } else if (m.type === 'assistant' && !m.parent_tool_use_id) {
          if (m.error) run.lastError = m.error;
          for (const b of m.message?.content || []) {
            if (b.type === 'text' && b.text && !streamed.includes(b.text)) {
              // Not streamed (an older Claude Code, or partial messages off): sent whole.
              emit(run, { event: 'message.delta', delta: b.text });
              streamed += b.text;
              run.lastText = b.text;
            } else if (b.type === 'text' && b.text) run.lastText = b.text;
            else if (b.type === 'tool_use') {
              if (streamed.trim()) emit(run, { event: 'message.interim', text: streamed, already_streamed: true });
              streamed = '';
              open.set(b.id, b.name);
              emit(run, { event: 'tool.started', tool: b.name, tool_call_id: b.id, preview: previewOf(b.input) });
            }
          }
        } else if (m.type === 'user' && !m.parent_tool_use_id) {
          for (const b of Array.isArray(m.message?.content) ? m.message.content : []) {
            if (b?.type !== 'tool_result') continue;
            emit(run, { event: 'tool.completed', tool: open.get(b.tool_use_id) || 'tool', tool_call_id: b.tool_use_id, ...(b.is_error ? { error: true } : {}) });
            open.delete(b.tool_use_id);
          }
        } else if (m.type === 'result') {
          result = m;
          if (m.user_message_uuids) taken(m.user_message_uuids);
          // Words sent with Send now that the turn has not read yet run as the next turn in this
          // same run: the input stays open until they have (or, if nothing more comes, ends).
          const waiting = run.steers.some((x) => !x.taken);
          if (run.stopping || (!(m.queued_turn_count > 0) && !waiting)) run.input.close();
          else if (!(m.queued_turn_count > 0)) quietTimer = setTimeout(() => run.input.close(), steerGraceMs);
        }
      }
    } catch (e) {
      clearTimeout(quietTimer);
      if (run.stopping) return end(run, 'cancelled');
      const why = failureText(`${e.message} ${stderr.join('').slice(-600)}`);
      if (isUnreachable(e)) outage.down(e);
      return end(run, 'failed', { error: why });
    }
    clearTimeout(quietTimer);
    if (run.stopping) return end(run, 'cancelled', { output: run.lastText || null });
    if (!result) return end(run, 'failed', { error: failureText(stderr.join('').slice(-600) || run.lastError) });
    if (result.subtype === 'success' && !result.is_error) return end(run, 'completed', { output: result.result ?? run.lastText ?? '' });
    const why = result.errors?.join('; ') || (result.is_error ? result.result : '') || run.lastError || result.subtype;
    return end(run, 'failed', { error: failureText(why) });
  }

  function newRun({ input, sessionId, instructions, scope }) {
    const id = `cc-run-${crypto.randomUUID()}`;
    let resolveDone;
    const done = new Promise((r) => (resolveDone = r));
    const run = { id, sessionId, uuid: claudeSessionId(sessionId), inputText: input, instructions, scope, status: 'queued', events: [], seq: 0, listeners: new Set(), steers: [], input: inputQueue(), done, resolveDone, ended: false, launched: false };
    runs.set(id, run);
    return run;
  }

  return {
    outage,
    gate,
    get connected() {
      return connected;
    },
    // New settings from Admin settings > Agents: every later run uses them.
    configure(cfg = {}) {
      settings = { ...settings, ...Object.fromEntries(Object.entries(cfg).filter(([, v]) => v !== undefined)) };
      if (settings.folder) connected = true;
    },
    settings: () => ({ ...settings, token: settings.token ? '(set)' : '' }),

    // A task's conversation. Claude Code keeps a session once its first run starts, under the id
    // given here, so nothing is made now; the title is used then.
    async createSession(title, { id = null } = {}) {
      const sid = id || `ttu-cc-${crypto.randomUUID()}`;
      const uuid = claudeSessionId(sid);
      if (title && !titles.has(uuid)) titles.set(uuid, String(title).slice(0, 200));
      return sid;
    },

    async startRun({ input, sessionId, instructions = '', idempotencyKey = null, priority = 'work', signal = null, onWait = null, onSend = null, urgent = null, scope = null }) {
      if (!sessionId) throw Object.assign(new Error('startRun needs a sessionId'), { status: 400 });
      await workDir();
      if (idempotencyKey && byKey.has(idempotencyKey)) return byKey.get(idempotencyKey);
      const api = await loadSdk();
      let told = false;
      const run = await gate.run(priority, async () => {
        if (liveCount() >= maxRuns) throw Object.assign(new Error(`Claude Code already has ${maxRuns} runs going`), { status: 429 });
        onSend?.(true);
        const r = newRun({ input, sessionId, instructions, scope });
        r.launched = true;
        return r;
      }, { signal, urgent, onWait: (why) => { if (!told) { told = true; onWait?.(why); } } });
      if (idempotencyKey) byKey.set(idempotencyKey, run.id);
      // One run at a time in a conversation: a start while one goes waits for it to end.
      const before = live.get(run.uuid);
      live.set(run.uuid, run);
      (async () => {
        if (before && !before.ended) await before.done;
        if (run.ended) return;
        await drive(run, api);
      })().catch((e) => end(run, 'failed', { error: failureText(e.message) }));
      return run.id;
    },

    // A run the app started before it restarted is gone with the Claude Code process it ran in
    // (the process helper ends them with the app): 'unknown', so the task carries on with a new turn.
    async getRun(runId) {
      const r = runs.get(runId);
      if (!r) return { status: 'unknown' };
      return { status: r.status, ...(r.error ? { error: r.error } : {}), ...(r.output != null ? { output: r.output } : {}) };
    },

    async streamRun(runId, onEvent, signal, afterSeq = -1) {
      const r = runs.get(runId);
      if (!r) throw Object.assign(new Error(`Claude Code run ${runId} is not held (the app restarted since)`), { status: 404 });
      if (r.truncated && r.events[0] && r.events[0].seq > afterSeq + 1) onEvent({ event: 'replay.truncated' });
      for (const e of r.events) if (e.seq > afterSeq) onEvent(e);
      if (r.ended) return;
      await new Promise((resolve) => {
        const fn = (e) => {
          onEvent(e);
          if (String(e.event).startsWith('run.')) stop();
        };
        const stop = () => {
          r.listeners.delete(fn);
          signal?.removeEventListener('abort', stop);
          resolve();
        };
        r.listeners.add(fn);
        if (signal?.aborted) stop();
        else signal?.addEventListener('abort', stop, { once: true });
      });
    },

    // Interrupt the turn and end its process (a command it was running goes with it). Safe on an
    // ended run.
    async stopRun(runId) {
      const r = runs.get(runId);
      if (!r || r.ended) return { status: r?.status || 'unknown' };
      r.stopping = true;
      if (!r.q) {
        end(r, 'cancelled');
        return { status: 'cancelled' };
      }
      const wait = (ms) => new Promise((res) => setTimeout(res, ms));
      await Promise.race([Promise.resolve(r.q.interrupt?.()).catch(() => {}), wait(stopGraceMs)]);
      r.input.close();
      await Promise.race([r.done, wait(stopGraceMs)]);
      if (!r.ended) r.abort?.abort();
      await Promise.race([r.done, wait(stopGraceMs)]);
      if (!r.ended) end(r, 'cancelled');
      return { status: 'cancelled' };
    },

    // Send now: the words go into the going turn's input; Claude Code reads them after its
    // current step. Refused (409) once the run no longer takes input.
    async steerRun(runId, text) {
      const r = runs.get(runId);
      if (!r || r.ended || r.input.closed || r.stopping) throw Object.assign(new Error('That run is no longer taking input'), { status: 409 });
      const uuid = crypto.randomUUID();
      r.steers.push({ uuid, text: String(text), taken: false });
      r.input.push(userMessage(String(text), uuid));
      return { ok: true };
    },

    runEnded() {
      gate.freed();
    },

    async messages(sessionId) {
      const api = await loadSdk();
      const raw = await api.getSessionMessages(claudeSessionId(sessionId), { dir: dir() });
      return toChat(raw);
    },

    async renameSession(sessionId, title) {
      const uuid = claudeSessionId(sessionId);
      titles.set(uuid, String(title).slice(0, 200));
      const api = await loadSdk();
      if (await exists(api, uuid)) await api.renameSession(uuid, String(title), { dir: dir() });
      return { ok: true };
    },

    async deleteSession(sessionId) {
      const uuid = claudeSessionId(sessionId);
      titles.delete(uuid);
      known.delete(uuid);
      const api = await loadSdk();
      await api.deleteSession(uuid, { dir: dir() }).catch((e) => {
        if (!/not found|no such|ENOENT/i.test(e.message)) throw e;
      });
      return { ok: true };
    },

    async session(sessionId) {
      const api = await loadSdk();
      const info = await api.getSessionInfo(claudeSessionId(sessionId), { dir: dir() });
      if (!info) throw Object.assign(new Error(`Claude Code has no session ${sessionId}`), { status: 404, gone: true });
      const r = live.get(claudeSessionId(sessionId));
      return {
        id: sessionId,
        title: info.customTitle || info.summary || '',
        started_at: info.createdAt ? secs(info.createdAt) : null,
        last_active: info.lastModified ? secs(info.lastModified) : null,
        ended_at: r && !r.ended ? null : info.lastModified ? secs(info.lastModified) : null,
        cwd: info.cwd || null,
      };
    },

    // A one-off answer with no tools, no saved session and none of the person's own settings:
    // step labels. Background work, so it never holds up the owner's turns.
    async complete(system, user) {
      const api = await loadSdk();
      const cwd = await workDir();
      return gate.run('background', () => {
        if (liveCount() >= maxRuns) throw Object.assign(new Error(`Claude Code already has ${maxRuns} runs going`), { status: 429 });
        return oneOff(api, { system, user, model: labelModel, cwd });
      });
    },
    oneOff: async (o) => oneOff(await loadSdk(), { cwd: await workDir(), ...o }),
  };

  async function oneOff(api, { system, user, model: m, cwd, timeoutMs = 120_000 }) {
    const stderr = [];
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const q = api.query({
      prompt: user,
      options: {
        cwd,
        systemPrompt: system || '',
        tools: [],
        mcpServers: {},
        strictMcpConfig: true,
        settingSources: [],
        maxTurns: 1,
        persistSession: false,
        permissionMode: 'dontAsk',
        env: agentEnv(settings.token),
        abortController: ac,
        stderr: (d) => stderr.push(d),
        ...(m ? { model: m } : {}),
        ...(spawnImpl ? { spawnClaudeCodeProcess: helperSpawner(spawnImpl, (d) => stderr.push(d)) } : {}),
      },
    });
    let text = '';
    let err = '';
    try {
      for await (const msg of q) {
        if (msg.type === 'assistant') {
          if (msg.error) err = msg.error;
          for (const b of msg.message?.content || []) if (b.type === 'text') text += b.text;
        } else if (msg.type === 'result') {
          if (msg.is_error || msg.subtype !== 'success') err = msg.errors?.join('; ') || msg.result || err || msg.subtype;
          else text = msg.result ?? text;
        }
      }
    } catch (e) {
      err = `${e.message} ${stderr.join('').slice(-400)}`;
    } finally {
      clearTimeout(timer);
    }
    if (err) throw Object.assign(new Error(`label model unavailable: ${failureText(err)}`), { modelUnavailable: true, why: failureText(err) });
    return text;
  }
}

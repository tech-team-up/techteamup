import crypto from 'node:crypto';
import { cardKey } from './cards.js';
import net from 'node:net';
import tls from 'node:tls';
import express from 'express';
import { getMeta, getTask, getTaskById, listTasks, setMeta, STATUS_LABELS, taskOptions } from './db.js';
import { hasControl, voiceTokenProblem } from './connections.js';
import { names } from './names.js';
import { itemAt, itemsOf, openSet } from './questions.js';
import { callMoney } from './views.js';
import { parsedTranscript } from './timeline.js';
import { getProcess, processIdOfChat } from './processes.js';
import { appClock } from './clock.js';
import { allOwners, isOwner, personSees, runSees, teamsOn } from './teams.js';
import { noTask } from './unknownref.js';
import { maybeRefs, otherKeys } from './refs.js';

// Voice calls with the assistant on a task. The call itself (turn detection, speech to
// text, the quick voice model and its voice) runs in the app's own voice service beside it
// (voice/server.py, unit techteamup-voice, loopback only). This side:
//   - opens the call: the page's WebSocket (/t/<ref>/call) is checked like any page request (login
//     cookie, same site), a call is recorded, and the socket is passed through to the service;
//   - gives the service what it needs, over loopback with its own key (VOICE_TOKEN): the task and
//     its recent conversation, a way to send the owner's request to the task (it goes as their
//     message, relayed from the call, and starts a normal run), and the assistant's replies as they
//     come, so they are read out while the call is on;
//   - keeps the call's words, line by line as they are said (a dropped call keeps what was said),
//     and shows each call in the task's conversation at the time it started.
// A call lasts until the owner hangs up: the socket dropping (an app or voice service
// restart, the phone changing network) is not the end. The page comes back with ?resume=<call id>
// and carries on the same call; the voice service says when a call really ended (/end), and calls
// it no longer holds are closed by the sweep.
// Settings: VOICE_URL (the service, e.g. http://127.0.0.1:3142) and VOICE_TOKEN; off without them.

export const VIA = 'Voice call';
// USD per million tokens at API list prices for the quick voice's models, which the runs sync does
// not price (it only sees Hermes' models). Source: Anthropic pricing page, Nov 2026.
export const VOICE_PRICES = {
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
  'claude-haiku-4-5': { input: 1, output: 5, cache_read: 0.1, cache_write: 1.25 },
};
// The call's paid voice providers when the Voice calls connection gives no rate of its own: list
// prices. Deepgram Flux English streaming $0.0065 a minute plus keyterm prompting $0.0013
// (deepgram.com/pricing, Nov 2026), billed per second of audio sent; ElevenLabs Flash/Turbo $0.04
// per 1,000 characters (elevenlabs.io/pricing/api, Nov 2026). An install on a plan or another
// provider sets its real rates on the connection (stt_per_min, tts_per_1k).
export const VOICE_PROVIDER_PRICES = { deepgram_per_min: 0.0078, elevenlabs_per_1k_chars: 0.04 };
const rateOr = (v, dflt) => {
  const n = Number(String(v ?? '').trim().replace(/^\$/, ''));
  return String(v ?? '').trim() !== '' && Number.isFinite(n) && n >= 0 ? n : dflt;
};
// How long a dropped call can take to come back as the same call.
export const RESUME_MS = 5 * 60_000;
const RECENT = 10; // messages of the task's conversation given to the voice at the start
const CLIP = 700;
const clip = (s, n = CLIP) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function migrateCalls(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS calls (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id),
    started_at INTEGER NOT NULL,
    ended_at INTEGER
  )`);
  db.exec(`CREATE TABLE IF NOT EXISTS call_lines (
    id INTEGER PRIMARY KEY,
    call_id INTEGER NOT NULL REFERENCES calls(id),
    who TEXT NOT NULL,
    text TEXT NOT NULL,
    cut INTEGER NOT NULL DEFAULT 0,
    at INTEGER NOT NULL
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS calls_task ON calls(task_id)');
  // What the call's quick voice used, as the voice service last reported it: JSON
  // {model, turns, input, output, cache_read, cache_write, stt_s, tts_s, heard_s, spoken_s}.
  if (!db.prepare('PRAGMA table_info(calls)').all().some((c) => c.name === 'usage')) db.exec('ALTER TABLE calls ADD COLUMN usage TEXT');
  // Other tasks the call sent work to or acted on: JSON array of task ids, for its cost.
  if (!db.prepare('PRAGMA table_info(calls)').all().some((c) => c.name === 'touched')) db.exec('ALTER TABLE calls ADD COLUMN touched TEXT');
  // Tasks the owner named on the call (found by a look-up on it): JSON array of refs. And an
  // approval the voice asked the owner to confirm aloud: JSON { ref, at }.
  if (!db.prepare('PRAGMA table_info(calls)').all().some((c) => c.name === 'named')) db.exec('ALTER TABLE calls ADD COLUMN named TEXT');
  if (!db.prepare('PRAGMA table_info(calls)').all().some((c) => c.name === 'approve_ask')) db.exec('ALTER TABLE calls ADD COLUMN approve_ask TEXT');
  // Who is on the call (null: from before it was kept).
  if (!db.prepare('PRAGMA table_info(calls)').all().some((c) => c.name === 'user_id')) db.exec('ALTER TABLE calls ADD COLUMN user_id INTEGER');
  db.exec('CREATE INDEX IF NOT EXISTS call_lines_call ON call_lines(call_id)');
}

// What the voice is told about the task: where it stands and the latest of its conversation.
export function conversation(messages, { limit = RECENT } = {}) {
  const out = [];
  for (const e of parsedTranscript(messages || [])) {
    if (e.kind === 'owner' && e.text) out.push({ who: e.via ? `${names.owner} (relayed from ${e.via})` : names.owner, text: clip(e.text.trim()) });
    else if (e.kind === 'assistant' && !e.silent && e.text) out.push({ who: names.assistant, text: clip(e.text.trim()) });
  }
  return out.slice(-limit);
}

// The assistant's replies in the task after a time (ms): what the call reads out.
export function repliesSince(messages, since) {
  return parsedTranscript(messages || [])
    .filter((e) => e.kind === 'assistant' && !e.silent && e.text && (e.ts || 0) > since)
    .map((e) => ({ text: e.text.trim(), ts: e.ts }));
}

// A whole-work call is a call on a chat: the big picture chat covers everything, a
// project's chat that project. The voice is given the overview instead of one task: what needs the
// owner, what is ready for review, what is going and what is waiting, each with its ref so it can
// look one up or send to it (it never says refs aloud).
const OVERVIEW_LIMITS = { needs_you: 25, review: 15, working: 25, waiting: 15 };
const line = (t) => ({ ref: t.ref, title: t.title, summary: clip(String(t.summary || '').trim(), 300) });
// sees: which tasks may be told on this call (teams on).
export function overviewOf(db, chat, nowMs = Date.now(), sees = () => true) {
  // A process chat is about a standard process, which runs across projects: all the work.
  const proc = processIdOfChat(chat) ? getProcess(db, processIdOfChat(chat)) : null;
  const project = proc ? null : chat.project?.name || null;
  const out = { scope: proc ? `the process "${proc.name}", across the projects it runs on` : project ? `the project "${project}"` : 'all the work, across every workspace' };
  for (const [status, limit] of Object.entries(OVERVIEW_LIMITS)) {
    const rows = listTasks(db, { status, ...(project ? { project } : {}), runs: false, snoozed: status === 'needs_you' ? false : undefined, limit }).filter(sees);
    out[status] = rows.map((t) => ({
      ...line(t),
      ...(status === 'needs_you' ? { needs: clip(String(t.needs || ''), 300), options: taskOptions(t), action: t.action || '' } : {}),
      ...(status === 'waiting' ? { waiting_on: t.waiting_on || '' } : {}),
    }));
  }
  const day = 86_400_000;
  out.done_recently = listTasks(db, { status: 'done', ...(project ? { project } : {}), runs: false, limit: 40 })
    .filter((t) => (t.updated_at || 0) > nowMs - day && sees(t))
    .slice(0, 12)
    .map(line);
  return out;
}

// Tasks matching what the owner called them on the call ("the Harbour Coffee quote"): every word
// counts, the title most. Open work first, then anything done in the last fortnight.
export function lookUp(db, query, { limit = 3, nowMs = Date.now(), sees = () => true } = {}) {
  const words = String(query || '').toLowerCase().match(/[a-z0-9]+/g)?.filter((w) => w.length > 2 && !STOP.has(w)) || [];
  if (!words.length) return [];
  for (const ref of maybeRefs(query)) {
    const t = getTask(db, ref);
    if (t && t.status !== 'chat') return sees(t) ? [t] : [];
  }
  const pool = listTasks(db, { runs: false, limit: 600 }).filter((t) => sees(t)).filter((t) => t.status !== 'done' || (t.updated_at || 0) > nowMs - 14 * 86_400_000);
  const score = (t) => {
    const title = String(t.title || '').toLowerCase();
    const rest = `${t.summary || ''} ${t.brief || ''} ${t.project?.name || ''}`.toLowerCase();
    let s = 0;
    for (const w of words) s += title.includes(w) ? 3 : rest.includes(w) ? 1 : 0;
    return s + (t.status === 'done' ? 0 : 0.5);
  };
  return pool.map((t) => [score(t), t]).filter(([s]) => s >= Math.min(3, words.length)).sort((a, b) => b[0] - a[0] || (b[1].updated_at || 0) - (a[1].updated_at || 0)).slice(0, limit).map(([, t]) => t);
}
const STOP = new Set(['the', 'and', 'for', 'with', 'about', 'that', 'this', 'task', 'one', 'thing', 'what', 'where', 'how', 'are', 'was', 'from', 'our', 'any']);

const taskState = (t) => ({ title: t.title, status: t.status, status_label: STATUS_LABELS[t.status] || t.status, summary: t.summary || '', needs: t.status === 'needs_you' ? t.needs || '' : '', action: t.status === 'needs_you' ? t.action || '' : '', options: t.status === 'needs_you' ? taskOptions(t) : [], context: t.status === 'needs_you' ? t.context || '' : '', paused: !!t.paused_at });

// The question on screen when a task has a set of them open: an answer on the call answers it.
function questionOn(db, t) {
  const set = t.status === 'needs_you' ? openSet(db, t.id) : null;
  const q = set ? itemAt(db, set.id, set.pos) : null;
  if (!q) return null;
  let options = [];
  try {
    options = JSON.parse(q.options || '[]');
  } catch {
    // none
  }
  return { n: q.n, of: itemsOf(db, set.id).length, question: q.question, context: clip(q.context || '', 1500), options, recommended: q.recommended || '' };
}
// Every question of a task's open set: the call goes through a set with the owner itself,
// any one he picks, instead of asking the full assistant to fetch "the next one" (a wait of most of a
// minute for a question the app already holds). Each: its number, the question, where it stands.
function questionList(db, t) {
  const set = t.status === 'needs_you' ? openSet(db, t.id) : null;
  if (!set) return null;
  const opts = (q) => {
    try {
      return JSON.parse(q.options || '[]');
    } catch {
      return [];
    }
  };
  return { title: set.title, on_screen: set.pos, items: itemsOf(db, set.id).map((q) => ({ n: q.n, question: q.question, context: clip(q.context || '', 400), options: opts(q), recommended: q.recommended || '', answer: q.answer == null ? null : clip(String(q.answer), 300), skipped: !!q.skipped })) };
}
const stateOf = (db, t) => {
  const s = taskState(t);
  const q = questionOn(db, t);
  return q ? { ...s, question: q, options: q.options, questions: questionList(db, t) } : s;
};

// What the owner said on the call, as the button they would have tapped: "go ahead" on a
// task offering an action is its Go ahead, "I'll do it" its I'll do it, an answer naming one of the
// offered answers is that answer; anything else goes as his words.
const norm = (x) => String(x || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
export function answerText(t, said, options = taskOptions(t)) {
  const s = String(said || '').trim();
  if (t.action && t.status === 'needs_you') {
    if (/^i('| wi)?ll do it\b/i.test(s)) return `I'll do it myself: ${t.action}`;
    if (/^(go ahead|yes|yep|yeah|approve[ds]?|do it|ok(ay)?|send it)\b/i.test(s) || norm(s) === norm(t.action)) return `Go ahead: ${t.action}`;
  }
  return options.find((o) => norm(o) === norm(s)) || s;
}

// url and token: the voice service's address and token, or settings() read at each use (the 'Voice
// calls' connection can be connected, changed or removed while the app runs).
// The connection to the voice service: TLS when its address is https (port 443 unless given),
// plain TCP for http (the usual service beside the app on 127.0.0.1). onOpen once it is ready.
export function voiceSocket(target, onOpen) {
  if (target.protocol === 'https:') {
    const host = target.hostname.replace(/^\[|\]$/g, '');
    return tls.connect({ port: Number(target.port || 443), host, servername: net.isIP(host) ? undefined : host }, onOpen);
  }
  return net.connect(Number(target.port || 80), target.hostname, onOpen);
}

// The voice token floor (connections.js voiceTokenProblem) came in with a release: the first start
// of that release notes whether the token already saved was weaker (its hash only). That one token
// keeps working, with a warning at every start, so an install's calls don't stop at an upgrade;
// any token set after must meet the floor. meta voice_token_floor = { since, legacy }.
const FLOOR_KEY = 'voice_token_floor';
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');
export function voiceTokenFloor(db, token, { log = console, now = Date.now() } = {}) {
  let floor;
  try {
    floor = JSON.parse(getMeta(db, FLOOR_KEY) || 'null');
  } catch {
    floor = null;
  }
  if (!floor) {
    const weak = !!token && !!voiceTokenProblem(token) && !hasControl(token);
    floor = { since: now, legacy: weak ? tokenHash(token) : null };
    setMeta(db, FLOOR_KEY, JSON.stringify(floor));
  }
  const problem = token ? voiceTokenProblem(token) : null;
  if (problem && !(floor.legacy && floor.legacy === tokenHash(token))) log.error?.(`voice calls are off: ${problem} Set a new one in voice.env and in Admin settings > Connections > Voice calls.`);
  if (token && floor.legacy && floor.legacy === tokenHash(token)) log.log?.('voice token: the saved voice token is shorter than 32 random characters. It still works because it was set before this release, but replace it soon: make one with `openssl rand -hex 32`, set it as VOICE_TOKEN in voice.env and in Admin settings > Connections > Voice calls.');
  return floor;
}

// Wrong voice tokens from one address: like logins, 10 in 15 minutes locks that address for 15.
const VOICE_FAIL_MAX = 10;
const VOICE_FAIL_WINDOW_MS = 15 * 60_000;

export function createVoice({ db, tasks, adapter, auth = null, url = '', token = '', settings = null, log = console, now = Date.now }) {
  migrateCalls(db);
  const cfg = () => {
    const s = settings ? settings() : { url, token };
    return { url: s?.url || '', token: s?.token || '', stt_per_min: s?.stt_per_min ?? '', tts_per_1k: s?.tts_per_1k ?? '' };
  };
  const floor = voiceTokenFloor(db, cfg().token, { log, now: now() });
  // A token is used only when it meets the floor, or is the one this install had before it.
  const usable = (t) => !voiceTokenProblem(t) || (!!floor.legacy && floor.legacy === tokenHash(t) && !hasControl(t));
  const isOn = () => {
    const c = cfg();
    return !!(c.url && c.token && usable(c.token));
  };
  const keyOk = (req) => {
    const got = Buffer.from(String(req.get('authorization') || '').replace(/^Bearer\s+/i, ''));
    const want = Buffer.from(cfg().token);
    return isOn() && got.length === want.length && crypto.timingSafeEqual(got, want);
  };
  const fails = new Map(); // address -> { n, first, until }
  const lockedOut = (ip) => {
    const f = fails.get(ip);
    if (!f) return false;
    if (f.until && f.until > now()) return true;
    if (f.until || now() - f.first > VOICE_FAIL_WINDOW_MS) fails.delete(ip);
    return false;
  };
  const failed = (ip) => {
    const f = fails.get(ip) || { n: 0, first: now(), until: 0 };
    f.n += 1;
    if (f.n >= VOICE_FAIL_MAX) f.until = now() + VOICE_FAIL_WINDOW_MS;
    fails.set(ip, f);
    if (fails.size > 10_000) fails.delete(fails.keys().next().value);
  };
  // The call's own task, the tasks its context listed (a chat's overview), and tasks the owner named
  // on the call (a look-up on it) or it already acted on: the quick voice sends to and acts on
  // those only, so words in a task read out on the call can't steer it to another one.
  // What a call may bring up, once teams are on: its words are kept on its own task, so only what
  // everyone who reads that task may read, for the person calling (teams.js runSees).
  const reach = (callId, own) => {
    if (!teamsOn(db) || allOwners(db)) return () => true;
    if (!callId && !own) return () => false;
    const c = callId ? db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(callId)) : db.prepare('SELECT * FROM calls WHERE task_id = ? AND ended_at IS NULL ORDER BY id DESC LIMIT 1').get(own.id);
    const task = own || (c && getTaskById(db, c.task_id));
    if (!c || !task || c.task_id !== task.id || c.user_id == null) return (t) => !!own && t.id === own.id;
    return (t) => runSees(db, c.user_id, task.id, t.id);
  };
  const namedOnCall = (callId, own, t) => {
    const c = callId ? db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(callId)) : null;
    const ok = c && c.task_id === own.id && (JSON.parse(c.named || '[]').includes(t.ref) || JSON.parse(c.touched || '[]').includes(t.id) || (own.status === 'chat' && JSON.stringify(overviewOf(db, own, now(), reach(callId, own))).includes(`"ref":"${t.ref}"`)));
    if (ok && !reach(callId, own)(t)) throw Object.assign(new Error('That task can\'t be used on this call.'), { status: 403 });
    if (!ok) throw Object.assign(new Error(`"${t.title}" was not named on this call: look it up with what ${names.owner} called it first, or ask which task they mean.`), { status: 403 });
  };
  // Approving makes a task Done, so the owner says yes aloud first: the voice's first try is
  // answered with what to ask; a try with confirmed then goes ahead only if the owner said yes on
  // the call after that question (their own words, as heard; never text the voice was read).
  const YES = /^\s*(?:yes|yeah|yep|yup|sure|correct|confirm(?:ed)?|approve(?:d)?|go ahead|do it|ok(?:ay)?|that's right|please do)\b/i;
  const confirmedAloud = async (callId, t, confirmed) => {
    const c = callId ? db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(callId)) : null;
    if (!c) throw Object.assign(new Error('Approving needs the call it is asked on.'), { status: 409 });
    const ask = JSON.parse(c.approve_ask || 'null');
    const asked = ask && ask.ref === t.ref && ask.card === cardKey(t) && now() - ask.at < 5 * 60_000 ? ask : null; // a result sent since is asked about afresh
    if (confirmed && asked) {
      // The owner's line can arrive a moment after the voice acts on it.
      for (let i = 0; i < 20; i++) {
        const said = db.prepare("SELECT text FROM call_lines WHERE call_id = ? AND who = 'owner' AND at >= ? ORDER BY at DESC, id DESC LIMIT 3").all(c.id, asked.at);
        if (said.some((l) => YES.test(l.text))) {
          db.prepare('UPDATE calls SET approve_ask = NULL WHERE id = ?').run(c.id);
          return;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    if (!asked) db.prepare('UPDATE calls SET approve_ask = ? WHERE id = ?').run(JSON.stringify({ ref: t.ref, card: cardKey(t), at: now() }), c.id);
    throw Object.assign(new Error(`Not approved yet: confirm it aloud first. Ask ${names.owner} "Approve ${t.title}? It becomes Done." and only when they say yes, act again with confirmed.`), { status: 409 });
  };
  const api = (fn) => async (req, res) => {
    const ip = req.ip || req.socket?.remoteAddress || '';
    if (lockedOut(ip)) return res.status(429).json({ error: 'too many tries: wait a while' });
    if (!keyOk(req)) {
      failed(ip);
      return res.status(401).json({ error: 'unauthorised' });
    }
    try {
      res.set('Cache-Control', 'no-store').json(await fn(req));
    } catch (e) {
      res.status(e.status || 500).json({ error: e.message });
    }
  };
  const taskOf = (ref) => {
    const t = getTask(db, String(ref || ''));
    if (!t) throw noTask(ref, { status: 404 });
    return t;
  };
  const messagesOf = async (t) => (t.session_id ? adapter.messages(t.session_id).catch(() => []) : []);

  const start = (taskId, userId = null) => Number(db.prepare('INSERT INTO calls (task_id, started_at, user_id) VALUES (?, ?, ?)').run(taskId, now(), userId).lastInsertRowid);
  const end = (id) => {
    const c = db.prepare('SELECT * FROM calls WHERE id = ?').get(id);
    if (!c || c.ended_at) return;
    db.prepare('UPDATE calls SET ended_at = ? WHERE id = ?').run(now(), id);
    tasks.changed?.(c.task_id);
  };
  // Another task the call sent work to or acted on: its work counts in the call's cost.
  const touched = (callId, t) => {
    const c = callId ? db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(callId)) : null;
    if (!c || !t || t.id === c.task_id) return;
    const ids = new Set(JSON.parse(c.touched || '[]'));
    if (ids.has(t.id)) return;
    ids.add(t.id);
    db.prepare('UPDATE calls SET touched = ? WHERE id = ?').run(JSON.stringify([...ids]), c.id);
  };

  function routes(app) {
    // The task and its recent conversation, for the start of a call.
    app.get('/api/voice/:ref/context', api(async (req) => {
      const t = taskOf(req.params.ref);
      return { ...stateOf(db, t), ref: t.ref, thread: conversation(await messagesOf(t)), ...(t.status === 'chat' ? { overview: overviewOf(db, t, now(), reach(req.query.call, t)) } : {}), names: { owner: names.owner, assistant: names.assistant }, clock: { zone: appClock.zone, label: appClock.label, language: appClock.language }, ref_keys: otherKeys() };
    }));
    // Tasks matching what the owner called them, with where each stands; the best match also with
    // the latest of its conversation, so the voice can talk about it straight away.
    app.get('/api/voice/lookup', api(async (req) => {
      // On a call: these are now named on it, so the voice may send to or act on them.
      const c = req.query.call ? db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(req.query.call)) : null;
      const found = lookUp(db, req.query.q, { sees: reach(c?.id, c ? getTaskById(db, c.task_id) : null) });
      if (c && found.length) db.prepare('UPDATE calls SET named = ? WHERE id = ?').run(JSON.stringify([...new Set([...JSON.parse(c.named || '[]'), ...found.map((t) => t.ref)])].slice(-100)), c.id);
      return { tasks: await Promise.all(found.map(async (t, i) => ({ ref: t.ref, ...stateOf(db, t), ...(i === 0 ? { thread: conversation(await messagesOf(t), { limit: 6 }) } : {}) }))) };
    }));
    // The assistant's replies after `since` (ms): answered at once when there are any, else when the
    // task's next run ends or the task changes, or after `wait` seconds with none.
    // also: more refs (comma separated) the call sent work to; their replies come back too, each
    // with its task's title and where it now stands.
    app.get('/api/voice/:ref/replies', api(async (req) => {
      const t = taskOf(req.params.ref);
      const others = String(req.query.also || '').split(',').filter(Boolean).slice(0, 40).map((r) => getTask(db, r)).filter((x) => x && x.id !== t.id && reach(req.query.call, t)(x));
      const watched = [t, ...others];
      const since = Number(req.query.since) || now();
      const waitMs = Math.min(30, Math.max(0, Number(req.query.wait) || 0)) * 1000;
      const collect = async () => (await Promise.all(watched.map(async (w) => {
        const fresh = getTaskById(db, w.id);
        return repliesSince(await messagesOf(fresh), since).map((r) => ({ ...r, ref: fresh.ref, title: fresh.title, task: stateOf(db, fresh) }));
      }))).flat().sort((a, b) => a.ts - b.ts);
      let replies = await collect();
      if (!replies.length && waitMs) {
        await new Promise((resolve) => {
          const evs = watched.map((w) => `task:${w.id}`);
          const done = () => {
            clearTimeout(timer);
            for (const ev of evs) tasks.hub.off(ev, onEv);
            req.off('close', done);
            resolve();
          };
          const onEv = (m) => (m?.type === 'run_end' || m?.type === 'task') && done();
          const timer = setTimeout(done, waitMs);
          for (const ev of evs) tasks.hub.on(ev, onEv);
          req.on('close', done);
        });
        replies = await collect();
      }
      const fresh = getTaskById(db, t.id);
      return { replies, task: stateOf(db, fresh), context: replies.length ? { ...stateOf(db, fresh), ref: fresh.ref, thread: conversation(await messagesOf(fresh)), ...(fresh.status === 'chat' ? { overview: overviewOf(db, fresh, now(), reach(req.query.call, fresh)) } : {}) } : null };
    }));
    // The owner's request from the call, to the task as their message: a normal run starts, or it
    // goes into the turn already going at its next step (the owner steers work from the
    // call while it runs, as Send now does in the app).
    // to: another task the owner named on the call (from the voice's overview or a look-up); the
    // words go there instead, still relayed from the call. Never a chat other than the call's own.
    app.post('/api/voice/:ref/send', express.json(), api(async (req) => {
      const own = taskOf(req.params.ref);
      const to = req.body?.to ? getTask(db, String(req.body.to)) : null;
      if (req.body?.to && (!to || to.status === 'chat')) throw noTask(req.body.to, { status: 404 });
      if (to && to.id !== own.id) namedOnCall(req.body?.call, own, to);
      const t = to || own;
      const text = String(req.body?.text || '').trim();
      if (!text) throw Object.assign(new Error('text is required'), { status: 400 });
      const r = await tasks.message(t.ref, text, { via: VIA, now: true, request: true });
      touched(req.body?.call, t);
      return { ok: true, ref: t.ref, title: t.title, queued: !!r?.queued };
    }));
    // What the owner asks for on the call that the app does itself, at once, on the call's
    // own task or another one by ref (to): pause (until, optional), resume, answer (what he said, as
    // the button he would have tapped on its Needs you card or the question on screen) and approve
    // (a task ready for review is Done). Each shows in that task as it would from the app, marked as
    // from the call. text: one line for the voice saying what happened.
    app.post('/api/voice/:ref/act', express.json(), api(async (req) => {
      const own = taskOf(req.params.ref);
      const t = req.body?.to ? getTask(db, String(req.body.to)) : own;
      if (!t || t.status === 'chat') throw noTask(req.body?.to || req.params.ref, { status: 404 });
      if (t.id !== own.id) namedOnCall(req.body?.call, own, t);
      const kind = String(req.body?.kind || '');
      const fail = (m) => Object.assign(new Error(m), { status: 409 });
      let text;
      try {
        if (kind === 'pause') {
          tasks.pause(t.ref, { until: req.body?.until || null, note: String(req.body?.note || `${names.owner} asked on a voice call`).slice(0, 500), via: VIA });
          text = `Paused "${t.title}"${req.body?.until ? ` until ${req.body.until}` : ''}.`;
        } else if (kind === 'resume') {
          await tasks.resumeTask(t.ref, { via: VIA });
          text = `"${t.title}" is carrying on.`;
        } else if (kind === 'answer') {
          if (t.status !== 'needs_you') throw fail(`"${t.title}" is not waiting on ${names.owner} (it is ${STATUS_LABELS[t.status] || t.status}), so there is nothing to answer.`);
          // question: the number of the question in its set he is answering, when it
          // isn't the one on screen: that one is put on screen first, as going to it in the app does.
          const n = Number(req.body?.question);
          if (Number.isInteger(n) && n > 0 && questionOn(db, t) && questionOn(db, t).n !== n) await tasks.questionMove(t.ref, String(n));
          const q = questionOn(db, getTask(db, t.ref));
          const said = answerText(t, req.body?.answer, q ? q.options : taskOptions(t));
          if (!said) throw fail('answer is required');
          await tasks.message(t.ref, said, { via: VIA });
          text = `Answered "${t.title}"${q ? ` (question ${q.n} of ${q.of})` : ''}: ${said}`;
        } else if (kind === 'approve') {
          await confirmedAloud(req.body?.call, t, !!req.body?.confirmed);
          const r = tasks.approve(t.ref);
          text = r.words_first ? `"${t.title}" is approved but stays open: a message on it had not been read yet, so that goes first.` : `"${t.title}" is approved and Done.`;
        } else throw Object.assign(new Error(`kind must be pause, resume, answer or approve, not "${kind}"`), { status: 400 });
      } catch (e) {
        if (e.status) throw e;
        throw fail(e.message);
      }
      touched(req.body?.call, t);
      return { ok: true, ref: t.ref, title: t.title, text, task: stateOf(db, getTask(db, t.ref)) };
    }));
    // The call's lines so far: a call the voice service picks up again after it restarted
    // carries on from what was said.
    app.get('/api/voice/calls/:id/lines', api(async (req) => {
      const c = db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(req.params.id));
      if (!c) throw Object.assign(new Error('no such call'), { status: 404 });
      return { lines: db.prepare('SELECT who, text, cut, at FROM call_lines WHERE call_id = ? ORDER BY at, id').all(c.id) };
    }));
    // What the call has used so far, for the call screen (sent by the voice service after each turn).
    app.get('/api/voice/calls/:id/cost', api(async (req) => ({ text: costLine(req.params.id) })));
    // The call really ended: the owner hung up, or the line stayed down too long to come back to.
    app.post('/api/voice/calls/:id/end', express.json(), api(async (req) => {
      end(Number(req.params.id));
      return { ok: true };
    }));
    // A line said on the call, kept as it is said.
    app.post('/api/voice/calls/:id/lines', express.json(), api(async (req) => {
      const c = db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(req.params.id));
      if (!c) throw Object.assign(new Error('no such call'), { status: 404 });
      const who = req.body?.who === 'owner' ? 'owner' : 'assistant';
      const text = String(req.body?.text || '').trim().slice(0, 8000);
      if (!text) return { ok: true };
      db.prepare('INSERT INTO call_lines (call_id, who, text, cut, at) VALUES (?, ?, ?, ?, ?)').run(c.id, who, text, req.body?.cut ? 1 : 0, Number(req.body?.at) || now());
      return { ok: true };
    }));
    // What the call's quick voice has used so far (sent after each turn and at the end).
    app.post('/api/voice/calls/:id/usage', express.json(), api(async (req) => {
      const c = db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(req.params.id));
      if (!c) throw Object.assign(new Error('no such call'), { status: 404 });
      const b = req.body || {};
      const num = (k) => Math.max(0, Number(b[k]) || 0);
      const u = { model: String(b.model || '').slice(0, 60), ...Object.fromEntries(['turns', 'input', 'output', 'cache_read', 'cache_write', 'stt_s', 'tts_s', 'heard_s', 'spoken_s', 'stt_paid_s', 'tts_chars'].map((k) => [k, num(k)])) };
      // Token totals by model (a call can fall back to another provider), and whether each was
      // reached with an API key (paid per token) or a login (on a plan: no charge per call).
      if (b.models && typeof b.models === 'object' && !Array.isArray(b.models)) {
        u.models = Object.fromEntries(Object.entries(b.models).slice(0, 10).map(([model, row]) => [model.slice(0, 60), { ...Object.fromEntries(['input', 'output', 'cache_read', 'cache_write'].map((k) => [k, Math.max(0, Number(row?.[k]) || 0)])), ...(row?.api === true ? { api: true } : {}) }]));
      }
      db.prepare('UPDATE calls SET usage = ? WHERE id = ?').run(JSON.stringify(u), c.id);
      return { ok: true };
    }));
    // Something on the call went wrong: into the app's own error log (reviewed daily).
    app.post('/api/voice/calls/:id/error', express.json(), api(async (req) => {
      const c = db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(req.params.id));
      const ref = c ? getTaskById(db, c.task_id)?.ref : '';
      log.error(`voice call ${ref || req.params.id}: ${String(req.body?.message || 'unknown').slice(0, 500)}`);
      return { ok: true };
    }));
  }

  // The page's WebSocket: checked like a page request, then passed through to the voice service.
  // ?resume=<call id>: the page coming back after the line dropped; the same call carries on (one
  // ended by the sweep in the last RESUME_MS is opened again), else a new call starts.
  const live = new Map(); // call id -> sockets piped to the voice service now
  const downSince = new Map(); // call id -> when its last socket closed (or this process started)
  const bootAt = now();
  // The page's handshake. Nothing in it is trusted: a request target or cookie that can't be read
  // is a refused handshake, never an exception (this runs outside Express, where an uncaught
  // error would stop the whole app), and either socket failing closes both.
  function onUpgrade(req, socket, head) {
    socket.on('error', () => socket.destroy());
    const refuse = (code, text) => {
      if (socket.destroyed) return;
      socket.end(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroySoon?.();
    };
    try {
      handshake(req, socket, head, refuse);
    } catch (e) {
      log.error(`voice call handshake refused: ${e.message}`);
      refuse(400, 'Bad Request');
    }
  }
  function handshake(req, socket, head, refuse) {
    let u;
    try {
      u = new URL(String(req.url || ''), 'http://x');
    } catch {
      return refuse(400, 'Bad Request');
    }
    const m = /^\/t\/(\w{1,12}-\d+)\/call$/.exec(u.pathname);
    if (!m) return refuse(404, 'Not Found');
    if (!isOn()) return refuse(503, 'Service Unavailable');
    const { url: serviceUrl, token: serviceToken } = cfg();
    const target = new URL(serviceUrl);
    let who = null;
    if (auth) {
      const s = auth.session(req);
      if (!s || !auth.sameOrigin(req)) return refuse(401, 'Unauthorized');
      // Calls are an admin's for now: the voice service acts across the whole account with its
      // own key (it can look up, message, answer and approve any task), so a member's call would
      // reach work they can't see. New calls and resumed ones alike.
      if ((s.role || 'admin') !== 'admin') return refuse(403, 'Forbidden');
      who = s.user_id;
    }
    const task = getTask(db, m[1]);
    if (!task) return refuse(404, 'Not Found');
    // With teams on, a company owner's: an admin who isn't one only runs the settings. And never a task
    // they haven't opened (someone's private one).
    if (who != null && teamsOn(db) && !isOwner(db, who)) return refuse(403, 'Forbidden');
    if (who != null && teamsOn(db) && !personSees(db, who, task.id)) return refuse(404, 'Not Found');
    const back = Number(u.searchParams.get('resume')) || 0;
    const prev = back ? db.prepare('SELECT * FROM calls WHERE id = ? AND task_id = ?').get(back, task.id) : null;
    if (prev && prev.user_id != null && who != null && prev.user_id !== who) return refuse(403, 'Forbidden');
    const resumed = !!prev && (!prev.ended_at || prev.ended_at > now() - RESUME_MS);
    if (resumed && prev.ended_at) db.prepare('UPDATE calls SET ended_at = NULL WHERE id = ?').run(prev.id);
    const id = resumed ? prev.id : start(task.id, who);
    let open = false;
    const up = voiceSocket(target, () => {
      open = true;
      const h = [
        `GET /call?ref=${encodeURIComponent(task.ref)}&call=${id}${resumed ? '&resume=1' : ''} HTTP/1.1`,
        `Host: ${target.host}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${req.headers['sec-websocket-key'] || ''}`,
        `Sec-WebSocket-Version: ${req.headers['sec-websocket-version'] || '13'}`,
        `X-Voice-Token: ${serviceToken}`,
      ];
      // A header line can never carry a line break of its own (the token is checked when saved too).
      if (h.some(hasControl)) {
        up.destroy();
        socket.destroy();
        return;
      }
      up.write(`${h.join('\r\n')}\r\n\r\n`);
      if (head?.length) up.write(head);
      socket.pipe(up);
      up.pipe(socket);
    });
    socket.setNoDelay(true);
    up.setNoDelay(true);
    // Sockets kept open for hours: the OS keepalive finds a phone that vanished without a close.
    socket.setKeepAlive(true, 30_000);
    const pair = { socket, up };
    live.set(id, (live.get(id) || new Set()).add(pair));
    downSince.delete(id);
    let gone = false;
    // The line dropping is not the end of the call: the page comes back with ?resume. The voice
    // service ends it when the owner hangs up; the sweep ends one that never comes back.
    const close = () => {
      socket.destroy();
      up.destroy();
      if (gone) return;
      gone = true;
      const set = live.get(id);
      set?.delete(pair);
      if (!set?.size) {
        live.delete(id);
        downSince.set(id, now());
      }
    };
    up.on('error', (e) => {
      if (!open) {
        log.error(`voice call ${task.ref}: the voice service is not answering (${e.message})`);
        refuse(502, 'Bad Gateway');
      }
      close();
    });
    up.on('close', close);
    socket.on('error', close);
    socket.on('close', close);
  }
  // The handshake is listened for only while voice calls are set up: with them off, an upgrade
  // request is an ordinary request (Express answers it). refresh() follows the Voice calls
  // connection being connected or removed while the app runs.
  let attached = null;
  let listening = false;
  function refresh() {
    if (!attached) return;
    if (isOn() && !listening) {
      attached.on('upgrade', onUpgrade);
      listening = true;
    } else if (!isOn() && listening) {
      attached.off('upgrade', onUpgrade);
      listening = false;
    }
  }
  function attach(server) {
    attached = server;
    refresh();
  }

  // Calls whose line has been down longer than RESUME_MS end (the page gave up, or the phone was
  // put away without hanging up). Open calls from before this process started count from its start,
  // so a restart gives every call the full time to come back.
  function sweep() {
    for (const c of db.prepare('SELECT id, task_id FROM calls WHERE ended_at IS NULL').all()) {
      if (live.has(c.id)) continue;
      const since = downSince.get(c.id) ?? bootAt;
      if (now() - since >= RESUME_MS) {
        downSince.delete(c.id);
        end(c.id);
      }
    }
  }
  const sweeper = setInterval(() => {
    refresh();
    if (isOn()) sweep();
  }, 30_000);
  sweeper.unref?.();
  sweeper?.unref?.();

  // What the call itself cost: hearing him (speech-to-text), speaking (the voice) and the quick
  // voice model, at what this install pays. Speech made on its own server costs nothing per call;
  // the model costs nothing per call when reached with a login (a plan), and its tokens at list
  // price only when reached with an API key. The work the call sends to tasks is counted on those
  // tasks, not here.
  function usageOf(c) {
    const voiceU = c.usage ? JSON.parse(c.usage) : null;
    if (!voiceU) return { voice: null, cost: 0 };
    const rates = cfg();
    const price = (model) => db.prepare('SELECT * FROM model_prices WHERE model = ?').get(model) || VOICE_PRICES[model] || null;
    const cost = (u, p) => (p ? (u.input * p.input + u.output * p.output + u.cache_read * p.cache_read + u.cache_write * p.cache_write) / 1e6 : 0);
    const models = voiceU.models ? Object.entries(voiceU.models) : [];
    const keyed = models.filter(([, u]) => u.api);
    const model = keyed.reduce((sum, [m, u]) => sum + cost(u, price(m)), 0);
    const listening = ((voiceU.stt_paid_s || 0) / 60) * rateOr(rates.stt_per_min, VOICE_PROVIDER_PRICES.deepgram_per_min);
    const speaking = ((voiceU.tts_chars || 0) / 1000) * rateOr(rates.tts_per_1k, VOICE_PROVIDER_PRICES.elevenlabs_per_1k_chars);
    const total = listening + speaking + model;
    return { voice: { ...voiceU, listening, speaking, model_cost: model, on_plan: keyed.length === 0, cost: total }, cost: total };
  }
  // The cost so far, in words for the call screen: "$0.06 so far".
  const costLine = (id) => {
    const c = db.prepare('SELECT * FROM calls WHERE id = ?').get(Number(id));
    if (!c) return '';
    return `${callMoney(usageOf(c).cost)} so far`;
  };

  // The task's calls with their words, for its conversation.
  function callsFor(taskId) {
    const cs = db.prepare('SELECT * FROM calls WHERE task_id = ? ORDER BY started_at').all(taskId);
    if (!cs.length) return [];
    const lines = db.prepare(`SELECT * FROM call_lines WHERE call_id IN (${cs.map(() => '?').join(',')}) ORDER BY at, id`).all(...cs.map((c) => c.id));
    return cs
      .map((c) => ({ ...c, lines: lines.filter((l) => l.call_id === c.id), use: usageOf(c) }))
      .filter((c) => c.lines.length || !c.ended_at);
  }

  return { get on() {
    return isOn();
  }, routes, attach, refresh, callsFor, usageOf, start, end, sweep, stop: () => sweeper && clearInterval(sweeper) };
}

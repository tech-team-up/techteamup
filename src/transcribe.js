import { spawn } from 'node:child_process';
import fs from 'node:fs';

// Voice notes typed up. Every audio file the owner sends (a voice note recorded in a
// message box, or an audio file attached) is typed up by the app's own speech service: Whisper,
// running beside the app (transcribe/server.py, unit techteamup-transcribe).
// Nothing goes to an outside speech company or a paid API.
//   - Typing up starts the moment the recording uploads, so it overlaps with the owner adding words.
//   - The words are kept with the file (files.transcript), shown under the note's player in the
//     thread, and given to the assistant with the note when the message goes (files.attachments
//     waits for them, up to WAIT_MS).
//   - One recording at a time; a passing failure (service restarting) is tried again for up to ten
//     minutes, then shown with the reason (the message still goes, with the recording to listen to). A note "being typed up" when the app stopped is picked up again at start.
// Settings: TRANSCRIBE_URL + TRANSCRIBE_TOKEN (off without them), TRANSCRIBE_LANGUAGE (default en),
// TRANSCRIBE_WORDS (names and terms the typist should know, comma separated).

// How long a message waits for its notes' words: two minutes, or longer for a long note (typing up
// runs at about a third of the note's length on the app's host, plus a few seconds), at most 20.
export const WAIT_MS = 120_000;
const waitFor = (f) => Math.min(20 * 60_000, Math.max(WAIT_MS, 60_000 + 1.5 * 1000 * Math.max(f.duration || 0, (f.size || 0) / 6000)));
// A passing fault (the speech service restarting or busy, a dropped connection) is tried again for
// up to ten minutes, waiting longer each time (three tries in 15s gave up on a restart).
const RETRY_FOR_MS = 10 * 60_000;
const RETRY_MAX_MS = 60_000;

const run = (cmd, args) =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('close', (code) => resolve({ code, out }));
    p.on('error', () => resolve({ code: -1, out: '' }));
  });

// A browser's recording (webm/ogg from MediaRecorder) has no length in its header, so players show
// no duration and can't seek. Copying the stream into a new file (no re-encoding) writes it in.
async function tidy(f) {
  if (!/\.(webm|ogg|oga)$/i.test(f.path) || !fs.existsSync(f.path)) return null;
  const tmp = `${f.path}.fix${f.path.slice(f.path.lastIndexOf('.'))}`;
  const r = await run('ffmpeg', ['-y', '-v', 'error', '-i', f.path, '-c', 'copy', tmp]);
  if (r.code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) fs.renameSync(tmp, f.path);
  else fs.rmSync(tmp, { force: true });
  const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f.path]);
  const dur = Number(probe.out.trim());
  return Number.isFinite(dur) && dur > 0 ? dur : null;
}

// url, token, language and words may be values or a settings() function read at each use (the
// 'Voice notes typed up' connection can be connected, changed or removed while the app runs).
export function createTranscriber({ db, url = '', token = '', language = 'en', words = '', settings = null, fetchImpl = fetch, log = console, retryMs = 5000, retryForMs = RETRY_FOR_MS, prepare = tidy }) {
  const cfg = () => {
    const s = settings ? settings() : null;
    return s ? { url: s.url || '', token: s.token || '', language: s.language || language, words: s.words ?? words } : settings ? { url: '', token: '', language, words } : { url, token, language, words };
  };
  const isOn = () => {
    const c = cfg();
    return !!(c.url && c.token);
  };
  const row = (id) => db.prepare('SELECT * FROM files WHERE id = ?').get(id) || null;
  const set = db.prepare('UPDATE files SET transcript_status = ?, transcript = ?, transcript_error = ? WHERE id = ?');
  const queue = [];
  const waiters = new Map(); // file id -> [resolve]
  let busy = false;
  let stopped = false;
  let onChange = () => {};

  const settle = (id) => {
    for (const r of waiters.get(id) || []) r();
    waiters.delete(id);
    const f = row(id);
    if (f?.task_id != null) onChange(f.task_id, id);
  };

  async function once(f) {
    const { url, token, language, words } = cfg();
    const u = new URL('/transcribe', url);
    if (language) u.searchParams.set('language', language);
    if (words) u.searchParams.set('prompt', words.slice(0, 800));
    const body = fs.readFileSync(f.path);
    const r = await fetchImpl(u, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': f.mime || 'application/octet-stream' }, body, signal: AbortSignal.timeout(30 * 60_000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(j.error || `the speech service answered ${r.status}`), { permanent: [400, 401, 413, 422].includes(r.status) });
    return String(j.text || '').replace(/\s+/g, ' ').trim();
  }

  async function work(id) {
    let f = row(id);
    if (!f) return;
    const dur = await prepare(f).catch(() => null);
    if (dur) db.prepare('UPDATE files SET duration = ?, size = ? WHERE id = ?').run(dur, fs.statSync(f.path).size, id);
    f = row(id);
    if (dur && f?.task_id != null) onChange(f.task_id);
    const until = Date.now() + retryForMs;
    for (let n = 1; ; n++) {
      try {
        const text = await once(f);
        set.run('done', text, null, id);
        log.log(`voice note ${id} typed up (${text.split(' ').filter(Boolean).length} words)`);
        return;
      } catch (e) {
        const why = e.name === 'TimeoutError' ? 'it took too long' : e.cause?.code === 'ECONNREFUSED' ? 'the speech service is not running' : e.message;
        // The app stopping: left as being typed up, and start-up picks it up again.
        if (stopped) return;
        const wait = Math.min(RETRY_MAX_MS, retryMs * 2 ** (n - 1));
        if (e.permanent || Date.now() + wait > until) {
          set.run('failed', null, why, id);
          log.error(`voice note ${id} could not be typed up: ${why}`);
          return;
        }
        log.log(`voice note ${id}: ${why}; trying again in ${Math.round(wait / 1000)}s`);
        await new Promise((r) => setTimeout(r, wait).unref?.());
      }
    }
  }

  async function drain() {
    if (busy) return;
    busy = true;
    try {
      while (queue.length) {
        const id = queue.shift();
        await work(id).catch((e) => {
          set.run('failed', null, e.message, id);
          log.error(`voice note ${id}: ${e.message}`);
        });
        settle(id);
      }
    } finally {
      busy = false;
    }
  }

  // An audio upload: typed up in the background. Without the service it is just kept as audio.
  function start(id) {
    const f = row(id);
    if (!f || f.kind !== 'audio' || f.source !== 'upload') return false;
    if (!isOn()) {
      set.run('off', null, null, id);
      return false;
    }
    set.run('pending', null, null, id);
    if (!queue.includes(id)) queue.push(id);
    drain();
    return true;
  }

  // Waits until none of these files is still being typed up (or the time runs out).
  function wait(ids, ms = null) {
    const pending = (ids || []).map(row).filter((f) => f?.transcript_status === 'pending');
    if (!pending.length) return Promise.resolve();
    ms ??= Math.max(...pending.map(waitFor));
    return Promise.race([
      Promise.all(pending.map(({ id }) => new Promise((r) => waiters.set(id, [...(waiters.get(id) || []), r])))),
      new Promise((r) => setTimeout(r, ms).unref?.()),
    ]);
  }

  // Notes cut off by a restart are typed up again.
  function resume() {
    if (!isOn()) return 0;
    const ids = db.prepare("SELECT id FROM files WHERE transcript_status = 'pending' ORDER BY created_at").all().map((r) => r.id);
    for (const id of ids) if (!queue.includes(id)) queue.push(id);
    drain();
    return ids.length;
  }

  // Health for the status line: is the service up, and which model.
  async function health() {
    if (!isOn()) return { ok: false, detail: 'not set up' };
    try {
      const r = await fetchImpl(new URL('/health', cfg().url), { signal: AbortSignal.timeout(5000) });
      const j = await r.json().catch(() => ({}));
      return r.ok ? { ok: true, detail: j.model || 'ok' } : { ok: false, detail: `answered ${r.status}` };
    } catch (e) {
      return { ok: false, detail: e.cause?.code || e.message };
    }
  }

  return { start, wait, resume, health, get enabled() {
    return isOn();
  }, stop: () => (stopped = true), set onChange(fn) { onChange = fn; } };
}

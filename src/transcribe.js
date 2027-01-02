import { spawn } from './spawner.js'; // never from the app itself
import fs from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { transcribeProvider } from './connections.js';
import { dropFile } from './drop.js';
import { knowsOn } from './knows.js';

// Voice notes typed up. Every audio file the owner sends (a voice note recorded in a
// message box, or an audio file attached) is typed up by the speech-to-text service connected in
// Admin settings > Connections > Voice notes typed up: the Whisper service that comes with the app
// (transcribe/server.py, run on your own server, no GPU needed), or a hosted one with your own key
// (an OpenAI-style transcription API, or Deepgram). connections.js TRANSCRIBE_PROVIDERS speaks each.
//   - Typing up starts the moment the recording uploads, so it overlaps with the owner adding words.
//   - The words are kept with the file (files.transcript, and files.transcript_by: which service),
//     shown under the note's player in the thread, and given to the assistant with the note when the
//     message goes (files.attachments waits for them, up to WAIT_MS).
//   - One recording at a time; a passing failure (service restarting) is tried again for up to ten
//     minutes, then shown with the reason (the message still goes, with the recording to listen to). A note "being typed up" when the app stopped is picked up again at start.
//   - A screen recording or other video with sound is typed up the same way, from its sound alone. Not while
//     Who gets what is on: what a video shows can't be checked there, so its words go nowhere either.
//   - Nothing connected: the note is kept as audio (status 'off') and still goes to the assistant,
//     who is told it was not typed up.

// How long a message waits for its notes' words: two minutes, or longer for a long note (typing up
// runs at about a third of the note's length on the app's host, plus a few seconds), at most 20.
export const WAIT_MS = 120_000;
const waitFor = (f) => Math.min(20 * 60_000, Math.max(WAIT_MS, 60_000 + 1.5 * 1000 * Math.max(f.duration || 0, (f.size || 0) / 6000)));
// A passing fault (the speech service restarting or busy, a dropped connection) is tried again for
// up to ten minutes, waiting longer each time (three tries in 15s gave up on a restart).
const RETRY_FOR_MS = 10 * 60_000;
const RETRY_MAX_MS = 60_000;

const RUN_MS = 5 * 60_000; // the longest any one file may hold up the rest
const run = (cmd, args) =>
  new Promise((resolve) => {
    // What it complains about is not read, so it is not piped: a full pipe would hold it, and every note behind it, for ever.
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'ignore'] });
    const late = setTimeout(() => p.kill('SIGKILL'), RUN_MS);
    let out = '';
    const end = (r) => (clearTimeout(late), resolve(r));
    p.stdout.on('data', (d) => (out += d));
    p.on('close', (code) => end({ code: code ?? 1, out }));
    p.on('error', () => end({ code: -1, out: '' }));
  });

// A browser's recording (webm/ogg from MediaRecorder) has no length in its header, so players show
// no duration and can't seek. Copying the stream into a new file (no re-encoding) writes it in.
// A screen recording can be an MP4 in pieces (so a crash never loses it): put in one piece it can be wound back and forth.
async function tidy(f) {
  if (f.kind === 'video') return tidyVideo(f);
  if (!/\.(webm|ogg|oga)$/i.test(f.path) || !fs.existsSync(f.path)) return null;
  const tmp = `${f.path}.fix${f.path.slice(f.path.lastIndexOf('.'))}`;
  const r = await run('ffmpeg', ['-y', '-v', 'error', '-i', f.path, '-c', 'copy', tmp]);
  if (r.code === 0 && fs.existsSync(tmp) && fs.statSync(tmp).size > 0) await fs.promises.rename(tmp, f.path);
  else await dropFile(tmp);
  const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f.path]);
  const dur = Number(probe.out.trim());
  return Number.isFinite(dur) && dur > 0 ? dur : null;
}

const lengthOf = async (p) => {
  const probe = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', p]);
  const dur = Number(probe.out.trim());
  return Number.isFinite(dur) && dur > 0 ? dur : null;
};
async function tidyVideo(f) {
  if (/\.mp4$/i.test(f.path) && fs.existsSync(f.path)) {
    const tmp = `${f.path}.fix.mp4`;
    const r = await run('ffmpeg', ['-y', '-v', 'error', '-i', f.path, '-map', '0', '-c', 'copy', '-movflags', '+faststart', tmp]);
    if (r.code === 0 && fs.statSync(tmp, { throwIfNoEntry: false })?.size > 0) await fs.promises.rename(tmp, f.path);
    else await dropFile(tmp);
  }
  return lengthOf(f.path);
}
// A video's sound in a small file of its own. null: it has none.
async function soundOf(f) {
  const has = await run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', f.path]);
  if (has.code !== 0) throw Object.assign(new Error('the video could not be read'), { permanent: has.code !== -1 });
  if (!has.out.trim()) return null;
  const to = `${f.path}.sound.ogg`;
  const r = await run('ffmpeg', ['-y', '-v', 'error', '-i', f.path, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'libopus', '-b:a', '32k', to]);
  if (r.code === 0) return to;
  await dropFile(to);
  throw Object.assign(new Error('its sound could not be read'), { permanent: r.code !== -1 });
}

// settings: the 'Voice notes typed up' connection, read at each use (it can be connected, changed
// or removed while the app runs). url/token/language/words are for tests and older callers: the own
// Whisper service at that address.
export function createTranscriber({ db, url = '', token = '', language = 'en', words = '', settings = null, fetchImpl = fetch, log = console, retryMs = 5000, retryForMs = RETRY_FOR_MS, prepare = tidy, sound = soundOf }) {
  const cfg = () => {
    if (!settings) return url && token ? { provider: 'local', url, token, language, words } : null;
    const s = settings();
    return s ? { ...s, language: s.language || language, words: s.words ?? words } : null;
  };
  const isOn = () => !!cfg();
  const row = (id) => db.prepare('SELECT * FROM files WHERE id = ?').get(id) || null;
  const set = db.prepare('UPDATE files SET transcript_status = ?, transcript = ?, transcript_error = ? WHERE id = ?');
  const setBy = db.prepare('UPDATE files SET transcript_by = ? WHERE id = ?');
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

  async function once(f, gone) {
    const c = cfg();
    if (!c) throw Object.assign(new Error('speech-to-text was disconnected'), { permanent: true });
    const p = transcribeProvider(c);
    if (shut(f)) return { silent: true };
    const from = f.kind === 'video' ? await sound(f) : f.path;
    if (!from) return { silent: true };
    const body = await fs.promises.readFile(from);
    if (from !== f.path) await dropFile(from);
    if (gone.aborted) throw new Error('taken away');
    if (shut(f)) return { silent: true };
    const r = await p.request(c, { body, mime: from === f.path ? f.mime : 'audio/ogg', name: path.basename(from) }, { fetchImpl: (u, o) => fetchImpl(u, { ...o, signal: AbortSignal.any([o.signal, gone]) }), timeoutMs: 30 * 60_000 });
    if (!r.ok) throw Object.assign(new Error(r.error || `${p.where(c)} answered ${r.status}`), { permanent: [400, 401, 403, 404, 413, 415, 422].includes(r.status) });
    return { text: r.text, by: p.by(c) };
  }

  // A note taken away meanwhile (Remove) ends here quietly, within a second, so the next one isn't kept waiting.
  async function work(id) {
    const gone = new AbortController();
    const watch = setInterval(() => db.open && !row(id) && gone.abort(), 1000).unref();
    try {
      await typeUp(id, gone.signal);
    } finally {
      clearInterval(watch);
    }
  }
  async function typeUp(id, gone) {
    const was = row(id);
    if (!was) return;
    const dur = await prepare(was).catch(() => null);
    const f = row(id);
    if (!f) return void (await dropFile(was.path, log)); // tidy() may have put the deleted recording back
    const size = dur && fs.statSync(f.path, { throwIfNoEntry: false })?.size;
    if (size) db.prepare('UPDATE files SET duration = ?, size = ? WHERE id = ?').run(dur, size, id);
    if (size && f.task_id != null) onChange(f.task_id);
    const until = Date.now() + retryForMs;
    for (let n = 1; ; n++) {
      try {
        const { text, by, silent } = await once(f, gone);
        if (!row(id)) return;
        if (silent) return void set.run(null, null, null, id);
        set.run('done', text, null, id);
        setBy.run(by, id);
        log.log(`voice note ${id} typed up (${text.split(' ').filter(Boolean).length} words)`);
        return;
      } catch (e) {
        if (!row(id)) return;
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
        await sleep(wait, null, { ref: false, signal: gone }).catch(() => {});
        if (!row(id)) return;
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

  // Who gets what may have been switched on since it was queued, so it is asked again each time, up to the moment it is sent.
  const shut = (f) => f.kind === 'video' && knowsOn(db);
  // An audio upload, or a video for what is said in it: typed up in the background. Without the service it is just kept.
  function start(id) {
    const f = row(id);
    if (!f || !['audio', 'video'].includes(f.kind) || f.source !== 'upload') return false;
    if (f.kind === 'video' && (!isOn() || shut(f))) return false;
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

  // Health for the status line: is the service up, and which model (hosted: is the key accepted).
  async function health() {
    const c = cfg();
    if (!c) return { ok: false, detail: 'not set up' };
    const p = transcribeProvider(c);
    try {
      const h = p.health(c);
      const r = await fetchImpl(h.url, { headers: h.headers || {}, signal: AbortSignal.timeout(5000) });
      const j = await r.json().catch(() => ({}));
      return r.ok ? { ok: true, detail: p.key === 'local' ? j.model || 'ok' : p.where(c) } : { ok: false, detail: `answered ${r.status}` };
    } catch (e) {
      return { ok: false, detail: e.cause?.code || e.message };
    }
  }

  return { start, wait, resume, health, get enabled() {
    return isOn();
  }, stop: () => (stopped = true), set onChange(fn) { onChange = fn; } };
}

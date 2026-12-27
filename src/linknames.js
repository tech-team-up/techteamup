import { spawn } from './spawner.js'; // never from the app itself
import { describeEnd, endError, isHostDown, isStopped, runSsh } from './bridge.js';

// Real names for linked files: a Google Doc, Sheet, Slides, Form or Drive link shows
// its file's own name on its chip, and a YouTube link its video's title, instead of "Google Doc"
// on every one. Names are kept in the app's database; one that isn't known yet is fetched in the
// background (batched) and the tasks that showed it refresh when it lands. A name is checked again
// after a day (files get renamed); a file none of our logins can read is asked about again after
// an hour, so sharing it later fixes its chip.

export const NAME_TTL_MS = 24 * 3600_000;
export const UNREADABLE_TTL_MS = 3600_000;
const FAILED_TTL_MS = 5 * 60_000;
const BATCH = 40;

// Asks the agent's host for Drive file names over ssh: its forced command
// (a helper script there) answers `titles <id>...` with
// {"<id>": {"name", "mime"} | {"error": "no_access" | "failed"}}.
export function sshDriveNames({ host, key, timeoutSec = 15, spawnImpl = spawn }) {
  return async (ids) => {
    const { out, end } = await runSsh(spawnImpl, ['-i', key, '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${timeoutSec}`, host, `titles ${ids.join(' ')}`], { timeoutMs: (timeoutSec + 60) * 1000, timeoutSec: timeoutSec + 60 });
    if (end.code !== 0) throw await endError(`file names host answered ${describeEnd(end)}`, end);
    return JSON.parse(out.toString('utf8'));
  };
}

// A YouTube video's title from YouTube's public oEmbed endpoint (no login).
export function youtubeNames({ fetchImpl = globalThis.fetch } = {}) {
  return async (ids) => {
    const out = {};
    for (const id of ids) {
      try {
        const r = await fetchImpl(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}`, { signal: AbortSignal.timeout(8000) });
        if (r.ok) out[id] = { name: (await r.json()).title || '' };
        else out[id] = { error: [401, 403, 404].includes(r.status) ? 'no_access' : 'failed' };
      } catch {
        out[id] = { error: 'failed' };
      }
    }
    return out;
  };
}

export function createLinkNames({ db, drive = null, youtube = null, now = () => Date.now(), onChange = () => {}, log = console } = {}) {
  db.exec('CREATE TABLE IF NOT EXISTS link_names (key TEXT PRIMARY KEY, name TEXT, mime TEXT, status TEXT NOT NULL, checked_at INTEGER NOT NULL)');
  // The first release's table had no type column.
  if (!db.prepare('PRAGMA table_info(link_names)').all().some((c) => c.name === 'mime')) db.exec('ALTER TABLE link_names ADD COLUMN mime TEXT');
  const getRow = db.prepare('SELECT name, mime, status, checked_at FROM link_names WHERE key = ?');
  const putRow = db.prepare('INSERT INTO link_names (key, name, mime, status, checked_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET name = excluded.name, mime = excluded.mime, status = excluded.status, checked_at = excluded.checked_at');
  const keyOf = (f) => (f.fileId ? `drive:${f.fileId}` : f.kind === 'youtube' && f.id ? `yt:${f.id}` : null);
  const readers = { drive, yt: youtube };
  const pending = new Map(); // key -> Set of task ids that showed it
  const inflight = new Map(); // key -> promise
  let timer = null;

  // A Drive name kept before types were (mime NULL) is checked again for its type.
  const stale = (r, key = '') => (r.status === 'ok' && r.mime == null && key.startsWith('drive:')) || now() - r.checked_at > (r.status === 'ok' ? NAME_TTL_MS : r.status === 'no_access' ? UNREADABLE_TTL_MS : FAILED_TTL_MS);

  async function fetchKeys(keys) {
    const byType = {};
    for (const k of keys) (byType[k.slice(0, k.indexOf(':'))] ||= []).push(k.slice(k.indexOf(':') + 1));
    const changed = [];
    for (const [type, ids] of Object.entries(byType)) {
      const read = readers[type];
      if (!read) continue;
      for (let i = 0; i < ids.length; i += BATCH) {
        const part = ids.slice(i, i + BATCH);
        let got = {};
        try {
          got = (await read(part)) || {};
        } catch (e) {
          if (isStopped(e)) return changed; // the app's own restart killed the read: asked again on the next view
          if (!isHostDown(e)) log.error?.(`link names (${type}): ${e.message}`);
        }
        for (const id of part) {
          const r = got[id];
          const before = getRow.get(`${type}:${id}`);
          const status = r?.name ? 'ok' : r?.error === 'no_access' ? 'no_access' : 'failed';
          // A name already known is kept through a failed check (a network blip isn't a rename).
          if (status === 'failed' && before?.status === 'ok') putRow.run(`${type}:${id}`, before.name, before.mime, 'ok', now() - NAME_TTL_MS + FAILED_TTL_MS);
          else putRow.run(`${type}:${id}`, r?.name || null, r?.mime || null, status, now());
          if (!before || before.name !== (r?.name || before.name) || before.status !== status) changed.push(`${type}:${id}`);
        }
      }
    }
    return changed;
  }

  // One lookup at a time: names asked for while one is out wait for the next (a restart that reads
  // many tasks at once makes a few batched calls, not one per task).
  let running = null;
  function flush() {
    timer = null;
    if (running) return;
    const keys = [...pending.keys()].filter((k) => !inflight.has(k)).slice(0, BATCH * 2);
    if (!keys.length) return;
    const tasksOf = new Map(keys.map((k) => [k, pending.get(k)]));
    for (const k of keys) pending.delete(k);
    const run = fetchKeys(keys)
      .then((changed) => {
        const taskIds = new Set();
        for (const k of changed) for (const t of tasksOf.get(k) || []) if (t) taskIds.add(t);
        if (changed.length) onChange([...taskIds]);
        return changed;
      })
      .catch((e) => log.error?.(`link names: ${e.message}`))
      .finally(() => {
        for (const k of keys) inflight.delete(k);
        running = null;
        if (pending.size) flush();
      });
    running = run;
    for (const k of keys) inflight.set(k, run);
  }

  function want(key, taskId) {
    if (!readers[key.slice(0, key.indexOf(':'))]) return;
    if (!pending.has(key)) pending.set(key, new Set());
    pending.get(key).add(taskId ?? null);
    if (!timer) timer = setTimeout(flush, 150);
    timer.unref?.();
  }

  return {
    keyOf,
    // What a link's file is called, as known now: { name, status } or null when never checked.
    // Asks for it (in the background) when it isn't known or is due a fresh check.
    peek(f, taskId = null) {
      const key = keyOf(f);
      if (!key) return null;
      const r = getRow.get(key);
      if (!r || stale(r, key)) want(key, taskId);
      return r ? { name: r.name, mime: r.mime || '', status: r.status } : null;
    },
    // Waits (at most `ms`) for the names of these links that aren't known yet, so a page shows them
    // on its first render; whatever is still out by then lands on a later refresh.
    async ensure(list, ms = 2500, taskId = null) {
      const keys = [...new Set(list.map(keyOf).filter(Boolean))].filter((k) => !getRow.get(k));
      if (!keys.length) return;
      for (const k of keys) want(k, taskId);
      if (timer) {
        clearTimeout(timer);
        flush();
      }
      // Done when every one of them has an answer (or the time is up), whichever lookup brings it.
      const end = Date.now() + ms;
      while (Date.now() < end && keys.some((k) => !getRow.get(k))) await new Promise((r) => setTimeout(r, 40));
    },
  };
}

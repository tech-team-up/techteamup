// Share to TechTeamUp: a share from the phone's share menu, kept on this device until it
// has gone. Used by the service worker (importScripts) and by the share page (public/share.js), so
// there is one way to keep and send a share. Plain script, no imports or exports: it sets
// self.TTUShare.
//
// A share is { id, at, text, files: [{ name, type, size, blob | id }], target, queued, error, seen, me }.
// me is whose it is (set by the share page): every request names them (X-For-Person), and the server refuses it when
// somebody else is signed in, so what one person shared never goes under another's name.
// Sending one does what the message box does: each file is uploaded (PUT /ask/upload, held with no
// task), then the words and the file ids go to the task (POST /t/<ref>/message, the share's id as the
// message receipt, so a retry after a lost answer is the same message) or to the Ask box (POST /ask).
// A file already uploaded keeps its id on the share, so a retry never uploads it twice.
(() => {
  const DB = 'ttu-share';
  const STORE = 'shares';
  let opened = null;
  const open = () =>
    (opened ||= new Promise((resolve, reject) => {
      const r = indexedDB.open(DB, 1);
      r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
      r.onsuccess = () => {
        r.result.onversionchange = () => {
          r.result.close();
          opened = null;
        };
        resolve(r.result);
      };
      r.onerror = () => {
        opened = null;
        reject(r.error);
      };
    }));
  const done = (r) =>
    new Promise((resolve, reject) => {
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  const store = async (mode) => (await open()).transaction(STORE, mode).objectStore(STORE);
  const get = async (id) => done((await store('readonly')).get(id));
  const all = async () => done((await store('readonly')).getAll());
  const put = async (rec) => done((await store('readwrite')).put(rec));
  const del = async (id) => done((await store('readwrite')).delete(id));

  // The words to send: what the sharing app gave, once each. A page shared from a browser comes as
  // its title and address; a message from a chat app as text that may already hold the link.
  function words(title, text, url) {
    const [ti, tx, u] = [title, text, url].map((s) => String(s || '').trim());
    const out = [];
    if (ti && !tx.includes(ti) && ti !== u) out.push(ti);
    if (tx) out.push(tx);
    if (u && !tx.includes(u)) out.push(u);
    return out.join('\n');
  }

  const newId = () => (self.crypto?.randomUUID ? self.crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`);

  // A share as the share menu sent it (the form the manifest describes).
  function fromForm(form) {
    const field = (k) => (typeof form.get(k) === 'string' ? form.get(k) : '');
    const files = form
      .getAll('files')
      .filter((f) => f && typeof f === 'object' && f.size > 0)
      .map((f) => ({ name: f.name || 'file', type: f.type || '', size: f.size, blob: f }));
    // A file's own name given as the share's title is not words to send.
    const title = files.some((f) => f.name === field('title').trim()) ? '' : field('title');
    return { id: newId(), at: Date.now(), text: words(title, field('text'), field('url')), files };
  }

  // One send of a share at a time, across the page and the service worker.
  const lock = (id, fn) => (self.navigator?.locks ? self.navigator.locks.request(`ttu-share-${id}`, fn) : fn());

  // A failed request: 'offline' ones (no connection, or the app restarting) are tried again later.
  async function answer(r) {
    if (r.status === 401 || (r.redirected && new URL(r.url).pathname === '/login')) throw Object.assign(new Error('Sign in to TechTeamUp again, then tap Send.'), { signin: true });
    if ([502, 503, 504].includes(r.status)) throw Object.assign(new Error('TechTeamUp can’t be reached right now.'), { offline: true });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) throw Object.assign(new Error(d.error || 'It could not be sent.'), { status: r.status, other: !!d.otherPerson });
    return d;
  }
  const call = (url, init) =>
    fetch(url, { credentials: 'same-origin', ...init }).catch((e) => {
      throw Object.assign(new Error('You’re offline.'), { offline: true, cause: e });
    });

  // Sends a share to its target. `rec` is the page's own copy, used only when this device keeps
  // nothing (no IndexedDB, e.g. a private window). Answers { ref } (the task it went to), { ask }
  // (the ask it started) or { gone: true } when it had already gone (sent from elsewhere).
  async function send(id, { rec: mine = null } = {}) {
    return lock(id, async () => {
      let rec;
      let kept = true;
      try {
        rec = await get(id);
      } catch {
        kept = false;
        rec = mine;
      }
      if (!rec) return { gone: true };
      if (!rec.target) throw new Error('Pick where it goes first.');
      const from = rec.me ? { 'X-For-Person': rec.me } : {};
      for (const f of rec.files) {
        if (f.id) continue;
        const d = await answer(await call(`/ask/upload?name=${encodeURIComponent(f.name)}`, { method: 'PUT', headers: { 'Content-Type': f.type || 'application/octet-stream', ...from }, body: f.blob }));
        f.id = d.id;
        if (kept) await put(rec).catch(() => {});
      }
      const ids = rec.files.map((f) => f.id);
      const json = { 'Content-Type': 'application/json', Accept: 'application/json', ...from };
      let out;
      if (rec.target.ask) {
        const d = await answer(await call('/ask', { method: 'POST', headers: json, body: JSON.stringify({ text: rec.text || '', files: ids, ...(rec.target.team ? { team: Number(rec.target.team) } : {}) }) }));
        out = { ask: d.later ? `later-${d.later.id}` : d.id }; // held while the agent is away: its own card shows it
      } else {
        const ref = rec.target.ref;
        const d = await answer(await call(`/t/${encodeURIComponent(ref)}/message`, { method: 'POST', headers: json, body: JSON.stringify({ text: rec.text || '', files: ids, receipt: rec.id }) }));
        out = { ref: d.ref || ref };
      }
      if (kept) await del(id).catch(() => {});
      return out;
    });
  }

  self.TTUShare = { get, all, put, del, words, fromForm, send, newId };
})();

// Share to TechTeamUp: the page the phone's share menu opens. It shows what was shared
// (the words, ready to add to, and the files), the tasks it can go to (the most recently active
// first, with Find) and New ask; the owner picks one and taps Send. It then goes exactly as if typed
// into that task's box (or the Ask box), and the app opens on the task (or on the inbox, where the
// ask's card shows it being read, as from the Ask box).
// The share is kept on this device until it has gone (shareout.js). Offline, the page says so; Send
// still works and the share goes by itself once the app can reach the server: from this page while
// it is open, or from the service worker (Background Sync) once it is closed.
import { ME, mineKey, wasMine } from './mine.js';
import './shareout.js';
import { timed } from './net.js';

const S = self.TTUShare;
const root = document.querySelector('[data-share]');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
const CLOCK = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>';
const TASKS = 'share:tasks';
// One with no person on it was made while nobody was signed in, or by an earlier version: in the list only for who was
// signed in when it was made. The one this page was opened for (?k=) is taken as it comes, as they sign in on the way.
const mine = (r) => (r.me ? r.me === ME : wasMine(r.at));
// Background Sync sends a kept share with the app closed. The phone app's web view has none: there it goes when the
// app is next open (app.js flushShares).
const BY_WORKER = 'SyncManager' in window;

if (root && S && ME !== 'nobody') init(); // not on the last person's hidden page (mine.js)

async function init() {
  const box = root.querySelector('.share-text');
  const filesEl = root.querySelector('.share-files');
  const note = root.querySelector('.share-note');
  const list = root.querySelector('.share-tasks');
  const find = root.querySelector('.share-find input');
  const btn = root.querySelector('.share-send');
  let rec = await load();
  if (!rec || (rec.me && rec.me !== ME)) return nothing();
  if (!rec.me) {
    rec.me = ME;
    S.put(rec).catch(() => {});
  }
  let choice = null; // { ref, title } or { ask: true }
  let sending = false;
  let recent = { tasks: [], icons: {} };
  let found = null; // the server's answer for the words in Find
  let online = true;

  // Kept as it is edited, so nothing typed is lost if the app is closed before Send.
  const save = () => S.put(rec).catch(() => {});
  let saveTimer = 0;
  box.value = rec.text || '';
  const grow = () => {
    box.style.height = 'auto';
    box.style.height = `${Math.min(box.scrollHeight + 2, innerHeight * 0.4)}px`;
  };
  grow();
  box.addEventListener('input', () => {
    grow();
    rec.text = box.value;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 300);
    ready();
  });

  // The files: pictures as pictures, anything else as its type and name.
  const urls = [];
  function showFiles() {
    urls.splice(0).forEach((u) => URL.revokeObjectURL(u));
    filesEl.hidden = !rec.files.length;
    filesEl.innerHTML = rec.files
      .map((f, i) => {
        const kind = kindOf(f);
        const rm = `<button type="button" class="share-rm" data-rm="${i}" aria-label="Remove ${esc(f.name)}">×</button>`;
        if (kind === 'image') {
          const src = f.blob ? URL.createObjectURL(f.blob) : f.id ? `/files/${encodeURIComponent(f.id)}/thumb` : '';
          if (f.blob) urls.push(src);
          return `<span class="share-pic"><img src="${esc(src)}" alt="${esc(f.name)}">${rm}</span>`;
        }
        return `<span class="chip-file share-doc"><i class="chip-ext">${esc(extOf(f))}</i><span class="sd-t"><span>${esc(f.name)}</span><small>${esc(size(f.size))}</small></span>${rm}</span>`;
      })
      .join('');
  }
  showFiles();
  filesEl.addEventListener('click', (e) => {
    const b = e.target.closest('[data-rm]');
    if (!b || sending) return;
    const [gone] = rec.files.splice(Number(b.dataset.rm), 1);
    // A file the server already holds for this share (taken in without the service worker) goes too.
    if (gone?.id) fetch(`/uploads/${encodeURIComponent(gone.id)}`, { method: 'DELETE' }).catch(() => {});
    save();
    showFiles();
    ready();
  });

  // Where it goes.
  const row = (t, icons) =>
    `<button type="button" class="share-opt" role="option" aria-selected="${choice?.ref === t.ref}" data-ref="${esc(t.ref)}" data-title="${esc(t.title)}">${icons[t.brand] || ''}<span class="so-t"><span class="so-name">${esc(t.title)}</span><small class="so-s" data-s="${esc(t.status)}">${esc(t.label)}</small></span><span class="so-mark">${CHECK}</span></button>`;
  function showTasks() {
    const words = find.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const has = (t) => words.every((w) => `${t.title} ${t.ref}`.toLowerCase().includes(w));
    const kept = recent.tasks.filter(has);
    const more = found && found.q === find.value.trim() ? found.tasks.filter((t) => !kept.some((m) => m.ref === t.ref)) : [];
    const icons = { ...recent.icons, ...(found?.icons || {}) };
    const all = [...kept, ...more];
    list.innerHTML = all.length
      ? all.map((t) => row(t, icons)).join('')
      : `<p class="share-none">${words.length ? (online ? 'No task matches that.' : 'No task matches that on this phone. More can be found once you’re online.') : online ? '' : 'Your tasks show here once you’re online.'}</p>`;
  }
  function pick(next) {
    choice = next;
    for (const b of root.querySelectorAll('.share-opt')) b.setAttribute('aria-selected', String(next ? (next.ask ? b.hasAttribute('data-ask') && (b.dataset.team || '') === (next.team || '') : b.dataset.ref === next.ref) : false));
    ready();
  }
  root.querySelector('.share-list').addEventListener('click', (e) => {
    const b = e.target.closest('.share-opt');
    if (!b || sending) return;
    pick(b.hasAttribute('data-ask') ? { ask: true, team: b.dataset.team || '' } : { ref: b.dataset.ref, title: b.dataset.title });
  });

  // Recent tasks: this phone's last copy at once, then the server's.
  try {
    recent = JSON.parse(localStorage.getItem(TASKS)) || recent;
  } catch {
    // nothing kept yet
  }
  showTasks();
  fetchTasks('')
    .then((d) => {
      recent = d;
      try {
        localStorage.setItem(TASKS, JSON.stringify(d));
      } catch {
        // storage full: the list still shows
      }
      showTasks();
    })
    .catch(() => {});

  let findTimer = 0;
  find.addEventListener('input', () => {
    showTasks();
    clearTimeout(findTimer);
    const q = find.value.trim();
    if (q.length < 2) return;
    findTimer = setTimeout(() => {
      fetchTasks(q)
        .then((d) => {
          found = { q, ...d };
          showTasks();
        })
        .catch(() => {});
    }, 250);
  });
  find.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      find.blur();
    }
  });

  async function fetchTasks(q) {
    try {
      const r = await timed(`/share/tasks${q ? `?q=${encodeURIComponent(q)}` : ''}`, { headers: { Accept: 'application/json' } });
      if (!r.ok) throw new Error(String(r.status));
      const d = await r.json();
      setOnline(true);
      return d;
    } catch (e) {
      if (e instanceof TypeError || e.name === 'AbortError') setOnline(false); // no connection, or a stalled one
      throw e;
    }
  }

  // What the page says: offline, waiting to send, or why it could not be sent.
  function say(text, tone = '') {
    note.hidden = !text;
    note.textContent = text || '';
    note.className = `share-note${tone ? ` ${tone}` : ''}`;
  }
  function setOnline(on) {
    online = on;
    if (rec.queued) return;
    if (!on) say('You’re offline. Pick where it goes and tap Send: it’s kept on this phone and goes as soon as you’re back online.', 'off');
    else if (note.classList.contains('off')) say('');
  }
  window.addEventListener('offline', () => setOnline(false));
  window.addEventListener('online', () => {
    setOnline(true);
    if (rec.queued) go();
    else if (!recent.tasks.length) fetchTasks('').then((d) => ((recent = d), showTasks())).catch(() => {});
  });
  if (!navigator.onLine) setOnline(false);

  function ready() {
    const has = !!(box.value.trim() || rec.files.length);
    btn.disabled = sending || !choice || !has;
    btn.innerHTML = `<span>${esc(!has ? 'Nothing to send' : !choice ? 'Pick a task' : choice.ask ? 'Send as a new ask' : `Send to ${choice.title}`)}</span>`;
  }
  ready();

  // A share the owner already sent while offline is still waiting: it shows as waiting.
  if (rec.target) {
    pick(rec.target.ask ? { ask: true, team: rec.target.team || '' } : { ref: rec.target.ref, title: rec.target.title || rec.target.ref });
    if (!root.querySelector(`.share-opt[aria-selected="true"]`) && rec.target.ref) {
      recent.tasks = [{ ref: rec.target.ref, title: rec.target.title || rec.target.ref, status: '', label: '', brand: '' }, ...recent.tasks.filter((t) => t.ref !== rec.target.ref)];
      showTasks();
    }
  }
  if (rec.error) {
    say(`It wasn’t sent: ${rec.error} Pick where it goes and tap Send again.`, 'err');
    rec.seen = true; // no page needs to say so again
    save();
  }
  if (rec.queued) go();

  btn.addEventListener('click', () => {
    if (btn.disabled) return;
    rec.text = box.value;
    rec.target = choice.ask ? { ask: true, team: choice.team || '' } : { ref: choice.ref, title: choice.title };
    rec.error = null;
    rec.seen = false;
    go();
  });

  let retry = 0;
  async function go() {
    if (sending) return;
    sending = true;
    clearTimeout(retry);
    root.classList.add('is-sending');
    ready();
    btn.innerHTML = `<i class="spin"></i><span>Sending…</span>`;
    await save();
    try {
      const out = await S.send(rec.id, { rec });
      sent(out.gone ? (rec.target.ask ? { gone: true } : { ref: rec.target.ref }) : out);
    } catch (e) {
      sending = false;
      root.classList.remove('is-sending');
      if (e.offline) {
        // Kept, and sent by itself: from here while open, by the service worker once closed.
        rec.queued = true;
        await save();
        navigator.serviceWorker?.ready.then((reg) => reg.sync?.register('ttu-share')).catch(() => {});
        const to = rec.target.ask ? 'as a new ask' : `to “${rec.target.title}”`;
        say(`${e.message} It’s kept on this phone and goes ${to} by itself ${BY_WORKER ? 'as soon as you’re back online. You can close the app.' : 'once you’re back online and the app is open.'}`, 'off');
        btn.disabled = true;
        btn.innerHTML = `${CLOCK}<span>Sends when you’re back online</span>`;
        root.classList.add('is-sending');
        retry = setTimeout(go, 15000);
        return;
      }
      // Signed out, or somebody else signed in, while this page was open: it goes when its sender is back (app.js
      // flushShares), so it is kept as one to send.
      const away = e.signin || e.other;
      rec.queued = !!away;
      await save();
      say(away ? `${e.signin ? 'You’re signed out.' : e.message} It’s kept on this phone and goes when you next open TechTeamUp signed in.` : e.message, 'err');
      ready();
    }
  }

  // The service worker sent it (this page was waiting in the background): the same as sent here.
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type === 'share-sent' && e.data.id === rec.id) sent(e.data);
  });

  let left = false;
  function sent(out) {
    if (left) return;
    left = true;
    if (out.ask) {
      // The inbox shows the ask's card, linking to its task, as for one sent from the Ask box.
      try {
        const keep = JSON.parse(localStorage.getItem(mineKey('asks')) || '[]');
        keep.push({ id: out.ask, text: rec.text || '', label: rec.files.length === 1 ? rec.files[0].name : rec.files.length ? `${rec.files.length} files` : '', started: Date.now(), state: 'task' });
        localStorage.setItem(mineKey('asks'), JSON.stringify(keep));
      } catch {
        // the ask is filed all the same; it shows in the list once it is a task
      }
      return location.replace('/');
    }
    location.replace(out.ref ? `/t/${encodeURIComponent(out.ref)}` : '/');
  }

  // Shares left unsent for a fortnight are let go (the owner backed out of them). A newer one hides those left since,
  // so this page links to the last of them.
  S.all()
    .then((list) => {
      const left = list.filter((r) => r.id !== rec.id && !r.queued && mine(r)).sort((a, b) => b.at - a.at);
      const old = (r) => Date.now() - r.at > 14 * 86400_000;
      left.filter(old).forEach((r) => S.del(r.id));
      const next = left.find((r) => !old(r));
      if (!next) return;
      const what = (next.text || next.files[0]?.name || '').replace(/\s+/g, ' ').trim();
      const a = document.createElement('a');
      a.className = 'share-left';
      a.href = `/share?k=${encodeURIComponent(next.id)}`;
      a.textContent = `Also not sent yet: ${what.length > 60 ? `${what.slice(0, 60)}…` : what || 'an earlier share'}`;
      note.after(a);
    })
    .catch(() => {});
}

// The share this page is for: kept on the device (?k=), or taken in by the server just now.
async function load() {
  const el = document.getElementById('share-data');
  const k = new URLSearchParams(location.search).get('k');
  if (el) {
    let d;
    try {
      d = JSON.parse(el.textContent);
    } catch {
      return null;
    }
    let rec = await S.get(d.id).catch(() => null);
    if (!rec) {
      rec = { id: d.id, me: ME, at: Date.now(), text: S.words(d.title, d.text, d.url), files: d.files || [] };
      await S.put(rec).catch(() => {});
    }
    // A reload opens the kept share, never the share menu's form again.
    history.replaceState(null, '', `/share?k=${encodeURIComponent(rec.id)}`);
    return rec;
  }
  return k ? S.get(k).catch(() => null) : null;
}

function nothing() {
  root.innerHTML = '<h1 class="headline">Share</h1><p class="empty">Nothing to send here: it has already gone, or nothing was shared. <a href="/">Back to Tasks</a></p>';
}

function kindOf(f) {
  const t = f.type || '';
  if (f.kind) return f.kind;
  if (t.startsWith('image/')) return 'image';
  return '';
}
function extOf(f) {
  const ext = (f.name.match(/\.([a-z0-9]{1,5})$/i)?.[1] || '').toUpperCase();
  if (ext) return ext.slice(0, 4);
  const t = f.type || '';
  return t.startsWith('audio/') ? 'AUD' : t.startsWith('video/') ? 'VID' : t === 'application/pdf' ? 'PDF' : 'FILE';
}
function size(n) {
  if (!n) return '';
  return n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

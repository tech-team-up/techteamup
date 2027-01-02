/* global importScripts */
// TechTeamUp service worker: opens instantly from a cached app shell, shows the
// last-loaded inbox when offline, and shows push notifications (and closes them once
// their task no longer needs the owner). A new version takes over once it has installed
// and the old one is idle (Chrome stops it then; if the page was using it at that instant,
// after its 30 s idle timeout), so a phone that keeps the app open in the background still gets it.
//
// The server stamps this file with its build and the app's files, so every release is a
// new worker. Pages load their scripts and stylesheet from /static/v/<build>/, and every relative
// import resolves inside that build, so a page never runs a new module next to an old one. The
// worker pre-caches its build's files for opening offline; once those are in, older builds' files
// and the pages that would need them are dropped, so everything kept offline is one build.
const BUILD = 'dev';
const FILES = [];
const SHELL = `ttu-shell-${BUILD}`;
const PAGES = 'ttu-pages-v1';
const BUILD_DIR = `/static/v/${BUILD}/`;
const ASSETS = [...FILES.map((f) => BUILD_DIR + f), '/static/brand/ttu-icon.svg', '/static/brand/icon-192.png', '/static/brand/badge-96.png', '/fonts/geist/geist-latin-wght-normal.woff2'];

// Share to TechTeamUp: shares from the phone's share menu are kept on the device until
// they have gone (self.TTUShare). If it can't load, shares go to the server's own /share instead.
try {
  importScripts(`${BUILD_DIR}shareout.js`);
} catch {
  // the server takes shares in
}

self.addEventListener('install', (e) => e.waitUntil(caches.open(SHELL).then((c) => c.addAll(ASSETS)).catch(() => {}).then(() => self.skipWaiting())));

// The build a cached page was rendered by (the page shell carries data-build).
const pageBuild = (res) => res.clone().text().then((html) => html.match(/<html[^>]*\sdata-build="([^"]*)"/)?.[1] || null, () => null);

// A kept page says it is one, so it isn't shown to somebody else who has signed in here since (public/mine.js).
async function asKept(res) {
  const headers = new Headers(res.headers);
  for (const h of ['content-encoding', 'content-length']) headers.delete(h);
  return new Response((await res.text()).replace('<html ', '<html data-kept '), { status: res.status, headers });
}

async function dropOtherBuilds() {
  // The version before this kept every page, /feedback too if it was opened in between.
  const kept = await caches.open(PAGES);
  for (const req of await kept.keys()) if (/^\/feedback(\/|$)/i.test(new URL(req.url).pathname)) await kept.delete(req);
  const shell = await caches.open(SHELL);
  // Only once this build can open offline by itself: a half-done pre-cache keeps the old one.
  if (!(await shell.match(`${BUILD_DIR}app.js`))) return;
  const keys = await caches.keys();
  await Promise.all(keys.filter((k) => k !== SHELL && k !== PAGES).map((k) => caches.delete(k)));
  const pages = await caches.open(PAGES);
  for (const req of await pages.keys()) {
    const res = await pages.match(req);
    if (!res || (await pageBuild(res)) !== BUILD) await pages.delete(req);
  }
}

// The share page opens offline too (a share can arrive with no connection): kept for this build.
const keepPage = (url) =>
  fetch(url, { credentials: 'same-origin', headers: { Accept: 'text/html' } })
    .then((res) => (res.ok && !res.redirected ? caches.open(PAGES).then((c) => c.put(url, res)) : null))
    .catch(() => {});

self.addEventListener('activate', (e) => e.waitUntil(dropOtherBuilds().catch(() => {}).then(() => Promise.all([self.clients.claim(), keepPage('/share')]))));

// Who is signed in here: the person the kept pages were drawn for (they go at sign-out). Nobody when there are none.
const whoHere = () =>
  caches.open(PAGES)
    .then(async (c) => (await c.match('/share')) || c.match('/'))
    .then((r) => (r ? r.text() : ''))
    .then((h) => /<html[^>]*\sdata-me="([^"]*)"/.exec(h)?.[1] || '')
    .catch(() => '');

// A share from the phone's share menu (the manifest's share_target, POST /share): kept on the device
// and the share page opened on it, online or not. If it can't be kept, the server takes it in.
async function takeShare(req) {
  const copy = req.clone();
  try {
    const rec = self.TTUShare.fromForm(await req.formData());
    const me = await whoHere();
    await self.TTUShare.put(me ? { ...rec, me } : rec);
    return Response.redirect(`/share?k=${encodeURIComponent(rec.id)}`, 303);
  } catch {
    return fetch(copy);
  }
}

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (req.method === 'POST' && url.pathname === '/share' && self.TTUShare) return e.respondWith(takeShare(req));
  // The pages kept for opening offline go with the person who signs out.
  if (req.method === 'POST' && url.pathname === '/logout') e.waitUntil(caches.delete(PAGES));
  if (req.method !== 'GET') return;
  // Pages: network first; keep the last good inbox (and other pages) for offline. The copy is
  // taken before the page is handed over: once the browser reads it, it can no longer be copied.
  // The inbox and the share page are kept as one copy each, whatever their query.
  if (req.mode === 'navigate') {
    const key = url.pathname === '/' || url.pathname === '/share' ? url.pathname : req;
    e.respondWith(
      fetch(req)
        .then((res) => {
          // What someone asked support, and the answers, are never kept on the device (src/helpviews.js).
          if (res.ok && !res.redirected && !/^\/feedback(\/|$)/i.test(url.pathname)) {
            const copy = res.clone();
            e.waitUntil(caches.open(PAGES).then((c) => c.put(key, copy)).catch(() => {}));
          }
          return res;
        })
        .catch(() => caches.match(key, { cacheName: PAGES }).then((r) => r || caches.match('/', { cacheName: PAGES })).then((r) => r && asKept(r))),
    );
    return;
  }
  // A build's files never change: from the cache when there, else the network. Only this
  // worker's build is kept; a page from another build gets its files from the network.
  if (url.pathname.startsWith('/static/v/')) {
    // 'dev' (an unreleased checkout) has no fixed files: network first, the cache only offline.
    if (BUILD === 'dev') {
      e.respondWith(fetch(req).catch(() => caches.match(req, { cacheName: SHELL })));
      return;
    }
    e.respondWith(
      caches.open(SHELL).then((c) =>
        c.match(req).then(
          (hit) =>
            hit ||
            fetch(req).then((res) => {
              if (res.ok && url.pathname.startsWith(BUILD_DIR)) c.put(req, res.clone());
              return res;
            }),
        ),
      ),
    );
    return;
  }
  // Icons and fonts: from cache at once, refreshed in the background for next time.
  if (url.pathname.startsWith('/static/') || url.pathname.startsWith('/fonts/')) {
    e.respondWith(
      caches.open(SHELL).then((c) =>
        c.match(req).then((hit) => {
          const fresh = fetch(req).then((res) => {
            if (res.ok) c.put(req, res.clone());
            return res;
          });
          if (!hit) return fresh;
          fresh.catch(() => {}); // offline: the cached copy serves, the refresh waits for next time
          return hit;
        }),
      ),
    );
  }
});

// Notifications are tagged with their task's ref. The app remembers which ones each device shows
// (this worker reports the tray whenever it changes), and when a task no longer needs the owner it
// sends a clear-up push ({ type: 'clear', tags }) that closes them here. Open pages also send a
// 'sync' message with the tasks that still need the owner, so anything else in the tray goes, and
// every alert carries `open` (the tags still wanted) so stale ones close when it is shown.
// Chrome rule: a push must never leave the tray empty, or Chrome counts it as silent and
// soon shows its own "This site has been updated in the background" notice. The app only sends a
// clear-up while another notification will still be showing, and a clear-up here never closes the
// last one either (the app's view of the tray can be a moment behind).
const FORCED_TAG = 'user_visible_auto_notification';

async function reportTray(gone) {
  const sub = await self.registration.pushManager.getSubscription();
  if (!sub) return;
  const all = (await self.registration.getNotifications()).map((n) => n.tag);
  const tags = all.filter((t) => t && t !== gone && t !== FORCED_TAG);
  await fetch('/push/shown', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint, tags, forced: all.includes(FORCED_TAG) }) }).catch(() => {});
}

// Close this device's notifications: those named, and (given the list of tasks still needing the
// owner) every other one. Inside a push (`push`), at least one notification always stays showing.
async function closeTray({ tags = [], open = null, push = false } = {}) {
  const keep = Array.isArray(open) ? new Set(open.map(String)) : null;
  const all = await self.registration.getNotifications();
  // Chrome's own notice goes first, so if one must stay it is one of ours.
  const go = all.filter((n) => n.tag === FORCED_TAG || tags.includes(n.tag) || (keep && !keep.has(n.tag))).sort((a, b) => (b.tag === FORCED_TAG) - (a.tag === FORCED_TAG));
  if (push && go.length && go.length === all.length) go.pop();
  go.forEach((n) => n.close());
}

const tellPages = (msg) => self.clients.matchAll({ type: 'window' }).then((list) => list.forEach((c) => c.postMessage(msg)));

self.addEventListener('push', (e) => {
  let d;
  try {
    d = e.data.json();
  } catch {
    d = { title: 'TechTeamUp', body: e.data?.text() || '' };
  }
  if (d.type === 'clear') {
    const tags = Array.isArray(d.tags) ? d.tags.map(String) : [];
    e.waitUntil(Promise.all([closeTray({ tags, push: true }).then(() => reportTray()), tellPages({ type: 'push' })]));
    return;
  }
  // An urgent request stays on screen until it is handled and buzzes even if one is already showing.
  const urgent = d.urgent ? { requireInteraction: true, renotify: true, vibrate: [200, 100, 200, 100, 200] } : {};
  e.waitUntil(
    Promise.all([
      self.registration
        .showNotification(d.title || 'TechTeamUp', { body: d.body, tag: d.tag, ...urgent, ...(d.image ? { image: d.image } : {}), ...(Array.isArray(d.actions) && d.actions.length ? { actions: d.actions.slice(0, 2) } : {}), data: { url: d.url || '/', ...(d.urgent ? { urgent: d.urgent } : {}), ...(d.card ? { card: d.card } : {}) }, icon: '/static/brand/icon-192.png', badge: '/static/brand/badge-96.png' })
        // Anything else showing that no longer needs the owner closes now this one is up.
        .then(() => (Array.isArray(d.open) ? closeTray({ open: [...d.open, d.tag].filter(Boolean), push: true }) : null))
        .then(() => reportTray()),
      // Open pages refresh their lists straight away.
      tellPages({ type: 'push', url: d.url }),
    ]),
  );
});

// An open page: { type: 'sync', open: [refs still needing the owner], here: ref of the task on screen }.
self.addEventListener('message', (e) => {
  if (e.data?.type !== 'sync') return;
  const tags = e.data.here ? [String(e.data.here)] : [];
  e.waitUntil(closeTray({ tags, open: e.data.open }).then(() => reportTray()));
});

// Shares sent while offline: sent once the connection is back, here so it happens with the
// app closed (Background Sync 'ttu-share'), or when an open page asks ('share-flush'). An open page
// waiting on one is told; with no page on screen a notification says where it went. A share the
// server refuses (the task has gone, say) is kept, and the notification opens it to pick again. Pages are told of
// every refused one until it has been opened (share.js sets seen): with the app on screen, and in the phone app, whose
// web view shows no notifications of a worker's, nothing else would say so.
async function shareNotice(title, url) {
  const wins = await self.clients.matchAll({ type: 'window' });
  if (wins.some((w) => w.visibilityState === 'visible')) return;
  await self.registration.showNotification(title, { tag: 'share', icon: '/static/brand/icon-192.png', badge: '/static/brand/badge-96.png', data: { url } }).catch(() => {});
}

async function flushShares() {
  const S = self.TTUShare;
  if (!S) return;
  let later = false;
  for (const rec of (await S.all()).filter((r) => r.queued && r.target)) {
    try {
      const out = await S.send(rec.id);
      if (out.gone) continue;
      await tellPages({ type: 'share-sent', id: rec.id, ...out });
      await shareNotice(out.ask ? 'Sent as a new ask' : `Sent to ${rec.target.title || 'the task'}`, out.ask ? '/' : `/t/${encodeURIComponent(out.ref)}`);
    } catch (err) {
      if (err.offline) {
        later = true;
        continue;
      }
      // Signed out, or somebody else signed in: it stays theirs, and goes the next time they open the app.
      if (err.other) continue;
      if (err.signin) {
        await shareNotice('Sign in to TechTeamUp to send what you shared', '/');
        continue;
      }
      await S.put({ ...rec, queued: false, error: err.message }).catch(() => {});
      await shareNotice(`Not sent: ${err.message}`, `/share?k=${encodeURIComponent(rec.id)}`);
    }
  }
  for (const r of await S.all()) if (r.error && !r.queued && !r.seen) await tellPages({ type: 'share-refused', id: r.id, me: r.me || '', what: (r.text || r.files[0]?.name || '').replace(/\s+/g, ' ').slice(0, 80) });
  if (later) throw new Error('still offline'); // the browser runs the sync again later
}

self.addEventListener('sync', (e) => {
  if (e.tag === 'ttu-share') e.waitUntil(flushShares());
});
self.addEventListener('message', (e) => {
  if (e.data?.type === 'share-flush') e.waitUntil(flushShares().catch(() => {}));
  // Signing out took the kept Share page: back, now somebody is signed in.
  if (e.data?.type === 'share-flush') e.waitUntil(caches.match('/share', { cacheName: PAGES }).then((r) => r || keepPage('/share')));
  if (e.data?.type === 'new-person') e.waitUntil(caches.delete(PAGES).then(() => Promise.all(['/', '/share'].map(keepPage))));
});

self.addEventListener('notificationclose', (e) => e.waitUntil(reportTray(e.notification.tag)));

// A button on the notification (Approve, Snooze until tomorrow): done here, without opening the app, through the same
// address the task page's button uses. If it can't be done (signed out, offline, already answered), the task opens.
const ACTIONS = { approve: 'approve', snooze: 'snooze' };

// Open the app on a task, on screen first. On Android, while Chrome itself is not on screen, a tap on a
// notification puts up an invisible Chrome screen over the home screen until this worker's handling is done (up to 8
// seconds); every touch on it shows "Processing notification" and does nothing. That screen is only in front until
// the app's window is, so nothing that waits on the network (a page load, a report) may come before the window is on
// screen: the open app is brought forward at once and then moved to the task; with none open, a window opens there.
// A page in a voice call's frame is not a window of its own (public/call.js): only top-level windows count.
// The window is asked first whether it moves to the task itself: during a call it opens the task in the
// call's frame, since loading a new page over the call would end it. A page that doesn't answer within
// ASK_MS (not one of the app's pages) is moved the ordinary way.
const ASK_MS = 400;
function pageMoves(c, url) {
  return new Promise((resolve) => {
    const ch = new MessageChannel();
    const t = setTimeout(() => resolve(false), ASK_MS);
    ch.port1.onmessage = (e) => {
      clearTimeout(t);
      resolve(!!e.data?.handled);
    };
    try {
      c.postMessage({ type: 'open-url', url }, [ch.port2]);
    } catch {
      clearTimeout(t);
      resolve(false);
    }
  });
}
function openUrl(url) {
  const target = new URL(url, self.location.origin).href;
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((all) => {
    const list = all.filter((w) => w.frameType !== 'nested');
    const c = list.find((w) => w.url === target) || list.find((w) => w.focused) || list.find((w) => w.visibilityState === 'visible') || list[0];
    if (!c) return self.clients.openWindow(url);
    return c.focus().then(
      (w) => {
        const win = w || c;
        if (win.url === target) return win;
        return pageMoves(win, url).then((moved) => (moved ? win : win.navigate(url).catch(() => self.clients.openWindow(url))));
      },
      () => self.clients.openWindow(url),
    );
  });
}

// Straight after an answer from the notification, what happens now: a quiet notification
// for a few seconds ("On it: ringing you now"), then it goes by itself. The tap's handling ends once it is
// showing, never after the wait: while it runs Android keeps Chrome's invisible screen over the home screen
//. If the worker is stopped before the timer, the next push or the app opening tidies it away.
function urgentAck(id, d) {
  const title = d?.doing ? `On it: ${d.doing}` : d?.answer === "Can't now" ? 'Noted: not now' : `Sent to ${d?.from || 'the assistant'}`;
  const tag = `urgent-ack-${id}`;
  return self.registration
    .showNotification(title, { tag, silent: true, icon: '/static/brand/icon-192.png', badge: '/static/brand/badge-96.png', data: { url: '/' } })
    .then(() => {
      setTimeout(() => self.registration.getNotifications({ tag }).then((list) => list.forEach((n) => n.close())).catch(() => {}), 5000);
    })
    .catch(() => {});
}

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = e.notification.data?.url || '/';
  const ref = e.notification.tag;
  // An urgent request's answer button (u0, u1): answered here, through the same address as the page's
  // buttons. If it can't be (signed out, offline, out of time), the app opens on the request.
  const u = e.notification.data?.urgent;
  const pick = /^u(\d)$/.exec(e.action || '');
  if (u && pick && Array.isArray(u.options) && u.options[Number(pick[1])] != null) {
    e.waitUntil(
      fetch(`/u/${encodeURIComponent(u.id)}/answer`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ answer: u.options[Number(pick[1])], via: 'notification' }) })
        .then((r) => (r.ok ? r.json().catch(() => ({})).then((d) => Promise.all([reportTray(ref), tellPages({ type: 'push' })]).then(() => urgentAck(u.id, d))) : openUrl(url)))
        .catch(() => openUrl(url)),
    );
    return;
  }
  if (e.action && ACTIONS[e.action] && ref) {
    e.waitUntil(
      fetch(`/t/${encodeURIComponent(ref)}/${ACTIONS[e.action]}`, { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(e.action === 'snooze' ? { snooze: 'on' } : { card: e.notification.data?.card }) })
        .then(async (r) => {
          // Approved with a message on it still unread: it stays open for that, so the task is shown.
          if (!r.ok || (await r.json().catch(() => ({}))).words_first) return openUrl(url);
          return Promise.all([reportTray(ref), tellPages({ type: 'push' })]);
        })
        .catch(() => openUrl(url)),
    );
    return;
  }
  // The app comes up first; the tray report goes alongside and never holds it back.
  e.waitUntil(Promise.all([openUrl(url), reportTray(ref)]));
});

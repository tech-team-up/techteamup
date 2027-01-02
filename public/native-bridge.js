/*
 * native-bridge.js - the one script a web app needs inside the shared app shell (tomwattsca/app-shell).
 * In a normal browser every function is a no-op, so the website is unchanged.
 * Plain ES2018, no build step and no imports: hosted apps load it with <script src>, bundled apps
 * import a vendored copy (scripts/vendor-bridge.sh keeps copies identical).
 *
 * NativeBridge.init({
 *   pushRegisterUrl: '/api/native/push-token',   // POSTed {platform, token, app, kind}; cookie or bearer auth via fetchAuth
 *   fetchAuth: async () => ({ Authorization: 'Bearer ...' }), // optional extra headers for bridge requests
 *   apiOrigin: 'https://app.example.com',          // bundled apps: where relative URLs for the bridge go
 *   onNavigate: (pathWithQuery, opts) => {},       // open a path inside the app (notification tap, emailed link);
 *                                                  // opts.replace: swap the current screen instead of adding one (back)
 *   backSelector: '[data-native-back]',            // the screen's own back control; Android back presses it
 *   canGoBackInApp: () => false,                   // single-page apps: true when the app's router has a screen to go back to
 *   home: '/',                                     // path (or function) of the app's first screen: back from a top screen
 *   isHome: () => boolean,                         //   goes there, and back from it puts the app away like any Android app
 *   onBack: () => false,                           // optional: return true when the app handled the back press itself
 *   onPush: (state) => {},                         // what became of this phone's registration, at every start and after
 *                                                  // enablePush(): { ok: true, answer: <the server's JSON> } or
 *                                                  // { ok: false, at: 'phone' | 'server' | 'network', error }
 *   onResume: () => {},                            // app came back to the foreground (after a system-browser sign-in)
 *   updates: { canPrompt, hasUnsent },             // the 'new version in the store' prompt (on by default; false = off):
 *                                                  // canPrompt() false while the app is busy, hasUnsent() true while work waits to send
 *                                                  // words: { 'Later': 'Plus tard', ... } for an app in another language. {name} is the app
 * })
 *
 * Apps whose server is chosen in the app (app-shell runtimeOrigin, e.g. TechTeamUp): NativeBridge.serverChoice() is
 * true there, and NativeBridge.changeServer() goes back to the app's server chooser (show a 'Change server' link only
 * when serverChoice() is true). Elsewhere serverChoice() is false and changeServer() resolves 'unsupported'.
 */
(function (root) {
  'use strict';
  var cap = root.Capacitor;
  var native = !!(cap && cap.isNativePlatform && cap.isNativePlatform());
  var P = native ? cap.Plugins : {};
  var cfg = {};
  var started = false;

  /** This prompt's own words, in the app's language when it gives them */
  function W(k) { var w = cfg.updates && cfg.updates.words; return ((w && w[k]) || k).replace('{name}', (cfg.updates && cfg.updates.name) || W.app || ''); }
  function platform() { return native ? cap.getPlatform() : 'web'; }
  function abs(url) { if (!url) return url; if (/^[a-z]+:/i.test(url)) return url; return (cfg.apiOrigin || '') + url; }
  function sameApp(u) {
    try { var x = new URL(u, location.href); return x.origin === location.origin || (cfg.apiOrigin && x.origin === cfg.apiOrigin) || (cfg.linkHosts || []).indexOf(x.host) >= 0; } catch (e) { return false; }
  }
  /** Our own server, the only place our sign-in is ever sent */
  function mine(u) {
    try { var x = new URL(u, location.href); return x.origin === location.origin || (!!cfg.apiOrigin && x.origin === cfg.apiOrigin) || (x.protocol === 'https:' && (cfg.linkHosts || []).indexOf(x.host) >= 0); } catch (e) { return false; }
  }
  function headers(extra) {
    var h = { 'Content-Type': 'application/json' };
    return Promise.resolve(cfg.fetchAuth ? cfg.fetchAuth() : {}).then(function (a) { return Object.assign(h, a || {}, extra || {}); });
  }

  /* ---------- downloads: save on the phone, then the share sheet ---------- */
  // A file is written to the phone in pieces as it arrives, so its size is limited by the phone's space and not by the
  // app's memory. Anything slow shows a bar with how far it has got, and anything that fails says so and what to do.
  // The copy sits in the app's own cache only for as long as the share needs it:
  //  - a failed or stopped download is cleared at once, and so is a shared file on an iPhone, which says when the share is over;
  //  - Android says only that the person is back in the app, and the app they chose can still be reading, so a shared
  //    file goes KEEP_MS after that. If the app is closed first, it goes the next time the app is opened.
  // A clear-up the phone refuses is tried again every half minute while the app is open, and at its next start.
  var DOWNLOADS = 'native-downloads'; // the one folder, inside the app's cache, that downloads are ever written to
  var PIECE = 1536 * 1024;            // bytes a write; must divide by 3, so each piece is whole base64
  var SILENCE_MS = 2 * 60 * 1000;     // nothing arriving for this long is a lost connection (Cloudflare itself waits about as long for a server)
  var KEEP_MS = 10 * 60 * 1000;
  var SHARED_KEY = 'native-downloads:shared'; // folder -> when it was last in the share sheet
  var OLD_KEY = 'native-downloads:old-cleared'; // set once the loose copies of earlier versions are gone
  var jobs = {}, line = Promise.resolve(), sharing = null, box = null, sweeping = null, sweepAt = 0;
  var using = {}; // folders this page is writing, sharing, or keeping for Try again: never cleared under it

  function blobToBase64(blob) {
    return new Promise(function (ok, no) {
      var r = new FileReader();
      r.onload = function () { ok(String(r.result).split(',')[1] || ''); };
      r.onerror = function () { no(r.error); };
      r.readAsDataURL(blob);
    });
  }
  function filenameFrom(res, fallback) {
    var cd = res.headers && res.headers.get && res.headers.get('content-disposition');
    var m = cd && /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(cd);
    var n = m && m[1];
    try { n = n && decodeURIComponent(n); } catch (e) { /* a plain name with a % in it */ }
    return n || fallback || 'download';
  }
  function safeName(n) { // # and % too: the phone reads the saved file's address as a link
    n = String(n || '').replace(/[\\/:*?"<>|#%\u0000-\u001f]+/g, '_').replace(/^[.\s]+/, '').trim();
    if (n.length > 120) { var x = /\.[a-z0-9]{1,8}$/i.exec(n); x = x ? x[0] : ''; n = n.slice(0, 120 - x.length) + x; }
    return n || 'download';
  }
  // No file name or address in the error itself: it can reach a log, and a file is often named after a person
  function failed(kind, more) { return Object.assign(new Error('download failed: ' + kind), { kind: kind }, more || {}); }
  function onPhone(p) { return Promise.resolve(p).catch(function () { throw failed('phone'); }); }
  function removeFolder(dir) { return within(Promise.resolve(P.Filesystem.rmdir({ path: dir, directory: 'CACHE', recursive: true })), 5000).then(function () { return true; }, function () { return false; }); }
  function idOf(dir) { return dir.split('/').pop(); }
  function noop() {}

  /** Resolves when it is all over: true once the file was in the share sheet, false if not. The person has been told by then. */
  function saveAndShare(url, filename) {
    if (box && box.kind === 'failed') box.close(); // they have moved on, or are asking for it again
    if (jobs[url]) return jobs[url]; // tapped again while it is on its way
    var j = { url: url, name: safeName(filename) };
    // A blob:/data: file is opened at once, in the same tick as the tap: pages commonly revoke the object URL straight
    // after a.click(), and a later read of a revoked URL fails. (Opening it doesn't copy it into memory.)
    if (/^(blob|data):/.test(url)) { j.blob = fetch(url).then(function (r) { return r.blob(); }); j.blob.catch(noop); }
    var p = line.then(function () { return run(j); }); // one at a time: a phone has one share sheet
    jobs[url] = p;
    line = p.then(function () { if (jobs[url] === p) delete jobs[url]; }, noop);
    return p;
  }
  async function run(j) {
    var again = false;
    for (;;) {
      // each try has its own record, so work left over from a stopped one can't mistake the next for itself
      j = { url: j.url, name: j.name, blob: j.blob, file: j.file, dir: j.dir, got: 0, total: 0, state: 'getting', why: null, last: Date.now() };
      var e = await attempt(j);
      if (!e) return true;
      if (e.kind === 'stopped') return false;
      if (e.kind === 'elsewhere') return true;
      console.error('[native-bridge] ' + e.message + (e.status ? ' ' + e.status : ''));
      if (e.kind === 'share' && again) await discard(j); // the kept copy failed twice: the next try downloads it afresh
      again = e.kind === 'share' && !!j.file;
      if (!(await askAgain(j, e))) { await discard(j); return false; }
    }
  }
  /** One try, start to finish -> nothing, or what went wrong */
  async function attempt(j) {
    var began = Date.now(), tick = began, awake = null, work = null;
    j.stop = new AbortController();
    // whatever is being waited for (the sign-in, the server, the phone), a stop ends the wait
    var stopped = new Promise(function (ok, no) { j.stopWaiting = function () { no(failed(j.why)); }; }); stopped.catch(noop);
    // no screen lock part way through: a phone that locks stops the app, and the download with it
    if (root.navigator.wakeLock) Promise.resolve().then(function () { return root.navigator.wakeLock.request('screen'); }).then(function (l) { if (j.state === 'getting') awake = l; else l.release(); }).catch(noop);
    // off the network with nothing arriving for a few seconds is a lost signal; a phone moving between networks blinks off
    var offAt = 0, offline = function () { offAt = Date.now(); }, online = function () { offAt = 0; };
    root.addEventListener('offline', offline); root.addEventListener('online', online);
    var watch = setInterval(function () {
      var now = Date.now();
      if (now - tick > 10000) j.last = now; // the app was asleep, not the connection
      tick = now;
      if (offAt && now - Math.max(offAt, j.last) > 4000 && !j.blob) end(j, 'network');
      else if (now - j.last > SILENCE_MS) end(j, j.blob || j.writing ? 'phone' : 'network');
      else if (now - began > 600) showProgress(j);
    }, 300);
    try {
      if (!j.file) { work = toPhone(j); j.file = await Promise.race([work, stopped]); }
      j.state = 'sharing'; clearInterval(watch); hideBox();
      await onScreen(); // Android refuses to open the share sheet for an app that isn't on the screen
      await share(j);
      return null;
    } catch (e) {
      e = e.kind ? e : failed('phone');
      j.state = 'over'; hideBox();
      if (e.kind !== 'share') {
        var d = j.dir, ended = !work, rest = Promise.resolve(work).then(noop, noop).then(function () { ended = true; });
        await within(rest, 3000).catch(noop); // a write under way would put the folder back
        if (!ended) rest.then(function () { if (d && j.wrote) clearAway(d); });
        await discard(j);
      }
      return e;
    } finally {
      clearInterval(watch); root.removeEventListener('offline', offline); root.removeEventListener('online', online);
      if (awake) Promise.resolve(awake.release()).catch(noop);
    }
  }
  function end(j, why) { if (j.state === 'getting' && !j.why) { j.why = why; j.stop.abort(); j.stopWaiting(); } }
  function forget(id) { var s = store(SHARED_KEY) || {}; delete s[id]; store(SHARED_KEY, s); }
  function clearAway(dir) { forget(idOf(dir)); return removeFolder(dir).then(function (gone) { delete using[idOf(dir)]; if (!gone) sweepIn(30000); }); }
  function discard(j) { var d = j.dir, wrote = j.wrote || j.file; j.dir = null; j.file = null; return d && wrote ? clearAway(d) : Promise.resolve(); }
  function onScreen() {
    return new Promise(function (ok) {
      if (document.visibilityState !== 'hidden') return ok();
      document.addEventListener('visibilitychange', function f() { if (document.visibilityState !== 'hidden') { document.removeEventListener('visibilitychange', f); ok(); } });
    });
  }

  /** The server's answer, or a failure that says what went wrong */
  async function ask(j) {
    var own = mine(j.url), h = own ? await headers() : {}, res; // our sign-in goes to our own server only
    delete h['Content-Type'];
    if (j.why) throw failed(j.why);
    try { res = await fetch(j.url, { credentials: own ? 'include' : 'omit', headers: h, signal: j.stop.signal }); } catch (e) {
      // another site's file that it won't hand to a page: the phone's browser can still get it
      if (!own && !j.why && root.navigator.onLine !== false) {
        try { await openExternal(j.url); } catch (x) { throw failed('refused', { status: 0 }); }
        throw failed('elsewhere');
      }
      throw failed('network');
    }
    var type = String(res.headers.get('content-type') || '').toLowerCase();
    if (res.status !== 200) { // 206 is a part of a file, 204 is none
      var said = '';
      if (own && res.status < 500 && type.indexOf('json') > 0) { try { var d = await within(res.json(), 5000); said = (d.error && d.error.message) || d.error || d.message; } catch (e) { /* no words from the server */ } }
      said = typeof said === 'string' && /^[A-Z][^{}<>[\]]{10,200}$/.test(said) && said.indexOf(' ') > 0 ? said : ''; // a sentence for people, not a code
      throw failed('refused', { status: res.status, said: said });
    }
    var asked = j.name; j.name = safeName(filenameFrom(res, asked));
    // a page (the sign-in one, or one saying something is wrong) must never be saved under the file's name
    if (type.indexOf('text/html') === 0 && !/\.html?$/i.test(/\.[a-z0-9]{1,8}$/i.test(asked) ? asked : j.name)) throw failed('refused', { status: res.redirected ? 401 : 0 });
    // the size is only the file's own when it isn't packed for the journey, and another origin doesn't say if it is
    if (res.type === 'basic' && !res.headers.get('content-encoding')) j.total = Number(res.headers.get('content-length')) || 0;
    return res;
  }

  /** Writes the file to the phone a piece at a time -> { uri, name } */
  async function toPhone(j) {
    var res = null, blob = null;
    if (j.blob) { try { blob = await j.blob; } catch (e) { throw failed('read'); } j.total = blob.size; } else res = await ask(j);
    if (j.why) throw failed(j.why);
    var stamp = Date.now(); if (stamp <= toPhone.last) stamp = toPhone.last + 1; toPhone.last = stamp; // one folder each
    j.dir = DOWNLOADS + '/' + stamp; using[stamp] = true;
    var path = j.dir + '/' + j.name, uri = null, wrote = 0, tail = new Blob([]);
    async function write(piece) {
      var data; try { data = await blobToBase64(piece); } catch (e) { throw failed('read'); }
      if (j.why) throw failed(j.why);
      j.writing = j.wrote = true;
      if (uri === null) uri = (await onPhone(P.Filesystem.writeFile({ path: path, data: data, directory: 'CACHE', recursive: true }))).uri;
      else await onPhone(P.Filesystem.appendFile({ path: path, data: data, directory: 'CACHE' }));
      j.writing = false; tail = new Blob([tail.slice(-ZIP_END), piece]).slice(-ZIP_END);
      wrote += piece.size; j.last = Date.now();
      if (blob) j.got = wrote;
    }
    if (res && !(res.body && res.body.getReader)) { // a web view too old to hand the file over as it arrives
      try { blob = await res.blob(); } catch (e) { throw failed(j.why || 'network'); }
      if (j.total && blob.size < j.total) throw failed('network');
    }
    if (blob) {
      for (var at = 0; at < blob.size || uri === null; at += PIECE) await write(blob.slice(at, at + PIECE));
    } else {
      var from = res.body.getReader(), held = [], size = 0, part;
      do {
        try { part = await from.read(); } catch (e) { throw failed(j.why || 'network'); }
        if (part.value) { held.push(part.value); size += part.value.length; j.got += part.value.length; j.last = Date.now(); }
        if (size >= PIECE || part.done) {
          var all = new Blob(held), pos = 0;
          while (size - pos >= PIECE) { await write(all.slice(pos, pos + PIECE)); pos += PIECE; }
          if (part.done && (pos < size || uri === null)) { await write(all.slice(pos)); pos = size; }
          held = pos < size ? [all.slice(pos)] : []; size -= pos;
        }
      } while (!part.done);
      if (j.total && j.got < j.total) throw failed('network'); // cut short, whatever the web view says
    }
    // a server that stops in the middle can still end its answer tidily; a zip says in its last bytes that it is whole
    if (/\.zip$/i.test(j.name) && !(await endsAsZip(tail, wrote))) throw failed(blob && !res ? 'read' : 'network');
    var st = await onPhone(P.Filesystem.stat({ path: path, directory: 'CACHE' }));
    if (j.why) throw failed(j.why);
    if (Number(st.size) !== wrote) throw failed('phone');
    root.__lastNativeDownload = { name: j.name, bytes: wrote, uri: uri };
    return { uri: uri, name: j.name };
  }
  toPhone.last = 0;

  var ZIP_END = 65557; // the closing record (22 bytes) and the longest comment it can carry
  /** Its closing record is there, and the list of contents that record points to fits in front of it */
  async function endsAsZip(tail, size) {
    var b = new Uint8Array(await new Response(tail).arrayBuffer()), v = new DataView(b.buffer);
    for (var i = b.length - 22; i >= 0; i--) if (b[i] === 80 && b[i + 1] === 75 && b[i + 2] === 5 && b[i + 3] === 6 && i + 22 + v.getUint16(i + 20, true) === b.length) {
      var end = size - b.length + i, length = v.getUint32(i + 12, true), from = v.getUint32(i + 16, true);
      return length === 0xffffffff || from === 0xffffffff || (from + length <= end && (length > 0 || end === 0)); // ffffffff: a very large zip, which says it elsewhere
    }
    return false;
  }

  async function share(j) {
    var id = idOf(j.dir), answer;
    using[id] = true; note(id); // noted before too: the app can be closed with the sheet open
    var back = new Promise(function (ok) { sharing = { at: Date.now(), over: ok }; });
    try { answer = P.Share.share({ title: j.name, files: [j.file.uri] }); Promise.resolve(answer).catch(noop); await Promise.race([answer, back]); } catch (e) {
      if (!/cancel/i.test(String(e && e.message))) throw failed('share');
    } finally { sharing = null; }
    // Android also answers 'canceled' when the chosen app opened as a small window over this one, so both endings wait
    if (platform() === 'ios') return discard(j);
    note(id); delete using[id]; sweepIn(KEEP_MS + 1000);
  }
  function note(id) { var s = store(SHARED_KEY) || {}; s[id] = Date.now(); store(SHARED_KEY, s); }
  function sweepIn(ms) { // the soonest one asked for wins
    var at = Date.now() + ms; if (sweepAt && sweepAt <= at) return;
    clearTimeout(sweeping); sweepAt = at; sweeping = setTimeout(sweep, ms);
  }
  // Clears copies nothing needs any more: shared ones past their time, part files left when the app was closed in the
  // middle, and, once, what versions of this script before this folder left loose in the cache.
  async function sweep() {
    sweepAt = 0;
    var next = Infinity;
    function due(at) { var t = at + KEEP_MS - Date.now(); if (!(t > 0 && t <= KEEP_MS)) return true; next = Math.min(next, t + 1000); return false; }
    async function list(path) { return (await P.Filesystem.readdir({ path: path, directory: 'CACHE' })).files || []; }
    try {
      var top = await list('');
      if (!store(OLD_KEY)) {
        for (var f of top) {
          if (f.type === 'file' && /^download$|\.(pdf|png|jpe?g|gif|webp|heic|csv|tsv|xlsx?|docx?|pptx?|zip|txt|json|html?|xml|ics|vcf|eml|mp3|m4a|wav|webm|mp4|mov)$/i.test(f.name) && due(f.mtime)) {
            await Promise.resolve(P.Filesystem.deleteFile({ path: f.name, directory: 'CACHE' })).catch(function () { next = Math.min(next, 30000); });
          }
        }
        if (next === Infinity) store(OLD_KEY, 1);
      }
      if (top.some(function (x) { return x.name === DOWNLOADS; })) {
        for (var d of await list(DOWNLOADS)) {
          // one never noted as shared, and not this page's, was left by a page or an app that was closed part way
          var at = (store(SHARED_KEY) || {})[d.name]; // read now: a share may have ended while this was looking
          if (using[d.name] || (at && !due(at))) continue;
          if (!(await removeFolder(DOWNLOADS + '/' + d.name))) { next = Math.min(next, 30000); continue; }
          forget(d.name);
        }
      }
    } catch (e) { next = 30000; }
    if (next < Infinity) sweepIn(next);
  }

  function T(k, v) { var w = cfg.updates && cfg.updates.words; return ((w && w[k]) || k).replace(/\{(\w+)\}/g, function (m, n) { return v && v[n] !== undefined ? v[n] : m; }); }
  function titled(j, known, unknown) { return /.\.[a-z0-9]{1,8}$/i.test(j.name) ? T(known, { file: j.name }) : T(unknown); } // a name only when it is one
  function inMB(n) { return n < 1e6 ? Math.max(1, Math.round(n / 1e3)) + ' KB' : n < 1e9 ? (n / 1e6).toFixed(n < 1e7 ? 1 : 0) + ' MB' : (n / 1e9).toFixed(1) + ' GB'; }
  function hideBox() { if (box) { clearInterval(box.timer); box.remove(); box = null; } }
  // A box at the bottom of the screen. It sits inside an open dialog, because a page behind one can't be tapped.
  function showBox(j, kind, title, close) {
    hideBox();
    var d = dark(); box = make('div', 'pointer-events:auto;position:fixed;left:12px;right:12px;max-width:520px;margin:0 auto;z-index:2147483000;border-radius:14px;box-shadow:0 6px 24px rgba(0,0,0,.28);background:' + (d ? '#2a313c' : '#fff') + ';border:1px solid ' + (d ? '#465061' : '#d9dee6'));
    box.job = j; box.kind = kind; box.close = close; box.setAttribute('data-native-download', kind);
    ['pointerdown', 'mousedown', 'touchstart', 'focusin', 'click'].forEach(function (n) { box.addEventListener(n, function (e) { e.stopPropagation(); }); }); // not a tap outside the app's own dialog
    var inner = make('div', FONT + 'padding:14px 12px 12px 16px;color:' + (d ? '#fff' : '#14181f'));
    var head = make('div', 'font-size:16px;line-height:1.35;font-weight:600;padding-right:8px;overflow-wrap:anywhere', title); head.setAttribute('role', kind === 'failed' ? 'alert' : 'status');
    box.words = make('div', 'font-weight:400;font-size:15px;line-height:1.4;padding:4px 8px 0 0;color:' + (d ? '#d5dae2' : '#434b57'));
    box.row = make('div', 'display:flex;justify-content:flex-end;gap:4px;padding-top:10px');
    inner.appendChild(head); inner.appendChild(box.words);
    if (kind === 'progress') {
      box.track = make('div', 'height:6px;border-radius:3px;overflow:hidden;margin:10px 8px 0 0;background:' + (d ? '#465061' : '#e3e7ed'));
      box.fill = make('div', 'height:100%;width:0;border-radius:3px;background:' + (up.opts.accent || (d ? '#fff' : '#14181f'))); box.track.appendChild(box.fill); inner.appendChild(box.track);
    }
    inner.appendChild(box.row); box.attachShadow({ mode: 'open' }).appendChild(inner);
    seat(); box.timer = setInterval(seat, 1000);
    return d;
  }
  function seat() { // a page that redraws itself can't lose the box
    if (!box) return;
    var open = document.querySelectorAll('dialog[open]'), home = document.body;
    for (var i = 0; i < open.length; i++) try { if (open[i].matches(':modal')) home = open[i]; } catch (e) { home = open[i]; /* a web view too old to know */ }
    if (box.parentNode !== home) { home.appendChild(box); placeBar(box); }
  }
  function showProgress(j) {
    if (j.state !== 'getting' || j.why) return;
    if (!box || box.kind !== 'progress' || box.job !== j) {
      var d = showBox(j, 'progress', j.blob ? titled(j, 'Saving {file}', 'Saving your file') : titled(j, 'Downloading {file}', 'Downloading your file'), function () { end(j, 'stopped'); hideBox(); }); box.title = j.name;
      box.row.appendChild(button(T('Cancel'), false, d, box.close));
    } else if (box.title !== j.name) { hideBox(); return showProgress(j); } // the server gave the file its real name
    box.words.textContent = (!j.got ? T('Getting it ready.') : j.total ? T('{size} of {all}.', { size: inMB(j.got), all: inMB(j.total) }) : T('{size} so far.', { size: inMB(j.got) })) + ' ' + T('Stay on this screen until it finishes.');
    box.track.style.display = j.total ? '' : 'none'; box.fill.style.width = (j.total ? Math.min(100, j.got / j.total * 100) : 0) + '%';
  }
  /** Says what went wrong and what to do -> true to try again. Stays until they answer. */
  function askAgain(j, e) {
    var s = e.status, again = true, words;
    if (e.said) words = e.said + (/[.!?]$/.test(e.said) ? '' : '.');
    else if (e.kind === 'network') words = T('The connection dropped before it finished. Check your signal and try again. If it is a big file, download it on a computer instead.');
    else if (e.kind === 'phone') words = T('Your phone could not save it. It may be short of space. Free some up and try again, or download it on a computer.');
    else if (e.kind === 'share') words = T('Your phone reported a problem while saving or sending it. Check whether it arrived, then try again if it did not. If that does not work, close the app and open it again.');
    else if (e.kind === 'read') { words = T('The app could not read it. Open it again, then try once more.'); }
    else if (s === 401) words = T('You are signed out. Sign in again, then download it.');
    else if (s === 403 || s === 404 || s === 410) words = T('You may not have access to it, or it may have been removed.');
    else if (s === 429) words = T('It has been asked for too many times. Wait a few minutes and try again.');
    else words = T('Something went wrong at our end. Try again in a few minutes, or download it on a computer.');
    if (e.kind === 'read' || s === 401 || s === 403 || s === 404 || s === 410) again = false;
    return new Promise(function (ok) {
      // a copy kept for Try again isn't kept for longer than a shared one: after that it downloads again
      var keep = j.file ? setTimeout(function () { discard(j); }, KEEP_MS) : 0;
      function answer(yes) { return function () { clearTimeout(keep); hideBox(); if (!yes) delete jobs[j.url]; ok(yes); }; }
      var d = showBox(j, 'failed', e.kind === 'share' ? titled(j, '{file} may not have been saved', 'Your file may not have been saved') : titled(j, '{file} was not saved', 'Your file was not saved'), answer(false));
      box.words.textContent = words;
      box.row.appendChild(button(T('Close'), !again, d, box.close));
      if (again) box.row.appendChild(button(T('Try again'), true, d, answer(true)));
      placeBar(box);
    });
  }
  function isDownload(a) {
    return a.hasAttribute('download') || /^(blob|data):/.test(a.href) || a.hasAttribute('data-native-download');
  }

  /* ---------- links: other sites open in the system browser ---------- */
  function openExternal(url) { return P.Browser ? P.Browser.open({ url: url }) : P.App.openUrl({ url: url }); }

  function onLinkClick(e, inFrame) {
    if (e.defaultPrevented) return;
    var a = e.target && e.target.closest && e.target.closest('a[href]');
    if (!a) return;
    if (isDownload(a)) { e.preventDefault(); report(saveAndShare(a.href, a.getAttribute('download'))); return; }
    var href = a.href;
    if (/^https?:/i.test(href) && !sameApp(href)) { e.preventDefault(); openExternal(href); return; }
    if (/^https?:/i.test(href) && (inFrame || a.target === '_blank')) { e.preventDefault(); openInApp(href); return; }
    // mail, phone and text links in a frame: hand them to the page, whose navigation the shell sends to the phone's
    // own app (a frame's navigation to them goes nowhere)
    if (inFrame && /^(mailto|tel|sms):/i.test(href)) { e.preventDefault(); root.location.href = href; }
  }
  function wireFrame(fr) {
    var d; try { d = fr.contentDocument; } catch (err) { return; }
    if (!d || d.__nativeBridgeLinks) return;
    d.__nativeBridgeLinks = true;
    d.addEventListener('click', function (e) { onLinkClick(e, true); }, true);
  }

  function installClicks() {
    var origClick = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (isDownload(this)) { report(saveAndShare(this.href, this.getAttribute('download'))); return; }
      return origClick.call(this);
    };
    document.addEventListener('click', function (e) { onLinkClick(e, false); }, true);
    // Links inside frames on the page (an e-mail body is a sandboxed same-origin frame). A tap there never reaches
    // the page's listener, and a sandboxed frame can't open a window in a web view, so such links did nothing.
    // Every same-origin frame gets the same handling as the page, as each one loads. Cross-origin frames can't be
    // reached (and don't need to be): they are whole other sites.
    document.addEventListener('load', function (e) { if (e.target && e.target.tagName === 'IFRAME') wireFrame(e.target); }, true);
    Array.prototype.forEach.call(document.querySelectorAll('iframe'), wireFrame);
    var origOpen = root.open;
    root.open = function (url, target, features) {
      if (url && /^(blob|data):/.test(String(url))) { report(saveAndShare(String(url), 'download')); return null; }
      if (url && /^https?:/i.test(String(url)) && !sameApp(String(url))) { openExternal(String(url)); return null; }
      if (url && /^https?:|^\//i.test(String(url))) { if (sameApp(String(url))) openInApp(String(url)); else openExternal(new URL(String(url), location.href).href); return null; }
      return origOpen ? origOpen.call(root, url, target, features) : null;
    };
    if (P.Printer) {
      root.print = function () { report(P.Printer.printWebView({ name: document.title || 'Print' })); };
    }
  }
  // A same-app page asked for a new window. There is no tab bar or back button around a web view, so
  // files (API/upload URLs, documents) go to the share sheet and app pages open as an in-app route.
  function looksLikeFile(u) { return /^\/(api|uploads|files|media)\//.test(u.pathname) || /^\/[^/]+\/(media|files|uploads)\//.test(u.pathname) || /[?&]download=1(&|$)/.test(u.search) || /\.(pdf|png|jpe?g|gif|webp|heic|csv|xlsx?|docx?|zip|txt)$/i.test(u.pathname); }
  function openInApp(url) {
    var u; try { u = new URL(url, location.href); } catch (e) { return; }
    var name = decodeURIComponent(u.pathname.split('/').pop() || 'download');
    if (looksLikeFile(u)) { report(saveAndShare(u.href, name)); return; }
    // Any other app address asked for as a new window can still be a file made on request (a quote's PDF at
    // /documents/<id>/pdf): a web view shows nothing at all for a file, so ask the server what it is first and
    // share a file; a page (or no answer within a few seconds) opens as a screen as before.
    var done = false;
    function go() { if (!done) { done = true; navigate(u.href); } }
    var timer = setTimeout(go, 4000);
    (mine(u.href) ? headers() : Promise.resolve({})).then(function (h) {
      delete h['Content-Type'];
      return fetch(u.href, { method: 'HEAD', credentials: mine(u.href) ? 'include' : 'omit', headers: h });
    }).then(function (r) {
      clearTimeout(timer);
      if (done) return;
      var type = String(r.headers.get('content-type') || '').toLowerCase();
      var disp = String(r.headers.get('content-disposition') || '').toLowerCase();
      if (r.ok && ((type && type.indexOf('text/html') < 0) || disp.indexOf('attachment') === 0)) {
        done = true;
        if (name.indexOf('.') < 0 && type.indexOf('/pdf') > 0) name = 'document.pdf';
        report(saveAndShare(u.href, name));
      } else go();
    }, function () { clearTimeout(timer); go(); });
  }
  function report(p) { return Promise.resolve(p).catch(function (e) { console.error('[native-bridge]', e); }); }

  /* ---------- notifications ---------- */
  var pushToken = null;
  function pushState(s) { try { if (cfg.onPush) cfg.onPush(s); } catch (e) { console.error('[native-bridge] onPush', e); } }
  function pushFailed(e) {
    console.error('[native-bridge] push registration', e);
    pushState({ ok: false, at: 'phone', error: String((e && (e.error || e.message)) || e || '').slice(0, 200) });
  }
  function sendToken(kind, token) {
    if (!cfg.pushRegisterUrl || !token) return Promise.resolve();
    return headers().then(function (h) {
      return fetch(abs(cfg.pushRegisterUrl), { method: 'POST', credentials: 'include', headers: h,
        body: JSON.stringify({ platform: platform(), token: token, kind: kind, app: cfg.app || '' }) });
    }).then(function (r) {
      if (!cfg.onPush || kind !== 'alert') return null;
      if (!r.ok) { pushState({ ok: false, at: 'server', error: String(r.status) }); return null; }
      return r.json().catch(function () { return null; }).then(function (j) { pushState({ ok: true, answer: j }); });
    }).catch(function (e) {
      console.error('[native-bridge] push token', e);
      if (kind === 'alert') pushState({ ok: false, at: 'network', error: String((e && e.message) || e).slice(0, 200) });
    });
  }
  function enablePush() {
    if (!native || !P.PushNotifications) return Promise.resolve('unsupported');
    return P.PushNotifications.checkPermissions().then(function (s) {
      return s.receive === 'prompt' || s.receive === 'prompt-with-rationale' ? P.PushNotifications.requestPermissions() : s;
    }).then(function (s) {
      if (s.receive !== 'granted') return s.receive;
      return P.PushNotifications.register().catch(pushFailed).then(function () { return 'granted'; });
    });
  }
  function installPush() {
    if (!P.PushNotifications) return;
    // Android: one named channel for the app's notifications (the server sends channel_id 'alerts');
    // without it Android files them under a generic "Miscellaneous" channel.
    if (platform() === 'android' && P.PushNotifications.createChannel) {
      report(P.PushNotifications.createChannel({ id: 'alerts', name: cfg.channelName || 'Notifications', description: cfg.channelDescription || '', importance: 4, visibility: 1, vibration: true }));
    }
    listen(P.PushNotifications, 'registration', function (t) { pushToken = t.value; sendToken('alert', t.value); });
    listen(P.PushNotifications, 'registrationError', pushFailed);
    listen(P.PushNotifications, 'pushNotificationActionPerformed', function (a) {
      var d = (a && a.notification && a.notification.data) || {};
      if (d.url) navigate(d.url);
    });
    // Already granted earlier: register silently on every start so a changed token reaches the server.
    P.PushNotifications.checkPermissions().then(function (s) { if (s.receive === 'granted') return P.PushNotifications.register().catch(pushFailed); }).catch(function (e) { console.error('[native-bridge] push permission', e); });
  }

  /* ---------- native event listeners that survive the page start ---------- */
  // Capacitor clears every native listener when a page starts loading (Bridge.reset() in onPageStarted). That callback
  // reaches the app's main thread asynchronously, so on a page opened from a notification or link (a navigation that
  // races the launch page) it can land AFTER this page registered its listeners and silently wipe them: Android back
  // then fell through to the WebView's own go-back, notification taps and app links went unheard. listen() keeps
  // each listener and attaches it again once the page has settled (load, +1 s, +3 s, page show, app resume).
  // The new registration goes on before the old one comes off, and the old one only after a round trip to the phone.
  // Capacitor drops whatever is still on its way to a listener the moment the page removes it, so taking the old one off
  // first lost the link or notification tap that had just opened the app: it stopped at its start screen. While both are
  // on, one event arrives twice, the old registration's copy first, and the second copy is skipped.
  var subs = [];
  function roundTrip() {
    if (!P.App || !P.App.getInfo) return Promise.resolve();
    return new Promise(function (done) { setTimeout(done, 2000); P.App.getInfo().then(done, done); });
  }
  function attach(rec) {
    var old, seen = null, on = {};
    rec.q = (rec.q || Promise.resolve())
      .then(function () {
        old = rec.h; rec.h = null;
        seen = rec.seen = old ? [] : null;           // events the old registration handles while both are on
        rec.now = on;
        return rec.plugin.addListener(rec.event, function (e) {
          var key = JSON.stringify(e === undefined ? null : e);
          if (rec.now !== on) { if (rec.seen) rec.seen.push(key); }
          else if (seen) { var i = seen.indexOf(key); if (i >= 0) { seen.splice(i, 1); return; } }
          rec.fn(e);
        });
      })
      .then(function (h) { rec.h = h; return old ? roundTrip() : null; })
      .then(function () { return old && old.remove ? old.remove() : null; })
      .catch(function (e) { console.error('[native-bridge] listener ' + rec.event, e); })
      .then(function () { seen = rec.seen = null; });
    return rec.q;
  }
  function listen(plugin, event, fn) {
    if (!plugin || !plugin.addListener) return null;
    var rec = { plugin: plugin, event: event, fn: fn, h: null, q: null, now: null, seen: null };
    subs.push(rec);
    attach(rec);
    return rec;
  }
  function relisten() { subs.forEach(attach); }
  var settleTimers = [];
  function settle() {
    settleTimers.forEach(clearTimeout);
    relisten();
    settleTimers = [setTimeout(relisten, 1000), setTimeout(relisten, 3000)];
  }
  function installRelisten() {
    if (document.readyState === 'complete') settle(); else root.addEventListener('load', settle);
    root.addEventListener('pageshow', function (e) { if (e.persisted) settle(); });
  }

  /* ---------- emailed links and notification taps open inside the app ---------- */
  // A path on the app's own site, whatever arrived. Links from outside (the app's own scheme, which any web page or app
  // may open, and app links) can carry a path that starts '//' or '/\\' (or slashes split by a tab or newline, which the
  // URL parser drops): handed to the page's navigation that is a protocol-relative address, and the app left for
  // another site. Such paths keep one leading slash and stay on the app's site.
  function ownPath(p) {
    p = String(p == null ? '' : p).replace(/[\t\n\r]/g, '');
    return p.charAt(0) === '/' || p.charAt(0) === '\\' ? p.replace(/^[\/\\]+/, '/') : p;
  }
  function navigate(url) {
    var path = url;
    // The app's own link scheme (<appId>://<any host>/<path>): a path inside the app. Used by the way back
    // from the phone's browser and by the screen-by-screen test walks.
    var own = /^([a-z][a-z0-9+.-]*):\/\/[^/]*(\/[\s\S]*)?$/i.exec(String(url));
    if (own && !/^(https?|mailto|tel|sms)$/i.test(own[1])) path = own[2] || '/';
    else try { var u = new URL(url, location.href); if (sameApp(u.href)) path = u.pathname + u.search + u.hash; else return openExternal(u.href); } catch (e) { /* relative */ }
    path = ownPath(path);
    if (cfg.onNavigate) cfg.onNavigate(path); else location.assign(path);
  }
  function installAppLinks() {
    if (!P.App) return;
    listen(P.App, 'appUrlOpen', function (e) { if (e && e.url) navigate(e.url); });
    listen(P.App, 'resume', function () { settle(); if (cfg.onResume) cfg.onResume(); });
  }

  /* ---------- Android back (button and gesture) ---------- */
  // The web view's own "go back" is not enough: a screen opened by script (a notification tap, an emailed link) has
  // no tap behind it, and Chromium marks the entry before it as skippable, so the default handler finds nothing to go
  // back to and the press does nothing. Instead, in order: the app's own handler, an open dialog, then (except on a
  // first screen) the screen's own back control (the parent the app already defines, e.g. conversation -> inbox) or the
  // app router's history, then the app's first screen, and from a first screen the app is put away as Android does.
  function visible(el) {
    if (!el || !el.getClientRects || !el.getClientRects().length) return false;
    var cs = getComputedStyle(el);
    return cs.visibility !== 'hidden' && cs.display !== 'none';
  }
  function first(sel) {
    var all = sel ? document.querySelectorAll(sel) : [];
    for (var i = 0; i < all.length; i++) if (visible(all[i])) return all[i];
    return null;
  }
  function samePath(a, b) {
    try {
      var x = new URL(a, location.href), y = new URL(b, location.href);
      return x.pathname.replace(/\/+$/, '') === y.pathname.replace(/\/+$/, '') && x.search === y.search;
    } catch (e) { return false; }
  }
  function go(path, replace) {
    if (cfg.onNavigate) cfg.onNavigate(path, { replace: !!replace });
    else if (replace) location.replace(path); else location.assign(path);
  }
  // An overlay that ignores Back must not trap the person: the next press on it carries on with back. "The next press"
  // means it stayed up since the last one. Pages open the same element again and again, so once it has gone from the
  // screen it is forgotten, and opened again it closes on Back like the first time. (Looked at after the press, not in
  // it: a panel may fade out first, and one that opens itself again as it closes still counts as ignoring Back.)
  var OVERLAY = 'dialog[open], [aria-modal="true"]';
  var lastOverlay = null, overlayWatch = null;
  function forgetOverlay() { clearInterval(overlayWatch); overlayWatch = lastOverlay = null; }
  function closeOverlay() {
    var o = first(OVERLAY), ignored = !!o && o === lastOverlay;
    forgetOverlay();
    if (!o || ignored) return false;
    lastOverlay = o;
    overlayWatch = setInterval(function () { if (!o.matches(OVERLAY) || !visible(o)) forgetOverlay(); }, 100);
    var t = o.contains(document.activeElement) ? document.activeElement : o;
    t.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true }));
    if (o.tagName === 'DIALOG' && o.open && o.close) o.close();
    return true;
  }
  function pressBack(ctl) {
    var a = ctl.closest && ctl.closest('a[href]');
    if (a && /^https?:/i.test(a.href) && sameApp(a.href)) {
      // Follow the link in place of the current screen, unless the app's own click handling took it (history.back,
      // a router link): then the app decides. Back never leaves a screen behind to come "back" to.
      var after = function (e) {
        root.removeEventListener('click', after, false);
        if (e.defaultPrevented) return;
        e.preventDefault();
        var u = new URL(a.href, location.href);
        go(u.pathname + u.search + u.hash, true);
      };
      root.addEventListener('click', after, false);
      setTimeout(function () { root.removeEventListener('click', after, false); }, 0);
    }
    ctl.click();
  }
  // A back press that lands where it started (history pointing at a page that redirects back, e.g. a sign-in page
  // after signing in) must never leave back doing nothing: the next press skips straight to the first screen / away.
  var lastBack = null;
  function goBack(canGoBack) {
    if (up.wall) { report(P.App.minimizeApp()); return 'away'; }
    if (box) { box.close(); return 'download'; } // Cancel while it downloads, Close once it failed: leaving the page would drop it silently
    if (cfg.onBack && cfg.onBack({ canGoBack: !!canGoBack }) === true) return 'app';
    if (closeOverlay()) return 'overlay';
    var here = location.pathname + location.search;
    var stuck = !!lastBack && lastBack.here === here && Date.now() - lastBack.at < 15000;
    lastBack = { here: here, at: Date.now() };
    var home = typeof cfg.home === 'function' ? cfg.home() : (cfg.home || '/');
    var atHome = cfg.isHome ? cfg.isHome() : samePath(location.href, home);
    if (!stuck && !atHome) {
      var ctl = first(cfg.backSelector || '[data-native-back]');
      if (ctl) { pressBack(ctl); return 'control'; }
      if (cfg.canGoBackInApp && cfg.canGoBackInApp()) { history.back(); return 'history'; }
    }
    if (home && !atHome) { go(home, true); return 'home'; }
    // the first screen: put the app away, as Android does
    lastBack = null;
    report(P.App.minimizeApp ? P.App.minimizeApp() : P.App.exitApp());
    return 'away';
  }
  function installBack() {
    if (!P.App || platform() !== 'android') return;
    listen(P.App, 'backButton', function (e) { goBack(e && e.canGoBack); });
  }

  /* ---------- native write journal (kept outside the web view's storage) ---------- */
  var J = 'write-journal';
  var journal = {
    put: function (id, entry) {
      if (!native) return Promise.resolve();
      return P.Filesystem.writeFile({ path: J + '/' + encodeURIComponent(id) + '.json', directory: 'DATA', encoding: 'utf8', recursive: true,
        data: JSON.stringify({ id: id, at: new Date().toISOString(), entry: entry }) });
    },
    remove: function (id) {
      if (!native) return Promise.resolve();
      return P.Filesystem.deleteFile({ path: J + '/' + encodeURIComponent(id) + '.json', directory: 'DATA' }).catch(function () {});
    },
    list: function () {
      if (!native) return Promise.resolve([]);
      // Look for the folder in its parent first: stat/readdir of a folder that isn't there yet (nothing journalled so
      // far) fails with OS-PLUG-FILE-0008, and Capacitor writes every failed plugin call to the console, where the
      // app's error log records it as a fault. Listing the data folder itself never fails.
      return P.Filesystem.readdir({ path: '', directory: 'DATA' }).then(function (top) {
        var has = ((top && top.files) || []).some(function (f) { return (typeof f === 'string' ? f : f.name) === J; });
        return has ? P.Filesystem.readdir({ path: J, directory: 'DATA' }) : { files: [] };
      }).then(function (r) {
        return Promise.all(r.files.map(function (f) {
          var name = typeof f === 'string' ? f : f.name;
          return P.Filesystem.readFile({ path: J + '/' + name, directory: 'DATA', encoding: 'utf8' })
            .then(function (x) { try { return JSON.parse(x.data); } catch (e) { return null; } });
        }));
      }).then(function (xs) { return xs.filter(Boolean).sort(function (a, b) { return a.at < b.at ? -1 : 1; }); })
        .catch(function () { return []; });
    },
  };

  /* ---------- live updates for bundled apps (applied only with nothing unsent) ---------- */
  // Switching bundle reloads the web view at the bundle's first page, so the screen the person was on would be lost:
  // a conversation opened from a notification tap ended on the app's start screen, because the tap's page change (or
  // the app coming back to the front) is when a waiting update is applied. The place is kept just before the switch
  // and put back as the new bundle starts, before the app's router reads the address.
  var PLACE_KEY = 'native-bridge:place';
  var PLACE_MS = 2 * 60 * 1000;
  function keepPlace() {
    try { root.localStorage.setItem(PLACE_KEY, JSON.stringify({ path: location.pathname + location.search + location.hash, at: Date.now() })); } catch (e) { /* storage off: nothing to keep */ }
  }
  function restorePlace() {
    var kept = null;
    try { kept = JSON.parse(root.localStorage.getItem(PLACE_KEY) || 'null'); root.localStorage.removeItem(PLACE_KEY); } catch (e) { return; }
    if (!kept || typeof kept.path !== 'string' || kept.path.charAt(0) !== '/' || kept.path.charAt(1) === '/') return;
    var age = Date.now() - kept.at;
    if (!(age >= 0 && age < PLACE_MS)) return;
    // only where the switch lands (the bundle's first page): a page opened since then stays as it is
    if (!/^\/(index\.html)?$/.test(location.pathname) || location.pathname + location.search + location.hash === kept.path) return;
    try { history.replaceState(history.state, '', kept.path); } catch (e) { /* ignore */ }
  }
  // opts: { manifestUrl, currentVersion, hasUnsent: async () => boolean }
  // The manifest is { version, url, checksum }. A newer bundle is downloaded and kept; it is only
  // switched to (which reloads the page) when hasUnsent() says nothing is waiting to send. Never
  // queued with next(): the updater would apply it at the next cold start without asking.
  function checkForUpdate(opts) {
    var U = P.CapacitorUpdater;
    if (!native || !U) return Promise.resolve('unsupported');
    return fetch(abs(opts.manifestUrl), { cache: 'no-store' }).then(function (r) { return r.ok ? r.json() : null; }).then(function (m) {
      if (!m || !m.version || !m.url || m.version === opts.currentVersion) return 'current';
      return U.list().then(function (l) {
        var got = (l.bundles || []).filter(function (b) { return b.version === m.version && (b.status === 'success' || b.status === 'pending'); })[0];
        return got || U.download({ url: abs(m.url), version: m.version, checksum: m.checksum });
      }).then(function (b) {
        return Promise.resolve(opts.hasUnsent ? opts.hasUnsent() : false).then(function (unsent) {
          if (unsent) return 'waiting-unsent';
          keepPlace();
          return U.set({ id: b.id }).then(function () { return 'applied'; });
        });
      });
    }).catch(function (e) { console.error('[native-bridge] update', e); return 'error'; });
  }

  // Keyboard only on a tap, as in Safari: a field focused by the page itself (autofocus on load, a page opened from
  // a notification) would otherwise open the keyboard straight away in the app and cover the form.
  function installFocusGuard() {
    var lastTouch = 0;
    var mark = function () { lastTouch = Date.now(); };
    document.addEventListener('touchstart', mark, true);
    document.addEventListener('pointerdown', mark, true);
    document.addEventListener('keydown', mark, true);
    document.addEventListener('focusin', function (e) {
      var el = e.target;
      if (!el || !el.matches || !el.matches('input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]), textarea, [contenteditable=""], [contenteditable=true]')) return;
      // keyboard.js giving a box its keyboard back after Chrome's spelling pop-up closed it
      // refocuses it seconds after the tap: that is the owner's tap, not the page focusing a field.
      if (el.dataset && el.dataset.keyboardBack) return;
      if (Date.now() - lastTouch > 1000) el.blur();
    }, true);
    // a field the page focused before the app glue started
    var a = document.activeElement;
    if (a && a !== document.body && a.matches && a.matches('input, textarea')) a.blur();
  }

  /* ---------- apps whose server is chosen in the app ---------- */
  // The shell's ShellServer plugin (shared/runtime) exists only in those apps. change() forgets the saved server (it
  // stays in the chooser's recent list) and restarts the app on its bundled chooser.
  function serverChoice() { return !!(native && P.ShellServer && P.ShellServer.change); }
  function changeServer() {
    if (!serverChoice()) return Promise.resolve('unsupported');
    return Promise.resolve(P.ShellServer.change()).then(function () { return 'changed'; });
  }

  /* ---------- a newer version of the app in the store ---------- */
  // The web side of an app updates by itself; the installed app (its native side, and everything in an app or game that
  // ships its own code) only changes through the store. This asks people whose installed app is behind the store to
  // update. It is part of init(), so an app gets it with no code of its own, and it reaches versions installed long ago
  // because it travels with the web side. Nothing here runs in a browser.
  //  - What is on sale: Google Play answers for this very phone where the build has the AppUpdate plugin; older Android
  //    builds use the version feed (app-shell version-feed/), which reads the public Play page; an iPhone asks Apple.
  //  - A small bar at the bottom with Update and Later. Later hides it for a week. It waits while a field is in use,
  //    something was typed on this screen, a dialog is open, or the app says it is busy.
  //  - Android with the plugin downloads in the background and then offers Restart; otherwise Update opens the store page.
  //  - A version older than the feed's `minimum` gets a full screen instead, only while online, only when the store has
  //    the newer version for this phone, and never while something is waiting to send.
  // No answer from the store or the feed means no prompt.
  // init({ updates: false }) turns it off; init({ updates: { canPrompt: () => bool, hasUnsent: async () => bool,
  //   blockSelector: 'css', accent: '#hex' } }) tunes it. A page that doesn't use init (a game) calls updates.start(opts).
  var FEED = 'https://wdc-app-versions.pages.dev/v1/';
  var LATER_KEY = 'native-update:later', FOUND_KEY = 'native-update:found';
  var LATER_MS = 7 * 24 * 60 * 60 * 1000, RECHECK_MS = 60 * 60 * 1000;
  var up = { on: false, opts: {}, info: null, found: null, state: 'idle', touched: '', bar: null, wall: null, busy: false };

  function newer(a, b) { // is version a newer than b? Numbers part by part: 1.0.10 is newer than 1.0.9
    var x = String(a || '').split('.'), y = String(b || '').split('.');
    if (!/^\d+(\.\d+)*$/.test(String(a || '')) || !/^\d+(\.\d+)*$/.test(String(b || ''))) return false;
    for (var i = 0; i < Math.max(x.length, y.length); i++) { var d = Number(x[i] || 0) - Number(y[i] || 0); if (d) return d > 0; }
    return false;
  }
  function store(k, v) { try { if (v === undefined) return JSON.parse(root.localStorage.getItem(k) || 'null'); root.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage off */ } return null; }
  function within(p, ms) { return Promise.race([Promise.resolve(p), new Promise(function (ok, no) { setTimeout(function () { no(new Error('no answer')); }, ms); })]); }

  function get(url) {
    // the shell's own HTTP client: no cross-site rules, and a site's content policy need not name the address
    if (!P.CapacitorHttp || !P.CapacitorHttp.get) return Promise.resolve(null);
    return within(P.CapacitorHttp.get({ url: url, connectTimeout: 8000, readTimeout: 8000 }), 12000)
      .then(function (r) { var d = r && r.status === 200 ? r.data : null; return typeof d === 'string' ? JSON.parse(d) : d; }).catch(function () { return null; });
  }
  function askFeed() {
    return get(FEED + encodeURIComponent(up.info.id) + '?platform=' + platform()).then(function (f) {
      if (!f || !f.lookup || f.off) return f;
      return get(f.lookup).then(function (a) { // iPhone: Apple's own answer, asked by the phone, for its country
        var x = a && a.results && a.results[0];
        if (x && x.bundleId === up.info.id) { f.latest = x.version; f.settled = Date.now() - Date.parse(x.currentVersionReleaseDate) >= 24 * 60 * 60 * 1000; }
        return f;
      });
    });
  }
  function askPlay() {
    if (platform() !== 'android' || !P.AppUpdate || !P.AppUpdate.getAppUpdateInfo) return Promise.resolve(undefined);
    // a copy Google Play didn't install can't be updated by it: the call fails and nobody is asked
    return within(P.AppUpdate.getAppUpdateInfo(), 12000).catch(function () { return null; });
  }
  // -> { version, how: 'flexible' | 'store' | 'restart', url, required } or null
  function decide(feed, play) {
    var f = feed || {}, below = !!(f.minimum && newer(f.minimum, up.info.version));
    if (below && f.latest && newer(f.minimum, f.latest)) below = false; // the store has nothing new enough yet
    if (f.off) return null;
    if (play !== undefined) {
      if (!play) return null;
      if (play.installStatus === 11) return { how: 'restart', required: below };
      if (play.updateAvailability !== 2) return null;
      return { how: play.flexibleUpdateAllowed ? 'flexible' : 'store', url: f.url, required: below, version: f.latest };
    }
    if (!f.latest || !newer(f.latest, up.info.version)) return null;
    if (!below && !f.settled) return null;
    return { how: 'store', url: f.url, required: below, version: f.latest };
  }
  function checkStore(force) {
    if (!up.on || up.busy || up.state === 'downloading' || root.navigator.onLine === false) return Promise.resolve(up.found);
    var kept = store(FOUND_KEY);
    // the last answer is good for an hour, so a site that loads a page per tap doesn't ask each time; a required update
    // is never taken from it
    if (!force && kept && kept.v === up.info.version && Date.now() - kept.at < RECHECK_MS && Date.now() >= kept.at && !(kept.found && kept.found.required)) {
      up.found = kept.found; render(); return Promise.resolve(up.found);
    }
    up.busy = true;
    return Promise.all([askFeed(), askPlay()]).then(function (r) {
      up.found = decide(r[0], r[1]);
      if (r[0] || r[1]) store(FOUND_KEY, { at: Date.now(), v: up.info.version, found: up.found });
    }).catch(function () { up.found = null; }).then(function () { up.busy = false; render(); return up.found; });
  }

  function inField() {
    var a = document.activeElement;
    return !!(a && a !== document.body && a.matches && a.matches('input:not([type=checkbox]):not([type=radio]):not([type=button]):not([type=submit]), textarea, select, [contenteditable=""], [contenteditable=true]'));
  }
  // A cookie notice still waiting for its answer: one thing at a time at the bottom of the screen.
  function noticeUp() {
    var all = document.querySelectorAll('[id*="cookie" i], [class*="cookie" i], [id*="consent" i], [class*="consent" i], [aria-label*="cookie" i]');
    for (var i = 0; i < all.length; i++) if (getComputedStyle(all[i]).position === 'fixed' && visible(all[i])) return true;
    return false;
  }
  function screenKey() { return location.pathname + location.search; }
  function quiet() { // is this a moment to ask?
    if (box || document.visibilityState === 'hidden' || inField() || up.touched === screenKey()) return false;
    if (first('dialog[open], [aria-modal="true"]') || first(up.opts.blockSelector) || noticeUp()) return false;
    try { return !up.opts.canPrompt || up.opts.canPrompt() !== false; } catch (e) { return false; }
  }
  function unsent() { return within(up.opts.hasUnsent ? up.opts.hasUnsent() : false, 5000).catch(function () { return true; }); }
  function snoozed() { var t = store(LATER_KEY); return typeof t === 'number' && Date.now() >= t && Date.now() - t < LATER_MS; }

  function openStore() {
    // Outside addresses set on the page go to the phone, which opens them in the App Store or Google Play app.
    // (The in-app browser would show the store's website, which can't update anything.)
    var url = (up.found && up.found.url) || (platform() === 'android' ? 'https://play.google.com/store/apps/details?id=' + up.info.id : null);
    if (!url) return;
    var go = function () { root.location.href = url; }, id = /\/id(\d+)/.exec(url);
    if (P.AppUpdate && P.AppUpdate.openAppStore) Promise.resolve(P.AppUpdate.openAppStore(id ? { appId: id[1] } : {})).catch(go); else go();
  }
  function act() {
    var f = up.found; if (!f) return;
    unsent().then(function (waiting) {
      if (waiting) { say('Still sending your work. Try again shortly.'); return; }
      if (f.how === 'restart') { report(P.AppUpdate.completeFlexibleUpdate()); return; }
      if (f.how !== 'flexible') { openStore(); return; }
      if (f.required && P.AppUpdate.performImmediateUpdate) {
        P.AppUpdate.performImmediateUpdate().then(function (r) { if (r && r.code > 1) openStore(); }).catch(openStore); return;
      }
      P.AppUpdate.startFlexibleUpdate().then(function (r) {
        var code = r ? r.code : 2;
        if (code === 0) { if (up.state === 'idle') { up.state = 'downloading'; render(); } }
        else if (code === 1) later(); // they said no on Google's own sheet
        else openStore();
      }).catch(openStore);
    });
  }
  function progress(e) {
    var s = e && e.installStatus;
    if (s === 11) { up.state = 'idle'; up.found = Object.assign({}, up.found, { how: 'restart' }); store(FOUND_KEY, { at: Date.now(), v: up.info.version, found: up.found }); render(); }
    else if (s === 1 || s === 2) { if (up.state !== 'downloading') { up.state = 'downloading'; render(); } }
    else if (s === 5 || s === 6) { up.state = 'idle'; render(); }
  }
  function later() { store(LATER_KEY, Date.now()); up.state = 'idle'; render(); }

  function dark() {
    // the page's own colour decides, so the bar suits an app's dark mode however the app switches it
    for (var el = document.body; el; el = el.parentElement) {
      var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/.exec(getComputedStyle(el).backgroundColor || '');
      if (m && (m[4] === undefined || Number(m[4]) > 0.5)) return 0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3] < 110;
    }
    return false;
  }
  function make(tag, css, text) { var e = document.createElement(tag); e.style.cssText = css; if (text) e.textContent = text; return e; }
  // Each piece lives in a shadow root with styles set on the elements, so neither the app's styles nor its content
  // policy (no inline styles) can break it.
  function host(role, label, css) {
    var h = make('div', css); h.setAttribute('role', role); h.setAttribute('aria-label', label); h.setAttribute('data-native-update', role);
    h.root = h.attachShadow({ mode: 'open' }); document.body.appendChild(h); return h;
  }
  var FONT = 'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;';
  function button(text, fill, d, fn) {
    var b = make('button', FONT + 'all:revert;appearance:none;margin:0;border:0;min-height:44px;padding:0 16px;border-radius:10px;font-size:16px;font-weight:600;cursor:pointer;flex:none;' + FONT
      + (fill ? 'background:' + (d ? '#fff' : '#14181f') + ';color:' + (d ? '#14181f' : '#fff') : 'background:transparent;color:' + (d ? '#d5dae2' : '#434b57')), text);
    if (fill && up.opts.accent) { b.style.background = up.opts.accent; b.style.color = up.opts.accentText || '#fff'; }
    b.type = 'button'; b.addEventListener('click', function (e) { e.stopPropagation(); fn(); }); return b;
  }
  function place() { if (up.bar) placeBar(up.bar); }
  function placeBar(bar) { // above whatever is fixed to the bottom of the app (its tab bar), else clear of the gesture strip
    var h = root.innerHeight, lift = 0;
    bar.style.visibility = 'hidden';
    // Tabs in an app frame that doesn't scroll aren't fixed, so a nav at the edge counts whatever its position. The
    // bottom strip is read at a few heights, so things that float just above the edge (a chat button) count too
    [0.12, 0.5, 0.88].forEach(function (x) { [3, 28, 60].forEach(function (y) {
      for (var el = document.elementFromPoint(root.innerWidth * x, h - y); el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
        var pos = getComputedStyle(el).position, r = el.getBoundingClientRect();
        if ((pos === 'fixed' || pos === 'sticky' || el.matches('nav, [role="navigation"], [role="tablist"]')) && r.bottom >= h - y && r.height < h * 0.4) lift = Math.max(lift, h - r.top);
      }
    }); });
    bar.style.visibility = '';
    bar.style.bottom = lift ? (lift + 8) + 'px' : 'calc(env(safe-area-inset-bottom, 0px) + 12px)';
  }
  function drop(k) { if (up[k]) { up[k].remove(); up[k] = null; } }
  var said = 0;
  function say(t) { var el = (up.bar || up.wall); if (el && el.msg) { el.msg.textContent = t; said = Date.now(); setTimeout(render, 6000); } }

  function render() {
    if (!up.on || !document.body) return;
    var f = up.found, name = up.info.name || 'the app';
    if (f && f.required && root.navigator.onLine !== false && up.state !== 'downloading') {
      if (up.wall) return;
      unsent().then(function (waiting) {
        if (waiting || up.wall || !up.found || !up.found.required) return;
        if (!quiet()) return; // never over something half typed: the next look (every few seconds) tries again
        drop('bar');
        var d = dark();
        up.wall = host('alertdialog', 'Update ' + name, 'position:fixed;inset:0;z-index:2147483000;background:' + (d ? '#14181f' : '#fff'));
        var box = make('div', FONT + 'box-sizing:border-box;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:12px;padding:24px;text-align:center;color:' + (d ? '#fff' : '#14181f'));
        box.appendChild(make('div', 'font-size:22px;line-height:1.25;font-weight:700;text-wrap:balance', 'Update ' + name + ' to carry on'));
        up.wall.msg = make('div', 'font-size:16px;line-height:1.45;max-width:320px;margin-bottom:8px', 'This version no longer works. Everything you have saved is kept.');
        up.wall.msg.setAttribute('role', 'status');
        box.appendChild(up.wall.msg);
        box.appendChild(button(f.how === 'restart' ? W('Restart') : W('Update'), true, d, act));
        up.wall.root.appendChild(box);
      });
      return;
    }
    drop('wall');
    var show = f && (up.state === 'downloading' || !snoozed()) && quiet();
    if (!show) { drop('bar'); return; }
    var kind = up.state === 'downloading' ? 'downloading' : f.how === 'restart' ? 'restart' : 'update';
    if (up.bar && up.bar.kind === kind && Date.now() - said > 5500 && up.bar.msg.textContent !== up.bar.text) up.bar.msg.textContent = up.bar.text;
    if (up.bar && up.bar.kind === kind) { place(); return; }
    drop('bar');
    var dk = dark();
    up.bar = host('region', W('App update'), 'position:fixed;left:12px;right:12px;max-width:520px;margin:0 auto;z-index:9990;border-radius:14px;box-shadow:0 6px 24px rgba(0,0,0,.28);background:' + (dk ? '#2a313c' : '#fff') + ';border:1px solid ' + (dk ? '#465061' : '#d9dee6'));
    up.bar.kind = kind;
    up.bar.text = kind === 'downloading' ? W('Downloading the update. Carry on as normal.') : kind === 'restart' ? W('The update is ready.') : (W.app = name, W('A new version of {name} is out.'));
    var row = make('div', FONT + 'display:flex;flex-wrap:wrap;align-items:center;justify-content:flex-end;gap:4px 4px;padding:8px 8px 8px 16px;color:' + (dk ? '#fff' : '#14181f'));
    up.bar.msg = make('div', 'flex:1 1 150px;font-size:15px;line-height:1.35;padding:6px 8px 6px 0', up.bar.text);
    up.bar.msg.setAttribute('role', 'status');
    row.appendChild(up.bar.msg);
    if (kind !== 'downloading') { // the two buttons stay together: on a narrow phone they go under the words as a pair
      var pair = make('div', 'display:flex;gap:4px;flex:none');
      pair.appendChild(button(W('Later'), false, dk, later)); pair.appendChild(button(kind === 'restart' ? W('Restart') : W('Update'), true, dk, act));
      row.appendChild(pair);
    }
    up.bar.root.appendChild(row);
    place();
  }

  function startUpdates(opts) {
    if (!native || up.on || opts === false || !P.App || !P.App.getInfo) return Promise.resolve(null);
    up.opts = opts || {};
    return within(P.App.getInfo(), 8000).then(function (i) {
      if (!i || !i.id || !i.version || up.on) return null;
      up.info = i; up.on = true;
      if (P.AppUpdate) listen(P.AppUpdate, 'onFlexibleUpdateStateChange', progress);
      document.addEventListener('input', function (e) { if (e.isTrusted !== false) up.touched = screenKey(); render(); }, true);
      document.addEventListener('focusin', render, true);
      document.addEventListener('focusout', function () { setTimeout(render, 250); }, true);
      document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') checkStore(); });
      root.addEventListener('online', function () { checkStore(); });
      root.addEventListener('offline', render);
      root.addEventListener('resize', place);
      if (P.App) listen(P.App, 'resume', function () { checkStore(!!(up.found && (up.found.required || up.found.how === 'restart'))); });
      // the screen moves on without telling us (a route change, a dialog closing): look again every few seconds, only
      // while there is something to ask
      setInterval(function () { if (up.found) render(); }, 3000);
      return new Promise(function (ok) { setTimeout(function () { ok(checkStore()); }, 2500); });
    }).catch(function () { return null; });
  }

  function init(c) {
    cfg = Object.assign({}, c || {});
    if (!native || started) return api;
    started = true;
    restorePlace();
    installClicks();
    installFocusGuard();
    installPush();
    installAppLinks();
    installBack();
    installRelisten();
    if (P.Filesystem) {
      sweepIn(1500);
      root.addEventListener('resize', function () { if (box) placeBar(box); });
      // A tap on the page means no share sheet is over it, so a share the phone never answered doesn't hold up the next file
      document.addEventListener('pointerdown', function () { if (sharing && Date.now() - sharing.at > 1500) sharing.over(); }, true);
    }
    if (P.SplashScreen) P.SplashScreen.hide();
    // Live updates: this bundle started fine, so the updater must not roll it back.
    if (P.CapacitorUpdater) report(P.CapacitorUpdater.notifyAppReady());
    if (cfg.updates !== false) startUpdates(cfg.updates);
    return api;
  }

  var api = {
    isNative: function () { return native; },
    platform: platform,
    init: init,
    enablePush: enablePush,
    pushToken: function () { return pushToken; },
    downloadFolder: DOWNLOADS, // inside the app's cache (Filesystem directory 'CACHE')
    saveAndShare: function (url, name) { return native ? saveAndShare(url, name) : Promise.resolve(); },
    openExternal: function (url) { return native ? openExternal(url) : Promise.resolve(root.open(url, '_blank', 'noopener')); },
    navigate: navigate,
    back: function () { return native ? goBack(false) : 'web'; },
    // native event listener that survives the page start (use instead of plugin.addListener in app glue)
    listen: function (plugin, event, fn) { return native ? listen(plugin, event, fn) : null; },
    journal: journal,
    checkForUpdate: checkForUpdate,
    serverChoice: serverChoice,
    changeServer: changeServer,
    // the store update prompt (runs from init; call start yourself only on a page that doesn't use init)
    updates: { start: startUpdates, check: function () { return checkStore(true); }, newer: newer, look: render },
    plugins: P,
  };
  root.NativeBridge = api;

})(typeof window !== 'undefined' ? window : globalThis);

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
  function headers(extra) {
    var h = { 'Content-Type': 'application/json' };
    return Promise.resolve(cfg.fetchAuth ? cfg.fetchAuth() : {}).then(function (a) { return Object.assign(h, a || {}, extra || {}); });
  }

  /* ---------- downloads: save on the phone, then the share sheet ---------- */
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
    return (m && decodeURIComponent(m[1])) || fallback || 'download';
  }
  function saveAndShare(url, filename) {
    // A blob:/data: file is read at once, in the same tick as the tap: pages commonly revoke the object
    // URL straight after a.click(), and a later read of a revoked URL fails (nothing saved, no share sheet).
    var local = url.indexOf('blob:') === 0 || url.indexOf('data:') === 0;
    var got = local ? fetch(url) : headers().then(function (h) {
      delete h['Content-Type'];
      return fetch(url, { credentials: 'include', headers: h });
    });
    return got.then(function (res) {
      if (!res.ok) throw new Error('download failed ' + res.status);
      var name = filenameFrom(res, filename);
      return res.blob().then(function (b) { return blobToBase64(b).then(function (d) { return { name: name, data: d, size: b.size }; }); });
    }).then(function (f) {
      var safe = f.name.replace(/[\\/:*?"<>|]+/g, '_') || 'download';
      return P.Filesystem.writeFile({ path: safe, data: f.data, directory: 'CACHE' }).then(function (w) {
        root.__lastNativeDownload = { name: safe, bytes: f.size, uri: w.uri };
        return P.Share.share({ title: safe, files: [w.uri] }).catch(function (e) { if (!/cancel/i.test(String(e && e.message))) throw e; });
      });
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
      if (url && /^https?:|^\//i.test(String(url))) { openInApp(String(url)); return null; }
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
    headers().then(function (h) {
      delete h['Content-Type'];
      return fetch(u.href, { method: 'HEAD', credentials: 'include', headers: h });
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
    if (document.visibilityState === 'hidden' || inField() || up.touched === screenKey()) return false;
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
  function place() { // above whatever is fixed to the bottom of the app (its tab bar), else clear of the gesture strip
    if (!up.bar) return;
    var h = root.innerHeight, lift = 0;
    up.bar.style.visibility = 'hidden';
    // Tabs in an app frame that doesn't scroll aren't fixed, so a nav at the edge counts whatever its position. The
    // bottom strip is read at a few heights, so things that float just above the edge (a chat button) count too
    [0.12, 0.5, 0.88].forEach(function (x) { [3, 28, 60].forEach(function (y) {
      for (var el = document.elementFromPoint(root.innerWidth * x, h - y); el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
        var pos = getComputedStyle(el).position, r = el.getBoundingClientRect();
        if ((pos === 'fixed' || pos === 'sticky' || el.matches('nav, [role="navigation"], [role="tablist"]')) && r.bottom >= h - y && r.height < h * 0.4) lift = Math.max(lift, h - r.top);
      }
    }); });
    up.bar.style.visibility = '';
    up.bar.style.bottom = lift ? (lift + 8) + 'px' : 'calc(env(safe-area-inset-bottom, 0px) + 12px)';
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

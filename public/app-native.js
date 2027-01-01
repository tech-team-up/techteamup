/*
 * app-native.js - TechTeamUp's own glue for its phone apps (Android and iPhone). The server adds it, after
 * native-bridge.js, only to pages it sends the app (user agent AppShell/techteamup/<version>; src/nativeapp.js);
 * a browser never loads it. Plain script, no imports. docs: https://techteamup.com/docs/mobile-app/
 *
 * - Back, notification taps and links: the shared bridge, told how TechTeamUp moves between screens.
 * - Notifications: the device token goes to POST /api/native/push-token; "Turn on notifications" asks the
 *   phone instead of the browser; notifications for things handled elsewhere leave the tray.
 * - Android's share menu: what was shared to the app opens on the Share page, as the home screen version does.
 * - The status bar and the strip behind the clock take the colour of the top of the page, in both themes.
 * - The sign-in page names the server; Change beside it, and "Change server" in the Account menu, open the app's server chooser.
 */
(function () {
  'use strict';
  var B = window.NativeBridge;
  if (!B || !B.isNative || !B.isNative()) return;
  var P = B.plugins || {};
  var root = document.documentElement;

  // Screens a back press doesn't go back from: the task list, and the public pages (sign-in and the like),
  // so back never opens a signed-in screen from there.
  var FIRST = /^\/(login|forgot|reset\/|setup|account-deleted)/;
  // Android back with a task's card open on a phone folds the card, as Back does in a browser (task.js), instead of
  // leaving the task: the bridge's own order (dialogs, then the screen's back control) can't see the card.
  function foldCard() {
    var r = document.querySelector('[data-task-root].drawer-open');
    if (!r) return false;
    r.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    return true;
  }
  function isHome() { var p = location.pathname; return p === '/' || FIRST.test(p); }

  // How many steps back the screen before this one is, 0 when there is none to go to. The web view's own list of this
  // server's pages says so (an older web view has no list: back goes to the task list, as it always did). Passed over:
  // the shell's 'No connection' page, and a second load of the page on screen. A sign-in or signed-out page ends the
  // search, since what is behind it belongs to an earlier sign-in.
  function stepsBack() {
    var nav = window.navigation;
    var at = nav && nav.currentEntry && nav.entries ? nav.currentEntry.index : -1;
    if (at < 1) return 0;
    var all = nav.entries();
    for (var i = at - 1; i >= 0; i--) {
      var u;
      try { u = new URL(all[i].url); } catch { return 0; }
      if (u.origin !== location.origin || FIRST.test(u.pathname)) return 0;
      if (u.pathname === '/offline.html') continue;
      if (u.pathname + u.search === location.pathname + location.search && !all[i].sameDocument) continue;
      return at - i;
    }
    return 0;
  }
  function shown(sel) { return Array.prototype.some.call(document.querySelectorAll(sel), function (el) { return el.getClientRects().length; }); }
  // The bridge goes back one step itself (canGoBackInApp). More than one, past a page nobody should land on, is done here,
  // and only where the bridge would: nothing open over the page and no back arrow of its own.
  function onBack() {
    if (shown('dialog[open], [aria-modal="true"]')) return false; // what is on top closes first (the bridge does it), then the card under it
    if (foldCard()) return true;
    if (isHome() || shown('a.back')) return false;
    var n = stepsBack();
    if (n < 2) return false;
    history.go(-n);
    return true;
  }

  // Open a path the way a tap on a link in the page would: the page's own handlers (a task opening beside
  // the list, a page opening inside a running call) get it first, otherwise it loads.
  function open(path, opts) {
    if (opts && opts.replace) { location.replace(path); return; }
    var a = document.createElement('a');
    a.href = path;
    var m = /^\/t\/([^/?#]+)$/.exec(a.pathname);
    if (m) a.dataset.task = decodeURIComponent(m[1]);
    a.style.display = 'none';
    (document.querySelector('.col-list') || document.body).appendChild(a);
    a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
    setTimeout(function () { a.remove(); }, 0);
  }

  B.init({
    app: 'techteamup',
    pushRegisterUrl: '/api/native/push-token',
    channelName: 'Tasks and requests',
    onNavigate: open,
    backSelector: 'a.back',
    home: '/',
    isHome: isHome,
    onBack: onBack,
    canGoBackInApp: function () { return stepsBack() === 1; },
    // the 'new version of the app' bar waits while a task card is folded out or a call is on
    updates: { blockSelector: '[data-task-root].drawer-open, .callbar, .call-frame' },
    onPush: function (s) { heard = s; pushButtons(); },
    onResume: function () { paint(); syncTray(); takeShare(); },
  });

  /* ---------- the strip behind the clock and the status bar ---------- */
  // The colour on screen just under the status bar (what the page paints there, a dialog or the file viewer
  // included), so the strip and the bar's icons always match what is below them.
  var probe = null;
  function insetTop() {
    if (!probe) {
      probe = document.createElement('div');
      probe.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:env(safe-area-inset-top,0px);visibility:hidden;pointer-events:none';
      document.body.appendChild(probe);
    }
    return probe.getBoundingClientRect().height || 0;
  }
  function colourAt(y) {
    var el = document.elementFromPoint(Math.round(innerWidth / 2), Math.round(y));
    for (; el && el.nodeType === 1; el = el.parentElement) {
      var c = getComputedStyle(el).backgroundColor;
      if (c && !/^(transparent|rgba\(0, 0, 0, 0\))$/.test(c)) return c;
    }
    return getComputedStyle(document.body).backgroundColor || getComputedStyle(root).backgroundColor;
  }
  function rgb(c) { var m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(c || ''); return m ? [+m[1], +m[2], +m[3]] : [255, 255, 255]; }
  function hex(v) { return '#' + v.map(function (n) { return ('0' + n.toString(16)).slice(-2); }).join(''); }
  var last = '';
  function paint() {
    if (!document.body) return;
    var c = rgb(colourAt(insetTop() + 2));
    var dark = (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255 < 0.55;
    var key = hex(c) + dark;
    if (key === last) return;
    last = key;
    root.style.setProperty('--app-strip', hex(c));
    var S = P.StatusBar;
    if (!S) return;
    // Style DARK = light icons, for a dark page top.
    Promise.resolve(S.setStyle && S.setStyle({ style: dark ? 'DARK' : 'LIGHT' })).catch(function () {});
    if (B.platform() === 'android' && S.setBackgroundColor) Promise.resolve(S.setBackgroundColor({ color: hex(c) })).catch(function () {});
  }
  var paintTimer = null;
  function paintSoon() { clearTimeout(paintTimer); paintTimer = setTimeout(paint, 60); }
  // iPhone: the page draws its own strip under the clock (as Android does edge to edge).
  if (B.platform() === 'ios' && P.StatusBar && P.StatusBar.setOverlaysWebView) Promise.resolve(P.StatusBar.setOverlaysWebView({ overlay: true })).catch(function () {});

  /* ---------- notifications ---------- */
  // "Turn on notifications" (home and My settings) asks the phone, not the browser. Once allowed, the bridge
  // hands the token over at every start. The one over the task list stays closed once closed (app.js keeps
  // it as pushAskClosed); My settings always has it, or says the phone blocks them.
  // Allowed is not the same as working: the phone, or this server, may have failed to register it. The bridge says
  // what became of it (onPush); My settings then says why, and the button over the task list leads there.
  var heard = null;
  var waited = false;
  var pushWait = null;
  function pushFault() {
    var a = heard && heard.ok ? heard.answer : null;
    if (!heard) return waited ? { why: 'phone', detail: 'no answer from the phone' } : null;
    if (!heard.ok) return heard.at === 'network' ? null : { why: heard.at, detail: heard.error };
    return a && a.push === false ? { why: a.reason === 'off' ? 'off' : 'relay' } : null;
  }
  function faultWords(f) {
    if (f.why === 'off') return 'Notifications in the app are switched off on this server.';
    if (f.why === 'relay') return "This server couldn't reach the notification service, so alerts won't arrive on this phone yet. It tries again each time you open the app. If this stays, the server's log says why on the lines with \"push relay\".";
    if (f.why === 'server') return "This server didn't accept this phone for notifications (error " + f.detail + '). Close the app fully and open it again.';
    return "This phone couldn't register for notifications, so alerts won't arrive on it. Close the app fully and open it again. If this stays, tell whoever looks after your server what the phone said" + (f.detail ? ', "' + f.detail + '".' : '.');
  }
  function pushButtons() {
    var ctas = document.querySelectorAll('.push-cta');
    if (!ctas.length || !P.PushNotifications) return;
    P.PushNotifications.checkPermissions().then(function (s) {
      var ask = s.receive === 'prompt' || s.receive === 'prompt-with-rationale';
      var fault = s.receive === 'granted' ? pushFault() : null;
      var nag = !!fault && fault.why !== 'off';
      var state = document.querySelector('.push-state');
      if (state) {
        state.hidden = !fault;
        state.classList.toggle('set-err', nag);
        if (fault && state.textContent !== faultWords(fault)) {
          state.textContent = faultWords(fault);
          if (location.hash === '#push-state') state.scrollIntoView({ block: 'start' });
        }
      }
      // No word from the phone at all within 20 seconds counts as failed.
      if (s.receive === 'granted' && !heard && !waited && !pushWait) pushWait = setTimeout(function () { waited = true; pushButtons(); }, 20000);
      var closed = false;
      try {
        if (s.receive === 'granted' && heard && heard.ok && !fault) localStorage.removeItem('pushAskClosed');
        closed = localStorage.getItem('pushAskClosed') === '1';
      } catch { /* storage off */ }
      var note = document.querySelector('.push-blocked');
      if (note) note.hidden = s.receive !== 'denied';
      Array.prototype.forEach.call(ctas, function (cta) {
        var list = !!cta.querySelector('.push-close');
        cta.hidden = !(ask || (nag && list)) || (closed && list);
        var b = cta.querySelector('button');
        if (!b) return;
        if (list) {
          if (!b.dataset.ask) b.dataset.ask = b.textContent;
          var words = nag ? 'Fix notifications on this phone' : b.dataset.ask;
          if (b.textContent !== words) b.textContent = words;
          b.dataset.fault = nag ? '1' : '';
        }
        if (b.dataset.nativePush) return;
        b.dataset.nativePush = '1';
        b.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopImmediatePropagation();
          if (b.dataset.fault) { open('/settings#push-state'); return; }
          B.enablePush().then(pushButtons);
        }, true);
      });
    }).catch(function () {});
  }

  // Notifications for things that no longer need you (handled here, on another device or by the agent) leave
  // the tray whenever the app is on screen, and so does the one for the task being looked at. A notification's
  // tag is its task (Android gives it as tag; iPhone as the id, Apple's collapse id).
  var syncing = false;
  function syncTray() {
    var N = P.PushNotifications;
    if (!N || !N.getDeliveredNotifications || document.hidden || syncing) return;
    syncing = true;
    fetch('/push/open', { cache: 'no-store', credentials: 'same-origin', signal: AbortSignal.timeout(15000) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (!j || !Array.isArray(j.tags)) return null;
        var open = {};
        j.tags.forEach(function (t) { open[t] = true; });
        var here = (/^\/t\/([^/]+)$/.exec(location.pathname) || [])[1];
        return N.getDeliveredNotifications().then(function (d) {
          var gone = ((d && d.notifications) || []).filter(function (n) {
            var tag = n.tag || n.id;
            return tag && (tag === here || !open[tag]);
          });
          return gone.length ? N.removeDeliveredNotifications({ notifications: gone }) : null;
        });
      })
      .catch(function () { /* offline: next time */ })
      .then(function () { syncing = false; });
  }

  /* ---------- Android's share menu ---------- */
  // The app keeps what another app shared (its words, and its own copies of the files) until a signed-in page takes it,
  // so a share made signed out, or before a server is chosen, waits. It is then kept the way the home screen version keeps
  // one (shareout.js), the app's copies go, and the Share page opens on it. Several can wait (app 1.0.4): the newest opens
  // first, and an older one never takes the place of the share on screen. It comes once that one is sent or left.
  var here = (document.currentScript && document.currentScript.src) || '';
  var taking = false;
  var pageAt = Date.now();
  function shareStore() {
    if (window.TTUShare) return Promise.resolve(window.TTUShare);
    return new Promise(function (ok, no) {
      var s = document.createElement('script');
      s.src = here.replace(/app-native\.js/, 'shareout.js');
      s.onload = function () { ok(window.TTUShare); };
      s.onerror = function () { no(new Error('shareout.js did not load')); };
      document.head.appendChild(s);
    });
  }
  function takeShare() {
    var S = P.ShellShare;
    if (!S || taking || window.top !== window || FIRST.test(location.pathname)) return;
    // Kept as this person's. On a page drawn for somebody else, which is hidden (mine.js), it waits for the next one.
    if (root.style.visibility === 'hidden') return;
    var me = root.dataset.me || '';
    taking = true;
    S.pending({ newest: true }).then(function (r) {
      if (!r || !r.id || (location.pathname === '/share' && !(r.at > pageAt))) return null;
      return shareStore().then(function (T) {
        return Promise.all((r.files || []).map(function (f) {
          return fetch(window.Capacitor.convertFileSrc(f.path), { signal: AbortSignal.timeout(120000) }).then(function (x) { return x.ok ? x.blob() : null; }).then(function (b) {
            if (!b || b.size !== f.size) throw new Error('a shared file could not be read');
            return { name: f.name, type: f.type, size: f.size, blob: new File([b], f.name, { type: f.type }) };
          });
        })).then(function (files) {
          // A file's own name given as the share's title is not words to send.
          var title = files.some(function (f) { return f.name === String(r.title || '').trim(); }) ? '' : r.title;
          var rec = { id: T.newId(), me: me, at: Date.now(), text: T.words(title, r.text, ''), files: files };
          return T.put(rec).then(function () { return S.done({ id: r.id }); }).then(function () { open('/share?k=' + encodeURIComponent(rec.id)); });
        });
      });
    }).catch(function (e) { console.error('[app-native] share', e); }).then(function () { taking = false; });
  }

  /* ---------- Change server ---------- */
  function changeServer() {
    var els = document.querySelectorAll('[data-change-server]');
    if (!els.length || typeof B.changeServer !== 'function') return;
    Array.prototype.forEach.call(els, function (el) {
      var host = el.querySelector('[data-server-host]');
      if (host) host.textContent = location.host;
      el.hidden = false;
      if (el.dataset.wired) return;
      el.dataset.wired = '1';
      var btn = el.querySelector('button') || el;
      btn.addEventListener('click', function (e) { e.preventDefault(); B.changeServer(); });
    });
  }

  function start() {
    paint();
    pushButtons();
    syncTray();
    takeShare();
    changeServer();
    // Pages change in place (a task opening, a dialog, the theme): repaint after each change settles.
    new MutationObserver(paintSoon).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'open', 'hidden', 'style'] });
    new MutationObserver(paintSoon).observe(root, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    if (window.matchMedia) {
      var mq = matchMedia('(prefers-color-scheme: dark)');
      if (mq.addEventListener) mq.addEventListener('change', paintSoon);
    }
    window.addEventListener('scroll', paintSoon, { passive: true });
    window.addEventListener('pageshow', function () { paint(); syncTray(); });
    window.addEventListener('popstate', function () { paintSoon(); syncTray(); });
    document.addEventListener('visibilitychange', syncTray);
    setInterval(syncTray, 60000);
    // The shell may add its chooser hook after this script ran: look again once the page has loaded.
    window.addEventListener('load', changeServer);
    setTimeout(changeServer, 1500);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();

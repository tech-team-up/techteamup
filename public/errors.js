// Reports the app's errors in the browser to the server (/api/errors), where they are grouped
// for review: script errors, promises nobody caught, failed requests and live updates that
// stay lost. Each report says which page and task it was on, what the owner last did and the build.
// A classic script loaded first in <head>, so it is in place before the page's own modules run.
(function () {
  'use strict';
  var build = document.documentElement.dataset.build || 'dev';
  var origFetch = window.fetch.bind(window);
  var sent = 0;
  var MAX = 30; // per page load
  var leaving = false;
  var last = null; // { text, at }
  var recent = {}; // same error from the same page: at most once in 5s (the server still counts it once)

  addEventListener('pagehide', function () { leaving = true; });
  addEventListener('beforeunload', function () { leaving = true; });
  addEventListener('pageshow', function () { leaving = false; });

  // When the page last slept: frozen (Android with the screen off or the app in the background),
  // hidden, or with its timers stopped (some phones suspend a page without saying so). A request
  // in flight then can fail minutes or hours later, as the page wakes, long past the abort that
  // would have ended it: the phone sleeping, not a fault in the app.
  var sleptAt = 0;
  var TICK = 2000;
  var GAP = 10000; // a tick this late means the page's timers were stopped
  var tickAt = Date.now();
  function slept() { sleptAt = Date.now(); }
  function tick() {
    var now = Date.now();
    if (now - tickAt > GAP) sleptAt = now;
    tickAt = now;
  }
  setInterval(tick, TICK);
  document.addEventListener('freeze', slept);
  document.addEventListener('resume', slept);
  document.addEventListener('visibilitychange', slept);
  addEventListener('pageshow', function (e) { if (e.persisted) slept(); });
  // Did the page sleep since this request started? Checked as it fails (before the late tick
  // has had a chance to run) and again just before it is reported.
  function sleptSince(started) {
    tick();
    return sleptAt >= started;
  }

  // What the owner last did: the button, link or field they used.
  function describe(el) {
    if (!el || !el.closest) return '';
    var t = el.closest('button, a, summary, [role="button"], input, textarea, select, label, [data-task]') || el;
    var tag = t.tagName.toLowerCase();
    var name = (t.getAttribute('aria-label') || t.getAttribute('title') || (tag === 'input' || tag === 'textarea' ? t.getAttribute('placeholder') || t.name : '') || t.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60);
    var href = tag === 'a' ? ' ' + (t.getAttribute('href') || '') : '';
    return tag + (name ? ' "' + name + '"' : '') + href;
  }
  function note(text) { last = { text: text, at: Date.now() }; }
  addEventListener('click', function (e) { note('clicked ' + describe(e.target)); });
  addEventListener('submit', function (e) { note('sent form ' + (e.target.getAttribute('action') || '')); });
  addEventListener('keydown', function (e) { if (e.key === 'Enter' && (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT')) note('pressed Enter in ' + describe(e.target)); });
  addEventListener('paste', function (e) { note('pasted into ' + describe(e.target)); });
  addEventListener('drop', function () { note('dropped files'); });

  function action() {
    if (!last) return null;
    var s = Math.round((Date.now() - last.at) / 1000);
    return last.text + ' (' + s + 's before)';
  }

  function report(kind, message, stack, detail) {
    try {
      if (sent >= MAX || !message) return;
      var route = location.pathname + location.search;
      var key = kind + '|' + message + '|' + route;
      if (recent[key] && Date.now() - recent[key] < 5000) return;
      recent[key] = Date.now();
      sent++;
      var m = location.pathname.match(/^\/t\/([^/]+)/);
      var body = JSON.stringify({
        kind: kind,
        message: String(message).slice(0, 2000),
        stack: stack ? String(stack).slice(0, 8000) : null,
        route: route,
        ref: m ? decodeURIComponent(m[1]) : null,
        action: action(),
        build: build,
        detail: Object.assign({ visible: document.visibilityState, online: navigator.onLine, screen: innerWidth + 'x' + innerHeight }, detail || {}),
      });
      send([JSON.parse(body)]);
    } catch {
      // never let reporting break the page
    }
  }
  // Sent at once; one that can't be sent (the server restarting, no signal) waits in this
  // browser and goes with the next report or the next page that loads.
  var QUEUE = 'ttu-error-queue';
  function queued() {
    try { return JSON.parse(localStorage.getItem(QUEUE) || '[]'); } catch { return []; }
  }
  function keep(list) {
    try { localStorage.setItem(QUEUE, JSON.stringify(list.slice(-20))); } catch { /* storage full or blocked */ }
  }
  function send(list) {
    var all = queued().concat(list);
    keep([]);
    if (!all.length) return;
    origFetch('/api/errors', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(all), keepalive: true, credentials: 'same-origin' })
      .then(function (r) { if (!r.ok && r.status !== 401) keep(queued().concat(all)); }, function () { keep(queued().concat(all)); });
  }
  if (queued().length) setTimeout(function () { send([]); }, 3000);
  addEventListener('online', function () { if (queued().length) send([]); });

  window.ttuReport = function (err, context) {
    report('js', (err && err.message) || String(err), err && err.stack, context ? { context: String(context).slice(0, 300) } : null);
  };

  // Browser warnings that are not faults in the app.
  var NOISE = /ResizeObserver loop (limit exceeded|completed with undelivered notifications)/;

  addEventListener('error', function (e) {
    // A resource that failed to load (image, script) arrives here too, without a message.
    if (!e.message && e.target && e.target !== window) {
      var src = e.target.src || e.target.href;
      if (e.target.tagName === 'SCRIPT' || e.target.tagName === 'LINK') report('js', 'Could not load ' + e.target.tagName.toLowerCase() + ' ' + (src || '').replace(location.origin, ''));
      return;
    }
    var err = e.error;
    if (NOISE.test(e.message || '')) return;
    report('js', e.message || (err && err.message) || 'Script error', (err && err.stack) || (e.filename ? '    at ' + e.filename.replace(location.origin, '') + ':' + e.lineno + ':' + e.colno : null));
  });

  addEventListener('unhandledrejection', function (e) {
    var r = e.reason;
    if (r && (r.name === 'AbortError' || r.name === 'TimeoutError')) return;
    if (leaving) return;
    report('promise', (r && r.message) || String(r), r && r.stack);
  });

  // Only the app's own requests are its faults. Another website failing or refusing (a picture the
  // feedback screenshot reads from a site that doesn't allow it) says nothing about the app.
  function ours(url) {
    try { return new URL(url, location.href).origin === location.origin; } catch { return true; }
  }

  // A connection that drops takes every request in flight with it at the same moment, and is often back
  // before the server can be asked, so each would look like a fault of its own. Different requests
  // that got no answer within a second of each other are one dropped connection, and so is one lost in
  // the ten seconds after (asked again before the connection had settled). By route, not address: one
  // route failing twice at once is that route's own fault.
  var lost = []; // the latest requests that got no answer: { shown, at }
  var dropAt = 0; // when a connection last dropped under the page
  function noAnswer(shown, at) {
    lost = lost.filter(function (l) { return at - l.at <= 1000; });
    if (lost.some(function (l) { return l.shown !== shown; })) dropAt = at;
    lost.push({ shown: shown, at: at });
  }
  function dropped(at) { return dropAt && at >= dropAt - 1000 && at <= dropAt + 10000; }

  // Requests: an answer of 500 or more, or no answer at all while online, on the page and awake
  // the whole time it was in flight. What a page only reads is left out when the connection dropped;
  // what the owner sent is always reported, as a lost send is theirs to know of.
  window.fetch = function (input, init) {
    var url = typeof input === 'string' ? input : (input && input.url) || String(input);
    if (!ours(url)) return origFetch(input, init);
    var method = (init && init.method) || (input && input.method) || 'GET';
    var path = url.replace(location.origin, '');
    var shown = path.replace(/\?.*$/, '').replace(/^\/t\/[^/]+/, '/t/:ref').replace(/^\/run\/[^/]+/, '/run/:sid').replace(/^\/files\/[a-z0-9]{6,32}(?=\/|$)/, '/files/:id').replace(/^\/(runs|routines|errors)\/[2-9a-hjkmnp-tv-z]{6}(\/[^/]+)?/, '/$1/:code');
    var started = Date.now();
    return origFetch(input, init).then(function (res) {
      var status = res.status;
      var said = method + ' ' + shown + ' answered ' + status;
      var detail = { url: path.slice(0, 300), status: status, ms: Date.now() - started };
      // A gateway answer (502-504) while the server is away or just back is a restart, not a fault.
      if (status >= 502 && status <= 504) afterCheck(function () { report('fetch', said, null, detail); });
      else if (status >= 500) report('fetch', said, null, detail);
      return res;
    }, function (err) {
      var failed = Date.now();
      var reads = /^(GET|HEAD)$/i.test(method);
      if (err && err.name !== 'AbortError' && err.name !== 'TimeoutError' && !leaving) noAnswer(method + ' ' + shown, failed);
      if (err && err.name !== 'AbortError' && err.name !== 'TimeoutError' && !leaving && navigator.onLine && document.visibilityState === 'visible' && !sleptSince(started)) {
        var said = method + ' ' + shown + ' failed: ' + (err.message || err);
        var detail = { url: path.slice(0, 300), ms: Date.now() - started };
        afterCheck(function () { if (!sleptSince(started) && !(reads && dropped(failed))) report('fetch', said, err.stack, detail); });
      }
      throw err;
    });
  };

  // A request that failed is reported 1.5s later unless by then the live streams show the server
  // is away or has just come back: a restart is reported once, as the stream, never per request.
  // The server is also asked directly: one that still can't be reached (a restart in
  // progress, no signal), that says it is stopping (the old process, still answering on a
  // kept-alive connection while it shuts down) or that started under a minute ago (a release
  // restart) explains the failure, so only a failure while the server is up and settled is
  // reported.
  var UP_SETTLED = 60;
  function afterCheck(fn) {
    setTimeout(function () {
      if (leaving || streamsDown || Date.now() - backAt < 10000) return;
      origFetch('/healthz', { cache: 'no-store', credentials: 'same-origin' })
        .then(function (r) { return r.ok ? r.json() : null; })
        .then(function (h) { if (h && h.ok && !h.stopping && !leaving && !(typeof h.up === 'number' && h.up < UP_SETTLED)) fn(); }, function () { /* still unreachable: not a fault */ });
    }, 1500);
  }

  // Live updates: a stream that drops is normal (a restart, the phone sleeping) as long as it comes
  // back; one still down after 20s on a visible page, while online, is an error.
  var NativeES = window.EventSource;
  var streamsDown = 0; // live streams currently not connected: the server is away
  var backAt = 0; // when a stream last came back (the server may still be starting)
  if (NativeES) {
    var Wrapped = function (url, opts) {
      var es = new NativeES(url, opts);
      var timer = null;
      var since = 0;
      var path = String(url).replace(location.origin, '');
      var isDown = false;
      var setDown = function (d) { if (d !== isDown) { isDown = d; streamsDown += d ? 1 : -1; } };
      var clear = function () { clearTimeout(timer); timer = null; };
      es.addEventListener('open', function () { if (isDown) backAt = Date.now(); clear(); setDown(false); since = 0; if (queued().length) send([]); });
      es.addEventListener('error', function () {
        setDown(true);
        if (timer) return;
        since = since || Date.now();
        timer = setTimeout(function check() {
          timer = null;
          if (es.readyState === NativeES.OPEN) return;
          if (leaving || document.visibilityState !== 'visible' || !navigator.onLine) {
            since = 0;
            return;
          }
          report('sse', 'Live updates lost for 20s: ' + path.replace(/\?.*$/, '').replace(/^\/t\/[^/]+/, '/t/:ref'), null, { url: path.slice(0, 300), state: es.readyState === NativeES.CLOSED ? 'closed' : 'reconnecting' });
        }, 20000);
      });
      var close = es.close.bind(es);
      es.close = function () { clear(); setDown(false); close(); };
      return es;
    };
    Wrapped.prototype = NativeES.prototype;
    Wrapped.CONNECTING = NativeES.CONNECTING;
    Wrapped.OPEN = NativeES.OPEN;
    Wrapped.CLOSED = NativeES.CLOSED;
    window.EventSource = Wrapped;
  }
  // A phone keyboard that closes by itself while the owner is writing. On one Android phone
  // (Gboard, the installed app) the keyboard went away as the owner went to correct a word in a message
  // box; it never did on our test phones (Android 17, Chrome 145/157/158, Gboard 17). So that the
  // next time it happens the cause can be read off the error log, the last few seconds of what the
  // box saw (keys, edits, focus, taps, the keyboard's own resize, and who called blur) are kept,
  // and sent when the box loses focus with no tap anywhere else, or the keyboard closes while the
  // box is still focused just after an edit or a tap in it. Typing, a tap elsewhere, sending and
  // the page going to the background are left alone. At most 3 per page. A box can also lose the focus
  // with no blur() and without leaving the page (hidden, switched off or covered by a dialog), so the
  // report says which of those it was and where (away), and whether a script was driving the browser.
  (function () {
    var vv = window.visualViewport;
    if (!vv || !window.matchMedia || !matchMedia('(pointer: coarse)').matches) return;
    var trail = [];
    var told = 0;
    var tapOut = 0; // a tap that was not in the box being edited
    var tapIn = 0; // a tap in the box with no typing since: the case Chrome's spelling pop-up breaks
    var sentAt = 0; // Enter or a submit: the box empties and the keyboard may go, as asked
    var awayAt = 0; // the window lost focus or the page went to the background (home, recents, another app)
    var fullH = vv.height; // the tallest the visible area has been: no keyboard
    var lastH = vv.height;
    var opens = 0; // times the keyboard has come up
    function isField(el) {
      return !!(el && el.matches && el.matches('textarea, input:not([type]), input[type=text], input[type=search], [contenteditable=""], [contenteditable="true"]'));
    }
    function rec(what) {
      trail.push(Math.round(performance.now()) + ' ' + what);
      if (trail.length > 40) trail.shift();
    }
    function since() { return Math.round(performance.now()); }
    function part(n) {
      return n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className.trim() ? '.' + n.className.trim().split(/\s+/).slice(0, 5).join('.') : '');
    }
    // Why a box can't hold the focus just now, or '' when nothing on the page says so.
    function whyAway(el) {
      if (!el.isConnected) return 'taken off the page';
      if (el.disabled || (el.matches && el.matches(':disabled'))) return 'switched off';
      for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
        if (n.inert) return part(n) + ' made inert';
        if (n.tagName === 'DETAILS' && !n.open && n !== el) return part(n) + ' folded';
        var s = getComputedStyle(n);
        if (s.display === 'none') return part(n) + ' hidden';
        if (n === el && s.visibility !== 'visible') return part(n) + ' not visible';
      }
      var d = document.querySelector('dialog[open]');
      return d && !d.contains(el) ? part(d) + ' opened' : '';
    }
    function tell(message, el, away) {
      if (told >= 3 || leaving || document.visibilityState !== 'visible') return;
      told++;
      var standalone = matchMedia('(display-mode: standalone)').matches;
      report('keyboard', message, null, {
        field: describe(el),
        at: since(),
        trail: trail.slice(),
        installed: standalone,
        away: away || undefined,
        automated: navigator.webdriver === true || undefined,
        viewport: Math.round(vv.height) + ' of ' + Math.round(fullH),
      });
    }
    var origBlur = HTMLElement.prototype.blur;
    HTMLElement.prototype.blur = function () {
      if (isField(this)) rec('blur() called by ' + String(new Error().stack || '').split('\n').slice(2, 5).map(function (s) { return s.trim().replace(location.origin, ''); }).join(' < '));
      return origBlur.apply(this, arguments);
    };
    document.addEventListener('pointerdown', function (e) {
      var a = document.activeElement;
      // A tap on a box counts whether it was focused yet or not (keyboard.js does the same).
      var tapped = e.target && e.target.closest ? e.target.closest('textarea, input') : null;
      var inBox = (isField(a) && (e.target === a || (a.contains && a.contains(e.target)))) || isField(tapped);
      if (inBox) tapIn = Date.now(); else tapOut = Date.now();
      rec('tap ' + (inBox ? 'in the box' : describe(e.target)));
    }, true);
    document.addEventListener('keydown', function (e) {
      if (!isField(e.target)) return;
      tapIn = 0;
      if (e.key === 'Enter') sentAt = Date.now();
      rec('key ' + e.key + ' ' + e.keyCode + (e.isComposing ? ' composing' : ''));
    }, true);
    document.addEventListener('beforeinput', function (e) {
      if (!isField(e.target)) return;
      tapIn = 0;
      rec('edit ' + e.inputType + (e.data ? ' ' + JSON.stringify(e.data.slice(0, 20)) : '') + (e.isComposing ? ' composing' : ''));
    }, true);
    document.addEventListener('submit', function () { sentAt = Date.now(); rec('submit'); }, true);
    ['compositionstart', 'compositionend', 'contextmenu', 'selectstart'].forEach(function (n) {
      document.addEventListener(n, function (e) { if (isField(e.target)) rec(n); }, true);
    });
    var selAt = 0;
    document.addEventListener('selectionchange', function () {
      var a = document.activeElement;
      if (!isField(a) || Date.now() - selAt < 150) return;
      selAt = Date.now();
      rec('caret ' + a.selectionStart + '-' + a.selectionEnd + ' of ' + (a.value || '').length);
    });
    document.addEventListener('focusin', function (e) { if (isField(e.target)) rec('focus ' + describe(e.target)); }, true);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') awayAt = Date.now();
      rec('page ' + document.visibilityState);
    });
    // Leaving the app (home or recents gesture) blurs the window first: the box gets focusout with no new
    // target but stays document.activeElement, and the keyboard goes down. That close is the owner's.
    addEventListener('blur', function (e) {
      if (e.target !== window) return;
      awayAt = Date.now();
      rec('window lost focus');
    });
    document.addEventListener('focusout', function (e) {
      var el = e.target;
      if (!isField(el)) return;
      // The tap in the box no longer stands once focus has left it (keyboard.js disarms here too).
      tapIn = 0;
      rec('focus left the box' + (e.relatedTarget ? ' for ' + describe(e.relatedTarget) : ''));
      var away = e.relatedTarget ? '' : whyAway(el);
      // Wait a moment: the tap that moved focus may arrive just after, and a box re-made by a
      // live update takes the focus back at once.
      setTimeout(function () {
        if (Date.now() - tapOut < 1000 || Date.now() - sentAt < 1000 || document.visibilityState !== 'visible') return;
        if (isField(document.activeElement) || (e.relatedTarget && e.relatedTarget !== document.body)) return;
        // A tap in a frame (the live browser's picture) is a tap elsewhere this page never hears of.
        if (document.activeElement && document.activeElement.tagName === 'IFRAME') return;
        away = away || whyAway(el);
        if (away) rec('the box was ' + (/^(taken|switched)/.test(away) ? away : 'put away: ' + away));
        tell('Message box lost the keyboard with no tap elsewhere', el, away);
      }, 300);
    }, true);
    vv.addEventListener('resize', function () {
      var h = vv.height;
      if (h > fullH) fullH = h;
      var grew = h - lastH;
      lastH = h;
      if (grew < -150) opens++;
      rec('visible height ' + Math.round(h));
      var a = document.activeElement;
      // The keyboard closed (the visible area grew back to full) while the box is still focused.
      // Only if it stays closed: keyboard.js gives it back after Chrome's spelling pop-up closes it.
      // Closed straight after typing is the owner pressing Back or the keyboard's own down arrow, which
      // looks the same from here, so only a close after a tap in the box with no
      // typing since counts: the spelling pop-up case keyboard.js puts right.
      // Android only: an iPhone keyboard closing after a tap is its Done key.
      if (/Android/i.test(navigator.userAgent) && grew > 150 && h > fullH - 60 && isField(a) && tapIn && Date.now() - tapIn < 8000 && Date.now() - tapOut > 1000 && Date.now() - sentAt > 1000) {
        var tapped = tapIn;
        tapIn = 0;
        var was = opens;
        setTimeout(function () {
          // Still the same close: the keyboard has not come back (and been closed again) since, and the
          // owner has not left the app since the tap. This timer is held while the page is hidden, so it
          // can run only once they are back, with the box focused and the keyboard down as they left it.
          if (awayAt >= tapped || (document.hasFocus && !document.hasFocus())) return;
          if (opens === was && document.activeElement === a && vv.height > fullH - 60) tell('Keyboard closed by itself while editing a message box', a);
        }, 800);
      }
    });
  })();
})();

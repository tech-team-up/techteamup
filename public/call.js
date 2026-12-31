// Voice call with the assistant. The Call button in a task's header rings about that task; the
// top bar's rings about all the work. The microphone streams to the app's own voice service, the
// assistant's voice plays as it comes, and talking over it stops it at once (the service hears that
// and sends "stop"). The screen is kept on while the call is going, because a phone stops the
// microphone when it locks. The call lasts until the owner hangs up: if the line drops (the app or its
// voice service restarting, the phone changing network), the page reconnects to the same call.
//
// The call is a small bar, not a screen of its own, so the owner can use the app while talking about
// it: who, the state (Listening, Speaking...), the time, mute and hang up. A tap on the bar opens what
// has been said; another tap folds it away. It sits as a strip along the top or the bottom of the
// screen, or as a box in a corner: dragged anywhere, it settles on the nearest of those places, and
// the next call starts there. A strip takes its own room, so it never covers the page; a box floats.
//
// The call has to outlive the page it started on. Opening a task in the pane changes the page in place,
// but most moves (Overview, Projects, search, a task on a phone) load a new page, which would end the
// microphone and the call's socket. So while a call is on, the app's pages are shown inside a frame
// that fills the screen under the bar: the call (this page) stays where it is and every page loads in
// the frame exactly as it would on its own. The address bar, the tab's title and Back follow the frame.
// The frame stays once the call ends; the next full page load (a reload) is an ordinary page again.
import { hm } from './when.js';
import { parkStreams } from './live.js';
import { freezeTabTitle } from './tabtitle.js';

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const OUT_RATE = 24000; // the voice's audio
const STATES = { connecting: 'Connecting', reconnecting: 'Reconnecting', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking', ended: 'Call ended' };
// Tries to get the line back: quickly at first, then every 10 s, for as long as the call is kept
// (src/voice.js RESUME_MS); the network coming back or the page being shown again tries at once.
const RETRY_MS = [500, 1000, 2000, 4000, 8000];
const RESUME_MS = 5 * 60_000;
// Where the bar sits: a strip along the top or bottom, or a box in a corner.
const DOCKS = ['top', 'bottom', 'tl', 'tr', 'bl', 'br'];
const DOCK_KEY = 'callDock';
const PHONE_DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.2 14.6c4.9-4.5 12.7-4.5 17.6 0l-.1 2.6a1 1 0 0 1-1.1.9l-3-.5a1 1 0 0 1-.8-.8l-.4-2a12 12 0 0 0-6.8 0l-.4 2a1 1 0 0 1-.8.8l-3 .5a1 1 0 0 1-1.1-.9z" fill="currentColor" stroke="none"/></svg>';
const MIC_ON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';
const MIC_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M4 4l16 16"/></svg>';
const CHEVRON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6"/></svg>';

// This page is one of the app's pages shown in the call's frame (see the top of the file).
const inFrame = (() => {
  try {
    return window.top !== window && !!window.frameElement?.classList.contains('call-frame');
  } catch {
    return false;
  }
})();
const host = () => {
  try {
    return window.top.__ttuCall || null;
  } catch {
    return null;
  }
};

let current = null; // the call going on (this page only: a page in the frame asks the page above it)
let frame = null; // the frame the app's pages show in while a call is on
let held = false; // a step of history kept in hand while a call is on (holdBack)

// Every Call button: a task's (rings about that task) or the top bar's (rings about all the work,
// through the big picture chat). One listener for the page, so buttons in parts of the page that
// are redrawn keep working.
export function initCall() {
  if (document.documentElement.dataset.callReady) return;
  document.documentElement.dataset.callReady = '1';
  document.addEventListener('click', (e) => {
    if (e.target.closest?.('[data-call-off-close]')) return void document.querySelector('[data-call-off-dlg]')?.close();
    // Several agents: the top bar's button asks which one to call; each choice is a Call button.
    if (e.target.closest?.('[data-call-pick-close]')) return void document.querySelector('[data-call-pick-dlg]')?.close();
    if (e.target.closest?.('[data-call-pick]')) return void document.querySelector('[data-call-pick-dlg]')?.showModal();
    const btn = e.target.closest?.('[data-call]');
    if (!btn) return;
    btn.closest('[data-call-pick-dlg]')?.close();
    // Calls not set up yet: say how, instead of ringing.
    if (btn.hasAttribute('data-call-off')) return void document.querySelector('[data-call-off-dlg]')?.showModal();
    const root = btn.closest('[data-task-root]');
    const ref = btn.dataset.ref || root?.dataset.ref;
    if (!ref) return;
    const who = btn.dataset.who || document.documentElement.dataset.assistant || 'the assistant';
    const title = btn.dataset.title || root?.querySelector('h1')?.textContent || '';
    // A page in the call's frame: the call belongs to the page above it, which outlives this one.
    if (inFrame) return void host()?.start(ref, who, title);
    if (!current) current = startCall(ref, who, title);
    else current.show?.();
  });
  if (inFrame) return followedByTop();
  window.__ttuCall = {
    // A Call tapped in the frame: rings, or, with a call already on, opens the bar's transcript.
    start: (ref, who, title) => {
      if (!current) current = startCall(ref, who, title);
      else current.show?.();
    },
    sync: syncFromFrame,
  };
  keepCallOnThisPage();
}

// In the frame: the page above shows this page's address and title (the address bar, the tab, and a
// reload after the call all follow what the owner is looking at).
function followedByTop() {
  document.documentElement.classList.add('in-call-frame');
  const tell = () => host()?.sync(location.href, document.title);
  for (const k of ['pushState', 'replaceState']) {
    const f = history[k];
    history[k] = function (...a) {
      const r = f.apply(this, a);
      tell();
      return r;
    };
  }
  addEventListener('popstate', tell);
  addEventListener('hashchange', tell);
  const t = document.querySelector('title');
  if (t) new MutationObserver(tell).observe(t, { childList: true, characterData: true, subtree: true });
  tell();
}

function syncFromFrame(href, title) {
  if (!frame) return;
  try {
    const u = new URL(href);
    if (u.origin === location.origin && u.href !== location.href) history.replaceState(history.state, '', u.href);
  } catch {
    // not an address of ours
  }
  if (title && document.title !== title) document.title = title;
}

// Opens a page of the app in the call's frame (making the frame the first time). This page's own
// content is hidden once the frame has loaded, so the swap shows no blank page.
function openInFrame(url) {
  if (frame) {
    try {
      frame.contentWindow.location.assign(url);
    } catch {
      frame.src = url;
    }
    return;
  }
  frame = document.createElement('iframe');
  frame.className = 'call-frame';
  frame.name = 'ttu-call-frame';
  frame.title = 'TechTeamUp';
  frame.setAttribute('allow', 'microphone; clipboard-read; clipboard-write; screen-wake-lock; fullscreen');
  frame.addEventListener('load', () => {
    const root = document.documentElement;
    if (!root.classList.contains('call-framed')) {
      root.classList.add('call-framed');
      // This page is out of sight from now on: its live updates and tab title stop, the frame's run.
      parkStreams();
      freezeTabTitle();
    }
    try {
      syncFromFrame(frame.contentWindow.location.href, frame.contentDocument.title);
    } catch {
      // a page that isn't ours
    }
  });
  frame.src = url;
  document.body.append(frame);
}

// Back past the page the call started on would leave this page, and the call with it (on a phone,
// starting a call on a task and pressing Back). So when the call starts, a step of history is added
// (on the owner's tap, so the phone's Back button counts it). Back steps through every page opened in
// the frame as usual; Back from the page the call started on comes onto this step, which is put back
// at once, with a word on the bar: Back stops there until the call is over. Nothing is loaded or
// rewritten from a Back (a page loaded then would not be a step of history of its own).
function holdBack() {
  if (held) return;
  history.pushState({ ...(history.state || {}), callHold: 1 }, '', location.href);
  held = true;
}
function backPast() {
  if (history.state?.callHold) return;
  if (current && !current.ended) {
    history.forward();
    current.note?.('Hang up to go back further');
    return;
  }
  held = false;
  if (frame) history.back(); // the call is over: Back goes on to the page before
}

// While a call is on (or the app is in the call's frame), nothing loads a new page over this one:
// a move this page itself makes goes into the frame, the service worker's "open this task" (a
// notification tapped) is done in the frame, and leaving the page outright asks first.
function keepCallOnThisPage() {
  const live = () => !!current && !current.ended;
  const ours = (url) => {
    try {
      return new URL(url, location.href).origin === location.origin;
    } catch {
      return false;
    }
  };
  if (window.navigation) {
    window.navigation.addEventListener('navigate', (e) => {
      if (!(live() || frame) || !e.cancelable || e.hashChange || e.downloadRequest || e.formData) return;
      if (e.destination.sameDocument || !ours(e.destination.url)) return;
      e.preventDefault();
      openInFrame(e.destination.url);
    });
  } else {
    // No Navigation API: plain links this page hasn't handled itself (the window hears a click last).
    window.addEventListener('click', (e) => {
      if (!(live() || frame) || e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target.closest?.('a[href]');
      if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download') || !ours(a.href)) return;
      const u = new URL(a.href);
      if (u.pathname === location.pathname && u.search === location.search && u.hash) return;
      e.preventDefault();
      openInFrame(u.href);
    });
  }
  navigator.serviceWorker?.addEventListener('message', (e) => {
    if (e.data?.type !== 'open-url') return;
    const port = e.ports?.[0];
    if (!(live() || frame) || !ours(e.data.url)) return void port?.postMessage({ handled: false });
    openInFrame(new URL(e.data.url, location.href).href);
    port?.postMessage({ handled: true });
  });
  window.addEventListener('popstate', backPast);
  window.addEventListener('beforeunload', (e) => {
    if (!live()) return;
    e.preventDefault();
    e.returnValue = '';
  });
  // A theme picked in the frame: the bar follows it.
  window.addEventListener('storage', (e) => {
    if (e.key !== 'theme') return;
    if (e.newValue === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = e.newValue === 'light' ? 'light' : 'dark';
  });
}

// On Android, sound played through Web Audio goes out as media (media volume, loudspeaker), but
// sound arriving over a WebRTC connection is played as a call. So the voice is sent through a
// WebRTC connection inside the page (two ends, no network) and played from its far end: the phone
// treats the call as a call. Falls back to playing it directly if that can't be set up.
async function callChannel(ctx) {
  if (!window.RTCPeerConnection || !ctx.createMediaStreamDestination) return null;
  const dest = ctx.createMediaStreamDestination();
  const a = new RTCPeerConnection();
  const b = new RTCPeerConnection();
  a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate).catch(() => {});
  b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate).catch(() => {});
  const el = document.createElement('audio');
  el.autoplay = true;
  el.setAttribute('playsinline', '');
  el.hidden = true;
  document.body.append(el);
  const got = new Promise((resolve) => {
    b.ontrack = (e) => {
      el.srcObject = e.streams[0] || new MediaStream([e.track]);
      el.play().catch(() => {});
      resolve(true);
    };
  });
  for (const t of dest.stream.getAudioTracks()) a.addTrack(t, dest.stream);
  // Speech, mono, high quality: no need to save bandwidth inside one page.
  const hiq = (sdp) => sdp.replace(/a=fmtp:111 ([^\r\n]*)/, (m, p) => `a=fmtp:111 ${p};maxaveragebitrate=96000;useinbandfec=0`);
  const offer = await a.createOffer();
  await a.setLocalDescription({ type: 'offer', sdp: hiq(offer.sdp) });
  await b.setRemoteDescription(a.localDescription);
  const answer = await b.createAnswer();
  await b.setLocalDescription({ type: 'answer', sdp: hiq(answer.sdp) });
  await a.setRemoteDescription(b.localDescription);
  const ok = await Promise.race([got, new Promise((r) => setTimeout(() => r(false), 3000))]);
  const close = () => {
    a.close();
    b.close();
    el.srcObject = null;
    el.remove();
  };
  if (!ok) {
    close();
    return null;
  }
  return { node: dest, el, pcs: [a, b], close };
}

// Where the bar goes: where the owner last put it, else along the bottom on a phone (out of the
// way of the thumb's reach to the top, above the message box) and along the top on a computer.
function savedDock() {
  try {
    const d = localStorage.getItem(DOCK_KEY);
    if (DOCKS.includes(d)) return d;
  } catch {
    // private mode
  }
  return matchMedia('(max-width: 699px)').matches ? 'bottom' : 'top';
}

// The place nearest a point: the middle third of the top or bottom half is the strip there, the
// outer thirds are the corners.
export function dockAt(x, y, w, h) {
  const col = x < w / 3 ? 'l' : x > (2 * w) / 3 ? 'r' : 'c';
  const row = y < h / 2 ? 't' : 'b';
  if (col === 'c') return row === 't' ? 'top' : 'bottom';
  return row + col;
}

function startCall(ref, who, title) {
  const bar = document.createElement('div');
  bar.className = 'callbar';
  bar.setAttribute('role', 'region');
  bar.setAttribute('aria-label', `Call with ${who}`);
  bar.dataset.state = 'connecting';
  bar.innerHTML = `<div class="cb-main" title="Tap to show what's been said. Drag to move.">
    <span class="cb-avatar" aria-hidden="true">${esc(who.slice(0, 1))}</span>
    <span class="cb-text"><span class="cb-l1"><b class="cb-who">${esc(who)}</b><span class="cb-task">${esc(title)}</span></span><span class="cb-l2"><span class="cb-state" aria-live="polite">${STATES.connecting}</span><span class="cb-time">0:00</span></span></span>
    <span class="cb-acts"><button type="button" class="cb-more" aria-expanded="false" aria-label="Show what's been said">${CHEVRON}</button><button type="button" class="cb-mute" aria-pressed="false" aria-label="Mute">${MIC_ON}</button><button type="button" class="cb-end" aria-label="End call">${PHONE_DOWN}</button></span>
  </div>
  <div class="cb-panel" hidden><ol class="cb-lines" aria-live="polite"></ol><p class="cb-cost" hidden></p></div>`;
  document.body.append(bar);
  const stateEl = bar.querySelector('.cb-state');
  const lines = bar.querySelector('.cb-lines');
  const timeEl = bar.querySelector('.cb-time');
  const costEl = bar.querySelector('.cb-cost');
  const muteBtn = bar.querySelector('.cb-mute');
  const moreBtn = bar.querySelector('.cb-more');
  const panel = bar.querySelector('.cb-panel');
  const main = bar.querySelector('.cb-main');
  const rootStyle = document.documentElement.style;
  let ended = false;
  const call = { bar, get ended() { return ended; } };

  // A strip takes its own room (the pages under it are made that much shorter), so it never covers the
  // message box or the top bar, keyboard up or not. A corner box floats over the page, like a picture in
  // picture, wherever the owner has put it out of the way.
  const room = () => {
    const d = bar.dataset.dock;
    const r = bar.isConnected ? bar.getBoundingClientRect() : null;
    const top = r && d === 'top' ? r.height : 0;
    const bottom = r && d === 'bottom' ? r.height : 0;
    rootStyle.setProperty('--call-top', top ? `${top}px` : '');
    rootStyle.setProperty('--call-bottom', bottom ? `${bottom}px` : '');
    if (!rootStyle.getPropertyValue('--call-top')) rootStyle.removeProperty('--call-top');
    if (!rootStyle.getPropertyValue('--call-bottom')) rootStyle.removeProperty('--call-bottom');
  };
  const setDock = (d, save) => {
    bar.dataset.dock = d;
    document.documentElement.dataset.callDock = d;
    if (save) {
      try {
        localStorage.setItem(DOCK_KEY, d);
      } catch {
        // private mode
      }
    }
    room();
  };
  setDock(savedDock(), false);
  const sized = new ResizeObserver(room);
  sized.observe(bar);
  window.addEventListener('resize', room);
  // The pages show in the frame from the start, so the first move to another page is like every other.
  openInFrame(location.href);
  holdBack();

  // Call buttons show the call is on, here and in the frame (a tap on one then opens what's been said).
  const live = (on) => {
    for (const root of [document.documentElement, frame?.contentDocument?.documentElement]) if (root) root.toggleAttribute('data-call-live', on);
  };
  live(true);
  frame?.addEventListener('load', () => live(!ended));

  const toggle = (open = panel.hidden) => {
    panel.hidden = !open;
    bar.classList.toggle('open', open);
    moreBtn.setAttribute('aria-expanded', String(open));
    moreBtn.setAttribute('aria-label', open ? "Hide what's been said" : "Show what's been said");
    if (open) lines.scrollTop = lines.scrollHeight;
  };
  moreBtn.addEventListener('click', () => toggle());
  call.show = () => !ended && toggle(true);

  // Tap the bar: show or hide what's been said. Drag it: it follows, and settles on the nearest place.
  let press = null;
  main.addEventListener('pointerdown', (e) => {
    if (e.button || e.target.closest('button')) return;
    const r = bar.getBoundingClientRect();
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, dx: e.clientX - r.left, dy: e.clientY - r.top, moved: false };
    main.setPointerCapture(e.pointerId);
  });
  main.addEventListener('pointermove', (e) => {
    if (!press || e.pointerId !== press.id) return;
    if (!press.moved && Math.hypot(e.clientX - press.x, e.clientY - press.y) < 8) return;
    if (!press.moved) {
      press.moved = true;
      bar.classList.add('dragging');
      bar.dataset.dock = 'float';
      room();
    }
    const w = bar.offsetWidth;
    const h = main.offsetHeight;
    bar.style.left = `${Math.min(Math.max(0, e.clientX - Math.min(press.dx, w / 2)), innerWidth - w)}px`;
    bar.style.top = `${Math.min(Math.max(0, e.clientY - h / 2), innerHeight - h)}px`;
  });
  const release = (e) => {
    if (!press || e.pointerId !== press.id) return;
    const p = press;
    press = null;
    if (!p.moved) return void (e.type === 'pointerup' && toggle());
    bar.classList.remove('dragging');
    bar.style.left = bar.style.top = '';
    setDock(dockAt(e.clientX, e.clientY, innerWidth, innerHeight), true);
  };
  main.addEventListener('pointerup', release);
  main.addEventListener('pointercancel', release);

  let ws = null;
  let callId = 0; // the call's id, from the voice service: a reconnect carries on this call
  let downAt = 0; // when the line dropped (0 = up)
  let tries = 0;
  let retry = null;
  let mic = null;
  let stream = null;
  let lock = null;
  let muted = false;
  let startedAt = 0;
  let playAt = 0;
  let channel = null; // the call channel (see callChannel); null = straight to the speaker
  const playing = new Set();
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  ctx.resume();

  let noted = null; // a word on the bar for a moment (call.note), in place of the state
  const setState = (s, text) => {
    bar.dataset.state = s;
    if (!noted) stateEl.textContent = text || STATES[s] || s;
  };
  call.note = (text) => {
    clearTimeout(noted);
    stateEl.textContent = text;
    bar.classList.add('noted');
    noted = setTimeout(() => {
      noted = null;
      bar.classList.remove('noted');
      if (!ended) stateEl.textContent = STATES[bar.dataset.state] || bar.dataset.state;
    }, 3000);
  };
  const addLine = (whoKey, text, cut) => {
    const li = document.createElement('li');
    li.className = `cb-${whoKey}`;
    li.innerHTML = `<b>${whoKey === 'owner' ? 'You' : esc(who)}:</b> ${esc(text)}${cut ? ' …' : ''}`;
    const atEnd = lines.scrollHeight - lines.scrollTop - lines.clientHeight < 24;
    lines.append(li);
    while (lines.children.length > 60) lines.firstElementChild.remove();
    if (atEnd) lines.scrollTop = lines.scrollHeight;
  };
  const clock = setInterval(() => {
    if (!startedAt) return;
    const s = Math.floor((Date.now() - startedAt) / 1000);
    timeEl.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }, 500);

  // The voice: each piece is played straight after the one before; "stop" silences them all.
  const play = (buf) => {
    const pcm = new Int16Array(buf);
    if (!pcm.length) return;
    const b = ctx.createBuffer(1, pcm.length, OUT_RATE);
    const ch = b.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) ch[i] = pcm[i] / 32768;
    const s = ctx.createBufferSource();
    s.buffer = b;
    s.connect(channel ? channel.node : ctx.destination);
    const at = Math.max(ctx.currentTime + 0.02, playAt);
    s.start(at);
    playAt = at + b.duration;
    playing.add(s);
    s.onended = () => {
      playing.delete(s);
      if (!playing.size && ws?.readyState === 1) ws.send(JSON.stringify({ type: 'played' }));
    };
  };
  const silence = () => {
    for (const s of playing) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        // already ended
      }
    }
    playing.clear();
    playAt = 0;
  };

  const remove = () => {
    sized.disconnect();
    window.removeEventListener('resize', room);
    live(false);
    bar.remove();
    room();
    delete document.documentElement.dataset.callDock;
    if (current === call) current = null;
  };
  // Only the red button ends the call. Hung up: the bar says so for a moment and goes. Ended for a
  // reason (no microphone, the line not coming back): it stays, saying why, until closed.
  const finish = (why) => {
    if (ended) return;
    ended = true;
    clearInterval(clock);
    clearTimeout(retry);
    window.removeEventListener('online', reconnectNow);
    document.removeEventListener('visibilitychange', relock);
    silence();
    try {
      // Hanging up, said in words: a socket closing on its own is only the line dropping.
      if (ws?.readyState === 1) ws.send(JSON.stringify({ type: 'hangup' }));
      ws?.close();
    } catch {
      // closed already
    }
    stream?.getTracks().forEach((t) => t.stop());
    lock?.release().catch(() => {});
    channel?.close();
    ctx.close().catch(() => {});
    setState('ended', why || STATES.ended);
    live(false);
    bar.querySelector('.cb-acts').innerHTML = '<button type="button" class="cb-close">Close</button>';
    bar.querySelector('.cb-close').addEventListener('click', remove);
    if (!why) setTimeout(remove, 1200);
  };
  bar.querySelector('.cb-end').addEventListener('click', () => finish());
  muteBtn.addEventListener('click', () => {
    muted = !muted;
    muteBtn.setAttribute('aria-pressed', String(muted));
    muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    muteBtn.innerHTML = muted ? MIC_OFF : MIC_ON;
    bar.classList.toggle('muted', muted);
  });
  // Keep the screen on again when the page comes back (the lock ends when it is hidden).
  async function relock() {
    if (ended || document.visibilityState !== 'visible') return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    if (downAt) reconnectNow();
    if (navigator.wakeLock) lock = await navigator.wakeLock.request('screen').catch(() => null);
  }
  document.addEventListener('visibilitychange', relock);

  (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch (e) {
      return finish(e?.name === 'NotFoundError' ? 'No microphone was found.' : 'The microphone is blocked. Allow it for this site in your browser settings, then call again.');
    }
    if (ended) return stream.getTracks().forEach((t) => t.stop());
    relock();
    channel = await callChannel(ctx).catch((e) => {
      console.warn(`call channel: ${e?.message || e}`);
      return null;
    });
    bar.dataset.route = channel ? 'call' : 'media';
    await ctx.audioWorklet.addModule(new URL('./call-worklet.js', import.meta.url));
    mic = new AudioWorkletNode(ctx, 'call-mic');
    const sink = ctx.createGain();
    sink.gain.value = 0;
    ctx.createMediaStreamSource(stream).connect(mic).connect(sink).connect(ctx.destination);
    mic.port.onmessage = (e) => {
      if (!muted && ws?.readyState === 1) ws.send(e.data);
    };
    window.addEventListener('online', reconnectNow);
    connect();
  })().catch((e) => {
    console.error(`voice call: ${e?.message || e}`);
    finish("Couldn't start the call. Try again in a moment.");
  });

  function connect() {
    if (ended) return;
    const q = callId ? `?resume=${callId}` : '';
    const sock = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/t/${encodeURIComponent(ref)}/call${q}`);
    ws = sock;
    sock.binaryType = 'arraybuffer';
    sock.onopen = () => {
      if (!startedAt) startedAt = Date.now();
    };
    sock.onmessage = (e) => {
      if (typeof e.data !== 'string') return play(e.data);
      let m;
      try {
        m = JSON.parse(e.data);
      } catch {
        return;
      }
      if (m.type === 'call') {
        callId = m.id;
        downAt = 0;
        tries = 0;
        bar.dataset.call = String(m.id);
      } else if (m.type === 'state') setState(m.state);
      else if (m.type === 'stop') silence();
      else if (m.type === 'line') addLine(m.who, m.text, m.cut);
      else if (m.type === 'error') setState('listening', m.text);
      else if (m.type === 'cost') {
        costEl.textContent = m.text;
        costEl.hidden = !m.text;
      } else if (m.type === 'timing') bar.dataset.lastTiming = JSON.stringify(m);
    };
    sock.onclose = () => {
      if (ended || ws !== sock) return;
      // Never got through: the call can't start. Got through before: the line dropped, so get it back.
      if (!callId) return finish(`Couldn't start the call. Try again in a moment (${hm(Date.now())}).`);
      silence();
      if (!downAt) downAt = Date.now();
      if (Date.now() - downAt > RESUME_MS) return finish('The line dropped and could not be got back. Call again.');
      setState('reconnecting');
      clearTimeout(retry);
      retry = setTimeout(connect, RETRY_MS[Math.min(tries++, RETRY_MS.length - 1)] || 10_000);
    };
  }
  function reconnectNow() {
    if (ended || !downAt || ws?.readyState === 0) return;
    clearTimeout(retry);
    tries = 0;
    connect();
  }
  return call;
}

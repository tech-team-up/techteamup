// Voice call with the assistant on a task. The Call button in a task's header opens
// the call: the microphone streams to the app's own voice service, the assistant's voice plays as
// it comes, and talking over it stops it at once (the service hears that and sends "stop").
// The screen is kept on while the call is going, because a phone stops the microphone when it locks.
// The call lasts until the owner hangs up: if the line drops (the app or its voice service
// restarting, the phone changing network), the page reconnects to the same call and carries on.
import { hm } from './when.js';

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const OUT_RATE = 24000; // the voice's audio
const STATES = { connecting: 'Connecting', reconnecting: 'Reconnecting', listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking', ended: 'Call ended' };
// Tries to get the line back: quickly at first, then every 10 s, for as long as the call is kept
// (src/voice.js RESUME_MS); the network coming back or the page being shown again tries at once.
const RETRY_MS = [500, 1000, 2000, 4000, 8000];
const RESUME_MS = 5 * 60_000;
const PHONE_DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3.2 14.6c4.9-4.5 12.7-4.5 17.6 0l-.1 2.6a1 1 0 0 1-1.1.9l-3-.5a1 1 0 0 1-.8-.8l-.4-2a12 12 0 0 0-6.8 0l-.4 2a1 1 0 0 1-.8.8l-3 .5a1 1 0 0 1-1.1-.9z" fill="currentColor" stroke="none"/></svg>';
const MIC_ON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';
const MIC_OFF = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M4 4l16 16"/></svg>';

let current = null;

// Every Call button: a task's (rings about that task) or the top bar's (rings about all the work,
// through the big picture chat). One listener for the page, so buttons in parts of the page that
// are redrawn keep working.
export function initCall() {
  if (document.documentElement.dataset.callReady) return;
  document.documentElement.dataset.callReady = '1';
  document.addEventListener('click', (e) => {
    if (e.target.closest?.('[data-call-off-close]')) return void document.querySelector('[data-call-off-dlg]')?.close();
    const btn = e.target.closest?.('[data-call]');
    if (!btn || current) return;
    // Calls not set up yet: say how, instead of ringing.
    if (btn.hasAttribute('data-call-off')) return void document.querySelector('[data-call-off-dlg]')?.showModal();
    const root = btn.closest('[data-task-root]');
    const ref = btn.dataset.ref || root?.dataset.ref;
    if (!ref) return;
    current = startCall(ref, btn.dataset.who || document.documentElement.dataset.assistant || 'the assistant', btn.dataset.title || root?.querySelector('h1')?.textContent || '');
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

function startCall(ref, who, title) {
  const d = document.createElement('dialog');
  d.className = 'callview';
  d.setAttribute('aria-label', `Call with ${who}`);
  d.innerHTML = `<div class="cv-top"><span class="cv-avatar" aria-hidden="true">${esc(who.slice(0, 1))}</span><h2>${esc(who)}</h2><p class="cv-task">${esc(title)}</p><p class="cv-state" aria-live="polite">${STATES.connecting}</p><p class="cv-time">0:00</p><p class="cv-cost" hidden></p></div>
  <ol class="cv-lines" aria-live="polite"></ol>
  <div class="cv-acts"><button type="button" class="cv-mute" aria-pressed="false" aria-label="Mute">${MIC_ON}</button><button type="button" class="cv-end" aria-label="End call">${PHONE_DOWN}</button></div>`;
  document.body.append(d);
  d.showModal();
  const stateEl = d.querySelector('.cv-state');
  const lines = d.querySelector('.cv-lines');
  const timeEl = d.querySelector('.cv-time');
  const costEl = d.querySelector('.cv-cost');
  const muteBtn = d.querySelector('.cv-mute');

  let ws = null;
  let callId = 0; // the call's id, from the voice service: a reconnect carries on this call
  let downAt = 0; // when the line dropped (0 = up)
  let tries = 0;
  let retry = null;
  let mic = null;
  let stream = null;
  let lock = null;
  let muted = false;
  let ended = false;
  let startedAt = 0;
  let playAt = 0;
  let channel = null; // the call channel (see callChannel); null = straight to the speaker
  const playing = new Set();
  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  ctx.resume();

  const setState = (s, text) => {
    d.dataset.state = s;
    stateEl.textContent = text || STATES[s] || s;
  };
  const addLine = (whoKey, text, cut) => {
    const li = document.createElement('li');
    li.className = `cv-${whoKey}`;
    li.innerHTML = `<b>${whoKey === 'owner' ? 'You' : esc(who)}:</b> ${esc(text)}${cut ? ' …' : ''}`;
    lines.append(li);
    while (lines.children.length > 40) lines.firstElementChild.remove();
    lines.scrollTop = lines.scrollHeight;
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

  const finish = (why) => {
    if (ended) return;
    ended = true;
    clearInterval(clock);
    clearTimeout(retry);
    window.removeEventListener('online', reconnectNow);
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
    d.querySelector('.cv-acts').innerHTML = '<button type="button" class="btn secondary cv-close">Close</button>';
    d.querySelector('.cv-close').addEventListener('click', () => d.close());
    if (!why) setTimeout(() => d.open && d.close(), 1200);
    if (!d.open) {
      d.remove();
      current = null;
    }
  };
  // Only the red button (or Close once it has ended) ends the call: Back on a phone does not, and
  // if the browser closes the dialog anyway it opens straight back up.
  d.addEventListener('close', () => {
    if (!ended) {
      d.showModal();
      return;
    }
    d.remove();
    current = null;
  });
  d.addEventListener('cancel', (e) => e.preventDefault());
  d.querySelector('.cv-end').addEventListener('click', () => finish());
  muteBtn.addEventListener('click', () => {
    muted = !muted;
    muteBtn.setAttribute('aria-pressed', String(muted));
    muteBtn.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    muteBtn.innerHTML = muted ? MIC_OFF : MIC_ON;
    d.classList.toggle('muted', muted);
  });
  // Keep the screen on again when the page comes back (the lock ends when it is hidden).
  const relock = async () => {
    if (ended || document.visibilityState !== 'visible') return;
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    if (downAt) reconnectNow();
    if (navigator.wakeLock) lock = await navigator.wakeLock.request('screen').catch(() => null);
  };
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
    d.dataset.route = channel ? 'call' : 'media';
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
        d.dataset.call = String(m.id);
      } else if (m.type === 'state') setState(m.state);
      else if (m.type === 'stop') silence();
      else if (m.type === 'line') addLine(m.who, m.text, m.cut);
      else if (m.type === 'error') setState('listening', m.text);
      else if (m.type === 'cost') {
        costEl.textContent = m.text;
        costEl.hidden = !m.text;
      } else if (m.type === 'timing') d.dataset.lastTiming = JSON.stringify(m);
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
  return d;
}

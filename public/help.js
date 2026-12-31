/* Help & feedback: the button above Account (in the Account menu on phones), and the tab on the right
   edge where the people who run the server answer, open this panel.
   What someone types or says goes to the TechTeamUp team on GitHub: their agent writes it up, the
   app takes out anything private and the project's relay posts it (src/help.js). The panel follows
   the report until it is posted and shows the link; it keeps their earlier reports below.
   A device-made id means a retried send never makes a second report; a failed send keeps the words. */
import { timed } from './net.js';

const me = document.querySelector('script[src*="help.js"]');
const voiceOn = me?.dataset.voice === '1';
const priv = me?.dataset.private === '1'; // it goes to the people who run this server, not to GitHub
const agent = document.documentElement.dataset.assistant || 'Your agent';
const MIC = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';
const STOP = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor"/></svg>';
const EXT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';
const PLACE = { problem: 'What did you do, and what went wrong?', idea: 'What were you trying to get done, and what would help?', question: 'What would you like to know?' };
const LABEL = { problem: 'What happened?', idea: 'What would help?', question: 'Your question' };
const STEP = { typing: 'Typing up your voice note…', writing: `${agent} is writing it up…`, posting: 'Posting it on GitHub…' };
const FINAL = new Set(['posted', 'sent', 'failed']);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const api = async (method, url, body) => {
  // Reads give up after a short wait (net.js), so a stalled phone connection never freezes the panel.
  const r = await (method === 'GET' ? timed : fetch)(url, { method, credentials: 'same-origin', headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Couldn't send (${r.status}). Try again.`);
  return j;
};
const postLink = (r) => `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.post)}${r.number ? ` #${r.number}` : ''} on GitHub${EXT}</a>`;

let dlg = null;
let state = { cid: uid(), voice: null, rec: null, following: null };

function build() {
  dlg = document.createElement('dialog');
  dlg.className = 'help-dlg';
  dlg.setAttribute('aria-labelledby', 'help-h');
  dlg.innerHTML = `<div class="help-in">
    <div class="help-head"><h2 id="help-h">Help &amp; feedback</h2><button type="button" class="help-x" data-help-close aria-label="Close">×</button></div>
    <form class="help-form" novalidate>
      <p class="help-lead">${priv ? 'Ask for help, or tell us about a problem or an idea. It goes straight to TechTeamUp support.' : `Tell the TechTeamUp team about a problem, an idea or a question. ${esc(agent)} writes it up and posts it for you on GitHub.`}</p>
      <div class="help-kinds" role="radiogroup" aria-label="What is it?">
        <label><input type="radio" name="kind" value="problem" checked><span>Problem</span></label>
        <label><input type="radio" name="kind" value="idea"><span>Idea</span></label>
        <label><input type="radio" name="kind" value="question"><span>Question</span></label>
      </div>
      <label class="help-l" for="help-words">${LABEL.problem}</label>
      <div class="help-box"><textarea id="help-words" name="message" rows="5" maxlength="5000" placeholder="${esc(PLACE.problem)}"></textarea>${voiceOn ? `<button type="button" class="help-mic" aria-label="Record a voice note" title="Record a voice note">${MIC}</button>` : ''}</div>
      <p class="help-voice" hidden><span></span> <button type="button" class="help-linkbtn" data-voice-remove>Remove</button></p>
      <p class="help-note">${priv ? 'This is private. Support sees your words, your name and email, which page you were on, and your browser and screen size. No picture of your screen is sent. Leave out passwords and keys.' : "It's posted in public on GitHub. Names, emails, links and anything about your tasks are left out, and no screenshot is sent."}</p>
      <p class="help-err" role="alert" hidden></p>
      <div class="help-acts"><button type="button" class="btn secondary" data-help-close>Cancel</button><button type="submit" class="btn primary" data-help-send>Send</button></div>
    </form>
    <div class="help-state" hidden aria-live="polite"></div>
    <div class="help-mine" hidden><h3>Your reports</h3><ul></ul></div>
  </div>`;
  document.body.append(dlg);
  const form = dlg.querySelector('form');
  const ta = form.querySelector('textarea');
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg || e.target.closest('[data-help-close]')) close();
    if (e.target.closest('[data-help-again]')) showForm(true);
    if (e.target.closest('[data-voice-remove]')) dropVoice();
  });
  dlg.addEventListener('close', () => stopRec(true));
  form.addEventListener('change', (e) => {
    if (e.target.name !== 'kind') return;
    ta.placeholder = PLACE[e.target.value];
    form.querySelector('.help-l').textContent = LABEL[e.target.value];
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    send();
  });
  form.querySelector('.help-mic')?.addEventListener('click', () => (state.rec ? stopRec() : startRec()));
}

function open() {
  if (!dlg) build();
  // An answer not read yet comes first, above the form.
  dlg.classList.toggle('help-news', priv && !!document.querySelector('.help-dot'));
  if (!dlg.open) dlg.showModal();
  if (state.following) follow(state.following);
  else showForm(false);
  loadMine();
}
function close() {
  dlg?.close();
}

function showForm(fresh) {
  const form = dlg.querySelector('form');
  if (fresh) {
    form.reset();
    form.querySelector('.help-l').textContent = LABEL.problem;
    form.querySelector('textarea').placeholder = PLACE.problem;
    state.cid = uid();
    state.shown = null;
    dropVoice();
  }
  form.hidden = false;
  dlg.querySelector('.help-state').hidden = true;
  if (!document.querySelector('.help-dot')) setTimeout(() => form.querySelector('textarea').focus(), 30);
}

function err(text) {
  const p = dlg.querySelector('.help-err');
  p.textContent = text || '';
  p.hidden = !text;
}

async function send() {
  const form = dlg.querySelector('form');
  const fd = new FormData(form);
  const message = String(fd.get('message') || '').trim();
  if (state.rec) await stopRec();
  if (message.length < 3 && !state.voice) {
    err('Tell us a little more first.');
    form.querySelector('textarea').focus();
    return;
  }
  err('');
  const btn = form.querySelector('[data-help-send]');
  btn.disabled = true;
  try {
    const r = await api('POST', '/api/help', { kind: fd.get('kind'), message, voice: state.voice?.id || null, client_id: state.cid, page: location.href, viewport: `${innerWidth}x${innerHeight}` });
    state.voice = null;
    follow(r.id, r);
  } catch (e) {
    err(navigator.onLine ? e.message : "You're offline. Nothing was lost: press Send again when you're back.");
  } finally {
    btn.disabled = false;
  }
}

// Shows a report's progress until it is posted (or fails), even with the panel closed meanwhile.
async function follow(id, first = null) {
  state.following = id;
  let r = first;
  for (;;) {
    if (!r) {
      try {
        r = await api('GET', `/api/help/${id}`);
      } catch {
        r = null;
      }
    }
    if (state.following !== id) return;
    if (r) render(r);
    if (r && FINAL.has(r.status)) break;
    r = null;
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  state.following = null;
  loadMine();
}

function render(r) {
  const box = dlg.querySelector('.help-state');
  const form = dlg.querySelector('form');
  if (r.status === 'failed') {
    form.hidden = false;
    box.hidden = true;
    err(`It wasn't ${priv ? 'sent' : 'posted'}: ${r.error || 'something went wrong'} Your words are still here.`);
    if (!dlg.open) toast(`Your report wasn't ${priv ? 'sent' : 'posted'}. Open Help & feedback to send it again.`);
    return;
  }
  form.hidden = true;
  box.hidden = false;
  if (r.status === 'sent') {
    state.cid = uid();
    state.shown = r.id;
    box.innerHTML = `<p class="help-done">Thanks, support has it. The answer will show here, with a dot on Help &amp; feedback when it's in.</p><p class="help-title">${esc(r.title)}</p><div class="help-acts"><button type="button" class="btn secondary" data-help-again>Send another</button><button type="button" class="btn primary" data-help-close>Close</button></div>`;
    return;
  }
  if (r.status === 'posted') {
    state.cid = uid();
    state.shown = r.id; // shown above, so not again in Your reports
    box.innerHTML = `<p class="help-done">Thanks, it's posted on GitHub. The TechTeamUp team will see it, and anyone can follow it.</p><p class="help-post">${postLink(r)}</p><p class="help-title">${esc(r.title)}</p><div class="help-acts"><button type="button" class="btn secondary" data-help-again>Send another</button><button type="button" class="btn primary" data-help-close>Close</button></div>`;
    if (!dlg.open) toast(`Your report is on GitHub: ${r.post}${r.number ? ` #${r.number}` : ''}.`, r.url);
    return;
  }
  box.innerHTML = `<p class="help-busy"><i class="help-spin" aria-hidden="true"></i>${esc(STEP[r.status] || 'Sending…')}</p>${r.error ? `<p class="help-note">${esc(r.error)}</p>` : ''}<p class="help-note">You can close this: it carries on, ${priv ? 'and it stays in your list here.' : "and the link shows here when it's posted."}</p>`;
}

async function loadMine() {
  try {
    const { reports } = await api('GET', '/api/help');
    const wrap = dlg.querySelector('.help-mine');
    const list = (reports || []).filter((r) => r.id !== state.following && r.id !== state.shown);
    wrap.hidden = !list.length;
    wrap.querySelector('ul').innerHTML = list
      .map((r) => priv && r.status === 'sent' ? `<li class="help-qa"><span class="help-t">${esc(r.words || r.title)}</span>${r.answer ? `<p class="help-answer"><b>Support${r.answered_at ? `, ${esc(new Date(r.answered_at).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}` : ''}</b>${esc(r.answer)}</p>` : '<span class="help-st">Waiting for an answer</span>'}</li>` : `<li>${r.status === 'posted' ? postLink(r) : `<span class="help-st">${r.status === 'failed' ? (priv ? 'Not sent' : 'Not posted') : 'Sending'}</span>`}<span class="help-t">${esc(r.title)}</span>${r.status === 'failed' ? `<button type="button" class="help-linkbtn" data-help-retry="${r.id}">Try again</button>` : ''}</li>`)
      .join('');
    if (priv && list.some((r) => r.answer) && document.querySelector('.help-dot')) api('POST', '/api/help/seen').then(() => document.querySelectorAll('.help-dot').forEach((d) => d.remove())).catch(() => {});
    wrap.querySelectorAll('[data-help-retry]').forEach((b) =>
      b.addEventListener('click', async () => {
        b.disabled = true;
        try {
          const r = await api('POST', `/api/help/${b.dataset.helpRetry}/retry`);
          follow(r.id, r);
        } catch (e) {
          err(e.message);
        }
      }),
    );
  } catch {
    // the list is a convenience; the form still works
  }
}

function toast(text, href = '') {
  const t = document.createElement('div');
  t.className = 'help-toast';
  t.setAttribute('role', 'status');
  t.innerHTML = href ? `${esc(text)} <a href="${esc(href)}" target="_blank" rel="noopener">Open</a>` : esc(text);
  document.body.append(t);
  setTimeout(() => t.remove(), 8000);
}

// Voice note: recorded here, uploaded like any file, typed up by the install, then written up.
async function startRec() {
  if (!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder)) return err("This browser can't record. Use the microphone on your keyboard instead.");
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    return err(e?.name === 'NotFoundError' ? 'No microphone was found.' : 'The microphone is blocked. Allow it for this site in your browser settings, then try again.');
  }
  const types = [['audio/webm;codecs=opus', 'webm'], ['audio/ogg;codecs=opus', 'ogg'], ['audio/mp4', 'm4a']];
  const [mime, ext] = types.find(([m]) => MediaRecorder.isTypeSupported?.(m)) || ['', 'webm'];
  const mr = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  const chunks = [];
  const began = Date.now();
  const mic = dlg.querySelector('.help-mic');
  const line = dlg.querySelector('.help-voice');
  mr.addEventListener('dataavailable', (e) => e.data?.size && chunks.push(e.data));
  const done = new Promise((ok) => mr.addEventListener('stop', ok, { once: true }));
  state.rec = { mr, stream, began, done, discard: false, timer: setInterval(() => (line.querySelector('span').textContent = `Recording ${mmss((Date.now() - began) / 1000)}`), 250) };
  mic.innerHTML = STOP;
  mic.classList.add('on');
  mic.setAttribute('aria-label', 'Stop recording');
  line.hidden = false;
  line.querySelector('span').textContent = 'Recording 0:00';
  err('');
  mr.start(1000);
  state.rec.saved = done.then(async () => {
    const r = state.rec;
    state.rec = null;
    clearInterval(r.timer);
    stream.getTracks().forEach((t) => t.stop());
    mic.innerHTML = MIC;
    mic.classList.remove('on');
    mic.setAttribute('aria-label', 'Record a voice note');
    const seconds = (Date.now() - began) / 1000;
    if (r.discard) return;
    if (!chunks.length || seconds < 0.8) {
      line.hidden = true;
      return err('Nothing was recorded. Tap the microphone and speak.');
    }
    const type = (chunks[0].type || mime || 'audio/webm').split(';')[0];
    line.querySelector('span').textContent = 'Saving the voice note…';
    try {
      const res = await fetch(`/ask/upload?name=${encodeURIComponent(`help-voice-note.${ext}`)}&seconds=${seconds.toFixed(1)}`, { method: 'PUT', credentials: 'same-origin', headers: { 'content-type': type }, body: new Blob(chunks, { type }) });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || `Couldn't save it (${res.status}).`);
      state.voice = { id: j.id, seconds };
      line.querySelector('span').textContent = `Voice note ${mmss(seconds)}, typed up when you send`;
    } catch (e) {
      line.hidden = true;
      err(e.message);
    }
  });
}
async function stopRec(discard = false) {
  if (!state.rec) return;
  state.rec.discard = discard;
  const { mr, saved } = state.rec;
  if (mr.state !== 'inactive') mr.stop();
  await saved;
}
function dropVoice() {
  if (state.voice?.id) fetch(`/uploads/${encodeURIComponent(state.voice.id)}`, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});
  state.voice = null;
  const line = dlg?.querySelector('.help-voice');
  if (line) line.hidden = true;
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-help-open]');
  if (!b) return;
  e.preventDefault();
  b.closest('details')?.removeAttribute('open'); // the Account menu on phones closes behind it
  open();
});

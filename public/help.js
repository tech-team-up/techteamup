/* Help & feedback: the Feedback tab on the right edge opens this panel, which is for sending something new. What they
   sent before and the answers are on /feedback (src/helpviews.js), whose buttons work from here too.
   What someone types or says goes to the TechTeamUp team on GitHub: their agent writes it up, the
   app takes out anything private and the project's relay posts it (src/help.js). The panel follows
   the report until it is posted and shows the link.
   Where help is private they may add one picture: of the page behind the panel, or one they choose or paste. It is taken
   only when they ask, shown before it goes, and can be taken off again.
   A voice note stays here until the report it went with has gone: one that couldn't be saved is saved again by Send,
   and nothing goes without it unless they remove it.
   A device-made id means a retried send never makes a second report; a failed send keeps the words. */
import { ME } from './mine.js'; // whose page this is: nothing goes under anyone who signs in here after
import { timed } from './net.js';

const me = document.querySelector('script[src*="help.js"]');
const voiceOn = me?.dataset.voice === '1';
const priv = me?.dataset.private === '1'; // it goes to the people who run this server, not to GitHub
const past = me?.dataset.past === '1';
const WAY = me?.dataset.beside === '1' ? 'Open Help & feedback' : 'Press Feedback'; // this panel, from any page
const agent = document.documentElement.dataset.assistant || 'Your agent';
const MIC = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';
const STOP = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor"/></svg>';
const CAM = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l1.6-2.5h6.8L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.2" r="3.4"/></svg>';
const PIC = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="14" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m5 17 4.5-4.5 3 3L16 12l4 4"/></svg>';
const EXT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';
const PLACE = { problem: 'What did you do, and what went wrong?', idea: 'What were you trying to get done, and what would help?', question: 'What would you like to know?' };
const LABEL = { problem: 'What happened?', idea: 'What would help?', question: 'Your question' };
const STEP = { typing: 'Typing up your voice note…', writing: `${agent} is writing it up…`, posting: 'Posting it on GitHub…' };
const FINAL = new Set(['posted', 'sent', 'failed']);
const STALL_MS = 30_000; // a voice note is given up on when nothing has moved for this long, however long it takes in all

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) => (c ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (c / 4)))).toString(16)));
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const api = async (method, url, body) => {
  // Reads give up after a short wait (net.js), so a stalled phone connection never freezes the panel.
  const r = await (method === 'GET' ? timed : fetch)(url, { method, credentials: 'same-origin', headers: { accept: 'application/json', ...(body ? { 'content-type': 'application/json', ...(ME ? { 'x-for-person': ME } : {}) } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || `Couldn't send (${r.status}). Try again.`);
  return j;
};
const postLink = (r) => `<a href="${esc(r.url)}" target="_blank" rel="noopener">${esc(r.post)}${r.number ? ` #${r.number}` : ''} on GitHub${EXT}</a>`;

let dlg = null;
let state = { cid: uid(), pic: null, note: null, asking: false, sending: false, posting: false, following: null };

function build() {
  dlg = document.createElement('dialog');
  dlg.className = 'help-dlg';
  dlg.setAttribute('aria-labelledby', 'help-h');
  dlg.setAttribute('data-help-capture-exclude', ''); // a picture of the page is of what is behind this
  dlg.innerHTML = `<div class="help-in">
    <div class="help-head"><h2 id="help-h">Help &amp; feedback</h2><button type="button" class="help-x" data-help-close aria-label="Close">×</button></div>
    <form class="help-form" novalidate>
      <p class="help-lead">${priv ? 'Ask for help, or tell us about a problem or an idea. It goes straight to TechTeamUp support.' : `Tell the TechTeamUp team about a problem, an idea or a question. It's posted for you on GitHub.`}</p>
      ${past ? '<p class="help-past"></p>' : ''}
      <div class="help-kinds" role="radiogroup" aria-label="What is it?">
        <label><input type="radio" name="kind" value="problem" checked><span>Problem</span></label>
        <label><input type="radio" name="kind" value="idea"><span>Idea</span></label>
        <label><input type="radio" name="kind" value="question"><span>Question</span></label>
      </div>
      <label class="help-l" for="help-words">${LABEL.problem}</label>
      <div class="help-box"><textarea id="help-words" name="message" rows="5" maxlength="5000" placeholder="${esc(PLACE.problem)}"></textarea>${voiceOn ? `<button type="button" class="help-mic" aria-label="Record a voice note" title="Record a voice note">${MIC}</button>` : ''}</div>
      <p class="help-voice" hidden><span></span> <button type="button" class="help-linkbtn" data-voice-remove>Remove</button></p>
      ${priv ? `<div class="help-pic"><div class="help-pic-acts"><button type="button" class="btn secondary" data-pic-page>${CAM}<span>Add a screenshot</span></button><label class="btn secondary">${PIC}<span>Choose a picture</span><input type="file" accept="image/png,image/jpeg,image/webp" aria-label="Choose a picture"></label></div>
        <div class="help-pic-on" hidden><a target="_blank" rel="noopener" title="See it full size"><img alt="The picture that will be sent"></a><div><p>This picture goes with your message. Check it shows only what you want support to see.</p><button type="button" class="help-linkbtn" data-pic-remove>Remove picture</button></div></div></div>` : ''}
      <p class="help-note">${priv ? 'This is private. Support sees your words, any picture you add, your name and email, which page you were on, and your browser and screen size. Leave out passwords and keys.' : "It's posted in public on GitHub. Names, emails, links and anything about your tasks are left out, and no screenshot is sent."}</p>
      <p class="help-err" role="alert" hidden></p>
      <div class="help-acts"><button type="button" class="btn secondary" data-help-close>Cancel</button><button type="submit" class="btn primary" data-help-send>Send</button></div>
    </form>
    <div class="help-state" hidden aria-live="polite"></div>
  </div>`;
  document.body.append(dlg);
  const form = dlg.querySelector('form');
  const ta = form.querySelector('textarea');
  dlg.addEventListener('click', (e) => {
    if (e.target === dlg || e.target.closest('[data-help-close]')) close();
    if (e.target.closest('[data-help-again]')) showForm(true);
    if (e.target.closest('[data-voice-remove]')) removeNote();
    if (e.target.closest('[data-pic-page]')) takePicture();
    if (e.target.closest('[data-pic-remove]')) dropPicture();
  });
  dlg.addEventListener('close', () => {
    // On the list they just added to: drawn again with it, unless they have started on another.
    if (/^\/feedback\/?$/.test(location.pathname) && state.shown && form.hidden) location.reload();
    if (state.note?.mr?.state === 'recording') dropNote(); // stopped already, by them or by Send: it is kept
  });
  form.addEventListener('change', (e) => {
    if (e.target.type === 'file') {
      const f = e.target.files[0];
      e.target.value = '';
      return f && usePicture(() => f);
    }
    if (e.target.name !== 'kind') return;
    ta.placeholder = PLACE[e.target.value];
    form.querySelector('.help-l').textContent = LABEL[e.target.value];
  });
  if (priv) ta.addEventListener('paste', (e) => {
    const f = [...(e.clipboardData?.files || [])].find((x) => x.type.startsWith('image/'));
    if (!f) return;
    e.preventDefault();
    usePicture(() => f);
  });
  ta.addEventListener('input', () => {
    state.cid = uid(); // other words are another report, for the same reason as with a note or a picture
    pastLink();
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    send();
  });
  form.querySelector('.help-mic')?.addEventListener('click', () => (state.note ? stopRec() : startRec()));
}

function open() {
  if (!dlg) build();
  if (!dlg.open) dlg.showModal();
  if (state.following) follow(state.following);
  else showForm(false);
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
    dropNote();
    dropPicture();
  }
  form.hidden = false;
  dlg.querySelector('.help-state').hidden = true;
  const line = form.querySelector('.help-past');
  if (line) line.innerHTML = priv && document.querySelector('.help-dot') ? 'Support has answered you. <a href="/feedback">Read the answer</a>' : `<a href="/feedback">See what you've sent before</a>`;
  pastLink();
  setTimeout(() => form.querySelector('textarea').focus(), 30);
}

// The way to what they sent before, while leaving for it loses nothing.
function pastLink() {
  const p = dlg?.querySelector('.help-past');
  if (p) p.hidden = !!(dlg.querySelector('textarea').value.trim() || state.pic || state.note);
}

function err(text) {
  const p = dlg.querySelector('.help-err');
  p.textContent = text || '';
  p.hidden = !text;
}

// Nothing went. Said in the panel, and on the page when they closed the panel after pressing Send.
function notSent(text) {
  err(text);
  if (!dlg.open) toast(`Your report wasn't ${priv ? 'sent' : 'posted'}. ${WAY} to send it again.`);
}

async function send() {
  const form = dlg.querySelector('form');
  const { pic, note } = state;
  if (state.sending || (pic && !pic.url)) return; // on its way already, or a picture still being drawn: Send is off until they can see it
  const btn = form.querySelector('[data-help-send]');
  const typed = () => String(new FormData(form).get('message') || '').trim();
  state.sending = true;
  btn.disabled = true;
  err('');
  try {
    // What they said goes with what they typed, or nothing goes. Remove ends the wait at once.
    if (note) {
      stopRec();
      await Promise.race([note.recorded.then(() => state.note === note && saveNote(note)), note.left]);
      if (state.note !== note) return notSent(dlg.querySelector('.help-err').textContent || (typed().length < 3 ? 'Tell us a little more first.' : 'The voice note was removed. Press Send to send your words without it.'));
      if (!note.id) return notSent(note.failed);
    }
    if (state.pic !== pic) return notSent('Your picture changed while the voice note was saving. Check it, then press Send.'); // only what they had in front of them goes
    const message = typed();
    if (message.length < 3 && !note) {
      err('Tell us a little more first.');
      form.querySelector('textarea').focus();
      return;
    }
    state.posting = form.querySelector('textarea').readOnly = true; // what shows is what goes
    drawNote();
    const r = await api('POST', '/api/help', { kind: new FormData(form).get('kind'), message, voice: note?.id || null, client_id: state.cid, private: priv, ...(pic ? { picture: pic.url } : {}), page: location.href, viewport: `${innerWidth}x${innerHeight}` });
    if (note) Object.assign(note, { sent: r.id, id: null }); // the saved copy is the report's now
    if (pic) pic.sent = r.id;
    follow(r.id, r);
  } catch (e) {
    notSent(navigator.onLine ? e.message : "You're offline. Nothing was lost: press Send again when you're back.");
  } finally {
    state.sending = state.posting = form.querySelector('textarea').readOnly = false;
    btn.disabled = !!(state.pic && !state.pic.url);
    drawNote();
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
}

function render(r) {
  const box = dlg.querySelector('.help-state');
  const form = dlg.querySelector('form');
  if (r.status === 'failed') {
    state.cid = uid(); // Send makes a new report of what shows here now. This one stays in the list, with Try again
    if (state.note?.sent === r.id && r.note_lost) dropNote(); // it can't be typed up, and the error says so. Any other goes again with Send
    form.hidden = false;
    box.hidden = true;
    err(`It wasn't ${priv ? 'sent' : 'posted'}: ${r.error || 'something went wrong'} Your words are still here.`);
    if (!dlg.open) toast(`Your report wasn't ${priv ? 'sent' : 'posted'}. ${WAY} to send it again.`);
    return;
  }
  form.hidden = true;
  box.hidden = false;
  if (FINAL.has(r.status) && state.pic?.sent === r.id) dropPicture(); // gone with it, and only its own. One that failed keeps its picture showing
  if (FINAL.has(r.status) && state.note?.sent === r.id) dropNote();
  if (r.status === 'sent') {
    state.cid = uid();
    state.shown = r.id;
    box.innerHTML = `<p class="help-done">Thanks, support has it. You'll find it, and the answer, in <a href="/feedback">Your feedback</a>.</p><p class="help-title">${esc(r.title)}</p><div class="help-acts"><button type="button" class="btn secondary" data-help-again>Send another</button><button type="button" class="btn primary" data-help-close>Close</button></div>`;
    return;
  }
  if (r.status === 'posted') {
    state.cid = uid();
    state.shown = r.id;
    box.innerHTML = `<p class="help-done">Thanks, it's posted on GitHub. The TechTeamUp team will see it, and anyone can follow it.</p><p class="help-post">${postLink(r)}</p><p class="help-title">${esc(r.title)}</p><div class="help-acts"><button type="button" class="btn secondary" data-help-again>Send another</button><button type="button" class="btn primary" data-help-close>Close</button></div>`;
    if (!dlg.open) toast(`Your report is on GitHub: ${r.post}${r.number ? ` #${r.number}` : ''}.`, r.url);
    return;
  }
  box.innerHTML = `<p class="help-busy"><i class="help-spin" aria-hidden="true"></i>${esc(STEP[r.status] || 'Sending…')}</p>${r.error ? `<p class="help-note">${esc(r.error)}</p>` : ''}<p class="help-note">You can close this: it carries on, ${priv ? 'and it will be in Your feedback.' : "and the link shows here when it's posted."}</p>`;
}

function toast(text, href = '') {
  const t = document.createElement('div');
  t.className = 'help-toast';
  t.setAttribute('role', 'status');
  t.innerHTML = href ? `${esc(text)} <a href="${esc(href)}" target="_blank" rel="noopener">Open</a>` : esc(text);
  document.body.append(t);
  setTimeout(() => t.remove(), 8000);
}

// A picture for a private report. Drawn again here at most 2,000px across as a JPEG, so what they see is what is sent.
// get: where it comes from (the page behind the panel, or a file they chose).
function usePicture(get) {
  dropPicture(); // the one before is no longer what goes, whatever becomes of this one
  const pic = (state.pic = { url: '' });
  pastLink();
  const box = dlg.querySelector('.help-pic');
  const sendBtn = dlg.querySelector('[data-help-send]');
  sendBtn.disabled = true;
  const acts = box.querySelectorAll('.help-pic-acts > *');
  err('');
  box.setAttribute('aria-busy', 'true');
  acts.forEach((b) => b.classList.add('is-off'));
  (async () => {
    try {
      const src = await get();
      const blob = typeof src === 'string' ? await (await timed(src)).blob() : src;
      const bmp = await createImageBitmap(blob);
      const k = Math.min(1, 2000 / Math.max(bmp.width, bmp.height));
      const c = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.round(bmp.width * k)), height: Math.max(1, Math.round(bmp.height * k)) });
      const x = c.getContext('2d');
      x.fillStyle = '#fff';
      x.fillRect(0, 0, c.width, c.height);
      x.drawImage(bmp, 0, 0, c.width, c.height);
      const out = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.88));
      const url = await new Promise((ok, no) => Object.assign(new FileReader(), { onload: (e) => ok(e.target.result), onerror: no }).readAsDataURL(out));
      const see = URL.createObjectURL(out);
      const img = box.querySelector('img');
      if (state.pic === pic) {
        pic.see = see;
        img.src = see;
        await img.decode();
      }
      if (state.pic !== pic) return URL.revokeObjectURL(see);
      pic.url = url;
      box.querySelector('a').href = see;
      box.querySelector('.help-pic-acts').hidden = true;
      box.querySelector('.help-pic-on').hidden = false;
    } catch {
      if (state.pic !== pic) return;
      dropPicture();
      err("That picture couldn't be added. Choose another one, or send your words without it.");
    } finally {
      if (!state.pic || state.pic === pic) {
        box.removeAttribute('aria-busy');
        acts.forEach((b) => b.classList.remove('is-off'));
        sendBtn.disabled = false;
      }
    }
  })();
}
const takePicture = () => usePicture(async () => (await import('./feedback/feedback-tab.js')).capture());
function dropPicture() {
  if (state.pic?.see) URL.revokeObjectURL(state.pic.see);
  state.pic = null;
  pastLink();
  state.cid = uid(); // with another picture, or none, it is another report: never answered with one the server already has
  const box = dlg?.querySelector('.help-pic');
  if (!box) return;
  box.querySelector('.help-pic-on').hidden = true;
  box.querySelector('.help-pic-acts').hidden = false;
  box.querySelector('img').removeAttribute('src');
}

// Voice note: recorded here, uploaded like any file, typed up by the install, then written up.
// state.note is the one note on the form, from the first second of recording until its report has gone or they remove it:
//   mr (recording), blob + seconds (recorded), saving, id (saved on the server), failed (why it isn't), sent (its report).
async function startRec() {
  if (state.asking || state.sending) return;
  if (!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder)) return err("This browser can't record. Use the microphone on your keyboard instead.");
  let stream;
  state.asking = true;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    return err(e?.name === 'NotFoundError' ? 'No microphone was found.' : 'The microphone is blocked. Allow it for this site in your browser settings, then try again.');
  } finally {
    state.asking = false;
  }
  const off = () => stream.getTracks().forEach((t) => t.stop());
  if (!dlg.open || state.sending || dlg.querySelector('form').hidden) return off(); // they closed it or sent their words meanwhile
  const types = [['audio/webm;codecs=opus', 'webm'], ['audio/ogg;codecs=opus', 'ogg'], ['audio/mp4', 'm4a']];
  const [mime, ext] = types.find(([m]) => MediaRecorder.isTypeSupported?.(m)) || ['', 'webm'];
  const mr = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
  const chunks = [];
  const began = Date.now();
  const note = (state.note = { mr, ext, began });
  note.left = new Promise((ok) => (note.leave = ok));
  mr.addEventListener('dataavailable', (e) => e.data?.size && chunks.push(e.data));
  note.recorded = new Promise((ok) => mr.addEventListener('stop', ok, { once: true })).then(() => {
    note.mr = null;
    clearInterval(timer);
    off();
    if (state.note !== note) return;
    note.seconds = (Date.now() - began) / 1000;
    if (!chunks.length || note.seconds < 0.8) {
      dropNote();
      return err('Nothing was recorded. Tap the microphone and speak.');
    }
    note.blob = new Blob(chunks, { type: (chunks[0].type || mime || 'audio/webm').split(';')[0] });
    saveNote(note);
  });
  const timer = setInterval(drawNote, 250);
  err('');
  mr.start(1000);
  drawNote();
}
function stopRec() {
  if (state.note?.mr && state.note.mr.state !== 'inactive') state.note.mr.stop();
}

// Saved on the server, ready to go with the report. Asked for twice at once, it is saved once.
function saveNote(note) {
  if (note.id) return null;
  if (note.saving) return note.saving;
  note.failed = '';
  note.saving = (async () => {
    try {
      const id = await upload(note);
      if (state.note !== note) return discard(id); // removed meanwhile: it never comes back
      note.id = id;
      state.cid = uid(); // with a note it is another report: never answered with one the server already has
    } catch (e) {
      if (state.note !== note) return;
      note.failed = `Your voice note couldn't be saved. ${e.message} Nothing has been sent. Press Send to try again, or remove the note.`;
      err(note.failed);
    } finally {
      note.saving = null;
      drawNote();
    }
  })();
  drawNote();
  return note.saving;
}
// Not fetch: only this tells a slow connection, where bytes still move, from a stalled one.
function upload({ blob, ext, seconds }) {
  return new Promise((ok, no) => {
    const x = new XMLHttpRequest();
    let timer;
    const moved = () => {
      clearTimeout(timer);
      timer = setTimeout(() => (no(new Error('The connection stalled.')), x.abort()), STALL_MS);
    };
    x.open('PUT', `/ask/upload?name=${encodeURIComponent(`help-voice-note.${ext}`)}&seconds=${seconds.toFixed(1)}`);
    x.setRequestHeader('content-type', blob.type);
    if (ME) x.setRequestHeader('x-for-person', ME);
    x.upload.addEventListener('progress', moved);
    x.addEventListener('loadend', () => {
      clearTimeout(timer);
      let j = {};
      try {
        j = JSON.parse(x.responseText);
      } catch {
        // not the app's own answer
      }
      if (x.status === 200 && j.id) return ok(j.id);
      no(new Error(j.error || (!x.status ? (navigator.onLine ? 'The connection dropped.' : "You're offline.") : `The server answered ${x.status}.`)));
    });
    moved();
    x.send(blob);
  });
}
const discard = (id) => void fetch(`/uploads/${encodeURIComponent(id)}`, { method: 'DELETE', credentials: 'same-origin' }).catch(() => {});

function dropNote() {
  const note = state.note;
  if (!note) return;
  state.note = null;
  state.cid = uid();
  if (note.mr && note.mr.state !== 'inactive') note.mr.stop();
  if (note.id) discard(note.id);
  note.leave();
  err('');
  drawNote();
}
function removeNote() {
  if (state.posting) return; // it is going with the report right now
  dropNote();
  dlg.querySelector('.help-mic')?.focus();
}
function drawNote() {
  const { note } = state;
  pastLink();
  const line = dlg.querySelector('.help-voice');
  const mic = dlg.querySelector('.help-mic');
  const long = mmss(note?.seconds || 0);
  const text = !note ? '' : note.mr ? `Recording ${mmss((Date.now() - note.began) / 1000)}` : note.saving ? 'Saving the voice note…' : note.failed ? `Voice note ${long}, not saved yet` : `Voice note ${long}, typed up when you send`;
  line.hidden = !note;
  if (line.firstElementChild.textContent !== text) line.firstElementChild.textContent = text;
  const remove = line.querySelector('[data-voice-remove]');
  remove.disabled = state.posting;
  if (!mic || mic.dataset.on === String(!!note?.mr) && mic.hidden === !!(note && !note.mr)) return;
  const had = document.activeElement === mic;
  mic.dataset.on = String(!!note?.mr);
  mic.innerHTML = note?.mr ? STOP : MIC;
  mic.classList.toggle('on', !!note?.mr);
  mic.setAttribute('aria-label', note?.mr ? 'Stop recording' : 'Record a voice note');
  mic.hidden = !!(note && !note.mr); // one note a report: remove it to record another
  if (had && mic.hidden) remove.focus();
}

document.addEventListener('click', (e) => {
  const b = e.target.closest('[data-help-open]');
  if (!b) return;
  e.preventDefault();
  b.closest('details')?.removeAttribute('open'); // the Account menu on phones closes behind it
  open();
});

// The buttons on /feedback: send one that failed again, write back, and watch one still on its way.
document.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-help-retry]');
  if (!b) return;
  b.disabled = true;
  try {
    await api('POST', `/api/help/${b.dataset.helpRetry}/retry`, {});
    location.reload();
  } catch (x) {
    b.disabled = false;
    toast(x.message);
  }
});
const replying = document.querySelector('[data-help-reply]');
if (replying) {
  let cid = uid();
  replying.addEventListener('input', () => (cid = uid())); // other words are another reply: never answered with one the server already has
  replying.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = replying.querySelector('button');
    const say = replying.querySelector('.help-err');
    const box = replying.querySelector('textarea');
    const message = box.value.trim();
    say.hidden = !!message;
    say.textContent = message ? '' : 'Write your reply first.';
    if (!message || btn.disabled) return;
    btn.disabled = box.readOnly = true; // typed on while it goes, the page drawn again would lose it
    try {
      await api('POST', `/api/help/${replying.dataset.helpReply}/reply`, { message, client_id: cid });
      location.reload();
    } catch (x) {
      say.textContent = navigator.onLine ? x.message : "You're offline. Nothing was lost: press Send reply again when you're back.";
      say.hidden = false;
      btn.disabled = box.readOnly = false;
    }
  });
}
for (const li of document.querySelectorAll('[data-help-wait]')) {
  const look = setInterval(async () => {
    const r = await api('GET', `/api/help/${li.dataset.helpWait}`).catch(() => null);
    if (!r || !FINAL.has(r.status) || dlg?.open) return;
    clearInterval(look);
    location.reload();
  }, 3000);
}

// One message box, used by the home Ask box and every task composer: it grows with the
// text up to 40% of the screen and then scrolls; files come from the attach button,
// paste or drag-and-drop, upload at once and show as chips (with an x) until sent.
// Enter sends on a computer (Shift+Enter is a new line); on a phone Enter is a new line
// and the send button sends. Ctrl/Cmd+Enter sends everywhere. The draft is kept per box and person (mine.js).
import { ukValue } from './later.js';
import { ME, OLD_MS, mineKey, wasMine } from './mine.js';

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const touch = () => matchMedia('(hover: none) and (pointer: coarse)').matches;
const extOf = (name) => (String(name).match(/\.([a-z0-9]{1,5})$/i)?.[1] || 'file').toUpperCase();
const stamp = () => new Date().toTimeString().slice(0, 8).replace(/:/g, '');
const mmss = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const VOICE_MAX_S = 30 * 60; // a voice note stops by itself after half an hour
// Recording formats, best first: Chrome (Android and desktop) and Firefox record Opus in WebM,
// Safari records AAC in MP4.
const VOICE_TYPES = [['audio/webm;codecs=opus', 'webm'], ['audio/webm', 'webm'], ['audio/mp4', 'm4a'], ['audio/ogg;codecs=opus', 'ogg']];

// A recording is kept on the phone (IndexedDB) from the moment it stops until the server has it:
// an upload the connection drops is tried again, and a page closed or reloaded meanwhile
// uploads it again when it opens, so a voice note is never lost on the way.
const VOICE_DB = 'ttu-voice-notes';
const idb = (mode, fn, wait = 0) =>
  new Promise((ok, no) => {
    if (!window.indexedDB) return no(new Error('no storage'));
    const open = indexedDB.open(VOICE_DB, 1);
    open.onupgradeneeded = () => open.result.createObjectStore('notes');
    open.onerror = () => no(open.error);
    open.onsuccess = () => {
      const tx = open.result.transaction('notes', mode);
      const r = fn(tx.objectStore('notes'));
      // A read that never answers holds up every write after it, so it is given up on.
      const late = wait && setTimeout(() => tx.abort(), wait);
      tx.oncomplete = () => {
        clearTimeout(late);
        open.result.close();
        ok(r?.result);
      };
      tx.onabort = () => {
        clearTimeout(late);
        open.result.close();
        no(tx.error || new Error('no answer'));
      };
    };
  });
const keepNote = (key, file) => idb('readwrite', (st) => st.put({ blob: file, name: file.name, type: file.type, voice: file.voice }, key)).catch(() => {});
const dropNote = (key) => idb('readwrite', (st) => st.delete(key)).catch(() => {});
// One at a time: a browser can lose a recording it was still writing when its page closed, and asking for that one then
// never answers. The others still come.
const keptNotes = async (prefix) => {
  const got = { vals: [], keys: [] };
  for (const k of await idb('readonly', (st) => st.getAllKeys(IDBKeyRange.bound(prefix, `${prefix}\uffff`)), 4000).catch(() => [])) {
    const v = await idb('readonly', (st) => st.get(k), 4000).catch(() => null);
    if (v) got.vals.push(v), got.keys.push(k);
  }
  return got;
};
const pause = (ms) => new Promise((ok) => setTimeout(ok, ms));
const online = () => (navigator.onLine ? Promise.resolve() : new Promise((ok) => addEventListener('online', ok, { once: true })));

// A pasted screenshot has no useful name ("image.png"); give it one that sorts by time.
function named(file) {
  if (file.name && !/^image\.(png|jpe?g|gif|webp)$/i.test(file.name)) return file;
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg').replace(/[^a-z0-9]/g, '');
  return new File([file], `pasted-${stamp()}.${ext}`, { type: file.type });
}

// Files on the clipboard or in a drop (some browsers only list them as items).
export function filesFrom(data) {
  if (!data) return [];
  const list = [...(data.files || [])];
  if (!list.length) for (const it of data.items || []) if (it.kind === 'file') list.push(it.getAsFile());
  return list.filter(Boolean).map(named);
}

const PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>';
const PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 5h3.5v14H7zM13.5 5H17v14h-3.5z" fill="currentColor"/></svg>';
const BIN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l1 13h9l1-13M10 10.5v6M14 10.5v6"/></svg>';
const STOP = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6.5" y="6.5" width="11" height="11" rx="2" fill="currentColor"/></svg>';

// Voice notes: the microphone beside Send (it stands in for Send while the box is empty).
// Tap it and speak; the box becomes a recording bar with the time, a bin (throw it away), Stop
// (keep it as an attachment to play back, add words to, then send) and Send (stop and send at
// once). The recording uploads like any file and the app types it up for the assistant. Leaving
// the app or locking the phone stops the recording and keeps what was recorded.
function initVoice(form, { upload, onError, onDone, box, send }) {
  const mic = form.querySelector('button.mic');
  if (!mic) return null;
  const can = !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);
  form.classList.add('has-mic');
  let rec = null;
  let bar = null;
  const show = (on) => {
    form.classList.toggle('recording', on);
    if (!on) {
      bar?.remove();
      bar = null;
      return;
    }
    bar = document.createElement('div');
    bar.className = 'rec-bar';
    bar.dataset.own = ''; // a live update of the form leaves it be
    bar.innerHTML = `<button type="button" class="rec-bin" aria-label="Throw the recording away" title="Throw it away">${BIN}</button><span class="rec-live" role="timer" aria-live="off"><i class="rec-dot" aria-hidden="true"></i><span class="rec-t">0:00</span><span class="rec-l">Recording</span></span><button type="button" class="rec-stop" aria-label="Stop and keep the recording" title="Stop and keep it">${STOP}</button>`;
    form.querySelector('.send').before(bar);
    bar.querySelector('.rec-bin').addEventListener('click', () => stop({ discard: true }));
    bar.querySelector('.rec-stop').addEventListener('click', () => stop());
  };

  async function start() {
    if (!can) return onError("This browser can't record. Use the microphone on your keyboard to speak instead.");
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      return onError(e?.name === 'NotFoundError' ? 'No microphone was found.' : 'The microphone is blocked. Allow it for this site in your browser settings, then tap the microphone again.');
    }
    const [mime, ext] = VOICE_TYPES.find(([m]) => MediaRecorder.isTypeSupported?.(m)) || ['', 'webm'];
    let mr;
    try {
      mr = new MediaRecorder(stream, { audioBitsPerSecond: 48000, ...(mime ? { mimeType: mime } : {}) });
    } catch {
      mr = new MediaRecorder(stream);
    }
    const chunks = [];
    const began = Date.now();
    rec = { mr, stream, timer: null, began, after: null };
    mr.addEventListener('dataavailable', (e) => e.data?.size && chunks.push(e.data));
    mr.addEventListener('stop', async () => {
      const r = rec;
      rec = null;
      stream.getTracks().forEach((t) => t.stop());
      clearInterval(r.timer);
      show(false);
      if (r.after === 'discard') return box.focus();
      const seconds = (Date.now() - r.began) / 1000;
      if (!chunks.length || seconds < 0.8) return onError('Nothing was recorded. Tap the microphone and speak, then tap Send.');
      const type = (chunks[0].type || mr.mimeType || mime || 'audio/webm').split(';')[0];
      const file = new File(chunks, `voice-note-${stamp()}.${type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : ext}`, { type });
      file.voice = seconds;
      await upload([file]);
      onDone();
      // Sent straight from here, not by submitting the form: a form put back by a live update
      // meanwhile would submit nothing, and the note was left attached to nothing.
      if (r.after === 'send') send();
    });
    mr.start(1000);
    show(true);
    const t = bar.querySelector('.rec-t');
    const tick = () => {
      const s = (Date.now() - began) / 1000;
      t.textContent = mmss(s);
      if (s >= VOICE_MAX_S) stop();
    };
    rec.timer = setInterval(tick, 250);
    tick();
  }

  function stop({ send = false, discard = false } = {}) {
    if (!rec || rec.mr.state === 'inactive') return;
    rec.after = discard ? 'discard' : send ? 'send' : null;
    rec.mr.stop();
  }

  mic.addEventListener('click', () => (rec ? stop() : start()));
  // The phone stops the microphone when the screen locks or another app opens: keep what was recorded.
  document.addEventListener('visibilitychange', () => document.hidden && stop());
  window.addEventListener('pagehide', () => stop());
  return { recording: () => !!rec, start, stop };
}

export function initComposer(form, { draftKey: firstKey, onSend, onLater = null, onError = () => {}, dropZone = form }) {
  let draftKey = mineKey(firstKey);
  const box = form.querySelector('textarea');
  const picker = form.querySelector('input[type=file]');
  const chips = form.querySelector('.attach-list');
  let attached = [];
  let uploading = 0;
  let retrying = 0;
  let scheduling = false;
  let order = 0;

  // Measuring collapses the box for a moment, which throws away its scroll position; put it
  // back, and keep the caret in view when it is at the end (where typing happens), so a long
  // message never runs on below the visible lines.
  const fit = () => {
    const max = Math.round((window.visualViewport?.height || innerHeight) * 0.4);
    const kept = box.scrollTop;
    box.style.height = '';
    const h = Math.min(box.scrollHeight + box.offsetHeight - box.clientHeight, max);
    box.style.height = `${h}px`;
    const scrolls = box.scrollHeight > box.clientHeight + 1;
    box.style.overflowY = scrolls ? 'auto' : 'hidden';
    box.scrollTop = scrolls && box.selectionEnd >= box.value.length ? box.scrollHeight : kept;
  };
  // A message on its way that only this box keeps (hold): with the draft until the server has it, so a page that goes
  // away meanwhile loses nothing.
  let going = null;
  const saveDraft = () => {
    try {
      const text = [going?.text, box.value].filter((x) => x?.trim()).join('\n\n');
      if (text) localStorage.setItem(draftKey, text);
      else localStorage.removeItem(draftKey);
    } catch {
      // storage unavailable
    }
  };
  try {
    // What is in the box already was typed before this ran: the boxes have autocomplete="off", so the browser never
    // puts the last person's words back in one (Back, a reload).
    box.value = localStorage.getItem(draftKey) || box.value;
  } catch {
    // storage unavailable
  }
  fit();

  // Files attached and not yet sent are kept with the draft: a reload, a release or a
  // closed tab never loses a recorded voice note; it is back in the box, ready to send.
  let filesKey = `${draftKey}:files`;
  const saveFiles = () => {
    try {
      const keep = [...(going?.files || []), ...attached].filter((a) => a.id).map(({ id, name, kind, mime, voice: v }) => ({ id, name, kind, mime, ...(v != null ? { voice: v } : {}) }));
      if (keep.length) localStorage.setItem(filesKey, JSON.stringify(keep));
      else localStorage.removeItem(filesKey);
    } catch {
      // storage unavailable
    }
  };
  try {
    const kept = JSON.parse(localStorage.getItem(filesKey) || '[]');
    if (Array.isArray(kept)) attached = kept.filter((a) => a && typeof a.id === 'string').map((a) => ({ ...a, at: order++, preview: a.voice != null || a.kind === 'image' || a.kind === 'video' ? `/files/${a.id}` : '' }));
  } catch {
    // storage unavailable or not ours
  }

  const ready = () => !scheduling && !uploading && (box.value.trim() || attached.length);
  const renderChips = () => {
    chips.hidden = !attached.length && !uploading;
    chips.innerHTML =
      attached
        .map((a, i) => {
          if (a.voice != null) return `<span class="chip-file chip-voice"><button type="button" class="chip-play" data-play="${i}" aria-label="Play the voice note">${PLAY}</button><span class="chip-name">Voice note · ${mmss(a.voice)}</span><button type="button" data-rm="${i}" aria-label="Remove the voice note">×</button></span>`;
          const pv = a.kind === 'image' && a.preview ? `<img src="${a.preview}" alt="" data-viewer data-kind="image" data-src="${a.id ? `/files/${a.id}` : a.preview}"${a.id ? ` data-fid="${a.id}"` : ''} data-name="${esc(a.name)}">` : a.kind === 'video' && a.preview ? `<span class="chip-vid"><video src="${a.preview}#t=0.1" muted playsinline preload="metadata"></video></span>` : `<i class="chip-ext">${esc(extOf(a.name).slice(0, 4))}</i>`;
          return `<span class="chip-file">${pv}<span class="chip-name">${esc(a.name)}</span><button type="button" data-rm="${i}" aria-label="Remove ${esc(a.name)}">×</button></span>`;
        })
        .join('') + (uploading ? `<span class="chip-file busy"><i class="spin"></i><span>${retrying ? 'Reconnecting' : 'Uploading'}${uploading > 1 ? ` ${uploading} files` : ''}…</span></span>` : '');
    form.classList.toggle('has-files', !chips.hidden);
    saveFiles();
    form.classList.toggle('uploading', uploading > 0);
    form.classList.toggle('can-send', !!ready());
  };

  // One file to the server. A dropped connection or the app restarting (no answer, or a 5xx) is
  // tried again, waiting a little longer each time and for the phone to be back online; a voice
  // note keeps trying while the page is open (its copy on the phone is kept meanwhile).
  let voiceKey = `${draftKey}:voice:`;
  async function putFile(url, file) {
    const q = `${url}?name=${encodeURIComponent(file.name || 'file')}${file.voice != null ? `&seconds=${encodeURIComponent(file.voice)}` : ''}`;
    for (let n = 0; ; n++) {
      let r;
      try {
        const ac = new AbortController();
        const t = setTimeout(() => ac.abort(), 120_000);
        r = await fetch(q, { method: 'PUT', headers: { 'Content-Type': file.type || 'application/octet-stream' }, body: file, signal: ac.signal }).finally(() => clearTimeout(t));
      } catch {
        r = null;
      }
      const d = r ? await r.json().catch(() => ({})) : {};
      if (r?.ok) return d;
      // Signed out, or somebody else signed in: not refused for good, so a recording stays kept for its sender.
      if (r && r.status < 500) throw Object.assign(new Error(d.error || 'upload failed'), { away: r.status === 401 || !!d.otherPerson });
      if (file.voice == null && n >= 5) throw new Error('the connection dropped');
      if (!file.again) {
        file.again = true;
        retrying++;
        renderChips();
      }
      await pause(Math.min(15_000, 1000 * 2 ** n));
      await online();
    }
  }

  async function upload(list) {
    const url = picker.dataset.upload;
    await Promise.all(
      list.map(async (file) => {
        const at = order++;
        uploading++;
        renderChips();
        const key = file.voice != null ? file.kept || `${voiceKey}${Date.now()}-${Math.random().toString(36).slice(2, 8)}` : null;
        if (key && !file.kept) await keepNote(key, file);
        try {
          const d = await putFile(url, file);
          if (key) dropNote(key);
          const media = file.type.startsWith('image/') || file.type.startsWith('video/') || file.voice != null;
          attached.push({ ...d, at, preview: media ? URL.createObjectURL(file) : '', ...(file.voice != null ? { voice: file.voice } : {}) });
          attached.sort((x, y) => x.at - y.at);
        } catch (ex) {
          if (key && !ex.away) dropNote(key);
          onError(`Could not attach ${file.voice != null ? 'the voice note' : file.name}: ${ex.message || 'upload failed'}.`);
        } finally {
          if (file.again) retrying--;
          uploading--;
          renderChips();
        }
      }),
    );
  }

  // Recordings this box had not finished uploading when the page last closed: uploaded now, and
  // back in the box ready to send.
  const sendNotes = ({ vals, keys }) => {
    const files = vals.map((v, i) => {
      const f = new File([v.blob], v.name, { type: v.type });
      f.voice = v.voice;
      f.kept = keys[i];
      return f;
    });
    if (files.length) upload(files);
  };
  keptNotes(voiceKey).then((got) => sendNotes(got));
  // Ones from before they had a person on them: the time is in the key (mine.js wasMine).
  if (ME) keptNotes(`${firstKey}:voice:`).then(async (got) => {
    const at = (k) => Number(k.slice(`${firstKey}:voice:`.length).split('-')[0]);
    for (const k of got.keys) if (!wasMine(at(k)) && at(k) < Date.now() - OLD_MS) dropNote(k);
    // Kept under their name before it goes: refused (somebody else signed in meanwhile), it is still theirs.
    const ours = { vals: [], keys: [] };
    for (const [i, k] of got.keys.entries()) {
      if (!wasMine(at(k))) continue;
      const to = `${voiceKey}${k.slice(`${firstKey}:voice:`.length)}`;
      try {
        // Its bytes, not the browser's own file: put back as it was read, a page closing at that moment left a recording
        // nothing could read again. Another tab may have taken it meanwhile, and then it is theirs to send.
        const v = { ...got.vals[i], blob: new Blob([await got.vals[i].blob.arrayBuffer()], { type: got.vals[i].type }) };
        let took = false;
        await idb('readwrite', (st) => {
          st.getKey(k).onsuccess = (e) => {
            if (e.target.result === undefined) return;
            took = true;
            st.put(v, to);
            st.delete(k);
          };
        });
        if (took) ours.vals.push(v), ours.keys.push(to);
      } catch {
        // left where it is, and tried again on the next page
      }
    }
    sendNotes(ours);
  });

  picker.addEventListener('change', () => {
    upload([...picker.files]);
    picker.value = '';
  });
  // A voice note's chip plays it back before it is sent.
  let playing = null;
  const stopPlaying = () => {
    if (!playing) return;
    playing.audio.pause();
    playing.btn.innerHTML = PLAY;
    playing.btn.setAttribute('aria-label', 'Play the voice note');
    playing = null;
  };
  chips.addEventListener('click', (e) => {
    const play = e.target.closest('[data-play]');
    if (play) {
      const a = attached[Number(play.dataset.play)];
      const same = playing && playing.id === a?.id;
      stopPlaying();
      if (!a || same) return;
      const audio = new Audio(a.preview);
      playing = { id: a.id, audio, btn: play };
      play.innerHTML = PAUSE;
      play.setAttribute('aria-label', 'Pause the voice note');
      audio.addEventListener('ended', stopPlaying);
      audio.play().catch(stopPlaying);
      return;
    }
    const rm = e.target.closest('[data-rm]');
    if (!rm) return;
    stopPlaying();
    const [gone] = attached.splice(Number(rm.dataset.rm), 1);
    if (gone?.preview) URL.revokeObjectURL(gone.preview);
    if (gone) fetch(`/uploads/${encodeURIComponent(gone.id)}`, { method: 'DELETE' }).catch(() => {});
    renderChips();
    box.focus();
  });
  box.addEventListener('paste', (e) => {
    const list = filesFrom(e.clipboardData);
    if (!list.length) return;
    e.preventDefault();
    upload(list);
  });
  // Drag and drop: the zone shows it will take the files.
  let depth = 0;
  const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  dropZone.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    depth++;
    form.classList.add('dropping');
  });
  dropZone.addEventListener('dragleave', () => {
    if (--depth <= 0) {
      depth = 0;
      form.classList.remove('dropping');
    }
  });
  dropZone.addEventListener('dragover', (e) => hasFiles(e) && e.preventDefault());
  dropZone.addEventListener('drop', (e) => {
    depth = 0;
    form.classList.remove('dropping');
    const list = filesFrom(e.dataTransfer);
    if (!list.length) return;
    e.preventDefault();
    e.stopPropagation();
    upload(list);
  });

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    send();
  });
  function send() {
    // Send while recording: the recording stops, uploads, and the message goes with it.
    if (voice?.recording()) {
      voice.stop({ send: true });
      return;
    }
    if (!ready()) {
      if (!uploading) box.focus();
      return;
    }
    const text = box.value.trim();
    const files = attached;
    stopPlaying();
    box.value = '';
    attached = [];
    saveDraft();
    fit();
    renderChips();
    onSend(text, files);
  }
  box.addEventListener('input', () => {
    fit();
    saveDraft();
    form.classList.toggle('can-send', !!ready());
  });
  box.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    if (e.ctrlKey || e.metaKey || (!e.shiftKey && !e.altKey && !touch())) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  window.visualViewport?.addEventListener('resize', fit);
  const voice = initVoice(form, { upload, onError, onDone: () => renderChips(), box, send });
  renderChips();

  // Send later: the clock beside Send opens quick times and a date-time picker (UK).
  // Picking one hands the message (words and files) to onLater with that time and the box clears
  // as it does for a send. A time refused (already gone) puts the message back and says why.
  const later = form.querySelector('details.later');
  if (later && onLater) {
    const pick = later.querySelector('input[type=datetime-local]');
    const note = later.querySelector('.later-err');
    const say = (msg) => {
      note.hidden = !msg;
      note.textContent = msg || '';
    };
    later.addEventListener('toggle', () => {
      if (!later.open) return say('');
      // Nothing in the past can be picked; the picker starts at the next whole hour.
      const now = Date.now();
      pick.min = ukValue(now + 60_000);
      if (!pick.value || pick.value < pick.min) pick.value = ukValue(Math.ceil((now + 60_000) / 3600_000) * 3600_000);
    });
    const choose = async (at) => {
      if (uploading) return say('Wait for the files to finish uploading.');
      if (!ready()) {
        say('Write the message first.');
        return box.focus();
      }
      if (!at) return say('Pick a date and time.');
      if (scheduling) return;
      const text = box.value.trim();
      const files = attached;
      scheduling = true;
      const controls = [...form.querySelectorAll('textarea, input, button')];
      controls.forEach((x) => (x.disabled = true));
      try {
        await onLater(text, files, at);
        box.value = '';
        attached = [];
        saveDraft();
        fit();
        later.open = false;
      } catch (ex) {
        later.open = true;
        say(ex.message || 'Could not hold it. Try again.');
      } finally {
        scheduling = false;
        controls.forEach((x) => (x.disabled = false));
        renderChips();
      }
    };
    later.addEventListener('click', (e) => {
      const b = e.target.closest('button[data-at]');
      if (!b) return;
      e.preventDefault();
      choose(b.dataset.at === 'pick' ? pick.value : b.dataset.at);
    });
    pick.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      choose(pick.value);
    });
    later.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation(); // Send later closes, not the task it is on (app.js)
      later.open = false;
      box.focus();
    });
    document.addEventListener('click', (e) => {
      if (later.open && !later.contains(e.target)) later.open = false;
    });
  }

  return {
    box,
    fit,
    upload,
    voice,
    // The task this box writes on has a new ref: what is being written is kept under it.
    rekey(key) {
      const files = localStorage.getItem(filesKey);
      for (const old of [draftKey, filesKey]) localStorage.removeItem(old);
      draftKey = mineKey(key);
      filesKey = `${draftKey}:files`;
      voiceKey = `${draftKey}:voice:`;
      saveDraft();
      if (files) localStorage.setItem(filesKey, files);
    },
    // What is being written here, taken out (its box is going), and put in after what this box has.
    take() {
      const got = { text: box.value, files: attached };
      this.restore('', []);
      return got;
    },
    add({ text, files }) {
      this.restore([box.value.trimEnd(), text].filter((x) => x.trim()).join('\n\n'), [...attached, ...files]);
    },
    hold(message) {
      going = message;
      saveDraft();
      saveFiles();
    },
    // It was refused: back in the box, before anything typed there meanwhile.
    unhold() {
      const was = going || { text: '', files: [] };
      this.restore([was.text, box.value].filter((x) => x.trim()).join('\n\n'), [...was.files, ...attached]);
    },
    // Put a message back (a send that failed) so nothing is lost.
    restore(text, files = []) {
      going = null;
      box.value = text;
      attached = files;
      saveDraft();
      fit();
      renderChips();
    },
  };
}

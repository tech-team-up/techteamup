import { say } from './manage.js';
import { liveStream } from './live.js';
import { argsFromPreview, callOutcome, describeCall, groupKey, toolName } from './describe.js';
import { initComposer } from './compose.js';
import { initCall } from './call.js';
import { sendId, timed, timedFresh } from './net.js';
import { morph } from './morph.js';
import { tickProgress } from './progress.js';
import { hm, timeTag } from './when.js';
import { keepUnsent, messageBody, sentNow, unsentOn } from './unsent.js';
import { editorHtml, fileRefs, keepSure, laterPost, sure } from './later.js';

// One open task: live steps while the assistant works, the owner's messages with their send state,
// and a refresh from the stored transcript when a run ends. Returns a cleanup function
// so the desktop pane can swap tasks.
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
const MIC = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>';
const SEND = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12 20 4l-5 16-3.5-6.5z"/></svg>';
const CROSS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>';
const SPARK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 13.8 9l5.7 1.8-5.7 1.9L12 18.5l-1.8-5.8L4.5 10.8 10.2 9zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/></svg>';
const ASSISTANT = document.documentElement.dataset.assistant || 'Assistant';

export function initTask(root) {
  initCall(root);
  let ref = root.dataset.ref;
  const part = (name) => root.querySelector(`[data-part="${name}"]`);
  const top = part('top');
  const thread = part('thread');
  const live = part('live');
  const outbox = part('outbox');
  const queue = part('queue');
  const laterPart = part('later');
  const err = part('err');
  let refused = '';
  const showRefused = () => {
    const at = refused && top.querySelector('.decide-box form.answer');
    if (!at) return void (refused = '');
    top.querySelector('[data-refused]')?.remove();
    const p = document.createElement('p');
    p.className = 'warn';
    p.dataset.refused = '';
    p.setAttribute('role', 'alert');
    p.textContent = refused;
    at.before(p);
  };
  const form = root.querySelector('.composer');
  let disposed = false;
  let calls = {};
  let bubble = null;
  let bubbleAt = 0;
  let step = null;
  let work = null;
  let runSince = 0;
  // The run the live area is showing (from the stream), so a refresh taken during that same run
  // can bring the history before it up to date without touching the live steps.
  let liveRun = null;
  let labelTries = 0;
  // While the assistant is still wording some steps the page looks again every 5s. A look that
  // could not reach the server keeps the wait going: it just tries again next time.
  let labelling = false;
  let labelTimer = null;
  // Steps that could not be read because the assistant was restarting: the page looks
  // again on its own, 5s then backing off to 30s, until they load. No reload needed.
  let retryTimer = null;
  let retryWait = 5000;
  const retryLater = () => {
    if (retryTimer || disposed) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!disposed) refresh();
    }, retryWait);
    retryWait = Math.min(retryWait * 2, 30000);
  };
  const labelLater = () => {
    if (labelTimer || disposed || labelTries++ >= 40) return;
    labelTimer = setTimeout(() => {
      labelTimer = null;
      if (!disposed) refresh();
    }, 5000);
  };

  // The thread scrolls on its own and is bottom-anchored (column-reverse): it opens at
  // The latest message and stays there as steps arrive. scrollTop is 0 at the bottom and
  // negative above it. If the owner has scrolled up to read, their place is kept.
  const sc = root.querySelector('[data-scroll]');
  const jump = root.querySelector('.jump');
  const fromBottom = () => Math.abs(sc.scrollTop);
  const toBottom = () => (sc.scrollTop = 0);
  const keepDown = (fn) => {
    const fb = fromBottom();
    const fromTop = sc.scrollHeight - sc.clientHeight - fb;
    fn();
    if (fb < 80) toBottom();
    else sc.scrollTop = -Math.max(0, sc.scrollHeight - sc.clientHeight - fromTop);
  };
  const onScroll = () => (jump.hidden = fromBottom() < 240);
  sc.addEventListener('scroll', onScroll, { passive: true });
  jump.addEventListener('click', () => sc.scrollTo({ top: 0, behavior: 'smooth' }));

  function resetLive() {
    live.innerHTML = '';
    calls = {};
    bubble = null;
    step = null;
    work = null;
    answering = false;
  }

  // A run that ended with the next one starting straight after it (answers or messages sent while
  // it went): its steps and reply stay on screen, marked finished, until the stored history that
  // holds them arrives, instead of vanishing when the new run's live area starts.
  function carryLive() {
    if (!live.children.length) return resetLive();
    hideTyping();
    for (const li of live.children) li.classList.add('carried');
    for (const s of live.querySelectorAll('.st.running')) {
      s.classList.remove('running');
      const ic = s.querySelector('.st-ic');
      if (ic) ic.innerHTML = s.classList.contains('err') ? CROSS : CHECK;
    }
    for (const w of live.querySelectorAll('.work.live')) {
      w.classList.remove('live');
      const b = w.querySelector('.work-t b');
      if (b) b.textContent = `${ASSISTANT} worked`;
    }
    calls = {};
    bubble = null;
    step = null;
    work = null;
  }
  const dropCarried = () => live.querySelectorAll('.carried').forEach((li) => li.remove());

  // While questions are open, what is typed answers the one on screen: the box says which.
  const qForm = () => top.querySelector('form.answer.q');
  function boxWording() {
    const t = form?.querySelector('textarea');
    const bar = top.querySelector('progress.qbar');
    if (!t) return;
    const want = qForm() && bar && !root.classList.contains('writing') ? `Type your answer to question ${bar.value} of ${bar.max}` : t.dataset.placeholder || t.placeholder;
    if (t.placeholder !== want) t.placeholder = want;
  }

  // Question mode: the answer box at the bottom of the question panel. What is typed is
  // saved as the answer to the question on screen, like a tapped option, and the next question
  // shows; it never goes into the conversation (the session gets every answer together once the
  // set is finished). The box is part of the panel the page patches live, so it is set up when it
  // first appears and keeps what is typed while the questions move on.
  const qDraftFor = `qdraft-for:${ref}`;
  const qStore = (v) => {
    try {
      if (v) localStorage.setItem(qDraftFor, v);
      else localStorage.removeItem(qDraftFor);
    } catch {
      // storage unavailable
    }
  };
  function qWarn(f, msg) {
    const w = f.querySelector('.qwarn');
    if (!w) return;
    w.textContent = msg || '';
    w.hidden = !msg;
  }
  // The question on screen: its set and its number ("12.3").
  const qNow = (f) => `${f.elements.qs?.value || ''}.${f.elements.q.value}`;
  function initQReply() {
    const f = top.querySelector('form.qreply');
    if (!f || f.__ready) return;
    f.__ready = true;
    const qc = f.__box = initComposer(f, {
      draftKey: `qdraft:${ref}`,
      dropZone: f,
      onSend: (text, attached) => answerTyped(f, qc, text, attached),
      onError: (msg) => qWarn(f, msg),
    });
    // The words answer the question that was on screen when typing began: if another screen
    // moves the set on meanwhile, the server refuses them rather than file them under another.
    try {
      f.__for = qc.box.value.trim() ? localStorage.getItem(qDraftFor) || qNow(f) : null;
    } catch {
      f.__for = null;
    }
    qc.box.addEventListener('input', () => {
      f.__sent = false;
      if (!qc.box.value.trim()) f.__for = null;
      else if (!f.__for) f.__for = qNow(f);
      qStore(f.__for);
      qWarn(f, '');
    });
  }
  async function answerTyped(f, qc, text, attached) {
    const [q, qs] = String(f.__for || qNow(f)).split('.').reverse();
    // The same words sent again (the answer never came back) are the same answer.
    const said = JSON.stringify([q, qs, text, attached.map((a) => a.id)]);
    if (f.__said !== said) Object.assign(f, { __said: said, __receipt: sendId() });
    const btn = f.querySelector('.send');
    f.classList.add('sending');
    btn.disabled = true;
    qWarn(f, '');
    try {
      const r = await fetch(f.action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ text, files: attached.map((a) => a.id), q, qs, receipt: f.__receipt }),
      });
      const d = await r.json().catch(() => ({}));
      if (r.status === 409) {
        // That question was answered elsewhere: the words stay in the box for the one now showing.
        qc.restore(text, attached);
        f.__for = null;
        qStore(null);
        qWarn(f, d.error || 'That question was already answered. Nothing was sent.');
        refresh();
        return;
      }
      if (!r.ok) throw new Error(d.error || '');
      f.__for = null;
      f.__said = null;
      f.__sent = true;
      qStore(null);
      root.__acted();
    } catch (ex) {
      qc.restore(text, attached);
      qWarn(f, `Not sent.${ex.message ? ` ${ex.message}` : ''} Try again.`);
    } finally {
      f.classList.remove('sending');
      btn.disabled = false;
    }
  }

  function add(html, cls) {
    hideTyping();
    const li = document.createElement('li');
    li.className = cls;
    li.innerHTML = html;
    live.appendChild(li);
    return li;
  }

  // From the moment a run starts until its first step or words: the assistant is typing.
  function showTyping() {
    if (live.querySelector('.t-typing')) return;
    const li = document.createElement('li');
    li.className = 't-typing';
    li.innerHTML = `<span class="avatar">${esc(ASSISTANT.slice(0, 1).toUpperCase())}</span><div class="typing"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><span>${esc(ASSISTANT)} is on it</span></div>`;
    live.appendChild(li);
  }
  const hideTyping = () => live.querySelector('.t-typing')?.remove();

  // While a run is live its work block is open and grows step by step.
  function workBlock() {
    if (!work) {
      const li = add(`<div class="work all live"><div class="work-h"><span class="work-ic">${SPARK}</span><span class="work-t"><b>${esc(document.documentElement.dataset.assistant || 'Assistant')} is working</b> · <span data-n>0 steps</span></span></div><ol class="steps"></ol></div>`, 't-work');
      work = { li, list: li.querySelector('.steps'), n: li.querySelector('[data-n]'), count: 0 };
    } else if (work.li !== live.lastElementChild) {
      live.appendChild(work.li);
    }
    return work;
  }

  // The run started with the owner's messages: their "Sent" bubbles give way to the one in the
  // live thread. A run can carry several (sent together, oldest first), each with any
  // attachment list after its text, so every bubble whose words are in the input goes.
  function confirmSent(input) {
    for (const li of outbox.querySelectorAll('li:not(.failed, .waits)')) if (li.dataset.text ? input.includes(li.dataset.text) : input.includes('[Attached files]')) li.remove();
  }

  // The message that started the run: the owner's words, or one quiet line for a run the app
  // started itself. The server never sends that run's prompt: it is instructions for the assistant.
  // html: the server's rendering of the message (words, and files sent with it as previews).
  // sent: how it got here when that was not the composer's plain send, e.g. "Sent now ·
  // the run had ended, so this started a new one" or "Sent later, as scheduled for 18:00".
  function showInput(kind, input, at, note, html, sent) {
    if (kind === 'message' && input) {
      confirmSent(input);
      const m = input.match(/^\[Relayed from ([^\]]+)\] /);
      const how = sent ? `<div class="who sendstate sent-via">${SEND}<span>${esc(sent)}</span></div>` : '';
      add(`<div class="bubble">${m ? `<div class="who">Relayed from ${esc(m[1])}</div>` : how ? '' : '<div class="who">Sent</div>'}${how}${html ?? esc(m ? input.slice(m[0].length) : input)}${timeTag(at)}</div>`, `t-owner${sent ? ' was-sent' : ''}`);
    } else if (note) {
      add(`${esc(note)}${at ? ` · ${timeTag(at, { cls: 'tm' })}` : ''}`, 't-sys t-note');
    }
  }

  function newStep(label, key, at) {
    const w = workBlock();
    const li = document.createElement('li');
    li.className = 'st running';
    li.innerHTML = '<details><summary><span class="st-ic"><i class="spin"></i></span><span class="st-label"></span></summary><div class="st-detail"></div></details>';
    li.querySelector('.st-label').textContent = label;
    if (at) li.querySelector('.st-label').insertAdjacentHTML('afterend', timeTag(at, { cls: 'st-t', short: true }));
    w.list.appendChild(li);
    w.count++;
    w.n.textContent = `${w.count} ${w.count === 1 ? 'step' : 'steps'}`;
    step = { li, key, detail: li.querySelector('.st-detail'), open: 0, error: false };
    return step;
  }

  const LONG = 1200;
  function showResult(c, text, filling) {
    for (const el of c.querySelectorAll(':scope > .lbl, :scope > pre, :scope > details.more')) el.remove();
    const r = String(text || '');
    c.insertAdjacentHTML(
      'beforeend',
      r.length > LONG
        ? `<div class="lbl">Result</div><pre>${esc(r.slice(0, 400))}…</pre><details class="more"><summary>Full result (${r.length.toLocaleString('en-GB')} characters)</summary><pre>${esc(r)}</pre></details>`
        : `<div class="lbl">Result</div><pre>${esc(r || (filling ? 'Getting the result…' : 'No result to show yet: it appears here once this turn ends'))}</pre>`,
    );
  }

  // A step ended in failure when its last action failed, as in the stored history; why shows under it.
  function finishStep(s) {
    s.li.classList.remove('running');
    s.li.classList.toggle('err', !!s.error);
    s.li.querySelector('.st-ic').innerHTML = s.error ? CROSS : CHECK;
    const label = s.li.querySelector('.st-label');
    label.querySelector('.st-why')?.remove();
    if (s.error && s.reason) {
      const why = document.createElement('span');
      why.className = 'st-why';
      // A program's own error stays inside the step, as src/views.js stepWhy has it.
      why.textContent = /^\s*(Traceback|[A-Za-z_.]*(Error|Exception)\b\s*:)/.test(s.reason) ? "That try didn't work" : s.reason;
      label.appendChild(why);
    }
  }

  // The owner spoke into the going run (Send now) and the run has read it: their message shows here,
  // at that point, the work after it starts a new block, and what the assistant says next is its
  // answer to them (a reply, not a step label).
  let answering = false;
  function onEvent(ev) {
    const name = ev.event;
    if (name === 'owner.steer') {
      bubble = null;
      step = null;
      work = null;
      answering = true;
      // Sent now and read by the going run: says so, and when.
      const how = `<div class="who sendstate sent-via">${CHECK}<span>${esc(ev.sent || `Sent now · ${ASSISTANT} read it at ${hm(ev.at)}`)}</span></div>`;
      add(`<div class="bubble">${ev.via ? `<div class="who">Relayed from ${esc(ev.via)}</div>` : ''}${how}${ev.html ?? esc(ev.text)}</div>`, 't-owner was-sent');
      return;
    }
    if (name === 'tool.started') {
      const args = argsFromPreview(ev.tool, ev.preview);
      let said = bubble && bubble.textContent.trim();
      const key = groupKey(ev.tool, args);
      if (said && answering) {
        // Kept as the assistant's reply to what the owner just said.
        answering = false;
        said = '';
        bubble = null;
      }
      if (said) {
        bubble.closest('li').remove();
        newStep(said.split('\n').find((l) => l.trim()).slice(0, 200), 'said', bubbleAt || ev.at);
      } else if (!step || (step.key !== 'said' && step.key !== key && key !== 'prep')) {
        newStep(describeCall(ev.tool, args), key, ev.at);
      } else if (step.open === 0) {
        step.li.classList.add('running');
        step.li.querySelector('.st-ic').innerHTML = '<i class="spin"></i>';
      }
      bubble = null;
      const c = document.createElement('div');
      c.className = 'call';
      c.innerHTML = `<div class="call-h"><b>${esc(toolName(ev.tool))}</b> ${esc(ev.preview || '')}</div><div class="lbl">Result</div><pre>Not finished yet</pre>`;
      if (ev.tool_call_id) c.dataset.call = ev.tool_call_id;
      step.detail.appendChild(c);
      step.open++;
      (calls[ev.tool] = calls[ev.tool] || []).push({ c, s: step });
    } else if (name === 'tool.completed') {
      const hit = (calls[ev.tool] || []).shift();
      if (!hit) return;
      if (ev.tool_call_id && !hit.c.dataset.call) hit.c.dataset.call = ev.tool_call_id;
      showResult(hit.c, ev.result || (ev.filling ? '' : ev.preview), ev.filling);
      const out = ev.failed != null ? { error: !!ev.failed, reason: ev.reason || '' } : ev.error ? callOutcome(ev.rawPreview ?? ev.preview, true) : { error: false, reason: '' };
      if (out.error) hit.c.querySelector('.call-h').insertAdjacentHTML('beforeend', ' <span class="bad">error</span>');
      hit.s.error = out.error;
      hit.s.reason = out.reason;
      if (--hit.s.open <= 0) finishStep(hit.s);
    } else if (name === 'tool.result') {
      // The whole result of a step that finished earlier, read from the stored conversation.
      const c = ev.tool_call_id && live.querySelector(`.call[data-call="${CSS.escape(ev.tool_call_id)}"]`);
      if (!c) return;
      showResult(c, ev.result, false);
      const li = c.closest('li.st');
      // A step's failure follows its last call, as in the stored history.
      if (li && !li.classList.contains('running') && c === li.querySelector('.st-detail .call:last-of-type')) {
        finishStep({ li, error: !!ev.failed, reason: ev.reason || '' });
        if (ev.failed && !c.querySelector('.call-h .bad')) c.querySelector('.call-h').insertAdjacentHTML('beforeend', ' <span class="bad">error</span>');
      }
    } else if (name === 'message.delta' || (name === 'message.interim' && !ev.already_streamed)) {
      if (!bubble) {
        bubbleAt = ev.at;
        bubble = add(`<span class="avatar">${esc((document.documentElement.dataset.assistant || 'A').slice(0, 1).toUpperCase())}</span><div class="bwrap"><div class="bubble"></div>${timeTag(ev.at)}</div>`, 't-assistant').querySelector('.bubble');
      }
      bubble.textContent = (bubble.textContent + (name === 'message.delta' ? ev.delta || '' : ev.text || '')).replace(/^\s+/, '');
    }
  }

  let refreshing = null;
  // When the queue was last set from a send's own answer: a refresh asked before then
  // carries an older queue and must not wipe the message that was just queued.
  let queueAt = 0;
  // Never rejects: the server out of reach for a moment (a restart, no signal) gives null, and
  // the next change, reconnect or poll simply tries again. Every caller can rely on that.
  function refresh() {
    if (!refreshing) {
      refreshing = (async () => {
        const asked = Date.now();
        // Never a view asked before the owner's latest tap finished: it would hand back the decision
        // just made (Approve again) and, joined by the tap's own refresh, keep it there.
        const r = await timedFresh(`/t/${encodeURIComponent(ref)}/partial`, { headers: { Accept: 'application/json' } }, 30_000).catch(() => null);
        if (!r || !r.ok || disposed) return null;
        const d = await r.json().catch(() => null);
        if (!d) return null;
        // Patched in place, so the thread, the decision box and anything opened keep their place.
        keepDown(() => {
          const answering = top.querySelector('form.qreply');
          const at = document.activeElement;
          // Typing into the live browser: its panel folds away with the status once they leave its box.
          const lb = at?.closest?.('[data-live-browser]');
          if (lb && top.contains(lb)) d.top = d.top.replace(/ id="live-browser-\w+"/, ` id="${lb.id}"`);
          morph(top, d.top);
          showRefused();
          tickProgress();
          root.classList.toggle('has-decision', !!top.querySelector('.decide-card'));
          const handBack = answering && !answering.isConnected && answerLeft(answering, at);
          keepBox();
          syncDrawer();
          if (handBack) handBack();
          boxWording();
          initQReply();
          if (asked >= queueAt) setQueue(d.queue);
          if (asked >= laterAt && d.later != null) drawLater(d.later);
          // A run seen starting on the live stream wins over an older "not running" answer.
          if (runSince && !d.running && Date.now() - runSince > 15000) runSince = 0;
          if (!d.error && !d.running && !runSince) {
            morph(thread, d.thread);
            root.removeAttribute('data-reading');
            resetLive();
            outbox.querySelectorAll('li.sent').forEach((li) => li.remove());
          } else if (!d.error && d.running && d.runId && d.runId === liveRun) {
            // Taken during the run the live area shows: its history is everything before that
            // run, so a run that ended just before this one started joins the thread now.
            morph(thread, d.thread);
            root.removeAttribute('data-reading');
            dropCarried();
          }
          if (d.error) root.removeAttribute('data-reading');
          err.hidden = !d.error;
          err.textContent = d.error || '';
          err.classList.toggle('calm', !!d.calm); // an update going on is no fault
        });
        if (d.error && d.retry) retryLater();
        else retryWait = 5000;
        document.dispatchEvent(new CustomEvent('task-changed'));
        if (root.__barCheck) root.__barCheck();
        labelling = !!(d.labelling && !d.running);
        return d;
      })().finally(() => {
        refreshing = null;
        if (labelling) labelLater();
      });
    }
    return refreshing;
  }

  // The task was on screen while the Ask box was still filing it. Filed: it is this same task under
  // its own ref, so the page carries on. Put into another task (other): that one opens, with anything
  // being written here. Taken back (no ref): there is nothing to show.
  function moved({ ref: to, title, other }) {
    const from = ref;
    if (to === from) return; // heard again as the stream reconnected
    if (to) composer?.rekey(`draft:${to}`);
    if (other) return void document.dispatchEvent(new CustomEvent('open-task', { detail: { ref: to } }));
    if (to) {
      ref = to;
      root.dataset.ref = to;
      if (form) form.action = `/t/${encodeURIComponent(to)}/message`;
      for (const el of root.querySelectorAll('[data-upload]')) el.dataset.upload = `/t/${encodeURIComponent(to)}/upload`;
      Promise.resolve(refreshing).then(refresh);
    }
    document.dispatchEvent(new CustomEvent('task-moved', { detail: { from, to: to || '', title } }));
  }

  let connected = 0;
  const es = liveStream(`/t/${encodeURIComponent(ref)}/live`);
  es.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.type === 'replay') {
      runSince = msg.runId ? Date.now() : 0;
      liveRun = msg.runId || null;
      // The stream (re)connected: anything that changed while it was down was never sent.
      if (connected++) Promise.resolve(refreshing).then(refresh);
      resetLive();
      keepDown(() => {
        // Shown from its transcript (its live events are gone): the run is in the thread, refreshed
        // as it moves on, and the live area only says it is going.
        if (!msg.partial) {
          showInput(msg.kind, msg.input, msg.startedAt, msg.note, msg.html, msg.sent);
          msg.events.forEach(onEvent);
        }
        if (msg.runId && (msg.partial || !msg.events.length)) showTyping();
      });
    } else if (msg.type === 'run_start') {
      runSince = Date.now();
      liveRun = msg.runId || null;
      keepDown(() => {
        carryLive();
        showInput(msg.kind, msg.input, msg.startedAt, msg.note, msg.html, msg.sent);
        showTyping();
        // A message run takes every queued message with it: they are in it now, not waiting.
        if (msg.kind === 'message' && !editing) {
          queue.innerHTML = '';
          queueAt = Date.now();
        }
      });
      Promise.resolve(refreshing).then(refresh);
    } else if (msg.type === 'event') {
      keepDown(() => onEvent(msg.ev));
    } else if (msg.type === 'gone') {
      location.replace('/');
    } else if (msg.type === 'moved') {
      moved(msg);
    } else if (msg.type === 'run_end') {
      runSince = 0;
      // A refresh already in flight may predate the end; refresh again after it.
      Promise.resolve(refreshing).then(refresh);
    } else {
      // A refresh already in flight may predate this change; look again after it.
      Promise.resolve(refreshing).then(refresh);
    }
  };

  // The owner's message shows at once with its state; it leaves the outbox once the
  // thread itself shows it (the run starts with it, it joins the queue, or the run is over).
  function setState(li, state) {
    li.className = `t-owner ${state}`;
    li.querySelector('.sendstate').innerHTML = { sending: `<i class="spin"></i>Sending…`, again: `<i class="spin"></i>Sending… reconnecting`, sent: `${CHECK}Sent`, failed: 'Not sent. <button type="button" class="retry">Try again</button>', waits: 'Not sent yet. It goes by itself once you’re connected.' }[state];
    if (state === 'again') li.className = 't-owner sending';
    if (state === 'waits') li.className = 't-owner pending waits';
    if (state === 'failed') li.querySelector('.retry').onclick = () => post(li);
  }

  // Messages go to the server one after another, in the order they were sent, so the
  // assistant always gets them in that order (the server answers each within a couple of seconds at most).
  let sending = Promise.resolve();
  function post(li, since) {
    setState(li, 'sending');
    sending = sending.then(() => postNow(li, since));
    return sending;
  }
  // Words still without a connection after that wait on the page. app.js asks for them again when there is
  // one, as it sends those of tasks that aren't open: one try each, in the order they were written.
  root.__resend = () => {
    for (const li of outbox.querySelectorAll('li.waits')) post(li, 0);
  };

  // A send the connection dropped (a release restart, the phone changing network or locking, a
  // stalled signal) is sent again by itself, for a few minutes: it carries the page's own id for
  // it (receipt), so the server takes it once however many times it arrives.
  const RESEND_FOR_MS = 3 * 60_000;
  async function postNow(li, since = Date.now(), n = 0) {
    try {
      const r = await timed(form.action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        // While questions are open the words answer the one on screen: say which, so they can't
        // land on a later one if it moved on meanwhile (another screen answered it).
        // Words begun before the questions came are a message, not an answer to one of them (beside).
        body: JSON.stringify({ ...messageBody({ ...li.dataset, files: JSON.parse(li.dataset.files || '[]') }), ...(li.dataset.tap ? { undo: 1 } : {}) }),
      }, 30_000);
      if (r.status >= 500) throw Object.assign(new Error('the app is restarting'), { again: true });
      const d = await r.json().catch(() => ({}));
      if (r.ok || r.status === 409) sentNow(li.dataset.receipt);
      if (r.status === 409) {
        // That question was answered elsewhere: say so on the bubble, put the words back in the
        // box for the question now showing, and bring the page up to date.
        li.className = 't-owner failed';
        li.querySelector('.sendstate').textContent = d.error || 'That question was already answered. Nothing was sent.';
        // A refused button tap is never put in the box to send again (it was an old card's answer).
        if (!li.dataset.tap && !box.value.trim()) {
          box.value = li.dataset.text;
          box.dispatchEvent(new Event('input', { bubbles: true }));
        }
        setTimeout(() => li.remove(), 20000);
        refresh();
        return;
      }
      if (!r.ok) throw new Error(d.error || 'Could not send');
      if (d.yes) {
        // It waits a few seconds (src/heldyes.js): the card says so, and the line has its Undo.
        if (d.said) say(d.said);
        li.remove();
      } else if (d.queued || d.held) {
        // Swap the sending bubble for the queue as it now stands, in one step. Answers can
        // come back out of order; the queue only grows while a run goes, so keep the longer one.
        keepDown(() => {
          const n = (String(d.queue || '').match(/<li\b/g) || []).length;
          if (n >= queue.children.length) {
            setQueue(d.queue);
            queueAt = Date.now();
          }
          li.remove();
        });
      } else if (li.isConnected) {
        setState(li, 'sent');
      }
      follow();
      acted();
    } catch (e) {
      // Offline, stalled or the app restarting: try again shortly, with the same receipt.
      const dropped = e.again || e.name === 'AbortError' || e instanceof TypeError;
      if (dropped && li.isConnected && Date.now() - since < RESEND_FOR_MS) {
        setState(li, 'again');
        await new Promise((ok) => setTimeout(ok, Math.min(15_000, 1000 * 2 ** n)));
        if (!navigator.onLine) await new Promise((ok) => { const t = setTimeout(ok, 15_000); addEventListener('online', () => { clearTimeout(t); ok(); }, { once: true }); });
        return postNow(li, since, n + 1);
      }
      // A tapped button is not kept (unsent.js): its card is still up and asks again.
      setState(li, dropped && !li.dataset.tap ? 'waits' : 'failed');
    }
  }

  function send(text, attached = [], { tap = false, beside = false, card = null, again = null } = {}) {
    const li = document.createElement('li');
    li.dataset.text = text;
    // A card button's answer: the server takes it only while it is still on the card.
    if (tap) li.dataset.tap = '1';
    if (beside) li.dataset.beside = '1';
    // What was up when it was sent, kept with it: a send that has to be tried again later must not become
    // the answer to a question asked in between.
    const shown = card ?? top.querySelector('.task-head')?.dataset.card;
    if (shown != null) li.dataset.card = shown;
    const q = !beside && !again && qForm();
    if (q) Object.assign(li.dataset, { q: q.elements.q.value, qs: q.elements.qs?.value || '' });
    if (again?.q) Object.assign(li.dataset, { q: again.q, qs: again.qs || '' });
    li.dataset.files = JSON.stringify(attached.map(({ id }) => ({ id })));
    li.dataset.receipt = again?.receipt || sendId();
    // On this device until the server has it, so leaving the task never loses it (unsent.js).
    if (!tap && !again) keepUnsent({ ref, text, files: attached.map(({ id, name, kind, voice: v }) => ({ id, name, kind, ...(v != null ? { voice: v } : {}) })), receipt: li.dataset.receipt, at: Date.now(), ...(shown != null ? { card: shown } : {}), ...(beside ? { beside: 1 } : {}), ...(q ? { q: li.dataset.q, qs: li.dataset.qs } : {}) });
    // Voice notes show as a player at once (it plays from the phone's copy while it sends).
    const voices = attached.filter((a) => a.voice != null);
    if (voices.length) li.dataset.voice = '1';
    attached = attached.filter((a) => a.voice == null);
    const voiceCards = voices.map((a) => `<div class="fcard fvoice"><span class="fv-h">${MIC}<span class="fname">Voice note · ${Math.floor(a.voice / 60)}:${String(Math.floor(a.voice % 60)).padStart(2, '0')}</span></span><audio controls preload="metadata" src="${a.preview}"></audio></div>`).join('');
    const grid = attached.length
      ? `<div class="files"><div class="fgrid${attached.length === 1 ? ' one' : ''}">${attached.map((a) => (a.preview && a.kind === 'image' ? `<span class="ftile"><img src="${a.preview}" alt=""></span>` : a.preview && a.kind === 'video' ? `<span class="ftile"><video src="${a.preview}#t=0.1" muted playsinline preload="metadata"></video></span>` : '')).join('')}</div>${attached.filter((a) => !(a.preview && (a.kind === 'image' || a.kind === 'video'))).map((a) => `<span class="fcard"><span class="ficon ftype">${esc((a.name.split('.').pop() || 'file').toUpperCase().slice(0, 4))}</span><span class="fbody"><span class="fname">${esc(a.name)}</span></span></span>`).join('')}</div>`
      : '';
    li.innerHTML = `<div class="bubble"><div class="who sendstate"></div>${esc(text)}${grid}${voiceCards ? `<div class="files">${voiceCards}</div>` : ''}</div>`;
    outbox.appendChild(li);
    toBottom();
    if (!again?.refused) return void post(li);
    setState(li, 'failed');
    li.querySelector('.sendstate').prepend(`${again.refused} `);
  }
  // Sent on this device before and never taken (no signal, the app closed): it goes again.
  const sendKept = () => {
    for (const u of unsentOn(ref)) {
      if (outbox.querySelector(`li[data-receipt="${u.receipt}"]`)) continue;
      const files = (u.files || []).map((f) => ({ ...f, preview: f.voice != null || f.kind === 'image' || f.kind === 'video' ? `/files/${f.id}` : '' }));
      send(u.text, files, { beside: !!u.beside, card: u.card ?? null, again: u });
    }
  };

  // Queued messages: Edit, Cancel and Send now. The server decides; the page shows the
  // queue it answers with. A message being edited keeps its editor through refreshes, and if the
  // assistant gets it meanwhile the editor says so and offers the change as a new message.
  let editing = null; // { id, li, sent }
  function setQueue(html) {
    if (editing) {
      const tmp = document.createElement('ol');
      tmp.innerHTML = html || '';
      const still = tmp.querySelector(`li[data-qid="${editing.id}"]:not(.steered)`);
      if (!still && !editing.sent) editorSent();
      // Everything else in the queue is brought up to date around the open editor. The editor
      // itself never leaves the page: taking it out, even to put it straight back, blurs its box,
      // so the owner's typing stopped (and a phone's keyboard closed) at every live change.
      const keep = editing.li;
      const items = [...tmp.children];
      const i = items.findIndex((li) => li.dataset.qid === editing.id);
      const before = i >= 0 ? items.slice(0, i) : items;
      const later = i >= 0 ? items.slice(i + 1) : [];
      for (const x of [...queue.children]) if (x !== keep) x.remove();
      if (keep.parentNode !== queue) queue.append(keep);
      keep.before(...before);
      keep.after(...later);
    } else morph(queue, html || '');
    for (const b of queue.querySelectorAll('[data-qact="cancel"]')) keepSure(b, queuedKey(b));
    dropHeld();
  }
  const queuedKey = (b) => `queued:${b.closest('li').dataset.qid}`;
  // A send the server already holds (its answer was lost and it is being sent again)
  // shows once, as the server's: the page's own bubble for it goes, and with it the resend.
  function dropHeld() {
    for (const li of outbox.querySelectorAll('li[data-receipt]')) if (queue.querySelector(`li[data-hid="web-${li.dataset.receipt}"]`)) {
      sentNow(li.dataset.receipt);
      li.remove();
    }
  }

  const qpost = async (id, act, body = {}) => {
    const r = await timed(`/t/${encodeURIComponent(ref)}/queued/${encodeURIComponent(id)}/${act}`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body) }, 30_000).catch(() => null);
    const d = r ? await r.json().catch(() => ({})) : {};
    return { ok: !!r?.ok, status: r?.status || 0, d };
  };
  const qnote = (li, text) => {
    const s = li.querySelector('.sendstate');
    if (s) s.textContent = text;
  };
  const after = (d) => {
    if (d.queue == null) return refresh();
    keepDown(() => {
      queueAt = Date.now();
      setQueue(d.queue);
    });
  };

  function openEditor(li) {
    if (editing) closeEditor();
    const id = li.dataset.qid;
    const words = li.dataset.words || '';
    li.classList.add('editing');
    li.innerHTML = `<div class="bubble"><div class="who sendstate">Editing</div><textarea class="qedit" rows="2" aria-label="Edit your message">${esc(words)}</textarea><p class="qsent" hidden></p><div class="qacts"><button type="button" data-qed="save" class="on">Save</button><button type="button" data-qed="discard">Discard</button></div></div>`;
    editing = { id, li, sent: false };
    const ta = li.querySelector('textarea');
    const grow = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.min(ta.scrollHeight, 320)}px`;
    };
    ta.addEventListener('input', grow);
    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeEditor();
      else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) saveEditor();
    });
    grow();
    ta.focus();
    ta.setSelectionRange(ta.value.length, ta.value.length);
  }
  function closeEditor() {
    if (!editing) return;
    editing = null;
    queueAt = 0;
    refresh();
  }
  // The assistant got the message before the change was saved.
  function editorSent() {
    editing.sent = true;
    const li = editing.li;
    li.querySelector('.sendstate').textContent = `Too late to edit: ${ASSISTANT} already has the original`;
    const p = li.querySelector('.qsent');
    p.hidden = false;
    p.textContent = 'Send your change as a follow-up?';
    li.querySelector('[data-qed="save"]').textContent = 'Send as follow-up';
    li.querySelector('[data-qed="discard"]').textContent = 'Discard edit';
  }
  async function saveEditor() {
    if (!editing) return;
    const { id, li } = editing;
    const text = li.querySelector('textarea').value.trim();
    if (editing.sent) {
      editing = null;
      li.remove();
      if (text) send(text);
      return;
    }
    li.querySelectorAll('button, textarea').forEach((b) => (b.disabled = true));
    const { ok, status, d } = await qpost(id, 'edit', { text });
    if (editing?.li !== li) return;
    li.querySelectorAll('button, textarea').forEach((b) => (b.disabled = false));
    if (ok) {
      editing = null;
      return after(d);
    }
    if (status === 409 && d.sent) return editorSent();
    li.querySelector('.sendstate').textContent = d.error || 'Not saved. Try again.';
  }

  queue.addEventListener('click', async (e) => {
    // A message with a voice note that could not be sent: Try again.
    const hr = e.target.closest('[data-hretry]');
    if (hr) {
      hr.disabled = true;
      const r = await timed(`/t/${encodeURIComponent(ref)}/voice-send/${encodeURIComponent(hr.dataset.hretry)}/retry`, { method: 'POST', headers: { Accept: 'application/json' } }, 30_000).catch(() => null);
      const d = r ? await r.json().catch(() => ({})) : {};
      if (d.queue != null) return after(d);
      hr.disabled = false;
      return;
    }
    const ed = e.target.closest('[data-qed]');
    if (ed) return ed.dataset.qed === 'save' ? saveEditor() : closeEditor();
    const b = e.target.closest('[data-qact]');
    if (!b || b.disabled) return;
    const li = b.closest('li[data-qid]');
    const id = li?.dataset.qid;
    if (!id) return;
    const act = b.dataset.qact;
    if (act === 'edit') return openEditor(li);
    if (act === 'cancel' && !sure(b, queuedKey(b))) return;
    li.querySelectorAll('[data-qact]').forEach((x) => (x.disabled = true));
    qnote(li, act === 'cancel' ? 'Cancelling…' : 'Sending now…');
    const { ok, status, d } = await qpost(id, act);
    if (ok) {
      if (act === 'now') follow();
      return after(d);
    }
    li.querySelectorAll('[data-qact]').forEach((x) => (x.disabled = false));
    qnote(li, status === 409 ? d.error || `${ASSISTANT} already has this message.` : d.error || 'That did not work. Try again.');
    if (status === 409) setTimeout(() => after(d), 2500);
  });

  // Held messages (Send later): Edit (words and time), Send now, Cancel; one that could
  // not be sent says why, with Dismiss. An open editor keeps its place through refreshes.
  let laterEditing = null;
  let laterAt = 0;
  const setLater = (html) => {
    laterAt = Date.now();
    if (html != null) keepDown(() => drawLater(html));
  };
  function drawLater(html) {
    if (laterEditing || !laterPart) return;
    morph(laterPart, html);
    for (const b of laterPart.querySelectorAll('[data-lact="cancel"]')) keepSure(b, `later:${b.closest('li').dataset.lid}`);
  }
  const closeLater = () => {
    laterEditing = null;
    refresh();
  };
  laterPart?.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && laterEditing) closeLater();
  });
  laterPart?.addEventListener('click', async (e) => {
    const li = e.target.closest('li[data-lid]');
    if (!li) return;
    const id = li.dataset.lid;
    const ed = e.target.closest('[data-led]');
    if (ed) {
      if (ed.dataset.led === 'back') return closeLater();
      const text = li.querySelector('textarea').value.trim();
      const at = li.querySelector('input[type=datetime-local]').value;
      const controls = li.querySelectorAll('button, textarea, input');
      controls.forEach((b) => (b.disabled = true));
      const { ok, status, d } = await laterPost(`/later/${encodeURIComponent(id)}/edit`, { text, at });
      controls.forEach((b) => (b.disabled = false));
      if (ok) {
        laterEditing = null;
        return setLater(d.later);
      }
      const p = li.querySelector('.later-err');
      p.hidden = false;
      p.textContent = status === 409 ? 'Too late to change it: it has just been sent.' : d.error || 'Not saved. Try again.';
      if (status === 409) setTimeout(closeLater, 2500);
      return;
    }
    const b = e.target.closest('[data-lact]');
    if (!b || b.disabled) return;
    const act = b.dataset.lact;
    if (act === 'edit') {
      laterEditing = id;
      li.classList.add('editing');
      li.querySelector('.bubble').innerHTML = `<div class="who sendstate">Editing</div>${editorHtml(esc, li.dataset.words || '', li.dataset.at || '')}`;
      const ta = li.querySelector('textarea');
      const grow = () => {
        ta.style.height = 'auto';
        ta.style.height = `${Math.min(ta.scrollHeight, 320)}px`;
      };
      ta.addEventListener('input', grow);
      grow();
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
      return;
    }
    if (act === 'cancel' && !sure(b, `later:${id}`)) return;
    li.querySelectorAll('[data-lact]').forEach((x) => (x.disabled = true));
    qnote(li, act === 'cancel' ? 'Cancelling…' : act === 'now' ? 'Sending now…' : '…');
    const { ok, d } = await laterPost(`/later/${encodeURIComponent(id)}/${act}`);
    if (!ok) {
      li.querySelectorAll('[data-lact]').forEach((x) => (x.disabled = false));
      qnote(li, d.error || 'That did not work. Try again.');
      if (d.sent) setTimeout(refresh, 2500);
      return;
    }
    setLater(d.later);
    if (act === 'now') {
      refresh();
      follow();
    }
  });

  // Poll while the assistant works, so their reply shows even if the live stream drops.
  let following = false;
  async function follow() {
    if (following) return;
    following = true;
    try {
      for (let i = 0; i < 200 && !disposed; i++) {
        await new Promise((r) => setTimeout(r, 4000));
        const d = await refresh().catch(() => null);
        if (d && !d.running && !outbox.querySelector('li.sending')) break;
      }
    } finally {
      following = false;
    }
  }

  // The message box: grows, attachments (button, paste, drop), draft per task on this device.
  const composer = initComposer(form, {
    draftKey: `draft:${ref}`,
    dropZone: root,
    onSend: (text, attached) => {
      const beside = root.classList.contains('writing');
      send(text, attached, { beside });
      // Sent: the questions take the page again.
      root.classList.remove('writing');
      boxWording();
    },
    // Send later: held on the server until its time, shown under the thread until then.
    onLater: async (text, attached, at) => {
      const { ok, d } = await laterPost('/later', { kind: 'message', ref, text, files: fileRefs(attached), at });
      if (!ok) throw new Error(d.error || 'Could not hold it. Try again.');
      setLater(d.later);
      sc.scrollTop = 0;
    },
    onError: (msg) => {
      err.hidden = false;
      err.textContent = msg;
    },
  });
  const box = composer.box;

  // Answering one after another (opened from the Needs you tab): once this task no longer needs
  // the owner it stays on screen, marked Done here, and Next opens the next one. It never moves on
  // by itself: the owner often has more to say on the task just answered. Skip leaves it for later
  // in this run only (kept in this tab's session; the inbox page clears it). A question set still
  // on its next question stays here as before.
  // The tab cookie carries the port when the install has its own (src/cookies.js).
  const tabCookie = `inbox_tab${location.port ? `_${location.port}` : ''}`;
  const runOn = () => new RegExp(`(^|;\\s*)${tabCookie}=needs_you(;|$)`).test(document.cookie) || !new RegExp(`(^|;\\s*)${tabCookie}=`).test(document.cookie);
  const tags = new URLSearchParams(location.search).get('tags');
  const skipped = () => {
    try {
      return JSON.parse(sessionStorage.getItem('skipped') || '[]');
    } catch {
      return [];
    }
  };
  const qbar = root.querySelector('[data-qrun]');
  const nextBtn = qbar.querySelector('[data-next]');
  const doneMark = qbar.querySelector('[data-qrun-done]');
  // Done here is showing: the owner answered this task in this run and it no longer needs them.
  let isDone = false;
  let wasOwners = false;
  async function queueNow() {
    const r = await timed(`/queue?cur=${encodeURIComponent(ref)}${tags ? `&tags=${encodeURIComponent(tags)}` : ''}`, { headers: { Accept: 'application/json' } }).catch(() => null);
    return r && r.ok ? r.json().catch(() => null) : null;
  }
  const othersOf = (q) => q.refs.filter((r) => r !== ref && !skipped().includes(r));
  // done: the owner answered this task and it no longer needs them. The bar then says so (a tick and
  // Done here) and offers Next, or Back to list when nothing else needs them.
  function showBar(q, { done = false } = {}) {
    const n = othersOf(q).length;
    const mine = (q.status === 'needs_you' || q.status === 'review') && !q.snoozed;
    isDone = !mine && (done || isDone);
    wasOwners = mine || isDone;
    qbar.hidden = !(mine ? n : isDone);
    qbar.classList.toggle('is-done', isDone);
    doneMark.hidden = !isDone;
    qbar.querySelector('[data-qrun-n]').textContent = isDone && !n ? 'Nothing else needs you' : n === 1 ? '1 more needs you' : `${n} more need you`;
    qbar.querySelector('[data-skip]').hidden = !mine;
    nextBtn.hidden = !isDone;
    nextBtn.querySelector('[data-next-l]').textContent = n ? 'Next' : 'Back to list';
  }
  // Nothing left but skipped ones: the run is over and it goes back to the inbox, where they still show.
  const next = (q) => document.dispatchEvent(new CustomEvent('open-task', { detail: { ref: othersOf(q)[0] || null } }));
  // After the owner acted (a tap or a typed reply): a question set on its next question keeps
  // the usual bar; otherwise this task is done here and waits for the owner's Next.
  async function acted() {
    if (!runOn() || !wasOwners || disposed) return;
    const q = await queueNow();
    if (!q || disposed) return;
    showBar(q, { done: true });
  }
  // The task came back to the owner while Done here showed (a new card or question): the bar follows.
  root.__barCheck = async () => {
    if (!isDone || disposed || !top.querySelector('.decide-card, form.answer')) return;
    const q = await queueNow();
    if (q && !disposed) showBar(q);
  };
  // A press refused because the card had changed under it. The card is drawn again to show what is up now,
  // and the reason stays on it until something is answered, or a press would look as if it had done nothing.
  root.__refused = (why) => {
    refused = why;
    showRefused(); // at once: the refresh may not get through
    refresh();
  };
  root.__acted = () => {
    refused = '';
    // The list beside it moves on with the panel, not a beat after (the row still said
    // "1 of 5" while the panel showed question 2).
    document.dispatchEvent(new CustomEvent('task-acted'));
    refresh();
    acted();
  };
  qbar.querySelector('[data-skip]').addEventListener('click', async () => {
    try {
      sessionStorage.setItem('skipped', JSON.stringify([...new Set([...skipped(), ref])]));
    } catch {
      // private mode: it still moves on
    }
    const q = await queueNow();
    if (q && !disposed) next(q);
  });
  nextBtn.addEventListener('click', async () => {
    const q = await queueNow();
    if (q && !disposed) next(q);
  });
  if (runOn()) queueNow().then((q) => q && !disposed && showBar(q));

  // Answer buttons in the "What you need to know" card go the same way as typing.
  root.__send = (text, files, opts) => {
    if (opts?.tap) setDrawer(false, { remember: false });
    return send(text, files, opts);
  };
  // The desktop pane opened this from a copy fetched ahead: mark it seen and bring it current.
  root.__refresh = () => refresh();

  // Coming back to the app (phone woken, tab shown): the stream may have missed changes.
  const onShow = () => !document.hidden && !disposed && Promise.resolve(refreshing).then(refresh);
  document.addEventListener('visibilitychange', onShow);
  addEventListener('pageshow', onShow);

  if (top.querySelector('[data-running]')) follow();
  labelling = thread.hasAttribute('data-labelling');
  if (labelling) labelLater();
  if (!err.hidden && err.hasAttribute('data-retry')) retryLater();
  // Opened before its conversation came from the agent (server.js OPEN_WAIT_MS): asked for now, and
  // again until it is here.
  const fetchThread = () => {
    if (disposed || !root.hasAttribute('data-reading')) return;
    refresh().finally(() => setTimeout(fetchThread, 1500));
  };
  fetchThread();
  // Not done (Ready for review): the message box opens with "Not done: " for what is missing.
  root.__notDone = () => {
    setDrawer(false);
    if (!/^\s*not done\b/i.test(box.value)) box.value = `Not done: ${box.value.replace(/^\s+/, '')}`;
    box.dispatchEvent(new Event('input', { bubbles: true }));
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
  };
  // Phones: the review or decision card is a drawer over the task (src/views.js drawerBar). It opens full
  // screen the first time a card shows; folded, it is one bar above the conversation. A close is
  // remembered for that card, so live refreshes never pop it back open, and a new card opens again.
  // Back (the phone's own) folds it, and the close button goes back through that same history entry.
  const phone = matchMedia('(max-width: 1099px)');
  const shutFor = `drawer-shut:${ref}`;
  let drawerShown = null;
  let drawerEntry = false; // the history entry pushed while the drawer is open
  let drawerBack = false; // the page went back itself: that popstate is ours
  const drawerCard = () => top.querySelector('.decide-box[data-drawer-key]');
  const shutKey = () => {
    try {
      return localStorage.getItem(shutFor);
    } catch {
      return null;
    }
  };
  // Nothing said on the task yet (src/views.js isSolo): the card has the conversation's space, whole, with the
  // message box under it, so there is nothing to open or fold.
  const isSolo = () => !!drawerCard() && err.hidden && !sc.querySelector('.thread > li');
  function setDrawer(open, { remember = true } = {}) {
    const card = drawerCard();
    if (root.classList.contains('solo')) open = remember = false;
    const on = !!(open && card && phone.matches);
    root.classList.toggle('drawer-open', !!(open && card));
    card?.querySelector('.drawer-bar')?.setAttribute('aria-expanded', String(on));
    for (const el of [sc, form, root.querySelector('.jump-wrap')]) if (el) el.inert = on;
    if (remember && card) {
      try {
        if (open) localStorage.removeItem(shutFor);
        else localStorage.setItem(shutFor, card.dataset.drawerKey);
      } catch {
        // storage unavailable: it simply opens again next time
      }
    }
    if (on && !drawerEntry) {
      history.pushState({ ...(history.state || {}), drawer: ref }, '');
      drawerEntry = true;
    } else if (!on && drawerEntry) {
      drawerEntry = false;
      drawerBack = true;
      history.back();
    }
  }
  // Something is being written in the message box: words, a file, a recording, or the cursor is in it.
  const writing = () => {
    const t = form?.querySelector('textarea');
    return !!t && (!!t.value.trim() || document.activeElement === t || form.matches('.has-files, .recording, .uploading'));
  };
  // While questions are open the message box is put away (app.css). One in use when they arrive stays, with
  // its focus and its words, until it is sent or left empty: put away, it closed a phone's keyboard mid-word.
  let questionsUp = !!top.querySelector('form.qreply');
  function keepBox() {
    const up = !!top.querySelector('form.qreply');
    if (!up) root.classList.remove('writing');
    else if (!questionsUp && writing()) root.classList.add('writing');
    questionsUp = up;
  }
  form?.addEventListener('focusout', () => setTimeout(() => {
    if (!root.classList.contains('writing') || writing() || form.contains(document.activeElement)) return;
    root.classList.remove('writing');
    boxWording();
  }, 0));
  // The question whose answer was being typed is gone (withdrawn, or put another way): the words go to the
  // message box, and the cursor with them, once syncDrawer has that box on the screen.
  function answerLeft(f, at) {
    const q = f.__box;
    if (!q) return null;
    const typing = at === q.box && !f.__sent;
    const back = box.value.trim() ? null : q.box.selectionStart;
    const pass = () => f.classList.contains('can-send') && composer.add(q.take());
    if (f.matches('.recording, .uploading')) {
      // Spoken so far, or still going up: it follows once it is in.
      if (q.voice?.recording()) q.voice.stop();
      const wait = setInterval(() => {
        if (f.matches('.recording, .uploading')) return;
        clearInterval(wait);
        pass();
      }, 300);
    } else pass();
    qStore(null);
    if (!typing) return null;
    return () => {
      if (root.classList.contains('drawer-open')) return;
      box.focus({ preventScroll: true });
      const n = back ?? box.value.length;
      box.setSelectionRange(n, n);
    };
  }
  function syncDrawer() {
    const was = root.classList.contains('solo');
    const solo = isSolo();
    if (solo !== was) {
      root.classList.toggle('solo', solo);
      drawerShown = null;
      // The first words here are the owner's own (a tapped answer, a typed reply): the card folds so they
      // see them go in. Anything else arriving leaves the card up, now as the drawer.
      if (was && outbox.querySelector('li')) {
        drawerShown = drawerCard()?.dataset.drawerKey || null;
        return setDrawer(false, { remember: false });
      }
    }
    const k = drawerCard()?.dataset.drawerKey || null;
    if (k === drawerShown) return;
    drawerShown = k;
    if (!k) return setDrawer(false, { remember: false });
    // Typing in the header itself (the live browser's box, an answer): the page stays as it is.
    if (top.contains(document.activeElement) && document.activeElement.matches('textarea, input')) return setDrawer(root.classList.contains('drawer-open'), { remember: false });
    // Never over words being typed: the new card waits on its bar.
    const typing = writing();
    // Nor over the reply to something asked from the Ask box while this card was up.
    const asked = 'aside' in drawerCard().dataset;
    setDrawer(shutKey() !== k && !typing && !asked, { remember: false });
  }
  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-drawer]');
    if (!b || !root.contains(b)) return;
    e.preventDefault();
    setDrawer(b.dataset.drawer === 'open');
    if (b.dataset.drawer === 'open') top.scrollTop = 0;
  });
  root.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && phone.matches && root.classList.contains('drawer-open')) setDrawer(false);
  });
  // Turned or resized into phone size: the card takes the screen unless it was closed (like a first look).
  const onPhoneChange = () => {
    drawerShown = null;
    if (phone.matches) syncDrawer();
    else setDrawer(root.classList.contains('drawer-open'), { remember: false });
  };
  phone.addEventListener('change', onPhoneChange);
  // Messages come and go from several places (the outbox, the live run, a refresh): watch the lists themselves.
  const saidWatch = new MutationObserver(() => root.classList.contains('solo') !== isSolo() && syncDrawer());
  for (const l of sc.querySelectorAll('.thread')) saidWatch.observe(l, { childList: true });
  root.__drawerPop = () => {
    if (drawerBack) {
      drawerBack = false;
      return true;
    }
    if (!drawerEntry) return false;
    drawerEntry = false;
    setDrawer(false);
    return true;
  };
  syncDrawer();

  // Reply: a question of a set has its own answer box in the card; otherwise it is the message box,
  // which the card covers on a phone, so the card folds to its bar first (and stays folded).
  root.__reply = () => {
    const q = top.querySelector('form.qreply textarea');
    if (q) return q.focus();
    if (root.classList.contains('drawer-open')) setDrawer(false);
    box.focus();
  };

  sendKept();
  initQReply();
  if (location.hash === '#reply') root.__reply();
  else if (location.hash === '#notdone') root.__notDone();

  return () => {
    disposed = true;
    es.close();
    document.removeEventListener('visibilitychange', onShow);
    removeEventListener('pageshow', onShow);
    sc.removeEventListener('scroll', onScroll);
    phone.removeEventListener('change', onPhoneChange);
    saidWatch.disconnect();
    delete root.__drawerPop;
  };
}

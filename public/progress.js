// How far a Working task is and when it should be done, drawn the same way by the server (lists and the
// task page) and by the live page, which moves it on every half minute between refreshes.
// The figures come from src/estimates.js: start (ms), end (ms, the expected finish), stepsPct (0-100
// when the agent gave steps), beyond (no finish time can be drawn from past work: it has run longer
// than nearly all of it, or there is too little of it). How it compares is said once, under the bar
// (src/views.js progressWhy), never here as well.
import { stamp } from './when.js';

const MIN = 60_000;
export function minutes(ms) {
  const m = Math.max(0, Math.round((ms || 0) / MIN));
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} h${m % 60 ? ` ${m % 60} min` : ''}`;
  return `${Math.floor(h / 24)} d${h % 24 ? ` ${h % 24} h` : ''}`;
}
// "57 min left": the row leads with the time left, so the owner can see how long the app can be left alone.
const leftWords = (ms) => { const m = minutes(ms); return `${m === 'under a minute' ? 'Under a minute' : m} left`; };
// Today: the time ("14:35"); another day: the date with it.
const finish = (end, nowMs) => stamp(end, { time: true, nowMs });

// pct: how far along, 0-99 while it runs (it is only 100 once it is back with the owner);
// over: ms past the expected finish; short: the row's line, time first ("57 min left · 6%") so the rows of the Working list (soonest finish first) read down one column; long: the page's line.
export function progressOf({ start, end = null, stepsPct = null, beyond = false } = {}, nowMs = Date.now()) {
  const ran = Math.max(0, nowMs - start);
  if (beyond || !end) {
    const pct = stepsPct != null ? Math.min(99, stepsPct) : null;
    const time = `Running ${minutes(ran)}`;
    return { pct, over: 0, time, short: `${time}${pct != null ? ` · ${pct}%` : ''}`, long: `Running ${minutes(ran)} · no finish time from past work` };
  }
  const over = Math.max(0, nowMs - end);
  const timePct = end > start ? Math.round((100 * ran) / (end - start)) : 99;
  const pct = Math.max(0, Math.min(99, stepsPct != null ? stepsPct : timePct));
  // Past its time, a figure worked out from that time means nothing: only counted steps still give one.
  if (over) return { pct: stepsPct != null ? pct : null, over, time: `${minutes(over)} over`, short: `${minutes(over)} over${stepsPct != null ? ` · ${pct}%` : ''}`, long: `${minutes(over)} over the estimate (it said ${finish(end, nowMs)})` };
  return { pct, over: 0, time: leftWords(end - nowMs), short: `${leftWords(end - nowMs)} · ${pct}%`, long: `About ${minutes(end - nowMs)} left · finish around ${finish(end, nowMs)}` };
}

const ring = (pct, over) => {
  // A few per cent would vanish behind the arc's round cap: a little is shown so it reads as started.
  // No figure: a short arc that turns (app.css), so it reads as going, never as full or empty.
  const p = pct == null ? 22 : pct > 0 ? Math.max(10, pct) : 0;
  return `<svg class="pring${over ? ' over' : ''}${pct == null ? ' unknown' : ''}" viewBox="0 0 20 20" aria-hidden="true"><circle class="pr-bg" cx="10" cy="10" r="7.5"/><circle class="pr-fg" cx="10" cy="10" r="7.5" pathLength="100" stroke-dasharray="${p} 100" transform="rotate(-90 10 10)"/></svg>`;
};
const escAttr = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const data = (e) => `data-prog data-start="${e.start}"${e.end ? ` data-end="${e.end}"` : ''}${e.stepsPct != null ? ` data-steps="${e.stepsPct}"` : ''}${e.beyond ? ' data-beyond' : ''}`;

// The inside of the row's line and of the page's box, so the live page can redraw just that.
// The row reads "17 min left · (ring) 21%": the time left leads (the main figure), and the ring sits
// with the percent it draws, never beside the time. With no percent the turning ring follows the time.
export function rowInner(e, nowMs = Date.now()) {
  const p = progressOf(e, nowMs);
  const pct = p.pct != null ? `<span class="rp-p"><span class="rp-d" aria-hidden="true">·</span>${ring(p.pct, p.over)}<span>${p.pct}%</span></span>` : ring(p.pct, p.over);
  return `<span class="rp-t">${p.time}</span>${pct}`;
}
export function boxInner(e, nowMs = Date.now()) {
  const p = progressOf(e, nowMs);
  const head = p.pct != null ? `<b class="pb-pct">${p.pct}% done</b>` : '<b class="pb-pct">Working</b>';
  return `<div class="pb-top">${head}<span class="pb-left">${p.long}</span></div><div class="pb-bar${p.over ? ' over' : ''}${p.pct == null ? ' unknown' : ''}"><i style="width:${p.pct ?? 100}%"></i></div>`;
}

// In a task's row: a small ring and one line. On hover: the clock time and what the estimate rests on (why).
const rowTitle = (e, why, nowMs) => [e.end && !e.beyond ? `Estimated finish ${finish(e.end, nowMs)}.` : '', why].filter(Boolean).join(' ');
export const progressRow = (e, why = '', nowMs = Date.now()) => (e ? `<span class="row-prog" ${data(e)} data-kind="row" title="${escAttr(rowTitle(e, why, nowMs))}">${rowInner(e, nowMs)}</span>` : '');
// On the task's page: the bar, the time left, and under it what the estimate rests on.
export const progressBox = (e, basis = '', nowMs = Date.now()) => (e ? `<section class="prog-box" aria-label="Progress"><div class="pb-live" ${data(e)} data-kind="box">${boxInner(e, nowMs)}</div>${basis ? `<p class="pb-basis">${basis}</p>` : ''}</section>` : '');

// The live page: every half minute each one is drawn again from its own figures.
export function tickProgress(root = document, nowMs = Date.now()) {
  for (const el of root.querySelectorAll('[data-prog]')) {
    const e = { start: Number(el.dataset.start), end: el.dataset.end ? Number(el.dataset.end) : null, stepsPct: el.dataset.steps != null ? Number(el.dataset.steps) : null, beyond: el.dataset.beyond != null };
    if (!e.start) continue;
    el.innerHTML = el.dataset.kind === 'box' ? boxInner(e, nowMs) : rowInner(e, nowMs);
  }
}

// The jobs that repeat on a task (repeats.js), at the top of its page: when each runs next, and for the
// person whose access it uses, Run now, Change, Stop and Start again.
import { appClock } from './clock.js';
import { whyLine } from './whydate.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16m0 4v-4h-4"/></svg>';
const CHEVRON = '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
const HOW = { hour: 'Every few hours', day: 'Every day', weekday: 'Every weekday', week: 'On certain days', month: 'Every month', once: 'Once' };
const DAY = { mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat', sun: 'Sun' };

function editor(ref, r, id) {
  const u = r.rule;
  return `<details class="rep-edit" id="rep-edit-${id}${r.id}"><summary class="btn secondary">Change</summary>
    <form class="rep-form" method="post" action="/t/${esc(ref)}/repeat/${r.id}/edit">
      <label class="set-field">What to do each time<textarea name="what" rows="4" required>${esc(r.what)}</textarea></label>
      <div class="rep-when">
        <label class="set-field">How often<select name="every">${Object.entries(HOW).map(([k, w]) => `<option value="${k}"${k === u.every ? ' selected' : ''}>${w}</option>`).join('')}</select></label>
        <label class="set-field f-hour">Hours apart<input type="number" name="hours" min="1" max="24" value="${u.n || 1}"></label>
        <label class="set-field f-month">Day of the month<input type="number" name="day" min="1" max="31" value="${u.day || 1}"></label>
        <label class="set-field f-once">Date<input type="date" name="date" value="${esc(u.date || '')}"></label>
        <label class="set-field f-time">Time (${esc(appClock.label)})<input type="time" name="time" value="${esc(u.time || '08:00')}"></label>
      </div>
      <fieldset class="rep-days f-week"><legend>Days</legend>${Object.entries(DAY).map(([k, w]) => `<label><input type="checkbox" name="days" value="${k}"${u.days?.includes(k) ? ' checked' : ''}><span>${w}</span></label>`).join('')}</fieldset>
      <button class="btn primary">Save</button>
    </form></details>`;
}

// mine: this person's own task (the job runs with their access). mayStop: they answer for the task.
// blocked: why this person can't start it again, or ''.
// noRefs: puts a task's title where its ref is written.
// id: set where one shows more than once on a page (the Routines page's tabs).
export function repeatRows(task, list, { mine = false, mayStop = false, blocked = '', id = '', noRefs = (s) => s } = {}) {
  return list.map((r) => {
    const on = r.status === 'on';
    const act = (name, words, cls = 'secondary') => `<form class="rep-act" method="post" action="/t/${esc(task.ref)}/repeat/${r.id}/${name}"><button class="btn ${cls}">${words}</button></form>`;
    const next = !on ? (/^stopped /.test(r.why) ? `S${r.why.slice(1)}` : r.why ? `Stopped: ${r.why}` : 'Stopped') : r.due ? `Due ${r.due_words}. ${r.held ? `Held up by ${r.held}, and starts as soon as it can` : 'Starting'}` : !r.next_words ? 'Starting' : `${r.skipped && r.rule.every === 'once' ? 'Trying again' : 'Next'} ${r.next_words}${r.skipped ? `. ${r.skipped}` : ''}`;
    const acts = [on && mine ? act('now', 'Run now') : '', mine ? editor(task.ref, r, id) : '', on && mayStop ? act('stop', 'Stop', 'link') : '', !on && mine && !blocked ? act('start', 'Start again') : ''].join('');
    const meta = [r.who ? `Runs with ${r.who}'s access` : '', r.last_words ? `Last ran ${r.last_words}` : ''].filter(Boolean).join('. ');
    return `<details class="repeat${on ? '' : ' off'}" id="repeat-${id}${r.id}"><summary>${ICON}<span class="rep-when-w"><b>${esc(r.when)}</b> <span class="rep-next">${esc(next)}</span>${on && r.fixed_by ? `<span class="rep-next">${esc(noRefs(whyLine(r.fixed_by)))}</span>` : ''}</span>${CHEVRON}</summary>
      <div class="rep-body"><p class="rep-what">${esc(r.what)}</p>${meta ? `<p class="know-meta">${esc(meta)}</p>` : ''}${acts ? `<div class="rep-acts">${acts}</div>` : ''}</div></details>`;
  }).join('');
}

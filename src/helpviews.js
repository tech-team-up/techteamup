// /feedback: what this person sent with Help & feedback, and /feedback/<id>: one private report with the answers and a
// box to write back (help.js). Where the Feedback tab files tasks here (appfeedback.js) those are listed too, each
// opening its task, and one posted on GitHub opens there.
import { esc, pill, when } from './views.js';

const KIND = { problem: 'Problem', idea: 'Idea', question: 'Question' };
const tag = (cls, text) => `<span class="pill ${cls}"><i></i>${text}</span>`;
const FINAL = ['posted', 'sent', 'failed'];

const helpRow = (r) => {
  const state = r.status === 'sent' ? (r.unread ? tag('h-new', 'New answer') : r.answered ? tag('h-ok', 'Answered') : tag('h-none', 'Waiting for an answer')) : r.status === 'posted' ? tag('h-ok', 'On GitHub') : r.status === 'failed' ? tag('h-bad', 'Not sent') : tag('h-none', 'Sending');
  const body = `<span class="row-body"><span class="row-title">${esc(r.title)}</span><span class="row-meta"><span class="meta-t">${KIND[r.kind] || 'Problem'} · ${when(r.last_at)}</span></span>${r.status === 'failed' && r.error ? `<span class="fb-why">${esc(r.error)}</span>` : ''}</span>`;
  if (r.status === 'sent') return `<li><a class="row${r.unread ? ' unseen' : ''}" href="/feedback/${r.id}">${body}${state}</a></li>`;
  if (r.status === 'posted') return `<li><a class="row" href="${esc(r.url)}" target="_blank" rel="noopener">${body}${state}</a></li>`;
  const again = r.status === 'failed' && !(r.note_lost && !r.typed) ? `<button type="button" class="btn secondary" data-help-retry="${r.id}">${r.note_lost ? 'Send without the voice note' : 'Try again'}</button>` : '';
  return `<li class="row fb-stuck"${FINAL.includes(r.status) ? '' : ` data-help-wait="${r.id}"`}>${body}${state}${again}</li>`;
};
const taskRow = (t) => `<li><a class="row" href="/t/${esc(t.ref)}"><span class="row-body"><span class="row-title">${esc(t.title)}</span><span class="row-meta"><span class="meta-t">${when(t.at)}</span></span></span>${pill(t.status)}</a></li>`;

// tab: this person's Feedback tab files a task here. help: Help & feedback is on, which then goes to the project instead.
export function feedbackPage({ reports = [], tasks = [], tab = false, help = true }) {
  const rows = [...reports.map((r) => [r.unread ? 1 : 0, r.last_at, helpRow(r)]), ...tasks.map((t) => [0, t.at, taskRow(t)])].sort((a, b) => b[0] - a[0] || b[1] - a[1]);
  return `<div class="widepage fb-page"><div class="fb-top"><h1 class="headline">Your feedback</h1><button type="button" class="btn primary" ${tab ? 'data-feedback-open' : 'data-help-open'}>Send feedback</button></div>
  ${rows.length ? `<ul class="rows">${rows.map((r) => r[2]).join('')}</ul>` : '<p class="empty">Nothing sent yet.</p>'}
  ${tab && help ? '<p class="fb-project">Something the TechTeamUp project should know? <button type="button" class="help-linkbtn" data-help-open>Post it on GitHub</button></p>' : ''}</div>`;
}

const said = (who, at, words, more = '') => `<li class="fb-msg${who === 'You' ? '' : ' fb-team'}"><p class="fb-who"><b>${who}</b> <span>${when(at)}</span></p><p class="fb-words">${esc(words)}</p>${more}</li>`;
export function ticketPage(t) {
  const pic = t.picture ? `<a class="fb-pic" href="/api/help/${t.id}/picture" target="_blank" rel="noopener"><img src="/api/help/${t.id}/picture" alt="Picture you sent" loading="lazy"></a>` : '';
  return `<div class="widepage fb-page"><p class="fb-back"><a href="/feedback">‹ Your feedback</a></p><h1 class="headline">${KIND[t.kind] || 'Problem'}</h1>
  <ol class="fb-thread">${said('You', t.created_at, t.words, pic)}${t.replies.map((r) => said(r.from_team ? 'Support' : 'You', r.created_at, r.words)).join('')}</ol>
  ${t.replies.at(-1)?.from_team || !t.open ? '' : '<p class="fb-wait">Waiting for an answer. It will show here.</p>'}
  ${t.open ? `<form class="fb-reply" data-help-reply="${t.id}" novalidate><label for="fb-reply">Reply</label><textarea id="fb-reply" name="message" rows="3" maxlength="5000"></textarea><p class="help-err" role="alert" hidden></p><button class="btn primary">Send reply</button></form>` : ''}</div>`;
}

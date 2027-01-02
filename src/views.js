import { memoryId, memoryWithout } from './aiaccounts.js';
import { answeredWords } from './urgent.js';
import { signInRows, skillRows, waitingRows } from './gatedroutes.js';
import { cardDone, connectCard, goBtn, stepper } from './connectionviews.js';
import { markHidden } from './hidden.js';
import { cardKey, projectCard } from './cards.js';
import { brandLogo, brandStyle } from './branding.js';
import { addButton, addTaskRow, moreButton, sideWorkspace } from './manageviews.js';
import { cookieName } from './cookies.js';
import { workspaceIcon, workspaceColour } from './workspaces.js';
import { inApp } from './nativeapp.js';
import { AFFILIATE_NOTE, RECOMMENDED } from './recommended.js';
import { MAX_LIMIT } from './slots.js';
import { grantLabel, grantValue, SCOPES } from './grants.js';
import { KIND_LABELS, listedAt, STATUS_LABELS } from './db.js';
import { isSnoozed, snoozeLabel, ukParts } from './snooze.js';
import { HOLD_KEEP, delayChoices, holdAsked, isPaused, pauseLabel, pauseNote, stopLine, stopOwed, ukWhen } from './pause.js';
import { heldStep } from './workhold.js';
import { whyLine } from './whydate.js';
import { cronRunState } from './cronsync.js';
import { sameCall, shownCall, shownWords } from './stepsecrets.js';
import { queuedParts, toThread } from './timeline.js';
import { extractFiles, fileSpans, ownerFiles, stripAttachmentLines } from './files.js';
import { names, refsToTitles } from './names.js';
import { refPattern } from './refs.js';
import { errorHref, routineHref } from './links.js';
import { attentionOf, isCutOff, isMissed, isPausedCheck, isRemoved, itemText, progressParts, unrunWords, whoLabel } from './workers.js';
import { dayLabel, fullStamp, stamp, timeTag, until } from '../public/when.js';
import { progressBox, progressRow, minutes as spanOf } from '../public/progress.js';
import { resultsHtml } from '../public/searchrows.js';
import { isAgent, isMainAgent, isOwnerWho } from './processes.js';
import { isSelfAgent } from './self.js';
import { appClock, zoned, localeDate, localeNumber, localeTime } from './clock.js';
import { nonceAttr } from './csp.js';
import { scoreProgress } from './goals.js';
import { scheduleWords } from './schedule.js';
import { weekStart } from './dashboard.js';
import { STAFF_DAYS } from './staffoverview.js';
import { viewer } from './viewer.js';
import { strongModel } from './strong.js';


export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

// Every script and stylesheet the app renders loads from its build's folder (/static/v/<build>/),
// done here once: a module's relative imports then resolve inside the same build, so a release
// is fetched at once and a page never runs a new module against an old cached one.
let buildId = 'dev';
export const setAssetVersion = (v) => {
  buildId = v || 'dev';
};
export const asset = (file) => `/static/v/${encodeURIComponent(buildId)}/${file}`;

// Links to the app's own tasks read as the task's title (refs are not for people).
let taskTitle = () => null;
export const setTaskTitles = (fn) => (taskTitle = fn);
// How far a Working task is and when it should be done (estimates.js view); set by the server.
let estimateOf = () => null;
export const setEstimateOf = (fn) => (estimateOf = fn);
const estimate = (t) => {
  try {
    return t?.status === 'working' ? estimateOf(t) : null;
  } catch {
    return null;
  }
};
// The Working tab, soonest finish first: tasks with a finish time by that time (one already past
// it is due now, so it leads), then those still going with no finish time (running longer than
// similar work, or a routine too new to tell), then the rest; each group keeps its own order.
export function byFinish(list, of = estimate) {
  const keyed = list.map((t, i) => {
    const e = of(t);
    return { t, i, g: e?.end && !e.beyond ? 0 : e ? 1 : 2, end: e?.end && !e.beyond ? e.end : 0 };
  });
  keyed.sort((a, b) => a.g - b.g || a.end - b.end || a.i - b.i);
  return keyed.map((k) => k.t);
}
// What an estimate rests on, in a short line (it sits under the bar, on a phone too).
export function progressWhy(e) {
  if (!e) return '';
  const steps = e.steps ? `Step ${e.steps.done} of ${e.steps.total} · ` : '';
  const who = `${names.assistant}'s estimate`;
  if (e.source === 'agent') {
    if (e.factor && Math.abs(e.factor - 1) >= 0.05) return `${steps}${who}, shown at ${String(Math.round(e.factor * 10) / 10)} times because its last ${e.measured} took ${e.factor > 1 ? 'longer' : 'less time'} than it said.`;
    return `${steps}${who}${e.measured < 10 ? ', not corrected yet (under 10 checked)' : ''}.`;
  }
  const none = `No estimate from ${names.assistant} yet.`;
  if (e.basis === 'new-routine') return `${steps}Too few past runs of this routine to estimate.`;
  if (e.beyond) return `${steps}${pastWork(e)} ${none}`;
  // The middle half of the past work it rests on: a single time is right only now and then, the range
  // holds about half of them, so it is shown beside the point.
  const lo = e.low != null && e.end ? spanOf(e.low - e.start) : '';
  const hi = e.high != null && e.end ? spanOf(e.high - e.start) : '';
  const usual = lo && hi ? (lo === hi ? `usually about ${lo}` : `usually ${lo} to ${hi}`) : '';
  if (e.basis === 'routines') return `${steps}From ${pastCount(e, e.n)}, as this routine ${e.own ? `has run only ${e.own === 1 ? 'once' : `${e.own} times`}` : 'has not run before'}.${usual ? ` ${usual[0].toUpperCase()}${usual.slice(1)}.` : ''}`;
  if (e.basis === 'routine') return `${steps}From ${pastCount(e, e.n)}${usual ? `, ${usual}` : ''}.`;
  return `${steps}From ${pastCount(e, e.n)}${usual ? `, ${usual} of work` : ''}. ${none}`;
}
// "3 similar SEO tasks", "1 similar task", "this routine's last 12 runs".
function pastCount(e, n) {
  if (e.basis === 'routine') return n === 1 ? "this routine's last run" : `this routine's last ${n} runs`;
  if (e.basis === 'routines') return `${n} ${n === 1 ? 'run' : 'runs'} of all routines`;
  return `${n} similar ${e.on ? `${e.on} ` : ''}${n === 1 ? 'task' : 'tasks'}`.replace(/, (?=[^,]* tasks?$)/, ' and ');
}
// Why no finish time can be drawn from past work, with one figure: how many took less time than this
// has run. A share drawn from a handful reads oddly ("100% of 1"), so under PAST_SHARE_MIN of them it
// is counted ("2 of the 5"); a share is never 100% while any took longer, and none longer is "all".
export const PAST_SHARE_MIN = 20;
export function pastWork(e) {
  const n = e.n || 0;
  const longer = Math.max(0, Math.min(n, Math.round(n * (1 - (e.share || 0)))));
  const shorter = n - longer;
  const routine = e.basis === 'routine';
  const the = routine ? pastCount(e, n) : n === 1 ? `the one ${pastCount(e, 1).replace(/^1 /, '')}` : `the ${pastCount(e, n)}`;
  // Most took longer than this has run: there are too few that ran this long to say when it ends.
  if (shorter === 0) return `Only ${pastCount(e, n)} so far, too few to estimate from.`;
  if (shorter < longer) return `Only ${longer} of ${the} ran this long, too few to estimate from.`;
  if (longer === 0) return n === 1 ? `Longer than ${the} took.` : `Longer than all ${routine ? `of ${the}` : the.replace(/^the /, '')} took.`;
  if (n < PAST_SHARE_MIN) return `Longer than ${shorter} of ${the} took.`;
  return `Longer than ${Math.min(99, Math.round((100 * shorter) / n))}% of ${pastCount(e, n)} took.`;
}
// The server's file resolver per task (taskId => ref => shown file), for the inbox cards.
let fileResolverOf = () => null;
export const setFileResolver = (fn) => (fileResolverOf = fn);
// The resolver for people's words (messages, requests, answers): a host path there never makes a
// file of its own (server.js resolveFile).
const ppl = (resolve) => resolve?.people || resolve;
export const noRefs = (text) => refsToTitles(text, (ref) => taskTitle(ref));
// Same for running text (messages, summaries); links are left as they are.
const noRefsText = (text) => String(text ?? '').split(/(https?:\/\/[^\s<>"']+)/).map((part, i) => (i % 2 ? part : noRefs(part))).join('');

// Escaped text with links, **bold** and `code`; line breaks kept by CSS. With `resolve` (the
// task's file resolver), each file the text names (a path, or a link to one of the app's files)
// shows there as a chip with its name and type that opens it; one that can't be shown
// stays as the words. Text fenced by ``` lines (a message to paste, a code, an address) shows in
// its own box with a Copy button, exactly as written; words after the opening ``` name the box.
const FENCE = /^[ \t]*```[ \t]*([^\n`]*?)[ \t]*\n([\s\S]*?)\n?[ \t]*```[ \t]*$/gm;
export function richText(s, resolve = null) {
  const text = String(s ?? '');
  if (!text.includes('```')) return richFiles(text, resolve);
  let out = '';
  let i = 0;
  for (const m of text.matchAll(FENCE)) {
    // The box is a block with its own spacing: the blank lines around the fences are its.
    out += richFiles(text.slice(i, m.index).replace(/\s+$/, ''), resolve) + copyBox(m[2], m[1]);
    i = m.index + m[0].length;
    while (text[i] === '\n' || text[i] === '\r') i += 1;
  }
  return out + richFiles(text.slice(i), resolve);
}
// A block of text to copy: its name (if any), a Copy button and the text exactly as written.
// A box with more than a few lines (an email, a message) has a handle under it to drag it
// taller or shorter (public/copygrip.js); a code or an address doesn't need one.
export const copyResizable = (body) => {
  const s = String(body ?? '');
  return s.split('\n').length > 4 || s.length > 280;
};
export function copyBox(body, label = '') {
  const name = noRefsText(label).trim();
  const grip = copyResizable(body) ? '<div class="copy-grip" role="separator" aria-orientation="horizontal" aria-label="Drag to make the box taller or shorter" title="Drag to resize. Double-click to show it all" tabindex="0"></div>' : '';
  return `<div class="copybox"><div class="copy-head">${name ? `<span class="copy-name">${esc(name)}</span>` : ''}<button type="button" class="copy-btn" data-copy aria-label="Copy${name ? ` ${esc(name)}` : ''}">${I.copy}<span>Copy</span></button></div><pre class="copy-text">${esc(body)}</pre>${grip}</div>`;
}
function richFiles(text, resolve) {
  const spans = resolve ? fileSpans(text, { appBase: names.baseUrl }) : [];
  if (!spans.length) return richPart(text);
  let out = '';
  let i = 0;
  const shown = numberSame(spans.map((sp) => resolve(sp.ref)));
  spans.forEach((sp, n) => {
    const d = shown[n];
    if (!d) return;
    out += richPart(text.slice(i, sp.start)) + (d.id ? fileChip(d) : linkChip(d));
    i = sp.end;
  });
  return out + richPart(text.slice(i));
}
// The app's own pages a link in task text is shown by name (opening in the same tab), e.g. the
// "Connect an AI account first" card's link (tasks.js aiWaitText).
const OWN_PAGES = { '/admin/ai-accounts': 'Admin settings > AI accounts' };
// The assistant's "- " lines as a list whose wrapped lines hang under their words. A box to copy keeps
// its text exactly as written.
const LI = /^([ \t]*)[-*] (\S.*)$/;
const listed = (html) =>
  html
    .split(/(<pre[\s\S]*?<\/pre>)/)
    .map((part, i) => {
      if (i % 2) return part;
      // An item is a block, so the line break after it (and an empty line between two items) is its own.
      let out = '';
      let after = false;
      const lines = part.split('\n');
      lines.forEach((line, n) => {
        const m = LI.exec(line);
        if (after && !m && !line && LI.test(lines[n + 1] || '')) return;
        out += `${n && !after ? '\n' : ''}${m ? `<span class="li${m[1].length > 1 ? ' li-2' : ''}">${m[2]}</span>` : line}`;
        after = !!m;
      });
      return out;
    })
    .join('');
const MD_LINK = refPattern((ref) => `\\[([^[\\]\\n]{1,200})\\]\\((?:(${ref})|(https?://[^\\s()<>"']+))\\)`, 'g');
function richPart(s) {
  // Words linked to a task or a page show as that link, never as the marks around it.
  const text = String(s ?? '');
  let out = '';
  let i = 0;
  for (const m of text.matchAll(MD_LINK())) {
    out += richWords(text.slice(i, m.index));
    out += m[2] ? `<a href="/t/${esc(m[2])}">${esc(noRefs(m[1]))}</a>` : names.baseUrl && m[3].startsWith(`${names.baseUrl}/`) ? `<a href="${esc(m[3].slice(names.baseUrl.length))}">${esc(noRefs(m[1]))}</a>` : `<a href="${esc(m[3])}" target="_blank" rel="noopener noreferrer">${esc(noRefs(m[1]))}</a>`;
    i = m.index + m[0].length;
  }
  return out + richWords(text.slice(i));
}
function richWords(s) {
  return esc(noRefsText(s))
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(https?:\/\/[^\s<)"']+[^\s<)"'.,;:!?])/g, (url) => {
      const own = names.baseUrl && url.startsWith(`${names.baseUrl}/t/`) ? url.slice(names.baseUrl.length) : null;
      const page = names.baseUrl && url.startsWith(`${names.baseUrl}/`) ? url.slice(names.baseUrl.length) : null;
      if (page && OWN_PAGES[page]) return `<a href="${page}">${esc(OWN_PAGES[page])}</a>`;
      const title = own && taskTitle(decodeURIComponent(own.slice(3).split(/[/?#]/)[0]));
      return title ? `<a href="${own}">${esc(title)}</a>` : `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`;
    });
}

// One-line previews: markdown marks removed, whitespace collapsed.
export function plainText(s) {
  return noRefsText(s)
    // A table: its cells as a list, without the bars and the line of dashes under its heading.
    .replace(/^[ \t]*\|?[ \t:|-]*-{3}[ \t:|-]*\|[ \t:|-]*$/gm, '')
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, r) => `${r.split('|').map((c) => c.trim()).filter(Boolean).join(', ')}.`)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:[-*+]|\d+[.)]|#{1,6}|>)\s+/gm, '')
    .replace(/(\*\*|__|`)/g, '')
    .replace(/(^|\s)[*_]([^*_\s][^*_]*?)[*_](?=\s|[.,;:!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();
}

// UK time: "11:40" today, "Yesterday 18:05", "20 Oct" (with the time where it matters).
export { stamp, fullStamp, timeTag };

// Relative only within the hour ("12m ago"), otherwise stamp().
export function when(ms, nowMs = Date.now()) {
  if (!ms) return '';
  const d = Math.max(0, (nowMs - ms) / 1000);
  if (d < 60) return 'just now';
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  return stamp(ms, { nowMs });
}

export const clock = (ms) => stamp(ms, { time: true });

// A grey row line made of pieces ("Task · started 4m ago · 6 sessions · $0.38 so far"): each piece
// keeps its words together and carries the dot before it, so a narrow column breaks the line only
// between pieces, never "6 / sessions", and a dot that would start a line is hidden (app.css .m-dot),
// so no line ends or starts with a stray "·". The text still reads "a · b" for copying and
// screen readers. Empty pieces are dropped. Pieces are HTML, already escaped.
export const segs = (...parts) =>
  parts
    .filter(Boolean)
    .map((x, i) => `<span class="m-seg">${i ? '<span class="m-dot"> · </span>' : ''}<span>${x}</span></span>`)
    .join('');

// Usage, at API list prices (a weight to compare Claude and Codex use, not a bill: the owner
// pays by subscription). Short: $0.42, $3.10, $48, $1.2k.
export function money(c) {
  const v = Number(c) || 0;
  if (v < 0.005) return '$0';
  if (v < 10) return `$${v.toFixed(2)}`;
  if (v < 1000) return `$${Math.round(v)}`;
  return `$${(v / 1000).toFixed(v < 10000 ? 1 : 0)}k`;
}
// What a voice call cost: real money, often fractions of a cent, so shown to the tenth of a cent
// below one cent rather than as $0.
export function callMoney(c) {
  const v = Number(c) || 0;
  if (v <= 0) return '$0';
  return v < 0.01 ? `$${Math.max(v, 0.001).toFixed(3)}` : money(v);
}
export function tokens(t) {
  const v = Number(t) || 0;
  if (v < 1000) return `${Math.round(v)} tokens`;
  if (v < 1e6) return `${Math.round(v / 1000)}k tokens`;
  if (v < 1e9) return `${(v / 1e6).toFixed(v < 1e7 ? 1 : 0)}M tokens`;
  return `${(v / 1e9).toFixed(1)}B tokens`;
}
// An account name in the usage popover: 'Claude - alex@example.com' never breaks after the hyphen.
const acctName = (s) => esc(s).replace(/ - /g, '&nbsp;-&nbsp;');
export const USAGE_NOTE = 'Usage priced at API list prices so Claude and Codex use can be compared. You pay by subscription, so this is not a bill.';
const accountsLine = (accts) => accts.map((a) => `${esc(a.name)} ${money(a.cost)}`).join(' · ');

// What a task has used: a small figure in its header that opens to the split by account.
export function usagePop(u, { pushRight = false } = {}) {
  if (!u || !(u.tokens > 0)) return '';
  const accts = (u.accounts || []).map((a) => `<li><span>${esc(a.name)}</span><span>${money(a.cost)}</span><span class="u-tok">${tokens(a.tokens)}</span></li>`).join('');
  const checks = u.checks?.runs ? `<p class="u-sub">Includes ${plural(u.checks.runs, 'run', 'runs')} of its scheduled checks (${money(u.checks.cost)}).</p>` : '';
  return `<details class="task-use${pushRight ? ' push' : ''}" data-usage-pop><summary title="What this task has used">${I.gauge}<span>${money(u.cost)}</span></summary><div class="task-use-card" popover="manual"><p class="u-head"><b>${money(u.cost)}</b> used so far · ${tokens(u.tokens)} · ${plural(u.runs, 'session', 'sessions')}</p>${accts ? `<ul class="u-accts">${accts}</ul>` : ''}${checks}<p class="u-note">${USAGE_NOTE}</p></div></details>`;
}

// --- Runs and limits: live usage and limits ---------------------------------
// What the agents' host is doing right now, read every minute: agents running against the limits,
// the server's load and memory, local browsers, and whether the agent is keeping up with saving its
// progress (from its own log: short waits are normal, saves held 5 s+ or given up on are not).
export function savingVerdict(h) {
  if (!h) return null;
  if ((h.refused10 || 0) > 0) return { bad: true, text: `failing: ${plural(h.refused10, 'save', 'saves')} gave up in the last 10 minutes` };
  if ((h.loop_stall10 || 0) >= 2) return { bad: true, text: `slow: the agent froze for 10 s or more ${plural(h.loop_stall10, 'time', 'times')} in the last 10 minutes` };
  if ((h.slowhold10 || 0) >= 2) return { bad: true, text: `slow: ${plural(h.slowhold10, 'save', 'saves')} held the others up 5 s or more in the last 10 minutes` };
  return { bad: false, text: `keeping up${h.mutex10 ? ` (${plural(h.mutex10, 'short wait', 'short waits')} in the last 10 minutes)` : ''}` };
}
// Read every minute: past this, a couple of reads have failed and the figures are old.
const HOST_STALE_MS = 3 * 60_000;
export function hostUseHtml(s, h, nowMs = Date.now(), claude = '') {
  const tasksNow = Math.max(0, s.tasksUsed ?? s.used - s.helpers - s.routinesUsed);
  const items = [`<li><span class="hu-k">Agents running</span><span class="hu-v"><b>${s.used}</b> · ${segs(plural(tasksNow, 'task', 'tasks'), plural(s.helpers, 'helper', 'helpers'), plural(s.routinesUsed, 'scheduled job', 'scheduled jobs'))}</span></li>`];
  if (h) {
    const fmt = (x) => (Number.isFinite(x) ? (Math.round(x * 10) / 10).toString() : '?');
    const loadBad = h.cores && h.load5 > h.cores * 1.5;
    const memBad = Number.isFinite(h.mem_avail_gb) && h.mem_avail_gb < 2;
    items.push(`<li${loadBad || memBad ? ' class="hu-bad"' : ''}><span class="hu-k">Server</span><span class="hu-v">load ${fmt(h.load5)}${h.cores ? ` on ${h.cores} cores` : ''} · ${fmt(h.mem_avail_gb)}${h.mem_total_gb ? ` of ${fmt(h.mem_total_gb)}` : ''} GB memory free</span></li>`);
    if (Number.isFinite(h.browsers) && h.browsers >= 0) items.push(`<li><span class="hu-k">Local browsers</span><span class="hu-v">${h.browsers} open</span></li>`);
    const v = savingVerdict(h);
    if (v) items.push(`<li${v.bad ? ' class="hu-bad"' : ''}><span class="hu-k">Saving progress</span><span class="hu-v">${esc(v.text)}</span></li>`);
  }
  if (claude) items.push(`<li><span class="hu-k">Claude</span><span class="hu-v">${esc(claude.replace(/\.$/, ''))}</span></li>`);
  // Old figures say so above them, before anyone reads them as now.
  const stale = h?.readAt && nowMs - h.readAt > HOST_STALE_MS ? `<p class="warn">The agents' host was last read ${when(h.readAt, nowMs)}, so its figures below are from then. The count of agents running is up to date.</p>` : '';
  const read = stale ? '' : h?.readAt ? `<p class="u-note">Host read ${when(h.readAt, nowMs)}, every minute.</p>` : '<p class="u-note">The host has not been read yet.</p>';
  return `<section class="set-card hostuse" data-hostuse><h2 class="sec-h">Live usage</h2>${stale}<ul class="hu">${items.join('')}</ul>${read}</section>`;
}

// Suggested maximums, from the host's capacity readings (every 10 minutes, last few days): the
// most agents, helpers and scheduled jobs that have run at once without the host struggling, kept
// below the fewest agents at which it did struggle. Each comes with its reason.
export function suggestedLimits(s, h) {
  const c = h?.capacity;
  if (!c) return {};
  const days = plural(c.window_days || 3, 'day', 'days');
  const out = {};
  if (Number.isFinite(c.agents_clean_max) && c.agents_clean_max > 0) {
    out.agents = { n: c.agents_clean_max, why: `the most that have run at once in the last ${days} without the host struggling${Number.isFinite(c.agents_trouble_min) ? `; it struggled at ${c.agents_trouble_min}` : ''}` };
  }
  if (Number.isFinite(c.helpers_clean_max) && c.helpers_clean_max > 0) {
    const n = Math.min(c.helpers_clean_max, out.agents?.n ?? Infinity);
    out.helpers = { n, why: `the most helpers that have run at once in the last ${days} without the host struggling` };
    out.perTask = { n: Math.max(1, Math.floor(n / 2)), why: 'half the helpers at once, so two tasks can use helpers at the same time' };
  }
  if (Number.isFinite(c.routines_clean_max) && c.routines_clean_max > 0) {
    out.routines = { n: Math.min(c.routines_clean_max, out.agents?.n ?? Infinity), why: `the most that have run at once in the last ${days} without the host struggling` };
  }
  return out;
}
export function limitsHtml(s, sug = {}) {
  const ctl = ({ label, value, min, max, aria, maxWhy }) =>
    `<span class="segs"><button class="seg" name="limit" value="${Math.max(min, value - 1)}" aria-label="One fewer ${aria}"${value <= min ? ' disabled' : ''}>−</button><span class="seg on" aria-label="${esc(aria)}">${esc(label)}</span><button class="seg" name="limit" value="${Math.min(max, value + 1)}" aria-label="One more ${aria}"${value >= max ? ` disabled${maxWhy ? ` title="${esc(maxWhy)}"` : ''}` : ''}>+</button></span>`;
  const sugLine = (x, value, noneWhy) =>
    x ? `<p class="lim-sug${value > x.n ? ' over' : ''}">Suggested up to ${x.n}: ${esc(x.why)}.${value > x.n ? ` It is set to ${value} now, above that.` : ''}</p>` : noneWhy ? `<p class="lim-sug">${esc(noneWhy)}</p>` : '';
  // As settings read: the name with its control beside it, what it does, then how much is in use now.
  const row = ({ action, name, head, value, min, max, aria, why, x, noneWhy, maxWhy, over }) =>
    `<div class="lim${over ? ' over' : ''}"><form class="slotctl limit" method="post" action="${action}"><h3 class="lim-name">${esc(name)}</h3>${ctl({ label: String(value), value, min, max, aria, maxWhy })}</form><p class="lim-why">${esc(why)}</p><p class="lim-now">${head}</p>${over ? `<p class="lim-sug over">${esc(over)}</p>` : ''}${sugLine(x, value, noneWhy)}</div>`;
  // Running more than a limit allows (helpers started before they asked, the owner's own messages
  // going past it): said plainly, so a calm grey line never hides it.
  const overBy = (used, lim, one, many, after) => (used > lim ? `${plural(used - lim, one, many)} over this limit right now. ${after}` : '');
  const hl = s.helperLimit ?? s.limit;
  const hpt = s.helpersPerTask ?? 3;
  return [
    row({ action: '/runs/limit', name: 'Agents at once', head: `<span class="slots-l"><b>${s.used} of ${s.limit}</b> run slots in use</span>`, value: s.limit, min: 1, max: MAX_LIMIT, aria: 'agents at once', over: overBy(s.used, s.limit, 'agent', 'agents', 'New tasks wait until it drops back; your own messages still go at once.'), why: 'Task turns, their helpers and scheduled jobs together. Tasks get whatever helpers and scheduled jobs are not using, and the rest wait in line.', x: sug.agents, noneWhy: 'No suggestion yet: not enough readings of the host.' }),
    row({ action: '/runs/helper-limit', name: 'Helpers at once', head: `<span class="slots-l"><b>${s.helpers} of ${hl}</b> helpers running</span>`, value: hl, min: 1, max: s.limit, aria: 'helpers at once', maxWhy: 'Helpers at once cannot be more than agents at once.', over: overBy(s.helpers, hl, 'helper', 'helpers', 'New helpers wait until it drops back.'), why: 'Helper agents that tasks start to work in parallel, all tasks together. A helper waits for a place before it starts.', x: sug.helpers }),
    row({ action: '/runs/helpers-per-task', name: 'Helpers per task', head: `<span class="slots-l"><b>${s.helpersTopTask ?? 0} of ${hpt}</b> in the busiest task</span>`, value: hpt, min: 1, max: Math.min(10, hl), maxWhy: hl < 10 ? 'Helpers per task cannot be more than helpers at once.' : 'Ten per task is the most.', aria: 'helpers per task', why: 'The most helpers one task can run at once. The agent is set to the same number.', x: sug.perTask }),
    s.routineLimit
      ? row({ action: '/runs/routine-limit', name: 'Scheduled jobs at once', head: `<span class="slots-l"><b>${s.routinesUsed} of ${s.routineLimit}</b> used by routines</span>`, value: s.routineLimit, min: 1, max: s.limit, aria: 'scheduled jobs at once', why: 'Routine runs. Their places are kept for them while one is waiting, so tasks never crowd them out.', x: sug.routines, noneWhy: 'No suggestion yet: not enough readings of scheduled jobs on the host.' })
      : '',
  ].join('');
}

// --- Runs and limits (/runs, opened by the cog on Tasks) ---------------------------------------
// Everything that runs, in one place: what is running right now (tasks, routine runs, helpers,
// one-off runs, chats, other agents), then what used what today or over 7 days, biggest first,
// with the split by account. Nothing spends in the background without showing up here.
export function runsHtml(d, { nowMs = Date.now() } = {}) {
  const liveRow = (o) => `<a class="row run-live" href="${esc(o.href)}"><span class="row-body"><span class="row-title">${esc(noRefs(o.title))}</span><span class="row-meta"><span class="meta-t">${segs(esc(o.kind), o.agent && esc(o.agent), `started ${when(o.started * 1000, nowMs)}`, o.n > 1 && `${o.n} sessions`, o.cost >= 0.005 && `${money(o.cost)} so far`)}</span></span></span><span class="pill rs-running"><i></i>Running</span></a>`;
  const useRow = (o) => `<a class="row" href="${esc(o.href)}"><span class="row-body"><span class="row-title">${esc(noRefs(o.title))}</span><span class="row-meta"><span class="meta-t">${segs(esc(o.kind), o.agent && esc(o.agent), plural(o.runs, 'session', 'sessions'), tokens(o.tokens))}</span></span></span><span class="u-amt">${money(o.cost)}</span></a>`;
  const per = (p, label) => `<a class="seg${d.period === p ? ' on' : ''}" href="/runs?period=${p}" data-period="${p}">${label}</a>`;
  const live = d.live.length ? `<div class="rows">${d.live.map(liveRow).join('')}</div>` : '<p class="empty">Nothing is running right now.</p>';
  const used = d.used.length
    ? `<div class="rows">${d.used.slice(0, 60).map(useRow).join('')}</div>${d.used.length > 60 ? `<p class="sec-links">Showing the top 60 of ${d.used.length}.</p>` : ''}`
    : `<p class="empty">Nothing used anything ${d.period === '7d' ? 'in the last 7 days' : 'today'}.</p>`;
  const stale = d.stale ? `<p class="warn">Usage last read ${when(d.syncedAt, nowMs)}: the agents' host isn't answering just now.</p>` : '';
  const agents = d.agentErrors?.length ? `<p class="warn">Not read: ${esc(d.agentErrors.join(', '))}.</p>` : '';
  const s = d.slots;
  const parts = s
    ? (() => {
        const a = s.allowance;
        const claude = a ? `${a.free} of ${a.total} accounts free${a.pool != null ? `, pool week left ${Math.round(a.pool)}%` : ''}${a.free ? `${a.pool != null ? ' (' : ', '}${a.left}% left on the one in use${a.pool != null ? ')' : ''}` : ''}.` : '';
        const waitRow = (w) => `<div class="row run-wait"><a class="row-body" href="${esc(w.href)}"><span class="row-title">${esc(noRefs(w.title))}</span><span class="row-meta"><span class="meta-t">${segs(`${nth(w.position)} in line`, w.kind === 'routine' && 'Routine run', `${esc(w.priorityLabel)} priority`, w.owner && 'your request', `waiting since ${when(w.since, nowMs)}`, w.cost >= 0.005 && `${money(w.cost)} used so far`, w.allHeld ? `held: ${w.heldBy ? esc(w.heldBy) : 'all work is on hold'}` : w.claudeOut ? 'held: waiting for a free Claude account' : w.routineCap && `held: routines already use ${w.routineCap} slots`)}</span></span></a>${lineMove(w.ref, { position: w.position, count: s.waiting.length }, w.line || (w.kind === "routine" && w.runNow ? w.runNow.replace(/\/run-now$/, "/line") : `/t/${w.ref}/line`))}<form class="slotctl" method="post" action="${esc(w.runNow || `/t/${w.ref}/run-now`)}"><button class="btn secondary" name="go" value="now">Run now</button></form></div>`;
        return { set: `<section class="set-card slots"><h2 class="sec-h">Limits</h2>${limitsHtml(s, suggestedLimits(s, d.host))}</section>${hostUseHtml(s, d.host, nowMs, claude)}`, line: s.waiting.length ? `<section class="set-card slots"><h2 class="sec-h">Waiting for a slot</h2><div class="rows">${s.waiting.map(waitRow).join('')}</div></section>` : '' };
      })()
    : { set: '', line: '' };
  const now = `${parts.line}<section class="set-card"><h2 class="sec-h">Running now</h2>${live}</section>`;
  return `${stale}${agents}<div class="run-cols">${parts.set ? `<div class="run-col">${parts.set}</div>` : ''}<div class="run-col">${now}</div></div>
  <section class="set-card run-used"><div class="u-period"><h2 class="sec-h">Used</h2><nav class="segs" aria-label="Period">${per('today', 'Today')}${per('7d', '7 days')}</nav></div>
  <p class="u-total"><b>${money(d.total.cost)}</b> · ${tokens(d.total.tokens)}${d.accounts.length ? `<span class="u-acct">${accountsLine(d.accounts)}</span>` : ''}</p>
  ${used}<p class="u-note">${USAGE_NOTE}</p></section>`;
}

// A settings page: the limits first, then what is going on. The cog on Tasks opens it.
export const runsPage = (d) => `<div class="widepage runs-page"><div class="crumb"><a href="/">Tasks</a></div><h1 class="headline">Runs and limits</h1><div data-live-list data-runs>${runsHtml(d)}</div></div>`;
// The cog beside Filter on Tasks (on a phone, at the end of the filter row). Admins only, like the page.
export const runsCog = () => `<a class="runs-cog" href="/runs" aria-label="Runs and limits" title="Runs and limits">${I.cog}</a>`;

// A group of runs that belong to no task or routine (one-off runs, Telegram chats, another
// agent's sessions...) or the Ask box: each run with what it used.
export function runGroupPage({ title, runs, nowMs = Date.now() }) {
  const total = runs.reduce((s, r) => s + (r.tree_cost || 0), 0);
  const rows = runs
    .map((r) => {
      const live = r.state === 'running' || (!r.state && r.ended_at == null && nowMs / 1000 - (r.last_active || r.started_at) < 300);
      const link = isSelfAgent(r.agent) ? esc(r.href || `/run/${r.session_id}`) : '';
      const body = `<span class="row-body"><span class="row-title">${esc(noRefs(r.title || 'Untitled run'))}</span><span class="row-meta"><span class="meta-t">${segs(clock((r.started_at || 0) * 1000), tokens(r.tree_tokens || 0))}</span></span></span>${live ? '<span class="pill rs-running"><i></i>Running</span>' : `<span class="u-amt">${money(r.tree_cost)}</span>`}`;
      return link ? `<a class="row" href="${link}">${body}</a>` : `<div class="row">${body}</div>`;
    })
    .join('');
  return `<div class="widepage"><div class="crumb"><a href="/runs">Runs and limits</a></div><h1 class="headline">${esc(title)}</h1>
  <p class="sub">${plural(runs.length, 'run', 'runs')}${runs.length >= 200 ? ' (newest 200)' : ''} · ${money(total)} in all</p>
  ${rows ? `<div class="rows">${rows}</div>` : '<p class="empty">No runs.</p>'}<p class="u-note">${USAGE_NOTE}</p></div>`;
}

export function duration(ms) {
  const m = Math.round((ms || 0) / 60000);
  if (m < 1) return 'under a minute';
  if (m < 60) return `${m} min`;
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

// Who a card waits for when it isn't the person looking (people.js waitsFor), so one on another person's list never reads
// as theirs. Set by the server, which knows who is looking.
let othersName = () => '';
export const setWaitsFor = (fn) => (othersName = fn);
const taskPill = (t) => {
  const who = othersName(t);
  return who ? `<span class="pill s-waiting"><i></i>Waiting for ${esc(who)}</span>` : pill(t.at_work ? 'working' : t.status);
};
export const pill = (status) => `<span class="pill s-${esc(status)}"><i></i>${esc(STATUS_LABELS[status] || status)}</span>`;

const I = {
  cog: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/></svg>',
  phone: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6.6 3.5h2.6l1.4 4-2 1.4a11 11 0 0 0 6.5 6.5l1.4-2 4 1.4v2.6a2 2 0 0 1-2 2A16.6 16.6 0 0 1 4.6 5.5a2 2 0 0 1 2-2z"/></svg>',
  target: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="4"/><circle cx="12" cy="12" r="0.6"/></svg>',
  inbox: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 13h5l1.5 3h5L16 13h5M5.5 5h13L21 13v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-5z"/></svg>',
  routines: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M20 11a8 8 0 0 0-14.3-4.9L4 8M4 4v4h4M4 13a8 8 0 0 0 14.3 4.9L20 16m0 4v-4h-4"/></svg>',
  gauge: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 18a8 8 0 1 1 16 0M12 18l4-6"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>',
  back: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M19 12H5m6-6-6 6 6 6"/></svg>',
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 12 20 4l-5 16-3.5-6.5z"/></svg>',
  chevron: '<svg class="chev" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  up: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 15 6-6 6 6"/></svg>',
  down: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>',
  alert: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7.5v5.5m0 3.2v.3"/></svg>',
  check: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>',
  copy: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="8.5" y="8.5" width="11" height="11" rx="2"/><path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2"/></svg>',
  cross: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m7 7 10 10M17 7 7 17"/></svg>',
  spark: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.5 13.8 9l5.7 1.8-5.7 1.9L12 18.5l-1.8-5.8L4.5 10.8 10.2 9zM18.5 15.5l.8 2.2 2.2.8-2.2.8-.8 2.2-.8-2.2-2.2-.8 2.2-.8z"/></svg>',
  arrow: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12h13m-5-5 5 5-5 5"/></svg>',
  flow: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="5" rx="1.5"/><rect x="13.5" y="15.5" width="7" height="5" rx="1.5"/><path d="M7 8.5V12a2.5 2.5 0 0 0 2.5 2.5H17v1"/><path d="M10.5 6h6A2.5 2.5 0 0 1 19 8.5V11"/></svg>',
  external: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>',
  clock: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/></svg>',
  user: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="8.5" r="3.75"/><path d="M4.75 19.5a7.25 7.25 0 0 1 14.5 0"/></svg>',
  sun: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4 6 18M18 6l1.4-1.4"/></svg>',
  play: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l11-6.5z" fill="currentColor"/></svg>',
  music: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 18V6l11-2v12M9 18a3 3 0 1 1-6 0 3 3 0 0 1 6 0zm11-2a3 3 0 1 1-6 0 3 3 0 0 1 6 0z"/></svg>',
  help: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M9.6 9.3a2.5 2.5 0 0 1 4.8.9c0 1.7-2.4 2.1-2.4 3.6M12 17h.01"/></svg>',
  mic: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21"/></svg>',
  clip: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m20 11.5-8.2 8.2a5 5 0 0 1-7.1-7.1l8.5-8.5a3.3 3.3 0 0 1 4.7 4.7l-8.4 8.4a1.7 1.7 0 0 1-2.4-2.4l7.7-7.7"/></svg>',
  files: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="3"/><circle cx="9" cy="9.5" r="1.8"/><path d="m4 17 5-5 4 4 3-3 4 4"/></svg>',
  done: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="m8.5 12.3 2.4 2.4 4.6-5"/></svg>',
  chat: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 5.5h15a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H10l-4.5 3.5v-3.5h-1a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z"/><path d="M8 10h8M8 13h5"/></svg>',
  usage: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20V10m5.5 10V4M15 20v-7m5.5 7V8"/></svg>',
  overview: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.5"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.5"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.5"/></svg>',
  filter: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M7 12h10M10 17h4"/></svg>',
  panel: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="4.5" width="17" height="15" rx="2.5"/><path d="M9.5 4.5v15"/></svg>',
  hold: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/><path d="M10 8.8v6.4M14 8.8v6.4"/></svg>',
};
export const icon = (name) => I[name] || '';

const mono = (key) => workspaceIcon(key);
const count = (n, key = '') => `<span class="count" data-count="${esc(key)}"${n ? '' : ' hidden'}>${n || 0}</span>`;

// --- Tags ----------------------------------------------------------------------
// A filter is a set of tags (all must match), kept in the URL: /?tags=stand-central,seo.
export const tagQuery = (slugs) => (slugs?.length ? `?tags=${slugs.map(encodeURIComponent).join(',')}` : '');
const toggled = (slugs, slug) => (slugs.includes(slug) ? slugs.filter((s) => s !== slug) : [...slugs, slug]);
const withQuery = (base, slugs) => `${base}${tagQuery(slugs)}`;

// Small, quiet pills; the kind shows only as a soft tint. A project shows as a pill too
// (it opens the project).
const wsKey = (t) => t.key || t.brand_key || t.name;
const brandPill = (t, link) => {
  const inner = `${workspaceIcon(wsKey(t), { size: 'xs' })}<span>${esc(t.name)}</span>`;
  const style = ` style="--ws:${workspaceColour(wsKey(t))}"`;
  return link ? `<a class="tag k-brand"${style} href="/${tagQuery([t.slug])}">${inner}</a>` : `<span class="tag k-brand"${style}>${inner}</span>`;
};
// A task's pills where its lead can change them: the project opens the list to move it, + Tag its tags.
const changeablePills = (t) => {
  const [p] = pillsOf(t).filter((x) => x.kind === 'project');
  const pick = (step, cls, inner, label) => `<button type="button" class="tag ${cls}" data-pick="task:${esc(t.ref)}" data-step="${step}" aria-haspopup="menu"${label ? ` aria-label="${esc(label)}"` : ''}>${inner}</button>`;
  return `${tagPills(pillsOf(t).filter((x) => x.kind !== 'project'), { link: true })}${p ? tagPill(p, { link: true }) : pick('move', 'mi-tag', `${PLUS_ICON}Project`, 'Put it in a project')}${pick('tags', 'mi-tag', `${PLUS_ICON}Tag`, 'Change its tags')}`;
};
const PLUS_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
export const tagPill = (t, { link = false } = {}) =>
  t.kind === 'brand'
    ? brandPill(t, link)
    : t.kind === 'project'
    ? link ? `<a class="tag k-ref" href="/projects/${esc(t.slug)}">${esc(t.name)}</a>` : `<span class="tag k-ref">${esc(t.name)}</span>`
    : link ? `<a class="tag k-${esc(t.kind)}" href="/${tagQuery([t.slug])}">${esc(t.name)}</a>` : `<span class="tag k-${esc(t.kind)}">${esc(t.name)}</span>`;
// A task's or routine's pills: its tags, then its project (not its brand's catch-all Other).
export const pillsOf = (t) => [...(t.tags || []), ...(t.project && t.project.name !== 'Other' ? [{ ...t.project, kind: 'project' }] : [])];
// Compact (max set): the home brand first, then types of work, references and other brands,
// so what the work is shows before the overflow.
const RANK = { work: 0, ref: 1, project: 1, brand: 2 };
// hide: slugs not to repeat (the filter in force already says them).
// glue: "+N" is kept with the last tag shown, so a wrapping row never leaves it alone.
export function tagPills(tags, { max = 0, link = false, skip = null, hide = [], glue = false } = {}) {
  let list = (tags || []).filter((t) => t.slug !== skip && !hide.includes(t.slug));
  if (max && list.length > 1) {
    const head = !skip && list[0].kind === 'brand' ? [list[0]] : [];
    list = [...head, ...list.slice(head.length).sort((a, b) => RANK[a.kind] - RANK[b.kind])];
  }
  if (!list.length) return '';
  const shown = max ? list.slice(0, max) : list;
  const more = list.length - shown.length;
  const pills = shown.map((t) => tagPill(t, { link }));
  const moreTag = more ? `<span class="tag more" title="${esc(list.slice(max).map((t) => t.name).join(', '))}">+${more}</span>` : '';
  if (glue && moreTag) return `<span class="tags">${pills.slice(0, -1).join('')}<span class="tag-glue">${pills.at(-1)}${moreTag}</span></span>`;
  return `<span class="tags">${pills.join('')}${moreTag}</span>`;
}

// Lists show only which workspace a task is in, as its small tile (the name on hover), not a
// row of text tags: the tags themselves sit on the task page. A filtered list doesn't repeat the
// workspace it is filtered to, and a list grouped by workspace passes skip.
export function wsMarks(tags, { hide = [], skip = null } = {}) {
  const list = (tags || []).filter((t) => t.kind === 'brand' && t.slug !== skip && !hide.includes(t.slug));
  if (!list.length) return '';
  return `<span class="ws-marks" title="${esc(list.map((t) => t.name).join(', '))}">${list.map((t) => workspaceIcon(wsKey(t), { size: 'xs' })).join('')}</span>`;
}

// The menu lists workspaces only. Types of work stay on the tasks and are filtered from the lists
// (filterLink, a tag on a task, a /?tags= link), so the menu never fills up with them.
const menuTags = (all, active) => all.filter((t) => active.includes(t.slug) || t.kind === 'brand');
// Every tag to filter by, as its own page. On a computer it sits by the list; on a phone it ends the
// workspace row. base: the list it filters. Left out when there is only workspaces to pick (tags: the
// ones this person sees; a member sees no types of work).
const filterHref = (base, slugs) => `/tags${tagQuery(slugs)}${slugs.length ? '&' : '?'}from=${encodeURIComponent(base)}`;
// tags: the tags themselves, or just whether any is in use (true / false) where a list asks.
const canFilter = (tags) => (typeof tags === 'boolean' ? tags : tags.some((t) => t.kind !== 'brand' && t.tasks + t.routines > 0));
export const filterLink = (tags, active = [], base = '/') => (canFilter(tags) ? `<a class="filter-link" href="${filterHref(base, active.map((t) => t.slug))}">${I.filter}<span>Filter</span></a>` : '');

const swatch = (t) => (t.kind === 'brand' ? mono(t.brand_key || t.name) : `<i class="sw k-${esc(t.kind)}" aria-hidden="true"></i>`);
const xMark = '<span class="x" aria-hidden="true">×</span>';

function sideTags(nav, filter, page = '', project = '') {
  const active = filter.active.map((t) => t.slug);
  // A member can't open a workspace's page (admins only), so for them a workspace filters the list like any tag.
  const member = nav.role === 'member';
  const list = menuTags(nav.tags, active).filter((t) => t.kind === 'brand');
  if (!list.length) return '';
  const item = (t) => {
    // A workspace opens its own page; its tasks are the Tasks tab there.
    if (!member) {
      const projects = nav.side?.projects.get(t.brand_id) || [];
      const here = page === `ws:${t.slug}`;
      const link = `<a href="/w/${esc(t.slug)}" class="nav-item tag-item ws-item${here && !project ? ' on' : ''}">${swatch(t)}<span class="nav-label">${esc(t.name)}</span>${count(nav.counts.byTag?.[t.slug], t.slug)}</a>`;
      return sideWorkspace(t, link, { projects, open: here || nav.side?.open.has(t.brand_id) || projects.some((p) => p.slug === project), page: project ? `project:${project}` : '', change: !!nav.side?.change });
    }
    const on = active.includes(t.slug);
    const link = `<a href="${withQuery(filter.base, toggled(active, t.slug))}" class="nav-item tag-item${on ? ' on' : ''}"${on ? ` title="Remove the ${esc(t.name)} filter"` : ''}>${swatch(t)}<span class="nav-label">${esc(t.name)}</span>${count(nav.counts.byTag?.[t.slug], t.slug)}${on ? xMark : ''}</a>`;
    return link;
  };
  const group = member ? '' : `<div class="mi-row"><a href="/w/group" class="nav-item tag-item ws-item${page === 'ws:group' ? ' on' : ''}">${workspaceIcon(WS_GROUP_KEY)}<span class="nav-label">Group</span></a></div>`;
  const change = !!nav.side?.change;
  return `<div class="side-h${change ? ' mi-h' : ''}">${KIND_LABELS.brand}${change ? addButton('workspace', 'New workspace') : ''}</div><nav class="side-nav side-ws" aria-label="Workspaces and projects">${group}<div class="side-nav"${change ? ' data-order="workspace"' : ''}>${list.map(item).join('')}</div></nav>`;
}

// The phone's row over a list: the workspaces, and any other tag only while it is filtering, so the
// filter in force is always in view and one tap takes it off.
function chipRow(nav, filter) {
  const active = filter.active.map((t) => t.slug);
  const shown = menuTags(nav.tags, active);
  const chip = (t) => {
    const on = active.includes(t.slug);
    return `<a href="${withQuery(filter.base, toggled(active, t.slug))}" class="chip k-${esc(t.kind)}${on ? ' on' : ''}"${on ? ` aria-label="Remove the ${esc(t.name)} filter"` : ''}>${t.kind === 'brand' ? workspaceIcon(t.brand_key || t.name, { size: 'sm' }) : `<i class="sw k-${esc(t.kind)}" aria-hidden="true"></i>`}${esc(t.name)}${count(nav.counts.byTag?.[t.slug], t.slug)}${on ? xMark : ''}</a>`;
  };
  const ordered = [...shown.filter((t) => active.includes(t.slug)), ...shown.filter((t) => !active.includes(t.slug))];
  const more = canFilter(nav.tags) ? `<a href="${filterHref(filter.base, active)}" class="chip more">${I.filter}Filter</a>` : '';
  const cog = filter.base === '/' && nav.role !== 'member' ? runsCog() : '';
  // Nothing to pick: no lone All. An admin's phone still gets its way to the limits, by name as it stands alone.
  if (!shown.length && !more) return cog && `<div class="chips"><div class="chips-in"><a href="/runs" class="chip more">${I.cog}Runs and limits</a></div></div>`;
  return `<nav class="chips" aria-label="Filter by tag"><div class="chips-in"><a href="${filter.base}" class="chip${active.length ? '' : ' on'}">All</a>${ordered.map(chip).join('')}${more}</div>${cog}</nav>`;
}

// Desktop: the filter in force, above the list, each tag with an x, and Clear.
export function filterBar(active, base = '/') {
  if (!active?.length) return '';
  const slugs = active.map((t) => t.slug);
  return `<div class="filters"><span>Showing</span>${active.map((t) => `<a class="chip on" href="${withQuery(base, toggled(slugs, t.slug))}" aria-label="Remove the ${esc(t.name)} filter">${esc(t.name)}${xMark}</a>`).join('')}<a class="clear" href="${base}">Clear</a></div>`;
}

// Every tag, behind Filter: tap one to add it to the filter.
export function tagsPage({ tags, active, base }) {
  const slugs = active.map((t) => t.slug);
  const groups = ['brand', 'work', 'ref'].map((kind) => {
    const list = tags.filter((t) => t.kind === kind && (kind === 'brand' || t.tasks + t.routines > 0 || slugs.includes(t.slug)));
    if (!list.length) return '';
    return `<section class="sec"><h2 class="sec-h">${KIND_LABELS[kind]}</h2><div class="tag-cloud">${list
      .map((t) => `${t.kind === 'work' ? `<span class="mi-chip" data-m="tag:${t.id}">` : ''}<a href="${withQuery(base, toggled(slugs, t.slug))}" class="chip k-${esc(t.kind)}${slugs.includes(t.slug) ? ' on' : ''}">${t.kind === 'brand' ? workspaceIcon(t.brand_key || t.name, { size: 'sm' }) : `<i class="sw k-${esc(t.kind)}" aria-hidden="true"></i>`}${esc(t.name)}<span class="n">${t.open_tasks || 0}</span>${slugs.includes(t.slug) ? xMark : ''}</a>${t.kind === 'work' ? `${moreButton(`tag:${t.id}`, t.name)}</span>` : ''}`)
      .join('')}</div></section>`;
  });
  return `<div class="widepage tags-page"><div class="crumb"><a href="${withQuery(base, slugs)}">${base === '/routines' ? 'Routines' : base.startsWith('/processes') ? 'Processes' : base === '/search' ? 'Search' : 'Tasks'}</a></div><h1 class="headline">Filter by tag</h1><p class="set-note tags-note">Tap one to add it. The number is its open tasks.</p>${groups.join('')}</div>`;
}

// --- Model usage left (the small indicator above Account) ---------------------------------
// u: the sanitised reading from src/usage.js. Reset times in UK time: "17:50" today,
// "tomorrow 09:00", otherwise "Mon 27 Oct 20:00".
export function resetText(iso, nowMs = Date.now()) {
  if (!iso) return '';
  // To the nearest minute: limits reset on the hour, reported as e.g. 19:59:59.
  const ms = Math.round(Date.parse(iso) / 60_000) * 60_000;
  const t = localeTime(ms, 'en-GB', { timeZone: appClock.zone, hour: '2-digit', minute: '2-digit' });
  const day = dayLabel(ms, nowMs);
  if (day === 'Today') return t;
  if (day === 'Tomorrow') return `tomorrow ${t}`;
  return `${localeDate(ms, 'en-GB', { timeZone: appClock.zone, weekday: 'short', day: 'numeric', month: 'short' }).replace(',', '')} ${t}`;
}
// "claude-opus-5-5" -> "Opus 5.5", "gpt-6-astra" -> "GPT-6 Astra".
export function usageModelName(m) {
  const s = String(m || '');
  const c = s.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/i);
  if (c) return `${c[1][0].toUpperCase()}${c[1].slice(1)} ${c[2]}${c[3] ? `.${c[3]}` : ''}`;
  const g = s.match(/^gpt-([\d.]+)(?:-(.+))?$/i);
  const cap = (w) => (w ? w[0].toUpperCase() + w.slice(1) : '');
  if (g) return [`GPT-${g[1]}`, ...(g[2] || '').split('-').filter(Boolean).map(cap)].join(' ');
  return s;
}
// The popover's Resets column: a week resets within seven days, so the weekday is enough.
export function resetShort(iso, nowMs = Date.now()) {
  if (!iso) return '';
  const ms = Math.round(Date.parse(iso) / 60_000) * 60_000;
  if (ms - nowMs > 6.5 * 86_400_000 || ms < nowMs - 86_400_000) return resetText(iso, nowMs);
  const t = localeTime(ms, 'en-GB', { timeZone: appClock.zone, hour: '2-digit', minute: '2-digit' });
  if (dayLabel(ms, nowMs) === 'Today') return `today ${t}`;
  return `${localeDate(ms, 'en-GB', { timeZone: appClock.zone, weekday: 'short' })} ${t}`;
}
const pctLeft = (n) => `${Math.round(n)}%`;
const lvl = (n) => (n == null ? '' : n <= 10 ? ' lvl-low' : n <= 25 ? ' lvl-mid' : '');
// A reset time never splits inside its day or its time; a dated one ('Mon 16 Nov 14:00') may go
// onto two lines between the date and the time, so on a phone it doesn't squeeze the account names.
const nb = (t) => {
  const w = esc(t).split(' ');
  return w.length > 2 ? `${w.slice(0, -1).join('&nbsp;')} ${w[w.length - 1]}` : w.join('&nbsp;');
};
// The nav shows the Claude pool's week left: all Claude accounts together (showing only
// the account the next reply uses read 52% while the pool had 30%). With one account (or an older
// host) it shows that account's week (and the 5-hour session for an account that still has one;
// Claude no longer has one). The popover opens with the same pool figure, then lists
// every account, the next reply's first, then the order they are used in (Claude: soonest weekly
// reset first), each with its week left and when its week resets in UK time.
// The usage left the sidebar figure shows, as a whole percent (the Claude pool's week on
// Claude, else the account's tightest limit); null when there is no reading. The browser tab
// title carries the same number.
export function usageLeft(u) {
  if (!u?.account) return null;
  const b = (u.provider === 'anthropic' ? u.pool || null : null) || u.binding;
  return b ? Math.round(b.remaining) : null;
}

// The browser tab title's front: "(2) 38% · " = 2 tasks need the owner, 38% usage left.
export const tabPrefix = (needs, left) => `${needs ? `(${needs}) ` : ''}${left != null ? `${left}% · ` : ''}`;

export function usageBadge(u, nowMs = Date.now()) {
  if (!u?.account) return '<details class="usage" data-usage hidden></details>';
  // On a non-Claude fallback the nav shows what is actually running; the pool is the Claude pool.
  const pool = u.provider === "anthropic" ? u.pool || null : null;
  const b = pool || u.binding;
  const level = !b ? 'unknown' : b.remaining <= 10 ? 'low' : b.remaining <= 25 ? 'mid' : 'ok';
  const who = esc(names.assistant);
  const fig = (w, long, short) => `<span class="usage-f"><span class="usage-n${lvl(w?.remaining)}">${w ? pctLeft(w.remaining) : '–'}</span><span class="usage-k"><span class="k-long">${long}</span><span class="k-short">${short}</span></span></span>`;
  const poolOf = pool ? (pool.read === pool.total ? `all ${pool.total} Claude accounts` : `${pool.read} of ${pool.total} Claude accounts (the others not readable right now)`) : '';
  const oneAcct = `${u.account}: ${u.session ? `session ${pctLeft(u.session.remaining)} left, ` : ''}week ${u.week ? `${pctLeft(u.week.remaining)} left` : 'not read'}`;
  const title = pool
    ? `Pool week left: ${pctLeft(pool.remaining)} across ${poolOf}. Next reply on ${oneAcct}`
    : b
      ? oneAcct
      : `${u.account}: usage not readable right now`;
  // A week-only account (Claude, Codex) shows just the week; an unreadable session shows a dash.
  // With a pool there is no session figure: the pool is week-only (Claude).
  const weekOnly = !!pool || (!u.session && (!!u.week || u.provider === 'anthropic'));
  const summary = pool
    ? `${fig(pool, 'Claude left this week', 'Claude left')}`
    : `${weekOnly ? '' : `${fig(u.session, 'session', '5h')}<span class="usage-sep">·</span>`}${fig(u.week, 'week', weekOnly ? 'wk left' : 'wk')}<span class="usage-l">left</span>`;
  // Older host answers carry only the account in use: show that one row.
  const accounts = u.accounts?.length ? u.accounts : [{ account: u.account, next: true, session: u.session, week: u.week, hasWindows: u.windows.length > 0, claude: u.provider === 'anthropic' }];
  const cell = (w) => `<span class="ua-n${lvl(w?.remaining)}">${w ? pctLeft(w.remaining) : '–'}</span>`;
  const hasSession = accounts.some((a) => a.session);
  const resets = (a) => {
    const at = a.weekResetsAt || a.week?.resetsAt;
    return `<span class="ua-r">${at ? `<time datetime="${esc(at)}">${nb(resetShort(at, nowMs))}</time>` : '–'}</span>`;
  };
  const rows = accounts
    .map((a) => {
      const out = !!a.state && !a.next;
      const notes = [];
      if (a.next) {
        const r = a.session?.resetsAt ? `; session resets ${nb(resetText(a.session.resetsAt, nowMs))}` : '';
        notes.push(`In use for ${who}&#39;s next reply${r}.`);
      } else if (a.state) {
        // At its limit until its week resets: the Resets column already says when, once is enough.
        const atReset = a.until && (a.weekResetsAt || a.week?.resetsAt) && Math.abs(Date.parse(a.until) - Date.parse(a.weekResetsAt || a.week.resetsAt)) < 5 * 60_000;
        notes.push(`${a.state === 'limit reached' ? 'At its limit' : esc(a.state[0].toUpperCase() + a.state.slice(1))}${a.until && !atReset ? ` until ${nb(resetText(a.until, nowMs))}` : ''}.`);
      }
      else if (!a.hasWindows) notes.push('Not readable right now.');
      return `<li class="ua${a.next ? ' next' : out ? ' out' : ''}"><span class="ua-a">${acctName(a.account)}</span>${hasSession ? cell(a.session) : ''}${cell(a.week)}${resets(a)}${notes.length ? `<span class="ua-note">${notes.join(' ')}</span>` : ''}</li>`;
    })
    .join('');
  const foot = [];
  if (pool) foot.push('Each account&#39;s week resets at its own time, back to 100%. The one whose week resets soonest is used first.');
  if (u.note) foot.push(`${esc(u.note)}${u.retryAt ? `; next read ${esc(resetText(u.retryAt, nowMs))}` : ''}.`);
  if (u.asOf) foot.push(`Updated ${esc(resetText(u.asOf, nowMs))}.`);
  foot.push('<a class="usage-more" href="/usage">Open usage analytics</a>');
  return `<details class="usage u-${level}" data-usage><summary${weekOnly ? ' class="one"' : ''} title="${esc(title)}" aria-label="${esc(title)}">${summary}</summary><div class="usage-pop" popover="manual" role="group" aria-label="Model usage">${pool ? `<p class="usage-pool">Pool week left: <b${lvl(pool.remaining) ? ` class="${lvl(pool.remaining).trim()}"` : ''}>${pctLeft(pool.remaining)}</b> across ${esc(poolOf)}</p>` : ''}<p class="usage-h">${who}${pool ? '&#39;s next reply uses' : ' is on'} <b>${acctName(u.account)}</b>${u.fallback && u.model ? ` (fallback model ${esc(usageModelName(u.model))})` : ''}</p><ul class="usage-t${hasSession ? ' has-session' : ''}"><li class="ua ua-h" aria-hidden="true"><span class="ua-a">Account</span>${hasSession ? '<span class="ua-n">Session</span>' : ''}<span class="ua-n">${hasSession ? 'Week' : 'Left'}</span><span class="ua-r">Week&nbsp;resets</span></li>${rows}</ul>${foot.map((n) => `<p class="usage-note">${n}</p>`).join('')}</div></details>`;
}

// --- Hold all work ---------------------------------------------------
// The sidebar switch (on a phone: an item in the account menu, and a strip while it is on), and the
// one dialog that asks first. hold = tasks.holdState() + suggest (the next Claude reset, ms or null).
const ukPicker = (ms) => {
  const p = ukParts(ms);
  const two = (n) => String(n).padStart(2, '0');
  return `${p.year}-${two(p.month)}-${two(p.day)}T${two(p.hour)}:${two(p.minute)}`;
};
const holdUntilText = (h, nowMs) => (h?.until ? `until ${ukWhen(Date.parse(h.until), nowMs)}` : '');
export function holdSwitch(h, nowMs = Date.now()) {
  if (!h) return '';
  const on = !!h.on;
  return `<button type="button" class="nav-item hold-btn${on ? ' is-on' : ''}" data-hold-open data-hold-part="side" aria-haspopup="dialog" title="${on ? `All work is on hold${h.until ? ` ${esc(holdUntilText(h, nowMs))}` : ''}. Turn it off` : 'Hold all work'}">${I.hold}<span class="nav-label">${on ? `<span class="hold-l">All work on hold</span>${h.until ? `<span class="hold-u">${esc(holdUntilText(h, nowMs))}</span>` : ''}` : 'Hold all work'}</span></button>`;
}
export function holdMenuItem(h) {
  if (!h) return '';
  return `<div class="menu-sep" data-hold-part="menu"><button type="button" data-hold-open>${h.on ? 'Turn off the hold' : 'Hold all work'}</button></div>`;
}
// The strip above an admin's pages while the quick setup after a new install isn't finished, and,
// first, while the agent has no AI account to work with (aiready.js): until one is connected nothing
// can run, so it stays until then, whatever the setup's state.
export function setupStrip(s, active = '') {
  if (!s) return '';
  // One line, the whole of it the link to Admin settings > AI accounts.
  const ai = s.ai && active !== 'admin' ? `<a class="setup-strip is-ai" role="status" href="/admin/ai-accounts${s.aiFor && s.aiFor.key !== 'main' ? `?agent=${esc(s.aiFor.key)}` : ''}"><span>Connect an AI account so ${esc(s.aiFor?.name || names.assistant)} can start work</span><span class="go" aria-hidden="true">›</span></a>` : '';
  if (s.steps === false) return ai;
  return `${ai}<div class="setup-strip" role="status"><span>Setup isn't finished yet, ${s.left === 1 ? 'one step' : `${s.left} steps`} to go.</span><a class="btn link" href="/setup">Carry on</a><form method="post" action="/setup/done"><button class="btn link">Hide</button></form></div>`;
}

export function holdStrip(h, nowMs = Date.now()) {
  if (!h?.on) return '<div class="hold-strip" data-hold-part="strip" hidden></div>';
  return `<div class="hold-strip" data-hold-part="strip" role="status">${I.hold}<span>All work on hold${h.until ? ` ${esc(holdUntilText(h, nowMs))}` : ''}</span><button type="button" data-hold-open>Turn off</button></div>`;
}
export function holdDialog(h, nowMs = Date.now()) {
  if (!h) return '';
  if (h.on) {
    return `<dialog class="hold-dlg" data-hold-dlg data-hold-part="dlg" aria-labelledby="hold-h"><form method="post" action="/hold"><h2 id="hold-h">Turn off the hold?</h2><p>The work it stopped carries on and routines run again.</p><p class="hold-err" hidden></p><div class="hold-acts"><button type="button" class="btn secondary" data-hold-close>Cancel</button><button class="btn primary" name="hold" value="off" autofocus>Turn off</button></div></form></dialog>`;
  }
  const s = Number.isFinite(h.suggest) ? h.suggest : null;
  const suggest = s ? `<button type="button" class="hold-sug" data-hold-suggest="${ukPicker(s)}">Next Claude reset, ${esc(ukWhen(s, nowMs))}</button>` : '';
  return `<dialog class="hold-dlg" data-hold-dlg data-hold-part="dlg" aria-labelledby="hold-h"><form method="post" action="/hold"><h2 id="hold-h">Hold all work?</h2><p>Everything running stops now, and nothing starts by itself until you turn this off. You can still resume any held task yourself.</p><label class="hold-until"><span>Until <i>(optional)</i></span><input type="datetime-local" name="until" min="${ukPicker(nowMs)}" aria-label="Hold until (${esc(appClock.label)} time, optional)"></label>${suggest}<p class="hold-err" hidden></p><div class="hold-acts"><button type="button" class="btn secondary" data-hold-close autofocus>Cancel</button><button class="btn primary" name="hold" value="on">Hold all work</button></div></form></dialog>`;
}
export const holdParts = (h, nowMs = Date.now()) => ({ side: holdSwitch(h, nowMs), menu: holdMenuItem(h), strip: holdStrip(h, nowMs), dlg: holdDialog(h, nowMs) });

// Help & feedback: just above Account in the sidebar, to what they sent and the answers (src/helpviews.js).
const helpDot = (h) => (h?.unread ? '<i class="help-dot" aria-label="New answer"></i>' : '');
const helpButton = (h, on) => `<a class="help-btn${on ? ' on' : ''}" href="/feedback"${on ? ' aria-current="page"' : ''} aria-label="Help and feedback" title="What you've sent, and the answers">${I.help}<span class="help-label">Help &amp; feedback</span>${helpDot(h)}</a>`;
// Sending something new is the slim Feedback tab on the right edge of every page, at every size (public/help.js opens
// the panel). Someone whose feedback becomes a task here has feedback-tab.js's own, the same to look at, in that place.
const helpTab = (nav) => (nav.help && !nav.feedback ? `<button type="button" class="help-tab" data-help-open aria-haspopup="dialog" aria-label="Send feedback"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg><span>Feedback</span>${helpDot(nav.help)}</button>` : '');
// At the top of every page and on the pages before signing in: the install's own logo when it has one
// (branding.js), else TechTeamUp's.
const barLogo = () => brandLogo() || '<img class="mark" src="/static/brand/ttu-icon.svg" alt="" width="30" height="30"><span class="word">TechTeamUp</span>';
export const doorLogo = () => brandLogo({ alt: 'Company logo', height: 72 }) || '<img class="login-logo only-light" src="/static/brand/ttu-logo-reversed.svg" alt="TechTeamUp" width="200">\n  <img class="login-logo only-dark" src="/static/brand/ttu-logo-dark.svg" alt="TechTeamUp" width="200">';
// The account menu: My settings, Admin settings, Errors, the phone's Hold all work, Log out.
// Nothing about looks: the app is dark unless another choice is saved
// in My settings > Appearance (THEMES below, applied before first paint by themeBoot).
// role: an admin also gets Admin settings; a member has no account-wide settings.
// runs: an admin who isn't a company owner. Everywhere but the settings they are a member, and still need the way there.
// help: Help & feedback as the first item (phones; the sidebar has its own button above Account).
// The phone app only (nativeapp.js): back to the app's server chooser. Hidden until the app's glue
// (public/app-native.js) finds the app can do it.
const CHANGE_SERVER_MENU = '<button type="button" class="menu-link" data-change-server hidden>Change server</button>';
// Which server this is, above the sign-in form (the app has no address bar to show it).
const CHANGE_SERVER_LOGIN = '<p class="login-at" data-change-server hidden><span data-server-host></span><button type="button" class="link-btn" aria-label="Change server">Change</button></p>';
const accountMenu = (signedIn, errors = false, hold = null, role = 'admin', help = false, on = false, runs = false) => {
  const items = `${help ? `<a href="/feedback" class="menu-link menu-help">${I.help}Help &amp; feedback${helpDot(help)}</a>` : ''}${signedIn ? `<a href="/settings" class="menu-link">My settings</a>${role !== 'member' || runs ? '<a href="/admin" class="menu-link">Admin settings</a>' : ''}${role === 'member' ? '<a href="/connections" class="menu-link">Connections</a>' : ''}${viewer()?.knows ? '<a href="/knows" class="menu-link">What the company knows</a>' : ''}` : ''}${signedIn ? '<a href="/archive" class="menu-link">Archived and deleted</a>' : ''}${errors ? '<a href="/errors" class="menu-link">Errors</a>' : ''}${hold ? holdMenuItem(hold) : ''}${signedIn && inApp() ? CHANGE_SERVER_MENU : ''}${signedIn ? '<form method="post" action="/logout" class="menu-sep"><button>Log out</button></form>' : ''}`;
  if (!items) return '';
  const label = signedIn ? 'Account' : 'Menu';
  return `<details class="account-menu${on ? ' on' : ''}"><summary aria-label="${label}">${I.user}<span class="account-label">${label}</span>${helpDot(help)}</summary><div class="menu" popover="manual" role="group" aria-label="${label}">${items}</div></details>`;
};
// Light or dark, kept on each device (localStorage 'theme'); 'system' = match the device. Dark until someone chooses:
// every page is sent with data-theme="dark", which themeBoot changes or takes off.
export const THEMES = [['dark', 'Dark'], ['light', 'Light'], ['system', 'Match my device']];

// Sets the saved theme before first paint, so the page never flashes the wrong one. The page's one
// inline script: it carries this response's nonce (csp.js), the only way an inline script runs.
export const themeBoot = () => `<script${nonceAttr()}>try{var t=localStorage.getItem('theme');if(t==='light')document.documentElement.dataset.theme=t;else if(t==='system')delete document.documentElement.dataset.theme;if(localStorage.getItem('side')==='hidden')document.documentElement.dataset.side='hidden';var r=document.documentElement.style,sw=+localStorage.getItem('sideW'),lw=+localStorage.getItem('listW');if(sw)r.setProperty('--side-w',Math.min(360,Math.max(200,sw))+'px');if(lw)r.setProperty('--list-w',Math.max(320,Math.min(lw,innerWidth-(sw||248)-480))+'px');var ch=+localStorage.getItem('copyH');if(ch)r.setProperty('--copy-h',Math.min(4000,Math.max(60,ch))+'px')}catch(e){}</script>`;

// On the pages that show only once nobody is signed in: this person's other tabs, and Back, then come here instead of
// showing their last page (public/mine.js). Not when Back brought this page itself up, which says nothing about now.
// Once somebody signs in, in any tab, this one goes on to the app too.
const signedOut = () => `<script${nonceAttr()}>try{if(performance.getEntriesByType('navigation')[0].type!=='back_forward')localStorage.setItem('here','nobody');addEventListener('storage',function(e){if(e.key==='here'&&e.newValue&&e.newValue!=='nobody')location.replace('/login'+location.search)})}catch(e){}</script>`;

// A page drawn for somebody who has since given way to another person on this device is never on the screen, not even
// while the page loads (public/mine.js says what happens then).
const notTheirs = () => `<script${nonceAttr()}>try{var d=document.documentElement,h=localStorage.getItem('here');if(h&&d.dataset.me&&h!==d.dataset.me&&('kept' in d.dataset||performance.getEntriesByType('navigation')[0].type==='back_forward'))d.style.visibility='hidden'}catch(e){}</script>`;

// Page frame. Desktop: sidebar | list | open task (or sidebar | wide page).
// Phone: top bar (+ brand chips on list pages), then one column.
// filter: { active: [tags], base: the page the tag links filter ('/' or '/routines') }.
// The main areas, in sidebar order. ONE list feeds the desktop sidebar and the phone's area menu, so
// a new area can never reach one and not the other (Chats once went into the sidebar only, and a
// phone had no way to open it). Members see Tasks and, unless they are from outside, an Overview of their workspaces.
export const mainAreas = (nav, q = '') => {
  const tasks = { key: 'inbox', label: 'Tasks', href: !q && nav.counts?.total ? '/?tab=needs_you' : `/${q}`, icon: I.inbox, extra: count(nav.counts?.total, 'total') };
  const over = { key: 'overview', label: 'Overview', href: '/overview', icon: I.overview, extra: nav.projectReview ? `<span class="count c-review">${nav.projectReview}</span>` : '' };
  if (nav.role === 'member') return nav.staffOverview ? [over, tasks] : [tasks];
  return [
    over,
    tasks,
    { key: 'chats', label: 'Chats', href: '/chats', icon: I.chat, extra: '' },
    { key: 'routines', label: 'Routines', href: `/routines${q}`, icon: I.routines, extra: '' },
    { key: 'processes', label: 'Processes', href: `/processes${q}`, icon: I.flow, extra: '' },
    { key: 'usage', label: 'Usage', href: '/usage', icon: I.usage, extra: '' },
  ];
};
// The phone's top bar: one menu that names the area on screen and opens every main area.
const areaMenu = (active, nav, q) => {
  const areas = mainAreas(nav, q);
  const here = areas.find((a) => a.key === active);
  const links = areas.map((a) => `<a href="${a.href}" class="menu-link area-link${a.key === active ? ' on' : ''}"${a.key === active ? ' aria-current="page"' : ''}>${a.icon}<span>${a.label}</span>${a.extra}</a>`).join('');
  return `<details class="area-menu"><summary aria-label="Go to: ${here ? `${here.label} (on screen)` : areas.length > 2 ? 'Overview, Tasks, Chats and more' : 'Overview and Tasks'}"><span class="area-here">${here ? here.label : 'Menu'}</span>${I.chevron}</summary><div class="menu" role="group" aria-label="Areas">${links}</div></details>`;
};

// "Turn on notifications" over the task list. A device known to need it (public/app.js pushAsked) has it from the first
// paint; coming in when that is known, it pushed the list down under whoever was reading.
const pushAsk = () => `<div class="push-cta" hidden><button type="button" class="btn secondary">Turn on notifications</button><button type="button" class="push-close" aria-label="Close, turn on later in My settings" title="Close">×</button></div><script${nonceAttr()}>try{if(localStorage.getItem('push:ask')&&Notification.permission!=='denied')document.querySelector('.push-cta').hidden=false}catch(e){}</script>`;

// place: the workspace on screen ('ws:<slug>') when the page is one of its views, so the sidebar shows
// where you are and the main areas open whole, not filtered. own: the list column is that workspace's or
// project's own page (it takes the room; the chat sits beside it).
export function layout({ title, page, nav, list = '', detail = '', wide = '', chips = false, active = '', place = '', own = false, project = '', filter = { active: [], base: '/' } }) {
  const q = place ? '' : tagQuery(filter.active.map((t) => t.slug));
  const chipsHtml = chips && !place ? chipRow(nav, filter) : '';
  // Signed in: the tab title opens with what needs the owner and the usage left.
  const tab = nav.signedIn ? { needs: nav.counts?.total || 0, left: usageLeft(nav.usage) } : null;
  // Urgent requests on pages where the inbox column isn't on screen; filled live by the page.
  const dock = nav.urgent != null ? `<div class="urgent-dock" data-urgent-dock>${nav.urgent}</div>` : '';
  const empty = `<div class="pane-empty">${brandLogo({ alt: 'Company logo', height: 72 }) || '<img class="only-light" src="/static/brand/ttu-logo-reversed.svg" alt="TechTeamUp" width="220"><img class="only-dark" src="/static/brand/ttu-logo-dark.svg" alt="TechTeamUp" width="220">'}<p>Pick a task to open it here.</p></div>`;
  // The quick setup's reminder sits at the top of the content column, not as a row of the page grid.
  const setupHtml = nav.setup ? setupStrip(nav.setup, active) : '';
  const body = wide
    ? `<main class="col-wide">${setupHtml}${wide}</main>${dock}`
    : `${dock}<section class="col-list">${setupHtml}${page === 'home' && active === 'inbox' ? firstStepsCard(nav.first) : ''}${page === 'home' ? pushAsk() : ''}<div data-live-list>${list}</div>${(page === 'home' || page === 'task') && !['overview', 'routines', 'chats'].includes(active) && !String(active).startsWith('ws:') ? askBox() : ''}</section><main class="col-main" id="detail">${detail || empty}</main>`;
  return `<!doctype html>
<html lang="en" data-theme="dark"${nav.undo ? ' data-undo' : ''} data-assistant="${esc(names.assistant)}"${nav.role === 'member' ? ' data-member' : ''}${nav.me != null ? ` data-me="${esc(nav.me)}"` : ''}${nav.signed != null ? ` data-signed="${esc(nav.signed)}"` : ''} data-tz="${esc(appClock.zone)}" data-tz-label="${esc(appClock.label)}" data-build="${esc(buildId)}"${tab ? ` data-tab-needs="${tab.needs}" data-tab-left="${tab.left ?? ''}"` : ''}><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
${themeBoot()}${notTheirs()}
${nav.errors ? `<script src="${asset('errors.js')}"></script>` : ''}
<script src="${asset('keyboard.js')}"></script>
<meta name="theme-color" content="#0e0f10">
<meta name="color-scheme" content="light dark">
<title>${tab ? esc(tabPrefix(tab.needs, tab.left)) : ''}${esc(title)} · TechTeamUp</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/static/brand/ttu-icon.svg" type="image/svg+xml">
<link rel="icon" href="/static/brand/icon-192.png" type="image/png" sizes="192x192">
<link rel="apple-touch-icon" href="/static/brand/apple-touch-icon.png">
<link rel="preload" href="/fonts/geist/geist-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${asset('app.css')}">${brandStyle()}
</head><body class="p-${esc(page)}${own ? ' p-own' : ''}${nav.feedback ? ' fbt-has-tab' : ''}">
<div class="app${wide ? ' is-wide' : ''}">
  <aside class="side" data-open-cookie="${esc(cookieName('ttu_open'))}">
    <i class="brand-bars" aria-hidden="true"></i>
    <div class="side-top"><a class="logo" href="/" aria-label="TechTeamUp, to your tasks">${barLogo()}</a><a href="/search" class="side-toggle side-find" data-search aria-label="Search" title="Search (Ctrl K)">${I.search}</a><button type="button" class="side-toggle" data-side-toggle aria-label="Hide the sidebar" title="Hide the sidebar">${I.panel}</button></div>
    <nav class="side-nav main-nav">
      ${mainAreas(nav, q).map((a) => `<a href="${a.href}" class="nav-item${active === a.key && !place ? ' on' : ''}"${active === a.key && !place ? ' aria-current="page"' : ''}>${a.icon}<span class="nav-label">${a.label}</span>${a.extra}</a>`).join('\n      ')}
      ${nav.role === 'member' ? '' : allWorkCall(nav, 'nav-item nav-call', `<span class="nav-label">Call ${esc((nav.calls || [])[0]?.name || names.assistant)}</span>`)}
    </nav>
    ${sideTags(nav, filter, place || active, project)}
    <div class="side-foot">${nav.signedIn ? holdSwitch(nav.hold) : ''}${nav.signedIn && nav.role !== 'member' ? usageBadge(nav.usage) : ''}${nav.help || nav.feedback ? helpButton(nav.help, active === 'feedback') : ''}${accountMenu(nav.signedIn, nav.errors, null, nav.role, false, ['settings', 'admin', 'errors', 'archive'].includes(active), nav.runsSettings)}</div>
  </aside>
  <div class="col-resize" data-resize="side" role="separator" aria-orientation="vertical" aria-label="Sidebar width (drag; double-click to reset)" tabindex="0" title="Drag to resize. Double-click to reset."></div>
  ${wide ? '' : `<div class="col-resize" data-resize="${own ? 'place' : 'list'}" role="separator" aria-orientation="vertical" aria-label="${own ? 'Page' : 'Task list'} width (drag; double-click to reset)" tabindex="0" title="Drag to resize. Double-click to reset."></div>`}
  <header class="top"><a class="logo" href="/" aria-label="TechTeamUp, to your tasks">${barLogo()}</a><nav class="top-actions">${nav.signedIn && nav.role !== 'member' ? usageBadge(nav.usage) : ''}${mainAreas(nav, q).length < 2 ? '' : areaMenu(active, nav, q)}${accountMenu(nav.signedIn, nav.errors, nav.signedIn ? nav.hold : null, nav.role, nav.help || nav.feedback, false, nav.runsSettings)}${allWorkCall(nav, 'icon-btn')}<a href="/search${q}" class="icon-btn" data-search aria-label="Search">${I.search}</a></nav></header>
  ${nav.signedIn ? holdStrip(nav.hold) : ''}
  ${chipsHtml}
  ${body}
</div>
${nav.signedIn ? holdDialog(nav.hold) : ''}
${callsOn() ? '' : callOffDialog(nav.role)}${callPickDialog(nav)}
<p class="conn" hidden>Reconnecting…</p>
<script type="module" src="${asset('app.js')}"></script>${viewer()?.knows ? `<script type="module" src="${asset('knows.js')}"></script>` : ''}${viewer()?.teams || page === 'wide' ? `<script type="module" src="${asset('teams.js')}"></script>` : ''}
${helpTab(nav)}${nav.help ? `<script type="module" src="${asset('help.js')}" data-voice="${nav.help.voice ? 1 : 0}"${nav.help.private ? ' data-private="1"' : ''}${nav.help.past ? ' data-past="1"' : ''}${nav.feedback ? ' data-beside="1"' : ''}></script>` : ''}
${nav.feedback ? `<script type="module" src="${asset('feedback/feedback-tab.js')}" data-endpoint="/api/feedback" data-app="TechTeamUp" data-note="${names.several ? "It goes straight in as a task, with the page you're on." : `It goes straight to ${esc(names.assistant)} as a task, with the page you're on.`}" data-accent="var(--tab-accent, #06748a)" data-follow="/feedback"></script>` : ''}
</body></html>`;
}

// The search box over the inbox: it opens the search over the page (public/search.js).
export const searchBox = () =>
  `<form action="/search" method="get" class="search search-open" data-search role="search">${I.search}<input name="q" placeholder="Search" aria-label="Search tasks, projects and notes" autocomplete="off"><kbd class="search-kbd" aria-hidden="true"><span class="k-pc">Ctrl K</span><span class="k-mac">⌘K</span></kbd></form>`;

const stripIds = (t) => {
  try {
    return JSON.parse(t.recent_files || '[]');
  } catch {
    return [];
  }
};

// "2 workers running" on the parent's row; workers never get rows of their own. One gone quiet or
// past its expected end says so, in amber.
const workersNote = (t) => (t.workers_running ? ` · ${plural(t.workers_running, 'worker', 'workers')} running${t.workers_attention ? ` <span class="w-warn">(${t.workers_attention} ${t.workers_attention === 1 ? 'needs' : 'need'} a look)</span>` : ''}` : '');

// The assistant did something on this task since the owner last opened it.
export const unseen = (t) => t.updated_at > (t.seen_at || 0);

// Time first, then the tags, so a long tag list wraps onto its own line. In a filtered
// list the filter's own tags are not repeated on every row.
const hideOf = (q) => (q.startsWith('?tags=') ? q.slice(6).split(',').map(decodeURIComponent) : []);
// A task that is part of a routine (one of its runs, or filed under it) says so, and the mark opens
// the routine. It is a span, not a link: the row or card around it is the task's own link (app.js).
export const routineMark = (t) =>
  t.task_type_id && t.type_name
    ? `<span class="row-routine" data-href="${esc(routineHref({ id: t.task_type_id, link_code: t.type_code, name: t.type_name }))}" role="link" tabindex="0" title="Part of the routine ${esc(noRefs(t.type_name))}: open it">${I.routines}<span>${t.run_key ? 'Routine run' : esc(shortLabel(noRefs(t.type_name)))}</span></span>`
    : '';
// The task's priority: a small coloured badge on every open task's row and card. Only the
// badge and the priority buttons carry the colour, never the row or card itself.
const PRIO_LABEL = { high: 'High', normal: 'Normal', low: 'Low' };
export const prioOf = (t) => (PRIO_LABEL[t?.priority] ? t.priority : 'normal');
export const prioBadge = (t) => (!t || t.status === 'done' || t.status === 'chat' ? '' : `<span class="prio-b p-${prioOf(t)}" title="${PRIO_LABEL[prioOf(t)]} priority">${PRIO_LABEL[prioOf(t)]}</span>`);
// prog: how far a Working task is and when it should be done, in the slot the tags had.
// prog (a Working task's time left) leads the line, so every row's time starts at the same place and
// the Working list, soonest finish first, reads straight down.
const meta = (t, q = '', prog = '') => `<span class="row-meta">${prog}${wsMarks(t.tags, { hide: hideOf(q) })}${prioBadge(t)}<span class="meta-t">${segs(when(listedAt(t)), workersNote(t).replace(/^ · /, ''), t.used_cost >= 0.005 && `<span class="used" title="Used so far, at API prices">${money(t.used_cost)}</span>`)}</span>${routineMark(t)}</span>`;

// List row: used for Working / Waiting / Done, routines and search.
// A task waiting in line for a run slot: where it stands, the next to run first.
export const lineText = (place) => (place.allHeld ? (place.heldBy ? `Waiting: ${place.heldBy}` : 'On hold') : place.claudeOut ? 'Waiting for a free Claude account' : place.routineCap ? `Held: routines already use ${place.routineCap} slots` : place.position === 1 ? 'Next to run' : `${nth(place.position)} in line`);

// Run now on a row waiting in line: starts it now, whatever the limit (the same Run now as the task
// page and the Runs and limits page).
// On a phone it is a play button in the same narrow column as the arrows, so the row keeps its width.
export const lineGo = (action) => `<form class="slotctl line-go" method="post" action="${esc(action)}"><button class="btn-go" name="go" value="now" title="Run now: start it now, whatever the limit" aria-label="Run now"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13l10.5-6.5z"/></svg><span class="go-t">Run now</span></button></form>`;

// Up / down arrows that move a waiting task one place in the line; the ends are disabled.
// Every row in the line has them, a routine run's too (action = its own move route).
export const lineMove = (ref, place, action = `/t/${ref}/line`) =>
  `<form class="slotctl line-move" method="post" action="${esc(action)}" aria-label="Move in line"><button class="mv" name="move" value="up" aria-label="Move up the line" title="Move up the line"${place.position <= 1 ? ' disabled' : ''}>${I.up}</button><button class="mv" name="move" value="down" aria-label="Move down the line" title="Move down the line"${place.count && place.position >= place.count ? ' disabled' : ''}>${I.down}</button></form>`;

// A routine run waiting in the same line: the routine's name, its page and its place.
export function routineLineRow(w) {
  const r = w.routine || {};
  const a = `<a class="row is-queued routine-queued" href="${esc(r.href || '/routines')}">
  <span class="row-body"><span class="row-title">${esc(noRefs(r.title || 'Routine run'))}</span><span class="row-line queued">${esc(lineText(w))} · Routine run</span></span>
  <span class="line-pos${w.held ? ' held' : ''}" title="${esc(lineText(w))}">${w.position}</span>
</a>`;
  const base = `/runs/routine/${encodeURIComponent(r.sessionId || '')}`;
  return r.sessionId ? `<div class="lrow">${a}<div class="line-ctl">${lineGo(`${base}/run-now`)}${lineMove(null, w, `${base}/line`)}</div></div>` : a;
}

// A Waiting task whose main job is delivered: the step left, who it waits on and since when.
const DAY = zoned({ day: 'numeric', month: 'short' }, 'en-GB');
export function doneExceptLine(t) {
  if (t?.status !== 'waiting' || !t.done_except) return '';
  const since = t.waiting_since ? ` since ${DAY.format(new Date(t.waiting_since))}` : '';
  return `Done except: ${t.done_except}${t.waiting_on ? ` (waiting on ${t.waiting_on}${since})` : since ? ` (waiting${since})` : ''}`;
}

// What fixes the date a task is held to or a job is booked for, in one line under it (whydate.js).
const whyRow = (reason) => (reason ? `<span class="row-line up-why">${esc(noRefs(whyLine(reason)))}</span>` : '');

// A task held with all work, and the step booked on it that should have run by now.
const stepRow = (t) => (heldStep(t) ? `<span class="row-line held-step">${esc(heldStep(t))}</span>` : '');

export function taskRow(t, { pillShown = false, now = null, selected = '', q = '', place = null } = {}) {
  if (t.global_held_since) { now = null; place = null; }
  const yes = heldOn(t.id);
  const line = ['pending', 'sending'].includes(yes?.status)
    ? `<span class="row-line now">You chose “${esc(yes.label)}”. It starts in a few seconds.</span>`
    : heldStep(t)
    ? stepRow(t)
    : t.global_held_since && !isPaused(t)
    ? '<span class="row-line snoozed paused">On hold · All work is on hold</span>'
    : place
    ? `<span class="row-line queued">${esc(lineText(place))}${t.summary ? ` · ${esc(plainText(t.summary))}` : ''}</span>`
    : now
    ? `<span class="row-line now">Now: ${esc(nowText(now))}</span>`
    : isPaused(t) && !holdAsked(t)
      ? `<span class="row-line snoozed paused">${esc(pauseLabel(t))}: ${esc(plainText(t.summary || t.needs || (t.paused_until ? 'It carries on by itself then' : 'Nothing will start until you resume it')))}</span>`
    : isSnoozed(t)
      ? `<span class="row-line snoozed">${esc(snoozeLabel(t.snoozed_until))}: ${esc(plainText(t.status === 'needs_you' ? t.needs || t.summary : t.summary || 'Ready for your review'))}</span>`
    : othersName(t)
      ? `<span class="row-line"><b>Waiting for ${esc(othersName(t))}${t.status === 'review' ? ' to review' : ''}</b>${(t.status === 'review' ? t.summary : t.needs || t.summary) ? `: ${esc(plainText(t.status === 'review' ? t.summary : t.needs || t.summary))}` : ''}</span>`
    : t.status === 'needs_you' && t.needs && !t.at_work
      ? `<span class="row-line needs">${esc(qPrefix(t))}${esc(plainText(t.needs))}</span>`
      : doneExceptLine(t)
        ? `<span class="row-line">${esc(doneExceptLine(t))}</span>`
      : t.summary
        ? `<span class="row-line">${esc(plainText(t.summary))}</span>`
        : '';
  const why = isPaused(t) && !place && !now && !holdAsked(t) && !t.global_held_since ? whyRow(pauseNote(t).fixed_by) : '';
  const pos = place ? `<span class="line-pos${place.held ? ' held' : ''}" title="${esc(lineText(place))}">${place.position}</span>` : '';
  const est = place || t.global_held_since ? null : estimate(t);
  const prog = est ? progressRow(est, progressWhy(est)) : '';
  const a = `<a class="row${selected === t.ref ? ' sel' : ''}${now && !place ? ' is-live' : ''}${place ? ' is-queued' : ''}${unseen(t) ? ' unseen' : ''}" href="/t/${esc(t.ref)}${q}" data-task="${esc(t.ref)}">
  <span class="row-body"><span class="row-title">${unseen(t) ? '<i class="new-dot" title="New since you looked"></i>' : ''}${esc(t.title)}</span>${line}${why}${thumbStrip(stripIds(t))}${pillShown && !pos ? meta(t, q, prog).replace('<span class="row-meta">', `<span class="row-meta">${t.global_held_since ? '<span class="pill">On hold</span>' : isPaused(t) ? '<span class="pill s-waiting"><i></i>Paused</span>' : isSnoozed(t) ? '<span class="pill s-waiting"><i></i>Snoozed</span>' : t.parked ? `<span class="pill s-waiting"><i></i>Picks up ${t.parked.next ? esc(shortDay(t.parked.next)) : 'by itself'}</span>` : taskPill(t)}`) : meta(t, q, prog)}</span>
  ${pos || (now && !pillShown ? '<span class="live-dot" title="Working now"></span>' : '')}
</a>`;
  return place ? `<div class="lrow" data-key="line-${esc(t.ref)}">${a}<div class="line-ctl">${lineGo(`/t/${t.ref}/run-now`)}${lineMove(t.ref, place)}</div></div>` : a;
}

// The answers to a Needs you question. With an action: the action, "I'll do it", Reply.
// With options: the options, Reply. Reply sends nothing; it opens the message box.
// In question mode the recommended answer is the primary button and marked, and an answer
// already given (after going back) is shown as chosen.
// An answer in its few seconds of Undo (heldyes.js): the card says what was chosen in place of its buttons, and
// Undo is on the line at the foot of the screen. One that couldn't go says why above the buttons.
let heldOn = () => null;
export const setHeldYes = (fn) => (heldOn = fn);
export const heldLine = (h) => (h.status === 'refused' ? `<p class="warn" role="alert">“${esc(h.label)}” didn’t go. ${esc(h.error)}</p>` : `<p class="answered" role="status" data-held-yes>You chose “${esc(h.label)}”. It starts in a few seconds.</p>`);
function answerForm(t, options, o = {}) {
  const h = heldOn(t.id);
  return h?.status === 'refused' ? `${heldLine(h)}${answerButtons(t, options, o)}` : h ? heldLine(h) : answerButtons(t, options, o);
}
// Whether an answer waits for Undo is the server's to say as it arrives (tasks.startsWork). The page shows its line before
// that, so each button says what to expect: data-goes, one that starts nothing and goes at once.
const startsNow = (t, value) => (t.action ? !same(value, `I'll do it myself: ${t.action}`) : !(holdAsked(t) && [HOLD_KEEP, 'Drop it'].some((a) => same(a, value))) && !/^close it\.?$/i.test(value));
function answerButtons(t, options, { reply = false } = {}) {
  const act = t.action || '';
  const q = qMode(t);
  // With a wider approval offered (grants.js): one more button, the same yes for all of this task or for today.
  const wider = act && SCOPES[t.grant_offer] ? [{ label: grantLabel(act, t.grant_offer), value: grantValue(act, t.grant_offer) }] : [];
  const answers = act
    ? [{ label: act, value: `Go ahead: ${act}` }, ...wider, { label: "I'll do it", value: `I'll do it myself: ${act}` }]
    : options.map((o) => ({ label: o, value: o }));
  const rec = q && t.q_rec ? answers.findIndex((a) => same(a.value, t.q_rec)) : -1;
  // A plain choice with no recommendation has no primary button, so none looks already picked.
  const primary = rec >= 0 ? rec : act ? 0 : -1;
  const buttons = answers.map((a, i) => {
    const chosen = q && t.q_answer != null && same(a.value, t.q_answer);
    return `<button class="btn ${i === primary ? 'primary' : 'secondary'}${chosen ? ' chosen' : ''}"${startsNow(t, a.value) ? '' : ' data-goes'} name="text" value="${esc(a.value)}"${chosen ? ' aria-pressed="true"' : ''}>${esc(a.label)}${i === rec ? '<span class="rec">Recommended</span>' : ''}</button>`;
  }).join('');
  // On the task page a question of a set has its own answer box (qReply) instead; on a card,
  // Reply opens the task at that box.
  const replyBtn = (q ? reply : reply || act) ? `<a class="btn secondary" href="/t/${esc(t.ref)}#reply" data-task="${esc(t.ref)}" data-reply>${q && !answers.length ? 'Type your answer' : 'Reply'}</a>` : '';
  // In question mode the form says which question it answers, so a tap on a screen that had not
  // caught up can never be taken as the answer to a later question.
  const which = q ? whichQ(t) : '';
  // tap: the server takes it only while that answer is still on the card, and the card is still this one.
  return `<form class="answer${act ? ' decide' : ''}${q ? ' q' : ''}" method="post" action="/t/${esc(t.ref)}/message" data-ref="${esc(t.ref)}"${q && !t.q_more ? ' data-last' : ''}>${which}<input type="hidden" name="tap" value="1">${buttons}${replyBtn}${cardIn(t)}</form>`;
}

// The browser the assistant is working in, live: the owner can watch it and click, tap or type in it.
// Full screen opens the same live view in its own tab. On a phone the type box under it sends
// typing and pasted text into the page (public/livetype.js): a phone's keyboard can't open on the
// live view, nor can a phone paste there. The line under the box names the page field it fills. On
// a computer the live view takes typing and Ctrl+V itself, so the box is hidden (app.css).
// The box is the page's own once shown (data-keep): live updates leave it alone, so the field it
// names and a password field's masking stay as the page set them.
// It folds to its head line (tap it to hide or show; a live update keeps the owner's choice). It opens by
// itself only while the owner is asked to do something in it (Needs you): once answered, the task is
// back with the agent and the panel folds away (its id changes with the status, so it is a new panel).
function liveBrowser(t) {
  if (!t.browser_url || !['working', 'needs_you'].includes(t.status)) return '';
  const bb = t.browser_url.startsWith('https://www.browserbase.com/');
  const src = bb && !t.browser_url.includes('navbar=') ? `${t.browser_url}&navbar=false` : t.browser_url;
  const open = t.status === 'needs_you' ? ' open' : '';
  return `<details class="live-browser" id="live-browser-${esc(t.status)}" data-live-browser data-live-hosts="${esc(process.env.LIVE_BROWSER_HOSTS || '')}"${open}><summary class="lb-head"><span class="lb-title">Live browser</span><a class="btn link" href="${esc(t.browser_url)}" target="_blank" rel="noopener">Full screen</a><span class="lb-fold"><span class="lb-hide">Hide</span><span class="lb-show">Show</span>${I.chevron}</span></summary><div class="lb-frame"><iframe src="${esc(src)}" title="Live browser" sandbox="allow-same-origin allow-scripts" allow="clipboard-read; clipboard-write" loading="lazy"></iframe></div><form class="lb-type" data-lb-type data-keep autocomplete="off"><input type="text" name="lbt" aria-label="Type or paste into the browser" aria-describedby="lb-hint-${esc(t.ref)}" placeholder="Type or paste here" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="send"><button type="button" class="btn secondary" data-lb-key="Backspace" aria-label="Delete">&#9003;</button><button type="submit" class="btn primary">Send</button><p class="lb-hint" id="lb-hint-${esc(t.ref)}" data-lb-hint aria-live="polite">Tap a field in the browser, then type or paste here.</p></form><p class="lb-gone" hidden>This browser has closed.</p></details>`;
}

// Standing approvals (grants.js): what is approved without asking again, and a Stop for each.
function grantsRow(t) {
  const gs = t.status === 'done' ? [] : t.grants || [];
  if (!gs.length) return '';
  const until = (g) => (g.expires_at ? 'approved for today' : 'approved for all of this task');
  return gs.map((g) => `<form class="grant-row" method="post" action="/t/${esc(t.ref)}/grant/${g.id}/stop" data-ref="${esc(t.ref)}"><span class="grant-text">${I.check}<span><span class="gseg">${esc(g.action)}</span> <span class="gseg">· ${until(g)}</span>${g.uses ? ` <span class="gseg">· ${g.uses} so far</span>` : ''}</span></span><button class="btn link">Stop approving</button></form>`).join('');
}

// Question mode: several decisions asked one at a time (the one on screen is the task's needs).
const qMode = (t) => t.status === 'needs_you' && t.q_total > 0;
// Which question a form is about: its number, and the set it is in (a second set starts at 1 again).
const whichQ = (t) => `<input type="hidden" name="q" value="${esc(t.q_pos)}"><input type="hidden" name="qs" value="${esc(t.q_set)}">`;
// Which card a form is on (cards.js).
const cardIn = (t) => `<input type="hidden" name="card" value="${esc(cardKey(t))}">`;
const same = (a, b) => String(a ?? '').replace(/\s+/g, ' ').trim().toLowerCase() === String(b ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
// While questions are open, whatever is typed in the message box answers the one on screen, so the
// box says so (the page keeps it current as the questions move on).
export const qBoxText = (t) => `Type your answer to question ${t.q_pos} of ${t.q_total}`;
const qPrefix = (t) => (qMode(t) && t.q_total > 1 ? `${t.q_pos} of ${t.q_total}: ` : '');
const qHead = (t) => (qMode(t) ? `<p class="qprog"><b>Question ${t.q_pos} of ${t.q_total}</b>${t.q_title ? ` · ${esc(plainText(t.q_title))}` : ''}</p>` : '');
// An answer typed or spoken earlier (not one of the buttons), seen again after going back: its
// words, and a voice note as its player with what was said.
const qAnswerBody = (answer, resolve) => {
  const words = stripAttachmentLines(answer);
  return `${words ? `<div class="qwords"><div class="qw">${richText(words, ppl(resolve))}</div></div>` : ''}${filesHtml(ownerFiles(String(answer), { appBase: names.baseUrl }), ppl(resolve))}` || esc(answer);
};
const qPrev = (t, options, resolve) => (qMode(t) && t.q_answer != null && !options.some((o) => same(o, t.q_answer)) ? `<div class="qprev"><p class="qprev-h">Your answer</p>${qAnswerBody(t.q_answer, resolve)}</div>` : '');
// The answer just given, on the panel the set moved on to: without it a voice note
// sent on question 1 looks lost when question 2 comes straight up. It says which question the
// answer was saved to and shows it (a voice note plays); Back opens it again. Its id changes with
// the question, so each new answer comes in fresh.
// Gone back to a question already answered: that one shows its own answer instead.
const qSaved = (t, resolve) => (qMode(t) && t.q_last_n != null && t.q_last_answer != null && t.q_answer == null
  ? `<div class="qsaved" id="qsaved-${esc(t.ref)}-${esc(t.q_last_n)}" role="status"><p class="qsaved-h">${I.check}<span>Saved as your answer to question ${esc(t.q_last_n)}</span></p><p class="qsaved-q">${esc(plainText(t.q_last_q || ''))}</p><div class="qsaved-a">${qAnswerBody(t.q_last_answer, resolve)}</div></div>`
  : '');
const qNav = (t) => (qMode(t)
  ? `<form class="qnav" method="post" action="/t/${esc(t.ref)}/question" data-ref="${esc(t.ref)}"><button class="btn link" name="move" value="back"${t.q_pos > 1 ? '' : ' disabled'}>${I.back}<span>Back</span></button><progress class="qbar" max="${t.q_total}" value="${t.q_pos}" aria-label="Question ${t.q_pos} of ${t.q_total}"></progress><button class="btn link" name="move" value="skip"><span>Skip</span></button>${whichQ(t)}</form>`
  : '');

// Question mode on the task page: the answer box sits under the suggested answers (above Back/Skip), so
// typing plainly answers the question on screen. What is typed is saved as that question's answer
// (like a tapped option) and the next question shows; nothing goes into the conversation until
// the whole set is answered. While it shows, the panel lies over the conversation and
// the conversation's own message box is put away (app.css).
const qReply = (t, options = []) => (qMode(t)
  ? `<form class="qreply" id="qreply-form-${esc(t.ref)}" method="post" action="/t/${esc(t.ref)}/message" data-ref="${esc(t.ref)}">${whichQ(t)}<label class="qreply-l" for="qreply-${esc(t.ref)}">${options.length ? 'Or type your own answer' : 'Type your answer'}</label><div class="attach-list" data-keep data-viewer-scope hidden></div><div class="qreply-row"><label class="attach" aria-label="Attach files" title="Attach files">${I.clip}<input type="file" multiple hidden data-upload="/t/${esc(t.ref)}/upload"></label><textarea id="qreply-${esc(t.ref)}" name="text" rows="1" placeholder="Your answer" aria-label="${esc(qBoxText(t))}" autocomplete="off"></textarea><button type="button" class="mic" aria-label="Record a voice note" title="Record a voice note">${I.mic}</button><button class="send" aria-label="Send answer">${I.send}</button></div><p class="warn qwarn" data-keep hidden></p></form>`
  : '');

// On the task page a long context shows its first lines, so the conversation stays in view;
// Show all opens it in place (the page shows the button only when there is more).
const contextPane = (t, resolve = null) => (t.context ? `<div class="context"><div class="ctx-body">${markHidden(richText(t.context, resolve))}</div></div><button type="button" class="ctx-toggle" data-ctx-toggle><span class="ctx-more">Show all</span><span class="ctx-less">Show less</span></button>` : '');
const isDecision = (t) => (t.status === 'needs_you' && !!(t.context || t.action || t.q_total)) || t.status === 'review';

// Ready for review: what the request was for and how that is achieved, then what was delivered.
const reviewText = (t) => [t.purpose ? `**What it was for**\n${t.purpose}` : '', t.result ? `**Result**\n${t.result}` : ''].filter(Boolean).join('\n\n');

// The note on a Working or Waiting task's card: the context the assistant sent with that status,
// shown until a newer one replaces it (then it goes into the conversation, below).
const noteLabel = (shown) => `Latest note${shown?.noteAt ? ` · ${timeTag(shown.noteAt, { cls: 'tm' })}` : ''}`;
const noteCard = (t, shown, resolve) =>
  t.context && ['working', 'waiting'].includes(t.status) ? `<section class="know k-note note-card"><p class="note-head">${noteLabel(shown)}</p>${contextPane(t, resolve)}</section>` : '';
// Every earlier summary, newest first, folded under the one showing now.
const summaryLog = (shown) => {
  const rows = shown?.summaries || [];
  if (!rows.length) return '';
  return `<details class="sum-log"><summary><span>Earlier summaries (${rows.length})</span>${I.chevron}</summary><ol>${rows.map((r) => `<li>${timeTag(r.shown_at, { cls: 'tm' })} ${esc(r.text)}</li>`).join('')}</ol></details>`;
};

// What the page showed and later replaced, back in the conversation at the time it ended (taskView,
// from decisions and shown.js): a card with how it ended, an earlier note, an earlier result. The
// newest card that went unanswered and the newest earlier note show open, since the owner may have
// been reading them when they went; the rest fold to their first line and open with a tap.
const MOVED = { working: 'went back to Working', waiting: 'went to Waiting', review: 'was sent for review', done: 'was approved to Done', replaced: 'got a new card in its place', needs_you: 'got a new card in its place' };
const movedOn = (st) => MOVED[st] || 'moved on';
const oneLine = (s, n = 160) => {
  const t = plainText(s || '');
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
function cardEnd(d) {
  if (d.via === 'standing approval') return `Approved by a standing approval: ${d.answer || d.action}`;
  if (d.outcome === 'accepted') return d.action ? `Approved: ${d.answer || d.action}` : `Answer: ${d.answer}`;
  if (d.outcome === 'took_over') return 'Taken over: "I\'ll do it"';
  if (d.outcome === 'replied') return d.reply ? `Reply: ${oneLine(d.reply)}` : 'Answered in the conversation';
  if (d.outcome === 'answered') return d.reply ? `Answer: ${oneLine(d.reply)}` : 'Answered in the conversation';
  if (d.via === 'settled' || d.ended_status === 'settled') return `Settled: ${oneLine(d.reply)}`;
  return `Not answered: the task ${movedOn(d.ended_status)}`;
}
const pastOptions = (d) => {
  let opts;
  try {
    opts = JSON.parse(d.options || '[]');
  } catch {
    opts = [];
  }
  return d.action ? `Button: ${d.action}` : Array.isArray(opts) && opts.length ? `Answers offered: ${opts.join(' · ')}` : '';
};
const pastItem = (cls, open, head, line, end, body) =>
  `<li class="t-sys t-past ${cls}"><details${open ? ' open' : ''}><summary><span class="past-head"><span class="past-what">${head}</span>${line ? `<span class="past-line">${esc(line)}</span>` : ''}<span class="past-end">${end}</span></span>${I.chevron}</summary><div class="past-body">${body}</div></details></li>`;
export function pastEntries(cards = [], shown = null, resolve = null) {
  const lastOpenCard = [...cards].reverse().find((d) => d.outcome === 'superseded');
  const notes = shown?.notes || [];
  const out = cards.map((d) => ({
    ts: d.answered_at || d.asked_at,
    html: pastItem('t-past-card', d === lastOpenCard && d === cards.at(-1), `Card from ${timeTag(d.asked_at, { cls: 'tm' })}`, oneLine(d.needs, 300), `${esc(cardEnd(d))}${sep(d.answered_at)}`,
      `${d.context ? `<div class="past-ctx">${richText(d.context, resolve)}</div>` : ''}${pastOptions(d) ? `<p class="past-opts">${esc(pastOptions(d))}</p>` : ''}`),
  }));
  notes.forEach((r, i) => out.push({
    ts: r.ended_at,
    html: pastItem('t-past-note', i === notes.length - 1, `Note on the card from ${timeTag(r.shown_at, { cls: 'tm' })}`, '', `${r.ended_status === r.status ? 'Replaced by a newer note' : `Taken off when the task ${movedOn(r.ended_status)}`}${sep(r.ended_at)}`, `<div class="past-ctx">${richText(r.text, resolve)}</div>`),
  }));
  for (const r of shown?.results || []) out.push({
    ts: r.ended_at,
    html: pastItem('t-past-result', false, `Earlier result from ${timeTag(r.shown_at, { cls: 'tm' })}`, oneLine(r.text), `Replaced${sep(r.ended_at)}`, `<div class="past-ctx">${richText(r.text, resolve)}</div>`),
  });
  return out;
}

// A project's or workspace's chat carries that work's cards (chatcards.js): an open card at the foot
// of the conversation, answered right there like the same card in Tasks; a card that ended, at the
// time it ended, with what was offered and how it ended; a finished task as one line. Each names its
// task with a link that opens it (beside the chat on a computer).
const chatTaskLink = (ref, title) => `<a class="chat-task" href="/t/${esc(ref)}" data-task="${esc(ref)}">${esc(title)}</a>`;
export function chatEntries({ open = [], ended = [], done = [] } = {}, optionsOf = () => []) {
  const out = [];
  for (const d of ended) {
    out.push({
      ts: d.answered_at || d.asked_at,
      html: pastItem('t-past-card t-chat-past', false, `${chatTaskLink(d.ref, d.title)}<span class="past-when"> · card from ${timeTag(d.asked_at, { cls: 'tm' })}</span>`, oneLine(d.needs, 300), `${esc(cardEnd(d))}${sep(d.answered_at)}`,
        `${d.context ? `<div class="past-ctx">${richText(d.context)}</div>` : ''}${pastOptions(d) ? `<p class="past-opts">${esc(pastOptions(d))}</p>` : ''}`),
    });
  }
  for (const t of done) out.push({ ts: t.done_at, html: `<li class="t-sys t-chat-done">${I.done}<span class="chat-done-l">${chatTaskLink(t.ref, t.title)} is done${sep(t.done_at)}</span>${t.summary ? `<span class="past-line">${esc(oneLine(t.summary))}</span>` : ''}</li>` });
  // Open cards stay at the foot, where the owner is working, until they are answered.
  for (const t of open) out.push({ ts: Infinity, html: `<li class="t-chat-card" data-card-of="${esc(t.ref)}" data-key="chat-${esc(t.ref)}">${t.status === 'review' ? reviewCard(t) : needsCard(t, optionsOf(t))}</li>` });
  return out;
}

// The owner's two answers: Approve (the task is Done) or Not done (opens the message box with
// "Not done: " to say what is missing; sending it puts the task back to Working).
const reviewForm = (t) =>
  `<form class="answer approve" method="post" action="/t/${esc(t.ref)}/approve" data-ref="${esc(t.ref)}">${cardIn(t)}<button class="btn primary" name="approve" value="1">${I.check}<span>Approve</span></button><a class="btn secondary" href="/t/${esc(t.ref)}#notdone" data-task="${esc(t.ref)}" data-reply data-notdone>Not done</a></form>`;

// Snooze: one button on anything waiting on the owner; once snoozed, the line saying until when and Unsnooze.
const snoozeForm = (t) =>
  ['pending', 'sending'].includes(heldOn(t.id)?.status) ? '' // just answered
    : isSnoozed(t)
      ? `<form class="snooze is-snoozed" method="post" action="/t/${esc(t.ref)}/snooze" data-ref="${esc(t.ref)}"><span class="snooze-l">${I.clock}<span>${esc(snoozeLabel(t.snoozed_until))}</span></span><button class="btn secondary" name="snooze" value="off">Unsnooze</button></form>`
      : `<form class="snooze" method="post" action="/t/${esc(t.ref)}/snooze" data-ref="${esc(t.ref)}"><button class="btn link" name="snooze" value="on">${I.clock}<span>Snooze until tomorrow</span></button></form>`;

// Pause / Delay on the task page. Paused: the line saying since or until when, what was going on
// when it stopped, and Resume. Otherwise one quiet strip: Pause, and Delay with quick choices or a
// date and time (UK). Either stops everything going on for the task at once.
export function pauseForm(t, nowMs = Date.now(), { workers = [] } = {}) {
  // Marked as done while work was going, and the stop hasn't got through: the one thing left to say on it.
  if (t?.status === 'done' && stopOwed(t)?.tries) return `<p class="pause is-paused"><span class="pause-l">${I.clock}<span>${esc(stopLine(t, workers, { agent: names.assistant, nowMs }))}</span></span></p>`;
  if (!t || t.status === 'done' || t.status === 'chat') return '';
  const action = `/t/${esc(t.ref)}/pause`;
  if (t.global_held_since && !isPaused(t)) return `<form class="pause is-paused" method="post" action="${action}" data-ref="${esc(t.ref)}"><span class="pause-l">${I.clock}<span>${esc(heldStep(t, nowMs) || 'On hold · All work is on hold')}</span></span><button class="btn primary" name="pause" value="off">Resume this task</button></form>`;
  // Its hold check has put the question (carry on, keep holding, drop it): that card is the control.
  if (holdAsked(t)) return '';
  if (isPaused(t)) {
    const n = pauseNote(t);
    const was = n.report || (n.step ? `Was: ${n.step}` : '');
    const left = stopLine(t, workers, { agent: names.assistant, nowMs });
    const stopping = left ? `<span class="pause-sub">${esc(left)}</span>` : '';
    return `<form class="pause is-paused" method="post" action="${action}" data-ref="${esc(t.ref)}"><span class="pause-l">${I.clock}<span>${esc(pauseLabel(t, nowMs))}${t.paused_until ? '. It carries on by itself then.' : holdAsked(t) ? '.' : `. Nothing will start until you resume it${t.hold_check_at ? `; back to you ${ukWhen(t.hold_check_at, nowMs)}` : ''}.`}</span></span>${n.fixed_by ? `<span class="pause-sub">${esc(noRefs(whyLine(n.fixed_by)))}</span>` : ''}${heldStep(t, nowMs) ? `<span class="pause-sub">${esc(heldStep(t, nowMs))}.</span>` : ''}${stopping}${was ? `<span class="pause-was" title="${esc(plainText(was))}">${esc(plainText(was).replace(/\s+/g, ' '))}</span>` : ''}<button class="btn primary" name="pause" value="off">${t.paused_until ? 'Resume now' : 'Resume'}</button></form>`;
  }
  const choices = delayChoices(nowMs).map((c) => `<button class="btn link" name="until" value="${esc(c.key)}">${esc(c.label)}</button>`).join('');
  return `<form class="pause" method="post" action="${action}" data-ref="${esc(t.ref)}"><input type="hidden" name="pause" value="on"><button class="btn link" name="until" value="">${I.clock}<span>Pause</span></button><details class="delay"><summary class="btn link"><span>Delay</span>${I.chevron}</summary><div class="delay-opts">${choices}<label class="delay-at"><span>Until</span><input type="datetime-local" name="at" aria-label="Delay until (${esc(appClock.label)} time)"></label><button class="btn secondary" name="until" value="at">Delay</button></div></details></form>`;
}

// The files a card's question or result names, above its answers.
const cardFiles = (t) => decisionFiles(t, fileResolverOf(t.id), { cls: 'on-card' });

// A card's header: the priority, routine mark and tags wrap in one group with the time at
// the top right, and the worker line has a full-width row of its own below them, so on a phone
// nothing is squeezed, cut short or runs into anything. "+1" stays with the last tag.
const cardTop = (t, q, { workers = false } = {}) =>
  `<span class="card-top"><span class="card-lead">${wsMarks(t.tags, { hide: hideOf(q) })}${prioBadge(t)}${routineMark(t)}</span><span class="card-time">${when(listedAt(t))}</span>${workers && t.workers_running ? `<span class="card-brand">${workersNote(t).replace(/^ · /, '')}</span>` : ''}</span>`;

// Inbox card for work ready for review: one link over the card, Approve / Not done in the strip below.
// The full detail (what it was for, the result) is on the task page, not in the list.
export function reviewCard(t, selected = '', q = '') {
  return `<article class="card decision review${selected === t.ref ? ' sel' : ''}${unseen(t) ? ' unseen' : ''}" data-key="card-${esc(t.ref)}">
  <a class="card-link" href="/t/${esc(t.ref)}${q}" data-task="${esc(t.ref)}">
  ${cardTop(t, q)}
  <span class="card-title">${unseen(t) ? '<i class="new-dot" title="New since you looked"></i>' : ''}${esc(t.title)}</span>
  ${stepRow(t)}${thumbStrip(stripIds(t))}
  <span class="review-box">${I.done}<span>${esc(plainText(t.summary || t.result || 'Ready for your review'))}</span></span>
  </a>
  <div class="card-act">${cardFiles(t)}${reviewForm(t)}${snoozeForm(t)}</div>
</article>`;
}

// One link covers the card (tags, title, thumbnails, the question), so a tap anywhere
// opens the task. The decision context and the answer buttons sit in a separate strip
// below it, outside the link, so a stray tap on the strip does nothing.
// What a yes on the card does, in a few lines: an email's To and Subject and how it starts, else the
// start of the card's own explanation. The whole of it is in the task.
export function whatLines(t) {
  const text = String(t.context || '');
  if (!text.trim() || qMode(t)) return '';
  const pick = (k) => (text.match(new RegExp(`^\\W*${k}\\W*:\\W*(.+)$`, 'im')) || [])[1];
  const [to, subject] = [pick('To'), pick('Subject')];
  const box = (text.match(/```[^\n]*\n([\s\S]*?)```/) || [])[1];
  // An email's own header lines are said above, so its start is its words.
  const words = box || text;
  const all = plainText(to || subject ? words.replace(/^\W*(From|To|Cc|Bcc|Reply-To|Subject|Attachments?)\W*:.*$/gim, '') : words);
  const said = all.length > 260 ? `${all.slice(0, 260).replace(/\s+\S*$/, '')}…` : all;
  return `<span class="card-what">${to ? `<b>To ${esc(plainText(to))}</b>` : ''}${subject ? `<b>${esc(plainText(subject))}</b>` : ''}<span>${esc(said)}</span></span>`;
}

export function needsCard(t, options, selected = '', q = '') {
  return `<article class="card${selected === t.ref ? ' sel' : ''}${unseen(t) ? ' unseen' : ''}${isDecision(t) ? ' decision' : ''}" data-key="card-${esc(t.ref)}">
  <a class="card-link" href="/t/${esc(t.ref)}${q}" data-task="${esc(t.ref)}">
  ${cardTop(t, q, { workers: true })}
  <span class="card-title">${unseen(t) ? '<i class="new-dot" title="New since you looked"></i>' : ''}${esc(t.title)}</span>
  ${stepRow(t)}${thumbStrip(stripIds(t))}
  <span class="needs-box">${I.alert}<span>${esc(qPrefix(t))}${esc(plainText(t.needs || t.summary || 'Needs your answer'))}</span></span>
  ${whatLines(t)}</a>
  <div class="card-act">${cardFiles(t)}${answerForm(t, options, { reply: true })}${snoozeForm(t)}</div>
</article>`;
}

function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

// The inbox is one tab per status, with a count on each; only the chosen tab's tasks show.
// All four lists are in the page so switching is instant; the chosen tab is remembered.
// Needs you holds everything waiting on the owner: questions first, then work ready for review.
export const TABS = ['needs_you', 'working', 'waiting', 'done'];
// After the statuses, Upcoming: what the routines will do next, soonest first. These five are all there
// is, on one row at every width: another view gets a page of its own, never a tab here.
export const INBOX_TABS = [...TABS, 'upcoming'];
export const TAB_LABELS = { ...STATUS_LABELS, review: 'Review', upcoming: 'Upcoming' };
const EMPTY = {
  needs_you: 'Nothing needs you.',
  review: 'Nothing is ready for your review.',
  working: () => (names.several ? 'Nothing is being worked on.' : `${esc(names.assistant)} isn't working on anything.`),
  waiting: 'Nothing is waiting on anyone.',
  done: 'Nothing done yet.',
};

// The Upcoming tab: each scheduled routine once, at its next run (from the job's own
// schedule), soonest first. The next run comes first in its own highlighted group headed
// "Next" with how long until it runs (several routines when they share that time); the
// rest follow under UK day headings. A row opens the routine.
// A task parked on our own scheduled job sits in this timeline at the time it picks up,
// in place of its own dated one-off job (a recurring routine attached to it keeps its own row), or of the
// run of its own repeating job that it shows (its later jobs keep theirs).
export const upcomingList = (routines = [], parked = []) => {
  const own = new Set(parked.flatMap((t) => t.parked?.dated || []));
  const shown = new Set(parked.map((t) => t.parked?.repeat).filter(Boolean));
  return [...routines.filter((tt) => !own.has(tt.cron_job_id) && !shown.has(tt.repeat)), ...parked.map((t) => ({ task: t, name: t.title, next: t.parked.next }))]
    .sort((a, b) => a.next - b.next || String(a.name).localeCompare(String(b.name)));
};

export function upcomingHtml(list, { active = [], nowMs = Date.now() } = {}) {
  if (!list.length) return `<p class="empty tab-empty">${active.length ? 'Nothing with these tags is coming up.' : 'Nothing is scheduled.'}</p>`;
  const first = list[0].next;
  const hide = active.map((a) => a.slug);
  const taskUp = (t) =>
    `<a class="row up-row up-task" href="/t/${esc(t.ref)}" data-task="${esc(t.ref)}"><span class="row-body"><span class="row-title">${esc(t.title)}</span><span class="row-line">${t.parked.line ? esc(String(t.parked.line).slice(0, 160)) : `Picks up by itself: ${esc(noRefs(t.parked.title))}`}</span>${whyRow(t.parked.why)}<span class="row-meta">${wsMarks(t.tags, { hide })}${prioBadge(t)}</span></span>${timeTag(t.parked.next, { cls: 'up-t', short: true })}</a>`;
  const row = (tt) => tt.task ? taskUp(tt.task) :
    `<a class="row up-row" href="${esc(routineHref(tt))}"><span class="row-body"><span class="row-title">${esc(noRefs(tt.name))}</span>${wsMarks(tt.tags, { hide }) || tt.per_run >= 0.005 || tt.agent_name ? `<span class="row-meta">${wsMarks(tt.tags, { hide })}${tt.agent_name ? `<span class="meta-t">${esc(tt.agent_name)}</span>` : ''}${tt.per_run >= 0.005 ? `<span class="meta-t used" title="Average of its recent runs, at API prices">about ${money(tt.per_run)} a run</span>` : ''}</span>` : ''}</span>${timeTag(tt.next, { cls: 'up-t', short: true })}</a>`;
  const next = list.filter((tt) => tt.next === first);
  const left = until(first, nowMs);
  const day = dayLabel(first, nowMs);
  let out = `<h3 class="up-day up-next-h">Next · ${esc(left && day === 'Today' ? left : left ? `${day}, ${left}` : day)}</h3><div class="rows up-next">${next.map(row).join('')}</div>`;
  // Each day shows what is on a date (a task picking up, a one-off job); the repeating routines fold to
  // one line, or they bury the few that matter.
  const days = new Map();
  for (const tt of list.slice(next.length)) {
    const d = dayLabel(tt.next, nowMs);
    if (!days.has(d)) days.set(d, []);
    days.get(d).push(tt);
  }
  for (const [d, items] of days) {
    const often = items.filter((tt) => !tt.task && !/^once\b/i.test(String(tt.schedule || '')));
    const fold = often.length > 3;
    const shown = fold ? items.filter((tt) => !often.includes(tt)) : items;
    out += `<h3 class="up-day">${esc(d === 'Today' ? 'Later today' : d)}</h3>${shown.length ? `<div class="rows">${shown.map(row).join('')}</div>` : ''}${fold ? `<details class="ov-all up-often"><summary>${plural(often.length, 'more routine', 'more routines')}${I.chevron}</summary><div class="rows">${often.map(row).join('')}</div></details>` : ''}`;
  }
  return out;
}

// Urgent requests: an agent needs the owner right now (a code sent to their phone, a login
// prompt to approve). Above everything else, in their own colour, each with the time left, its
// answer right on the card (type the code, or tap), what it is for and a link to the task. The
// countdown is the page's (data-keep: live refreshes leave it to the clock).
export function urgentLeft(expiresAt, nowMs = Date.now()) {
  const s = Math.max(0, Math.ceil((expiresAt - nowMs) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
export function urgentCard(u, nowMs = Date.now(), { dock = false } = {}) {
  const id = (s) => (dock ? '' : ` id="${s}"`);
  let options;
  try {
    options = JSON.parse(u.options || '[]');
  } catch {
    options = [];
  }
  const head = u.kind === 'code' ? 'Code needed' : 'Confirm now';
  const meta = [u.source ? esc(u.source) : '', u.task_ref ? `<a href="/t/${esc(u.task_ref)}">${esc(u.task_title || u.task_ref)}</a>` : ''].filter(Boolean).join(' · ');
  const low = u.expires_at - nowMs < 60_000 ? ' low' : '';
  const form = u.kind === 'code'
    ? `<div class="u-code"><input${id(`u-in-${u.id}`)} name="answer" type="text" inputmode="${u.numeric === 0 ? 'text' : 'numeric'}" autocomplete="one-time-code" autocapitalize="off" spellcheck="false" enterkeyhint="send" placeholder="Code" maxlength="40" required aria-label="${esc(u.question)}"><button class="btn primary">Send</button></div><button class="btn link u-cant" name="answer" value="Can't now" formnovalidate>Can't now</button>`
    : `<div class="u-opts">${options.filter((o) => o !== "Can't now").map((o, i) => `<button class="btn ${i === 0 ? 'primary' : 'secondary'}" name="answer" value="${esc(o)}">${esc(o)}</button>`).join('')}</div><button class="btn link u-cant" name="answer" value="Can't now">Can't now</button>`;
  return `<article class="ucard${low}"${id(`u-${u.id}`)} data-key="urgent-${u.id}" data-urgent="${u.id}" data-expires="${u.expires_at}" role="alert">
  <p class="u-head"><span class="u-kind">${I.alert}<span>${head}</span></span><span class="u-left"><time data-keep data-expires="${u.expires_at}">${urgentLeft(u.expires_at, nowMs)}</time> left</span></p>
  <p class="u-q">${esc(u.question)}</p>
  ${meta ? `<p class="u-meta">${meta}</p>` : ''}
  <form class="u-answer" method="post" action="/u/${u.id}/answer" data-urgent="${u.id}">${form}<p class="u-err" hidden></p></form>
</article>`;
}
// The dock copy (over pages where the inbox column is not on screen) carries no element ids.
export const urgentHtml = (list = [], nowMs = Date.now(), { dock = false } = {}) => (list.length ? `<section class="urgent" data-key="urgent" aria-label="Needs you now">${list.map((u) => urgentCard(u, nowMs, { dock })).join('')}</section>` : '');

export function inboxHtml({ tabsShown = INBOX_TABS, asks = '', askCount = 0, urgent = [], groups, counts, unread = 0, tab = 'needs_you', optionsOf, nowOf, placeOf = () => null, lineRoutines = [], lineTasks = [], selected = '', active = [], routines = 0, upcoming = [], parked = [], shared = null, nowMs = Date.now(), placed = false }) {
  // shared: an object the caller keeps with this data and hands in again for the next page that shows
  // it. Pages differ only in the tab open and the one task marked as selected, so each tab's rows are
  // drawn once for all of them, and again only for the tab holding a page's selected task.
  upcoming = shared?.upcoming || upcomingList(upcoming, parked);
  if (shared) shared.upcoming = upcoming;
  const q = tagQuery(active.map((t) => t.slug));
  const cur = tabsShown.includes(tab) ? tab : 'needs_you';
  const href = (s) => `/${q ? `${q}&` : '?'}tab=${s}`;
  // Every task waiting in line, whatever its status: the Working tab's In line section
  // lists them all, so its numbers run 1, 2, 3 with no place ahead left out. Those not Working (a
  // Done or Review task the owner wrote to stays so until its turn starts) join that tab.
  const heldRoutines = lineRoutines.filter(w => w.allHeld);
  lineRoutines = lineRoutines.filter(w => !w.allHeld);
  const workingList = groups.working || [];
  const lineExtra = lineTasks.filter((t) => !t.global_held_since && !placeOf(t)?.allHeld && placeOf(t) && !workingList.some((w) => w.id === t.id));
  const tabs = tabsShown.map((s) => {
    // Working counts every row its list shows: the Working tasks, any other task waiting
    // in line, and the routine runs waiting in line. A routine run is a task like any other.
    const n = s === 'upcoming' ? upcoming.length : s === 'needs_you' ? (counts.needs_you || 0) + (counts.review || 0) + urgent.length + askCount : (counts[s] || 0) + (s === 'working' ? lineExtra.length + lineRoutines.length : 0);
    return `<a class="tab tab-${s}${n ? '' : ' zero'}${s === 'done' && unread ? ' has-unread' : ''}" role="tab" href="${href(s)}" data-tab="${s}" id="tab-${s}" aria-controls="panel-${s}" aria-selected="${s === cur}"${s === cur ? '' : ' tabindex="-1"'}${s === 'upcoming' ? ' title="What happens next: routines, and tasks that pick up by themselves on a date"' : ''}><span class="tab-l" data-l="${esc(TAB_LABELS[s])}">${esc(TAB_LABELS[s])}</span><span class="tab-n">${localeNumber(n, 'en-GB')}</span></a>`;
  }).join('');
  // A workspace waiting for an owner's answer sits above the tasks that need them (whosees.js).
  const rows = (s, selected) => (s === 'needs_you' && asks ? `${asks}${groups.needs_you?.length || groups.review?.length ? listOf(s, selected) : ''}` : listOf(s, selected));
  const listOf = (s, selected) => {
    if (s === 'upcoming') return upcomingHtml(upcoming, { active, nowMs });
    let list = groups[s] || [];
    if (s === 'needs_you' && (groups.review || []).length) {
      const qs = list.map((t) => (t.ref === selected ? `<div class="rows">${taskRow(t, { selected, q })}</div>` : needsCard(t, optionsOf(t), selected, q))).join('');
      const rv = groups.review.map((t) => (t.ref === selected ? `<div class="rows">${taskRow(t, { selected, q })}</div>` : reviewCard(t, selected, q))).join('');
      return `${qs}<h3 class="needs-sub">Ready for your review</h3>${rv}`;
    }
    // Waiting: the real waits, then what the owner paused, delayed or snoozed in its own
    // section, which is not a wait and not counted as one.
    const held = s === 'waiting' ? groups.held || [] : [];
    const heldHtml = (held.length || (s === 'waiting' && heldRoutines.length)) ? `<h3 class="up-day line-h">Paused or snoozed by you</h3><div class="rows">${held.map((t) => taskRow(t, { selected, q })).join('')}${s === 'waiting' ? heldRoutines.map(routineLineRow).join('') : ''}</div>` : '';
    if (!list.length && (held.length || (s === 'waiting' && heldRoutines.length))) return `<p class="empty tab-empty">${active.length ? (placed ? 'Nothing is waiting.' : 'No tasks with these tags are waiting.') : EMPTY.waiting}</p>${heldHtml}`;
    // Tasks parked on our own scheduled job are not being worked on: one line points to where they are.
    const parkedNote = s === 'working' && parked.length ? `<p class="sec-links parked-note"><a href="${href('upcoming')}">${plural(parked.length, 'task picks', 'tasks pick')} up by ${parked.length === 1 ? 'itself' : 'themselves'} on a date: see Upcoming</a></p>` : '';
    if (!list.length && !(s === 'working' && (lineRoutines.length || lineExtra.length))) return `<p class="empty tab-empty">${active.length ? (placed ? 'No tasks here.' : 'No tasks with these tags.') : typeof EMPTY[s] === 'function' ? EMPTY[s]() : EMPTY[s]}</p>${parkedNote}`;
    if (s === 'needs_you') return list.map((t) => (t.ref === selected ? `<div class="rows">${taskRow(t, { selected, q })}</div>` : needsCard(t, optionsOf(t), selected, q))).join('');
    const more = counts[s] > list.length ? `<p class="sec-links">Showing the newest ${list.length}. Search to find older ones.</p>` : '';
    // Done: unread = changed since last opened (bold, with a dot); one button marks them all read.
    const read = s === 'done' && unread
      ? `<form class="done-read" method="post" action="/done/read"><input type="hidden" name="tags" value="${esc(active.map((a) => a.slug).join(','))}"><span class="done-read-n"><i class="new-dot"></i>${unread} unread</span><button class="btn secondary">Mark all as read</button></form>`
      : '';
    // Working: what is going now first, then the tasks waiting in line for a run slot,
    // in the order they will start (the next to run at the top). Waiting rows in line say so too.
    const row = (t) => taskRow(t, { now: s === 'working' || s === 'done' ? nowOf(t) : null, selected, q, place: s === 'done' ? null : placeOf(t) });
    if (s === 'working') {
      // One estimate per task for this render: the order and the rows read the same figures.
      const seen = new Map();
      const est = (t) => (seen.has(t.id) ? seen.get(t.id) : (seen.set(t.id, estimate(t)), seen.get(t.id)));
      list = byFinish(list, est);
      const queued = [...list.filter((t) => placeOf(t)), ...lineExtra].sort((a, b) => placeOf(a).position - placeOf(b).position);
      // Routine runs waiting in the same line sit among the tasks at their own place.
      const inLine = [...queued.map((t) => ({ position: placeOf(t).position, html: row(t) })), ...lineRoutines.map((w) => ({ position: w.position, html: routineLineRow(w) }))].sort((a, b) => a.position - b.position);
      if (inLine.length) {
        const going = list.filter((t) => !queued.includes(t));
        return `${going.length ? `<div class="rows">${going.map(row).join('')}</div>` : ''}<h3 class="up-day line-h">In line · ${inLine.length === 1 ? 'starts when a slot frees' : 'in the order they will start'}</h3><div class="rows line-rows">${inLine.map((x) => x.html).join('')}</div>${more}${parkedNote}`;
      }
    }
    return `${read}<div class="rows">${list.map(row).join('')}</div>${more}${parkedNote}${heldHtml}`;
  };
  const holds = { needs_you: [groups.needs_you, groups.review], working: [groups.working, lineExtra], waiting: [groups.waiting, groups.held], done: [groups.done] };
  const drawn = (s) => {
    if (!shared || (selected && holds[s]?.some((l) => l?.some((t) => t.ref === selected)))) return rows(s, selected);
    const kept = (shared.panels ||= new Map());
    if (!kept.has(s)) kept.set(s, rows(s, ''));
    return kept.get(s);
  };
  const panels = tabsShown.map((s) => `<section class="tabpanel" role="tabpanel" id="panel-${s}" data-panel="${s}" aria-labelledby="tab-${s}"${s === cur ? '' : ' hidden'}>${drawn(s)}</section>`).join('');
  return `<div class="inbox" data-inbox>
  ${urgentHtml(urgent, nowMs)}
  ${placed ? '' : filterBar(active)}
  <div class="tabs-fit"><nav class="tabs status-tabs" role="tablist" aria-label="Tasks by status, and what's coming up">${tabs}</nav></div>
  ${panels}
  ${active.length && routines && !placed ? `<p class="sec-links"><a href="/routines${q}">${plural(routines, 'routine', 'routines')} with these tags</a></p>` : ''}
</div>`;
}

// Send later: one quiet clock beside Send. It opens a few quick times and a date and time
// picker (UK); picking one holds the message until then. Sending now is untouched.
export function laterControl() {
  return `<details class="later"><summary class="later-btn" aria-label="Send later" title="Send later">${I.clock}</summary><div class="later-pop" popover="manual" role="group" aria-label="Send later (${esc(appClock.label)} time)"><p class="later-h" data-tz="${esc(appClock.label)}">Send later</p><div class="later-quick"><button type="button" data-at="hour">In 1 hour</button><button type="button" data-at="tomorrow">Tomorrow 8am</button><button type="button" data-at="monday">Monday 8am</button></div><div class="later-pick"><input type="datetime-local" aria-label="Send at (${esc(appClock.label)} time)"><button type="button" class="btn primary" data-at="pick">Schedule</button></div><p class="later-err" hidden></p></div></details>`;
}

// A task's held messages (Send later), under everything else in the thread: when each goes, its
// words, and Edit / Send now / Cancel. One that could not be sent says why, with Dismiss.
export function laterHtml(items = []) {
  return items
    .map((x) => {
      const files = x.files?.length ? `<div class="later-files">${esc(x.files.map((f) => f.name).join(', '))}</div>` : '';
      const failed = x.status === 'failed';
      const head = failed ? `${I.clock}Not sent: ${esc(x.error || 'something went wrong')}` : x.status === 'sending' ? `<i class="spin"></i>Sending…` : x.waits ? `${I.clock}Waiting for the agent. It sends by itself.` : `${I.clock}Sends ${esc(x.when)} (${esc(appClock.label)})`;
      const acts = failed ? '<div class="qacts"><button type="button" data-lact="seen">Dismiss</button></div>' : x.status === 'pending' ? '<div class="qacts"><button type="button" data-lact="edit">Edit</button><button type="button" data-lact="now">Send now</button><button type="button" data-lact="cancel">Cancel</button></div>' : '';
      return `<li class="t-owner pending later-item${failed ? ' failed' : ''}" data-lid="${esc(x.id)}" data-words="${esc(x.text)}" data-at="${esc(x.at)}"${x.waits ? ' data-waits' : ''}><div class="bubble"><div class="who sendstate">${head}</div><div class="later-words">${richText(x.text)}</div>${files}${acts}</div></li>`;
    })
    .join('');
}

// Getting started (firststeps.js). The starters fill the Ask box; nothing is sent until they press Send.
const STARTERS = ['Read the file I’ve attached and give me the main points in five lines', 'Find three UK suppliers of ... and put their prices in a spreadsheet', 'Draft a friendly reply to this customer: ...'];
const STEP_WORDS = {
  ask: ['Ask for something', () => `Type a job in the box below, as you’d say it to a colleague. If it needs a file, add it with the paperclip. Or start with one of these.<span class="fs-try">${STARTERS.map((t) => `<button type="button" class="btn secondary" data-ask-fill="${esc(t)}">${esc(t)}</button>`).join('')}</span>`],
  approve: ['Check what comes back', (s) => `Open the task when it says it’s ready. Approve it, or say what to change in your own words.${s.repeats ? ' If you’d like it done again and again, say so there, like “do this every Monday at 9”.' : ''}`],
  code: ['Set up your phone code', () => 'You need it before you can say yes to things like orders and messages. It takes a minute. <a href="/second-step?next=/">Set it up</a>'],
};
export function firstStepsCard(steps) {
  if (!steps) return '';
  const next = steps.find((s) => !s.done);
  return `<section class="first-steps" aria-label="Getting started"><div class="fs-top"><h2>Getting started</h2><form method="post" action="/first-steps/hide"><button class="btn link">Hide</button></form></div><ol>${steps.map((s) => `<li class="${s.done ? 'is-done' : s === next ? 'is-next' : ''}"><span class="fs-tick" aria-hidden="true">${s.done ? I.check : ''}</span><div><b>${STEP_WORDS[s.key][0]}${s.done ? '<span class="sr-only"> (done)</span>' : ''}</b>${s === next ? `<p>${STEP_WORDS[s.key][1](s)}</p>` : ''}</div></li>`).join('')}</ol></section>`;
}

export function askBox() {
  return `<div class="ask-wrap"><div class="ask-out" aria-live="polite"></div>
  <form class="ask" method="post" action="/ask">
    <div class="attach-list" data-viewer-scope hidden></div>
    ${viewer()?.teams?.ask() || ''}<label class="attach" aria-label="Attach files" title="Attach files">${I.clip}<input type="file" multiple hidden data-upload="/ask/upload"></label>
    <textarea name="text" rows="1" placeholder="${names.several ? 'Ask anything…' : `Ask ${esc(names.assistant)} anything…`}" aria-label="${names.several ? 'Ask anything' : `Ask ${esc(names.assistant)} anything`}" autocomplete="off"></textarea>
    ${laterControl()}<button type="button" class="mic" aria-label="Record a voice note" title="Record a voice note">${I.mic}</button><button class="send" aria-label="Send">${I.send}</button>
  </form></div>`;
}

// What a chat is about, for its message box.
const chatSubject = (task) => (/^PCHAT-/i.test(task.ref || '') ? 'this process' : /^WCHAT-/i.test(task.ref || '') ? 'this workspace' : task.task_type_id ? 'this routine' : task.project ? 'this project' : 'the whole group');

// --- Task page -----------------------------------------------------------

// Pinned task header: title and status (no Working pill: the live activity card shows that), then one bar with the line that matters now
// (needs, result or summary) that opens for the full text, then any answer buttons.
// This bar is the only place the summary, needs and result appear.
// Priority and the line for run slots, under Pause / Delay. Waiting: where it is in line
// and Run now (lets it through whatever the limit). Priority: High / Normal / Low, current one marked.
const PRIO = [['high', 'High'], ['normal', 'Normal'], ['low', 'Low']];
const nth = (n) => n + (n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] || 'th');
// A routine's priority in the line for run slots, the same control as a task's.
export function routinePrio(type) {
  const p = PRIO.some(([k]) => k === type.priority) ? type.priority : 'normal';
  return `<div class="slot-row r-prio"><form class="slotctl prio" method="post" action="/type/${esc(type.id)}/priority" aria-label="Priority"><span class="prio-l">Priority in line</span><span class="segs">${PRIO.map(([k, l]) => `<button class="seg p-${k}${k === p ? ' on' : ''}" name="priority" value="${k}" aria-pressed="${k === p}"><i class="p-dot" aria-hidden="true"></i>${l}</button>`).join('')}</span></form></div>`;
}

export function slotRow(t, slot = null) {
  if (!t || t.status === 'done' || t.status === 'chat' || isPaused(t)) return '';
  const p = PRIO.some(([k]) => k === t.priority) ? t.priority : 'normal';
  const action = `/t/${esc(t.ref)}`;
  const wait = slot
    ? `<form class="slotctl slot-wait" method="post" action="${action}/run-now"><span class="slot-l"><i class="spin"></i><span>${slot.allHeld ? (slot.heldBy ? `Waiting: ${esc(slot.heldBy)}` : 'On hold with all work') : slot.claudeOut ? 'Waiting for a free Claude account' : `Waiting for a free slot, ${nth(slot.position)} in line`}</span></span><button class="btn link" name="go" value="now">Run now</button></form>`
    : '';
  const prio = `<form class="slotctl prio" method="post" action="${action}/priority" aria-label="Priority"><span class="prio-l">Priority</span><span class="segs">${PRIO.map(([k, l]) => `<button class="seg p-${k}${k === p ? ' on' : ''}" name="priority" value="${k}" aria-pressed="${k === p}"><i class="p-dot" aria-hidden="true"></i>${l}</button>`).join('')}</span></form>`;
  const strong = strongModel();
  const model = strong && !/^RUN-/i.test(t.ref || '')
    ? `<form class="slotctl prio model" method="post" action="${action}/model" aria-label="Model"><span class="prio-l">Model</span><span class="segs">${[['usual', 'Usual'], ['strong', strong.name]].map(([k, l]) => `<button class="seg${(k === 'strong') === !!t.strong ? ' on' : ''}" name="model" value="${k}" aria-pressed="${(k === 'strong') === !!t.strong}">${esc(l)}</button>`).join('')}</span>${t.strong && t.strong_miss ? `<span class="muted model-miss">The last turn ran on ${esc(modelName(t.strong_miss) || t.strong_miss)}, as ${esc(strong.name)} wasn't available.</span>` : ''}</form>`
    : '';
  return `<div class="slot-row">${wait}${prio}${model}</div>`;
}

// Voice calls: an optional extra. The Call buttons always show, so people know calls exist; until an
// admin connects a voice service (Admin settings > Connections > Voice calls) they are dimmed and a
// tap says how to set calls up instead of ringing.
// Calls on or off (the Voice calls connection, read at each page: it can change while the app runs).
let callsOn = () => false;
export const setCalls = (on) => (callsOn = typeof on === 'function' ? () => !!on() : () => !!on);
const callAttrs = () => (callsOn() ? 'data-call' : 'data-call data-call-off');
// The Call about all your work (rings the big picture chat). Phone/tablet: an icon in the top bar.
// Desktop hides the top bar, so the sidebar carries the same button.
// With several agents (nav.calls: each agent's name and the chat its call rings), the sidebar has a
// Call button per agent, and the top bar's button asks which agent to call.
function oneCall(cls, ref, name, label = '') {
  const who = esc(name);
  return `<button type="button" class="${cls}${callsOn() ? '' : ' call-off'}" ${callAttrs()} data-ref="${esc(ref)}" data-title="All your work" data-who="${who}" aria-label="Call ${who} about all your work${callsOn() ? '' : ' (not set up yet)'}" title="Call ${who} about all your work${callsOn() ? '' : ' (not set up yet)'}">${I.phone}${label}</button>`;
}
function allWorkCall(nav, cls, label = '') {
  const calls = (nav.calls || []).filter((c) => c.ref);
  if (calls.length > 1) {
    if (label) return calls.map((c) => oneCall(cls, c.ref, c.name, `<span class="nav-label">Call ${esc(c.name)}</span>`)).join('');
    return `<button type="button" class="${cls}${callsOn() ? '' : ' call-off'}" data-call-pick aria-label="Call an agent about all your work" title="Call an agent about all your work">${I.phone}</button>`;
  }
  if (!nav.callRef) return '';
  return oneCall(cls, nav.callRef, calls[0]?.name || names.assistant, label);
}
// Which agent to call about all your work (several agents): one button each.
function callPickDialog(nav) {
  const calls = (nav.calls || []).filter((c) => c.ref);
  if (calls.length < 2) return '';
  return `<dialog class="hold-dlg call-pick-dlg" data-call-pick-dlg aria-labelledby="call-pick-h"><div class="call-off-in"><h2 id="call-pick-h">Who do you want to call?</h2><p>The call is about all your work, not one task.</p><div class="call-pick-list">${calls.map((c) => oneCall('btn secondary call-pick-one', c.ref, c.name, `<span>Call ${esc(c.name)}</span>`)).join('')}</div><div class="hold-acts"><button type="button" class="btn link" data-call-pick-close autofocus>Close</button></div></div></dialog>`;
}
// What a tap on a Call button says while calls aren't set up: admins get the way to set them up.
function callOffDialog(role) {
  const admin = role !== 'member';
  return `<dialog class="hold-dlg call-off-dlg" data-call-off-dlg aria-labelledby="call-off-h"><div class="call-off-in"><h2 id="call-off-h">Voice calls aren't set up yet</h2><p>Talk to ${esc(names.agents)} on a call and ${names.several ? 'they do' : 'it does'} the work while you talk. Calls need a voice service connected to this workspace${admin ? ', with your own speech and model keys or a server that can run the speech models.' : '. An admin can set it up in Admin settings, Connections.'}</p><div class="hold-acts"><button type="button" class="btn secondary" data-call-off-close${admin ? '' : ' autofocus'}>Close</button>${admin ? '<a class="btn primary" href="/admin/connections#c-voice" autofocus>Set up voice calls</a>' : ''}</div></div></dialog>`;
}

// One voice call in the task's conversation, at the time it started: its words, folded.
// A routine's note kept on a Done / Ready for review task without a turn: shown as the
// relayed note it would have been, marked as kept.
export function keptNoteHtml(n, resolve = null) {
  return `<li class="t-owner t-kept"><div class="bubble"><div class="who">Note from ${esc(n.source)}</div>${richText(n.text, resolve)}${timeTag(n.created_at)}</div></li>`;
}

export function callLogHtml(c) {
  const mins = c.ended_at ? Math.max(1, Math.round((c.ended_at - c.started_at) / 60000)) : 0;
  const head = c.ended_at ? `Voice call, ${mins} min` : 'Voice call going now';
  const lines = c.lines.map((l) => `<li><b>${esc(l.who === 'owner' ? names.owner : names.assistant)}:</b> ${esc(l.text)}${l.cut ? ' …' : ''}</li>`).join('');
  return `<li class="t-sys t-call"><details><summary>${I.phone}<span>${head}${sep(c.started_at)}</span>${I.chevron}</summary><ol class="call-lines">${lines || '<li>Nothing was said.</li>'}</ol>${callUseHtml(c.use)}</details></li>`;
}

const kTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(Math.round(n)));
// What a call used: the headline is the whole call, the parts under it.
function callUseHtml(u) {
  const v = u?.voice;
  if (!v) return '';
  const tot = (x) => x.input + x.output + x.cache_read + x.cache_write;
  const parts = [];
  if (v.stt_paid_s) parts.push(`<li>Hearing you: ${minsOf(v.stt_paid_s)} sent to speech-to-text, ${callMoney(v.listening)}</li>`);
  if (v.tts_chars) parts.push(`<li>Speaking: ${v.tts_chars.toLocaleString('en-GB')} characters of voice, ${callMoney(v.speaking)}</li>`);
  if (v.turns) parts.push(`<li>Voice model: ${v.turns} ${v.turns === 1 ? 'reply' : 'replies'}, ${kTok(tot(v))} tokens on ${esc(modelName(v.model) || v.model)}, ${v.on_plan ? 'on your plan (no charge per call)' : callMoney(v.model_cost)}</li>`);
  if (!v.stt_paid_s && v.heard_s) parts.push(`<li>Speech typed up on this server: no charge</li>`);
  if (!v.tts_chars && v.spoken_s) parts.push(`<li>Voice made on this server: no charge</li>`);
  return `<div class="call-use"><p><b>This call cost ${callMoney(v.cost)}</b></p><ul>${parts.join('')}</ul></div>`;
}
const minsOf = (s) => (s < 60 ? `${Math.round(s)}s` : `${(s / 60).toFixed(1)} min`);

// On a Working task's page: the bar, the time left, and what the estimate rests on, with the way to
// how accurate past estimates have been.
function progressPane(t) {
  const e = t?.global_held_since ? null : estimate(t);
  return e ? progressBox(e, `${esc(progressWhy(e))} <a href="/admin/estimates">How accurate these are</a>`) : '';
}

// Phones: a review or decision card is a drawer over the task. Open, the task's header covers the screen
// with the whole card; folded, the card is one bar above the conversation, so the history and the message
// box are a tap away (public/task.js opens it the first time a card shows and remembers a close per card).
// At its foot, always in view: Close, and Reply, which folds it and opens the message box in one tap
// (with questions up, it goes to the question's own answer box in the card).
// Desktop shows the card as before: the bar and the close button are hidden there.
const keyHash = (s) => {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
};
export const drawerKey = (t) => keyHash([t.status, t.needs, t.action, t.result, t.purpose].map((x) => x || '').join('\u0001'));
const drawerBar = (label, icon, sub = '') =>
  `<button type="button" class="drawer-bar" data-drawer="open" aria-expanded="false">${icon}<span class="drawer-line"><b>${esc(label)}</b>${sub ? `<span>${esc(sub)}</span>` : ''}</span><span class="drawer-go">Open${I.chevron}</span></button>`;
// Words from the Ask box reached the task while this card was up: the card stays, but folded on a phone
// and beside the conversation on a computer, so the reply can be read.
const asideMark = (t) => (t.aside_at && t.aside_at >= (t.needs_at || 0) ? ' data-aside' : '');
// Something newer is being worked on, so this card is out of Needs you until that ends (db.js atWork).
const AT_WORK = () => `${names.assistant} is on something new here`;
const atWorkLine = (t) => (t.at_work ? `<p class="at-work-l"><i class="spin" aria-hidden="true"></i><span>${esc(AT_WORK())}. This comes back to you after, if it still needs you. You can also answer it now.</span></p>` : '');
export const hasDrawer = (t) => t.status === 'review' || isDecision(t);
// Nothing said on the task yet: the card has no conversation to make room for, so it takes that space itself,
// whole, with the message box under it. No drawer, or closing it would leave a one-line bar over an empty
// screen (public/task.js syncSolo keeps it right as messages come and go).
const isSolo = (t, { running, error, lists }) => hasDrawer(t) && !running && !error && !lists.some(Boolean);

// member: the viewer is a member (or, with teams on, an admin who isn't a company owner), who can't pause, delay,
// reprioritise, start a task's run or call about it (the server refuses them), so those controls aren't shown to them.
// The task's own card only: a button over its pinned answer, shown by public/app.js while there is more below.
const READ_MORE = `<button type="button" class="read-more" data-read-more>More to read${I.chevron}</button>`;
const withMore = (form) => form.replace(/<\/form>$/, () => `${READ_MORE}</form>`);

export function taskTop(t, { running, options, hasFiles = false, back = '/', usage = null, slot = null, workers = [], resolve = null, people = null, shown = null, member = false }) {
  const dFiles = decisionFiles(t, resolve);
  const line = t.status === 'needs_you' ? t.needs : t.status === 'done' ? t.result || t.summary : doneExceptLine(t) || t.summary;
  const full = [
    doneExceptLine(t) ? `<p class="call">${esc(doneExceptLine(t))}</p>` : '',
    t.summary && (t.status !== 'done' || t.result) ? `<p>${richText(t.summary)}</p>` : '',
    t.status === 'needs_you' && t.needs ? `<p class="call">${richText(t.needs)}</p>` : '',
    t.status === 'done' && t.result ? `<div class="result">${richText(t.result)}</div>` : t.status === 'done' && t.summary && !t.result ? `<p>${richText(t.summary)}</p>` : '',
    t.status === 'done' && t.purpose ? `<p class="purpose"><b>What it was for</b>\n${richText(t.purpose)}</p>` : '',
    summaryLog(shown),
  ].join('');
  // Someone looking who isn't its owner (or an admin) sees what waits on the owner, without the owner's buttons.
  // Whoever may change it does so here: its title, project, tags, and the rest from its menu (manage.js).
  const mine = t.status !== 'chat' && (people ? !!people.canChange : !member);
  const otherOwner = people && !people.canChange && (t.status === 'needs_you' || t.status === 'review') ? people.owner?.label || names.owner : '';
  if (otherOwner) {
    const what = t.status === 'review' ? `Sent to ${otherOwner} for review` : `Waiting for ${otherOwner}`;
    const body = t.status === 'review' ? reviewText(t) || t.summary : t.needs;
    return `<div class="task-head"${running ? ' data-running' : ''}>
    <a class="back" href="${esc(back)}" aria-label="Back to Tasks">${I.back}</a>
    <nav class="crumb task-tags" aria-label="Tags">${tagPills(pillsOf(t), { link: true })}</nav>${hasFiles ? `<a class="files-link" href="/t/${esc(t.ref)}/files" aria-label="Files">${I.files}<span>Files</span></a>` : ''}
  </div>
  <div class="title-row"><h1 title="${esc(t.title)}">${esc(t.title)}</h1><span class="pill s-waiting"><i></i>${esc(what)}</span></div>
  ${peopleRow(t, people)}
  ${body ? `<details class="know k-waiting" open><summary><span class="know-line">${esc(what)}</span>${I.chevron}</summary><div class="know-full"><p>${richText(body, resolve)}</p><p class="know-meta">Created ${when(t.created_at)}</p></div></details>` : ''}
  ${skillRows(t.skillDrafts)}`;
  }
  // An owner opening another person's card may answer it, and is told whose it is.
  const others = othersName(t);
  const whose = others ? `<p class="at-work-l"><span>${t.status === 'review' ? `This is waiting for ${esc(others)} to review. You can approve it too.` : `This is waiting for ${esc(others)}, who leads the task. You can answer it too.`}</span></p>` : '';
  const ready = others ? `Ready for ${others} to review` : 'Ready for your review';
  return `<div class="task-head" data-card="${esc(cardKey(t))}"${running ? ' data-running' : ''}>
    <a class="back" href="${esc(back)}" aria-label="Back to Tasks">${I.back}</a>
    <nav class="crumb task-tags" aria-label="Tags">${mine ? changeablePills(t) : tagPills(pillsOf(t), { link: true })}${
      t.task_type_id ? `<a class="type-link" href="${esc(routineHref({ id: t.task_type_id, link_code: t.type_code, name: t.type_name }))}">${I.routines}<span>${esc(noRefs(t.type_name))}</span></a>` : ''
    }</nav>
    ${member ? '' : `<button type="button" class="call-btn${callsOn() ? '' : ' call-off'}" ${callAttrs()} data-who="${esc(names.assistant)}" aria-label="Call ${esc(names.assistant)}${callsOn() ? '' : ' (not set up yet)'}">${I.phone}<span>Call</span></button>`}${hasFiles ? `<a class="files-link" href="/t/${esc(t.ref)}/files" aria-label="Files">${I.files}<span>Files</span></a>` : ''}${usagePop(usage, { pushRight: false })}${mine ? moreButton(`task:${t.ref}`, 'this task', 'big') : ''}
  </div>
  <div class="title-row"><h1 title="${esc(t.title)}"${mine ? ` data-title="task:${esc(t.ref)}"` : ''}>${esc(t.title)}</h1>${t.at_work ? pill('working') : (t.status === 'working' || t.status === 'review') && !others ? '' : taskPill(t)}</div>
  ${peopleRow(t, people)}
  ${personMove(t, people)}
  ${progressPane(t)}
  ${member ? '' : pauseForm(t, Date.now(), { workers })}
  ${grantsRow(t)}
  ${t.repeats_html || ''}
  ${gatedRow(t)}${keyAskRow(t)}
  ${member ? '' : slotRow(t, slot)}
  ${t.status === 'done' ? '' : workerStrip(t.ref, workers)}
  ${
    t.status === 'review'
      ? // Ready for review: the summary, what it was for and the result (first lines; Show all), then Approve / Not done.
        `<div class="decide-box k-review${t.at_work ? ' at-work' : ''}" data-drawer-key="${drawerKey(t)}"${asideMark(t)}>${drawerBar(t.at_work ? AT_WORK() : ready, I.done, plainText(t.summary || ''))}${atWorkLine(t)}${whose}<section class="know k-review decide-card review-card"><p class="call">${I.done}<span>${esc(ready)}</span></p>${t.summary ? `<p class="decide-sum">${richText(t.summary, resolve)}</p>` : ''}${reviewText(t) ? contextPane({ context: reviewText(t) }, resolve) : ''}${t.context ? `<p class="note-head">${noteLabel(shown)}</p>${contextPane(t, resolve)}` : ''}${summaryLog(shown)}</section>${dFiles}${withMore(reviewForm(t))}${snoozeForm(t)}</div>`
      : isDecision(t)
      ? // A decision: what's needed, the summary, the context (long context shows its first lines), then the answers.
        `<div class="decide-box k-needs_you${t.at_work ? ' at-work' : ''}" data-drawer-key="${drawerKey(t)}"${asideMark(t)}>${drawerBar(t.at_work ? AT_WORK() : plainText(t.needs || ''), I.alert, t.at_work ? plainText(t.needs || '') : others ? `Waiting for ${others}` : qMode(t) ? 'Questions for you' : '')}${atWorkLine(t)}${whose}${qSaved(t, resolve)}<section class="know k-needs_you decide-card${qMode(t) ? ' qcard' : ''}">${qHead(t)}<p class="call">${I.alert}<span>${markHidden(richText(t.needs, resolve))}</span></p>${t.summary && !qMode(t) ? `<p class="decide-sum">${richText(t.summary, resolve)}</p>` : ''}${contextPane(t, resolve)}${qPrev(t, options, resolve)}${qMode(t) ? '' : summaryLog(shown)}</section>${dFiles}${withMore(answerForm(t, options))}${qReply(t, options)}${qNav(t)}${snoozeForm(t)}</div>`
      : `${t.status === 'needs_you' && options.length ? `<div class="decide-box k-needs_you${t.at_work ? ' at-work' : ''}">${atWorkLine(t)}${whose}` : whose}${line ? `<details class="know k-${esc(t.status)}"><summary>${t.status === 'needs_you' ? I.alert : ''}<span class="know-line">${esc(plainText(line))}</span>${I.chevron}</summary><div class="know-full">${full}<p class="know-meta">Created ${when(t.created_at)}</p></div></details>` : ''}
  ${t.status === 'needs_you' && options.length ? `${dFiles}${withMore(answerForm(t, options))}${snoozeForm(t)}</div>` : ''}${noteCard(t, shown, resolve)}`
  }${t.status === 'needs_you' && !isDecision(t) && !options.length ? snoozeForm(t) : ''}
  ${liveBrowser(t)}
  <i class="top-more" aria-hidden="true"></i>`;
}

const LONG = 1200;
const HEAD = 400;

// A call's input or result longer than LONG shows its start; the whole of it is read from the
// server only when its box is opened (calls: where this thread's calls are read, e.g.
// /t/<ref>/calls). A long task's page used to carry every call's whole output, megabytes nobody
// opened, and building and sending that page froze the app. The box is keyed (id) and its text
// is the page's own (data-keep), so a live update keeps what was read. With no calls (or a call
// with no id) the whole text is in the page.
function longPart(label, part, text, c, calls) {
  const size = `Full ${part} (${text.length.toLocaleString('en-GB')} characters)`;
  const whole =
    calls && c.id
      ? `<details class="more" id="${esc(`call-${part}-${c.id}`)}" data-call="${esc(`${calls}/${encodeURIComponent(c.id)}?part=${part}`)}"><summary>${size}</summary><pre data-keep></pre></details>`
      : `<details class="more"><summary>${size}</summary><pre>${esc(text)}</pre></details>`;
  return `<div class="lbl">${label}</div><pre>${esc(text.slice(0, HEAD))}…</pre>${whole}`;
}

function callHtml(c, calls = '') {
  let args = '';
  const may = shownCall(c);
  if (may.args) {
    const a = may.args;
    args = a.length > LONG && calls && c.id ? longPart('Input', 'input', a, c, calls) : `<div class="lbl">Input</div><pre>${esc(a)}</pre>`;
  }
  let res = '<div class="lbl">No result recorded</div>';
  if (may.result != null) {
    const r = may.result;
    res = r.length > LONG ? longPart('Result', 'result', r, c, calls) : `<div class="lbl">Result</div><pre>${esc(r || '(empty)')}</pre>`;
  }
  return `<div class="call"><div class="call-h"><b>${esc(c.tool)}</b> ${esc(noRefs(may.preview))}${c.error ? ' <span class="bad">error</span>' : ''}</div>${args}${res}</div>`;
}

// What a step shows when it is opened: the words before its calls, then each call.
export function stepDetail(s, calls = '') {
  return `${s.note ? `<p class="note">${richText(shownWords(s.calls[0], s.note))}</p>` : ''}${s.calls.map((c) => callHtml(c, calls)).join('')}`;
}

// A step whose detail is bigger than this is folded empty and read when it is opened (calls): a
// long task's steps carried megabytes of tool input and output, all of it folded away.
const STEP_INLINE = 2000;
// About how much a step's detail holds: its words, inputs and results. An input's size is kept per call.
const sizes = new WeakMap();
function inputSize(c) {
  const key = sameCall(c);
  const had = sizes.get(key);
  if (had && had.args === c.args) return had.n;
  const n = Object.keys(c.args || {}).length ? JSON.stringify(c.args).length : 0;
  sizes.set(key, { args: c.args, n });
  return n;
}
const stepWeight = (s) => s.calls.reduce((n, c) => n + (c.result == null ? 0 : String(c.result).length) + inputSize(c), String(s.note || '').length);

// Why a step failed, on its line: words as they are, a program's own error only inside the step.
const CODE_ERROR = /^\s*(Traceback|[A-Za-z_.]*(Error|Exception)\b\s*:)/;
export const stepWhy = (reason) => (CODE_ERROR.test(String(reason || '')) ? "That try didn't work" : String(reason || ''));

export function stepHtml(s, calls = '') {
  const id = s.calls[0]?.id;
  const later = calls && id && stepWeight(s) > STEP_INLINE;
  const box = later ? `<details id="${esc(`step-${id}`)}" data-call="${esc(`${calls}/${encodeURIComponent(id)}?part=step`)}">` : '<details>';
  return `<li class="st${s.error ? ' err' : ''}">${box}<summary><span class="st-ic">${s.error ? I.cross : I.check}</span><span class="st-label">${esc(shownWords(s.calls[0], noRefs(s.label)))}${s.error && s.reason ? `<span class="st-why">${esc(stepWhy(shownWords(s.calls[0], s.reason)))}</span>` : ''}</span>${timeTag(s.calls[0]?.ts, { cls: 'st-t', short: true })}</summary>${
    later ? '<div class="st-detail" data-keep></div>' : `<div class="st-detail">${stepDetail(s, calls)}</div>`
  }</details></li>`;
}

// Stops after each step (threadParts).
function* workParts(block, { open = false, actor = names.assistant, files = '', going = false, calls = '' } = {}) {
  const n = block.steps.length;
  const took = going ? '' : block.start && block.end ? ` for ${duration(block.end - block.start)}` : '';
  const more = !open && n > 3 ? `<button type="button" class="more-steps" data-more="${n}"><span>Show all ${n} steps</span>${I.chevron}</button>` : '';
  let steps = '';
  for (const st of block.steps) {
    steps += stepHtml(st, calls);
    yield;
  }
  return `<li class="t-work"><div class="work${open || n <= 3 ? ' all' : ''}${going ? ' going' : ''}"><div class="work-h"><span class="work-ic">${I.spark}</span><span class="work-t"><b>${esc(actor)} ${going ? 'is working' : `worked${took}`}</b> · ${plural(n, 'step', 'steps')}</span>${
    timeTag(block.end || block.start)
  }</div><ol class="steps">${steps}</ol>${more}${files}</div></li>`;
}

// ---- Files: shown where they appeared; images and videos as a grid ------------------
const EXT_LABEL = (name) => (String(name).match(/\.([a-z0-9]+)$/i)?.[1] || 'file').toUpperCase().slice(0, 4);
const LINK_META = { gdoc: ['Doc', 'Google Docs'], gsheet: ['Sheet', 'Google Sheets'], gslides: ['Slides', 'Google Slides'], gform: ['Form', 'Google Forms'], gdrive: ['Drive', 'Google Drive'], pdflink: ['PDF', 'PDF'], vidlink: ['Video', 'Video'] };

// cap: the file's name on the picture (where nothing else says which picture is which). Names
// that differ only at the end (option-a / option-b) keep their end: "…option-a".
const capOf = (name) => {
  const base = String(name).replace(/\.[a-z0-9]{2,4}$/i, '');
  return base.length > 9 ? `…${base.slice(-8)}` : base;
};
function fileTile(d, cap = false) {
  if (d.kind === 'image') return `<a class="ftile" href="/files/${d.id}" data-viewer data-fid="${d.id}" data-name="${esc(d.name)}" aria-label="${esc(d.name)}"><img src="/files/${d.id}/thumb" alt="${esc(d.name)}" loading="lazy">${cap ? `<span class="fcap" title="${esc(d.name)}">${esc(capOf(d.name))}</span>` : ''}</a>`;
  if (d.kind === 'video') return `<button type="button" class="ftile fvid" data-video="/files/${d.id}" data-fid="${d.id}" aria-label="Play ${esc(d.name)}"><img src="/files/${d.id}/thumb" alt="" loading="lazy"><span class="fplay">${I.play}</span><span class="fdur" data-dur></span></button>`;
  // A picture on another website is a link to open it there, never loaded by the page: loading it
  // would tell that site when, and from where, the task was read.
  if (d.kind === 'imglink') return linkChip(d);
  return '';
}

// A file named in running text, as a chip where the words name it: a small picture for
// an image, the type for anything else, then the name. Images, PDFs, videos and audio open in the
// app's viewer over the page; other files download.
export function fileChip(d) {
  const name = esc(d.name);
  const label = d.kind === 'image' ? `<img src="/files/${d.id}/thumb" alt="" loading="lazy">` : `<span class="fchip-t">${esc(d.kind === 'pdf' ? 'PDF' : d.kind === 'video' ? 'Video' : d.kind === 'audio' ? 'Audio' : EXT_LABEL(d.name))}</span>`;
  const viewable = ['image', 'pdf', 'video', 'audio'].includes(d.kind);
  return `<a class="fchip k-${esc(d.kind)}" href="/files/${d.id}${viewable ? '' : '?download=1'}"${viewable ? ` data-viewer data-kind="${esc(d.kind)}"` : ' download'} data-name="${name}" data-fid="${d.id}" title="${name}">${label}<span class="fchip-n">${name}</span></a>`;
}

// An audio file, with its words under the player once typed up (voice notes). A note
// recorded in a message box is called a voice note, not its file name.
const VOICE = /^voice-note-/;
function audioCard(d) {
  const voice = VOICE.test(d.name);
  const words =
    d.tstatus === 'done' ? (d.transcript ? `<span class="ftext">${esc(d.transcript)}</span>` : '<span class="ftext none">No words were heard in it.</span>')
    : d.tstatus === 'pending' ? '<span class="ftext none">Typing it up…</span>'
    : d.tstatus === 'failed' ? `<span class="ftext none">It couldn’t be typed up. ${esc(names.assistant)} has the recording to listen to.</span>`
    : d.tstatus === 'off' ? `<span class="ftext none">Not typed up: no speech-to-text is connected, so ${esc(names.assistant)} has the recording to listen to. <a class="admin-only" href="/admin/connections#c-transcribe">Set up voice notes typed up</a></span>`
    : '';
  const len = d.duration ? ` · ${Math.floor(d.duration / 60)}:${String(Math.floor(d.duration % 60)).padStart(2, '0')}` : '';
  // A voice note: a small header line, then the player and its words across the whole card (an
  // icon column beside them squeezes a phone's player until its seek bar disappears).
  if (voice) return `<div class="fcard fvoice" data-fid="${d.id}"><span class="fv-h">${I.mic}<span class="fname">Voice note${len}</span></span><audio controls preload="metadata" src="/files/${d.id}"></audio>${words}</div>`;
  return `<div class="fcard faudio" data-fid="${d.id}"><span class="ficon">${I.music}</span><span class="fbody"><span class="fname">${esc(d.name)}</span><audio controls preload="none" src="/files/${d.id}"></audio>${words}</span></div>`;
}

function fileCard(d) {
  if (d.kind === 'audio') return audioCard(d);
  if (d.kind === 'pdf') return `<a class="fcard" href="/files/${d.id}" data-viewer data-kind="pdf" data-name="${esc(d.name)}" data-fid="${d.id}"><img class="fthumb" src="/files/${d.id}/thumb" alt="" loading="lazy"><span class="fbody"><span class="fname">${esc(d.name)}</span><span class="fmeta"><span data-size></span>PDF</span></span></a>`;
  if (d.kind === 'doc') return `<a class="fcard" href="/files/${d.id}?download=1" data-fid="${d.id}"><span class="ficon ftype">${esc(EXT_LABEL(d.name))}</span><span class="fbody"><span class="fname">${esc(d.name)}</span><span class="fmeta"><span data-size></span>Download</span></span></a>`;
  if (d.kind === 'youtube') return `<a class="fcard" href="${esc(d.url)}" target="_blank" rel="noopener"><img class="fthumb" src="https://i.ytimg.com/vi/${encodeURIComponent(d.id)}/mqdefault.jpg" alt="" loading="lazy" referrerpolicy="no-referrer"><span class="fbody"><span class="fname">${esc(d.title)}</span><span class="fmeta">YouTube</span></span></a>`;
  const [icon, meta] = LINK_META[d.kind] || ['Link', 'Link'];
  return `<a class="fcard" href="${esc(d.url)}" target="_blank" rel="noopener" title="${esc(linkHover(d))}"><span class="ficon ftype g-${esc(d.kind)}">${icon}</span><span class="fbody"><span class="fname">${esc(d.title)}</span><span class="fmeta">${d.unreadable && !d.given ? `${meta} · name not readable` : meta}</span></span></a>`;
}

// An owner's message as sent: their words, and the files sent with it as previews (never the
// attachment lines the app adds for the assistant). Used wherever the message shows: the thread,
// the queue, and the live run it started.
export function ownerBody(text, resolve, seen = new Set()) {
  const s = answeredWords(text);
  const words = stripAttachmentLines(s);
  return `${words ? richText(words, ppl(resolve)) : ''}${filesHtml(ownerFiles(s, { appBase: names.baseUrl }), ppl(resolve), seen)}`;
}

// The files in one place of the thread; each file shows once per `seen` set (a message keeps
// its own; the work blocks share one). `cls` adds a class to the block (e.g. compact on cards).
export function filesHtml(list, resolve, seen = new Set(), { cls = '', chipped = null } = {}) {
  if (!resolve || !list?.length) return '';
  const items = [];
  for (const f of list) {
    const d = resolve(f);
    // A Google file is one file however its link was written (/view, ?usp=drivesdk).
    const key = d && (d.id || (d.fileId ? `g:${d.kind}:${d.fileId}` : d.url));
    if (!d || seen.has(key)) continue;
    seen.add(key);
    // A download the words already show as a chip isn't shown again under them; pictures, PDFs,
    // videos and audio still show their preview there.
    if (chipped?.has(key) && !['image', 'video', 'audio', 'pdf', 'youtube'].includes(d.kind)) continue;
    items.push(d);
  }
  if (!items.length) return '';
  const tiles = items.filter((d) => ['image', 'video'].includes(d.kind));
  const cards = items.filter((d) => !tiles.includes(d));
  return `<div class="files${cls ? ` ${cls}` : ''}">${tiles.length ? `<div class="fgrid${tiles.length === 1 ? ' one' : ''}">${tiles.map((d) => fileTile(d, !!cls && tiles.length > 1)).join('')}</div>` : ''}${cards.map(fileCard).join('')}</div>`;
}

// The ids of the files a text shows as chips.
export const chippedIn = (text, resolve) => new Set(resolve ? fileSpans(String(text || ''), { appBase: names.baseUrl }).map((sp) => { const d = resolve(sp.ref); return d && (d.id || (d.fileId ? `g:${d.kind}:${d.fileId}` : d.url)); }).filter(Boolean) : []);

// The files a decision or review is about: every file its words name (what's needed,
// the summary, the context, the result and what it was for), shown with the answers so they can
// be checked before answering. Empty when it names none.
// A compact strip, so the conversation stays in view under it: pictures as small thumbnails
// (named when there are several), everything else as a chip.
export function decisionFiles(t, resolve, { cls = '' } = {}) {
  if (!resolve || !t) return '';
  const text = [t.needs, t.summary, t.context, t.result, t.purpose].filter(Boolean).join('\n');
  const seen = new Set();
  const items = [];
  // In the order the words name them.
  const at = (f) => text.indexOf(f.url || f.path || `/files/${f.id}`);
  for (const f of extractFiles(text, { appBase: names.baseUrl }).sort((x, y) => at(x) - at(y))) {
    const d = resolve(f);
    const key = d && (d.id || d.url);
    if (!d || seen.has(key)) continue;
    seen.add(key);
    items.push(d);
  }
  if (!items.length) return '';
  const pics = items.filter((d) => d.kind === 'image');
  const rest = numberSame(items.filter((d) => !pics.includes(d)));
  const tiles = pics.map((d) => fileTile(d, pics.length > 1)).join('');
  return `<div class="files decide-files${cls ? ` ${cls}` : ''}"><div class="drow">${tiles}${rest.map((d) => (d.id ? fileChip(d) : linkChip(d))).join('')}</div></div>`;
}

// A link to a Google Doc, Sheet, video or other outside file, as a chip (opens in a new tab).
// Its mark is an icon (a Sheet chip reading "Sheet Google Sheet" said it twice); a PDF says PDF.
const LINK_ICON = {
  gdoc: '<path d="M7 3.5h7l4 4V20a.5.5 0 0 1-.5.5h-10A.5.5 0 0 1 7 20z"/><path d="M10 11h5M10 14h5M10 17h3"/>',
  gsheet: '<rect x="5" y="4" width="14" height="16" rx="1.5"/><path d="M5 9.5h14M5 14.5h14M10.5 9.5V20"/>',
  gslides: '<rect x="4" y="5.5" width="16" height="13" rx="1.5"/><rect x="7.5" y="9" width="9" height="6" rx=".5"/>',
  gform: '<rect x="5" y="4" width="14" height="16" rx="1.5"/><path d="M8.5 9h.01M11 9h4.5M8.5 13h.01M11 13h4.5M8.5 17h.01M11 17h4.5"/>',
  gdrive: '<path d="M8.5 4h7l5.5 9.5-3.5 6h-11L3 13.5z"/><path d="M8.5 4l5.5 9.5H3M15.5 4 10 13.5M17.5 19.5 14 13.5"/>',
  youtube: '<rect x="3.5" y="6" width="17" height="12" rx="3"/><path d="m10.5 9.5 4 2.5-4 2.5z"/>',
  imglink: '<rect x="4" y="5" width="16" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m4.5 17 4.5-4.5 3.5 3.5 2.5-2.5 4.5 4.5"/>',
  vidlink: '<rect x="3.5" y="6" width="17" height="12" rx="2"/><path d="m10.5 9.5 4 2.5-4 2.5z"/>',
};
// Several links that would read the same ("Google Doc", or two files both called "Notes") are
// numbered in the order they appear, so each can be told apart. Uploads keep their names.
export function numberSame(list) {
  const urls = new Map();
  for (const d of list) if (d?.url && !d.id) (urls.get(d.title) || urls.set(d.title, new Set()).get(d.title)).add(d.url);
  const nth = new Map();
  return list.map((d) => {
    if (!d?.url || d.id || urls.get(d.title).size < 2) return d;
    const order = [...urls.get(d.title)];
    if (!nth.has(d.url)) nth.set(d.url, order.indexOf(d.url) + 1);
    return { ...d, title: `${d.title} ${nth.get(d.url)}` };
  });
}

// What a link chip says on hover (and on a phone's long press): its whole name and what it is; a
// Google file none of our logins can read says so, since its chip can't show its name.
const LINK_KIND_NAME = { gdoc: 'Google Doc', gsheet: 'Google Sheet', gslides: 'Google Slides', gform: 'Google Form', gdrive: 'Google Drive', youtube: 'YouTube', pdflink: 'PDF', imglink: 'Image', vidlink: 'Video' };
const linkHover = (d) => {
  const kind = LINK_KIND_NAME[d.kind] || 'Link';
  if (d.unreadable && !d.given) return `${d.title}: its name can't be read with our Google logins (not shared with them). Opens in ${LINK_META[d.kind]?.[1] || kind}.`;
  const title = String(d.title || '');
  return title.startsWith(kind) ? title : `${title} · ${kind}`;
};

export function linkChip(d) {
  const icon = LINK_ICON[d.kind];
  const mark = icon ? `<svg viewBox="0 0 24 24" aria-hidden="true">${icon}</svg>` : esc((LINK_META[d.kind] || ['Link'])[0]);
  const hover = linkHover(d);
  return `<a class="fchip k-${esc(d.kind)}${d.unreadable && !d.given ? ' unread' : ''}" href="${esc(d.url)}" target="_blank" rel="noopener" title="${esc(hover)}" data-full="${esc(hover)}"><span class="fchip-t g-${esc(d.kind)}${icon ? ' ic' : ''}">${mark}</span><span class="fchip-n">${esc(d.title)}</span></a>`;
}

// Up to three image thumbnails under a list entry. A tap on one opens it in the viewer over the
// list, not the task: the strip is the set its arrows and swipes go through.
export const thumbStrip = (ids) => (ids?.length ? `<span class="strip" data-viewer-scope>${ids.slice(0, 3).map((id) => `<img src="/files/${id}/thumb" alt="" loading="lazy" data-fid="${id}" data-viewer data-kind="image" data-src="/files/${id}">`).join('')}</span>` : '');

const STATUS_PILL = { running: ['rs-running', 'Running'], scheduled: ['rs-scheduled', 'Scheduled'], finished: ['r-ok', 'Finished'], failed: ['r-failed', 'Failed'] };
const pillOf = (w) => (isCutOff(w) ? ['r-failed', 'Cut off'] : isMissed(w) ? ['r-failed', 'Missed'] : isRemoved(w) ? ['r-paused', 'Removed'] : isPausedCheck(w) ? ['r-paused', 'Paused'] : STATUS_PILL[w.status] || STATUS_PILL.running);
// A running worker's state in one line (how long, last activity, how far, expected end): what
// needs a look (quiet, overdue) in amber. Ended: when it ended and how long it took.
export function workerState(w, now = Date.now()) {
  if (w.status === 'running') return progressParts(w, now).map((p) => `<span class="wp${p.warn ? ' w-warn' : ''}">${esc(p.text)}</span>`).join(' · ');
  if (isCutOff(w)) return `Cut off ${w.ended_at ? `at ${esc(stamp(w.ended_at, { time: true }))} ` : ''}by a Hermes restart · ran ${esc(workerTook(w))}`;
  return `Took ${esc(workerTook(w))}${w.total ? ` · ${Math.min(Number(w.done || 0), w.total)} of ${w.total} done` : ''}`;
}
// Under the task's title: one line per worker going now (and any a restart cut off in the last
// hour), so whether work is really happening shows without scrolling to where it was started.
export function workerStrip(ref, workers = [], now = Date.now()) {
  const shown = workers.filter((w) => w.kind !== 'cron_job' && (w.status === 'running' || (isCutOff(w) && now - (w.ended_at || 0) < 3600_000)));
  if (!shown.length) return '';
  const lines = shown.map((w) => `<a class="wline${attentionOf(w, now) ? ' warn' : ''}${isCutOff(w) ? ' cut' : ''}" href="/t/${esc(ref)}/${w.n}"><i class="wdot" aria-hidden="true"></i><span class="wl-body"><b>${esc(noRefs(w.title))}</b><span class="wl-state">${workerState(w, now)}</span></span>${I.chevron}</a>`).join('');
  if (shown.length <= 2) return `<div class="wstrip">${lines}</div>`;
  // Three or more: one line under the title that opens to the full list, so the chat stays in
  // view. Each helper still has its own card in the thread.
  const going = shown.filter((w) => w.status === 'running').length;
  const cut = shown.filter((w) => isCutOff(w)).length;
  const look = shown.filter((w) => attentionOf(w, now)).length;
  const state = [going ? `${going} running` : '', cut ? `${cut} cut off` : '', look ? `${look} need${look === 1 ? 's' : ''} a look` : ''].filter(Boolean).join(' · ');
  return `<details class="wstrip wgroup"><summary class="wline${look || cut ? ' warn' : ''}"><i class="wdot" aria-hidden="true"></i><span class="wl-body"><b>${shown.length} helpers</b><span class="wl-state">${state}</span></span>${I.chevron}</summary><div class="wg-list">${lines}</div></details>`;
}
const modelName = (m) => {
  const x = String(m || '').match(/opus|sonnet|haiku|fable/i);
  return x ? x[0][0].toUpperCase() + x[0].slice(1).toLowerCase() : '';
};
export const workerWho = (w) => `${whoLabel(w.kind)}${w.kind === 'claude_code' && modelName(w.model) ? ` (${modelName(w.model)})` : ''}`;
// "Now:" lines are narration: plain text, no trailing colon.
const nowText = (s) => plainText(s).replace(/[\s:]+$/, '');
// A scheduled check's next run (UK time), when its job has one.
const nextRun = (w) => {
  const ms = Date.parse(w.next_run_at || '');
  return w.status === 'scheduled' && ms ? `Next run ${stamp(ms, { time: true })}` : '';
};
const cronMeta = (w) =>
  isMissed(w) || unrunWords(w)
    ? esc(w.note)
    : w.status === 'running' || w.status === 'scheduled'
    ? [nextRun(w), `${w.status === 'running' ? 'Checking now · w' : nextRun(w) ? 'w' : 'W'}atching since ${stamp(w.started_at, { time: true })}`].filter(Boolean).join(' · ')
    : w.ended_at ? `Ran ${stamp(w.started_at, { time: true })} to ${stamp(w.ended_at, { time: true })}` : `Ran from ${stamp(w.started_at, { time: true })}`;
const workerTook = (w) => (w.started_at ? duration((w.ended_at || Date.now()) - w.started_at) : '');

// One card in the parent thread per worker, at the point it was started.
export function workerCard(ref, w) {
  const [cls, label] = pillOf(w);
  return `<li class="t-worker"><a class="wcard" href="/t/${esc(ref)}/${w.n}"><span class="w-ic">${I.spark}</span><span class="w-body"><span class="w-top"><b>${esc(workerWho(w))}</b><span class="pill ${cls}"><i></i>${label}</span></span><span class="w-title">${esc(noRefs(w.title))}</span>${
    w.status === 'running' && w.now_line ? `<span class="w-now">Now: ${esc(nowText(w.now_line))}</span>` : ''
  }<span class="w-meta">${w.kind === 'cron_job' ? cronMeta(w) : `${workerState(w)} · started ${timeTag(w.started_at, { cls: 'tm' })}`}</span></span></a></li>`;
}

// Runs of an attached scheduled check, as compact lines; quiet runs fold into a count.
// hrefOf(run): the run's link, asked only for the runs shown with one (looking
// up all 8,210 runs of a busy check, quiet ones included, was 2.8 s of CPU on each refresh).
function checkEntries(runs, hrefOf = (r) => r.href || `/run/${r.session_id}`) {
  const out = [];
  let quiet = [];
  const flush = () => {
    if (quiet.length) out.push({ ts: quiet[quiet.length - 1], html: `<li class="t-check">${plural(quiet.length, 'quiet check', 'quiet checks')}, last ${timeTag(quiet[quiet.length - 1], { cls: 'tm' })}</li>` });
    quiet = [];
  };
  for (const r of runs) {
    const ts = r.started_at * 1000;
    const line = plainText(String(r.final_text || '').split('\n').find((l) => l.trim()) || '');
    // Still going, or just ended and its result not read yet: not quiet (yet).
    if (!r.checked) {
      flush();
      out.push({ ts, html: `<li class="t-check"><a href="${esc(hrefOf(r))}" title="${fullStamp(ts)}">${stamp(ts, { time: true })} check:</a> running</li>` });
    } else if (!line || /^\[SILENT\]$/.test(line)) quiet.push(ts);
    else {
      flush();
      out.push({ ts, html: `<li class="t-check"><a href="${esc(hrefOf(r))}" title="${fullStamp(ts)}">${stamp(ts, { time: true })} check:</a> ${esc(line.length > 140 ? line.slice(0, 139) + '…' : line)}</li>` });
    }
  }
  flush();
  return out;
}

// Where an attached check's earlier runs are, above the newest ones the task page shows.
function earlierChecksEntry(ref, w, ts) {
  return { ts, html: `<li class="t-check">Earlier checks: <a href="/t/${esc(ref)}/${w.n}">all runs of ${esc(noRefs(w.title || 'this check'))}</a></li>` };
}

// " · 18:05" after a one-line row's words.
const sep = (ms) => (ms ? ` · ${timeTag(ms, { cls: 'tm' })}` : '');

// Under the request of a task the Ask box is still filing: what is happening to it, with the same
// moving dots as when its first run starts (public/task.js showTyping).
export const sortingHtml = (line) => `<li class="t-typing"><span class="avatar">${esc(names.assistant.slice(0, 1).toUpperCase())}</span><div class="typing" role="status"><span class="dots" aria-hidden="true"><i></i><i></i><i></i></span><span>${esc(line)}</span></div></li>`;

// The exchange a task filed from an Ask box reply continued, when the box had replies (tasks.request_thread).
function parseThread(t) {
  if (Array.isArray(t)) return t;
  try {
    const v = JSON.parse(t || '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

// A thread, drawn a step or message at a time (each yield is a place to stop), so a long one never holds the
// app's one thread from its first message to its last. threadHtml draws it in one go (short ones, tests);
// threadHtmlSoon lets everything else have its turn whenever it has worked for sliceMs.
export function threadHtml(items, opts) {
  const g = threadParts(items, opts);
  for (;;) {
    const r = g.next();
    if (r.done) return r.value;
  }
}
const SLICE_MS = 40;
export async function threadHtmlSoon(items, opts, { sliceMs = SLICE_MS } = {}) {
  const g = threadParts(items, opts);
  for (let from = performance.now(); ; ) {
    const r = g.next();
    if (r.done) return r.value;
    if (performance.now() - from < sliceMs) continue;
    // A timer, not setImmediate: that would run in the same pass (see turn in server.js).
    await new Promise((go) => setTimeout(go, 0));
    from = performance.now();
  }
}
// The threads of the pages that show one: a task's, a run's, a worker's and those of the runs it started.
export const taskThread = ({ task, items, requestFiles = [], workers = [], checks = [], resolve = null, going = 0, calls = '' }) =>
  threadHtmlSoon(items, { request: task.request, requestThread: task.request_thread, requestTs: task.created_at, requestFiles, ref: task.ref, workers, checks, resolve, going, calls });
export const runThread = ({ run, items, resolve }) => threadHtmlSoon(items, { openWork: true, resolve, calls: `/run/${encodeURIComponent(run.session_id)}/calls` });
export async function workerThreads(view) {
  const { task, w, items, started = [], resolve } = view;
  view.thread = await threadHtmlSoon(items, { openWork: true, userWho: 'Sent to it', avatar: w.kind === 'claude_code' ? 'C' : w.kind === 'codex' ? 'X' : '', actor: whoLabel(w.kind), resolve, calls: `/t/${encodeURIComponent(task.ref)}/${w.n}/calls` });
  for (const s of started) if (s.items) s.thread = await threadHtmlSoon(s.items, { openWork: true, actor: 'Run', userWho: 'Sent to it', resolve });
}

// going: when the run still going started, if its steps are shown here from its transcript (its
// live events are gone): its latest block of work reads as going, not finished.
function* threadParts(items, { request = '', requestThread = null, requestTs = 0, requestFiles = [], openWork = false, ref = '', workers = [], checks = [], userWho = '', avatar = '', actor = names.assistant, resolve = null, going = 0, calls = '' } = {}) {
  // Every message shows the files it names, in that message, even when a step showed them first
  // (a reply's picture used to sit only in the folded work above it). Work blocks show
  // each file once, and leave out any a message shows.
  const thread = toThread(items);
  const keyOf = (f) => {
    const d = resolve ? resolve(f) : null;
    return d && (d.id || d.url);
  };
  const isMessage = (it) => (it.kind === 'owner' && !it.brief) || (!['work', 'note', 'system', 'owner'].includes(it.kind) && !it.silent);
  const seen = new Set(thread.filter(isMessage).flatMap((it) => (it.files || []).map(keyOf)).filter(Boolean));
  const msgFiles = (list, text = '', r = resolve) => filesHtml(list, r, new Set(), { chipped: chippedIn(text, r) });
  // A work block's files are what its tools printed: the app's link to another task's picture
  // there (a check listing the inbox's thumbnails) is not this task's, so it isn't shown.
  const filesOf = (list) => filesHtml((list || []).filter((f) => !resolve?.(f)?.other), resolve, seen);
  const parts = [];
  let lastTs = 0;
  const push = (ts, html) => {
    lastTs = ts || lastTs;
    parts.push({ ts: lastTs, html });
  };
  const av = esc(avatar || names.assistant.slice(0, 1).toUpperCase());
  // Files sent with the request (Ask box, feedback): the task's own record of them, so they show
  // with the words even while the run they started is going (its transcript is not shown then).
  // Any the brief links to as well show once.
  const reqFiles = [...(requestFiles || []), ...(items.find((it) => it.kind === 'owner' && it.brief)?.files || [])];
  const reqFl = request || reqFiles.length ? msgFiles(reqFiles, request, ppl(resolve)) : '';
  // Filed from a reply in the Ask box: the exchange it continued comes first, as it was had.
  const earlier = parseThread(requestThread);
  earlier.forEach((m, i) => {
    if (m.who === 'owner') push(0, `<li class="t-owner"><div class="bubble">${i === 0 ? '<div class="who">In the Ask box</div>' : ''}${richText(m.text, ppl(resolve))}</div></li>`);
    else push(0, `<li class="t-assistant"><span class="avatar">${av}</span><div class="bwrap"><div class="bubble">${listed(richText(m.text, resolve))}</div></div></li>`);
  });
  if (request || reqFl) push(0, `<li class="t-owner"><div class="bubble"><div class="who">${earlier.length ? 'Your reply' : 'Your request'}</div>${request ? richText(request, ppl(resolve)) : ''}${reqFl}${timeTag(requestTs)}</div></li>`);
  const last = thread.at(-1);
  for (const it of thread) {
    yield;
    if (it.kind === 'work') push(it.start, yield* workParts(it, { open: openWork, calls, actor: it.agent || actor, files: filesOf(it.files), going: !!going && it === last && (it.end || it.start || 0) >= going - 3000 }));
    else if (it.kind === 'note') push(it.ts, `<li class="t-sys t-note">${esc(it.label)}${sep(it.ts)}</li>`);
    else if (it.kind === 'system') push(it.ts, `<li class="t-sys"><details><summary>${esc(it.label)}${sep(it.ts)}${I.chevron}</summary><pre>${esc(it.text)}</pre></details></li>`);
    else if (it.kind === 'owner' && it.brief) push(it.ts, `<li class="t-sys"><details><summary>${userWho ? 'Brief it was given' : 'Task brief'}${sep(it.ts)}${I.chevron}</summary><div class="brief">${richText(it.text, ppl(resolve))}</div></details></li>`);
    else if (it.kind === 'owner') {
      const who = it.via ? `Relayed from ${esc(it.via)}` : userWho ? esc(userWho) : '';
      const fl = msgFiles(it.files, it.text, ppl(resolve));
      // Sent now or Sent later: said on the message. One read by the going run says when
      // in its label, so no second time under it.
      const sent = it.sent ? `<div class="who sendstate sent-via">${it.sent.readAt ? I.check : I.send}<span>${esc(it.sent.text)}</span></div>` : '';
      push(it.ts, `<li class="t-owner${it.sent ? ' was-sent' : ''}"><div class="bubble">${who ? `<div class="who">${who}</div>` : ''}${sent}${it.text ? richText(it.text, ppl(resolve)) : ''}${fl}${it.sent?.readAt ? '' : timeTag(it.ts)}</div></li>`);
    } else if (it.silent) push(it.ts, `<li class="t-quiet">Finished quietly, nothing to report${sep(it.ts)}</li>`);
    else push(it.ts, `<li class="t-assistant"><span class="avatar"${it.agent ? ` title="${esc(it.agent)}"` : ''}>${it.agent ? esc(it.agent.slice(0, 1).toUpperCase()) : av}</span><div class="bwrap">${it.text ? `<div class="bubble">${listed(richText(it.text, resolve))}</div>` : ''}${msgFiles(it.files, it.text)}${timeTag(it.ts)}</div></li>`);
  }
  // Worker cards and check entries go in at their own time.
  const extra = [...workers.map((w) => ({ ts: w.started_at, html: workerCard(ref, w) })), ...checks];
  for (const e of extra.sort((x, y) => x.ts - y.ts)) {
    const i = parts.findIndex((p) => p.ts > e.ts);
    parts.splice(i < 0 ? parts.length : i, 0, e);
  }
  return parts.map((p) => p.html).join('');
}

export { checkEntries, earlierChecksEntry };

// The owner's messages sent while a run is going; they go to the assistant together when it finishes.
// Each can be changed (Edit), withdrawn (Cancel) or, while a run is going, pushed into it (Send now).
// One pushed into the run shows as sent until the run ends and the conversation shows it.
// A message waiting for its voice note to be typed up: it shows as sent, with the note
// playing from the server's copy, until it reaches the task. One that could not be sent says why.
function heldHtml(h) {
  const tm = h.created_at ? `<span class="tm"> · ${timeTag(h.created_at, { cls: 'tm' })}</span>` : '';
  const state = h.status === 'failed'
    ? `<div class="who sendstate">Not sent${tm}: ${esc(h.error || 'it could not be sent')}. <button type="button" class="retry" data-hretry="${esc(h.id)}">Try again</button></div>`
    : `<div class="who sendstate"><i class="spin"></i><span>Sent${tm} · ${h.files.some((f) => f.tstatus === 'pending') ? 'typing up the voice note' : 'on its way'}</span></div>`;
  const audio = h.files.filter((f) => f.kind === 'audio').map(audioCard).join('');
  const other = h.files.filter((f) => f.kind !== 'audio').map(fileChip).join('');
  return `<li class="t-owner ${h.status === 'failed' ? 'failed' : 'pending held'}" data-hid="${esc(h.id)}"><div class="bubble">${state}${h.text ? `<p>${esc(h.text)}</p>` : ''}${audio || other ? `<div class="files">${audio}${other}</div>` : ''}</div></li>`;
}

// mayChange(q): whether the person looking may edit, cancel or send it now (its author, the task's
// owner or an admin); the buttons show only to them.
export function queueHtml(queued, { running = false, resolve = null, held = [], mayChange = null } = {}) {
  return held.map(heldHtml).join('') + queued
    .map((q) => {
      const { words } = queuedParts(q.text);
      const shown = ownerBody(q.text.replace(/^\[Relayed from [^\]]+\] /, ''), resolve);
      // Queued: when it was written. Sent now: when that was pressed.
      const at = (q.steered_run && q.sent_at) || q.created_at;
      const tm = at ? `<span class="tm"> · ${timeTag(at, { cls: 'tm' })}</span>` : '';
      // Sent now and not yet read: the going run takes it the moment the step it is on finishes.
      if (q.steered_run) return `<li class="t-owner pending steered" data-qid="${q.id}"><div class="bubble"><div class="who sendstate"><i class="spin"></i><span>Sent now${tm} · ${esc(names.assistant)} reads it as soon as the current step finishes</span></div>${shown}</div></li>`;
      const acts = mayChange && !mayChange(q) ? '' : `<div class="qacts"><button type="button" data-qact="edit">Edit</button><button type="button" data-qact="cancel">Cancel</button>${running ? '<button type="button" data-qact="now">Send now</button>' : ''}</div>`;
      return `<li class="t-owner pending" data-qid="${q.id}" data-words="${esc(words)}"><div class="bubble"><div class="who sendstate">${I.clock}Queued${tm}</div>${shown}${acts}</div></li>`;
    })
    .join('');
}

// A chat on a computer keeps room beside it for a task opened from it (public/app.js openBeside):
// the chat stays where it was, the task opens on its right, and the edge between them can be dragged.
// On a phone a task opens on its own page as before.
export const chatSplit = (chatHtml) =>
  `<div class="chat-split">${chatHtml}<div class="beside-resize" data-beside-resize role="separator" aria-orientation="vertical" aria-label="Width of the task beside the chat (drag; double-click to reset)" tabindex="0" title="Drag to resize. Double-click to reset." hidden></div><section class="beside" id="beside" aria-label="Task beside the chat" hidden></section></div>`;

// The task fills the screen: pinned header, a thread that opens at its latest
// message (bottom-anchored scroll), and the composer.
export function taskDetail({ task, running, options, queued, mayChange = null, held = [], later = [], thread = '', labelling, error, retry = false, calm = false, workers = [], resolve = null, hasFiles = false, back = '/', top = null, chat = false, usage = null, slot = null, people = null, shown = null, member = false, reading = false }) {
  // A task a person works: its box writes on the task, not to the agent.
  const toWho = people?.worker?.type === 'person' ? (people.isWorker ? `Write to ${people.owner?.label || 'the owner'}` : `Write to ${people.worker.name}`) : `Message ${names.assistant} about this task`;
  const queueList = queueHtml(queued, { running, resolve, held, mayChange });
  const laterList = laterHtml(later);
  const solo = !reading && isSolo(task, { running, error, lists: [thread, queueList, laterList] });
  return `<div class="task${isDecision(task) ? ' has-decision' : ''}${solo ? ' solo' : ''}${chat ? ' chatview' : ''}" data-task-root data-ref="${esc(task.ref)}"${reading ? ' data-reading' : ''}>
  <header class="task-top" data-part="top">${top ?? taskTop(task, { running, options, hasFiles, back, usage, slot, workers, resolve, people, shown, member })}</header>
${hasDrawer(task) ? `  <script${nonceAttr()}>try{var r=document.currentScript.parentNode,b=r.querySelector('.decide-box[data-drawer-key]');if(b&&!r.classList.contains('solo')&&!('aside' in b.dataset)&&matchMedia('(max-width: 1099px)').matches&&localStorage.getItem('drawer-shut:'+r.dataset.ref)!==b.dataset.drawerKey)r.classList.add('drawer-open')}catch(e){}</script>\n` : ''}  <div class="qrun" data-qrun hidden><span class="qrun-l" role="status"><span class="qrun-done" data-qrun-done hidden>${I.done}<span>Done here</span></span><span class="qrun-n" data-qrun-n></span></span><button type="button" class="btn link" data-skip>Skip for now ${I.chevron}</button><button type="button" class="btn link" data-next hidden><span data-next-l>Next</span> ${I.chevron}</button></div>
  <div class="task-scroll" data-scroll><div class="task-flow">
    <p class="warn${calm ? ' calm' : ''}" data-part="err"${error ? '' : ' hidden'}${error && retry ? ' data-retry' : ''}>${esc(error || '')}</p>
    <ol class="thread" data-part="thread"${labelling ? ' data-labelling' : ''}>${thread}</ol>
    <ol class="thread" data-part="live"></ol>
    <ol class="thread" data-part="queue">${queueList}</ol>
    <ol class="thread" data-part="outbox"></ol>
    <ol class="thread" data-part="later">${laterList}</ol>
    ${reading ? '<p class="thread-wait" role="status"><i class="spin"></i>Getting the conversation…</p>' : ''}
    ${chat ? `<p class="chat-empty">Nothing said here yet. Ask about ${chatSubject(task)}, or give it work to do.</p>` : ''}
  </div></div>
  <div class="jump-wrap"><button type="button" class="jump" hidden>Jump to latest ${I.chevron}</button></div>
  <div class="drawer-foot"><button type="button" class="drawer-close" data-drawer="close">${I.chevron}<span>Close</span></button><a class="drawer-reply" href="/t/${esc(task.ref)}#reply" data-reply>${I.chat}<span class="dr-box">Reply</span><span class="dr-q">Answer</span></a></div>
  <form class="composer" method="post" action="/t/${esc(task.ref)}/message">
    <div class="attach-list" data-viewer-scope hidden></div>
    <label class="attach" aria-label="Attach files" title="Attach files">${I.clip}<input type="file" multiple hidden data-upload="/t/${esc(task.ref)}/upload"></label>
    <textarea name="text" rows="1" data-placeholder="${chat ? `Talk about ${chatSubject(task)}` : esc(toWho)}" placeholder="${chat ? `Talk about ${chatSubject(task)}` : qMode(task) ? qBoxText(task) : esc(toWho)}" aria-label="${chat ? `Talk about ${chatSubject(task)}` : esc(toWho)}" autocomplete="off"></textarea>
    ${laterControl()}<button type="button" class="mic" aria-label="Record a voice note" title="Record a voice note">${I.mic}</button><button class="send" aria-label="Send">${I.send}</button>
  </form>
</div>`;
}

// --- Routines --------------------------------------------------------------

const RUN_LABEL = { running: 'Running', done: 'Done', quiet: 'Quiet' };
// A routine's week on its row: how often it actually woke the agent, and what came of it.
function weekLine(w) {
  if (!w || !w.n) return '';
  const bits = [w.partial ? `${w.woke} of its last ${w.n} runs did work` : w.woke ? `${plural(w.woke, 'run', 'runs')} this week` : `${plural(w.n, 'check', 'checks')} this week, nothing to do`];
  if (w.reported) bits.push(`${w.reported} reported`);
  if (w.failed) bits.push(`<span class="warn-t">${w.failed} failed</span>`);
  return `<span class="meta-t" title="${w.partial ? 'Its latest runs on record' : 'Last 7 days'}: runs that woke the agent (the rest were skipped by a quick check, free)">${bits.join(' · ')}</span>`;
}
// The routine page's summary of the last 7 days.
function weekSummary(w) {
  if (!w || !w.n) return '';
  const parts = [];
  if (w.skipped) parts.push(`<b>${w.skipped}</b> skipped by its quick check (no model use)`);
  if (w.script) parts.push(`<b>${w.script}</b> plain script runs`);
  if (w.quiet) parts.push(`<b>${w.quiet}</b> woke with nothing to report`);
  if (w.reported) parts.push(`<b>${w.reported}</b> reported something`);
  if (w.failed) parts.push(`<b class="warn-t">${w.failed}</b> failed`);
  const perWake = w.cost >= 0.005 && w.woke ? ` · ${money(w.cost)}, about ${money(w.cost / w.woke)} each time it woke` : '';
  const prompt = w.prompt_chars >= 1000 ? `<span class="u-acct">Each run starts with ${Math.round(w.prompt_chars / 1000)}k characters of instructions.</span>` : '';
  const fail = w.lastFail ? `<span class="u-acct warn-t">Last failure ${clock(w.lastFail.at * 1000)}: ${esc(String(w.lastFail.error || w.lastFail.status || 'no detail').slice(0, 200))}</span>` : '';
  const when = w.partial ? `Since ${clock(w.since * 1000)}` : 'Last 7 days';
  return `<p class="u-total r-week">${when}: <b>${w.n}</b> runs: ${parts.join(', ')}${perWake}.${prompt}${fail}</p>`;
}

// A routine is Active while it is switched on and so expected to trigger again; otherwise it is
// Paused (can be switched back on) or Removed (its job is gone). A failed last run doesn't change
// that: it shows on the row as a warning.
export function routineState(tt) {
  if (tt.last_status === 'removed') return { key: 'removed', tab: 'off', cls: 'r-paused', label: 'Removed' };
  if (tt.cron_job_id && tt.enabled === 0) return { key: 'paused', tab: 'off', cls: 'r-paused', label: 'Paused' };
  return { key: 'active', tab: 'active', cls: 'r-ok', label: 'Active' };
}

// The Routines page's tabs (reworked on the owner's steer): what will trigger (Active,
// the default), what won't (Not active: paused or removed), and All. The choice lives in the URL.
export const ROUTINE_TABS = [
  ['active', 'Active', 'No routines are switched on.'],
  ['off', 'Not active', 'Every routine is active.'],
  ['all', 'All', 'No routines yet.'],
];
export const routineTab = (s) => (ROUTINE_TABS.some(([k]) => k === s) ? s : 'active');
const routinesHref = (slugs, status) => {
  const q = tagQuery(slugs);
  return `/routines${status === 'active' ? q : `${q ? `${q}&` : '?'}status=${status}`}`;
};

// Grouped by each routine's brand; the other tags show on the row. Tabs above filter by state.
export function routinesPage({ groups, tags = [], active = [], status = 'active', head = '' }) {
  const cur = routineTab(status);
  const slugs = active.map((t) => t.slug);
  if (head && active[0]) {
    const own = groups.filter((g) => g.brand.slug === active[0].slug);
    const shared = groups.filter((g) => g.brand.slug !== active[0].slug).flatMap((g) => g.types);
    groups = [...own, ...(shared.length ? [{ brand: { slug: '', name: 'Shared with other workspaces' }, types: shared }] : [])];
  }
  const keyed = groups.map((g) => ({ ...g, types: g.types.map((tt) => ({ tt, st: routineState(tt) })), jobs: (g.jobs || []).map((j) => ({ ...j, tab: j.on ? 'active' : 'off' })) }));
  const counts = { all: 0 };
  for (const g of keyed) for (const tab of [...g.types.map((x) => x.st.tab), ...g.jobs.map((j) => j.tab)]) (counts.all++, (counts[tab] = (counts[tab] || 0) + 1));
  const tabs = ROUTINE_TABS.map(([k, label]) => {
    const n = counts[k] || 0;
    return `<a class="tab tab-r${k}${n ? '' : ' zero'}" role="tab" href="${routinesHref(slugs, k)}" data-rtab="${k}" id="rtab-${k}" aria-controls="rpanel-${k}" aria-selected="${k === cur}"${k === cur ? '' : ' tabindex="-1"'}><span class="tab-l" data-l="${esc(label)}">${esc(label)}</span><span class="tab-n">${n}</span></a>`;
  }).join('');
  const panels = ROUTINE_TABS.map(([k, , empty]) => {
    const shown = keyed.map((g) => ({ ...g, types: k === 'all' ? g.types : g.types.filter(({ st }) => st.tab === k), jobs: k === 'all' ? g.jobs : g.jobs.filter((j) => j.tab === k) })).filter((g) => g.types.length || g.jobs.length);
    const body = shown.length ? routineGroups(shown, active, k) : `<p class="empty tab-empty">${active.length ? (k === 'all' ? 'No routines with these tags.' : 'None with these tags.') : empty}</p>`;
    return `<section class="tabpanel" role="tabpanel" id="rpanel-${k}" data-rpanel="${k}" aria-labelledby="rtab-${k}"${k === cur ? '' : ' hidden'}>${body}</section>`;
  }).join('');
  return `<div class="widepage">${head || `${filterBar(active, '/routines')}<div class="head-row"><h1 class="headline">Routines</h1>${filterLink(tags, active, '/routines')}</div>`}${counts.all ? `<div class="tabs-fit"><nav class="tabs r-tabs" role="tablist" aria-label="Routines by status" data-rtabs>${tabs}</nav></div>${panels}` : `<p class="empty">${active.length ? 'No routines with these tags.' : 'No routines yet.'}</p>`}</div>`;
}

function routineGroups(groups, active, tab) {
  return groups
    .map(
      (g) =>
        `<section class="sec"><h2 class="sec-h">${g.brand.key ? mono(g.brand.key) : ''}${esc(g.brand.name)}</h2><div class="rows">${g.types
          .map(({ tt, st }) => {
            return `<a class="row" href="${esc(routineHref(tt))}"><span class="row-body"><span class="row-title">${esc(noRefs(tt.name))}</span><span class="row-meta">${st.key === 'active' && Date.parse(tt.next_run_at || '') ? `<span class="meta-t r-next" title="When it is next due to run">Next ${esc(comingWhen({ kind: 'routine', at: Date.parse(tt.next_run_at) }, Date.now()).replace(/^To/, 'to'))}</span>` : ''}${st.key === 'active' && tt.last_status === 'error' ? '<span class="meta-t warn-t">Last run failed</span>' : ''}${tt.last ? `<span class="meta-t" title="Last ran">${st.key === 'active' ? 'ran ' : ''}${when(tt.last)}</span>` : ''}${tt.agent_name ? `<span class="meta-t">${esc(tt.agent_name)}</span>` : ''}${tt.week_cost >= 0.005 ? `<span class="meta-t used" title="Used in the last 7 days, at API prices">${money(tt.week_cost)} this week</span>` : ''}${weekLine(tt.week_outcomes)}${wsMarks(tt.tags, { skip: g.brand.slug, hide: active.map((a) => a.slug) })}</span></span>${st.key === 'active' ? '' : `<span class="pill ${st.cls}"><i></i>${st.label}</span>`}</a>`;
          })
          .join('')}${g.jobs.map((j) => `<div class="rep-row"><a class="row-title" href="/t/${esc(j.task.ref)}">${esc(noRefs(j.task.title))}</a>${j.html(`${tab}-`)}</div>`).join('')}</div></section>`,
    )
    .join('');
}

// A routine's page: the routine at a glance, its chat, and its runs. Each run that woke
// the agent is a task of its own (runtasks.js) and opens as one; quick checks that found nothing
// new are counted and listed by time. On a computer the chat sits beside this column; on a phone
// it opens from the Chat row.
export function routineColumn({ type, runs = [], skips = [], tasks = [], usage = null, week = null, chat = false, nowMs = Date.now() }) {
  const st = routineState({ ...type, last: type.last_run_at });
  const meta = type.cron_job_id
    ? [esc(scheduleOf(type)), type.last || type.last_run_at ? `last run ${clock(type.last || Date.parse(type.last_run_at))}` : '', type.next_run_at ? `next ${clock(Date.parse(type.next_run_at))}` : ''].filter(Boolean).join(' · ')
    : 'Repeating task';
  const used = usage && usage.tokens > 0
    ? `<p class="u-total"><b>${money(usage.cost)}</b> in the last 7 days · ${plural(usage.runs, 'session', 'sessions')} · ${tokens(usage.tokens)}${usage.accounts?.length ? `<span class="u-acct">${accountsLine(usage.accounts)}</span>` : ''}</p>`
    : '';
  const chatRow = `<a class="ov-chat r-chat${chat ? ' sel' : ''}" href="${esc(routineHref(type, { chat: true }))}"><span class="ov-chat-ic">${I.chat}</span><span class="ov-chat-b"><b>Chat about this routine</b><span>What it does, how it's going and changes to it</span></span>${I.chevron}</a>`;
  const rows = runs.map((r) => runTaskRow(r, nowMs)).join('');
  const skipped = skips.length
    ? `<details class="fold r-skips"><summary>${plural(skips.length, 'quick check', 'quick checks')} found nothing new (no model use)${I.chevron}</summary><p class="r-skip-list">${skips.map((at) => esc(clock(at * 1000))).join(' · ')}</p></details>`
    : '';
  return `<div class="routine-col"><div class="crumb">${type.brand?.slug ? `<a href="/w/${esc(type.brand.slug)}">${esc(type.brand.name)}</a><span>/</span><a href="/routines${tagQuery([type.brand.slug])}">Routines</a>` : '<a href="/routines">Routines</a>'}</div>
  <div class="title-row"><h1>${esc(noRefs(type.name))}</h1><span class="pill ${st.cls}"><i></i>${st.label}</span></div>
  ${pillsOf(type).length ? `<div class="tag-row">${tagPills(pillsOf(type), { link: true })}</div>` : ''}
  <p class="sub">${type.agent_name ? `${esc(type.agent_name)} · ` : ''}${meta}</p>
  ${type.cron_job_id && !type.agent_name ? routinePrio(type) : ''}
  ${used}
  ${weekSummary(week)}
  ${type.last_status === 'error' && type.last_error ? `<p class="warn">Last run failed: ${esc(type.last_error)}</p>` : ''}
  ${chatRow}
  ${tasks.length ? `<section class="sec"><h2 class="sec-h">Tasks</h2><div class="rows">${tasks.map((t) => taskRow(t, { pillShown: true })).join('')}</div></section>` : ''}
  <section class="sec r-runs"><h2 class="sec-h">Runs</h2>${rows ? `<div class="rows">${rows}</div>` : `<p class="empty">${skips.length ? 'No run has woken the agent in the last 7 days.' : 'No runs yet.'}</p>`}${skipped}</section></div>`;
}

// One run of a routine, as the task it is: when, what it used, what it reported, what woke it.
// It keeps its run's outcome as its pill until the owner writes in it; then it shows its task status.
const RUN_PILL = { running: 'rs-running', quiet: 'rs-quiet', reported: 'rs-done', script: 'rs-done', failed: 'rs-failed', skipped: 'rs-quiet', done: 'rs-done' };
const RUN_PILL_LABEL = { running: 'Running', quiet: 'Nothing to report', reported: 'Reported', script: 'Script ran', failed: 'Failed', skipped: 'Nothing new', done: 'Finished' };
function runTaskRow(r) {
  const own = r.talked || r.status !== (r.run_kind === 'running' ? 'working' : 'done');
  const line = r.status === 'needs_you' && r.needs ? r.needs : r.summary;
  const quietLine = !own && (r.run_kind === 'quiet' || r.run_kind === 'skipped');
  const why = r.run_trigger && r.run_kind !== 'failed' ? `<span class="row-line r-why">Woke for: ${esc(String(r.run_trigger).slice(0, 140))}</span>` : '';
  const pillHtml = own ? pill(r.status) : `<span class="pill ${RUN_PILL[r.run_kind] || 'rs-done'}"><i></i>${RUN_PILL_LABEL[r.run_kind] || 'Finished'}</span>`;
  return `<a class="row run-${esc(r.run_kind || 'done')}${r.updated_at > (r.seen_at || 0) ? ' unseen' : ''}" href="/t/${esc(r.ref)}" data-task="${esc(r.ref)}"><span class="row-body"><span class="row-title">${r.updated_at > (r.seen_at || 0) ? '<i class="new-dot" title="New since you looked"></i>' : ''}${esc(clock(r.created_at))}${r.run_cost >= 0.005 ? `<span class="used" title="What this run used, at API prices"> · ${money(r.run_cost)}</span>` : ''}</span>${
    line && !quietLine ? `<span class="row-line">${esc(plainText(line).slice(0, 200))}</span>` : ''
  }${why}${thumbStrip(r.thumbs || [])}</span>${pillHtml}</a>`;
}

// The header of a routine's chat.
export function routineChatTop({ type }) {
  const next = Date.parse(type.next_run_at || '');
  const sub = [type.agent_name, scheduleOf(type), next ? `next ${clock(next)}` : ''].filter(Boolean).map(esc).join(' · ');
  return `<div class="task-head"><a class="back" href="${esc(routineHref(type))}" aria-label="Back to the routine">${I.back}</a><nav class="crumb"><a href="/routines">Routines</a><span>/</span><a href="${esc(routineHref(type))}">${esc(noRefs(type.name))}</a></nav></div>
  <div class="title-row"><h1 title="${esc(noRefs(type.name))}">Chat: ${esc(noRefs(type.name))}</h1></div>
  ${sub ? `<p class="sub r-chat-sub">${sub}</p>` : ''}`;
}

export function runPage(view) {
  const { run, thread = '', labelling, error, retry = false } = view;
  const st = cronRunState(run);
  return `<div class="task runview">
  ${runTop(view)}
  <div class="task-scroll" data-scroll><div class="task-flow">
    ${error ? `<p class="warn" data-run-err${retry ? ' data-retry' : ''}>${esc(error)}</p>` : ''}
    <ol class="thread" data-run-thread data-sid="${esc(run.session_id)}"${labelling ? ' data-labelling' : ''}${error && retry ? ' data-retry' : ''}${st === 'running' ? ' data-live' : ''}>${thread}</ol>
  </div></div>
</div>`;
}

// A run page's header (its own part, so a run still going refreshes its pill and figures).
export function runTop({ type, run, usage = null, back = null }) {
  const st = cronRunState(run);
  // A run of a routine goes back to its routine; any other run (one-off, chat, helper) to its group in Runs.
  const crumb = type.id
    ? `<a class="back" href="${esc(routineHref(type))}" aria-label="Back to ${esc(noRefs(type.name))}">${I.back}</a><nav class="crumb"><a href="/routines">Routines</a><span>/</span><a href="${esc(routineHref(type))}">${esc(noRefs(type.name))}</a></nav>`
    : `<a class="back" href="${esc(back?.href || '/runs')}" aria-label="Back">${I.back}</a><nav class="crumb"><a href="/runs">Runs and limits</a>${back ? `<span>/</span><a href="${esc(back.href)}">${esc(back.title)}</a>` : ''}</nav>`;
  const used = usage && usage.tokens > 0 ? ` · ${money(usage.cost)} · ${tokens(usage.tokens)}${usage.sessions > 1 ? ` across ${usage.sessions} sessions` : ''}${usage.accounts?.length ? ` (${accountsLine(usage.accounts)})` : ''}` : '';
  return `<header class="task-top">
    <div class="task-head">${crumb}</div>
    <div class="title-row"><h1 title="${esc(noRefs(type.name))}">${esc(noRefs(type.name))}</h1><span class="pill rs-${st}"><i></i>${RUN_LABEL[st]}</span></div>
    <p class="run-when">${run.agent_name ? `${esc(run.agent_name)} · ` : ''}${clock(run.started_at * 1000)}${used}</p>
  </header>`;
}

// A worker's own page: the brief it was given, its steps, its result. No composer:
// the owner talks to the assistant in the parent task.
export function workerPage({ task, w, items, thread = '', runs = [], labelling, error, proc = null, started = [] }) {
  const [cls, label] = pillOf(w);
  const hasBrief = items.some((it) => it.kind === 'owner');
  // A background process with no brief says what it runs instead: the script's own description and its command.
  const what = !hasBrief && !w.brief && proc && (proc.about || proc.command)
    ? `<li class="t-sys"><details><summary>What it runs${I.chevron}</summary>${proc.about ? `<div class="brief">${richText(proc.about)}</div>` : ''}${proc.command ? `<pre class="p-cmd">${esc(proc.command)}</pre>` : ''}</details></li>`
    : '';
  const brief = !hasBrief && w.brief ? `<li class="t-sys"><details><summary>Brief it was given${I.chevron}</summary><div class="brief">${richText(w.brief)}</div></details></li>` : what;
  const procHtml = w.kind === 'process' ? processParts(w, proc, started, items.length > 0) : '';
  const body =
    w.kind === 'cron_job'
      ? runs.length
        ? `<div class="rows">${runs
            .map((r) => {
              const line = plainText(r.final_text || '');
              return `<a class="row" href="${esc(r.href || `/run/${r.session_id}`)}"><span class="row-body"><span class="row-title">${clock(r.started_at * 1000)}</span>${line && line !== '[SILENT]' ? `<span class="row-line">${esc(line.slice(0, 160))}</span>` : '<span class="row-meta">Quiet</span>'}</span></a>`;
            })
            .join('')}</div>`
        : '<p class="empty">No runs since it was attached.</p>'
      : `<ol class="thread" data-worker-thread data-src="/t/${esc(task.ref)}/${w.n}/partial"${w.status === 'running' || labelling ? ' data-live' : ''}>${brief}${thread}${
          w.note ? `<li class="t-quiet">Note: ${esc(w.note)}</li>` : ''
        }${procHtml}</ol>`;
  return `<div class="task runview">
  <header class="task-top">
    <div class="task-head"><a class="back" href="/t/${esc(task.ref)}" aria-label="Back to the task">${I.back}</a><nav class="crumb"><a href="/t/${esc(task.ref)}">${esc(task.title)}</a><span>/</span><span>${esc(workerWho(w))}</span></nav></div>
    <div class="title-row"><h1 title="${esc(noRefs(w.title))}">${esc(noRefs(w.title))}</h1><span class="pill ${cls}"><i></i>${label}</span></div>
    <p class="run-when">${esc(workerWho(w))} · ${w.kind === 'cron_job' ? `${isMissed(w) || unrunWords(w) ? `${esc(w.note)} · ` : nextRun(w) ? `${nextRun(w).replace(/^N/, "n")} · ` : ''}watching since ${stamp(w.started_at, { time: true })}` : `${workerState(w).replace(/^[A-Z]/, (c) => c.toLowerCase())} · started ${stamp(w.started_at, { time: true })}`}</p>
    ${w.status === 'running' && w.last_item ? `<p class="run-when w-live">Latest progress: ${esc(itemText(w.last_item))}</p>` : ''}
  </header>
  <div class="task-scroll" data-scroll><div class="task-flow">
    ${error ? `<p class="warn">${esc(error)}</p>` : ''}
    ${body}
  </div></div>
</div>`;
}

// The rest of a background process's page, after its own steps: the Hermes runs it
// started (newest few with their steps, each linking to its own page), what it is running now,
// and the last lines of its output. Only what its host can show; nothing is stored here.
function processParts(w, proc, started, hasSteps) {
  if (!proc) return '';
  if (proc.error) return `<li class="t-quiet">${esc(proc.error)}</li>`;
  const out = [];
  for (const s of started) {
    const r = s.run;
    const state = r.running === true ? ['rs-running', 'Running'] : r.running === false || r.ended_at || r.last_active ? ['r-ok', 'Finished'] : ['rs-running', 'Starting'];
    out.push(`<li class="t-runhead"><a href="${esc(s.href || r.href || `/run/${r.session_id}`)}"><span>Run it started · ${esc(stamp((r.started_at || 0) * 1000, { time: true }))}${r.title ? ` · ${esc(noRefs(r.title))}` : ''}</span><span class="pill ${state[0]}"><i></i>${state[1]}</span></a></li>`);
    if (s.thread) out.push(s.thread);
  }
  if (proc.now_running?.length) out.push(`<li class="t-quiet">Running now: ${proc.now_running.map(esc).join(', ')}</li>`);
  for (const o of proc.output || []) {
    const when = o.mtime ? `· updated ${esc(stamp(o.mtime * 1000, { time: true }))}` : '';
    out.push(`<li class="t-sys t-out"><details open><summary><span>Output · ${esc(o.name)}${when ? ` <span class="o-when">${when}</span>` : ''}</span>${I.chevron}</summary><pre data-tail title="${esc(o.path || '')}">${(o.lines || []).map((l) => `<span class="ln">${esc(l)}</span>`).join('')}</pre></details></li>`);
  }
  if (!out.length && !hasSteps) {
    out.push(
      proc.found === false
        ? `<li class="t-quiet">This run ended before its output was being recorded, so only when it ran is known.</li>`
        : `<li class="t-quiet">${w.status === 'running' ? 'No output yet. It shows here as soon as it writes any.' : 'It wrote no output.'}</li>`,
    );
  }
  return out.join('');
}

// The Find page: the same search as the box over every page, with every result, the
// results following the typing (public/search.js). With a filter, only tasks with those tags.
export function searchPage({ q, found, active = [] }) {
  const tags = active.length ? `<input type="hidden" name="tags" value="${esc(active.map((t) => t.slug).join(','))}">` : '';
  return `<div class="listpage findpage" data-find>${filterBar(active, `/search`)}<h1 class="headline">Search</h1>
  <form action="/search" method="get" class="search find-box" role="search">${I.search}<input type="search" name="q" value="${esc(q)}" placeholder="Search tasks, projects and notes" aria-label="Search" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search" role="combobox" aria-expanded="true" aria-controls="find-results" aria-autocomplete="list">${tags}</form>
  <div class="find-results sr-list" id="find-results" role="listbox" aria-label="Results" data-state="${found.empty ? 'empty' : found.results.length ? 'results' : 'none'}">${resultsHtml(found, { q, all: true, idp: 'find' })}</div></div>`;
}

// The Asks page: every conversation from the Ask box, newest first, each question with its answer,
// or the task it became, or why it got none. Searchable (questions, answers and task titles); `one`
// shows just the conversation an ask link points at. more: the time to show older ones from.
export function asksPage({ q = '', threads = [], more = null, one = false, before = null }) {
  const who = names.assistant;
  const item = (a) => {
    const words = a.text ? richText(a.text) : '';
    const files = a.label ? `<span class="q-files">${words ? ' · ' : ''}${esc(a.label)}</span>` : '';
    const task = a.ref ? `<a class="ah-task" href="/t/${esc(a.ref)}" data-task="${esc(a.ref)}">${a.answer ? 'Task' : 'Became the task'}: ${esc(a.title || a.ref)}</a>` : '';
    const out = a.answer
      ? `<div class="ah-a"><span class="a-who">${esc(who)}</span>${richText(a.answer)}${task}</div>`
      : a.state === 'filed'
        ? `<div class="ah-a ah-note">${task}</div>`
        : a.state === 'waiting'
          ? `<div class="ah-a ah-note">${esc(who)} is still answering this.</div>`
          : `<div class="ah-a ah-note">No answer: ${esc(a.error || `${who} could not take this.`)}</div>`;
    return `<li class="ah-item" id="a-${esc(a.id)}"><div class="ah-q"><span class="ah-when">${esc(stamp(a.started, { time: true }))}</span><div class="ah-words">${words}${files}</div></div>${out}</li>`;
  };
  const list = threads.map((t) => `<section class="ah-thread"><ol class="ah-list">${t.asks.map(item).join('')}</ol></section>`).join('');
  const none = q ? `<p class="ah-none">Nothing you asked matches “${esc(q)}”.</p>` : `<p class="ah-none">Nothing asked yet.</p>`;
  const older = more ? `<a class="btn secondary ah-more" href="/asks?${new URLSearchParams({ ...(q ? { q } : {}), before: String(more) })}">Older asks</a>` : '';
  const head = one
    ? `<p class="ah-back"><a href="/asks">All asks</a></p>`
    : `<form action="/asks" method="get" class="search find-box" role="search">${I.search}<input type="search" name="q" value="${esc(q)}" placeholder="Search questions and answers" aria-label="Search asks" autocomplete="off" autocapitalize="off" spellcheck="false" enterkeyhint="search"></form>${before ? '<p class="ah-back"><a href="/asks">Newest asks</a></p>' : ''}`;
  return `<div class="widepage asks-page"><h1 class="headline">Asks</h1>${head}<div class="ah-threads">${list || none}</div>${older}</div>`;
}

// Share to TechTeamUp: what came from the phone's share menu and where it goes. Filled in
// by public/share.js from the share kept on the phone, or from `data` when the server took it in.
const PLUS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
const CHECK_MARK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>';
export function sharePage(data = null) {
  const json = data ? JSON.stringify(data).replace(/</g, '\\u003c') : '';
  return `<div class="widepage share" data-share>
<h1 class="headline">Share</h1>
<div class="share-what"><textarea class="share-text" rows="1" placeholder="Add a note" aria-label="Words to send" enterkeyhint="enter"></textarea><div class="share-files" hidden></div></div>
<p class="share-note" role="status" hidden></p>
<div class="search share-find">${I.search}<input type="search" placeholder="Find a task" aria-label="Find a task" autocomplete="off" enterkeyhint="search"></div>
<div class="share-list" role="listbox" aria-label="Send to">
${((c) => (c?.length > 1 ? c : [null]))(viewer()?.teams?.choices()).map((t) => `<button type="button" class="share-opt share-new" role="option" aria-selected="false" data-ask${t ? ` data-team="${t.id}"` : ''}><span class="so-plus">${PLUS}</span><span class="so-t"><span class="so-name">New ask${t ? ` for ${esc(t.name)}` : ''}</span></span><span class="so-mark">${CHECK_MARK}</span></button>`).join('')}
<div class="share-tasks"></div>
</div>
<div class="share-bar"><button type="button" class="btn primary share-send" disabled><span>Pick a task</span></button></div>
${json ? `<script type="application/json" id="share-data">${json}</script>` : ''}
<script type="module" src="${asset('share.js')}"></script>
</div>`;
}

// Everything in a task (and its workers), sorted by why it is there, newest first in each part,
// every file with its name and when it was last named, so the latest is plain to see:
//  - On the card: what the task's current question or review is about (what to look at now).
//  - In the conversation: what the owner sent and what the assistant sent them.
//  - Made while working: files the work made (screenshots, drafts, exports) but never sent.
//  - Found while working: what tools came across (research pages, search results, links in a
//    page that was read), folded away, as it is reference, not something made for the owner.
// A file named in several places shows once, in the first of these it belongs to.
const LIB = [
  ['card', 'On the card'],
  ['chat', 'In the conversation'],
  ['made', 'Made while working'],
  ['seen', 'Found while working'],
];
const LIB_RANK = Object.fromEntries(LIB.map(([k], i) => [k, i]));
const libKey = (d) => d && (d.id || (d.fileId ? `g:${d.kind}:${d.fileId}` : d.url));
export function fileLibrary(task, list, resolve) {
  const byKey = new Map();
  const put = (d, group, ts, who) => {
    const key = libKey(d);
    if (!key) return;
    const was = byKey.get(key);
    if (!was) return byKey.set(key, { d, group, ts, who, newest: ts });
    was.newest = Math.max(was.newest || 0, ts || 0);
    if (LIB_RANK[group] < LIB_RANK[was.group]) Object.assign(was, { group, ts, who });
    else if (group === was.group && (ts || 0) > (was.ts || 0)) Object.assign(was, { ts, who });
  };
  for (const f of list || []) {
    // As on the card and under steps: another task's file that only a tool printed isn't this task's.
    // A file one of its helpers made for another task (elsewhere) is left out whoever names it.
    if (f.elsewhere) continue;
    const d = resolve(f);
    if (!d || (d.other && f.from === 'call')) continue;
    if (f.from === 'owner') put(d, 'chat', f.ts || 0, 'From you');
    else if (f.from === 'assistant') put(d, 'chat', f.ts || 0, `From ${names.assistant}`);
    // A tool's output: a file on disk or in the app is something the work made; a link is
    // something it came across (a page read, a search result).
    else put(d, f.type === 'link' ? 'seen' : 'made', f.ts || 0, '');
  }
  const text = [task?.needs, task?.context, task?.result, task?.purpose].filter(Boolean).join('\n');
  if (text) {
    for (const f of extractFiles(text, { appBase: names.baseUrl })) {
      const d = resolve(f);
      if (!d || d.other) continue;
      const was = byKey.get(libKey(d));
      put(d, 'card', was?.newest || 0, '');
    }
  }
  const parts = Object.fromEntries(LIB.map(([k]) => [k, []]));
  for (const it of byKey.values()) parts[it.group].push(it);
  for (const k of Object.keys(parts)) parts[k].sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return parts;
}

// One file as a row of the library: a preview (picture, first page, or its type), its name, and
// what it is, when, and who sent it. Opens in the app's viewer like everywhere else.
function libraryRow({ d, ts, who }, nowMs) {
  const when = ts ? timeTag(ts, { cls: 'fwhen', nowMs }) : '';
  const meta = (what) => [what, when, who ? esc(who) : ''].filter(Boolean).join(' · ');
  if (d.kind === 'audio') return audioCard(d);
  if (d.kind === 'image') return `<a class="fcard frow k-image" href="/files/${d.id}" data-viewer data-fid="${d.id}" data-name="${esc(d.name)}"><img class="fthumb" src="/files/${d.id}/thumb" alt="" loading="lazy"><span class="fbody"><span class="fname" title="${esc(d.name)}">${esc(d.name)}</span><span class="fmeta">${meta('Picture')}</span></span></a>`;
  if (d.kind === 'video') return `<button type="button" class="fcard frow k-video" data-video="/files/${d.id}" data-fid="${d.id}" aria-label="Play ${esc(d.name)}"><img class="fthumb" src="/files/${d.id}/thumb" alt="" loading="lazy"><span class="fbody"><span class="fname" title="${esc(d.name)}">${esc(d.name)}</span><span class="fmeta">${meta('Video')}</span></span></button>`;
  if (d.kind === 'pdf') return `<a class="fcard frow" href="/files/${d.id}" data-viewer data-kind="pdf" data-name="${esc(d.name)}" data-fid="${d.id}"><img class="fthumb" src="/files/${d.id}/thumb" alt="" loading="lazy"><span class="fbody"><span class="fname" title="${esc(d.name)}">${esc(d.name)}</span><span class="fmeta">${meta('PDF')}</span></span></a>`;
  if (d.kind === 'doc') return `<a class="fcard frow" href="/files/${d.id}?download=1" data-fid="${d.id}"><span class="ficon ftype">${esc(EXT_LABEL(d.name))}</span><span class="fbody"><span class="fname" title="${esc(d.name)}">${esc(d.name)}</span><span class="fmeta">${meta('Download')}</span></span></a>`;
  if (d.kind === 'youtube') return `<a class="fcard frow" href="${esc(d.url)}" target="_blank" rel="noopener"><img class="fthumb" src="https://i.ytimg.com/vi/${encodeURIComponent(d.id)}/mqdefault.jpg" alt="" loading="lazy" referrerpolicy="no-referrer"><span class="fbody"><span class="fname" title="${esc(d.title)}">${esc(d.title)}</span><span class="fmeta">${meta('YouTube')}</span></span></a>`;
  const [icon, label] = LINK_META[d.kind] || ['Link', 'Link'];
  return `<a class="fcard frow" href="${esc(d.url)}" target="_blank" rel="noopener" title="${esc(linkHover(d))}"><span class="ficon ftype g-${esc(d.kind)}">${icon}</span><span class="fbody"><span class="fname">${esc(d.title)}</span><span class="fmeta">${meta(d.unreadable && !d.given ? `${label} · name not readable` : label)}</span></span></a>`;
}

export function filesPage({ task, list, resolve, nowMs = Date.now() }) {
  const parts = resolve ? fileLibrary(task, list, resolve) : {};
  const section = ([k, title]) => {
    const rows = parts[k] || [];
    if (!rows.length) return '';
    const body = `<div class="files flib">${rows.map((it) => libraryRow(it, nowMs)).join('')}</div>`;
    const head = `${esc(title)} <span class="flib-n">${rows.length}</span>`;
    // Found while working is reference, not made for the owner: folded unless it is all there is.
    if (k === 'seen' && LIB.some(([o]) => o !== 'seen' && parts[o]?.length)) return `<details class="flib-part" data-part="${k}"><summary><h2>${head}</h2></summary>${body}</details>`;
    return `<section class="flib-part" data-part="${k}"><h2>${head}</h2>${body}</section>`;
  };
  const html = LIB.map(section).join('');
  return `<div class="task runview">
  <header class="task-top"><div class="task-head"><a class="back" href="/t/${esc(task.ref)}" aria-label="Back to the task">${I.back}</a><nav class="crumb"><a href="/t/${esc(task.ref)}">${esc(task.title)}</a><span>/</span><span>Files</span></nav></div>
  <div class="title-row"><h1>Files</h1></div></header>
  <div class="task-scroll files-page"><div class="task-flow">${html || '<p class="empty">No files in this task yet.</p>'}</div></div>
</div>`;
}

// Passwords typed on this page would cross the internet unencrypted (plainhttp.js): say so, and how
// to fix it.
export const plainHttpWarning = (plain) => (plain ? '<p class="warn" role="alert" data-plain-http>This page was opened over plain http from the internet, so a password typed here travels unencrypted and can be read on the way. Put HTTPS in front of the app first: <a href="https://techteamup.com/docs/security/#https" target="_blank" rel="noopener">techteamup.com/docs/security</a>.</p>' : '');

export function loginPage({ error = '', next = '/', email = '', noOwner = false, plain = false, mailOn = false }) {
  return `<!doctype html>
<html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
${themeBoot()}
<meta name="color-scheme" content="light dark">
<title>Sign in · TechTeamUp</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/static/brand/ttu-icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/static/brand/apple-touch-icon.png">
<link rel="stylesheet" href="${asset('app.css')}">${brandStyle()}
</head><body class="p-login">${signedOut()}
<main class="login">
  ${doorLogo()}
  ${inApp() ? CHANGE_SERVER_LOGIN : ''}
  ${plainHttpWarning(plain)}
  ${noOwner ? '<p class="warn">No admin login yet. Open the setup link the install printed (its one-time code is also in the file setup-code beside the database).</p>' : ''}
  <form method="post" action="/login" class="login-form">
    <input type="hidden" name="next" value="${esc(next)}">
    <label>Email<input name="email" type="email" autocomplete="username" value="${esc(email)}" required autofocus></label>
    <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
    ${error ? `<p class="warn" role="alert">${esc(error)}</p>` : ''}
    <button class="btn primary">Sign in</button>
  </form>
  ${noOwner ? '' : mailOn ? '<p class="login-alt"><a href="/forgot">Forgot your password?</a></p>' : '<p class="login-alt">Forgot your password? Ask an admin to set a new one (Admin settings, People).</p>'}
</main>
</body></html>`;
}

// Forgot password (Email connected): asks for the email, then says a link is on its way if that
// email has a login. Without Email: says who can help.
function doorPage(title, inner, plain = false) {
  return `<!doctype html>
<html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
${themeBoot()}
<meta name="color-scheme" content="light dark">
<title>${esc(title)} · TechTeamUp</title>
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/static/brand/ttu-icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/static/brand/apple-touch-icon.png">
<link rel="stylesheet" href="${asset('app.css')}">${brandStyle()}
</head><body class="p-login">
<main class="login">
  ${doorLogo()}
  ${plainHttpWarning(plain)}
  ${inner}
</main>
</body></html>`;
}
// After Delete my account: signed out, on a public page.
export const accountDeletedPage = () => doorPage('Account deleted', signedOut() + '<h1 class="login-h">Your account has been deleted</h1><p class="login-alt">Your sign-in, settings and devices are gone from this TechTeamUp.</p><p class="login-alt"><a href="/login">Sign in with another account</a></p>');
export function forgotPage({ mailOn = false, email = '', sent = '', error = '', plain = false }) {
  if (!mailOn) return doorPage('Forgot password', '<h1 class="login-h">Forgot your password?</h1><p class="login-alt">Ask an admin of this workspace to set a new one for you (Admin settings, People). Emailed reset links need Email connected in Admin settings, Connections.</p><p class="login-alt"><a href="/login">Back to sign in</a></p>', plain);
  if (sent) return doorPage('Forgot password', `<h1 class="login-h">Check your email</h1><p class="login-alt">If ${esc(sent)} has a login here, a link to set a new password is on its way. It works for an hour.</p><p class="login-alt"><a href="/login">Back to sign in</a></p>`, plain);
  return doorPage('Forgot password', `<h1 class="login-h">Forgot your password?</h1>
  <form method="post" action="/forgot" class="login-form">
    <label>Email<input name="email" type="email" autocomplete="username" value="${esc(email)}" required autofocus></label>
    ${error ? `<p class="warn" role="alert">${esc(error)}</p>` : ''}
    <button class="btn primary">Email me a link</button>
  </form>
  <p class="login-alt"><a href="/login">Back to sign in</a></p>`, plain);
}
// Setting a password from an emailed link (a reset, or an invite).
export function resetPage({ token = '', email = '', invite = false, expired = false, error = '' }) {
  if (expired) return doorPage('Set a password', `<h1 class="login-h">That link has expired</h1><p class="login-alt">${esc(error || 'It may have been used already, or be too old.')} Ask for a new one from Forgot your password, or ask an admin.</p><p class="login-alt"><a href="/forgot">Forgot your password?</a></p>`);
  return doorPage('Set a password', `<h1 class="login-h">${invite ? 'Set your password' : 'Set a new password'}</h1>
  <form method="post" action="/reset/${esc(token)}" class="login-form">
    <input type="email" name="email" value="${esc(email)}" autocomplete="username" readonly hidden>
    <p class="login-alt">For ${esc(email)}</p>
    <label>New password<input name="password" type="password" autocomplete="new-password" minlength="12" required autofocus aria-describedby="pw-rule"><span class="login-alt" id="pw-rule">At least 12 characters.</span></label>
    <label>Confirm new password<input name="again" type="password" autocomplete="new-password" minlength="12" required></label>
    ${error ? `<p class="warn" role="alert">${esc(error)}</p>` : ''}
    <button class="btn primary">${invite ? 'Set it and sign in' : 'Save and sign in'}</button>
  </form>
  <p class="login-alt"><a href="/login">Back to sign in</a></p>`);
}

// --- People -------------------------------------------------------------------------------
// Who owns, works and watches the task, on one line under its title; shown once the account has more
// than one person (people = null otherwise). Watch / Stop watching for anyone else; Change for its
// owner or an admin.
const personOption = (p, sel) => `<option value="${p.id}"${p.id === sel ? ' selected' : ''}>${esc(p.label)}</option>`;
export function peopleRow(t, people) {
  if (!people || t.status === 'chat') return '';
  const { owner, worker, watchers, canChange, watching, isOwner, isWorker } = people;
  const watchBtn = isOwner || isWorker ? '' : `<form method="post" action="/t/${esc(t.ref)}/people" class="ppl-watch"><input type="hidden" name="watch" value="${watching ? 0 : 1}"><button class="btn link">${watching ? 'Stop watching' : 'Watch'}</button></form>`;
  const change = canChange
    ? `<details class="ppl-change"><summary class="btn link">Change people</summary><form method="post" action="/t/${esc(t.ref)}/people" class="ppl-form">
      <label>Lead<select name="owner">${people.people.map((p) => personOption(p, owner?.id)).join('')}</select></label>
      <label>Working on it<select name="worker"><optgroup label="Agents">${people.agents.map((a) => `<option value="agent:${a.id}"${worker.key === `agent:${a.id}` ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}</optgroup><optgroup label="People">${people.people.map((p) => `<option value="user:${p.id}"${worker.key === `user:${p.id}` ? ' selected' : ''}>${esc(p.label)}</option>`).join('')}</optgroup></select></label>
      <label>Add a watcher<select name="add_watchers"><option value="">Nobody</option>${people.people.filter((p) => p.id !== owner?.id && !watchers.some((w) => w.id === p.id)).map((p) => personOption(p)).join('')}</select></label>
      ${watchers.length ? `<label>Stop someone watching<select name="remove_watchers"><option value="">Nobody</option>${watchers.map((p) => personOption(p)).join('')}</select></label>` : ''}
      <button class="btn primary">Save</button></form></details>`
    : '';
  const watchList = watchers.length ? `<span class="ppl-bit">Watching <b>${watchers.map((w) => esc(w.label)).join(', ')}</b></span>` : '';
  return `<div class="task-people" data-part="people"><span class="ppl-bit">Lead <b>${esc(owner?.label || names.owner)}</b></span><span class="ppl-bit">Working on it <b>${esc(worker.name)}</b></span>${watchList}${people.sees || ''}${watchBtn}${change}</div>`;
}

// The person working a task moves it on: a question for its owner, or ready for their review.
export function personMove(t, people) {
  if (!people?.isWorker || t.status !== 'working') return '';
  const owner = people.owner?.label || 'the owner';
  return `<form method="post" action="/t/${esc(t.ref)}/status" class="person-move"><input name="text" maxlength="2000" required placeholder="What ${esc(owner)} needs to do, or what was done" aria-label="What ${esc(owner)} needs to do, or what was done"><div class="pm-acts"><button name="status" value="needs_you" class="btn secondary">Ask ${esc(owner)}</button><button name="status" value="review" class="btn primary">Send for review</button></div></form>`;
}

// The brief of a task a person works (no agent session holds it), open so they can read it straight away.
export function personBriefHtml(t, resolve = null) {
  return `<li class="t-sys"><details open><summary>Task brief${sep(t.created_at)}${I.chevron}</summary><div class="brief">${richText(t.brief, ppl(resolve))}</div></details></li>`;
}

// Something a person said on a task a person works: the viewer's own on the right, anyone else's on the left.
export function personMessageHtml(m, given = null, me = null) {
  const resolve = ppl(given);
  if (!m.user_id && /^.+ handed this task from .+ to .+\.$/.test(m.text)) return `<li class="t-sys t-note">${esc(m.text)}${sep(m.created_at)}</li>`;
  if (m.user_id != null && m.user_id === me) return `<li class="t-owner"><div class="bubble"><div class="who">${esc(m.author || 'You')}</div>${richText(m.text, resolve)}${timeTag(m.created_at)}</div></li>`;
  return `<li class="t-assistant t-person"><span class="avatar avatar-person" aria-hidden="true">${esc(String(m.author || '?').trim().charAt(0).toUpperCase())}</span><div class="bwrap"><div class="bubble"><div class="who">${esc(m.author || 'Someone')}</div>${richText(m.text, resolve)}</div>${timeTag(m.created_at)}</div></li>`;
}

// Under a member's tick for an agent whose adapter can't give one run its own credential (Hermes: its
// MCP connection is set once in its config): that member's runs rest on the agent following its rules,
// not on a key it lacks (https://techteamup.com/docs/security/#member-runs). Shown while the box is ticked (app.css).
const SECURITY_DOC = 'https://techteamup.com/docs/security/#member-runs';
const agentLimit = (a) => (a.ruleLimited && !a.reach ? `<span class="agent-limit">Their runs are limited by ${esc(a.name)} following its rules (<a href="${SECURITY_DOC}" target="_blank" rel="noopener">techteamup.com/docs/security</a>).</span>` : '');

// People and access (admins): who can sign in, what each person sees and which agents they may use,
// and who each workspace's new tasks go to.
const ASSIGN_WORDS = { agent: 'An agent', person: 'A person', both: 'An agent or a person' };
export function peoplePage({ markOf = () => '', teams = null, people, agents, brands, processes, areas = [], me, error = '', step = false, mailOn = false, sent = null }) {
  const sentTo = sent ? people.find((p) => p.id === sent) : null;
  const err = error ? `<div class="set-msg set-err" role="alert">${esc(error)}${step ? '<div class="set-acts"><a class="btn primary" href="/second-step?next=/admin/people">Confirm it’s me</a></div>' : ''}</div>` : sentTo ? `<p class="set-msg set-ok" role="status">Emailed ${esc(sentTo.email)} a link to set a new password.</p>` : '';
  const ownerP = people.find((p) => p.is_owner);
  // The processes someone can be shown, under the area each sits in; the ones in no area come first.
  // An area holding no process is listed only for someone already given all of it.
  const inArea = new Map(areas.map((a) => [a.key, []]));
  const inNone = [];
  for (const pr of processes) (inArea.get(pr.function) || inNone).push(pr);
  const personCard = (p) => {
    const procTick = (pr) => `<label class="set-check"><input type="checkbox" name="process" value="${pr.id}"${p.access.process.includes(String(pr.id)) ? ' checked' : ''}><span>${esc(pr.name)}</span></label>`;
    const sees = teams ? teams(p) : p.role === 'admin'
      ? '<p class="set-note">Admins see every workspace and may use every agent.</p>'
      : `<fieldset class="set-group"><legend>Workspaces they see</legend><div class="ppl-checks">${brands.map((b) => `<label class="set-check"><input type="checkbox" name="workspace" value="${b.id}"${p.access.workspace.includes(String(b.id)) ? ' checked' : ''}><span>${esc(b.name)}</span></label>`).join('')}</div></fieldset>
        <details class="ppl-procs"${p.access.process.length || p.access.function.length ? ' open' : ''}><summary>Processes they see${p.access.process.length + p.access.function.length ? ` (${p.access.process.length + p.access.function.length})` : ''}</summary>${inNone.length ? `<div class="ppl-checks">${inNone.map(procTick).join('')}</div>` : ''}${areas.filter((a) => inArea.get(a.key).length || p.access.function.includes(a.key)).map((a) => `<fieldset class="set-group"><legend><label class="set-check"><input type="checkbox" name="function" value="${esc(a.key)}"${p.access.function.includes(a.key) ? ' checked' : ''}><span>All of ${esc(a.name)}</span></label></legend><div class="ppl-checks">${inArea.get(a.key).map(procTick).join('')}</div></fieldset>`).join('')}</details>
        <fieldset class="set-group"><legend>Agents they may use</legend><div class="ppl-checks">${agents.map((a) => `<label class="set-check"><input type="checkbox" name="agent" value="${a.id}"${p.agents.includes(a.id) ? ' checked' : ''}><span>${esc(a.name)}${agentLimit(a)}</span></label>`).join('')}</div></fieldset>
        <p class="set-note">They also see any task they own, work on or watch.</p>`;
    return `<section class="set-card" id="p${p.id}"><h2 class="sec-h">${esc(p.label)} <span class="ppl-email">${esc(p.email)}</span></h2>
      <form method="post" action="/people/${p.id}" class="ppl-person">${markOf('person', p.id)}
        <div class="ppl-line"><label>Name<input name="name" value="${esc(p.name || p.label)}" maxlength="60"></label>${p.is_owner ? '<p class="set-note">Account owner, always an admin.</p>' : `<label>Role<select name="role"><option value="member"${p.role === 'member' ? ' selected' : ''}>Member</option><option value="admin"${p.role === 'admin' ? ' selected' : ''}>Admin</option></select></label>`}</div>
        ${sees}
        <div class="set-acts"><button class="btn primary">Save</button></div>
      </form>
      <details class="ppl-more"><summary>${p.is_owner || p.id === me?.id ? 'New password' : `New password, or remove ${esc(p.label)}`}</summary>
        <form method="post" action="/people/${p.id}/password" class="ppl-line"><label>New password<input type="password" name="password" minlength="12" autocomplete="new-password" required></label><button class="btn secondary">Set it</button></form>
        ${p.id === me?.id ? '' : mailOn ? `<form method="post" action="/people/${p.id}/reset-link" class="ppl-line"><button class="btn secondary">Email ${esc(p.label)} a link to set a new password</button></form>` : '<p class="set-note">Or connect Email (Admin settings, Connections) to email people a link to set their own.</p>'}
        ${p.is_owner || p.id === me?.id ? '' : `<form method="post" action="/people/${p.id}/remove" class="ppl-remove" data-confirm="Remove ${esc(p.label)}? They are signed out at once and can't sign in again. Their tasks go back to their own owners or to ${esc(ownerP?.label || 'the account owner')}."><button class="btn secondary danger">Remove ${esc(p.label)}</button></form>`}
      </details></section>`;
  };
  return `${err}
  <section class="set-card"><h2 class="sec-h">Add a person</h2>
    <form method="post" action="/people" class="ppl-line ppl-add" data-said="${mailOn ? 'Added.' : 'Added. Now share the email and password with them.'}${teams ? '' : ' A member sees nothing here until you tick it below and save.'}"><label>Name<input name="name" maxlength="60" required></label><label>Email<input type="email" name="email" required autocomplete="off"></label>${mailOn ? '<label><span>Password <i>(optional)</i></span><input type="password" name="password" minlength="12" autocomplete="new-password" placeholder="Leave blank to email an invite"></label>' : '<label>Password<input type="password" name="password" minlength="12" required autocomplete="new-password"></label>'}<label>Role<select name="role"><option value="member">Member</option><option value="admin">Admin</option></select></label>${teams ? '' : agents.map((a) => `<label class="set-check"><input type="checkbox" name="agent" value="${a.id}"><span>May use ${esc(a.name)}${agentLimit(a)}</span></label>`).join('')}<button class="btn primary">Add</button></form>
    <p class="set-note">${mailOn ? 'Leave the password blank and they get an email with a link to set their own (it works for a week). If you set one, share it with them yourself.' : 'Share the email and password with them yourself. Connect Email (Admin settings, Connections) to invite people by email instead.'}${teams ? ' They see nothing until a company owner puts them in a workspace.' : ' A member sees only what you tick on their card, and uses no agent until you allow one.'}</p>
  </section>
  ${people.map(personCard).join('')}
  ${teams ? '' : '<p class="set-note">Who each workspace\'s new tasks go to is on the <a href="/admin/new-tasks">New tasks</a> tab.</p>'}`;
}

// A page the app failed on, on its own with no menu (server.js, the last handler).
export const brokenPage = () => `<!doctype html>
<html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
${themeBoot()}
<meta name="color-scheme" content="light dark">
<title>Something went wrong · TechTeamUp</title>
<link rel="icon" href="/static/brand/ttu-icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="${asset('app.css')}">${brandStyle()}
</head><body class="p-login">
<main class="login">
  ${doorLogo()}
  <h1 class="login-h">Something went wrong</h1>
  <p class="login-alt">The fault is ours, not something you did.</p>
  <div class="broken-acts"><a class="btn primary" href="">Try again</a><a class="btn secondary" href="/">Go to your tasks</a></div>
</main>
</body></html>`;

export function notFound(what, heading = 'Not found') {
  return `<div class="widepage notfound"><h1 class="headline">${esc(heading)}</h1><p class="empty">${esc(what)}</p><p><a class="btn secondary" href="/">Back to Tasks</a></p></div>`;
}

// The app's own errors, grouped: new ones first, then the rest folded.
const ERROR_PILL = { new: 'r-failed', reviewed: 'r-none', fixed: 'r-ok', ignored: 'r-none' };
const ERROR_WORD = { new: 'New', reviewed: 'Reviewed', fixed: 'Fixed', ignored: 'Ignored' };
const SOURCE_WORD = { server: 'Server', browser: 'Browser' };
const seenLine = (g) => `${g.count}× · last ${clock(g.last_seen)}${g.count > 1 && clock(g.first_seen) !== clock(g.last_seen) ? ` · first ${clock(g.first_seen)}` : ''}`;
const errorRow = (g, withPill = true) =>
  `<a class="row" href="${esc(errorHref(g))}"><span class="row-body"><span class="row-title err-msg">${esc(g.message.length > 160 ? g.message.slice(0, 159) + '…' : g.message)}</span><span class="row-line">${esc(SOURCE_WORD[g.source] || g.source)} · ${esc(g.kind)}${g.where_at ? ` · ${esc(g.where_at)}` : ''}</span><span class="row-meta"><span class="meta-t">${seenLine(g)}</span></span></span>${withPill ? `<span class="pill ${ERROR_PILL[g.status]}"><i></i>${ERROR_WORD[g.status]}</span>` : ''}</a>`;

// My settings (quiet hours and everything a person decides for themselves): name,
// which alerts reach them and how, quiet hours, and how closely they follow tasks they watch.
export function settingsPage({ me = null, prefs, quietNow = false, saved = false, tested = '', error = '', telegramOn = false, emailOn = false, kinds = {}, whens = {}, follows = {}, devices = [], unreached = [], admin = false, stepOpen = false, whatsapp = false }) {
  const quiet = prefs.quiet;
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
    .map((d, i) => `<label class="set-day"><input type="checkbox" name="days" value="${i + 1}"${quiet.days.includes(i + 1) ? ' checked' : ''}><span>${d}</span></label>`)
    .join('');
  const status = error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : tested ? `<p class="set-msg set-ok" role="status">${esc(tested)}</p>` : saved ? '<p class="set-msg set-ok" role="status">Saved</p>' : '';
  const timeBad = /time|end after/.test(error);
  const chatBad = /Telegram chat/.test(error);
  const radios = (name, map, sel) => Object.entries(map).map(([k, l]) => `<label class="set-check"><input type="radio" name="${name}" value="${esc(k)}"${k === sel ? ' checked' : ''}><span>${esc(l)}</span></label>`).join('');
  const named = (list) => list.map((d) => `<b>${esc(d.device || 'a device')}</b>`).join(', ');
  const deviceLine = `${devices.length ? `App notifications are on for ${named(devices)}.` : 'App notifications are not on for any of your devices yet.'}${unreached.length ? ` They are not working yet for ${named(unreached)}, because this server couldn't reach the notification service.` : ''}`;
  const telegram = telegramOn
    ? `<fieldset class="set-group"><legend>Telegram</legend><div class="set-radios">${radios('tg_when', whens, prefs.telegram.when)}</div></fieldset>
      <label class="set-field">Your Telegram chat ID<input name="tg_chat" inputmode="numeric" autocomplete="off" value="${esc(prefs.telegram.chat)}" placeholder="e.g. 123456789"${chatBad ? ' aria-invalid="true"' : ''}><span class="set-note">Message the bot once in Telegram, then ask @userinfobot for your ID.</span></label>`
    : `<p class="set-note set-off">Telegram alerts are off for everyone: ${admin ? '<a href="/admin/connections">connect Telegram</a> in Admin settings to use them' : 'an admin connects Telegram in Admin settings to turn them on'}.</p><input type="hidden" name="tg_when" value="${esc(prefs.telegram.when)}"><input type="hidden" name="tg_chat" value="${esc(prefs.telegram.chat)}">`;
  const emailWhen = prefs.email?.when || 'backup';
  const email = emailOn
    ? `<fieldset class="set-group"><legend>Email${me?.email ? ` (to ${esc(me.email)})` : ''}</legend><div class="set-radios">${radios('email_when', whens, emailWhen)}</div></fieldset>`
    : `<p class="set-note set-off">Email alerts are off for everyone: ${admin ? '<a href="/admin/connections#c-email">connect Email</a> in Admin settings to use them' : 'an admin connects Email in Admin settings to turn them on'}.</p><input type="hidden" name="email_when" value="${esc(emailWhen)}">`;
  return `<div class="widepage"><h1 class="headline">My settings</h1>
  ${stepOpen ? '<section class="set-card set-step" aria-labelledby="set-step-h"><h2 class="sec-h" id="set-step-h">Second sign-in step</h2><p class="set-note">You need this before you can approve payments, orders and the like. Have your code ready if an owner gave you one.</p><div class="set-acts"><a class="btn primary" href="/second-step?next=/settings">Set it up</a></div></section>' : ''}
  <form method="post" action="/settings" class="set-form my-settings"><input type="hidden" name="my" value="1">
    ${me ? `<section class="set-card" aria-labelledby="set-me-h"><h2 class="sec-h" id="set-me-h">You</h2>
      <label class="set-field">Your name<input name="name" value="${esc(me.name || me.label || '')}" maxlength="60" autocomplete="name"></label>
      <p class="set-note">Signed in as ${esc(me.email)}${me.role === 'admin' ? ' (admin)' : ''}.</p>
    </section>` : ''}
    <section class="set-card" aria-labelledby="set-look-h"><h2 class="sec-h" id="set-look-h">Appearance</h2>
      <fieldset class="set-group"><legend>Light or dark</legend><div class="set-radios">${THEMES.map(([k, l]) => `<label class="set-check"><input type="radio" name="theme" value="${k}" data-theme-set="${k}"${k === 'dark' ? ' checked' : ''}><span>${l}</span></label>`).join('')}</div></fieldset>
      <p class="set-note">Changes straight away, just on this device. Everything else here needs Save.</p>
    </section>
    <section class="set-card" aria-labelledby="set-alerts-h"><h2 class="sec-h" id="set-alerts-h">Alerts</h2>
      <fieldset class="set-group"><legend>Tell me when</legend><div class="set-radios">${Object.entries(kinds).map(([k, l]) => `<label class="set-check"><input type="checkbox" name="alert_${esc(k)}" value="1"${prefs.alerts[k] ? ' checked' : ''}><span>${esc(l)}</span></label>`).join('')}</div></fieldset>
      <p class="set-note">Urgent requests (a code or a confirm-now) always reach you. ${deviceLine}</p>
      <div class="push-cta" hidden><button type="button" class="btn secondary">Turn on notifications on this device</button></div>
      <p class="set-note push-blocked" hidden>Notifications are blocked on this device. Allow them for TechTeamUp in your browser or phone settings, then open this page again.</p>${inApp() ? '\n      <p class="set-note push-state" id="push-state" role="status" hidden></p>' : ''}
      ${telegram}
      ${email}
      <div><button class="btn secondary" formaction="/settings/test-alert" formnovalidate>Send me a test alert</button></div>
    </section>
    <section class="set-card set-quiet" aria-labelledby="set-quiet-h"><h2 class="sec-h" id="set-quiet-h">Quiet hours</h2>
      <label class="set-check"><input type="checkbox" name="on" value="1"${quiet.on ? ' checked' : ''}><span>Keep my phone quiet outside my working hours</span></label>
      <div class="set-dep">
        <fieldset class="set-group"><legend>Working days</legend><div class="set-days">${days}</div></fieldset>
        <div class="set-times"><label>From<input type="time" name="start" value="${esc(quiet.start)}" required${timeBad ? ' aria-invalid="true"' : ''}></label><label>To<input type="time" name="end" value="${esc(quiet.end)}" required${timeBad ? ' aria-invalid="true"' : ''}></label><span class="set-tz">${esc(appClock.label)} time</span></div>
        <label class="set-check"><input type="checkbox" name="summary" value="1"${quiet.summary ? ' checked' : ''}><span>Send one summary of what came in when my hours start</span></label>
      </div>
      <p class="set-note">Urgent requests always come through, and everything still shows in the app.${quiet.on ? ` Right now: ${quietNow ? 'quiet' : 'working hours'}.` : ''}</p>
    </section>
    <section class="set-card" aria-labelledby="set-follow-h"><h2 class="sec-h" id="set-follow-h">Tasks I watch</h2>
      <fieldset class="set-group"><legend>Tell me</legend><div class="set-radios">${radios('follow', follows, prefs.follow)}</div></fieldset>
    </section>
    <section class="set-card" aria-labelledby="set-undo-h"><h2 class="sec-h" id="set-undo-h">Undo after a yes</h2>
      <input type="hidden" name="undo_here" value="1">
      <label class="set-check"><input type="checkbox" name="undo" value="1"${prefs.undo ? ' checked' : ''}><span>Wait 5 seconds before my yes starts anything, so I can undo it</span></label>
    </section>
    <div class="set-acts"><button class="btn primary">Save</button>${status}</div>
  </form>
  ${whatsapp ? '<section class="set-card" aria-labelledby="set-wa-h"><h2 class="sec-h" id="set-wa-h">WhatsApp</h2><p class="set-note">Let the assistant look things up in chats and groups you choose. It never sends.</p><div><a class="btn secondary" href="/settings/whatsapp">WhatsApp</a></div></section>' : ''}
  ${me ? '<section class="set-card set-account" aria-labelledby="set-account-h"><h2 class="sec-h" id="set-account-h">Your account</h2><div><a class="btn danger" href="/settings/delete-account">Delete my account</a></div></section>' : ''}</div>`;
}

// Delete my account: the password again, or why it can't be done (deleteBlockOf in people.js).
export function deleteAccountPage({ blocked = '', error = '' } = {}) {
  const body = blocked
    ? `<p class="set-msg set-err" role="alert">${esc(blocked)}</p><div class="set-acts"><a class="btn secondary" href="/settings">Back to My settings</a></div>`
    : `<p class="set-note">Your sign-in, settings and notifications on every device are deleted. Tasks and messages stay in their workspaces, shown as from a former member. This can't be undone.</p>
    <form method="post" action="/settings/delete-account" class="set-form del-account">
      <label class="set-field">Your password<input name="password" type="password" autocomplete="current-password" required></label>
      ${error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ''}
      <div class="set-acts"><button class="btn danger">Delete my account</button><a class="btn secondary" href="/settings">Cancel</a></div>
    </form>`;
  return `<div class="widepage"><h1 class="headline">Delete my account</h1><section class="set-card">${body}</section></div>`;
}

// --- Admin settings: people and access, agents, new tasks, connections ----------------------
export const ADMIN_TABS = [
  ['people', 'People', '/admin/people'],
  ['teams', 'Workspaces', '/admin/teams'],
  ['knows', 'Who gets what', '/admin/knows'],
  ['agents', 'Agents', '/admin/agents'],
  ['new-tasks', 'New tasks', '/admin/new-tasks'],
  ['connections', 'Connections', '/admin/connections'],
  ['keys', 'Agent keys', '/admin/keys'],
  ['approvals', 'Approvals', '/admin/approvals'],
  ['ai-accounts', 'AI accounts', '/admin/ai-accounts'],
  ['general', 'Time and language', '/admin/general'],
  ['look', 'Logo and colours', '/admin/look'],
  ['estimates', 'Estimates', '/admin/estimates'],
];

// The install's clock and the language the agent replies in (clock.js).
// Where unplaced work goes (db.js defaultBrand); nothing to choose with one workspace.
function defaultWorkspaceCard(workspaces) {
  if (workspaces.length < 2) return '';
  const opts = workspaces.map((w) => `<option value="${w.id}"${w.is_default ? ' selected' : ''}>${esc(w.name)}</option>`).join('');
  return `
  <form method="post" action="/admin/general/default-workspace" class="set-card">
    <h2 class="sec-h">Work without a workspace</h2>
    <label class="set-field">Put it in<select name="workspace"><option value="">The first in the sidebar (${esc(workspaces[0].name)})</option>${opts}</select><span class="set-note">New scheduled jobs, and anything ${esc(names.assistant)} can't place, start here until they're moved.</span></label>
    <div class="set-acts"><button class="btn secondary">Save</button></div>
  </form>`;
}
export function generalPage({ clock: c, zones, memberGb = '2', workspaces = [] }) {
  const opts = zones.map((z) => `<option value="${esc(z)}"${z === c.zone ? ' selected' : ''}>${esc(z.replace(/_/g, ' '))}</option>`).join('');
  return `<form method="post" action="/admin/general" class="set-card">
    <h2 class="sec-h">Time and language</h2>
    <p class="set-note">Every time in the app, in alerts and in what ${esc(names.agents)} ${names.several ? 'are' : 'is'} told is in this time zone.</p>
    <label class="set-field">Time zone<select name="zone">${opts}</select></label>
    <label class="set-field">Short name<input name="label" value="${esc(c.label)}" maxlength="30" autocomplete="off"><span class="set-note">Shown after times, e.g. "Sends 09:00 (${esc(c.label)})".</span></label>
    <label class="set-field">Replies in<input name="language" value="${esc(c.language)}" maxlength="40" required autocomplete="off"><span class="set-note">The language ${esc(names.agents)} ${names.several ? 'write' : 'writes'} to people in, e.g. UK English.</span></label>
    <div class="set-acts"><button class="btn primary">Save</button></div>
  </form>
  <form method="post" action="/admin/general/uploads" class="set-card">
    <h2 class="sec-h">Uploads</h2>
    <label class="set-field">Space for each member, in GB<input name="member_gb" type="number" min="0" step="any" value="${esc(memberGb)}" required><span class="set-note">What each member's uploads may take up in all, sent or not; 0 for no limit. Admins have no limit.</span></label>
    <div class="set-acts"><button class="btn secondary">Save</button></div>
  </form>${defaultWorkspaceCard(workspaces)}`;
}
// Keys the agent asked for on this task (keyasks.js): each opens its own secure page. The value is
// typed there, never in the message box.
const gatedRow = (t) => (t.status === 'done' ? '' : waitingRows(t.gated) + skillRows(t.skillDrafts));
const keySteps = (k, inline) => stepper({ list: [...k.steps.map((x) => `<p>${esc(x.text)}</p>${x.link ? goBtn('Open the page', x.link) : ''}`), `<div class="set-field"><label for="key-${k.id}">${esc(k.label)}</label><input id="key-${k.id}" name="value" type="password" autocomplete="new-password" required maxlength="8192" spellcheck="false"><span class="set-note">It goes straight to ${esc(names.assistant)}’s own settings. It’s never shown in the chat.</span></div>`], action: `/keys/${k.id}`, id: `key-f-${k.id}`, inline, stuck: inline, end: '<div class="set-acts"><button class="btn primary" data-wait="Saving…">Save it</button></div>' });
function keyAskRow(t) {
  const ks = t.status === 'done' ? [] : t.key_asks || [];
  if (!ks.length) return '';
  return ks.map((k) => k.steps?.length ? '' : `<div class="grant-row key-ask"><span class="grant-text">${I.alert}<span><span class="gseg">${esc(names.assistant)} needs a key: ${esc(k.label)}</span></span></span><a class="btn primary" href="/keys/${k.id}">Add it securely</a></div>`).join('');
}
// Cards with steps to do stand in the conversation, last, beside the message box: the assistant is there to ask.
export function stepCards(t) {
  if (t.status === 'done') return [];
  const keys = (t.key_asks || []).filter((k) => k.steps?.length).map((k) => `<section class="cc" id="key-card-${k.id}"><header><h2>${esc(names.assistant)} needs a key</h2><form method="post" action="/keys/${k.id}/cancel"><button class="btn link">Not now</button></form></header>${k.why ? `<p>${esc(k.why)}</p>` : ''}${keySteps(k, true)}</section>`);
  return [...(t.connected || []).map((c) => cardDone(c.svc, c.svcName, `${c.said.split('. ')[0].replace(/^(.*?) finished the card and /, '').replace(/\.$/, '')}. ${names.assistant} is picking up the change and then carries on here. It can take a few minutes if other work is going.`)), ...(t.signIns || []).map((a) => signInRows([a])), ...(t.connect || []).map((c) => connectCard(c, { ref: t.ref, certificate: c.certificate })), ...keys].map((h, i) => `<li class="step-card" id="step-card-${i}">${h}</li>`);
}

const stepsList = (k) => (k.steps?.length ? `<ol class="cx-steps">${k.steps.map((x) => `<li><div><p>${esc(x.text)}</p>${x.link ? goBtn('Open the page', x.link) : ''}</div></li>`).join('')}</ol>` : '');
// The page a person gives the agent a key on (GET/POST /keys/:id).
export function keyAskPage({ k, task = null, configured = true, done = false, error = '', ownerOnly = false, agentName = names.assistant }) {
  const back = task ? `<p class="set-note"><a href="/t/${esc(task.ref)}">Back to ${esc(task.title)}</a></p>` : '<p class="set-note"><a href="/admin/keys">Back to Agent keys</a></p>';
  const head = `<h1 class="headline">Give ${esc(agentName)} a key</h1>`;
  if (done || k.status === 'given') return `<div class="widepage set-form"><section class="set-card">${head}<p class="set-msg set-ok" role="status">${esc(agentName)} has it: ${esc(k.name)} is in its settings. Nobody else can see it, and it isn't kept in TechTeamUp.</p>${back}</section></div>`;
  if (k.status !== 'open') return `<div class="widepage set-form"><section class="set-card">${head}<p class="set-note">This request was cancelled, so nothing is needed here.</p>${back}</section></div>`;
  if (!configured) return `<div class="widepage set-form"><section class="set-card">${head}<p class="set-msg set-err" role="alert">This install can't hand keys to ${esc(agentName)} yet: an admin needs to set that up first. Please don't send the key in chat or email instead.</p>${back}</section></div>`;
  const msg = error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : '';
  if (ownerOnly) return `<div class="widepage set-form"><section class="set-card">${head}${msg}<p>${esc(k.label)}</p><p class="set-note">${esc(k.name)} is for an AI account ${esc(agentName)} can work on, so only a company owner can give it. Ask one to open this page.</p>${back}</section></div>`;
  return `<div class="widepage set-form"><form method="post" action="/keys/${k.id}" class="set-card" autocomplete="off">${head}${msg}
    <p>${esc(k.label)}</p>${k.why ? `<p class="set-note">Why it's needed: ${esc(k.why)}</p>` : ''}
    ${stepsList(k)}<label class="set-field">The key<input name="value" type="password" autocomplete="new-password" required maxlength="8192" spellcheck="false"${k.steps?.length ? '' : ' autofocus'}></label>
    <p class="set-note">It goes straight into ${esc(agentName)}'s own settings on your server as ${esc(k.name)}. It never appears in a task, a chat or an email, it isn't stored in TechTeamUp, and nobody can read it back here. To change it later, an admin replaces it in Admin settings &gt; Agent keys.</p>
    <div class="set-acts"><button class="btn primary">Send it securely</button></div>
  </form>${task ? `<form method="post" action="/keys/${k.id}/cancel" class="set-acts"><button class="btn link">Not now: cancel this request</button></form>` : ''}${back}</div>`;
}

// Admin settings > Agent keys: what the agent holds (names only) and the requests still open.
// Whose settings a page shows, when there is more than one agent it can show.
const agentTabs = (agents, active, href) => (agents.length > 1 ? `<nav class="agent-tabs" aria-label="Agent">${agents.map((a) => `<a class="btn ${a.key === active ? 'primary' : 'secondary'}" href="${href}?agent=${esc(a.key)}"${a.key === active ? ' aria-current="page"' : ''}>${esc(a.name)}</a>`).join('')}</nav>` : '');
export function agentKeysPage({ configured, keys = [], open = [], agent = { key: 'main', name: names.assistant }, agents = [], memory = null }) {
  if (!configured) return `<section class="set-card"><h2 class="sec-h">Agent keys</h2><p class="set-note">Keys your ${esc(agent.name)} needs (an app token, an API key) are typed on a secure page and go straight into its own settings, never through a chat. This install isn't set up to hand keys over yet: set AGENT_KEYS_DELIVER to the command that saves a key for your agent (see the security notes in the TechTeamUp docs).</p></section>`;
  const nameOf = (key) => agents.find((a) => a.key === key)?.name || names.assistant;
  const also = (x) => {
    const m = x.name === 'ANTHROPIC_API_KEY' ? memoryWithout(memory, agent.key, '') : null;
    return m ? ` ${memoryAfter(m, { nameOf, agent: agent.key, asks: true, where: ` in AI accounts${agent.key === 'main' ? '' : `, on ${nameOf('main')}'s page`}` })}` : '';
  };
  const rows = keys.length ? `<ul class="key-list">${keys.map((x) => `<li><form method="post" action="/admin/keys/remove" class="key-row" data-confirm="Remove ${esc(x.name)} from ${esc(agent.name)}'s settings? Anything that uses it stops working.${esc(also(x))}"><span><b>${esc(x.name)}</b>${x.label ? ` · ${esc(x.label)}` : ''}<span class="set-note"> · saved ${esc(clock(x.set_at))}${x.by ? ` by ${esc(x.by)}` : ''}</span></span><input type="hidden" name="at" value="${esc(String(x.set_at))}"><input type="hidden" name="agent" value="${esc(agent.key)}"><input type="hidden" name="name" value="${esc(x.name)}"><button class="btn link">Remove</button></form></li>`).join('')}</ul>` : `<p class="set-note">None yet.</p>`;
  const asks = open.length ? `<section class="set-card"><h2 class="sec-h">Asked for</h2><ul class="key-list">${open.map((k) => `<li><span><b>${esc(k.name)}</b> · ${esc(k.label)}</span> <a class="btn secondary" href="/keys/${k.id}">Add it securely</a></li>`).join('')}</ul></section>` : '';
  return `${agentTabs(agents, agent.key, '/admin/keys')}${asks}<section class="set-card"><h2 class="sec-h">Keys ${esc(agent.name)} has</h2><p class="set-note">Only the names are shown. The keys themselves are in ${esc(agent.name)}'s own settings on your server and can't be read back here.</p>${rows}</section>
  <form method="post" action="/admin/keys" class="set-card" autocomplete="off"><h2 class="sec-h">Add or replace a key</h2><input type="hidden" name="agent" value="${esc(agent.key)}">${agents.length > 1 ? `<p class="set-note">This key goes to ${esc(agent.name)} alone. Anyone who may use ${esc(agent.name)} can ask it to use the key, so give each key to the agent whose people should have it.</p>` : ''}
    <label class="set-field">Name<input name="name" required pattern="[A-Z][A-Z0-9_]{1,63}" maxlength="64" placeholder="WEATHER_API_KEY" spellcheck="false" autocomplete="off"><span class="set-note">The setting ${esc(agent.name)} reads it from: capital letters, digits and _.</span></label>
    <label class="set-field">What it is<input name="label" maxlength="120" placeholder="Weather service key" autocomplete="off"></label>
    <label class="set-field">The key<input name="value" type="password" autocomplete="new-password" required maxlength="8192" spellcheck="false"></label>
    <div class="set-acts"><button class="btn primary">Save it securely</button></div>
  </form>`;
}

// Admin settings > AI accounts (aiaccounts.js): the agent's own Claude and ChatGPT accounts, each
// connected by signing in on the provider's own page or with an API key typed on a masked form.
const aiPill = (rows) => (rows.length && rows.every((a) => a.signedOut) ? '<span class="pill h-needs"><i></i>Signed out</span>' : rows.length && rows.every((a) => a.signedOut || a.refused) ? '<span class="pill h-needs"><i></i>Check sign-in</span>' : rows.length ? '<span class="pill h-ok"><i></i>Connected</span>' : '<span class="pill h-none"><i></i>Not connected</span>');
// What taking out the key memory runs on does, said before (`asks`) and after. Memory is one for every agent here.
// where: whose page the button is on, in words, when it isn't this one.
export function memoryAfter({ next, guess = false }, { nameOf, agent, asks = false, where = agent === 'main' ? '' : ` on ${nameOf('main')}'s page` }) {
  if (guess) return asks ? `Memory may run on this key too. Nothing saved is deleted, but it can't be recalled while memory has no account.${next ? '' : ` To keep memory on, press Cancel, then Connect ChatGPT for memory${where}.`}` : 'Memory may have run on that key. Look at Memory in AI accounts to see what it runs on now.';
  const to = next && (next.agent === agent ? 'the other Anthropic API key here' : `${nameOf(next.agent)}'s Anthropic API key`);
  if (next) return asks ? `Memory runs on this key too. It moves by itself to ${to} once running work is done, and nothing already saved is deleted.` : `Memory ran on that key and is moving to ${to}.`;
  return asks ? `Memory runs on this key too. Nothing saved is deleted, but it can't be recalled until memory is connected again. To keep memory on, press Cancel, then Connect ChatGPT for memory${where}.` : 'Memory ran on that key, so it goes off until it is connected again. Nothing saved was deleted.';
}
// How an account stands, no surer than the agent is: only a sign-in it has given up on is called signed out.
function aiStands(a) {
  const key = a.kind === 'api_key';
  if (a.signedOut) return `${key ? 'This key was refused. Add a new one' : 'Sign in again below'}, then disconnect this one.`;
  if (a.refused) return key ? 'This key was refused last time. It may need replacing.' : 'Refused last time. It may need signing in again.';
  if (a.resting) return a.limit ? 'Resting after hitting a limit.' : 'Resting after an error.';
  return '';
}
function aiRows(provider, rows, { memory = null, agent = 'main', nameOf, typed = [] } = {}) {
  if (!rows.length) return '';
  return `<ul class="key-list">${rows.map((a) => {
    const what = a.kind === 'api_key' ? (a.fromSettings ? 'API key, from the server\'s settings' : 'API key') : a.signedOut ? 'Signed out' : 'Signed in';
    const shown = a.person || (a.kind === 'api_key' && /^(api key|api-key-\d+)$/i.test(a.label) ? '' : a.label);
    const m = provider === 'anthropic' && a.kind === 'api_key' ? memoryWithout(memory, agent, memoryId(a)) : null;
    const typedAt = a.fromSettings ? typed.find((n) => n.name === a.label)?.set_at : null;
    const ask = `Disconnect this ${a.kind === 'api_key' ? 'API key' : 'account'}${m && !m.next && !m.guess ? ' and switch memory off' : ''}? ${names.assistant} stops using it at once.${typedAt ? ' It is taken off Agent keys too.' : ''}${m ? ` ${memoryAfter(m, { nameOf, agent, asks: true })}` : ''}`;
    return `<li><form method="post" action="/admin/ai-accounts/remove" class="key-row" data-confirm="${esc(ask)}"><span><b>${esc(a.person || what)}</b>${a.person ? ` · ${esc(what)}` : ''}${m ? ` · memory ${m.guess ? 'may run' : 'runs'} on this key` : ''}${shown && !a.person ? ` · ${esc(shown)}` : ''}${aiStands(a) ? `<span class="set-note">${aiStands(a)}</span>` : ''}</span><input type="hidden" name="provider" value="${esc(provider)}"><input type="hidden" name="id" value="${esc(a.id)}">${typedAt ? `<input type="hidden" name="at" value="${esc(String(typedAt))}">` : ''}<button class="btn link">Disconnect</button></form></li>`;
  }).join('')}</ul>`;
}
function aiKeyForm(provider, p, rows = []) {
  const label = rows.some((a) => a.kind === 'api_key') ? `Add another ${p.key}` : `Use ${/^[AEIOU]/.test(p.key) ? 'an' : 'a'} ${p.key} instead`;
  return `<details class="ai-key"><summary>${esc(label)}</summary>
    <form method="post" action="/admin/ai-accounts/key" autocomplete="off" class="set-form">
      <input type="hidden" name="provider" value="${esc(provider)}">
      <label class="set-field">${esc(p.key)}<input name="value" type="password" autocomplete="new-password" required maxlength="8192" spellcheck="false" placeholder="${esc(p.keyHint)}"></label>
      <div class="set-acts"><button class="btn secondary">Save it securely</button></div>
    </form></details>`;
}
// base: where its forms go (an owner's page, or a person's own accounts on Connections). own: the account is theirs.
function aiSignIn(s, { base = '/admin/ai-accounts', own = false } = {}) {
  const which = own ? 'your own' : 'the';
  const use = own ? '' : ` ${esc(names.assistant)} should use`;
  if (!s || s.state === 'done' || s.state === 'cancelled') return '';
  if (s.state === 'failed') return '';
  const cancel = `<form method="post" action="${base}/signin/${esc(s.id)}/cancel" class="set-acts"><button class="btn link">Cancel this sign-in</button></form>`;
  if (s.provider === 'anthropic') {
    return `<div class="ai-signin"><b>Signing in with Claude</b>
      <ol class="ai-steps"><li>Open Claude's sign-in page <a class="btn primary" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">Open Claude</a></li>
      <li>Sign in to ${which} Claude account${use}, and approve.</li>
      <li>Claude then shows a code. Copy it and paste it below.</li></ol>
      <form method="post" action="${base}/signin/${esc(s.id)}/code" autocomplete="off" class="set-form">
        <label class="set-field">The code from Claude<input name="code" type="password" autocomplete="off" required maxlength="700" spellcheck="false"></label>
        <div class="set-acts"><button class="btn primary">Connect</button></div>
      </form>${cancel}</div>`;
  }
  return `<div class="ai-signin" data-signin-poll="${esc(s.id)}" data-signin-base="${base}"><b>Signing in with ChatGPT</b>
    <ol class="ai-steps"><li>Open ChatGPT's sign-in page <a class="btn primary" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">Open ChatGPT</a></li>
    <li>Sign in to ${which} ChatGPT account${use}, and enter this code:<div class="ai-code">${copyBox(s.code)}</div></li></ol>
    <p class="set-note" role="status">Waiting for you to sign in. This page carries on by itself.</p>
    <details class="ai-key"><summary>ChatGPT says to contact your workspace admin?</summary>
      <p class="set-note">Your company's ChatGPT has sign-in by code switched off. Its owner can switch it on in <a href="https://chatgpt.com/admin/settings" target="_blank" rel="noopener noreferrer">ChatGPT's workspace settings</a>. Look for <b>Enable device code authentication for Codex CLI</b> on the General page, or under Codex Local in Permissions &amp; roles. Then enter the code above again, or cancel and start again if it has run out.</p></details>${cancel}</div>`;
}
// Memory (aiaccounts.js memory*): what the agent's memory runs on, and its own ChatGPT sign-in, which
// ends with the person pasting back the address OpenAI sent their browser to.
function aiMemory(memory, { claude, codex, agent = 'main', agents = [], nameOf }) {
  if (!memory) return '';
  const who = esc(names.assistant);
  const shared = agents.length > 1;
  const pill = memory.state === 'none' ? '<span class="pill h-needs"><i></i>Off</span>' : memory.changing ? '<span class="pill h-needs"><i></i>Moving over</span>' : memory.state === 'chatgpt' ? '<span class="pill h-ok"><i></i>Connected</span>' : '<span class="pill h-ok"><i></i>Using Anthropic API key</span>';
  const keyOf = memory.guess ? 'an' : shared && memory.keys?.length ? `${esc(nameOf(memory.keys[0].agent))}'s` : 'your';
  const on = memory.state === 'chatgpt' ? 'your ChatGPT plan' : `${keyOf} Anthropic API key`;
  const runs = memory.changing ? `Memory is moving to ${on}. It waits for running work to finish, so it can take about ten minutes. Nothing saved is lost.` : `Memory runs on ${on}.`;
  const off = `Memory is off. Nothing has been deleted, and everything saved so far is kept. ${shared ? 'No agent here' : who} can${shared ? '' : "'t"} recall it in later tasks until memory is connected.`;
  if (agent !== 'main') {
    return `<section class="set-card" id="memory"><div class="ai-head"><h2 class="sec-h">Memory</h2>${pill}</div><p class="set-note">${memory.state === 'none' ? off : runs}</p><p class="set-note">All the agents here share one memory service. ${memory.state === 'none' ? 'Turn it back on from' : 'What it runs on is set on'} <a href="/admin/ai-accounts#memory">${esc(nameOf('main'))}'s page</a>.</p></section>`;
  }
  const about = `<p class="set-note">${who} remembers what it learns about your work and recalls it in later tasks. Memory signs in to ChatGPT on its own, separately from ${who}, so the two never sign each other out.</p>`;
  const s = memory.signIn;
  let body;
  if (s) {
    body = `<div class="ai-signin"><b>Connecting memory to ChatGPT</b>
      <ol class="ai-steps"><li>Open ChatGPT's sign-in page <a class="btn primary" href="${esc(s.url)}" target="_blank" rel="noopener noreferrer">Open ChatGPT</a></li>
      <li>Sign in to your ChatGPT account and allow access.</li>
      <li>Your browser then goes to a page that won't load. That's expected: copy the whole address from the address bar (it starts http://127.0.0.1:1455) and paste it below.</li></ol>
      <form method="post" action="/admin/ai-accounts/memory/finish" autocomplete="off" class="set-form">
        <label class="set-field">The address the page went to<input name="address" type="password" autocomplete="off" required maxlength="8000" spellcheck="false" placeholder="http://127.0.0.1:1455/auth/callback?…"></label>
        <div class="set-acts"><button class="btn primary">Connect memory</button></div>
      </form>
      <form method="post" action="/admin/ai-accounts/memory/cancel" class="set-acts"><button class="btn link">Cancel this sign-in</button></form></div>`;
  } else if (memory.state === 'chatgpt') {
    body = `${memory.changing ? `<p class="set-note">${runs}</p>` : ''}<ul class="key-list"><li><form method="post" action="/admin/ai-accounts/memory/remove" class="key-row" data-confirm="Disconnect memory from ChatGPT? What ${who} has saved is kept${memory.keys?.length ? (memory.guess ? `. Memory may move to your Anthropic API key. If it doesn't, ${who} can't recall anything until memory is connected again` : `, and memory moves to ${keyOf} Anthropic API key`) : `, but ${who} can't recall it until memory is connected again`}."><span><b>Signed in with ChatGPT</b>${memory.account ? ` · ${esc(memory.account)}` : ''}</span><button class="btn link">Disconnect</button></form></li></ul>`;
  } else {
    const button = (cls) => `<form method="post" action="/admin/ai-accounts/memory/connect" class="set-acts"><button class="btn ${cls}">Connect ChatGPT for memory</button></form>`;
    if (memory.state === 'anthropic') body = `<p class="set-note">${runs} Connecting ChatGPT for memory uses your ChatGPT plan instead.</p>${button('secondary')}`;
    // Memory's sign-in is an ordinary browser one, so it works where the agent's sign-in by code is blocked.
    else body = `<p class="set-note">${off}${codex ? ` It has a ChatGPT sign-in of its own, separate from ${who}'s.` : ` It can use your ChatGPT plan${claude ? ', or an Anthropic API key added under Claude' : ' or an Anthropic API key'}.`}</p>${button(claude || codex ? 'primary' : 'secondary')}`;
  }
  // The general line only where it holds, never beside 'can't recall'.
  return `<section class="set-card" id="memory"><div class="ai-head"><h2 class="sec-h">Memory</h2>${pill}</div>${body}${s || memory.state !== 'none' ? about : ''}</section>`;
}
// agent: whose accounts (an agent's key), agents: every agent it can show. Each form carries it.
export function aiAccountsPage({ agent = 'main', agents = [], ...opts }) {
  const nameOf = (key) => agents.find((a) => a.key === key)?.name || names.assistant;
  const body = aiAccountsBody({ ...opts, agent, agents, nameOf });
  const other = agent === 'main' ? null : agents.find((a) => a.key === 'main');
  const note = other ? `<p class="set-note admin-lead">${esc(names.assistant)} signs in for itself, so it never shares ${esc(other.name)}'s sign-in. A Claude account can be signed in to both. A ChatGPT account signed in here is signed out of ${esc(other.name)}, so use a different ChatGPT account or an OpenAI API key.</p>` : '';
  return agentTabs(agents, agent, '/admin/ai-accounts') + note + (agent === 'main' ? body : body.replace(/action="(\/admin\/ai-accounts[^"?]*)"/g, `action="$1?agent=${esc(agent)}"`));
}
// How the pool is shared, in the same words for everyone who adds to it.
const AI_SHARED = 'Each person’s work runs on their own account first. When that reaches its limit, it carries on with a colleague’s until theirs resets.';
const AI_PLANS = { anthropic: ['Claude', 'Anthropic', 'https://claude.ai/settings/data-privacy-controls', 'Claude’s privacy settings'], 'openai-codex': ['ChatGPT', 'OpenAI', 'https://chatgpt.com/settings/data-controls', 'ChatGPT’s data controls'] };
export function ownAiAccounts({ mine, signIn = null, providers, error = '', ok = '' }) {
  const going = signIn && ['starting', 'waiting', 'checking'].includes(signIn.state) ? signIn : null;
  const one = (p) => {
    const [name, maker, link, linkName] = AI_PLANS[p];
    const has = mine[p];
    const again = has.some((a) => a.signedOut || a.refused);
    const rows = has.length ? `<ul class="key-list">${has.map((a) => `<li><form method="post" action="/connections/ai/remove" class="key-row" data-confirm="Disconnect your ${name} account? Your work then runs on a colleague’s, if there is one."><span><b>${a.signedOut ? 'Signed out' : 'Signed in'}</b>${aiStands(a) && !a.signedOut ? `<span class="set-note">${aiStands(a)}</span>` : ''}</span><input type="hidden" name="provider" value="${p}"><input type="hidden" name="id" value="${esc(a.id)}"><button class="btn link">Disconnect</button></form></li>`).join('')}</ul>` : '';
    const start = going?.provider === p ? aiSignIn(going, { base: '/connections/ai', own: true }) : has.length && !again ? '' : `<form method="post" action="/connections/ai/connect" class="set-acts"><input type="hidden" name="provider" value="${p}"><button class="btn primary">${esc(again ? `Sign in to ${name} again` : providers[p].signIn)}</button></form>`;
    return `<div class="ai-own"><div class="ai-head"><h3>${name}</h3>${aiPill(has)}</div>${rows}${start ? `<p class="set-note">${maker}’s terms don’t allow plans to be used through other apps, so ${maker} can limit or suspend the account you sign in with. On a personal plan, ${maker} may also train on this work unless you switch that off in <a href="${link}" target="_blank" rel="noopener noreferrer">${linkName}</a>.</p>${start}` : ''}</div>`;
  };
  return `<section class="set-card ai-mine" id="ai"><h2 class="sec-h">Your AI accounts</h2>${error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ok ? `<p class="set-msg set-ok" role="status">${esc(ok)}</p>` : ''}<p>Your work runs on your own account first. When that reaches its limit, it carries on with a colleague’s until yours resets, and their work can use yours in the same way.</p>${mine ? one('anthropic') + one('openai-codex') : ''}</section>${mine ? `<script type="module" src="${asset('aiaccounts.js')}"></script>` : ''}`;
}
function aiAccountsBody({ each = false, configured, accounts = null, error = '', signIn = null, memory = null, providers, agent, agents, nameOf, typed = [] }) {
  if (!configured) return `<section class="set-card"><h2 class="sec-h">AI accounts</h2><p class="set-note">Connect ${esc(names.assistant)}'s own Claude and ChatGPT accounts here, by signing in on their own pages. This install isn't set up for that yet: set AI_ACCOUNTS_COMMAND to the command that connects accounts for your agent (see the security notes in the TechTeamUp docs).</p></section>`;
  if (!accounts) return `<section class="set-card"><h2 class="sec-h">AI accounts</h2><p class="set-msg set-err" role="alert">${esc(error || `Couldn't read ${names.assistant}'s accounts.`)}</p></section>`;
  const claude = accounts.anthropic || [];
  const chatgpt = [...(accounts['openai-codex'] || []), ...(accounts['openai-api'] || [])];
  const busy = signIn && ['starting', 'waiting', 'checking'].includes(signIn.state) ? signIn.provider : null;
  const start = (provider, label) => (busy === provider ? aiSignIn(signIn) : `<form method="post" action="/admin/ai-accounts/connect" class="set-acts"><input type="hidden" name="provider" value="${esc(provider)}"><button class="btn ${(provider === 'anthropic' ? claude : chatgpt).length ? 'secondary' : 'primary'}">${esc(label)}</button></form>`);
  const team = each ? `<p class="admin-lead">${AI_SHARED} Everyone else signs in to theirs from the <b>Account</b> menu, under <b>Connections</b>. Yours are added here.</p>` : '';
  return `${team}<section class="set-card"><div class="ai-head"><h2 class="sec-h">Claude</h2>${aiPill(claude)}</div>
    ${aiRows('anthropic', claude, { memory, agent, nameOf, typed })}${start('anthropic', providers.anthropic.signIn)}
    <p class="set-note">Signing in uses your Claude plan. Anthropic's terms don't allow plans to be used through other apps, so they can limit or suspend that account; an API key from console.anthropic.com avoids that.</p>
    <p class="set-note">On a personal plan (Free, Pro or Max), Anthropic may train on this work unless model training is switched off in <a href="https://claude.ai/settings/data-privacy-controls" target="_blank" rel="noopener noreferrer">Claude's privacy settings</a>. It doesn't by default on Team, Enterprise or an API key.</p>
    ${aiKeyForm('anthropic', providers.anthropic, claude)}</section>
  <section class="set-card"><div class="ai-head"><h2 class="sec-h">ChatGPT</h2>${aiPill(chatgpt)}</div>
    ${aiRows('openai-codex', accounts['openai-codex'] || [])}${aiRows('openai-api', accounts['openai-api'] || [], { typed })}${start('openai-codex', providers['openai-codex'].signIn)}
    <p class="set-note">Signing in uses your ChatGPT plan. OpenAI's terms don't allow plans to be used through other apps, so they can limit or suspend that account; an API key from platform.openai.com avoids that.</p>
    <p class="set-note">On a personal plan (Free, Go, Plus or Pro), OpenAI may train on this work unless Improve the model for everyone is switched off in <a href="https://chatgpt.com/settings/data-controls" target="_blank" rel="noopener noreferrer">ChatGPT's data controls</a>. It doesn't by default on Business, Enterprise or an API key.</p>
    ${aiKeyForm('openai-api', providers['openai-api'], accounts['openai-api'] || [])}</section>
  ${aiMemory(memory, { claude: claude.length > 0, codex: (accounts['openai-codex'] || []).length > 0, agent, agents, nameOf })}
  <script type="module" src="${asset('aiaccounts.js')}"></script>`;
}
// Settings only a company owner can change (server.js refuses the rest): anyone else who can open one reads it, with
// nothing on it to press.
const OWNERS_TABS = ['agents', 'keys', 'ai-accounts'];
export function adminShell(active, body, { error = '', ok = '' } = {}) {
  const locked = OWNERS_TABS.includes(active) && !!viewer()?.runsSettings;
  const tabs = ADMIN_TABS.filter(([k]) => k !== 'new-tasks' || !viewer()?.teams).map(([k, l, href]) => `<a class="tab" href="${href}"${k === active ? ' aria-selected="true" aria-current="page"' : ''}><span class="tab-l" data-l="${esc(l)}">${esc(l)}</span></a>`).join('');
  const msg = error ? `<p class="set-msg set-err" role="alert">${esc(error)}</p>` : ok ? `<p class="set-msg set-ok" role="status">${esc(ok)}</p>` : '';
  return `<div class="widepage admin-page"><h1 class="headline">Admin settings</h1>
  <div class="tabs-fit"><nav class="tabs admin-tabs" aria-label="Admin settings">${tabs}</nav></div>${msg}
  ${locked ? `<p class="set-note admin-lead">Only a company owner can change these.</p><fieldset disabled class="set-form ppl-wrap admin-locked">${body}</fieldset>` : `<div class="set-form ppl-wrap">${body}</div>`}</div>`;
}

const ago = (ms) => (ms ? clock(ms) : '');
const connField = (f, prefix = '', all = null) => {
  const id = `${prefix}${f.name}`;
  const note = f.secret && f.saved ? '<span class="svc-saved">Saved (hidden). Leave blank to keep it, unless you change the address: then give it again.</span>' : f.help ? `<span class="set-note">${esc(f.help)}</span>` : '';
  const help = f.secret && f.saved && f.help ? `<span class="set-note">${esc(f.help)}</span>` : '';
  // A field for some choices only (when: { provider: [...] }): hidden and left out of the form until
  // that choice is picked (public/app.js swaps them as the choice changes).
  const [whenName, whenValues] = f.when ? Object.entries(f.when)[0] : [];
  const chosen = whenName ? all?.find((x) => x.name === whenName) : null;
  const shown = !whenName || whenValues.includes(chosen?.value || chosen?.default || '');
  const value = f.secret ? '' : f.value || (f.when ? f.default || '' : '');
  const input = f.type === 'select'
    ? `<select name="${esc(f.name)}" id="${esc(id)}" data-choice>${f.options.map(([k, l]) => `<option value="${esc(k)}"${(f.value || f.default) === k ? ' selected' : ''}>${esc(l)}</option>`).join('')}</select>`
    : f.type === 'textarea'
    ? `<textarea name="${esc(f.name)}" id="${esc(id)}" rows="2" maxlength="4000">${esc(f.value || '')}</textarea>`
    : `<input name="${esc(f.name)}" id="${esc(id)}" ${f.secret ? 'type="password" autocomplete="new-password"' : 'autocomplete="off"'} value="${esc(value)}" placeholder="${esc(f.secret && f.saved ? '••••••••' : f.placeholder || '')}"${f.required && !(f.secret && f.saved) && !f.when ? ' required' : ''}${shown ? '' : ' disabled'} spellcheck="false">`;
  const when = whenName ? ` data-when="${esc(whenName)}" data-when-values="${esc(whenValues.join(' '))}"${shown ? '' : ' hidden'}` : '';
  return `<label class="set-field" for="${esc(id)}"${when}>${esc(f.label)}${input}${note}${help}</label>`;
};
const connPill = (c) => (c.unreadable ? '<span class="pill h-bad"><i></i>Connect again</span>' : !c.on ? '<span class="pill h-none"><i></i>Off</span>' : c.test_ok === false ? '<span class="pill h-bad"><i></i>Test failed</span>' : c.test_ok == null ? '<span class="pill h-needs"><i></i>Not tested</span>' : '<span class="pill h-ok"><i></i>Connected</span>');
const connLast = (c) => {
  if (!c.on) return c.unreadable ? `<p class="set-note">Its saved key can't be read with this install's encryption key. Connect it again.</p>` : `<p class="set-note svc-needs">Off until it is connected. It needs ${esc(c.needs)}.</p>`;
  const how = c.how === 'env' ? "Moved from the server's env file" : 'Connected';
  const test = c.tested_at ? `<span class="svc-test ${c.test_ok ? 'ok' : 'bad'}">Last test ${ago(c.tested_at)}: ${esc(c.test_message)}</span>` : '<span class="svc-test">Not tested since it was saved.</span>';
  return `<p class="set-note svc-meta">${how} ${ago(c.connected_at)}. ${test}</p>`;
};
// One connection's card: what it turns on, its state, Test, Connect (or change) and Disconnect.
// The services we recommend for a connection (recommended.js), with "our link" on affiliate links
// and the one line saying what that means.
export function recommendedBlock(r) {
  if (!r?.list?.length) return '';
  const paid = r.list.some((x) => x.affiliate);
  return `<details class="svc-recs"><summary>Recommended services</summary>
    ${r.note ? `<p class="set-note">${esc(r.note)}</p>` : ''}
    <ul>${r.list.map((x) => `<li><span class="svc-rec-name"><a href="${esc(x.url)}" target="_blank" rel="${x.affiliate ? 'sponsored noopener' : 'noopener'}">${esc(x.name)}</a>${x.affiliate ? ' <span class="svc-ours">our link</span>' : ''}</span><span class="set-note">${esc(x.why)}</span></li>`).join('')}</ul>
    ${paid ? `<p class="set-note">${esc(AFFILIATE_NOTE)}</p>` : ''}
    ${r.list.filter((x) => x.legal).map((x) => `<p class="set-note">${esc(x.legal)}</p>`).join('')}
  </details>`;
}

// fold: one line with its state until it is opened (the Connections page).
export function connectionCard(c, { action, people = null, fold = false }) {
  const head = `<h2 class="sec-h">${esc(c.name)}</h2>${connPill(c)}`;
  return `${fold ? `<details class="set-card svc cx-app" id="c-${esc(c.key)}"${c.unreadable || (c.on && c.test_ok === false) || c.open ? ' open' : ''}><summary class="svc-head">${head}</summary><div class="cx-appin">` : `<section class="set-card svc" id="c-${esc(c.key)}"><div class="svc-head">${head}</div>`}
    <p class="svc-gives">${esc(c.gives)}${c.docs ? ` <a href="${esc(c.docs)}" target="_blank" rel="noopener">How to set it up</a>` : ''}</p>
    ${c.host ? `<p class="set-note svc-host">${esc(c.host)}</p>` : ''}
    ${recommendedBlock(RECOMMENDED[c.key])}
    ${connLast(c)}
    ${c.on ? `<div class="svc-acts"><form method="post" action="${action}/test"><button class="btn secondary">Test now</button></form>${people == null ? `<details class="svc-off"><summary class="btn link danger">Disconnect</summary><form method="post" action="${action}/disconnect"><span class="set-note">${esc(c.name)} stops, and its key is deleted, until it is connected again.</span><button class="btn secondary danger">Disconnect ${esc(c.name)}</button></form></details>` : ''}</div>` : ''}
    <details class="svc-edit"${c.on ? '' : ' open'}><summary>${c.on ? 'Change settings' : 'Connect'}</summary>
      <form method="post" action="${action}" class="svc-form">${c.fields.map((f) => connField(f, `${c.key}-`, c.fields)).join('')}
        <div class="set-acts"><button class="btn primary">${c.on ? 'Test and save' : 'Test and connect'}</button><span class="set-note">It is tested live first; nothing is saved unless it works.</span></div>
      </form></details>
    ${people || ''}
  ${fold ? '</div></details>' : '</section>'}`;
}

// host: this server's CPU, memory and GPU in one line, and what fits it per feature (capability.js),
// shown on the cards whose services run on your own server.
// addons: readers of the agent's own machine set in the server's env file, listed so they are known.
// systems: what the assistant can use and who can use each (connectionviews.js), first.
export function connectionsPage({ list, host = '', fit = {}, addons = [], systems = '', open = '' }) {
  const card = (c) => ({ ...c, open: c.key === open, host: fit[c.key] ? `${host} ${fit[c.key]}`.trim() : '' });
  const extra = addons.length
    ? `<section class="set-card svc" id="c-addons"><div class="svc-head"><h2 class="sec-h">Add-ons on the agent's machine</h2></div>
    <p class="svc-gives">Extras for an agent running on its own server. Each reads one thing from that machine over SSH, with its own read-only key and a small program there. They are set in the server's env file, not here, and most installs leave them off. <a href="https://techteamup.com/docs/settings-and-connections/#add-ons" target="_blank" rel="noopener">How to set them up</a></p>
    <ul class="svc-addons">${addons.map((a) => `<li><span class="svc-addon"><b>${esc(a.name)}</b><span class="set-note">${esc(a.what)} <code>${esc(a.key)}</code></span></span>${a.on ? '<span class="pill h-ok"><i></i>On</span>' : '<span class="pill h-none"><i></i>Off</span>'}</li>`).join('')}</ul></section>`
    : '';
  return `<div class="cx-all">${systems}<h2 class="sec-h cx-h">What TechTeamUp runs on</h2><p class="set-note">Each of these works for everyone here once it’s on.</p><div class="cx-apps">${list.map((c) => connectionCard(card(c), { action: `/admin/connections/${encodeURIComponent(c.key)}`, fold: true })).join('')}${extra}</div></div>`;
}

// What an agent reaches (people.js saveAgentAccess), held by the server for everything its key does.
// The main agent holds the account key and reaches everything, so it has no such setting.
function agentAccess(a, workspaces, members, markOf) {
  const n = esc(a.name);
  const on = !!a.reach;
  // Everyone who may use an agent can, in effect, reach what it reaches: say where that is wider than their own.
  const wide = on ? members.filter((p) => p.agents.includes(a.id)).map((p) => ({ p, more: workspaces.filter((w) => a.reach.includes(w.id) && !(p.access?.workspace || []).includes(String(w.id))) })).filter((x) => x.more.length) : [];
  return `<form method="post" action="/admin/agents/${a.id}/access" class="agent-access">${markOf('agentAccess', a.id)}<fieldset class="set-group"><legend>Workspaces ${n} reaches</legend>
      <label class="set-check"><input type="radio" name="on" value="0"${on ? '' : ' checked'}><span>Every workspace</span></label>
      <label class="set-check"><input type="radio" name="on" value="1"${on ? ' checked' : ''}><span>Only these</span></label>
      <div class="ppl-checks agent-ws">${workspaces.map((w) => `<label class="set-check"><input type="checkbox" name="workspace" value="${w.id}"${on && a.reach.includes(w.id) ? ' checked' : ''}><span>${esc(w.name)}</span></label>`).join('')}</div>
      ${wide.map((x) => `<p class="set-msg set-err" role="alert">${esc(x.p.label)} may use ${n} but can't open ${x.more.map((w) => esc(w.name)).join(', ')}. They could be told what ${n} learns there.</p>`).join('')}
      <p class="set-note">TechTeamUp refuses anything else its key asks for: tasks, files, lists and strategy. What it already has in its own history and memory stays with it, so limit an agent before it has worked elsewhere.</p>
      <div class="set-acts"><button class="btn secondary">Save</button></div>
    </fieldset></form>`;
}

// The agents work is done by, how each is connected, and who may use it.
// keys: when the app can replace its agents' keys ({ urgent: whether a helper key is set up});
// fresh: a key just replaced ({ kind: 'mcp' } shows the instruction open, { kind: 'urgent', key }).
// kinds: the kinds of agent the app can work with ({ id, name }), for the main agent's switch and
// Add an agent; selfJoin: the kind ids the app gives the workspace's tools itself (nothing to send).
export function agentsPage({ markOf = () => '', workspaces = [], agents, people, conns, join = '', keys = null, fresh = null, canAdd = false, kinds = [], selfJoin = [] }) {
  const several = agents.length > 1;
  const mainA = agents.find((a) => a.main) || agents[0];
  const kindName = (k) => kinds.find((x) => x.id === k)?.name || k || '';
  const joinsSelf = (a) => selfJoin.includes(a?.kind);
  const kindSelect = (sel) => `<select name="kind">${kinds.map((k) => `<option value="${esc(k.id)}"${k.id === sel ? ' selected' : ''}>${esc(k.name)}</option>`).join('')}</select>`;
  // Must come after mainA/joinsSelf below are known: built where the join card is.
  const newKeyFor = (self) => (keys ? `<form method="post" action="/admin/agents/key" class="set-acts" data-confirm="${self ? 'Issue a new key? The old one stops working at once and TechTeamUp gives your agent the new one.' : 'Issue a new key? The one your agent has now stops working at once, until you send it the new instruction.'}"><button class="btn secondary">Issue a new key</button><span class="set-note">${self ? 'If the key may have leaked: the old one stops working at once and your agent is given the new one.' : 'If the key may have leaked: the old one stops working at once, and you send your agent the new instruction.'}</span></form>` : '');
  // The instruction that joins the agent to this workspace (it holds the MCP key, so it is folded away).
  const joinCard = joinsSelf(mainA) ? `<section class="set-card" id="join"><h2 class="sec-h">${esc(mainA?.name || 'Your agent')} and the workspace</h2><p class="set-note">Nothing to send: TechTeamUp gives ${esc(kindName(mainA?.kind) || 'your agent')} the workspace's tools itself, every time it works on a task.</p>${newKeyFor(true)}</section>` : join ? `<section class="set-card" id="join"><h2 class="sec-h">${several ? `Join ${esc(mainA?.name || 'your main agent')} to this workspace` : 'Join your agent to this workspace'}</h2><p class="set-note">Send this to your agent once, in your usual chat with it: it tells the agent where the workspace's tools are. The key in it is a secret. <a href="/setup">Open the quick setup</a></p><details class="svc-edit"${fresh?.kind === 'mcp' ? ' open' : ''}><summary>Show the instruction</summary>${copyBox(join, 'Instruction for your agent')}</details>${newKeyFor(false)}</section>` : '';
  // The helper key for urgent requests (URGENT_TOKEN), when one is set up.
  const helperCard = keys?.urgent ? `<section class="set-card" id="helper-key"><h2 class="sec-h">Helper key for urgent requests</h2><p class="set-note">Helpers (a second agent, a script) raise urgent requests with this key; it can do nothing else.</p>${fresh?.kind === 'urgent' ? copyBox(fresh.key, 'New helper key') : ''}<form method="post" action="/admin/agents/urgent-key" class="set-acts" data-confirm="Issue a new helper key? The one your helpers have now stops working at once."><button class="btn secondary">Issue a new helper key</button></form></section>` : '';
  // Add another agent: it gets its own key and card below, where it is connected.
  const addCard = canAdd ? `<section class="set-card" id="add-agent"><h2 class="sec-h">Add an agent</h2><p class="set-note">Another agent to give work to, of any kind TechTeamUp works with: each is connected on its own card, and nothing is installed in it. Tasks, workspaces and calls can then go to it, and members use only the agents you tick for them.</p><form method="post" action="/admin/agents/new" class="set-acts agent-add"><label class="set-field">Name<input name="name" maxlength="40" required autocomplete="off" placeholder="e.g. Robin"></label>${kinds.length > 1 ? `<label class="set-field">Which agent${kindSelect(mainA?.kind)}</label>` : ''}<button class="btn primary">Add the agent</button></form></section>` : '';
  // A just-added agent's (or a new key's) instruction goes first, where it can't be missed: it is shown only now.
  const freshA = fresh?.kind === 'agent' ? agents.find((a) => a.id === fresh.id) : null;
  const freshCard = freshA && fresh.join ? `<section class="set-card" id="fresh-agent"><h2 class="sec-h">Send ${esc(freshA.name)} its instruction</h2><p class="set-note">Send this to ${esc(freshA.name)} once, in your usual chat with it. The key in it is a secret and is shown only now.${freshA.connected ? '' : ` Then connect ${esc(freshA.name)} on its card below, so work can go to it.`}</p>${copyBox(fresh.join, `Instruction for ${freshA.name}`)}</section>` : '';
  return freshCard + joinCard + helperCard + agents.map((a) => {
    const c = conns[a.id];
    // What it is doing now, and pause, a new key and remove (the main agent stays: it can be connected afresh).
    const state = a.paused_at
      ? `<p class="set-note agent-state">Paused: its tasks wait, and nothing new goes to it, until you carry it on.</p>`
      : !a.connected
        ? `<p class="set-note agent-state">Not connected yet: connect it above${joinsSelf(a) ? '' : ', then send it its instruction'}. Until then no work goes to it.</p>`
        : several ? `<p class="set-note agent-state">${a.main ? 'The main agent: it works every task not given to another agent, and the chats. ' : ''}${a.open ? `Working ${a.open} open ${a.open === 1 ? 'task' : 'tasks'}.` : 'No open tasks.'}</p>` : '';
    const pauseBtn = `<form method="post" action="/admin/agents/${a.id}/pause"><input type="hidden" name="on" value="${a.paused_at ? 0 : 1}"><button class="btn secondary">${a.paused_at ? 'Carry on' : 'Pause'}</button></form>`;
    const keyBtn = a.main ? '' : `<form method="post" action="/admin/agents/${a.id}/key" data-confirm="Issue a new key for ${esc(a.name)}? The one it has now stops working at once${joinsSelf(a) ? ' and it is given the new one' : ', until you send it the new instruction'}."><button class="btn secondary">Issue a new key</button></form>`;
    const removeBtn = a.main ? '' : `<details class="svc-off"><summary class="btn link danger">Remove</summary><form method="post" action="/admin/agents/${a.id}/remove"><span class="set-note">${a.open ? `Its ${a.open} open ${a.open === 1 ? 'task goes' : 'tasks go'} to ${esc(mainA?.name || 'the main agent')}, with ${a.open === 1 ? 'its conversation' : 'their conversations'}. ` : ''}Its key stops working and nobody can use it. Done tasks keep what it did, as long as ${esc(a.name)} still has it.</span><button class="btn secondary danger">Remove ${esc(a.name)}</button></form></details>`;
    const controls = several || a.paused_at || !a.main ? `<div class="svc-acts agent-ctl">${pauseBtn}${keyBtn}${removeBtn}</div>` : '';
    // The main agent's kind: switching restarts the app on the new one and clears this connection.
    const switcher = a.main && kinds.length > 1 ? `<details class="svc-off agent-switch"><summary class="btn link">Use another kind of agent</summary><form method="post" action="/admin/agents/main/kind" class="agent-kind" data-confirm="Switch ${esc(a.name)} to another kind of agent? TechTeamUp restarts on it and this connection is cleared, so you connect the new one next. Open tasks carry on with the new agent from their notes."><label class="set-field">Which agent${kindSelect(a.kind)}</label><button class="btn secondary">Switch</button></form></details>` : '';
    const extra = state + controls + switcher;
    const members = people.filter((p) => p.role !== 'admin');
    const access = (a.main ? '' : agentAccess(a, workspaces, members, markOf));
    const who = `<form method="post" action="/admin/agents/${a.id}/people" class="agent-people">${markOf('agentPeople', a.id)}<fieldset class="set-group"><legend>Who may use ${esc(a.name)}</legend>
      <p class="set-note">Admins may use every agent.${a.main && a.private ? ` ${esc(a.name)} is private, so members can't be ticked here.` : members.length ? '' : ' There are no members yet: add people on the People tab.'}</p>
      ${members.length && !(a.main && a.private) ? `<div class="ppl-checks">${members.map((p) => `<label class="set-check"><input type="checkbox" name="person" value="${p.id}"${p.agents.includes(a.id) ? ' checked' : ''}><span>${esc(p.label)}${agentLimit(a)}</span></label>`).join('')}</div><div class="set-acts"><button class="btn secondary">Save</button></div>` : ''}
    </fieldset></form>`;
    // Its name, and the rules this install gives it with every run as well as the app's own.
    const about = `<form method="post" action="/admin/agents/${a.id}/about" class="agent-about">${markOf('agentAbout', a.id)}<fieldset class="set-group"><legend>Name and rules</legend>
      <label class="set-field">Name<input name="name" value="${esc(a.name)}" maxlength="40" required autocomplete="off"></label>
      <label class="set-field">Rules for every run<textarea name="rules" rows="5" maxlength="8000">${esc(a.rules || '')}</textarea><span class="set-note">Given to ${esc(a.name)} with every task and chat, after the app's own rules: your house rules, tools only you have, anything it should always know.</span></label>
      <div class="set-acts"><button class="btn secondary">Save</button></div>
    </fieldset></form>`;
    if (!c) return `<section class="set-card svc" id="agent-${a.id}"><div class="svc-head"><h2 class="sec-h">${esc(a.name)}</h2><span class="pill h-none"><i></i>${esc(kindName(a.kind) || 'agent')}</span></div><p class="set-note">Set up in the server file: its adapter has no connection settings here.</p>${extra}${access}${about}${who}</section>`;
    return `<div id="agent-${a.id}" class="agent-card">${connectionCard({ ...c, name: `${a.name}${a.kind && kindName(a.kind) !== a.name ? ` (${kindName(a.kind)})` : ''}`, gives: `${a.main || !several ? 'Does the work on every task and routine it is given' : 'Does the work on the tasks and chats it is given'}${c.local ? ', run on this machine for each task.' : ', through its own API. Nothing is installed in it.'}` }, { action: `/admin/agents/${a.id}/connection`, people: extra + access + about + who })}</div>`;
  }).join('') + addCard;
}

// Who each workspace's new tasks go to, and its default owner and worker (moved from People).
export function newTasksPage({ markOf = () => '', people, agents, brands, assign }) {
  const ownerP = people.find((p) => p.is_owner);
  const workerSelect = (name, sel, blankLabel) => `<select name="${name}"><option value="">${esc(blankLabel)}</option><optgroup label="Agents">${agents.map((a) => `<option value="agent:${a.id}"${sel === `agent:${a.id}` ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}</optgroup><optgroup label="People">${people.map((p) => `<option value="user:${p.id}"${sel === `user:${p.id}` ? ' selected' : ''}>${esc(p.label)}</option>`).join('')}</optgroup></select>`;
  const wsRow = (b) => `<form method="post" action="/people/workspaces/${b.id}" class="ppl-ws" id="w${b.id}">${markOf('newTasks', b.id)}<b class="ppl-ws-n">${esc(b.name)}</b>
    <label>New tasks go to<select name="assign_to">${assign.map((a) => `<option value="${a}"${b.assign_to === a ? ' selected' : ''}>${ASSIGN_WORDS[a]}</option>`).join('')}</select></label>
    <label>Owner<select name="default_owner"><option value="">${esc(ownerP?.label || 'Account owner')}</option>${people.filter((p) => !p.is_owner).map((p) => personOption(p, b.default_owner_id)).join('')}</select></label>
    <label>Worker${workerSelect('default_worker', b.default_worker, `${(agents.find((a) => a.key === 'main') || agents[0])?.name || 'Main agent'}`)}</label>
    <button class="btn secondary">Save</button></form>`;
  return `<section class="set-card"><h2 class="sec-h">Who new tasks go to</h2><p class="set-note">For each workspace: whether its new tasks go to an agent, a person or either, and who owns and works them unless the task says otherwise.</p>${brands.map(wsRow).join('')}</section>`;
}

export function errorsPage({ groups }) {
  const open = groups.filter((g) => g.status === 'new');
  const rest = groups.filter((g) => g.status !== 'new');
  return `<div class="widepage"><h1 class="headline">Errors</h1>
  ${open.length ? `<section class="sec"><div class="rows">${open.map((g) => errorRow(g, false)).join('')}</div></section>` : '<p class="empty">No new errors.</p>'}
  ${rest.length ? `<details class="fold"><summary>Reviewed, fixed or ignored (${rest.length})${I.chevron}</summary><div class="rows">${rest.map((g) => errorRow(g)).join('')}</div></details>` : ''}</div>`;
}

export function errorPage({ group: g, events }) {
  const fix = g.task_ref ? taskTitle(g.task_ref) : null;
  const occ = events
    .map((e) => {
      let detail;
      try {
        detail = e.detail ? JSON.parse(e.detail) : null;
      } catch {
        detail = e.detail;
      }
      const title = e.ref ? taskTitle(e.ref) : null;
      const bits = [
        e.route && e.route !== `/t/${e.ref}` ? `<span>${esc(e.route)}</span>` : '',
        e.ref ? `<span>${title ? `<a href="/t/${esc(e.ref)}">${esc(title)}</a>` : esc(e.ref)}</span>` : '',
        e.action ? `<span>After: ${esc(e.action)}</span>` : '',
        e.build && e.build !== g.last_build ? `<span>Build ${esc(e.build)}</span>` : '',
      ].filter(Boolean).join('');
      const more = detail ? `<pre class="err-detail">${esc(typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2))}</pre>` : '';
      const msg = e.message && e.message !== g.message ? `<p class="err-occ-msg">${esc(e.message)}</p>` : '';
      return `<li class="err-occ"><span class="err-when">${clock(e.at)}</span><div class="err-occ-body"><div class="err-bits">${bits}</div>${msg}${more}</div></li>`;
    })
    .join('');
  return `<div class="widepage"><div class="crumb"><a href="/errors">Errors</a></div>
  <div class="title-row"><h1 class="err-title">${esc(g.message)}</h1><span class="pill ${ERROR_PILL[g.status]}"><i></i>${ERROR_WORD[g.status]}</span></div>
  <p class="sub err-sub"><span>${esc(SOURCE_WORD[g.source] || g.source)} · ${esc(g.kind)}${g.where_at ? ` · ${esc(g.where_at)}` : ''}</span><span>${g.count}× · last ${clock(g.last_seen)}${g.count > 1 ? ` · first ${clock(g.first_seen)}` : ''}</span><span>Build ${esc(g.last_build || '?')}${g.first_build && g.first_build !== g.last_build ? ` (first seen in ${esc(g.first_build)})` : ''}</span></p>
  ${g.task_ref || g.note ? `<p class="err-review">${g.task_ref ? `Fix: <a href="/t/${esc(g.task_ref)}">${esc(fix || g.task_ref)}</a>${g.note ? ' · ' : ''}` : ''}${g.note ? esc(g.note) : ''}</p>` : ''}
  ${g.stack ? `<section class="sec"><h2 class="sec-h">Stack</h2><pre class="err-stack">${esc(g.stack)}</pre></section>` : ''}
  <section class="sec"><h2 class="sec-h">Latest</h2><ol class="err-occs">${occ}</ol></section></div>`;
}

// --- Overview: every workspace's projects, what's coming up ------------------------------------

// "Today", "Tomorrow", "Tue 27 Oct" (with the year when not this year).
export function shortDay(ms, nowMs = Date.now()) {
  const d = dayLabel(ms, nowMs);
  if (d === 'Today' || d === 'Tomorrow') return d;
  const y = (x) => localeDate(x, 'en-GB', { timeZone: appClock.zone, year: 'numeric' });
  return localeDate(ms, 'en-GB', { timeZone: appClock.zone, weekday: 'short', day: 'numeric', month: 'short', ...(y(ms) === y(nowMs) ? {} : { year: 'numeric' }) }).replace(',', '');
}
// A coming item's when: the day, and the time where there is one.
const comingWhen = (it, nowMs) => `${shortDay(it.at, nowMs)}${it.kind === 'routine' || it.time ? ` ${hmOf(it.at)}` : ''}`;
// The same in the Coming up date column: day and time as two parts (side by side on a computer, stacked on a phone).
const comingWhenHtml = (it, nowMs) => `<span class="ov-d">${esc(shortDay(it.at, nowMs))}</span>${it.kind === 'routine' || it.time ? `<span class="ov-tm">${esc(hmOf(it.at))}</span>` : ''}`;
const hmOf = (ms) => localeTime(ms, 'en-GB', { timeZone: appClock.zone, hour: '2-digit', minute: '2-digit' });
const dayMonth = (date, nowMs) => {
  const ms = Date.parse(`${date}T12:00:00Z`);
  const y = (x) => localeDate(x, 'en-GB', { timeZone: appClock.zone, year: 'numeric' });
  return localeDate(ms, 'en-GB', { timeZone: appClock.zone, day: 'numeric', month: 'short', ...(y(ms) === y(nowMs) ? {} : { year: 'numeric' }) });
};

// "Ongoing", "Ends 5 Nov" (or "Ended …"), or nothing for a time-bound one with no date yet.
export function projectKind(p, nowMs = Date.now()) {
  if (p.ongoing) return 'Ongoing';
  if (!p.ends_on) return '';
  const past = p.ends_on < localeDate(nowMs, 'en-CA', { timeZone: appClock.zone });
  return `${past ? 'Ended' : 'Ends'} ${dayMonth(p.ends_on, nowMs)}`;
}

// Coming up labels are short: a task ref in a routine's name is dropped, not spelled out as the task's title.
const LABEL_REF = refPattern((ref) => `\\b${ref}\\b:?\\s*`, 'g');
export const shortLabel = (s) => {
  const t = String(s || '').replace(LABEL_REF(), '').replace(/([(,])\s*,/g, '$1').replace(/\(\s+/g, '(').replace(/[\s,]+\)/g, ')').replace(/\s*\(\)/g, '').replace(/[\s,]+$/, '').replace(/\s{2,}/g, ' ').trim() || String(s || '');
  return t.charAt(0).toUpperCase() + t.slice(1);
};
const scheduleOf = (tt) => scheduleWords(tt.schedule, Date.parse(tt.next_run_at || '') ? hmOf(Date.parse(tt.next_run_at)) : '');
const comingHref = (it) => (it.kind === 'routine' ? esc(routineHref({ id: it.typeId, link_code: it.typeCode, name: it.label })) : `/projects/${esc(it.project.slug)}`);
const comingRow = (it, nowMs, { withProject = true } = {}) =>
  `<a class="row ov-c" href="${comingHref(it)}"><span class="ov-when">${comingWhenHtml(it, nowMs)}</span><span class="row-body"><span class="row-title">${esc(shortLabel(it.label))}</span>${
    withProject ? `<span class="row-meta"><span class="meta-t">${esc(it.project.name === 'Other' ? it.project.brand_name : `${it.project.name} · ${it.project.brand_name}`)}</span></span>` : ''
  }</span>${it.kind === 'routine' ? `<span class="ov-rt" title="A routine runs then">${I.routines}</span>` : ''}</a>`;

// The line under a project's name: its state as written; else what it holds.
function stateLine(p) {
  if (p.state) return p.state;
  const bits = [];
  if (p.open) bits.push(plural(p.open, 'open task', 'open tasks'));
  if (p.routines) bits.push(plural(p.routines, 'routine', 'routines'));
  return bits.length ? bits.join(' · ') : 'Nothing open';
}

const needsPill = (n) => (n ? `<span class="ov-needs">${I.alert}<span>${n} ${n === 1 ? 'needs' : 'need'} you</span></span>` : '');

const isQuiet = (p) => !p.state && !p.open && !p.routines && !p.needs && !p.coming?.length && p.status !== 'review';
export function projectRow(p, { selected = '', nowMs = Date.now() } = {}) {
  const kind = p.ongoing ? '' : projectKind(p, nowMs);
  const next = p.coming?.[0];
  // Nothing going on in it: one short line, so the ones with work stand out.
  const quiet = isQuiet(p);
  const foot = [next ? `<span class="ov-next">${esc(comingWhen(next, nowMs))} · ${esc(shortLabel(next.label))}</span>` : '', needsPill(p.needs)].filter(Boolean).join('');
  return `<a class="row ov-p${quiet ? ' ov-quiet' : ''}${selected === p.slug ? ' sel' : ''}${p.status === 'review' ? ' ov-review' : ''}" href="/projects/${esc(p.slug)}" data-project="${esc(p.slug)}"${p.id && p.name !== 'Other' ? ` data-m="project:${p.id}"` : ''}><span class="row-body"><span class="ov-top"><span class="row-title">${esc(p.name)}</span>${p.state && p.open ? `<span class="sec-n">${plural(p.open, 'open task', 'open tasks')}</span>` : ''}${
    kind ? `<span class="ov-kind">${esc(kind)}</span>` : ''
  }</span><span class="row-line">${esc(plainText(stateLine(p)))}</span>${foot ? `<span class="ov-foot">${foot}</span>` : ''}</span></a>`;
}

// The owner's standing strategy for a workspace (or the whole group): its first point always in
// view, the rest one tap away, with when it last changed and where he said it.
const UK_DAY = zoned({ day: 'numeric', month: 'short', year: 'numeric' }, 'en-GB');
// Its text as paragraphs and a real list ("- " lines), so wrapped points hang under their bullet.
function strategyHtml(text) {
  const out = [];
  let list = [];
  const flush = () => list.length && (out.push(`<ul>${list.map((l) => `<li>${richText(l)}</li>`).join('')}</ul>`), (list = []));
  for (const line of String(text || '').split('\n')) {
    const m = line.match(/^\s*[-*•]\s+(.*)$/);
    if (m) list.push(m[1]);
    else {
      flush();
      if (line.trim()) out.push(`<p>${richText(line.trim())}</p>`);
    }
  }
  flush();
  return out.join('');
}
// The line a strategy is known by: its vision, else the first real point of its notes.
export const strategyLine = (s) => {
  if (!s) return '';
  if (s.vision) return plainText(s.vision.split('\n')[0]);
  const lines = String(s.text || '').split('\n').map((l) => plainText(l.replace(/^\s*[-*•]\s+/, '')).trim()).filter(Boolean);
  return lines.find((l) => !/:$/.test(l)) || lines[0] || '';
};
const partHtml = (title, text) => (text ? `<h3 class="strat-h">${esc(title)}</h3>${strategyHtml(text)}` : '');
export function strategyBox(s, { label = 'Strategy', open = false } = {}) {
  if (!s) return '';
  const meta = `Updated ${esc(UK_DAY.format(new Date(s.updated_at)))}${s.via ? ` · from ${esc(s.via)}` : ''}`;
  const goals = (s.goals || []).filter((g) => g.horizon === 'quarter');
  const body = s.vision || s.strategy || s.values || s.rules || goals.length
    ? `${partHtml('Vision', s.vision)}${partHtml('Strategy', s.strategy)}${goals.length ? `<h3 class="strat-h">This quarter</h3><ul>${goals.map((g) => `<li>${esc(g.title)}${goalNow(g)}</li>`).join('')}</ul>` : ''}${partHtml('Values', s.values)}${partHtml('Working rules', s.rules)}${partHtml('Standing notes', s.text)}`
    : strategyHtml(s.text);
  return `<details class="strat" id="strategy-${esc(s.slug)}"${open ? ' open' : ''}><summary><span class="strat-k">${I.target}${esc(label)}</span><span class="strat-first">${esc(strategyLine(s))}</span>${I.chevron}</summary><div class="strat-body">${body}</div><p class="strat-meta">${meta}</p></details>`;
}

// --- Goals ---------------------------------------------------------------------------
const gnum = (n, unit) => (n == null ? '' : `${localeNumber(Number(n), 'en-GB', { maximumFractionDigits: 2 })}${unit ? (/^[£$€]$/.test(unit) ? '' : ` ${esc(unit)}`) : ''}`);
const gmoney = (n, unit) => (/^[£$€]$/.test(unit || '') ? `${esc(unit)}${gnum(n)}` : gnum(n, unit));
// "19 of 40 orders (from 12)": the figure now, the target and where it started, so the percentage
// (measured from the start, not from zero) reads true.
const goalNow = (g, nowMs) => {
  if (g.target == null) return '';
  if (/^(percent|%)$/i.test(g.unit || '')) g = { ...g, unit: '%' };
  const money = /^[£$€]$/.test(g.unit || '');
  const pctU = g.unit === '%';
  const bare = (n) => (money ? gmoney(n, g.unit) : pctU ? `${gnum(n)}%` : gnum(n));
  const full = (n) => (pctU ? `${gnum(n)}%` : gmoney(n, g.unit));
  // A line to hold: the figure, the line, and how far the wrong side of it the figure is.
  if (g.aim === 'stay_above' || g.aim === 'stay_below') {
    const line = g.target === 0 && g.aim === 'stay_below' ? 'keep at 0' : `keep at ${full(g.target)} or ${g.aim === 'stay_above' ? 'more' : 'less'}`;
    const off = g.state && g.state !== 'on track' ? ` · ${bare(Math.abs(g.current - g.target))} ${g.aim === 'stay_above' ? 'short' : 'over'}` : '';
    return ` <span class="g-now">${g.current == null ? 'Not measured yet' : `${full(g.current)} now`}, ${line}${off}${asOf(g, nowMs)}</span>`;
  }
  if (g.current == null) return ` <span class="g-now">Not measured yet · target ${full(g.target)}${g.baseline != null ? ` from ${bare(g.baseline)}` : ''}</span>`;
  return ` <span class="g-now">${pctU || (g.baseline != null && g.target < g.baseline) ? `${bare(g.current)} now, target ${full(g.target)}` : `${bare(g.current)} of ${full(g.target)}`}${g.baseline != null && g.baseline !== 0 && g.baseline !== g.current ? ` (from ${bare(g.baseline)})` : ''}${asOf(g, nowMs)}</span>`;
};
const dueText = (g, nowMs) => (g.due_on ? `by ${localeDate(`${g.due_on}T12:00:00Z`, 'en-GB', { timeZone: appClock.zone, day: 'numeric', month: 'short', ...(g.due_on.slice(0, 4) === localeDate(nowMs, 'en-CA', { timeZone: appClock.zone }).slice(0, 4) ? {} : { year: 'numeric' }) })}` : '');
// "14 Dec" (with the year when it isn't this year's) on the install's clock.
const dayMon = (at, nowMs = Date.now()) => {
  const yr = (d) => localeDate(d, 'en-CA', { timeZone: appClock.zone }).slice(0, 4);
  return localeDate(at, 'en-GB', { timeZone: appClock.zone, day: 'numeric', month: 'short', ...(yr(at) === yr(nowMs) ? {} : { year: 'numeric' }) });
};
// When a goal's figure was last set, beside the figure.
const asOf = (g, nowMs) => (g.current != null && g.current_at ? ` <span class="g-asof">as of ${esc(dayMon(g.current_at, nowMs))}</span>` : '');
// A goal that reached its target, or was marked met: a tick and the day it happened.
const goalWon = (g, nowMs) => {
  const met = g.status === 'met';
  const at = met ? g.met_at : g.hit_at;
  return `<span class="goal-hit">${I.check}${met ? 'Met' : 'Hit'}${at ? ` ${esc(dayMon(at, nowMs))}` : ''}</span>`;
};
const GOAL_STATES = { 'on track': 'On track', behind: 'Behind', missed: 'Missed' };
// A rate (a percentage) now further from its target than where it started: 0% would read as not begun.
const slid = (g) => /^(percent|%)$/i.test(g.unit || '') && g.current != null && g.baseline != null && g.target != null && (g.target > g.baseline ? g.current < g.baseline : g.current > g.baseline);
function goalRowHtml(g, nowMs) {
  const won = g.hit || g.status === 'met';
  const line = !won && (g.aim === 'stay_above' || g.aim === 'stay_below');
  const pct = won ? 100 : line ? null : g.progress == null ? (g.target != null ? 0 : null) : Math.round(g.progress * 100);
  const work = [g.open_tasks ? plural(g.open_tasks, 'open task', 'open tasks') : '', g.routines ? plural(g.routines, 'routine', 'routines') : ''].filter(Boolean).join(' · ');
  const now = goalNow(g, nowMs).trim();
  // A goal already won needs no work behind it, so only a live one is flagged for having none.
  const meta = [now || (g.target == null ? '<span>No target set</span>' : ''), dueText(g, nowMs) && !won ? `<span>${esc(dueText(g, nowMs))}</span>` : '', won ? (work ? `<span>${work}</span>` : '') : `<span class="${work ? '' : 'g-nowork'}">${work || 'No work linked'}</span>`];
  return `<div class="goal${won ? ' is-hit' : ''}" data-goal="${g.id}"><div class="goal-top"><span class="goal-t">${esc(g.title)}</span>${won ? goalWon(g, nowMs) : line ? (g.state ? `<span class="goal-state${g.state === 'on track' ? '' : ' behind'}">${GOAL_STATES[g.state]}</span>` : '') : slid(g) ? `<span class="goal-down">Slipped from ${gnum(g.baseline)}%</span>` : g.progress != null ? `<span class="goal-pct${pct === 0 ? ' zero' : ''}">${pct}%</span>` : ''}</div>${
    pct != null ? `<div class="goal-bar"><i style="width:${pct}%"></i></div>` : ''
  }<div class="goal-meta">${meta.filter(Boolean).join('')}</div></div>`;
}
// A scorecard number: its figure, and a thin bar (with a tick once reached) only when it counts up to
// its target; a number that should fall shows its figure alone.
function scoreRowHtml(c, goal) {
  const p = scoreProgress(c, goal);
  const reached = p != null && c.current >= c.target;
  return `<div class="score-r${reached ? ' is-hit' : ''}"><span>${esc(c.name)}</span><b>${reached ? I.check : ''}${c.current == null ? '–' : gmoney(c.current, c.unit)}</b>${p != null ? `<span class="goal-bar"><i style="width:${Math.round(p * 100)}%"></i></span>` : ''}<span class="sec-n">${c.target != null ? `target ${gmoney(c.target, c.unit)}` : ''}${c.as_of ? ` · ${esc(c.as_of)}` : ''}</span></div>`;
}
// A workspace's plan on its page: vision, this quarter's goals with the work behind each, the year
// and 3-year goals and the scorecard, then strategy, values and any notes still to sort a tap away.
// Goals marked met stay under their horizon, folded away.
export function planHtml(s, { nowMs = Date.now(), unlinked = null, met = [] } = {}) {
  if (!s) return '';
  if (!s.vision && !s.strategy && !s.values && !s.rules && !s.goals.length && !met.length) return strategyBox(s, { label: 'Strategy' });
  const by = (h) => s.goals.filter((g) => g.horizon === h);
  const metBy = (h) => met.filter((g) => g.horizon === h);
  const metFold = (h) => (metBy(h).length ? `<details class="goal-met"><summary>Met <span class="sec-n">${metBy(h).length}</span>${I.chevron}</summary>${metBy(h).map((g) => goalRowHtml(g, nowMs)).join('')}</details>` : '');
  const goalSec = (h, title, open) => (by(h).length || metBy(h).length ? `<details class="plan-sec"${open ? ' open' : ''}><summary>${esc(title)} <span class="sec-n">${by(h).length}</span>${I.chevron}</summary><div class="goals">${by(h).map((g) => goalRowHtml(g, nowMs)).join('')}${metFold(h)}</div></details>` : '');
  const goalOf = (id) => s.goals.find((g) => g.id === id) || met.find((g) => g.id === id) || null;
  const card = s.scorecard.length
    ? `<details class="plan-sec"><summary>Scorecard <span class="sec-n">weekly</span>${I.chevron}</summary><div class="score">${s.scorecard.map((c) => scoreRowHtml(c, goalOf(c.goal))).join('')}</div></details>`
    : '';
  const words = (title, text) => (text ? `<details class="plan-sec"><summary>${esc(title)}${I.chevron}</summary><div class="strat-body">${strategyHtml(text)}</div></details>` : '');
  const loose = unlinked && unlinked.tasks.length + unlinked.routines.length
    ? `<details class="plan-sec plan-loose"><summary><span class="g-nowork">${plural(unlinked.tasks.length + unlinked.routines.length, 'piece of work serves', 'pieces of work serve')} no goal yet</span>${I.chevron}</summary><div class="rows">${unlinked.tasks.map((t) => `<a class="row" href="/t/${esc(t.ref)}"><span class="row-body"><span class="row-title">${esc(t.title)}</span></span></a>`).join('')}${unlinked.routines.map((r) => `<a class="row" href="${esc(routineHref(r))}"><span class="row-body"><span class="row-title">${esc(r.name)}</span><span class="row-meta"><span class="meta-t">Routine</span></span></span></a>`).join('')}</div></details>`
    : '';
  return `<div class="plan">${s.vision ? `<p class="plan-vision"><span class="strat-k">${I.target}Vision</span>${esc(s.vision)}</p>` : ''}${goalSec('quarter', 'This quarter', true)}${goalSec('1y', 'This year', false)}${goalSec('3y', '3 years', false)}${card}${words('Strategy', s.strategy)}${words('Values', s.values)}${words('Working rules', s.rules)}${words('Standing notes (not yet sorted)', s.text)}${loose}<p class="strat-meta">Updated ${esc(UK_DAY.format(new Date(s.updated_at)))}${s.via ? ` · from ${esc(s.via)}` : ''}</p></div>`;
}
// The dashboard card's goal line: this quarter's goals and how far along they are on average.
// How many of them have hit their target (goals marked met count too), beside it, and how many are a
// line to hold that isn't being held (those have no way to go, so they are not in the average).
export function goalsGlance(s, met = []) {
  const q = (s?.goals || []).filter((g) => g.horizon === 'quarter');
  const won = met.filter((g) => g.horizon === 'quarter').length;
  const hit = q.filter((g) => g.hit).length + won;
  const total = q.length + won;
  if (!total) return '';
  const behind = q.filter((g) => g.state === 'behind' || g.state === 'missed').length;
  // The bar and the words count the same goals: one that is hit is all the way there.
  const known = q.filter((g) => g.hit || g.progress != null);
  const pct = known.length + won ? Math.round(((known.reduce((n, g) => n + (g.hit ? 1 : g.progress), 0) + won) / (known.length + won)) * 100) : null;
  const line = `<span>${hit ? `${hit} of ${plural(total, 'goal', 'goals')} hit this quarter` : plural(total, 'goal this quarter', 'goals this quarter')}${pct != null ? ` · ${pct}% of the way` : ''}</span>`;
  return `<span class="ws-goals">${behind ? `<span class="ws-goals-row">${line}<span class="ws-behind">${behind} behind</span></span>` : line}${pct != null ? `<span class="goal-bar"><i style="width:${pct}%"></i></span>` : ''}</span>`;
}

export const COMING_SHOWN = 5;

// Every workspace and project opens on the same frame: the way up, its name, its views as tabs (a
// workspace), then its content from the top. The tabs stay put on its Tasks, Processes and Routines.
const placeTab = ([key, label, href, n = 0], on) =>
  `<a class="tab place-tab${key === 'chat' ? ' tab-chat' : ''}" href="${esc(href)}"${key === on ? ' aria-current="page"' : ''}>${esc(label)}${n ? ` <span class="tab-n">${n}</span>` : ''}</a>`;
const placeHead = ({ crumb, icon = '', name, title = '', menu = '', extra = '', tabs = [], on = '', label = name }) =>
  `<header class="place-head"><nav class="crumb" aria-label="Where this is">${crumb}</nav><div class="ws-headline"><h1 class="headline ws-head"${title}>${icon}<span class="mi-name">${esc(name)}</span></h1>${extra}${menu}</div>${tabs.length ? `<nav class="tabs place-tabs" aria-label="${esc(label)}">${tabs.map((t) => placeTab(t, on)).join('')}</nav>` : ''}</header>`;

// w: { slug, name, key, id, group, open }. on: summary, tasks, processes, routines or chat.
export function workspaceHead(w, on = 'summary') {
  const q = w.group ? '' : tagQuery([w.slug]);
  return placeHead({
    crumb: '<a href="/overview">Overview</a>',
    icon: wsIcon(w),
    name: w.name,
    menu: w.group ? '' : moreButton(`workspace:${w.id}`, w.name, 'big'),
    on,
    tabs: [['summary', 'Summary', wsHref(w)], ['tasks', 'Tasks', `/${q}`, w.open], ['processes', 'Processes', `/processes${q}`], ['routines', 'Routines', `/routines${q}`], ['chat', 'Chat', wsHref(w, true)]],
  });
}

// A project's own page: where it stands, what needs the owner, its tasks, dates, routines and finished
// work, from the top. Its chat sits beside it on a computer, a tab away on a phone.
export function projectColumn({ p, open = [], done = [], routines = [], processes = [], strategy = null, addTo = null, placeOf = () => null, lineRoutines = [], lineTasks = [], nowMs = Date.now() }) {
  const kind = projectKind(p, nowMs);
  const review =
    p.status === 'review'
      ? `<div class="decide-box k-review"><section class="know k-review decide-card review-card"><p class="call">${I.done}<span>Project ready for your review</span></p>${p.result ? `<div class="decide-sum">${richText(p.result)}</div>` : ''}</section><form class="answer approve" method="post" action="/projects/${esc(p.slug)}/approve"><input type="hidden" name="card" value="${esc(projectCard(p))}"><button class="btn primary" name="approve" value="1">${I.check}<span>Approve</span></button><button class="btn secondary" name="reopen" value="1" formaction="/projects/${esc(p.slug)}/reopen">Not finished</button></form></div>`
      : p.status === 'finished'
        ? `<form class="proj-fin" method="post" action="/projects/${esc(p.slug)}/reopen"><span>${I.done}Finished${p.finished_at ? ` ${esc(stamp(p.finished_at, { nowMs }))}` : ''}</span><button class="btn secondary">Reopen</button></form>`
        : '';
  // Only what waits on the person looking, as on the Tasks tabs. Another person's card is an open task here.
  const needs = open.filter((t) => ['needs_you', 'review'].includes(t.status) && !t.at_work && !othersName(t));
  // Tasks waiting in line for a run slot go below the rest, in the order they will start.
  // A Done task waiting in line goes there too, so no place in it goes unshown.
  const queued = [...open.filter((t) => !needs.includes(t) && placeOf(t)), ...lineTasks.filter((t) => placeOf(t) && !open.some((o) => o.id === t.id))].sort((a, b) => placeOf(a).position - placeOf(b).position);
  // One that picks up by itself on a date is under Upcoming, as on the Tasks tabs.
  const later = open.filter((t) => t.parked && !queued.includes(t)).sort((a, b) => (a.parked.next || Infinity) - (b.parked.next || Infinity) || 0);
  const held = open.filter((t) => (isPaused(t) || isSnoozed(t)) && !queued.includes(t) && !needs.includes(t));
  const others = open.filter((t) => !needs.includes(t) && !queued.includes(t) && !later.includes(t) && !held.includes(t));
  // This project's routine runs waiting in the line are open tasks like any other.
  const mine = lineRoutines.filter((w) => routines.some((tt) => tt.id === w.routine?.typeId));
  const n = (list) => (list.length ? ` <span class="sec-n">${list.length}</span>` : '');
  const sec = (title, body, cls = '') => (body ? `<section class="sec ov-sec${cls ? ` ${cls}` : ''}"><h2 class="sec-h">${title}</h2>${body}</section>` : '');
  const rows = (list) => (list.length ? `<div class="rows">${list.join('')}</div>` : '');
  const routineRow = (tt) => {
    const next = Date.parse(tt.next_run_at || '');
    return `<a class="row" href="${esc(routineHref(tt))}"><span class="row-body"><span class="row-title">${esc(shortLabel(tt.name))}</span><span class="row-meta">${next ? `<span class="meta-t r-next">Next ${esc(comingWhen({ kind: 'routine', at: next }, nowMs).replace(/^To/, 'to'))}</span>` : ''}${tt.schedule ? `<span class="meta-t">${esc(scheduleOf(tt))}</span>` : ''}</span></span></a>`;
  };
  const line = () => {
    // This project's routine runs waiting in the line go among its tasks at their place.
    const items = [...queued.map((t) => ({ position: placeOf(t).position, html: taskRow(t, { place: placeOf(t) }) })), ...mine.map((w) => ({ position: w.position, html: routineLineRow(w) }))].sort((a, b) => a.position - b.position);
    return sec(`In line${n(items)}`, items.length ? `<div class="rows line-rows">${items.map((x) => x.html).join('')}</div>` : '', 'proj-line');
  };
  const nothing = !needs.length && !others.length && !queued.length && !mine.length;
  const work = [
    sec(`${I.alert}Needs you${n(needs)}`, rows(needs.map((t) => taskRow(t, { pillShown: true }))), 'proj-needs'),
    sec(`Open tasks${n(others)}`, `${addTo ? addTaskRow(p, addTo) : ''}${rows(others.map((t) => taskRow(t, { pillShown: true })))}${nothing ? '<p class="empty">No open tasks.</p>' : ''}`),
    line(),
    sec(`Upcoming${n(later)}`, rows(later.map((t) => taskRow(t, { pillShown: true })))),
    sec(`Paused or snoozed by you${n(held)}`, rows(held.map((t) => taskRow(t, { pillShown: true })))),
  ].join('');
  const finished = sec('Finished recently', rows(done.map((t) => taskRow(t, {}))), 'done-sec');
  const side = [
    sec('Coming up', rows((p.coming || []).map((it) => comingRow(it, nowMs, { withProject: false })))),
    sec(`Routines${n(routines)}`, rows(routines.map(routineRow))),
    sec('Processes', rows(processes.map(processRow))),
    strategy && p.brand_slug ? `<p class="sec-links"><a href="/w/${esc(p.brand_slug)}">${esc(p.brand_name)} goals and strategy</a></p>` : '',
  ].join('');
  const about = `${p.state ? `<div class="proj-state">${richText(p.state)}${p.state_at ? ` <span class="sec-n">Updated ${esc(dayMon(p.state_at, nowMs))}</span>` : ''}</div>` : ''}${p.purpose ? `<p class="proj-purpose">${richText(p.purpose)}</p>` : ''}`;
  const crumb = `<a href="/overview">Overview</a><span>/</span>${p.brand_slug ? `<a href="/w/${esc(p.brand_slug)}">${esc(p.brand_name)}</a>` : `<span>${esc(p.brand_name)}</span>`}`;
  const head = placeHead({
    crumb,
    name: p.name,
    title: p.name === 'Other' ? '' : ` data-title="project:${p.id}"`,
    extra: p.ongoing || !kind ? '' : `<span class="ov-kind big">${esc(kind)}</span>`,
    menu: p.name === 'Other' ? '' : moreButton(`project:${p.id}`, p.name, 'big'),
    on: 'summary',
    tabs: [['summary', 'Summary', `/projects/${p.slug}`], ['chat', 'Chat', `/projects/${p.slug}/chat`]],
  }).replace('class="tabs place-tabs"', 'class="tabs place-tabs phone-only"');
  return `<div class="overview place project">${head}${review}${about ? `<div class="proj-about">${about}</div>` : ''}<div class="place-cols"><div class="pl-main">${work}</div><div class="pl-side">${side}</div><div class="pl-more">${finished}</div></div></div>`;
}

// The header of a project's or workspace's chat: whose chat it is, with the way to its page.
const chatHead = ({ href, name, title, sub = '' }) =>
  `<div class="task-head"><a class="back" href="${href}" aria-label="Back to ${esc(name)}">${I.back}</a><nav class="crumb"><a href="${href}">${esc(name)}</a></nav></div>
  <div class="title-row"><h1>${esc(title)}</h1></div>${sub ? `<p class="ws-glance">${sub}</p>` : ''}`;
export function projectChatTop({ p, needs = 0 }) {
  return chatHead({ href: `/projects/${esc(p.slug)}`, name: p.name, title: `${p.name} chat`, sub: [plural(p.open || 0, 'open task', 'open tasks'), needs ? `<b class="g-needs">${needs} need${needs === 1 ? 's' : ''} you</b>` : ''].filter(Boolean).join(' · ') });
}

// --- Dashboard and workspaces -----------------------------------------------------------
// The Chats list (chatcards.js chatsList): the Group, each workspace and the projects under it, each
// opening its chat beside the list, with what needs the owner in it and a dot when something came
// back since its chat was last opened. Hopping between chats keeps this list in place.
// data-key: the chat just used moves up, and a live update (public/morph.js) moves its row with it.
const chatHref = (key) => `/chats/${key}`;
function chatRow(r, selected, { sub = false } = {}) {
  const icon = sub ? '' : workspaceIcon(r.group ? WS_GROUP_KEY : r.wkey || r.name);
  const dot = r.back ? '<i class="new-dot" title="Something came back since you last looked"></i>' : '';
  return `<a data-key="chat-${esc(r.key)}" class="row chat-row${sub ? ' chat-sub' : ''}${selected === r.key ? ' sel' : ''}" href="${esc(chatHref(r.key))}" data-chat="${esc(r.key)}">${dot}${icon}<span class="row-body"><span class="row-title">${esc(r.name)}</span></span>${r.needs ? `<span class="count c-needs" title="${plural(r.needs, 'thing needs', 'things need')} you">${r.needs}</span>` : ''}</a>`;
}
export function chatsColumn(rows, selected = '') {
  const body = rows
    .map((r) => (r.group ? `<div class="rows chat-group">${chatRow(r, selected)}</div>` : `<div class="rows chat-group">${chatRow(r, selected)}${(r.projects || []).map((p) => chatRow(p, selected, { sub: true })).join('')}</div>`))
    .join('');
  return `<div class="chats-list"><h1 class="headline">Chats</h1>${body}</div>`;
}

// The Overview is a dashboard: figures, each opening the list behind it; a card per workspace; the
// next two days; processes with gaps. A workspace's page is its own overview: strategy, projects,
// processes, coming up, with its chat beside it on a computer (a tap away on a phone).
export const WS_GROUP_KEY = 'GROUP';
const wsIcon = (w, size = '') => workspaceIcon(w.group ? WS_GROUP_KEY : w.key || w.name, size ? { size } : {});
const wsHref = (w, chat = false) => `/w/${esc(w.slug)}${chat ? '/chat' : ''}`;

function dashTile({ label, n, href, cls = '', sub = '' }) {
  return `<a class="dash-tile${cls ? ` ${cls}` : ''}${n === 0 ? ' t-zero' : ''}" href="${esc(href)}"><span class="dash-n">${esc(n)}</span><span class="dash-l">${esc(label)}</span>${sub ? `<span class="dash-sub">${sub}</span>` : ''}</a>`;
}

// A workspace's one-line direction: its vision, else the first real point of its strategy.
const wsLine = (w) => strategyLine(w.strategy);

function wsCard(w, nowMs) {
  const foot = [
    `<span>${plural(w.open, 'open task', 'open tasks')}</span>`,
    w.group ? `<span>${plural(w.count, 'workspace', 'workspaces')}</span>` : `<span>${plural(w.projects.filter((p) => p.name !== 'Other').length, 'project', 'projects')}</span>`,
    `<span class="ws-card-next">${w.next ? `<b>${esc(comingWhen(w.next, nowMs))}</b> ${esc(shortLabel(w.next.label))}` : 'Nothing dated coming up'}</span>`,
  ].join('');
  const line = wsLine(w);
  const pills = `${needsPill(w.counts.needs_you + (w.group ? w.urgent || 0 : 0))}${w.counts.review ? `<span class="ov-review-n">${w.counts.review} to review</span>` : ''}`;
  return `<a class="ws-card${w.group ? ' ws-group' : ''}${w.next ? '' : ' no-next'}" href="${wsHref(w)}" data-ws="${esc(w.slug)}"><span class="ws-card-h">${wsIcon(w)}<b>${esc(w.name)}</b>${pills}</span><span class="ws-card-line${line ? '' : ' empty-t'}">${esc(line || 'No strategy written yet')}</span>${goalsGlance(w.strategy, w.met || [])}<span class="ws-card-foot">${foot}</span></a>`;
}

const gapRow = (g) => `<a class="row dash-gap" href="${esc(g.href)}"><span class="row-body"><span class="row-title">${esc(g.name)}</span><span class="row-meta"><span class="meta-t">${g.projects === 1 ? 'On its one project' : `On ${g.with_gaps} of ${g.projects} projects`}</span></span></span><span class="dash-gapn">${plural(g.gaps, 'gap', 'gaps')}</span></a>`;

// Wins: goals hit, goals met and projects finished, newest first, a week at a time. The latest weeks
// show; earlier ones fold away a few weeks at a time.
export const WIN_WEEKS = 4;
const WIN_WORDS = { hit: 'Goal hit', met: 'Goal met', finished: 'Project finished' };
function weekLabel(start, nowMs) {
  const DAY = 86400000;
  const gap = Math.round((weekStart(nowMs) - start) / (7 * DAY));
  return gap <= 0 ? 'This week' : gap === 1 ? 'Last week' : `Week of ${dayMon(start, nowMs)}`;
}
const winRow = (it, nowMs) => `<a class="row win-row" href="${esc(it.href)}"><span class="win-ic">${I.check}</span><span class="row-body"><span class="row-title">${esc(it.title)}</span><span class="row-meta"><span class="meta-t">${esc(WIN_WORDS[it.kind])}${it.workspace ? ` · ${esc(it.workspace)}` : ''}</span></span></span><span class="win-d">${esc(dayMon(it.at, nowMs))}</span></a>`;
const winWeek = (w, nowMs) => `<div class="win-week"><h3 class="win-wk">${esc(weekLabel(w.start, nowMs))}</h3><div class="rows">${w.items.map((it) => winRow(it, nowMs)).join('')}</div></div>`;
function winWeeks(weeks, nowMs) {
  const shown = weeks.slice(0, WIN_WEEKS);
  const rest = weeks.slice(WIN_WEEKS);
  return `${shown.map((w) => winWeek(w, nowMs)).join('')}${rest.length ? `<details class="ov-all win-more"><summary>Earlier weeks${I.chevron}</summary>${winWeeks(rest, nowMs)}</details>` : ''}`;
}
export function winsHtml(weeks, nowMs = Date.now()) {
  return `<section class="sec dash-sec dash-wins"><h2 class="sec-h">${I.done}Wins</h2>${weeks.length ? winWeeks(weeks, nowMs) : '<p class="empty">No goals hit or projects finished yet.</p>'}</section>`;
}

export const DASH_HOURS = 48;
export function dashboardHtml(d) {
  const nowMs = d.nowMs || Date.now();
  const left = usageLeft(d.usage);
  const c = d.counts;
  const needs = c.needs_you + (d.urgent || 0);
  const tiles = [
    dashTile({ label: 'Needs you', n: needs + c.review, href: '/?tab=needs_you', cls: needs + c.review ? 't-amber' : '', sub: c.review ? `${c.review} ready for review` : '' }),
    dashTile({ label: 'Working', n: d.working ?? c.working, href: '/?tab=working', sub: d.inLine ? `${d.inLine} waiting in line` : '' }),
    dashTile({ label: 'Done this week', n: d.doneWeek ?? 0, href: '/?tab=done', cls: 't-done' }),
    dashTile({ label: 'Waiting', n: c.waiting, href: '/?tab=waiting', sub: d.overdue ? `<span class="warn-t">${d.overdue} past give-up</span>` : '' }),
    dashTile({ label: 'Failed runs today', n: d.failed.length, href: d.failed.length === 1 ? routineHref(d.failed[0]) : '/routines', cls: d.failed.length ? 't-red' : '', sub: d.failed[0] ? esc(shortLabel(d.failed[0].name)) + (d.failed.length > 1 ? ` and ${d.failed.length - 1} more` : '') : '' }),
    left == null ? '' : dashTile({ label: 'Claude left this week', n: `${left}%`, href: '/usage', cls: left < 20 ? 't-red' : '' }),
  ].join('');
  const review = d.review.length
    ? `<section class="sec dash-sec"><h2 class="sec-h">${I.done}Projects ready for your review</h2><div class="rows">${d.review.map((p) => projectRow(p, { nowMs })).join('')}</div></section>`
    : '';
  const cards = `<section class="sec dash-sec"><h2 class="sec-h mi-h">Workspaces${addButton('workspace', 'New workspace')}</h2><div class="ws-cards">${[d.group, ...d.workspaces].map((w) => wsCard(w, nowMs)).join('')}</div></section>`;
  const coming = `<section class="sec dash-sec"><h2 class="sec-h">Coming up <span class="sec-n">next ${DASH_HOURS} hours</span></h2>${
    d.coming.length ? `<div class="rows">${d.coming.map((it) => comingRow(it, nowMs)).join('')}</div>` : '<p class="empty">Nothing dated in the next two days.</p>'
  }<p class="sec-links"><a href="/?tab=upcoming">Repeating routines</a></p></section>`;
  const gaps = `<section class="sec dash-sec"><h2 class="sec-h">Process gaps</h2>${d.gaps.length ? `<div class="rows">${d.gaps.map(gapRow).join('')}</div>` : `<p class="empty">${d.processes === 0 ? 'No processes yet.' : 'No gaps: every required step has work behind it.'}</p>`}<p class="sec-links"><a href="/processes">All processes</a></p></section>`;
  return `<div class="dash"><h1 class="headline">Overview</h1><nav class="dash-tiles" aria-label="Where the work stands">${tiles}</nav>${review}${cards}${winsHtml(d.wins || [], nowMs)}<div class="dash-two">${coming}${gaps}</div></div>`;
}

// The Overview for staff (staffoverview.js): their own workspaces, to read. Tasks are the only links.
// A step's state in words for someone who isn't its owner.
const STAFF_WORDS = { failing: 'Last run failed', gap: 'Nothing doing it yet', paused: 'Off', needs: 'Waiting for an answer', progress: 'In progress', waiting: 'Waiting on somebody outside', live: 'Runs by itself', done: 'Done', person: 'As it comes up', optional: 'Not used here' };
const staffWhere = (x, many) => [x.project, many || !x.project ? x.workspace : ''].filter(Boolean).join(' · ');
const staffWhen = (at, time, nowMs) => `<span class="ov-d">${esc(shortDay(at, nowMs))}</span>${time ? `<span class="ov-tm">${esc(hmOf(at))}</span>` : ''}`;
export function staffOverviewHtml(d) {
  const nowMs = d.nowMs;
  if (!d.workspaces.length && !d.open && !d.doneWeek) return '<div class="dash"><h1 class="headline">Overview</h1><p class="empty">You aren\'t in a workspace yet. An admin adds you, and its work shows here.</p></div>';
  const many = d.workspaces.length > 1;
  const row = (x, when, sub, trouble = '') => {
    const inner = `<span class="ov-when">${when}</span><span class="row-body"><span class="row-title">${esc(shortLabel(x.label || x.name))}</span><span class="row-meta"><span class="meta-t">${esc(sub)}</span></span>${trouble ? `<span class="staff-bad">${I.alert}${esc(trouble)}</span>` : ''}</span>`;
    return x.ref ? `<a class="row ov-c" href="/t/${esc(x.ref)}">${inner}</a>` : `<div class="row ov-c still">${inner}</div>`;
  };
  const tiles = [
    dashTile({ label: 'Needs you', n: d.needs, href: '/?tab=needs_you', cls: d.needs ? 't-amber' : '', sub: d.review ? `${d.review} ready for review` : '' }),
    dashTile({ label: 'Working', n: d.working, href: '/?tab=working', sub: d.inLine ? `${d.inLine} waiting in line` : '' }),
    dashTile({ label: 'Waiting', n: d.waiting, href: '/?tab=waiting' }),
    dashTile({ label: 'Done this week', n: d.doneWeek, href: '/?tab=done', cls: 't-done' }),
  ].join('');
  const card = (w) => `<a class="ws-card${w.next ? '' : ' no-next'}" href="/?tags=${esc(w.slug)}"><span class="ws-card-h">${wsIcon(w)}<b>${esc(w.name)}</b>${needsPill(w.needs)}</span><span class="ws-card-foot"><span>${plural(w.open, 'open task', 'open tasks')}</span><span>${plural(w.routines, 'routine', 'routines')}</span><span class="ws-card-next">${w.next ? `<b>${esc(shortDay(w.next.at, nowMs))}${w.next.time ? ` ${esc(hmOf(w.next.at))}` : ''}</b> ${esc(shortLabel(w.next.label))}` : 'Nothing dated coming up'}</span></span></a>`;
  const fold = (rows, shown, what) => (rows.length <= shown + 2 ? `<div class="rows">${rows.join('')}</div>` : `<div class="rows">${rows.slice(0, shown).join('')}</div><details class="ov-all"><summary>See all ${rows.length} ${what}${I.chevron}</summary><div class="rows">${rows.slice(shown).join('')}</div></details>`);
  const coming = `<section class="sec dash-sec"><h2 class="sec-h">Coming up <span class="sec-n">next ${STAFF_DAYS} days</span></h2>${d.coming.length ? fold(d.coming.map((c) => row(c, staffWhen(c.at, c.time, nowMs), staffWhere(c, many))), 8, 'dates') : `<p class="empty">Nothing dated in the next ${STAFF_DAYS} days.</p>`}</section>`;
  const words = (r) => r.words || scheduleOf({ schedule: r.schedule, next_run_at: r.next ? new Date(r.next).toISOString() : null });
  const routines = `<section class="sec dash-sec"><h2 class="sec-h">Routines <span class="sec-n">next run</span></h2>${d.routines.length ? fold(d.routines.map((r) => row(r, r.next ? staffWhen(r.next, true, nowMs) : '<span class="ov-d">Not set</span>', [words(r), staffWhere(r, many)].filter(Boolean).join(' · '), r.failed ? 'Last run failed' : '')), 8, 'routines') : '<p class="empty">No work here repeats by itself yet.</p>'}</section>`;
  const process = (p, x) => {
    const bad = x.steps.filter((s) => ST_BAD.has(s.state)).length;
    return `<details class="staff-proc"><summary><span class="row-body"><span class="row-title">${esc(p.name)}</span><span class="row-meta"><span class="meta-t">${esc(staffWhere({ project: x.name, workspace: x.workspace }, many))}</span></span></span><span class="staff-proc-n">${plural(x.steps.length, 'step', 'steps')}${bad ? `<b>${bad} not running</b>` : ''}</span>${I.chevron}</summary><ol>${x.steps.map((s, i) => `<li><i>${i + 1}</i><span>${esc(s.title)}</span><small>${esc([STAFF_WORDS[s.state], s.who].filter(Boolean).join(' · '))}</small></li>`).join('')}</ol></details>`;
  };
  const procs = d.processes.flatMap((p) => p.projects.map((x) => process(p, x)));
  const processes = procs.length ? `<section class="sec dash-sec"><h2 class="sec-h">Processes</h2><div class="rows">${procs.join('')}</div></section>` : '';
  return `<div class="dash dash-staff"><h1 class="headline">Overview</h1><nav class="dash-tiles" aria-label="Where the work stands">${tiles}</nav>${many ? `<section class="sec dash-sec"><h2 class="sec-h">Your workspaces</h2><div class="ws-cards">${d.workspaces.map(card).join('')}</div></section>` : ''}<div class="dash-two">${coming}${routines}</div>${processes}</div>`;
}

// A workspace's own page: what is in it first (projects, dates), its goals and strategy beside them.
export function workspaceColumn(w, { selected = '' } = {}) {
  const nowMs = Date.now();
  // The projects with something going on; the rest fold to one line (each is still in the sidebar).
  const projectList = (list) => {
    if (!list.length) return '<p class="empty">No projects yet.</p>';
    const rows = (l) => `<div class="rows">${l.map((p) => projectRow(p, { selected, nowMs })).join('')}</div>`;
    const idle = list.filter(isQuiet);
    if (idle.length < 3 || idle.length === list.length) return rows(list);
    return `${rows(list.filter((p) => !idle.includes(p)))}<details class="ov-all ov-idle"><summary>${idle.length} quiet projects${I.chevron}</summary>${rows(idle)}</details>`;
  };
  const strat = `<section class="sec ov-sec ws-strat">${w.strategy ? planHtml(w.strategy, { nowMs, unlinked: w.unlinked, met: w.met || [] }) : '<h2 class="sec-h">Strategy</h2><p class="empty">No strategy written yet.</p>'}</section>`;
  const review = w.review?.length ? `<section class="sec ov-sec"><h2 class="sec-h">${I.done}Ready for your review</h2><div class="rows">${w.review.map((p) => projectRow(p, { selected, nowMs })).join('')}</div></section>` : '';
  const shown = w.coming.slice(0, COMING_SHOWN);
  const rest = w.coming.slice(COMING_SHOWN);
  const coming = w.coming.length
    ? `<section class="sec ov-sec"><h2 class="sec-h">Coming up</h2><div class="rows">${shown.map((it) => comingRow(it, nowMs)).join('')}</div>${rest.length ? `<details class="ov-all"><summary>See all ${w.coming.length}${I.chevron}</summary><div class="rows">${rest.map((it) => comingRow(it, nowMs)).join('')}</div></details>` : ''}</section>`
    : '';
  const body = w.group
    ? `<section class="sec ov-sec"><h2 class="sec-h">Workspaces</h2><div class="rows">${w.workspaces.map((x) => `<a class="row ws-row" href="${wsHref(x)}"><span class="ws-row-ic">${wsIcon(x)}</span><span class="row-body"><span class="row-title">${esc(x.name)}</span><span class="row-line">${esc(wsLine(x) || 'No strategy written yet')}</span></span>${needsPill(x.needs)}</a>`).join('')}</div></section>`
    : `<section class="sec ov-sec"><h2 class="sec-h mi-h">Projects${addButton('project', `New project in ${w.name}`, w.id)}</h2>${projectList(w.projects)}</section>`;
  const gaps = w.gaps?.length ? `<section class="sec ov-sec"><h2 class="sec-h">Process gaps</h2><div class="rows">${w.gaps.map(gapRow).join('')}</div></section>` : '';
  const finished = w.finished?.length ? `<details class="fold ov-fin"><summary>Finished (${w.finished.length})${I.chevron}</summary><div class="rows">${w.finished.map((p) => projectRow(p, { selected, nowMs })).join('')}</div></details>` : '';
  return `<div class="overview place workspace" data-ws="${esc(w.slug)}">${workspaceHead(w, 'summary')}<div class="place-cols"><div>${review}${body}${finished}</div><div>${strat}${coming}${gaps}</div></div></div>`;
}

// The header of a workspace's chat: the workspace at a glance.
export function workspaceChatTop({ w }) {
  const sub = [plural(w.open, 'open task', 'open tasks'), w.needs ? `<b class="g-needs">${w.needs} need${w.needs === 1 ? 's' : ''} you</b>` : ''].filter(Boolean).join(' · ');
  return chatHead({ href: wsHref(w), name: w.name, title: w.group ? 'Group chat' : `${w.name} chat`, sub });
}

// --- Processes ---------------------------------------------------------------------------
// The standard processes (areas > processes > steps), each drawn once with where every project it
// runs on stands. Read-only: the assistant keeps the
// definitions; each step's state on a project is read live from the routines and tasks doing it.
// Who does a step, as a colour: the main agent, another agent, the owner, then each other person one
// of a few colours worked out from their name, so the same person always has the same one.
const PERSON_CLS = ['w-p1', 'w-p2', 'w-p3'];
const whoCls = (who) => {
  if (!who) return 'w-other';
  if (isMainAgent(who)) return 'w-agent';
  if (isAgent(who)) return 'w-agent2';
  if (isOwnerWho(who)) return 'w-owner';
  let h = 0;
  for (const ch of String(who).toLowerCase()) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return PERSON_CLS[h % PERSON_CLS.length];
};
const whoName = (w) => (w ? w.charAt(0).toUpperCase() + w.slice(1) : '');
const whoChip = (s) => (s.role ? `<span class="ps-who ${whoCls(s.role)}"><i aria-hidden="true">${esc(s.who_name.charAt(0))}</i>${esc(s.who_name)}</span>` : '');
// A step's state on a project: its words and colour class. The words live in processes.js (STATES).
const ST_WORDS = { failing: 'Failing', gap: 'Gap', paused: 'Off', needs: 'Needs you', progress: 'In progress', waiting: 'Waiting', live: 'Running', done: 'Done', person: 'As it comes up', optional: 'Not used', na: 'Not for this' };
const ST_ORDER = Object.keys(ST_WORDS);
const ST_BAD = new Set(['failing', 'gap', 'paused']);
const ST_ICON = { live: I.check, done: I.check, failing: I.alert, gap: '+', paused: '–', needs: '!', progress: '…', waiting: I.clock, person: '', optional: '', na: '' };

// A bar of states, one segment per state in order (worst first), sized by how many.
function stateBar(counts, { label = '' } = {}) {
  const total = ST_ORDER.reduce((n, k) => n + (counts[k] || 0), 0);
  if (!total) return '<span class="sbar empty"></span>';
  const segs = ST_ORDER.filter((k) => counts[k] && k !== 'na').map((k) => `<i class="st-${k}" style="flex:${counts[k]}" title="${esc(`${ST_WORDS[k]}: ${counts[k]}`)}"></i>`).join('');
  return `<span class="sbar"${label ? ` aria-label="${esc(label)}"` : ''}>${segs}</span>`;
}
const countsOf = (cells) => cells.reduce((c, x) => ({ ...c, [x.state]: (c[x.state] || 0) + 1 }), {});
// What a process's health reads as, in a few words.
function healthWords(p) {
  if (!p.projects.length) return { cls: 'h-none', text: 'No project runs it' };
  if (p.gaps) return { cls: 'h-bad', text: p.projects.length === 1 ? plural(p.gaps, 'gap', 'gaps') : `${plural(p.gaps, 'gap', 'gaps')} on ${p.projects_with_gaps} of ${p.projects.length} projects` };
  if (p.needs) return { cls: 'h-needs', text: `${p.needs} need${p.needs === 1 ? 's' : ''} you` };
  return { cls: 'h-ok', text: 'All running' };
}
const healthPill = (p) => {
  const h = healthWords(p);
  return `<span class="pill ${h.cls}"><i></i>${esc(h.text)}</span>`;
};

// A process on the map: its name, how it stands, a bar of every step on every project it
// runs on, and its sub-processes, each with its own bar.
const cellsCount = (p) => {
  const all = {};
  for (const pj of p.projects) for (const c of pj.cells) all[c.state] = (all[c.state] || 0) + 1;
  return all;
};
function processCard(p) {
  const h = healthWords(p);
  const subs = (p.sub_views || []).map((s) => `<a class="pc-sub" href="${esc(s.href)}"><span class="pc-sub-n">${esc(s.name)}</span>${stateBar(cellsCount(s))}</a>`).join('');
  const subHead = subs ? `<span class="pc-subs-h">${plural(p.sub_views.length, 'sub-process', 'sub-processes')}</span>` : '';
  const meta = [p.projects.length ? plural(p.projects.length, 'project', 'projects') : '', p.kind_words].filter(Boolean).join(' · ');
  return `<div class="pc"><a class="pc-main" href="${esc(p.href)}"><b class="pc-name">${esc(p.name)}</b><span class="pc-line"><span class="pc-h ${h.cls}">${esc(h.text)}</span><span class="pc-meta">${esc(meta)}</span></span>${p.projects.length ? stateBar(cellsCount(p)) : ''}</a>${subs ? `<div class="pc-subs">${subHead}${subs}</div>` : ''}</div>`;
}

const looseRow = (o) =>
  `<a class="row" href="${esc(o.href)}"><span class="row-body"><span class="row-title">${esc(noRefs(o.name))}</span><span class="row-meta">${o.task ? `<span class="meta-t">For ${esc(noRefs(o.task.title))}</span>` : ''}${o.when ? `<span class="meta-t">${esc(o.when)}</span>` : ''}${o.agent && !isSelfAgent(o.agent) ? `<span class="meta-t">${esc(whoName(o.agent))}</span>` : ''}${o.failed ? '<span class="meta-t warn-t">Last run failed</span>' : ''}</span></span></a>`;

export const PROCESS_TABS = [
  ['map', 'Process map'],
  ['workspace', 'By workspace'],
  ['gaps', 'Gaps'],
  ['loose', 'Not in a process'],
];
// The tab a link names. business is an older name for workspace, in saved links.
export const processTab = (s) => (s === 'business' ? 'workspace' : PROCESS_TABS.some(([k]) => k === s) ? s : 'map');
const processesHref = (slugs, tab) => {
  const q = tagQuery(slugs);
  return `/processes${tab === 'map' ? q : `${q ? `${q}&` : '?'}tab=${tab}`}`;
};

// The Processes page: the map (the processes, under the install's own areas), who runs what, the
// gaps, and the work in no process. With a workspace's head it is that workspace's own.
export function processesPage({ map, tags = [], active = [], tab = 'map', head = '' }) {
  const cur = head && processTab(tab) === 'workspace' ? 'map' : processTab(tab);
  const slugs = active.map((t) => t.slug);
  const top = map.top;
  const withGaps = map.all.filter((p) => p.gaps && !p.subs.length);
  const loose = map.looseGroups.flatMap((g) => g.orphans.filter((o) => o.kind === 'recurring'));
  const counts = { map: top.length, workspace: map.byProject.reduce((n, b) => n + b.projects.length, 0), gaps: top.reduce((n, p) => n + p.gaps, 0), loose: loose.length };
  const tabs = PROCESS_TABS.filter(([k]) => !head || k !== 'workspace').map(([k, label]) => {
    const n = counts[k] || 0;
    return `<a class="tab tab-p${k}${n ? '' : ' zero'}" role="tab" href="${processesHref(slugs, k)}" data-rtab="${k}" id="ptab-${k}" aria-controls="ppanel-${k}" aria-selected="${k === cur}"${k === cur ? '' : ' tabindex="-1"'}><span class="tab-l" data-l="${esc(label)}">${esc(label)}</span><span class="tab-n">${n}</span></a>`;
  }).join('');
  // What the map and the gaps say when there is no process to show.
  const none = `<p class="empty tab-empty">${head ? 'No project here runs a process yet.' : map.scoped ? 'No project with these tags runs a process yet.' : `No processes yet. Ask ${esc(names.assistant || 'your assistant')} to write one down, and it shows here.`}</p>`;
  // The map: the processes in no area, then the areas in order. An area with others under it is a
  // band with those side by side in it; areas with none under them stand side by side themselves.
  const mapBody = () => {
    if (!top.length) return none;
    const column = (a, h) => `<div class="sarea" id="${mapAnchor(a.key)}"><${h} class="sarea-h">${esc(a.name)}</${h}>${a.processes.map(processCard).join('')}</div>`;
    const parts = map.loose.length ? [`<div class="sareas">${map.loose.map(processCard).join('')}</div>`] : [];
    let row = [];
    const endRow = () => {
      if (row.length) parts.push(`<div class="sareas">${row.join('')}</div>`);
      row = [];
    };
    for (const a of map.areas) {
      if (!a.areas.length) {
        row.push(column(a, 'h2'));
        continue;
      }
      endRow();
      const own = a.processes.length ? `<div class="sarea">${a.processes.map(processCard).join('')}</div>` : '';
      parts.push(`<section class="sgroup" id="${mapAnchor(a.key)}"><header class="sg-h"><h2>${esc(a.name)}</h2>${a.about ? `<p>${esc(a.about)}</p>` : ''}</header><div class="sareas">${own}${a.areas.map((x) => column(x, 'h3')).join('')}</div></section>`);
    }
    endRow();
    return `${KEY_LINE}<div class="smap">${parts.join('')}</div>`;
  };
  // Who runs what: each workspace, its projects, the processes each runs and how far along.
  const workspaceBody = () => {
    if (!map.byProject.length) return '<p class="empty tab-empty">No project runs a process yet.</p>';
    return KEY_LINE + map.byProject
      .map((b) => {
        const cards = b.projects
          .map((pj) => {
            const gaps = pj.bad ? `<span class="pc-h h-bad">${plural(pj.bad, 'gap', 'gaps')}</span>` : '';
            const procs = pj.processes
              .map((r) => `<a class="pc-sub pp-proc" href="${esc(r.href)}" title="${esc(`${r.name}: ${r.good} of ${r.of} steps running`)}"><span class="pc-sub-n">${esc(r.name)}</span>${stateBar(countsOf(r.cells))}<span class="pm-of${r.bad ? ' bad' : ''}">${r.good}/${r.of}</span></a>`)
              .join('');
            return `<div class="pc"><a class="pc-main" href="/projects/${esc(pj.slug)}"><b class="pc-name">${esc(pj.name)}</b><span class="pc-line"><span class="pc-meta">${plural(pj.processes.length, 'process', 'processes')}</span>${gaps}</span></a><div class="pc-subs">${procs}</div></div>`;
          })
          .join('');
        const idle = b.idle.length ? `<details class="fold pp-idle"><summary>Runs no process (${b.idle.length})${I.chevron}</summary><p class="pp-idle-l">${b.idle.map((x) => `<a href="/projects/${esc(x.slug)}">${esc(x.name)}</a>`).join(', ')}</p></details>` : '';
        return `<section class="sec pp-ws"><h2 class="sec-h">${mono(b.key)}${esc(b.name)}</h2>${cards ? `<div class="sareas">${cards}</div>` : ''}${idle}</section>`;
      })
      .join('');
  };
  const gapsBody = () => {
    if (!top.length) return none;
    if (!withGaps.length) return '<p class="empty tab-empty">No gaps: every required step is done on every project.</p>';
    return withGaps
      .map((p) => {
        const rows = p.projects
          .filter((pj) => pj.bad)
          .map((pj) => {
            const bad = pj.cells.map((c, i) => ({ c, s: p.steps[i] })).filter((x) => ST_BAD.has(x.c.state));
            return `<a class="row" href="${esc(pj.href)}"><span class="row-body"><span class="row-title">${esc(pj.name)}</span><span class="row-meta"><span class="meta-t">${esc(pj.brand)}</span><span class="meta-t warn-t">${esc(bad.map((x) => `${x.s.title}: ${ST_WORDS[x.c.state].toLowerCase()}`).join(' · '))}</span></span></span>${stateBar(countsOf(pj.cells))}</a>`;
          })
          .join('');
        return `<section class="sec"><h2 class="sec-h"><a href="${esc(p.href)}">${esc(p.parent ? `${p.parent.name} › ${p.name}` : p.name)}</a></h2><div class="rows">${rows}</div></section>`;
      })
      .join('');
  };
  const looseBody = () => {
    const kinds = (g, k) => g.orphans.filter((o) => o.kind === k);
    const fold = (label, list) => (list.length ? `<details class="fold"><summary>${label} (${list.length})${I.chevron}</summary><div class="rows">${list.map(looseRow).join('')}</div></details>` : '');
    const none = loose.length ? '' : '<p class="loose-note">Every repeating routine does a step of a process.</p>';
    const groups = map.looseGroups
      .map((g) => {
        const rec = kinds(g, 'recurring');
        return `<section class="sec"><h2 class="sec-h">${g.brand.key ? mono(g.brand.key) : ''}${esc(g.brand.name)}</h2>${rec.length ? `<div class="rows">${rec.map(looseRow).join('')}</div>` : ''}${fold('Follow-ups of a task', kinds(g, 'followup'))}${fold('One-off checks', kinds(g, 'once'))}${fold('Paused', kinds(g, 'paused'))}</section>`;
      })
      .join('');
    return none + groups || '<p class="empty tab-empty">Everything is in a process.</p>';
  };
  const panels = [
    ['map', mapBody],
    ['workspace', workspaceBody],
    ['gaps', gapsBody],
    ['loose', looseBody],
  ]
    .map(([k, body]) => `<section class="tabpanel" role="tabpanel" id="ppanel-${k}" data-rpanel="${k}" aria-labelledby="ptab-${k}"${k === cur ? '' : ' hidden'}>${body()}</section>`)
    .join('');
  const out = `<div class="widepage processes">${head || `${filterBar(active, '/processes')}<div class="head-row"><h1 class="headline">Processes</h1>${filterLink(tags, active, '/processes')}</div>`}<div class="tabs-fit"><nav class="tabs r-tabs" role="tablist" aria-label="Processes" data-rtabs>${tabs}</nav></div>${panels}</div>`;
  // From a workspace, a process opens on that workspace's projects and stays in it.
  return head && active[0] ? out.replace(/href="(\/processes\/[a-z0-9-]+)"/g, `href="$1${tagQuery([active[0].slug])}"`) : out;
}

// Every part of the trail opens something: an area opens the map at its band or column, where the
// processes in it are.
export const mapAnchor = (key) => `area-${String(key || '').toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
const crumbOf = (p, extra = '') => {
  const area = (key, name) => (key ? `<span>/</span><a href="/processes#${mapAnchor(key)}">${esc(name)}</a>` : '');
  return `<nav class="crumb" aria-label="Breadcrumb"><a href="/processes">Processes</a>${area(p.area?.group, p.area?.group_name)}${area(p.area?.key, p.area?.name)}${p.parent ? `<span>/</span><a href="${esc(p.parent.href)}">${esc(p.parent.name)}</a>` : ''}${extra}</nav>`;
};
const badges = (s) =>
  [
    s.requirement === 'optional' ? '<span class="pbadge b-opt">Optional</span>' : '',
    s.requirement === 'decision' ? `<span class="pbadge b-dec" title="${esc(s.question)}">Decision</span>` : '',
    s.gate ? '<span class="pbadge b-gate">Go / no-go</span>' : '',
  ].join('');
const cellBox = (c, { href = '', title = '' } = {}) => {
  const inner = c.sub ? `<span class="cf">${c.good}/${c.of}</span>` : ST_ICON[c.state] || '';
  const tip = esc(title || ST_WORDS[c.state]);
  // A sub-process part done fills from the bottom by how much of it runs.
  const fill = c.sub && c.of && c.good < c.of ? ` style="--pct:${Math.round((100 * c.good) / c.of)}%"` : '';
  const cls = `pcell st-${c.state}${fill ? ' part' : ''}`;
  return href ? `<a class="${cls}" href="${esc(href)}" title="${tip}" aria-label="${tip}"${fill}>${inner}</a>` : `<span class="${cls}" title="${tip}" aria-label="${tip}"${fill}>${inner}</span>`;
};

// One key for every bar and box on the process pages.
const KEY_WORDS = { live: 'Running or done', progress: 'In progress', waiting: 'Waiting on somebody outside', needs: 'Needs you', person: 'As it comes up', optional: 'Not used', paused: 'Routine off', gap: 'Gap or failing' };
const KEY_LINE = `<p class="pkey pkey-top">${Object.entries(KEY_WORDS).map(([k, w]) => `<span><i class="kdot st-${k}"></i>${esc(w)}</span>`).join('')}</p>`;

// A process: the steps in order (with how many projects stand where on each), then every project it
// runs on as a row of its steps.
export function processPage({ p, active = [], place = null }) {
  const flow = p.steps
    .map((s) => {
      const c = p.counts[s.pos - 1] || {};
      const good = ['live', 'done', 'needs', 'progress', 'waiting'].reduce((n, k) => n + (c[k] || 0), 0);
      const bad = (c.gap || 0) + (c.failing || 0) + (c.paused || 0);
      const line = p.projects.length ? (bad ? `<span class="pf-bad">Gaps on ${bad} of ${p.projects.length}</span>` : good ? `<span class="pf-ok">Covered on ${good}</span>` : c.person ? '<span class="pf-mut">As it comes up</span>' : '<span class="pf-mut">Not used</span>') : '';
      const who = s.sub || (p.owner && s.role === p.owner) ? '' : whoChip(s);
      const head = `<span class="pf-n ${whoCls(s.role)}">${s.pos}</span><b class="pf-t">${esc(s.title)}</b>${s.sub ? I.chevron : ''}`;
      const inner = `<div class="pf-top">${head}</div>${who || badges(s) ? `<div class="pf-badges">${who}${badges(s)}</div>` : ''}${s.requirement === 'decision' && s.question ? `<p class="pf-q">${esc(s.question)}</p>` : ''}${p.projects.length ? `<div class="pf-foot">${stateBar(c)}${line}</div>` : ''}`;
      return `<li class="pf${s.requirement !== 'required' ? ' opt' : ''}${s.sub ? ' sub' : ''}">${s.sub ? `<a class="pf-card" href="${esc(s.sub.href)}">${inner}</a>` : `<div class="pf-card">${inner}</div>`}</li>`;
    })
    .join('');
  const groups = [];
  for (const pj of p.projects) {
    let g = groups.find((x) => x.brand === pj.brand);
    if (!g) groups.push((g = { brand: pj.brand, key: pj.brand_key, rows: [] }));
    g.rows.push(pj);
  }
  const head = `<tr><th class="pm-proj" scope="col">Project</th>${p.steps.map((s) => `<th scope="col" class="pm-step${s.requirement !== 'required' ? ' opt' : ''}" title="${esc(s.title)}"><span class="pm-n">${s.pos}</span><span class="pm-t">${esc(s.title)}</span>${s.requirement !== 'required' ? `<span class="pm-opt">${s.requirement}</span>` : ''}</th>`).join('')}<th class="pm-prog" scope="col">Done</th></tr>`;
  const body = groups
    .map(
      (g) =>
        `<tr class="pm-brand"><th colspan="${p.steps.length + 2}" scope="rowgroup">${mono(g.key)}${esc(g.brand)}</th></tr>${g.rows
          .map((pj) => `<tr><th class="pm-proj" scope="row"><a href="${esc(pj.href)}">${esc(pj.name)}</a></th>${pj.cells.map((c, i) => `<td>${cellBox(c, { href: pj.href, title: `${p.steps[i].title}: ${ST_WORDS[c.state]}${c.sub ? ` (${c.good} of ${c.of})` : ''}${c.note ? `. ${c.note}` : ''}` })}</td>`).join('')}<td class="pm-prog"><span class="pm-of${pj.bad ? ' bad' : ''}">${pj.good}/${pj.of}</span></td></tr>`)
          .join('')}`,
    )
    .join('');
  const matrix = p.projects.length
    ? `<section class="sec pm-sec"><h2 class="sec-h">Projects that run it</h2><div class="pm-wrap"><table class="pmatrix">${`<thead>${head}</thead>`}<tbody>${body}</tbody></table></div></section>`
    : '<p class="empty">No project runs this process.</p>';
  const meta = [p.kind_words, p.projects.length ? `Run by ${plural(p.projects.length, 'project', 'projects')}` : '', p.owner ? `Owner ${p.owner_name}` : ''].filter(Boolean).map(esc).join(' · ');
  return `<div class="widepage processes process-page">${place ? `<div class="crumb"><a href="/w/${esc(place.slug)}">${esc(place.name)}</a><span>/</span><a href="/processes${tagQuery([place.slug])}">Processes</a></div>` : `${filterBar(active, `/processes/${p.slug}`)}${crumbOf(p)}`}
  <div class="title-row"><h1>${esc(p.name)}</h1>${healthPill(p)}</div>
  <p class="sub"><span>${meta}${place ? ` · <a href="/processes/${esc(p.slug)}">See every workspace</a>` : ''}</span></p>
  ${p.purpose ? `<p class="p-done"><b>Goal</b> ${esc(p.purpose)}</p>` : ''}
  ${p.done_when ? `<p class="p-done"><b>Judged by</b> ${esc(p.done_when)}</p>` : ''}
  <a class="ov-chat r-chat p-chat" href="${esc(p.chat_href)}"><span class="ov-chat-ic">${I.chat}</span><span class="ov-chat-b"><b>Chat about this process</b></span>${I.chevron}</a>
  ${p.projects.length ? KEY_LINE : ''}
  <section class="sec"><h2 class="sec-h">The process</h2><ol class="pflow">${flow}</ol></section>
  ${matrix}</div>`;
}

// One step of a project's map: what it is, its state here and what does it.
function projectStep(s, nowMs, nested = false) {
  const c = s.cell || { state: 'na' };
  const links = (c.links || [])
    .map((l) => {
      if (l.kind === 'system') return l.href ? `<a class="ps-link" href="${esc(l.href)}" target="_blank" rel="noopener">${I.external}<span>${esc(l.name)}</span></a>` : `<span class="ps-link">${I.flow}<span>${esc(l.name)}</span></span>`;
      const next = l.next_run_at ? Date.parse(l.next_run_at) : NaN;
      const when = l.kind === 'routine' ? `${esc(l.when || '')}${Number.isFinite(next) && !/^Once/.test(l.when || '') ? `<span class="nw"> · next ${esc(comingWhen({ kind: 'routine', at: next }, nowMs))}</span>` : ''}` : esc(STATUS_LABELS[l.status] || l.status || '');
      return `<a class="ps-link" href="${esc(l.href)}">${l.kind === 'routine' ? I.routines : I.inbox}<span>${esc(noRefs(l.name))}</span>${l.state && l.state !== 'live' && l.state !== 'done' ? `<b class="ps-st st-${l.state}">${esc(ST_WORDS[l.state])}</b>` : ''}</a>${when ? `<span class="ps-when">${I.clock}<span>${when}</span></span>` : ''}`;
    })
    .join('');
  const sub = s.sub_steps ? `<ol class="pmap nested">${s.sub_steps.map((x) => projectStep(x, nowMs, true)).join('')}</ol>` : '';
  const title = s.sub ? `<a href="${esc(s.sub.href)}">${esc(s.title)}</a>` : esc(s.title);
  const note = c.sub ? '' : c.state === 'gap' ? 'No routine or task does this here yet' : c.state === 'person' ? `${s.who_name} does this as it comes up${s.cadence ? ` (${s.cadence.toLowerCase()})` : ''}` : c.state === 'optional' ? (s.requirement === 'decision' ? `Decision: ${s.question}` : 'Optional, not used here') : c.note || '';
  return `<li class="ps st-${c.state}${nested ? ' n' : ''}"><span class="ps-n ${whoCls(s.role)}" aria-hidden="true">${s.pos}</span><div class="ps-card"><div class="ps-top"><b class="ps-t">${title}</b><span class="ps-state st-${c.state}">${c.sub ? `${c.good} of ${c.of}` : esc(ST_WORDS[c.state])}</span></div>${(!isMainAgent(s.role) && !s.sub) || badges(s) ? `<div class="ps-meta">${!isMainAgent(s.role) && !s.sub ? whoChip(s) : ''}${badges(s)}</div>` : ''}${note ? `<p class="ps-note">${esc(note)}</p>` : ''}${links ? `<div class="ps-links">${links}</div>` : ''}${sub}</div></li>`;
}

// One project on one process: where it is, every step and what does it.
export function processOnProjectPage(r, nowMs = Date.now()) {
  const p = r.process;
  // The bar counts the same steps as its words: the top-level steps, each by its state here.
  const counts = countsOf(r.steps.map((s) => s.cell));
  const body = r.on
    ? `${KEY_LINE}<div class="pop-prog">${stateBar(counts)}<span class="pm-of${r.bad ? ' bad' : ''}">${r.good} of ${r.of} steps running</span></div><ol class="pmap">${r.steps.map((s) => projectStep(s, nowMs)).join('')}</ol>`
    : `<p class="empty">${esc(r.project.name)} doesn't run ${esc(p.name)}.</p>`;
  return `<div class="widepage processes pop">${crumbOf(p, `<span>/</span><a href="${esc(p.href)}">${esc(p.name)}</a>`)}
  <div class="title-row"><h1>${esc(r.project.name)}</h1></div>
  <p class="sub"><span>${esc(p.name)} · ${esc(r.project.brand)}</span> · <a href="/projects/${esc(r.project.slug)}">Project</a></p>
  ${body}</div>`;
}

// A process's chat page column (left of the chat on a computer).
export function processColumn({ p }) {
  return `<div class="process-col">${crumbOf(p)}<div class="title-row"><h1>${esc(p.name)}</h1>${healthPill(p)}</div><p class="sub"><a href="${esc(p.href)}">Back to the map</a></p><ol class="pcol-steps">${p.steps.map((s) => `<li><span class="pf-n ${whoCls(s.role)}">${s.pos}</span><span>${esc(s.title)}</span></li>`).join('')}</ol></div>`;
}

// A process as one row on a project's page: where the project is on it.
export function processRow(pr) {
  return `<a class="row prow" href="${esc(pr.href)}"><span class="row-body"><span class="row-title">${esc(pr.name)}</span><span class="row-meta">${pr.area ? `<span class="meta-t">${esc(pr.area)}</span>` : ''}${pr.bad ? `<span class="meta-t warn-t">${plural(pr.bad, 'gap', 'gaps')}</span>` : ''}</span>${stateBar(countsOf(pr.cells))}</span><span class="pm-of${pr.bad ? ' bad' : ''}">${pr.good}/${pr.of}</span></a>`;
}

// The header of a process's chat.
export function processChatTop({ p }) {
  const sub = [esc([p.area?.group_name, p.area?.name].filter(Boolean).join(' · ')), esc(plural(p.projects.length, 'project', 'projects')), p.gaps ? `<b class="warn-t">${esc(plural(p.gaps, 'gap', 'gaps'))}</b>` : ''].filter(Boolean).join(' · ');
  return `<div class="task-head"><a class="back" href="${esc(p.href)}" aria-label="Back to the process">${I.back}</a><nav class="crumb"><a href="/processes">Processes</a><span>/</span><a href="${esc(p.href)}">${esc(p.name)}</a></nav></div>
  <div class="title-row"><h1 title="${esc(p.name)}">Chat: ${esc(p.name)}</h1></div>
  <p class="sub r-chat-sub"><span>${sub}</span></p>`;
}

// Admin settings > Estimates: how well the finish times shown on Working tasks have matched what
// happened, and how long work usually takes (the benchmarks the estimates are drawn from).
export function estimatesPage(r) {
  const pctTxt = (x) => (x == null ? '' : `${x}%`);
  const ratio = (s) => (s?.n ? `${s.median_ratio}x` : '');
  const line = (label, s, why) => `<tr><th scope="row">${esc(label)}<span class="est-why">${esc(why)}</span></th><td>${s?.n || 0}</td><td>${s?.n ? ratio(s) : '-'}</td><td>${s?.n ? pctTxt(s.within_25) : '-'}</td><td>${s?.n ? pctTxt(s.within_50) : '-'}</td><td>${s?.n ? `${s.median_miss_minutes} min` : '-'}</td></tr>`;
  const c = r.correction;
  const checked = (r.agent.raw?.n || 0) + (r.history?.n || 0) + (r.routine?.n || 0);
  const corr = c.applied
    ? `${names.assistant}'s estimates are shown at ${c.factor} times the time it gave, from its last ${c.from} checked against what happened${c.raw != null && c.raw !== c.factor ? ` (they ran at ${c.raw} times; the correction is kept between ${c.low} and ${c.high})` : ''}.`
    : `${names.assistant}'s estimates are shown as given until ${c.needs} have been checked against what happened (${c.from} so far).`;
  const days = [7, 30, 90].map((d) => `<a class="tab" href="/admin/estimates?days=${d}"${d === r.days ? ' aria-selected="true" aria-current="page"' : ''}><span class="tab-l" data-l="${d} days">${d} days</span></a>`).join('');
  const recent = r.recent.map((p) => {
    const miss = p.ended_at - p.estimated_end;
    const close = Math.abs(p.actual_minutes - p.shown_minutes) <= Math.max(2, 0.25 * p.shown_minutes);
    return `<tr><td class="est-task">${esc(noRefs(p.title))}</td><td>${p.kind === 'agent' ? esc(names.assistant) : p.kind === 'routine' ? 'Routine history' : 'Past work'}</td><td>${esc(stamp(p.made_at, { time: true }))}</td><td>${esc(stamp(p.estimated_end, { time: true }))}</td><td>${esc(stamp(p.ended_at, { time: true }))}</td><td class="${close ? 'est-ok' : 'est-off'}">${miss >= 0 ? `${duration(miss)} later` : `${duration(-miss)} sooner`}</td></tr>`;
  }).join('');
  const bench = r.benchmarks.map((b) => `<tr><td>${b.kind === 'new' ? 'New task' : 'Reply to a message'}</td><td>${esc(b.work === 'All' ? 'All work' : b.work)}</td><td>${b.n}</td><td>${duration(b.median_minutes * 60_000)}</td><td>${duration(b.p25_minutes * 60_000)} to ${duration(b.p75_minutes * 60_000)}</td></tr>`).join('');
  return `<section class="set-card est-page">
    <h2 class="sec-h">Estimates</h2>
    <p class="set-note">Each Working task shows how far along it is and when it should be back with you. This page checks those finish times against when the work really came back (a question, a review or a wait), so you can see how far to trust them.</p>
    <nav class="tabs est-days" aria-label="Period">${days}</nav>
    ${checked ? '' : `<p class="empty">No estimate has been checked against what happened in the last ${r.days} days yet. Each one is checked as soon as its task comes back to you.</p>`}<div class="est-scroll"${checked ? '' : ' hidden'}><table class="est-table">
      <thead><tr><th scope="col">Estimate from</th><th scope="col" title="Stretches of work that ended in this period with an estimate of this kind">Checked</th><th scope="col" title="How many times the estimated time the work really took (the middle value): above 1x it took longer">Took vs estimate</th><th scope="col" title="Share that finished within a quarter of the estimated time either way">Within 25%</th><th scope="col" title="Share that finished within half the estimated time either way">Within 50%</th><th scope="col" title="How far the finish was from the estimate, either way: the middle value">Typical miss</th></tr></thead>
      <tbody>${line(`${names.assistant}, corrected`, r.agent.shown, 'the time shown on the task')}${line(`${names.assistant}, as it said`, r.agent.raw, 'before the correction')}${line('Past work', r.history, `similar tasks, before ${names.assistant} gave a time`)}${line('Routine history', r.routine, "a routine run, from the routine's own runs")}${r.steps?.n ? line('Step rate', r.steps, `time per step so far, when ${names.assistant} gave steps (measured, not shown)`) : ''}</tbody>
    </table></div>
    <p class="set-note">${esc(corr)}</p>
    <h3 class="sec-h">Latest finished</h3>
    ${recent ? `<div class="est-scroll"><table class="est-table est-recent"><thead><tr><th scope="col">Task</th><th scope="col">From</th><th scope="col">Estimated at</th><th scope="col">Said it would be back</th><th scope="col">Came back</th><th scope="col">Miss</th></tr></thead><tbody>${recent}</tbody></table></div>` : '<p class="empty">Nothing finished with an estimate in this period yet.</p>'}
    <h3 class="sec-h">How long work usually takes</h3>
    <p class="set-note">How much work a task takes before it comes back to you (time with a turn or a helper going, so hours parked between scheduled checks don't count), over the last 60 days, whatever the period above. Half of them land in the middle range. Estimates from past work are drawn from these.</p>
    ${bench ? `<div class="est-scroll"><table class="est-table"><thead><tr><th scope="col">Starting from</th><th scope="col">Type of work</th><th scope="col">Tasks</th><th scope="col">Usually</th><th scope="col">Middle half</th></tr></thead><tbody>${bench}</tbody></table></div>` : '<p class="empty">Not enough finished work yet.</p>'}
  </section>`;
}

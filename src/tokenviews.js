// The Usage page: where the assistant's model allowance goes. Server-rendered, no
// scripts: period tabs and filters are plain links.
import { esc, money } from './views.js';
import { agentName, claudeAccountName } from './runs.js';
import { CATEGORIES, CATEGORY_NOTES, RUN_KINDS, TTU_START_DAY } from './tokens.js';
import { routineHref } from './links.js';
import { appClock, localeDate, localeTime } from './clock.js';

export const PERIODS = [
  [1, 'Today'],
  [7, '7 days'],
  [30, '30 days'],
  [90, '90 days'],
  [180, '6 months'],
];
const CAT_ORDER = Object.keys(CATEGORIES);
const catClass = (c) => `tc-${CAT_ORDER.includes(c) ? c : 'unknown'}`;

export function fmtTok(n) {
  const v = Number(n) || 0;
  const a = Math.abs(v);
  if (a >= 1e9) return `${(v / 1e9).toFixed(a >= 1e10 ? 1 : 2)}B`;
  if (a >= 1e6) return `${(v / 1e6).toFixed(a >= 1e7 ? 0 : 1)}M`;
  if (a >= 1e3) return `${Math.round(v / 1e3)}k`;
  return String(Math.round(v));
}
const pct = (x, digits = 0) => `${(100 * (Number(x) || 0)).toFixed(digits)}%`;
// A share: one decimal under 10%, and never "0%" for something that is not zero.
const sharePct = (x) => {
  const v = 100 * (Number(x) || 0);
  if (v > 0 && v < 0.1) return '<0.1%';
  return `${v.toFixed(v < 10 ? 1 : 0)}%`;
};
const plural = (n, one, many) => `${num(n)} ${Math.round(n) === 1 ? one : many}`;
const share = (part, whole) => (whole ? part / whole : 0);
const num = (n) => Math.round(Number(n) || 0).toLocaleString('en-GB');
const ctxPer = (r) => ((r.input || 0) + (r.cache_read || 0) + (r.cache_write || 0)) / Math.max(1, r.calls || 0);
const dayLabel = (d, weekly) => {
  const dt = new Date(`${d}T12:00:00Z`);
  const s = localeDate(dt, 'en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return weekly ? `w/c ${s}` : s;
};
export function modelLabel(k) {
  const [model, provider] = String(k).split('|');
  const c = model.match(/^claude-([a-z]+)-(\d+)(?:-(\d+))?/i);
  const name = c ? `${c[1][0].toUpperCase()}${c[1].slice(1)} ${c[2]}${c[3] ? `.${c[3]}` : ''}` : model.replace(/^gpt-/i, 'GPT-') || 'unknown';
  return provider ? `${name} · ${provider}` : name;
}
// The pool's labels in the names the nav indicator uses.
export function accountLabel(k) {
  const [provider, raw] = String(k).split('|');
  const label = String(raw || '').replace(/^[a-z]+:/, ''); // team agents name the main agent's pool accounts '<agent>:<label>'
  if (provider === 'openai-codex' || provider === 'codex') return label ? `OpenAI Codex (${label})` : 'OpenAI Codex (not recorded)';
  if (provider === 'anthropic') return label ? claudeAccountName(label) : 'Claude (not recorded)';
  return `${provider || 'other'}${label ? ` (${label})` : ''}`;
}

const q = (state, change) => {
  const s = { days: state.days, brand: state.brand?.key || '', cat: state.cat || '', ...change };
  const p = new URLSearchParams();
  if (s.days !== 7) p.set('days', s.days);
  if (s.brand) p.set('brand', s.brand);
  if (s.cat) p.set('cat', s.cat);
  const str = p.toString();
  return `/usage${str ? `?${str}` : ''}`;
};

function bar(part, top, cls = '') {
  return `<span class="tu-bar"><i class="${cls}" style="width:${Math.max(1, 100 * share(part, top)).toFixed(1)}%"></i></span>`;
}

function table(title, rows, { total, label, href = null, note = '', cols = 'ctx', empty = 'Nothing in this period.', colour = null }) {
  if (!rows.length) return `<section class="tu-card"><h2 class="sec-h">${esc(title)}</h2><p class="muted">${esc(empty)}</p></section>`;
  const top = Math.max(...rows.map((r) => r.cost || 0), 1e-9);
  const body = rows
    .map((r) => {
      const l = label(r);
      const link = href ? href(r) : null;
      const name = link ? `<a href="${esc(link)}">${l}</a>` : l;
      const extra = cols === 'ctx' ? `<span class="tu-n" title="Average context sent per step">${fmtTok(ctxPer(r))}</span>` : cols === 'calls' ? `<span class="tu-n">${num(r.calls)}</span>` : cols === 'tokens' ? `<span class="tu-n">${fmtTok(r.tokens)}</span>` : '';
      return `<li class="tu-r"><span class="tu-name">${name}</span>${bar(r.cost, top, colour ? colour(r) : '')}<span class="tu-n tu-load">${money(r.cost)}</span><span class="tu-n">${sharePct(share(r.cost, total))}</span>${extra}</li>`;
    })
    .join('');
  const head = `<li class="tu-r tu-h" aria-hidden="true"><span class="tu-name"></span><span></span><span class="tu-n" title="At API list prices">Cost</span><span class="tu-n">Share</span>${cols === 'ctx' ? '<span class="tu-n" title="Average context sent per step">Context/step</span>' : cols === 'calls' ? '<span class="tu-n">Steps</span>' : cols === 'tokens' ? '<span class="tu-n">Tokens</span>' : ''}</li>`;
  return `<section class="tu-card"><h2 class="sec-h">${esc(title)}</h2>${note ? `<p class="tu-note">${note}</p>` : ''}<ul class="tu-t${cols ? ` c-${cols}` : ''}">${head}${body}</ul></section>`;
}

function trendChart(r) {
  if (!r.trend.length) return '';
  const max = Math.max(...r.trend.map((t) => t.total), 1);
  // Categories under 2% of the period fold into one grey "Other" band, so the chart stays readable.
  const sums = {};
  for (const t of r.trend) for (const [c, v] of Object.entries(t.cats)) sums[c] = (sums[c] || 0) + v;
  const all = r.trend.reduce((a, t) => a + t.total, 0) || 1;
  const major = CAT_ORDER.filter((c) => (sums[c] || 0) / all >= 0.02);
  const minor = Object.keys(sums).filter((c) => !major.includes(c));
  const bands = (t) => {
    const out = major.filter((c) => t.cats[c]).map((c) => [c, t.cats[c]]);
    const other = minor.reduce((a, c) => a + (t.cats[c] || 0), 0);
    if (other) out.push(['other', other]);
    return out;
  };
  const n = r.trend.length;
  const every = n <= 14 ? 1 : Math.ceil(n / 8);
  const cols = r.trend
    .map((t, i) => {
      const segs = bands(t).map(([c, v]) => `<i class="${c === 'other' ? 'tc-unknown' : catClass(c)}" style="height:${(100 * v) / t.total}%"></i>`).join('');
      const partial = i === n - 1 && t.b >= (r.weekly ? addDaysIso(r.to, -6) : r.to);
      const partFirst = r.weekly && i === 0 && t.b < r.from; // the period starts mid-week
      const label = `${dayLabel(t.b, r.weekly)}${partial ? (r.weekly ? ' (so far)' : ' (today)') : partFirst ? ' (part week)' : ''}`;
      const tip = `${label}: ${money(t.total)}, ${num(t.calls)} steps · ${bands(t).map(([c, v]) => `${c === 'other' ? 'Other' : CATEGORIES[c]} ${money(v)}`).join(', ')}`;
      const marker = t.b === TTU_START_DAY || (r.weekly && t.b <= TTU_START_DAY && Date.parse(`${TTU_START_DAY}T12:00:00Z`) - Date.parse(`${t.b}T12:00:00Z`) < 7 * 86400000) ? ' tu-mark' : '';
      const showX = i % every === 0 || i === n - 1;
      return `<div class="tu-col${marker}${partial || partFirst ? ' tu-partial' : ''}" title="${esc(tip)}"><div class="tu-hold" style="height:${((100 * t.total) / max).toFixed(1)}%"><span class="tu-v">${n <= 14 ? `${money(t.total)}${partial ? ' so far' : partFirst ? ' (part)' : ''}` : ''}</span><div class="tu-stack">${segs}</div></div><span class="tu-x">${showX ? esc(n <= 14 && !r.weekly ? dayLabel(t.b, false) : dayLabel(t.b, r.weekly)) : ''}</span></div>`;
    })
    .join('');
  const legend = [...major.map((c) => `<span class="tu-key"><i class="${catClass(c)}"></i>${esc(CATEGORIES[c])}</span>`), minor.length ? `<span class="tu-key" title="${esc(minor.map((c) => CATEGORIES[c] || c).join(', '))}"><i class="tc-unknown"></i>Other</span>` : ''].join('');
  const notes = [];
  if (r.trend.some((t) => t.b <= TTU_START_DAY) && r.trend.some((t) => t.b >= TTU_START_DAY)) notes.push(r.weekly ? 'The dashed line marks the week TechTeamUp became the main way of working (Tue 20 Oct).' : 'The dashed line is when TechTeamUp became the main way of working (20 Oct).');
  notes.push(`The last ${r.weekly ? 'week' : 'day'} is still going${r.trend.length && r.weekly && r.trend[0].b < r.from ? ', and the first week starts part-way through' : ''}.`);
  return `<section class="tu-card tu-trend"><h2 class="sec-h">${r.weekly ? 'Cost per week' : 'Cost per day'}<span class="tu-sub">by where it went</span></h2><div class="tu-chart" role="img" aria-label="Cost ${r.weekly ? 'per week' : 'per day'} by where it went">${cols}</div><div class="tu-legend">${legend}</div><p class="tu-note tu-chart-note">${notes.join(' ')}</p></section>`;
}
const addDaysIso = (day, k) => new Date(Date.parse(`${day}T12:00:00Z`) + k * 86400000).toISOString().slice(0, 10);

function tiles(r) {
  const t = r.total || {};
  const b = r.before || {};
  const vs = (a, c) => (c ? `${a >= c ? '+' : ''}${pct((a - c) / c)} vs the ${r.days === 1 ? 'day' : `${r.days} days`} before` : 'nothing earlier to compare');
  const ctx = ctxPer(t);
  const tile = (k, v, sub, title = '') => `<div class="tu-tile"${title ? ` title="${esc(title)}"` : ''}><span class="tu-tk">${k}</span><span class="tu-tv">${v}</span><span class="tu-ts">${sub}</span></div>`;
  return `<div class="tu-tiles">${[
    tile('Cost', money(t.cost), vs(t.cost, b.cost), 'At API list prices: see How to read this'),
    tile('Tokens', fmtTok((t.input || 0) + (t.output || 0) + (t.cache_read || 0) + (t.cache_write || 0)), `${pct(share(t.cache_read || 0, (t.input || 0) + (t.output || 0) + (t.cache_read || 0) + (t.cache_write || 0)))} re-read from cache`),
    tile('Model calls', num(t.calls), vs(t.calls, b.calls)),
    tile('Context per step', `${fmtTok(ctx)}<small class="tu-u"> tokens</small>`, vs(ctx, b.calls ? ctxPer(b) : 0)),
  ].join('')}</div>`;
}

function tokenTypes(r) {
  const t = r.total || {};
  const parts = [
    ['Cache read', t.cache_read, t.cost_cache_read || 0, 'Earlier context re-read at a tenth of the price'],
    ['Cache write', t.cache_write, t.cost_cache_write || 0, 'New or expired context stored for re-use'],
    ['Output', t.output, t.cost_output || 0, 'What the model wrote (includes reasoning)'],
    ['Input (uncached)', t.input, t.cost_input || 0, 'Sent without caching'],
  ];
  const rows = parts
    .map(([k, raw, l, note]) => `<li class="tu-r"><span class="tu-name">${k}<small>${note}</small></span>${bar(l, Math.max(...parts.map((x) => x[2])))}<span class="tu-n tu-load">${fmtTok(raw)}</span><span class="tu-n">${money(l)}</span><span class="tu-n">${sharePct(share(l, t.cost))}</span></li>`)
    .join('');
  return `<section class="tu-card"><h2 class="sec-h">Token types</h2><ul class="tu-t c-types"><li class="tu-r tu-h" aria-hidden="true"><span class="tu-name"></span><span></span><span class="tu-n">Tokens</span><span class="tu-n">Cost</span><span class="tu-n">Share</span></li>${rows}</ul></section>`;
}

function wasteCards(r) {
  const w = r.waste;
  if (!w.coverage) return `<section class="sec"><h2 class="sec-h">Where it may be wasted</h2><p class="muted">Step-level detail starts when the ledger does${r.ledgerFrom ? ` (${esc(r.ledgerFrom)})` : ''}; choose a period that includes it.</p></section>`;
  const found = w.items.filter((it) => it.count > 0);
  const none = w.items.filter((it) => !it.count);
  const cards = found
    .map((it) => {
      const [one, many] = Array.isArray(it.unit) ? it.unit : [it.unit, it.unit];
      const top = it.top.length
        ? `<ul class="tu-off">${it.top
            .map((o) => `<li><span class="tu-on">${o.href ? `<a href="${esc(o.href)}">${esc(o.label)}</a>` : esc(o.label)}<small>${esc(o.detail || '')}${o.sub ? ` · ${esc(o.sub)}` : ''}</small></span><span class="tu-n">${money(o.cost)}</span></li>`)
            .join('')}</ul>`
        : '';
      return `<article class="tu-w${it.share >= 0.05 ? ' big' : ''}"><header><h3>${esc(it.title)}</h3><span class="tu-wv">${money(it.cost)}</span></header><p class="tu-wm">${sharePct(it.share)} of the cost · ${plural(it.count, one, many)}${it.extra ? ` · ${esc(it.extra)}` : ''}</p><p class="tu-note">${esc(it.what)}</p>${top}</article>`;
    })
    .join('');
  const partial = r.from < w.coverage ? `<p class="tu-note">Step-level detail covers ${esc(w.coverage)} onwards (when the ledger started); shares are of this whole period's cost.</p>` : '';
  const clear = none.length ? `<p class="tu-clear"><b>Nothing found:</b> ${none.map((it) => `<span title="${esc(it.what)}">${esc(it.title)}</span>`).join(' · ')}</p>` : '';
  return `<section class="sec"><h2 class="sec-h">Where it may be wasted</h2>${partial}${found.length ? `<div class="tu-waste">${cards}</div>` : ''}${clear}</section>`;
}

function baselineHtml(r) {
  const b = r.baseline || {};
  if (!b.before || !b.after) return '';
  const col = (e) => ({
    perDay: e.cost / Math.max(1, e.days),
    callsPerDay: e.calls / Math.max(1, e.days),
    perCall: e.cost / Math.max(1, e.calls),
    ctx: e.main_ctx / Math.max(1, e.main_calls),
  });
  const x = col(b.before);
  const y = col(b.after);
  const ratio = (a, c) => (!a ? (c ? '<span class="tu-new">new</span>' : '') : `<span class="${c < a ? 'tu-down' : ''}">${(c / a).toFixed(1)}×</span>`);
  const row = (k, a, c, f) => `<li class="tu-r"><span class="tu-name">${k}</span><span class="tu-n">${a ? f(a) : '–'}</span><span class="tu-n">${c ? f(c) : '–'}</span><span class="tu-n tu-load">${ratio(a, c)}</span></li>`;
  const cats = CAT_ORDER.filter((c) => (b.before.cats[c] || 0) + (b.after.cats[c] || 0) > 0)
    .sort((m, n) => (b.after.cats[n] || 0) / b.after.days - (b.after.cats[m] || 0) / b.after.days)
    .slice(0, 8)
    .map((c) => row(esc(CATEGORIES[c]), (b.before.cats[c] || 0) / b.before.days, (b.after.cats[c] || 0) / b.after.days, money))
    .join('');
  return `<section class="sec"><h2 class="sec-h">Before and since TechTeamUp</h2><p class="tu-note">Claude only, per day. The Telegram-era weeks before 20 Oct (${b.before.days} days with work) against every day since (${b.after.days} days). Days before the ledger started (28 Oct) are apportioned from Hermes' own per-session totals by step times, on both sides, so they are close but not exact. Change = since ÷ before.</p>
<div class="tu-two"><section class="tu-card"><h2 class="sec-h">Per day and per step</h2><ul class="tu-t c-base"><li class="tu-r tu-h" aria-hidden="true"><span class="tu-name"></span><span class="tu-n">Before</span><span class="tu-n">Since</span><span class="tu-n">Change</span></li>${
    row('Cost per day', x.perDay, y.perDay, money) + row('Model calls per day', x.callsPerDay, y.callsPerDay, num) + row('Cost per call', x.perCall, y.perCall, (n) => `$${n.toFixed(3)}`) + row('Context per step (main turns)', x.ctx, y.ctx, fmtTok)
  }</ul></section><section class="tu-card"><h2 class="sec-h">Cost per day, by where it went</h2><ul class="tu-t c-base"><li class="tu-r tu-h" aria-hidden="true"><span class="tu-name"></span><span class="tu-n">Before</span><span class="tu-n">Since</span><span class="tu-n">Change</span></li>${cats}</ul></section></div></section>`;
}

export function tokenUsagePage(r, { syncedAt = null, ledgerStart = null, enabled = true } = {}) {
  const running = '<p class="sec-links tu-now"><a href="/runs">See what\'s running now and set the limits</a></p>';
  const tabs = PERIODS.map(([d, l]) => `<a class="tab" role="tab" href="${q(r, { days: d })}" aria-selected="${r.days === d}"><span class="tab-l" data-l="${l}">${l}</span></a>`).join('');
  const filters = [r.brand ? `<a class="chip on" href="${q(r, { brand: '' })}">${esc(r.brand.name)} ✕</a>` : '', r.cat ? `<a class="chip on" href="${q(r, { cat: '' })}">${esc(CATEGORIES[r.cat])} ✕</a>` : ''].join('');
  const total = r.total?.cost || 0;
  if (!enabled && !total) {
    return `<div class="widepage tu"><h1 class="headline">Usage</h1><p class="muted">Where your AI allowance goes, task by task, shows here once the usage add-on is on. It is off on this install. <a href="https://techteamup.com/docs/settings-and-connections/#add-ons" target="_blank" rel="noopener">How to turn it on</a></p>${running}</div>`;
  }
  const cats = table('Where it went', r.byCategory, {
    total,
    label: (x) => `<span class="tu-sw ${catClass(x.k)}"></span>${esc(CATEGORIES[x.k] || x.k)}${CATEGORY_NOTES[x.k] ? `<small>${esc(CATEGORY_NOTES[x.k])}</small>` : ''}`,
    href: (x) => q(r, { cat: r.cat === x.k ? '' : x.k }),
    colour: (x) => catClass(x.k),
  });
  const brands = table('By workspace', r.byBrand, { total, label: (x) => esc(x.name || 'No workspace (Telegram, unattached runs)'), href: (x) => (x.k ? q(r, { brand: x.k }) : null) });
  const projects = table('By project', r.byProject, { total, label: (x) => `${esc(x.name)}${x.brand ? `<small>${esc(x.brand)}</small>` : ''}`, href: (x) => `/projects/${x.k}`, empty: 'No project work in this period.' });
  const work = table('By type of work', r.byWork, { total, label: (x) => esc(x.name), href: (x) => `/?tags=${encodeURIComponent(x.k)}`, note: 'A task with two types counts in both.' });
  const models = table('By model', r.byModel, { total, label: (x) => esc(modelLabel(x.k)), cols: 'calls' });
  const recorded = r.byAccount.reduce((a, x) => a + (x.cost || 0), 0);
  const accounts = table('By account', r.byAccount, {
    total,
    label: (x) => esc(accountLabel(x.k)),
    cols: 'calls',
    note: `Accounts are recorded per call since the ledger started${total > recorded * 1.001 ? `: ${money(total - recorded)} of this period (${sharePct(share(total - recorded, total))}) is from before then` : ''}.`,
  });
  const aux = table('Auxiliary calls', r.byAux, { total, label: (x) => esc(String(x.k || 'other').replace(/_/g, ' ')), cols: 'calls', empty: 'No auxiliary calls in this period.' });
  const runs = table('Task chats, by what started the turn', r.byRunKind, { total, label: (x) => esc(RUN_KINDS[x.k] || x.k || 'Outside a run'), note: 'Owner messages and new tasks are the work asked for; the rest are the app’s own turns.' });
  const tasks = table('Tasks', r.byTask, {
    total,
    label: (x) => `${esc(x.k)} ${esc(x.name)}${x.helper_cost ? `<small>${pct(share(x.helper_cost, x.cost))} from helpers</small>` : ''}`,
    href: (x) => `/t/${x.k}`,
    note: 'Everything done for the task: its chat, helpers, workers and scheduled checks.',
  });
  const routines = table('Routines', r.byRoutine, { total, label: (x) => `${esc(x.name)}<small>${x.brand ? `${esc(x.brand)} · ` : ''}${plural(x.runs, 'run', 'runs')}</small>`, href: (x) => routineHref({ id: x.k, link_code: x.code, name: x.name }) });
  const agentTotal = r.byAgent.reduce((a, x) => a + (x.cost || 0), 0);
  const agents = r.byAgent.length
    ? table('By agent', r.byAgent, {
        total: agentTotal,
        label: (x) => `${esc(agentName(x.k))}<small>${plural(x.sessions, 'session', 'sessions')}</small>`,
        cols: 'tokens',
        note: `Every agent, from Hermes’ own per-session totals: ${money(agentTotal)} in this period${r.brand || r.cat ? ' (not filtered by workspace or kind)' : ''}.`,
      })
    : '';
  const unpriced = (r.unpriced || []).filter((x) => x.tokens > 0);
  const synced = syncedAt ? `Updated ${localeTime(syncedAt, 'en-GB', { timeZone: appClock.zone, hour: '2-digit', minute: '2-digit' })}` : 'Not read yet';
  return `<div class="widepage tu">
<h1 class="headline">Usage</h1>
<p class="tu-lede">${esc(synced)}</p>
${running}
<nav class="tabs" role="tablist" aria-label="Period">${tabs}</nav>
${filters ? `<div class="tu-filters">${filters}</div>` : ''}
${tiles(r)}
${trendChart(r)}
<div class="tu-two">${brands}${projects}</div>
<div class="tu-two">${cats}${tokenTypes(r)}</div>
${wasteCards(r)}
<div class="tu-two">${tasks}${routines}</div>
<div class="tu-two">${work}${aux}</div>
<div class="tu-two">${agents}${accounts}</div>
<div class="tu-two">${models}${runs}</div>
<section class="tu-card"><h2 class="sec-h">How to read this</h2><p class="tu-note"><b>Cost</b> is what the same use would cost at API list prices, each token type at its model’s own price (Claude at Anthropic’s, Codex models at OpenAI’s). The plans are subscriptions, so it is not a bill: it is the fairest single figure for comparing work across models and accounts.${unpriced.length ? ` Not counted (no list price): ${unpriced.map((x) => `${esc(modelLabel(x.k))} ${fmtTok(x.tokens)} tokens`).join(', ')}.` : ''} <b>Context</b> is the conversation sent with each step: long runs re-send all of it every step, mostly from cache.</p><p class="tu-note">Step-level ledger since ${ledgerStart ? esc(localeDate(ledgerStart * 1000, 'en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: appClock.zone })) : 'it starts'}; earlier days are apportioned from Hermes' per-session totals.</p></section>
${baselineHtml(r)}
</div>`;
}


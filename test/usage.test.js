import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { createAuth } from '../src/auth.js';
import { createUsage, sanitise } from '../src/usage.js';
import { layout, usageModelName as modelName, resetShort, resetText, usageBadge } from '../src/views.js';
import { quiet, setup } from './helpers.js';

// What the host's read-only bridge prints (ttu_usage_serve.py), as read live.
const HOST = {
  ok: true,
  fetched_at: '2026-10-23T15:50:00+00:00',
  basis: "The account Hermes' credential pool would pick for the next turn",
  skipped: [{ name: 'Claude - backup1@example.com', model: 'claude-opus-5-5', state: 'limit reached', until: '2026-10-27T20:00:00+00:00' }],
  active: { name: 'Claude - backup2@example.com', provider: 'anthropic', model: 'claude-opus-5-5', route: 'primary' },
  windows: [
    { label: 'Current session', used: 21, remaining: 79, resets_at: '2026-10-23T16:50:00+00:00', scope: 'account', applies: true },
    { label: 'Current week', used: 62, remaining: 38, resets_at: '2026-10-27T20:00:00+00:00', scope: 'account', applies: true },
    { label: 'Sonnet week', used: 99, remaining: 1, resets_at: '2026-10-27T20:00:00+00:00', scope: 'model', applies: false },
  ],
  binding: { label: 'Current week', remaining: 38 },
  as_of: '2026-10-23T15:49:30+00:00',
  plan: null,
  access_token: 'sk-ant-oat01-SHOULD-NEVER-PASS',
};
const NOW = Date.parse('2026-10-23T15:50:00Z');

test('sanitise keeps only what the indicator shows and binds to the lowest window that applies', () => {
  const u = sanitise(HOST);
  assert.equal(u.account, 'Claude - backup2@example.com');
  assert.equal(u.binding.label, 'Current week'); // Sonnet week (1%) caps another model, not this one
  assert.equal(u.binding.remaining, 38);
  assert.doesNotMatch(JSON.stringify(u), /sk-ant|SHOULD-NEVER|token/i);
  assert.equal(sanitise(null), null);
  const failed = sanitise({ ok: false, active: HOST.active, error: 'provider is rate-limiting usage reads for this account', retry_at: '2026-10-23T16:45:24+00:00' });
  assert.equal(failed.binding, null);
  assert.match(failed.note, /rate-limiting/);
});

test('reset times read in UK time, BST and GMT alike, to the nearest minute', () => {
  assert.equal(resetText('2026-10-23T16:50:00Z', NOW), '17:50'); // BST today
  assert.equal(resetText('2026-10-28T19:59:59.5Z', NOW), 'Wed 28 Oct 20:00'); // limits reset on the hour
  assert.equal(resetShort('2026-10-27T20:00:00Z', NOW), 'Tue 20:00'); // the Resets column: a week is within 7 days
  assert.equal(resetShort('2026-10-23T19:59:59Z', NOW), 'today 21:00');
  assert.equal(resetShort('2026-11-23T19:59:59Z', NOW), 'Mon 23 Nov 20:00'); // further out: the date too
  assert.equal(resetText('2026-10-24T08:00:00Z', NOW), 'tomorrow 09:00');
  assert.equal(resetText('2026-10-27T20:00:00Z', NOW), 'Tue 27 Oct 20:00'); // GMT after the clocks change
  assert.equal(modelName('claude-opus-5-5'), 'Opus 5.5');
  assert.equal(modelName('claude-opus-5'), 'Opus 5');
  assert.equal(modelName('gpt-6-astra'), 'GPT-6 Astra');
});

test('a Claude account shows the week only: no 5-hour session, even when an older host sends one', () => {
  const u = sanitise(HOST);
  assert.equal(u.session, null);
  assert.equal(u.binding.label, 'Current week');
  assert.ok(!u.windows.some((w) => /session/i.test(w.label)));
  const html = usageBadge(u, NOW);
  const summary = html.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)[1];
  assert.doesNotMatch(summary, /session|5h/);
  assert.match(summary, /^<span class="usage-f"><span class="usage-n">38%<\/span><span class="usage-k"><span class="k-long">week<\/span><span class="k-short">wk left<\/span>/);
  assert.match(summary, /<span class="usage-l">left<\/span>$/);
  assert.match(html, /title="Claude - backup2@example\.com: week 38% left"/);
  assert.doesNotMatch(html, /session resets|Session<|Sonnet week/); // a model-only window is not the account's week
  assert.match(html, /Updated 16:50/); // 15:49:30 UTC, to the nearest minute
  assert.doesNotMatch(html, /claude-opus|anthropic|3a94a2|a62311/); // no model ids, provider slugs or pool ids
  assert.match(usageBadge(sanitise({ ...HOST, windows: [{ ...HOST.windows[1], remaining: 8 }] }), NOW), /usage-n lvl-low">8%/);
  assert.match(usageBadge(sanitise({ ...HOST, windows: [{ ...HOST.windows[1], remaining: 20 }] }), NOW), /usage-n lvl-mid">20%/);
  // A near-empty Claude session never drives the colour or the figure: the week does.
  assert.match(usageBadge(sanitise({ ...HOST, windows: [{ ...HOST.windows[0], remaining: 2 }, HOST.windows[1]] }), NOW), /class="usage u-ok"/);
  // On a fallback the model is named in plain words.
  assert.match(usageBadge(sanitise({ ...HOST, active: { ...HOST.active, model: 'claude-opus-5', route: 'fallback 1' } }), NOW), /fallback model Opus 5/);
  // Nothing known yet: an empty, hidden placeholder the page fills in.
  assert.equal(usageBadge(null), '<details class="usage" data-usage hidden></details>');
  // Rate-limited with no reading: a dash for the week and the reason, no session dash for Claude.
  const blocked = usageBadge(sanitise({ ok: false, active: HOST.active, error: 'provider is rate-limiting usage reads for this account', retry_at: '2026-10-23T16:45:24Z' }), NOW);
  const bsum = blocked.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)[1];
  assert.match(bsum, /^<span class="usage-f"><span class="usage-n">–<\/span><span class="usage-k"><span class="k-long">week/);
  assert.match(blocked, /rate-limiting usage reads for this account; next read 17:45/);
});

test('an account that still has a 5-hour session (not Claude) keeps both figures', () => {
  const other = { ...HOST, active: { name: 'OpenAI Codex', provider: 'openai-codex', model: 'gpt-6-astra', route: 'primary' },
    windows: [{ label: 'Session', remaining: 79, resets_at: '2026-10-23T16:50:00+00:00', scope: 'account', applies: true }, { label: 'Weekly', remaining: 38, resets_at: '2026-10-27T20:00:00+00:00', scope: 'account', applies: true }] };
  const html = usageBadge(sanitise(other), NOW);
  const summary = html.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)[1];
  assert.match(summary, /79%<\/span><span class="usage-k"><span class="k-long">session<\/span><span class="k-short">5h/);
  assert.match(summary, /38%<\/span><span class="usage-k"><span class="k-long">week/);
});

// Every account, as the host printed it live.
const ALL = {
  ...HOST,
  active: { name: 'Claude - alex@example.com', provider: 'anthropic', model: 'claude-opus-5-5', route: 'primary' },
  windows: [
    { label: 'Current session', remaining: 71, resets_at: '2026-10-26T19:10:00+00:00', scope: 'account', applies: true },
    { label: 'Current week', remaining: 92, resets_at: '2026-11-02T14:00:00+00:00', scope: 'account', applies: true },
  ],
  as_of: '2026-10-26T16:20:38+00:00',
  accounts: [
    { name: 'Claude - backup1@example.com', provider: 'anthropic', next: false, state: 'limit reached', until: '2026-10-27T20:00:00+00:00',
      windows: [{ label: 'Current session', remaining: 100, resets_at: null, scope: 'account' }, { label: 'Current week', remaining: 0, resets_at: '2026-10-27T20:00:00+00:00', scope: 'account' }] },
    { name: 'Claude - backup2@example.com', provider: 'anthropic', next: false, state: 'limit reached', until: '2026-10-28T19:59:59+00:00',
      windows: [{ label: 'Current session', remaining: 100, resets_at: null, scope: 'account' }, { label: 'Current week', remaining: 0, resets_at: '2026-10-28T19:59:59+00:00', scope: 'account' }] },
    { name: 'Claude - alex@example.com', provider: 'anthropic', next: true, state: null, until: null,
      windows: [{ label: 'Current session', remaining: 71, resets_at: '2026-10-26T19:10:00+00:00', scope: 'account' }, { label: 'Current week', remaining: 92, resets_at: '2026-11-02T14:00:00+00:00', scope: 'account' }] },
    { name: 'OpenAI Codex', provider: 'openai-codex', next: false, state: null, until: null,
      windows: [{ label: 'Weekly', remaining: 69, resets_at: '2026-11-02T12:02:48+00:00', scope: 'account' }] },
  ],
};
const NOW26 = Date.parse('2026-10-26T16:22:00Z');

test('the popover lists the next account first, then the rotation order, each with its week left and weekly reset', () => {
  const u = sanitise(ALL);
  assert.equal(u.accounts.length, 4);
  assert.deepEqual(u.accounts.map((a) => [a.account, a.session?.remaining ?? null, a.week?.remaining, a.weekResetsAt]), [
    ['Claude - alex@example.com', null, 92, '2026-11-02T14:00:00+00:00'],
    ['Claude - backup1@example.com', null, 0, '2026-10-27T20:00:00+00:00'],
    ['Claude - backup2@example.com', null, 0, '2026-10-28T19:59:59+00:00'],
    ['OpenAI Codex', null, 69, '2026-11-02T12:02:48+00:00'],
  ]);
  const html = usageBadge(u, NOW26);
  assert.match(html, /<ul class="usage-t"><li class="ua ua-h" aria-hidden="true"><span class="ua-a">Account<\/span><span class="ua-n">Left<\/span><span class="ua-r">Week&nbsp;resets<\/span><\/li>/);
  assert.doesNotMatch(html, /Session|session|Weekly limit only/);
  const rows = [...html.matchAll(/<li class="ua( next| out)?"><span class="ua-a">([^<]*)<\/span>/g)].map((m) => m[2]);
  assert.deepEqual(rows, ['Claude&nbsp;-&nbsp;alex@example.com', 'Claude&nbsp;-&nbsp;backup1@example.com', 'Claude&nbsp;-&nbsp;backup2@example.com', 'OpenAI Codex']);
  assert.match(html, /<li class="ua next"><span class="ua-a">Claude&nbsp;-&nbsp;alex@example\.com<\/span><span class="ua-n">92%<\/span><span class="ua-r"><time datetime="2026-11-02T14:00:00\+00:00">Mon&nbsp;2&nbsp;Nov 14:00<\/time><\/span><span class="ua-note">In use for [^<]*next reply\.<\/span><\/li>/);
  assert.match(html, /<li class="ua out"><span class="ua-a">Claude&nbsp;-&nbsp;backup1@example\.com<\/span><span class="ua-n lvl-low">0%<\/span><span class="ua-r"><time [^>]*>Tue&nbsp;20:00<\/time><\/span><span class="ua-note">At its limit\.<\/span><\/li>/); // the reset is in its column, not repeated
  assert.match(html, /backup2@example\.com<\/span>[\s\S]*?Wed&nbsp;20:00<\/time><\/span><span class="ua-note">At its limit\.<\/span>/);
  // Benched until some other time (a model cooldown): that time is still given.
  const other = usageBadge(sanitise({ ...ALL, accounts: [ALL.accounts[2], { ...ALL.accounts[0], until: '2026-10-26T19:00:00+00:00' }] }), NOW26);
  assert.match(other, /At its limit until 19:00\./);
  assert.match(html, /<li class="ua"><span class="ua-a">OpenAI Codex<\/span><span class="ua-n">69%<\/span><span class="ua-r"><time [^>]*>Mon&nbsp;2&nbsp;Nov 12:03<\/time><\/span><\/li>/);
  assert.match(html, /<p class="usage-pool">Pool week left: <b>31%<\/b> across all 3 Claude accounts<\/p>/); // (92 + 0 + 0) / 3, Codex not in the pool
  assert.match(html, /The one whose week resets soonest is used first\./);
  assert.doesNotMatch(html, /4c708d|3a94a2|a62311|a730d3|anthropic|openai-codex/);
  // The host's own weekly reset (rotation job's projection) wins when the live window has none.
  const projected = sanitise({ ...ALL, accounts: [{ ...ALL.accounts[0], windows: [], weekly_resets_at: '2026-11-03T20:00:00+00:00' }] });
  assert.equal(projected.accounts[0].weekResetsAt, '2026-11-03T20:00:00+00:00');
  // On Codex (week only) the nav shows just the week.
  const codex = usageBadge(sanitise({ ...ALL, active: { name: 'OpenAI Codex', provider: 'openai-codex', model: 'gpt-6-astra', route: 'fallback 2' }, windows: [{ label: 'Weekly', remaining: 69, resets_at: '2026-11-02T12:02:48Z', scope: 'account', applies: true }] }), NOW26);
  const summary = codex.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)[1];
  assert.doesNotMatch(summary, /session|5h/);
  assert.match(summary, /69%<\/span><span class="usage-k"><span class="k-long">week/);
});

test('the indicator sits just above Account in the sidebar and before Account in the phone bar', () => {
  const nav = { tags: [], counts: { total: 0, byTag: {} }, signedIn: true, errors: false, usage: sanitise(HOST) };
  const html = layout({ title: 'Inbox', page: 'home', nav });
  const foot = html.match(/<div class="side-foot">([\s\S]*?)<\/div><\/details><\/div>/)[1];
  assert.ok(foot.indexOf('class="usage') < foot.indexOf('class="account-menu"'), 'usage comes before Account in the sidebar foot');
  const top = html.match(/<nav class="top-actions">([\s\S]*?)<\/nav><\/header>/)[1];
  assert.ok(top.indexOf('class="usage') > -1 && top.indexOf('class="usage') < top.indexOf('class="account-menu"'));
  // Signed out (login page frame): no usage at all.
  assert.doesNotMatch(layout({ title: 'x', page: 'home', nav: { ...nav, signedIn: false } }), /class="usage/);
});

test('one shared reading: reused within the TTL, one read at a time, last reading kept when the host fails', async () => {
  let t = 0;
  let reads = 0;
  let fail = false;
  const usage = createUsage({
    now: () => t,
    ttlMs: 60_000,
    log: quiet,
    read: async () => {
      reads++;
      await new Promise((r) => setTimeout(r, 5));
      if (fail) throw new Error('ssh: connect timed out');
      return HOST;
    },
  });
  assert.equal(usage.peek(), null); // first page render never waits
  const [a, b] = await Promise.all([usage.get(), usage.get()]);
  assert.equal(reads, 1);
  assert.equal(a.account, 'Claude - backup2@example.com');
  assert.equal(b, a);
  t = 59_000;
  await usage.get();
  assert.equal(reads, 1);
  t = 61_000;
  fail = true;
  assert.equal((await usage.get()).account, 'Claude - backup2@example.com');
  assert.equal(reads, 2);
  t = 62_000;
  await usage.get(); // a failing host is asked once per TTL, not on every page
  assert.equal(reads, 2);
  t = 61_000 + 16 * 60_000;
  assert.equal(await usage.get(), null); // unconfirmed for 15 minutes: hidden, not shown as live
});

async function serve(t, opts) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet, ...opts(ctx) });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('GET /api/usage answers the rendered badge, and only when signed in', async (t) => {
  const usage = createUsage({ read: async () => HOST, log: quiet });
  const base = await serve(t, () => ({ usage }));
  const r = await fetch(`${base}/api/usage`);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('cache-control'), 'no-store');
  const j = await r.json();
  assert.equal(j.usage.account, 'Claude - backup2@example.com');
  assert.match(j.html, /38%/);
  assert.doesNotMatch(JSON.stringify(j), /sk-ant|SHOULD-NEVER/);
  const locked = await serve(t, (ctx) => ({ usage, auth: createAuth({ db: ctx.db, log: quiet }) }));
  const r2 = await fetch(`${locked}/api/usage`, { headers: { Accept: 'application/json' } });
  assert.equal(r2.status, 401);
});

test('Codex renders through the real endpoint and replaces a cached Claude reading', async (t) => {
  let current = HOST;
  let at = 0;
  const usage = createUsage({ read: async () => current, now: () => at, log: quiet });
  const base = await serve(t, () => ({ usage }));
  assert.equal((await (await fetch(`${base}/api/usage`)).json()).usage.provider, 'anthropic');
  current = { ...HOST,
    active: { name: 'OpenAI Codex', provider: 'openai-codex', model: 'gpt-6-astra', route: 'fallback 2' },
    windows: [{ label: 'Weekly', remaining: 92, resets_at: '2026-11-02T06:48:54Z', scope: 'account', applies: true }],
    source: 'usage endpoint',
  };
  at += 61_000;
  const codex = await (await fetch(`${base}/api/usage`)).json();
  assert.equal(codex.usage.provider, 'openai-codex');
  assert.equal(codex.usage.binding.remaining, 92);
  assert.match(codex.html, /92%<\/span><span class="usage-k"><span class="k-long">week<\/span><span class="k-short">wk left<\/span><\/span><\/span><span class="usage-l">left/);
  assert.match(codex.html, /is on <b>OpenAI Codex<\/b> \(fallback model GPT-6 Astra\)/);
  assert.match(codex.html, /<span class="ua-r"><time datetime="2026-11-02T06:48:54Z">[^<]*(?:&nbsp;| )06:49<\/time><\/span>/); // its weekly reset, UK time (the day word depends on the real date: today, a weekday or a date)
  assert.doesNotMatch(codex.html, /Anthropic's rate limiter/);
  current = HOST;
  at += 61_000;
  const claude = await (await fetch(`${base}/api/usage`)).json();
  assert.equal(claude.usage.provider, 'anthropic');
  assert.match(claude.html, /38%<\/span><span class="usage-k"><span class="k-long">week<\/span><span class="k-short">wk left<\/span><\/span><\/span><span class="usage-l">left/);
  assert.match(claude.html, /is on <b>Claude&nbsp;-&nbsp;backup2@example\.com<\/b>/);
});

test('skipped accounts are explained once across fallback models', () => {
  const u = sanitise({ ...HOST, skipped: [
    { name: 'Claude - alex@example.com', state: 'limit reached', until: '2026-10-26T13:59:59Z' },
    { name: 'Claude - alex@example.com', state: 'limit reached', until: '2026-10-26T14:00:00Z' },
    { name: 'Claude - backup1@example.com', state: 'limit reached', until: '2026-10-27T20:00:00Z' },
  ] });
  assert.equal(u.skipped.length, 2);
  assert.equal(u.skipped[0].until, '2026-10-26T14:00:00Z');
});

// The nav used to read 52% (the next reply's account) while the pool had 30% left. Live reading:
// one account 52 (next), one 100, three 0.
test('the nav headline is the whole Claude pool\'s week left, labelled as the pool, matching the popover', async () => {
  const acct = (email, left, next, resets) => ({ name: `Claude - ${email}`, provider: 'anthropic', next, state: left ? null : 'limit reached', until: left ? null : resets,
    windows: [{ label: 'Current week', used: 100 - left, remaining: left, resets_at: resets, scope: 'account', applies: true }], weekly_resets_at: resets });
  const live = {
    ok: true,
    accounts: [acct('backup1@example.com', 52, true, '2026-11-10T20:00:00+00:00'), acct('backup2@example.com', 100, false, '2026-11-11T20:00:00+00:00'),
      acct('events@example.com', 0, false, '2026-11-06T17:00:00+00:00'), acct('team@example.com', 0, false, '2026-11-07T04:59:59+00:00'), acct('alex@example.com', 0, false, '2026-11-09T14:00:00+00:00')],
    active: { name: 'Claude - backup1@example.com', provider: 'anthropic', model: 'claude-opus-5-5', route: 'primary' },
    windows: [{ label: 'Current week', used: 48, remaining: 52, resets_at: '2026-11-10T20:00:00+00:00', scope: 'account', applies: true }],
    as_of: '2026-11-05T12:14:55+00:00',
  };
  const u = sanitise(live);
  assert.deepEqual(u.pool, { remaining: 30.4, read: 5, total: 5 });
  assert.equal(u.week.remaining, 52); // the next reply's own week is still kept for its row
  const html = usageBadge(u, Date.parse('2026-11-05T12:15:00Z'));
  const summary = html.match(/<summary[^>]*>([\s\S]*?)<\/summary>/)[1];
  assert.equal(summary.split('<').map((x) => x.slice(x.indexOf('>') + 1)).join(''), '30%Claude left this weekClaude left'); // sidebar "30% Claude left this week", phone bar "30%" over "Claude left"
  assert.doesNotMatch(summary, /52/);
  assert.match(html, /<summary class="one" title="Pool week left: 30% across all 5 Claude accounts\. Next reply on Claude - backup1@example\.com: week 52% left"/);
  assert.match(html, /class="usage u-ok"/); // colour follows the pool (30% is above the 25% amber line)
  assert.match(html, /<p class="usage-pool">Pool week left: <b>30%<\/b> across all 5 Claude accounts<\/p><p class="usage-h">[^<]*&#39;s next reply uses <b>Claude&nbsp;-&nbsp;backup1@example\.com<\/b><\/p>/);
  const rows = [...html.matchAll(/<li class="ua( next| out)?"><span class="ua-a">([^<]*)<\/span><span class="ua-n[^"]*">(\d+)%/g)].map((m) => [m[2].replace(/&nbsp;/g, ' '), Number(m[3])]);
  assert.deepEqual(rows, [['Claude - backup1@example.com', 52], ['Claude - backup2@example.com', 100], ['Claude - events@example.com', 0], ['Claude - team@example.com', 0], ['Claude - alex@example.com', 0]]);
  assert.equal(Math.round(rows.reduce((s, r) => s + r[1], 0) / rows.length), 30); // the rows add up to the headline
  // An account that can't be read is left out of the average and the label says so.
  const partial = sanitise({ ...live, accounts: [...live.accounts.slice(0, 4), { ...live.accounts[4], windows: [], weekly_resets_at: null }] });
  assert.deepEqual(partial.pool, { remaining: 38, read: 4, total: 5 });
  assert.match(usageBadge(partial), /Pool week left: <b>38%<\/b> across 4 of 5 Claude accounts \(the others not readable right now\)/);
  // One Claude account only: its own week, as before.
  const one = sanitise({ ...live, accounts: [live.accounts[0]] });
  assert.equal(one.pool, null);
  assert.match(usageBadge(one), /52%<\/span><span class="usage-k"><span class="k-long">week<\/span>/);
  // Runs and limits slot line carries the pool figure too, and the one in use is named as such.
  const { allowance } = await import('../src/slots.js');
  assert.deepEqual(allowance(u), { total: 5, free: 2, left: 52, pool: 30, low: false, out: false });
});

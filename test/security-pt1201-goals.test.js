// The strategy top down takes its goals and
// scorecard numbers over MCP (goal_set, scorecard_set). Their texts had no length limit while the
// strategy's own parts do, and goals go into every run's instructions in their workspace and onto
// every page that shows its plan, so one call could make every run and page of a workspace carry
// megabytes. Each text now has a limit; a figure can still be updated on a goal saved before it.
// Also locked in: everything the assistant writes into a strategy, goal or scorecard reaches the
// owner's pages only as text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { quiet, setup } from './helpers.js';

async function serve(t) {
  const ctx = setup();
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
  });
  return { ...ctx, base: `http://127.0.0.1:${server.address().port}` };
}

const callTool = async (base, name, args) => {
  const res = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: 'Bearer secret' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const r = (await res.json()).result;
  return { isError: !!r.isError, text: r.content[0].text };
};

const BIG = 'x'.repeat(50_000);

test('goal and scorecard texts have a limit; nothing is saved over it', async (t) => {
  const { base, db } = await serve(t);
  for (const field of ['title', 'measure', 'unit', 'baseline_source', 'source', 'basis']) {
    const r = await callTool(base, 'goal_set', { brand: 'Systems', horizon: 'quarter', title: 'Ship it', [field]: BIG });
    assert.equal(r.isError, true, `goal ${field} of 50,000 characters was saved`);
    assert.match(r.text, /limit/);
  }
  for (const field of ['name', 'unit', 'source']) {
    const r = await callTool(base, 'scorecard_set', { brand: 'Systems', name: 'Orders', [field]: BIG });
    assert.equal(r.isError, true, `scorecard ${field} of 50,000 characters was saved`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM goals').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM scorecard').get().n, 0);
  // Ordinary goals and numbers save, and a goal saved long before the limit still takes a figure.
  const g = await callTool(base, 'goal_set', { brand: 'Systems', horizon: 'quarter', title: '40 orders a month', measure: 'Paid orders', unit: 'orders', target: 40, source: 'Woo', basis: 'Plan' });
  assert.equal(g.isError, false, g.text);
  const id = JSON.parse(g.text).goal.id;
  db.prepare('UPDATE goals SET basis = ? WHERE id = ?').run('y'.repeat(5000), id);
  const fig = await callTool(base, 'goal_set', { brand: 'Systems', id, current: 12 });
  assert.equal(fig.isError, false, fig.text);
  assert.equal(JSON.parse(fig.text).goal.current, 12);
  const sc = await callTool(base, 'scorecard_set', { brand: 'Systems', name: 'Orders this week', unit: 'orders', current: 3 });
  assert.equal(sc.isError, false, sc.text);
});

const RAW = /<img src=x onerror|<svg onload|<script>alert|<iframe srcdoc/i;

test('strategy, goals and scorecard written over MCP show only as text on every page', async (t) => {
  const { base } = await serve(t);
  const st = await callTool(base, 'strategy_set', {
    brand: 'Systems',
    vision: 'Lead <img src=x onerror=alert(1)>',
    strategy: '- Win <svg onload=alert(2)>\n- [click](javascript:alert(3))',
    values: '- Always <script>alert(4)</script>',
    text: 'Notes <iframe srcdoc="<script>alert(5)</script>">',
    via: 'Chat <img src=x onerror=alert(6)>',
  });
  assert.equal(st.isError, false, st.text);
  const shown = JSON.parse(st.text).shown_at;
  const y = await callTool(base, 'goal_set', { brand: 'Systems', horizon: '1y', title: 'Year <svg onload=alert(7)>', target: 100, unit: '<svg onload=x>' });
  assert.equal(y.isError, false, y.text);
  const q = await callTool(base, 'goal_set', { brand: 'Systems', horizon: 'quarter', title: 'Quarter <img src=x onerror=alert(9)>', target: 10, current: 2, unit: '£', part_of: JSON.parse(y.text).goal.id, due_on: '2027-03-31' });
  assert.equal(q.isError, false, q.text);
  const sc = await callTool(base, 'scorecard_set', { brand: 'Systems', name: 'Leads <svg onload=alert(10)>', unit: '<svg onload=y>', target: 5, current: 1 });
  assert.equal(sc.isError, false, sc.text);
  const pages = ['/overview', '/w/group', shown, `${shown}/chat`, '/projects', '/'];
  const leaks = [];
  for (const p of pages) {
    const res = await fetch(base + p);
    assert.equal(res.status, 200, p);
    const html = await res.text();
    if (RAW.test(html)) leaks.push(`${p}: ${html.match(new RegExp(`.{0,80}(${RAW.source}).{0,40}`, 'i'))[0]}`);
    if (/href="javascript:/i.test(html)) leaks.push(`${p}: javascript: link`);
  }
  assert.deepEqual(leaks, []);
  // The workspace page shows them, as text.
  const ws = await (await fetch(base + shown)).text();
  assert.match(ws, /Quarter &lt;img src=x onerror=alert\(9\)&gt;/);
  assert.match(ws, /Leads &lt;svg onload=alert\(10\)&gt;/);
});

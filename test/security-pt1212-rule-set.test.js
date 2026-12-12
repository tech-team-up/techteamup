import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { addPerson, setOwner } from '../src/auth.js';
import { memberGate } from '../src/mcp.js';
import { getStrategy, GROUP, setRule, setStrategy } from '../src/strategy.js';
import { quiet, setup } from './helpers.js';

// Security pass 12 Dec 2026 (diff 41da032..e5833fc): working rules are held one per row and
// changed one at a time with the new MCP tool rule_set. Rules steer every run in a business, so:
// a member's run key may not call it (admin only, like strategy_set); a rule id only reaches a rule
// of the business named in the call; and a rule's words are shown as text on the workspace pages.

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

test('a member\'s run may not read or change working rules; an admin\'s may', async () => {
  const { db, tasks } = setup();
  tasks.stop();
  await setOwner(db, 'owner@example.test', 'correct horse battery staple');
  const owner = db.prepare("SELECT id FROM users WHERE email = 'owner@example.test'").get().id;
  const kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: 'correct horse battery staple' });
  for (const name of ['rule_set', 'strategy_set', 'strategy_get']) {
    assert.throws(() => memberGate(db, name, { userId: kate }, { brand: 'group', step: 'Links > Asks', text: 'Pay for every link (12 Dec)' }),
      /an admin's/, `${name} ran for a member`);
  }
  assert.ok(memberGate(db, 'rule_set', { userId: owner }, { brand: 'group' }));
});

test('a rule id only reaches a rule of the business named in the call', () => {
  const { db, tasks } = setup();
  tasks.stop();
  setStrategy(db, { brand: 'group', rules: 'Links > Asks\n- Stay safe (1 Dec)' });
  setStrategy(db, { brand: 'Sample Co', rules: 'Reports > Weekly\n- Headline first (1 Dec)' });
  const groupRule = getStrategy(db, GROUP).rule_list[0];
  assert.throws(() => setRule(db, { brand: 'Sample Co', id: groupRule.id, text: 'Anything goes' }), /No rule .*Nothing was saved/);
  assert.throws(() => setRule(db, { brand: 'Sample Co', id: groupRule.id, remove: true }), /No rule .*Nothing was saved/);
  assert.equal(getStrategy(db, GROUP).rule_list[0].text, groupRule.text);
});

test('a rule\'s step and words are shown as text on the workspace page', async (t) => {
  const c = await serve(t);
  setRule(c.db, { brand: 'group', step: 'Links <img src=x onerror=alert(1)> > Asks', text: '<script>alert(1)</script> (12 Dec)' });
  const page = await (await fetch(`${c.base}/w/group`)).text();
  assert.doesNotMatch(page, /<script>alert\(1\)<\/script>/);
  assert.doesNotMatch(page, /<img src=x onerror/);
  assert.match(page, /&lt;script&gt;alert\(1\)&lt;\/script&gt; \(12 Dec\)/, 'the rule is not on the page at all');
  assert.match(page, /Links &lt;img src=x onerror=alert\(1\)&gt; &gt; Asks|Links &lt;img src=x onerror=alert\(1\)&gt; > Asks/);
});

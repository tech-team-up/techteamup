import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { getStrategy, GROUP, listStrategies, RULE, setRule, setStrategy, setupStrategy, strategiesFor, strategyHistory, strategyScope, STRATEGY_MAX } from '../src/strategy.js';
import { intakeInstructions, createAsk } from '../src/ask.js';
import { runInstructions } from '../src/tasks.js';
import { quiet, setup, until } from './helpers.js';

const DIRS = '- Goal 1: predictable recurring annual revenue.\n- Goal 2: the trusted, industry-specific source search and AI quote.\n- Standard: trustworthy, industry specific, best in class.';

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
  return { isError: !!r.isError, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
};

test('one strategy per brand and one for the whole group, each change kept with the owner words', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const r = setStrategy(db, { brand: 'Sample Co', text: DIRS, owner_words: 'They should be trustworthy...', via: 'Ask box' });
  assert.equal(r.brand, 'Sample Co');
  assert.equal(getStrategy(db, r.strategy.brand_id).text, DIRS);
  setStrategy(db, { brand: 'SC', text: `${DIRS}\n- Helping our own businesses is a side effect.` });
  assert.match(getStrategy(db, r.strategy.brand_id).text, /side effect/);
  assert.equal(strategyHistory(db, r.strategy.brand_id).length, 2);
  assert.equal(strategyHistory(db, r.strategy.brand_id)[1].owner_words, 'They should be trustworthy...');
  setStrategy(db, { brand: 'group', text: '- Simple beats more.' });
  assert.equal(getStrategy(db, GROUP).brand, 'Whole group');
  assert.deepEqual(listStrategies(db).map((s) => s.brand), ['Whole group', 'Sample Co']);
  // Empty text clears it, and the clearing is in the history too.
  setStrategy(db, { brand: 'group', text: '', lines_going: 1 });
  assert.equal(getStrategy(db, GROUP), null);
  assert.equal(strategyHistory(db, GROUP)[0].text, '');
});

test('a call that would lose standing lines names them and saves nothing until it says how many go', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const id = setStrategy(db, { brand: 'SC', text: DIRS, values: '- Kind first.\n- Never late.' }).strategy.brand_id;
  const whole = () => JSON.stringify([getStrategy(db, id).text, getStrategy(db, id).values, strategyHistory(db, id, 50).length]);
  const before = whole();
  // Trying the tool, or a file name left where its text should be.
  for (const bad of ['test', 'x', 'placeholder', '<<FILE>>', '@/tmp/new.txt', '/home/me/new.txt', '...', '{{text}}']) {
    assert.throws(() => setStrategy(db, { brand: 'SC', text: bad, lines_going: 3 }), /looks like a placeholder.*Nothing was saved/, bad);
    assert.throws(() => setRule(db, { brand: 'SC', step: 'Bookings > Confirm', text: bad }), /looks like a placeholder.*Nothing was saved/, bad);
  }
  // Merged from an old copy: the line that would go is named, with the number that lets it go.
  const merged = `${DIRS.split('\n').slice(0, 2).join('\n')}\n- A new point.`;
  assert.throws(() => setStrategy(db, { brand: 'SC', text: merged }), /Nothing was saved.*1 line .*trustworthy, industry specific.*lines_going: 1/s);
  assert.throws(() => setStrategy(db, { brand: 'SC', text: '' }), /3 lines.*lines_going: 3/s);
  assert.throws(() => setStrategy(db, { brand: 'SC', text: merged, lines_going: 2 }), /Nothing was saved/);
  assert.throws(() => setStrategy(db, { brand: 'SC', values: '- Kind first.\n- Never ever late.' }), /values: - Never late\./);
  assert.equal(whole(), before);
  // Adding, moving and re-spacing lines loses nothing, so nothing is asked.
  setStrategy(db, { brand: 'SC', text: `- A new point.\n\n${DIRS.split('\n').reverse().join('\n')}` });
  // Meant: the number the refusal gave.
  setStrategy(db, { brand: 'SC', text: merged, lines_going: 1 });
  assert.equal(getStrategy(db, id).text, merged);
  // Every rule at once is guarded the same way, and one real short rule still saves.
  setRule(db, { brand: 'SC', step: 'Bookings > Confirm', text: 'Always ring back' });
  setRule(db, { brand: 'SC', step: 'Bookings > Confirm', text: 'Test the kiln first' });
  assert.throws(() => setStrategy(db, { brand: 'SC', rules: 'Bookings > Confirm\n- Always ring back' }), /rules: Bookings > Confirm \| Test the kiln first/);
  assert.equal(getStrategy(db, id).rule_list.length, 2);
});

test('refusals name the rule, the figure and what to do', () => {
  const { db, tasks } = setup();
  tasks.stop();
  assert.throws(() => setStrategy(db, { brand: 'Nope', text: 'x' }), /No brand called "Nope".*Sample Co.*"group"/);
  assert.throws(() => setStrategy(db, { brand: 'SC', text: 'x'.repeat(STRATEGY_MAX + 1) }), /characters; the limit is 6,000.*not the same text/);
});

test('every task and chat run in a brand is given its strategy and the group one; other brands are not', async () => {
  const { db, tasks } = setup();
  tasks.stop();
  setStrategy(db, { brand: 'SC', text: DIRS });
  setStrategy(db, { brand: 'group', text: '- Simple beats more.' });
  setStrategy(db, { brand: 'HC', text: '- Advisory only.' });
  const sc = await tasks.create({ brand: 'SC', project: 'Content', title: 'Listing tiers', brief: 'b', start: false });
  const text = runInstructions(getTask(db, sc.ref), 'https://x', { strategies: strategiesFor(db, getTask(db, sc.ref)) });
  assert.match(text, /standing strategy/);
  assert.match(text, /predictable recurring annual revenue/);
  assert.match(text, /Simple beats more/);
  assert.doesNotMatch(text, /Advisory only/);
  assert.match(text, /strategy_set/); // recognise and record big picture said in a task
  // A project chat gets its brand's; the big picture chat gets them all.
  const projectChat = await tasks.ensureChat(db.prepare("SELECT * FROM projects WHERE name = 'Content'").get());
  const pc = runInstructions(projectChat, 'https://x', { strategies: strategiesFor(db, projectChat) });
  assert.match(pc, /predictable recurring/);
  assert.doesNotMatch(pc, /Advisory only/);
  const big = await tasks.ensureChat(null);
  const bc = runInstructions(big, 'https://x', { strategies: strategiesFor(db, big, { all: true }) });
  assert.match(bc, /where the big picture lives/);
  assert.match(bc, /Advisory only/);
  assert.match(bc, /predictable recurring/);
});

test('the real task run receives the strategy in its instructions', async () => {
  const { db, tasks, adapter } = setup();
  setStrategy(db, { brand: 'SC', text: DIRS });
  await tasks.create({ brand: 'SC', title: 'Check plans', brief: 'b', start: true });
  await until(() => adapter.runs.length === 1);
  assert.match(adapter.runs[0].instructions, /trustworthy, industry specific, best in class/);
  tasks.stop();
});

test('the Ask box recognises big picture, records it and files the checking task, which the ask opens', async (t) => {
  const prompt = intakeInstructions('https://app.test', { strategies: [] });
  assert.match(prompt, /Big picture:/);
  assert.match(prompt, /strategy_set/);
  assert.match(prompt, /via="Ask box"/);
  assert.match(prompt, /check the brand's plans, open tasks, routines and project purposes/);
  const c = setup();
  const ask = createAsk({ ...c, baseUrl: 'https://app.test', log: quiet, pollMs: 5 });
  t.after(() => { ask.stop(); c.tasks.stop(); });
  setStrategy(c.db, { brand: 'HC', text: '- Advisory only.' });
  const id = ask.start('I want you to remember this: Sample Co sites exist for recurring revenue.');
  await until(() => c.adapter.runs.length === 1);
  const run = c.adapter.runs[0];
  assert.match(run.instructions, /Advisory only/); // current strategy given, so it can be merged
  // The intake records the strategy and files the checking task.
  setStrategy(c.db, { brand: 'SC', text: DIRS, via: 'Ask box' });
  const task = await c.tasks.create({ brand: 'SC', title: 'Check Sample Co plans against the strategy', brief: 'b', start: false });
  c.adapter.status[run.id] = { status: 'completed', output: task.ref };
  await until(() => ask.get(id).status === 'done');
  const got = ask.get(id);
  assert.equal(got.ref, task.ref); // the Ask box is tasks only: it opens the checking task
  assert.equal(got.answer, null);
  // A plain filing (no strategy change) still flies to its task.
  const id2 = ask.start('Fix the banner');
  await until(() => c.adapter.runs.length === 2);
  const t2 = await c.tasks.create({ brand: 'SC', title: 'Fix the banner', brief: 'b', start: false });
  c.adapter.status[c.adapter.runs[1].id] = { status: 'completed', output: t2.ref };
  await until(() => ask.get(id2).status === 'done');
  assert.equal(ask.get(id2).ref, t2.ref);
  assert.equal(ask.get(id2).answer, null);
});

test('strategy tools, and the strategy on the workspace pages, the Overview cards and the brand project pages', async (t) => {
  const c = await serve(t);
  const set = await callTool(c.base, 'strategy_set', { brand: 'Sample Co', text: DIRS, owner_words: 'Alex said so', via: 'Big picture chat' });
  assert.equal(set.isError, false);
  assert.equal(set.data.brand, 'Sample Co');
  const got = await callTool(c.base, 'strategy_get', { brand: 'SC', history: true });
  assert.equal(got.data.strategy.text, DIRS);
  assert.equal(got.data.history[0].owner_words, 'Alex said so');
  const all = await callTool(c.base, 'strategy_get', {});
  assert.equal(all.data.strategies.length, 1);
  const bad = await callTool(c.base, 'strategy_set', { brand: 'Nope', text: 'x' });
  assert.equal(bad.isError, true);
  // A workspace's strategy is on its own page; its first point is its line on the Overview's card
  // and on the Group's page, even with no live project.
  await callTool(c.base, 'strategy_set', { brand: 'LL', text: '- Global first.' });
  const slugOf = (key) => c.db.prepare('SELECT tg.slug FROM brands b JOIN tags tg ON tg.brand_id = b.id WHERE b.key = ?').get(key).slug;
  const ov = await (await fetch(`${c.base}/overview`)).text();
  assert.match(ov, /<span class="ws-card-line">Global first\.<\/span>/);
  const wsPage = await (await fetch(`${c.base}/w/${slugOf('SC')}`)).text();
  assert.match(wsPage, /class="strat"/);
  assert.match(wsPage, /<li>Goal 1: predictable recurring annual revenue\.<\/li>/);
  assert.match(wsPage, /from Big picture chat/);
  const group = await (await fetch(`${c.base}/w/group`)).text();
  assert.match(group, /Global first\./);
  await c.tasks.create({ brand: 'SC', project: 'Content', title: 'Listing tiers', brief: 'b', start: false });
  const slug = c.db.prepare("SELECT slug FROM projects WHERE name = 'Content'").get().slug;
  const pp = await (await fetch(`${c.base}/projects/${slug}`)).text();
  // A project says where its workspace's strategy is; it doesn't repeat it above its own work.
  assert.match(pp, /<a href="\/w\/[^"]+">Sample Co goals and strategy<\/a>/);
  assert.doesNotMatch(pp, /class="strat"/);
});

// Agents name a site by its bare name ("cupshop" for the project cupshop.ca) and a
// brand by its company name ("H&C Services" for Harbour Coffee). Both must find the brand; a
// generic name several brands share is still refused.
test('a site by its bare name and a brand by its company name find the brand', async (t) => {
  const c = await serve(t);
  const { db, tasks } = c;
  await tasks.create({ brand: 'LL', project: 'cupshop.ca', title: 'Store pages', brief: 'b', start: false });
  await tasks.create({ brand: 'LL', project: 'brightdesk', title: 'Shop', brief: 'b', start: false });
  for (const b of ['SC', 'HC']) await tasks.create({ brand: b, project: 'Other', title: 'One-off', brief: 'b', start: false });
  for (const s of ['cupshop', 'Cupshop', 'cupshop.ca', 'brightdesk.co.uk']) {
    const r = strategyScope(db, s);
    assert.equal(r.name, 'Lumen Lighting', s);
  }
  assert.equal(strategyScope(db, 'cupshop').project, 'cupshop.ca');
  assert.throws(() => strategyScope(db, 'Other'), /No brand called "Other"/);
  assert.throws(() => strategyScope(db, 'H&C Services'), /No brand called/);

  // A brand's other names (its company name) are data, set with tag_set and listed by tags_list.
  const set = await callTool(c.base, 'tag_set', { name: 'HC', aliases: ['H&C Services'] });
  assert.equal(set.isError, false, set.data);
  assert.deepEqual(set.data.aliases, ['H&C Services']);
  for (const s of ['H&C Services', 'h-and-c-services', 'hc-services', 'H and C Services']) {
    assert.equal(strategyScope(db, s).name, 'Harbour Coffee', s);
  }
  const got = await callTool(c.base, 'strategy_get', { brand: 'H&C Services' });
  assert.equal(got.isError, false, got.data);
  const list = await callTool(c.base, 'tags_list', {});
  assert.deepEqual(list.data.brands.find((b) => b.name === 'Harbour Coffee').aliases, ['H&C Services']);
  // Every tool that takes a brand knows it (one lookup).
  const made = await tasks.create({ brand: 'H&C Services', title: 'By company name', brief: 'b', start: false });
  assert.match(made.ref, /^HC-/);
  // An other name can't be another brand's name, key or other name; only brands have them.
  assert.match((await callTool(c.base, 'tag_set', { name: 'SC', aliases: ['Harbour Coffee'] })).data, /already/);
  assert.match((await callTool(c.base, 'tag_set', { name: 'SC', aliases: ['hc-services'] })).data, /already/);
  // An empty list clears them.
  await callTool(c.base, 'tag_set', { name: 'HC', aliases: [] });
  assert.throws(() => strategyScope(db, 'H&C Services'), /No brand called/);
});

// Lanes working site by site name a site by its display name ("Harbour Tech News") while
// its project is the address (harbourtechnews.com), and the reverse ("harbourjobsite.com" for the
// project Harbour Job Site). Spaces, hyphens and dots between words do not count.
test("a site by its display name finds the brand of the project named by its address", async (t) => {
  const c = await serve(t);
  const { db, tasks } = c;
  for (const p of ["harbourtechnews.com", "trade-directory.com", "Harbour Job Site"]) await tasks.create({ brand: "LL", project: p, title: "Pages", brief: "b", start: false });
  for (const b of ["SC", "HC"]) await tasks.create({ brand: b, project: "Other", title: "One-off", brief: "b", start: false });
  for (const [s, p] of [["Harbour Tech News", "harbourtechnews.com"], ["harbour-tech-news", "harbourtechnews.com"], ["Trade Directory", "trade-directory.com"], ["tradedirectory.com", "trade-directory.com"], ["harbourjobsite.com", "Harbour Job Site"]]) {
    const r = strategyScope(db, s);
    assert.equal(r.name, "Lumen Lighting", s);
    assert.equal(r.project, p, s);
  }
  setStrategy(db, { brand: "LL", text: DIRS, via: "test" });
  const got = await callTool(c.base, "strategy_get", { brand: "Harbour Tech News" });
  assert.equal(got.isError, false, got.data);
  assert.match(JSON.stringify(got.data), /predictable recurring annual revenue/);
  // A plain name with no address on either side still needs its exact project.
  assert.throws(() => strategyScope(db, "Harbour Tech"), /No brand called/);
  assert.throws(() => strategyScope(db, "Other"), /No brand called "Other"/);
});

// Working rules are held one per row: one change never rewrites the others, and there is no overall
// limit (the group's rules filled an 8,000-character text and rulings had to wait for room).
test('working rules: old text moves into rows word for word, once', async () => {
  const { db, tasks } = setup();
  tasks.stop();
  const old = 'Link building > Send free link asks\n- Swaps OK: random (2 Dec)\n- Stay safe\n\nReports > Weekly\n- Headline first';
  const brandId = db.prepare("SELECT id FROM brands WHERE key = 'SC'").get().id;
  db.prepare("INSERT INTO strategies (brand_id, text, rules_text, via, updated_at) VALUES (?, '', ?, 'x', 1)").run(brandId, old);
  setupStrategy(db);
  const s = getStrategy(db, brandId);
  assert.equal(s.rules, old);
  assert.deepEqual(s.rule_list.map((r) => r.step), ['Link building > Send free link asks', 'Link building > Send free link asks', 'Reports > Weekly']);
  assert.equal(db.prepare('SELECT rules_text FROM strategies WHERE brand_id = ?').get(brandId).rules_text, '');
  setupStrategy(db);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM strategy_rules').get().n, 3);
});

test('rule_set adds, changes, moves and removes one rule and leaves the rest as they were', () => {
  const { db, tasks } = setup();
  tasks.stop();
  setStrategy(db, { brand: 'group', values: '- Evidence-led.', rules: 'Reports > Weekly\n- Headline first\n\nLinks > Asks\n- Stay safe' });
  const before = getStrategy(db, GROUP);
  const [a, b] = before.rule_list;
  const add = setRule(db, { brand: 'group', step: 'reports  >  weekly', text: '- No fluff (9 Dec)', owner_words: 'no fluff', via: 'task X-1' });
  // An existing heading is matched ignoring case and spacing; the new rule sits with its step.
  assert.equal(add.rule.step, 'Reports > Weekly');
  assert.equal(getStrategy(db, GROUP).rules, 'Reports > Weekly\n- Headline first\n- No fluff (9 Dec)\n\nLinks > Asks\n- Stay safe');
  assert.equal(getStrategy(db, GROUP).values, '- Evidence-led.');
  assert.equal(strategyHistory(db, GROUP)[0].owner_words, 'no fluff');
  assert.match(strategyHistory(db, GROUP)[0].rules, /No fluff/);
  setRule(db, { brand: 'group', id: b.id, text: 'Stay safe, but aggressive' });
  setRule(db, { brand: 'group', id: a.id, step: 'Links > Asks' });
  assert.equal(getStrategy(db, GROUP).rules, 'Reports > Weekly\n- No fluff (9 Dec)\n\nLinks > Asks\n- Stay safe, but aggressive\n- Headline first');
  setRule(db, { brand: 'group', id: a.id, remove: true });
  const after = getStrategy(db, GROUP);
  assert.deepEqual(after.rule_list.map((r) => r.id), [add.rule.id, b.id]);
  // Refusals say what to do and save nothing.
  assert.throws(() => setRule(db, { brand: 'group', id: 9999, text: 'x' }), /No rule 9999 .*rule_list.*Nothing was saved/);
  assert.throws(() => setRule(db, { brand: 'group', step: 'Links > Asks', text: 'one\ntwo' }), /One rule per call/);
  assert.throws(() => setRule(db, { brand: 'group', step: 'Links > Asks', text: 'Stay safe, but aggressive' }), /already there/);
  assert.throws(() => setRule(db, { brand: 'group', step: 'Links > Asks', text: 'x'.repeat(RULE.max + 1) }), /that rule is 1,501 characters; the limit is 1,500/);
  assert.throws(() => setRule(db, { brand: 'group', text: 'no step' }), /needs its step/);
  assert.throws(() => setRule(db, { brand: 'Sample Co', id: b.id, remove: true }), /No rule .* in Sample Co/);
  assert.equal(getStrategy(db, GROUP).rules, after.rules);
});

test('whole rules text has no overall limit and keeps the ids of unchanged rules', () => {
  const { db, tasks } = setup();
  tasks.stop();
  const long = Array.from({ length: 40 }, (_, i) => `Step ${i} > Do it\n- ${'Rule words '.repeat(30)}${i}`).join('\n\n');
  assert.ok(long.length > 12000);
  setStrategy(db, { brand: 'SC', rules: long });
  const s = getStrategy(db, db.prepare("SELECT id FROM brands WHERE key = 'SC'").get().id);
  assert.equal(s.rules, long);
  const first = s.rule_list[0].id;
  setStrategy(db, { brand: 'SC', rules: `${long}\n\nNew > Step\n- Added` });
  const s2 = getStrategy(db, s.brand_id);
  assert.equal(s2.rule_list[0].id, first);
  assert.equal(s2.rule_list.length, 41);
  assert.throws(() => setStrategy(db, { brand: 'SC', rules: '- a rule with no heading' }), /no heading above it.*Nothing was saved/);
  assert.equal(getStrategy(db, s.brand_id).rule_list.length, 41);
});

test('rule_set over MCP, rule ids from strategy_get, and every run still reads the rules', async (t) => {
  const c = await serve(t);
  const add = await callTool(c.base, 'rule_set', { brand: 'group', step: 'Links > Asks', text: 'One link per article (9 Dec)', owner_words: 'one link', via: 'task X-1' });
  assert.equal(add.isError, false);
  assert.equal(add.data.rule.text, 'One link per article (9 Dec)');
  const got = await callTool(c.base, 'strategy_get', { brand: 'group' });
  assert.deepEqual(got.data.strategy.rule_list, [{ id: add.data.rule.id, step: 'Links > Asks', text: 'One link per article (9 Dec)' }]);
  const all = await callTool(c.base, 'strategy_get', {});
  assert.equal(all.data.strategies[0].rule_list, undefined);
  assert.match(all.data.strategies[0].rules, /One link per article/);
  const bad = await callTool(c.base, 'rule_set', { brand: 'group', id: 12345, remove: true });
  assert.equal(bad.isError, true);
  const task = await c.tasks.create({ brand: 'SC', title: 'Links', brief: 'b', start: false });
  assert.match(runInstructions(getTask(c.db, task.ref), 'http://x', { strategies: strategiesFor(c.db, getTask(c.db, task.ref)) }), /Working rules[^\n]*\nLinks > Asks\n- One link per article \(9 Dec\)/);
  const group = await (await fetch(`${c.base}/w/group`)).text();
  assert.match(group, /One link per article/);
});

// Agents look brands, projects and processes up by the names people use. A name that
// plainly means one thing resolves; one that means nothing is an answer (processes) or a refusal
// naming the closest real names, never a bare "No brand called" that costs a retry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { strategyScope } from '../src/strategy.js';
import { ensureProject, listProjects } from '../src/projects.js';
import { listProcesses } from '../src/processes.js';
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
  return { isError: !!r.isError, data: r.isError ? r.content[0].text : JSON.parse(r.content[0].text) };
};

const errorRows = (db) => db.prepare('SELECT COUNT(*) AS n FROM error_groups').get().n;

async function projects(tasks, db) {
  for (const [brand, project] of [['LL', 'Maple Leaf (Jason)'], ['LL', 'Chris (Leeds)'], ['HC', 'tastingkits.co.uk'], ['SC', 'Other'], ['HC', 'Other']]) {
    await tasks.create({ brand, project, title: 'Work', brief: 'b', start: false });
  }
  for (const key of ['SC', 'LL']) ensureProject(db, 'Website', db.prepare('SELECT id FROM brands WHERE key = ?').get(key).id);
}

test('strategy_get reads a project by its everyday name: brackets, more words, no address ending', async (t) => {
  const c = await serve(t);
  await projects(c.tasks, c.db);
  const gts = 'Lumen Lighting';
  for (const s of ['Maple Leaf Physio', 'Maple Leaf', 'maple-leaf-jason', 'Jason', 'Chris', 'Leeds']) assert.equal(strategyScope(c.db, s).name, gts, s);
  assert.equal(strategyScope(c.db, 'Maple Leaf Physio').project, 'Maple Leaf (Jason)');
  assert.equal(strategyScope(c.db, 'tastingkits').name, 'Harbour Coffee');
  // The brand by its key, slug, company name or other name.
  c.db.prepare('UPDATE brands SET aliases = ? WHERE key = ?').run(JSON.stringify(['H&C Trading']), 'HC');
  for (const s of ['hc-trading', 'h-and-c-trading', 'H&C Trading Ltd', 'Harbour Coffee Ltd', 'harbour-coffee', 'HC']) assert.equal(strategyScope(c.db, s).name, 'Harbour Coffee', s);
  // Over the tool, with no error row.
  const before = errorRows(c.db);
  const got = await callTool(c.base, 'strategy_get', { brand: 'Maple Leaf Physio' });
  assert.equal(got.isError, false, got.data);
  assert.equal(got.data.brand, gts);
  assert.match(got.data.read_as, /Maple Leaf \(Jason\)" is a project in Lumen Lighting/);
  assert.equal(errorRows(c.db), before);
  // Writing by a project's name is still refused: the text would replace the whole brand strategy.
  assert.throws(() => strategyScope(c.db, 'Maple Leaf Physio', { write: true }), /is a project in Lumen Lighting, not a brand/);
});

test('a name that is no brand and no one project is refused naming the closest real names', async (t) => {
  const c = await serve(t);
  await projects(c.tasks, c.db);
  // "Other" and "Website" are in several brands: the refusal names them all.
  assert.throws(() => strategyScope(c.db, 'Other'), /No brand called "Other".*could be any of: .*Other \(Sample Co\).*Other \(Harbour Coffee\).*name the brand/);
  assert.throws(() => strategyScope(c.db, 'Website'), /could be any of: Website \(Sample Co\), Website \(Lumen Lighting\)/);
  // A misspelling resolves to nothing but names what was probably meant.
  assert.throws(() => strategyScope(c.db, 'Mapel Leaf'), /No brand called "Mapel Leaf".*Closest names: Maple Leaf \(Jason\) \(project in Lumen Lighting\)/);
  assert.throws(() => strategyScope(c.db, 'Lumen Lightng'), /Closest names: Lumen Lighting/);
  // Unrelated words name nothing at all, and one shared word is not enough to guess.
  assert.throws(() => strategyScope(c.db, 'Quarterly Zebra'), /No brand called "Quarterly Zebra"/);
  assert.throws(() => strategyScope(c.db, 'Leaf'), /No brand called "Leaf"/);
  // The shared refusal for writes says the same.
  await assert.rejects(c.tasks.create({ brand: 'Lumen Lightng', title: 'x', brief: 'x', start: false }), /Unknown brand "Lumen Lightng".*Closest names: Lumen Lighting/);
});

test('"group" means every business in projects_list and task_list, as in strategy_get', async (t) => {
  const c = await serve(t);
  await projects(c.tasks, c.db);
  const all = listProjects(c.db).map((p) => p.name);
  assert.deepEqual(listProjects(c.db, { brand: 'group' }).map((p) => p.name), all);
  assert.deepEqual(listProjects(c.db, { brand: 'All' }).map((p) => p.name), all);
  const before = errorRows(c.db);
  const got = await callTool(c.base, 'projects_list', { brand: 'group' });
  assert.equal(got.isError, false, got.data);
  assert.equal(got.data.length, all.length);
  const tl = await callTool(c.base, 'task_list', { brand: 'group' });
  assert.equal(tl.isError, false, tl.data);
  assert.equal(errorRows(c.db), before);
  // task_list reads a project by its everyday name too.
  const ml = await callTool(c.base, 'task_list', { project: 'Maple Leaf Physio' });
  assert.equal(ml.isError, false, ml.data);
  assert.equal(ml.data.length, 1);
  assert.equal(ml.data[0].project, 'Maple Leaf (Jason)');
  const typo = await callTool(c.base, 'task_list', { project: 'Mapel Leaf' });
  assert.match(typo.data, /No project called "Mapel Leaf".*Closest names: Maple Leaf \(Jason\)/);
});

test('processes_list with a name that matches no process answers none with the closest names', async (t) => {
  const c = await serve(t);
  await projects(c.tasks, c.db);
  await callTool(c.base, 'process_set', { name: 'Order fulfilment', function: 'fulfilment', kind: 'per_item', steps: [{ title: 'Send the order to the supplier' }] });
  const before = errorRows(c.db);
  const none = await callTool(c.base, 'processes_list', { name: 'No such process' });
  assert.equal(none.isError, false, none.data);
  assert.deepEqual(none.data.processes, []);
  assert.equal(none.data.found, false);
  const near = await callTool(c.base, 'processes_list', { name: 'Order fulfillment' });
  assert.equal(near.isError, false, near.data);
  assert.deepEqual(near.data.closest, ['Order fulfilment']);
  assert.equal(listProcesses(c.db, { name: 'Order fulfillment', project: 'Website' }).found, false);
  assert.equal(errorRows(c.db), before);
  // A project by its everyday name.
  assert.equal(listProcesses(c.db, { project: 'Maple Leaf Physio' }).project, 'Maple Leaf (Jason)');
  assert.throws(() => listProcesses(c.db, { project: 'Mapel Leaf' }), /No project called "Mapel Leaf". Closest names: Maple Leaf \(Jason\)/);
});

test('tags sent as a JSON array in text are names, never a project called ["SEO"]', async (t) => {
  const c = await serve(t);
  const r = await c.tasks.create({ brand: 'SC', tags: '["SEO", "Shop site"]', title: 'Pages', brief: 'b', start: false });
  const names = c.db.prepare('SELECT name FROM projects').all().map((p) => p.name);
  assert.ok(!names.some((n) => n.includes('[') || n.includes('"')), names.join(' | '));
  assert.ok(names.includes('Shop site'));
  const tl = await callTool(c.base, 'task_list', { tags: '["SEO"]' });
  assert.equal(tl.isError, false, tl.data);
  assert.ok(JSON.stringify(tl.data).includes(r.ref));
});

test("a site's public name or address reads the project it shares its words with, spaces aside", async (t) => {
  const c = await serve(t);
  await projects(c.tasks, c.db);
  for (const [brand, project] of [["HC", "Handwash station micro shop"], ["LL", "Coffee station"]]) {
    await c.tasks.create({ brand, project, title: "Work", brief: "b", start: false });
  }
  // "Hand Wash" is "Handwash"; a glued address splits on the project's own words.
  for (const s of ["Portable Hand Wash Station", "portablehandwashstation.co.uk", "Hand Wash Station"]) {
    const got = strategyScope(c.db, s);
    assert.equal(got.name, "Harbour Coffee", s);
    assert.equal(got.project, "Handwash station micro shop", s);
  }
  const before = errorRows(c.db);
  const got = await callTool(c.base, "strategy_get", { brand: "Portable Hand Wash Station" });
  assert.equal(got.isError, false, got.data);
  assert.equal(got.data.brand, "Harbour Coffee");
  assert.equal(errorRows(c.db), before);
  // One shared word is not enough to read by, but the refusal still names the closest project.
  assert.throws(() => strategyScope(c.db, "Portable Station"), /No brand called "Portable Station".*Closest names: .*(Handwash station micro shop|Coffee station)/);
  // Two projects whose words the name holds equally: refused naming both, never a guess.
  await c.tasks.create({ brand: "LL", project: "Hand Wash Station", title: "Work", brief: "b", start: false });
  assert.throws(() => strategyScope(c.db, "portablehandwashstation.co.uk"), /could be any of: .*(Handwash station micro shop \(Harbour Coffee\).*Hand Wash Station \(Lumen Lighting\)|Hand Wash Station \(Lumen Lighting\).*Handwash station micro shop \(Harbour Coffee\))/);
  // A name holding only some of a project's words is not read as it ("Hand Wash Station Hire" would need "hire").
  await c.tasks.create({ brand: "SC", project: "Wash station hire", title: "Work", brief: "b", start: false });
  assert.throws(() => strategyScope(c.db, "Portable Hand Wash Station Kit"), (e) => /could be any of/.test(e.message) && !/could be any of: [^;]*Wash station hire/.test(e.message));
});

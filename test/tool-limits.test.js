import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { createApp } from '../src/server.js';
import { addPerson, createAuth, setOwner } from '../src/auth.js';
import { ensureTag } from '../src/db.js';
import { createErrorLog } from '../src/errors.js';
import { createFiles } from '../src/files.js';
import { createGate } from '../src/gated.js';
import { createKeyAsks } from '../src/keyasks.js';
import { createRepeats } from '../src/repeats.js';
import { bindRunKey, issueRunKey } from '../src/runscope.js';
import { createSecretBox } from '../src/secretbox.js';
import { createUrgent } from '../src/urgent.js';
import { createWorkers } from '../src/workers.js';
import * as T from '../src/teams.js';
import { LIMITS } from '../src/tasks.js';
import { createWhatsApp } from '../src/whatsapp.js';
import { quiet, setup } from './helpers.js';

// What an agent's call can be refused for, or have cut, by length or count is said in that field's own
// description, and the refusal says what was sent, the limit and how much to cut. It used to be put
// right one field at a time, each after agents had been refused for it. So this goes over EVERY tool:
// each text and list its schema takes is sent far too long, through the real endpoint, and what comes
// back is held against what the description says. Nothing here lists a limit.
//
// A new tool, or a new field, fails until it has an example call below. That is the only upkeep.

const LONG = 60_000; // characters
const MANY = 150; // items in a list
const MCP = 'mcp-key-for-tests';
const PW = 'correct horse battery staple';
const AGAIN = 'Send it again changed, not the same text.';
const soon = (days) => new Date(Date.now() + days * 86_400_000).toISOString();
const day = (days) => soon(days).slice(0, 10);

// One or more calls of each tool that go through, together using every text and list field it takes.
// x: the install (below). A field left out on purpose is in LOOKED_UP.
const EXAMPLES = {
  tags_list: () => [{}],
  tag_set: () => [{ name: 'Baking', kind: 'work' }, { name: 'SEO', rename_to: 'Search' }, { name: 'Content', merge_into: 'SEO' }, { name: 'SC', aliases: ['Sample Company'] }],
  task_create: () => [{ brand: 'SC', tags: ['SEO'], title: 'Order the flour', brief: 'Order it', request: 'Please order it', project: 'Bakery', watchers: [], start: false }],
  task_update: (x) => [
    { ref: x.ref, summary: 'Going well', context: 'A note', add_tags: ['SEO'], project: 'Bakery' },
    { ref: x.ref, status: 'needs_you', summary: 's', needs: 'Approve the email', context: 'The email', action: 'Send the email' },
    { ref: x.ref, status: 'needs_you', summary: 's', needs: 'Pick one', options: ['Yes', 'No'] },
    { ref: x.ref, status: 'needs_you', summary: 's', needs: '1 decision', questions: [{ question: 'Which flour?', context: 'Both are fine', options: ['White', 'Brown'] }] },
    { ref: x.ref, status: 'waiting', summary: 's', waiting_on: 'Acme Supplies', check_at: soon(1), give_up_at: soon(5), owner_action: 'nothing', our_action: 'nothing', done_except: 'Acme to send the refund', question_settled: 'Settled by phone' },
    { ref: x.waiting, summary: 's', give_up_at: soon(9), give_up_reason: 'They gave a new date' },
    { ref: x.ref, status: 'review', summary: 's', next_step: 'nothing', result: 'Done', purpose: 'Wanted flour, have flour' },
  ],
  estimates_report: () => [{}],
  task_review_open: () => [{}],
  work_hold: (x) => [{ hold: true, note: 'Stop everything', let_through: [x.ref] }],
  task_pause: (x) => [{ ref: x.ref, note: 'Leave it a week' }, { ref: x.ref, until: soon(9), note: 'Leave it', fixed_by: 'The oven comes back then' }],
  task_resume: (x) => [{ ref: x.ref }],
  task_message: (x) => [{ ref: x.ref, text: 'Any news?', via: 'Telegram' }, { ref: x.asked, text: 'Brown', via: 'Ask box', ask: x.ask, answers: 'Which flour?' }],
  task_note: (x) => [{ ref: x.ref, text: 'A new email came', source: 'Inbox routine' }],
  task_repeat: (x) => [{ ref: x.ref, what: 'Check the oven', every: 'day', time: '08:00' }, { ref: x.ref, what: 'Fetch the oven', every: 'once', date: day(9), time: '08:00', fixed_by: 'The repairer has it until then' }],
  worker_attach: (x) => [{ ref: x.ref, kind: 'process', id: '4242', title: 'Long export', brief: 'Exports it all' }],
  worker_update: (x) => [{ ref: x.helped, n: 1, status: 'finished', note: 'All done' }],
  feedback_list: () => [{}],
  feedback_mark_reviewed: () => [{ ids: [1], note: 'Nothing to change' }],
  errors_list: () => [{}],
  errors_mark: () => [{ ids: [1], status: 'reviewed', note: 'Seen it', task_ref: 'SC-1' }],
  team_skill_list: (x) => [{ run: x.run }],
  team_skill_get: (x) => [{ run: x.run, name: 'Price upload' }],
  team_skill_save: (x) => [{ run: x.run, name: 'Stock count', about: 'At month end', body: 'Count it', files: x.files.slice(0, 1) }],
  whatsapp_read: () => [{ words: 'cups', chat: 'Trade', since: '2027-01-01', before: '2027-01-31', limit: 5 }],
  key_request: (x) => [{ ref: x.ref, name: 'DEMO_TOKEN', label: 'Demo token', why: 'To read the stock', steps: [{ text: 'Open Settings', link: 'https://demo.example/settings' }] }],
  keys_list: () => [{}],
  action_request: (x) => [{ ref: x.ref, system: 'Books', action: 'pay', details: { invoice: 'INV-1', amount: 5 } }],
  connection_request: (x) => [{ ref: x.ref, system: 'Trello', url: 'https://trello.com/login', why: 'To read the board', login: 'Trello', shows: 'your profit', workspaces: [] }],
  connections: () => [{}],
  browser_sign_in: (x) => [{ ref: x.ref, url: 'https://shop.example/', why: 'To read the orders', shows: 'your profit' }],
  urgent_ask: (x) => [{ ref: x.ref, kind: 'code', question: 'Bank code sent to your phone', from: 'Inbox routine', wait_seconds: 0 }, { ref: x.ref, kind: 'confirm', question: 'Approve it', options: ['Done', 'Not now'], wait_seconds: 0 }],
  urgent_wait: () => [{ id: 1, wait_seconds: 0 }],
  urgent_cancel: () => [{ id: 1 }],
  task_get: (x) => [{ ref: x.ref }],
  task_list: () => [{ query: 'flour', tags: ['SEO'], project: 'Shop front' }],
  task_type_set: () => [{ cron_job_id: 'job1', name: 'Morning check', brand: 'SC', tags: ['SEO'], project: 'Bakery' }],
  projects_list: () => [{}],
  project_set: () => [{ name: 'Bakery', brand: 'SC', purpose: 'Bread', state: 'Going well', status: 'review', result: 'It sells', aliases: ['Bread shop'] }, { name: 'Corner shop', brand: 'SC', rename_to: 'The corner shop' }],
  strategy_get: () => [{ brand: 'SC' }],
  strategy_set: () => [{ brand: 'SC', values: 'Kind', rules: 'Baking > Bread\n- Always fresh', vision: 'Big', strategy: 'Best', text: 'Notes', owner_words: 'Do this', via: 'Ask box' }],
  rule_set: () => [{ brand: 'SC', step: 'Baking > Bread', text: 'Always fresh', owner_words: 'Always fresh', via: 'Ask box' }],
  goal_set: () => [{ brand: 'SC', horizon: '1y', title: '40 orders a month', measure: 'Paid orders', unit: 'orders', baseline_source: 'Shop', source: 'Shop', basis: 'The plan', target: 40, due_on: day(300) }],
  scorecard_set: () => [{ brand: 'SC', name: 'Enquiries a week', unit: 'enquiries', source: 'Inbox' }],
  processes_list: () => [{ name: 'Selling', project: 'Shop front' }],
  process_set: () => [{ name: 'Baking', area: 'Kitchen', purpose: 'Bread', owner: 'ann', done_when: 'It is eaten', steps: [{ title: 'Mix', key: 'mix', who: 'ann', requirement: 'decision', question: 'Which flour?', cadence: 'Daily', sop: 'The book' }] }, { name: 'Selling', rename_to: 'Sales' }],
  process_area_set: () => [{ name: 'Kitchen', about: 'Where bread is made' }, { name: 'Shop', rename_to: 'Counter' }],
  process_link: () => [{ process: 'Selling', step: 'sell', project: 'Shop front', system: 'The till', system_url: 'https://till.example/a' }],
  process_run: () => [{ process: 'Selling', project: 'Shop front', state: 'on' }],
  project_date: () => [{ project: 'Shop front', date: day(9), label: 'It opens' }],
};
// Fields that name something already there, or hold a date or a setting. They may be left out of the
// examples: what is sent is looked up or read, so there is no length to say.
const LOOKED_UP = new Set(['ref', 'ask', 'merge_into', 'task_ref', 'brand', 'task', 'owner', 'worker', 'task_type', 'goal', 'since', 'until', 'time', 'date', 'due_on', 'ends_on', 'as_of', 'days', 'check_at', 'review_at', 'waiting_since', 'part_of', 'sub_process', 'routine', 'process', 'team', 'function', 'progress', 'add_watchers', 'remove_watchers', 'watchers', 'recommended', 'baseline', 'target', 'current', 'icon', 'colour', 'left_for_owner', 'browser', 'remove_tags', 'check']);

// An install with everything a tool can need. staff: people in teams, where the skill tools are.
async function install(t, { staff = false } = {}) {
  const ctx = setup();
  const { db, tasks, adapter } = ctx;
  if (staff) await setOwner(db, 'owner@example.test', PW);
  const files = createFiles({ db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-lim-')), log: quiet });
  const keyAsks = createKeyAsks({ db, deliver: [process.execPath, '-e', '0'], log: quiet });
  const workers = createWorkers({ db, adapter, log: quiet, procs: async (pids) => ({ now: Date.now() / 1000, procs: Object.fromEntries(pids.map((p) => [p, { alive: true }])) }) });
  const repeats = createRepeats({ db, tasks, on: true, log: quiet });
  const urgent = createUrgent({ db, tasks, log: quiet });
  const errors = createErrorLog({ db, log: quiet });
  const box = createSecretBox(Buffer.alloc(32, 9));
  const app = createApp({ db, tasks, adapter, files, ...(staff ? { auth: createAuth({ db, log: quiet, bearer: MCP, delayMs: 1 }) } : {}), mcpToken: MCP, gateBox: box, browserGate: { url: 'http://127.0.0.1:9', key: 'k' }, whatsapp: createWhatsApp({ db, url: 'http://reader', key: 'k' }), keyAsks, workers, repeats, urgent, errors, log: quiet });
  createGate({ db, box, person: () => 'Owner', isOwner: () => true, secondStep: () => true }).saveSystem({ id: 1, role: 'admin' }, 's', { name: 'Books', baseUrl: 'http://127.0.0.1:9', headers: {}, actions: { pay: { kind: 'payment', label: 'Pay', method: 'POST', path: '/pay', amount: 'amount', fields: { invoice: 'text', amount: 'number' } } } });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    tasks.stop();
    workers.stop?.();
    urgent.stop?.();
    server.closeAllConnections();
    server.close();
  });
  const rpc = async (method, params) => (await fetch(`http://127.0.0.1:${server.address().port}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${MCP}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r.result?.content?.[0]?.text ?? r.error?.message ?? '';
    let no = r.error || r.result?.isError ? text : '';
    try {
      no ||= JSON.parse(text).refused || '';
    } catch { /* words, not JSON */ }
    return { no, text };
  };
  const x = { ...ctx, base: `http://127.0.0.1:${server.address().port}`, call, list: async () => (await rpc('tools/list', {})).result.tools };
  const must = async (name, args) => {
    const r = await call(name, args);
    assert.equal(r.no, '', `setting up, ${name}: ${r.no}`);
  };
  if (staff) {
    T.startTeams(db, 'departments', (n) => ensureTag(db, n, 'brand').brand_id, 1);
    const kate = Number(await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', password: PW }));
    const finance = T.allTeams(db).find((b) => b.name === 'Finance').brand_id;
    T.setPeople(db, finance, [...T.peopleIn(db, finance), kate], 1);
    T.setSharing(db, false, 1);
    const { ref } = await tasks.create({ brand: 'Finance', title: 'Work', brief: 'b', start: false, owner: String(kate) });
    const id = db.prepare('SELECT id FROM tasks WHERE ref = ?').get(ref).id;
    const k = issueRunKey(db, kate, { taskId: id });
    bindRunKey(k, 'run-1');
    const saved = [];
    for (let i = 0; i < 40; i++) saved.push((await files.saveUpload({ name: `f${i}.txt`, mime: '', stream: Readable.from([Buffer.from('x')]), taskId: id, by: null })).id);
    Object.assign(x, { ref, run: k.token, files: saved });
    await must('team_skill_save', { run: x.run, name: 'Price upload', about: 'When prices change', body: 'Run it' });
    return x;
  }
  const make = async (title) => (await tasks.create({ brand: 'SC', title, brief: 'b', start: false })).ref;
  Object.assign(x, { ref: await make('Read the stock'), waiting: await make('A wait'), helped: await make('Has a helper'), asked: await make('A question'), ask: 'ask1' });
  tasks.update(x.waiting, { status: 'waiting', summary: 's', waiting_on: 'Acme Supplies', check_at: soon(1), give_up_at: soon(5), owner_action: 'nothing', our_action: 'nothing' });
  tasks.update(x.asked, { status: 'needs_you', summary: 's', needs: 'Which flour?', options: ['White', 'Brown'] });
  errors.record({ source: 'server', kind: 'mcp', message: 'something', where: 'test' });
  await must('process_set', { name: 'Selling', steps: [{ title: 'Sell', key: 'sell' }] });
  await must('worker_attach', { ref: x.helped, kind: 'process', id: '77', title: 'Import' });
  await must('urgent_ask', { ref: x.ref, kind: 'code', question: 'A code', wait_seconds: 0 });
  for (let i = 2; i < MANY + 3; i++) ensureTag(db, `SEO ${i}`, 'work');
  await must('process_area_set', { name: 'Shop' });
  await must('project_set', { name: 'Shop front', brand: 'SC' });
  await must('project_set', { name: 'Corner shop', brand: 'SC' });
  await must('process_run', { process: 'Selling', project: 'Shop front', state: 'on' });
  return x;
}

// Every text and list in a schema, with the way to it: [{ at: ['questions', 0, 'question'], kind, schema }].
function fieldsOf(schema, at = []) {
  const out = [];
  for (const s of [schema, ...(schema?.anyOf || [])]) {
    if (s.type === 'string' && !s.enum) out.push({ at, kind: 'text' });
    if (s.type === 'array') {
      out.push({ at, kind: 'list' });
      out.push(...fieldsOf(s.items || {}, [...at, 0]));
    }
    if (s.type === 'object') for (const [k, v] of Object.entries(s.properties || {})) out.push(...fieldsOf(v, [...at, k]));
  }
  return out;
}
const get = (o, at) => at.reduce((v, k) => v?.[k], o);
function put(o, at, v) {
  const copy = structuredClone(o);
  get(copy, at.slice(0, -1))[at.at(-1)] = v;
  return copy;
}
// The descriptions on the way to a field: its own, or for a list's items the list's.
function saidOf(schema, at) {
  let s = schema;
  let said = '';
  for (const k of at) {
    s = typeof k === 'number' ? s.items || s.anyOf?.find((a) => a.items)?.items || {} : s.properties?.[k] || {};
    if (typeof k === 'string') said = '';
    said += ` ${s.description || ''}`;
  }
  return said;
}
const numbers = (s) => (s.match(/\d[\d,]*/g) || []).map((n) => Number(n.replaceAll(',', '')));

// Every text column of the database that holds this mark, whole.
function stored(db, mark) {
  const out = [];
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND sql NOT LIKE '%VIRTUAL%' AND name NOT LIKE '%fts%' AND name NOT LIKE 'tasks_text%'").all()) {
    for (const c of db.prepare(`PRAGMA table_info("${name}")`).all()) {
      if (!/TEXT|^$/i.test(c.type)) continue;
      out.push(...db.prepare(`SELECT "${c.name}" FROM "${name}" WHERE instr(lower("${c.name}"), ?)`).pluck().all(mark).map(String));
    }
  }
  return out;
}

// Longer in one of the ways the field takes: words, or one unbroken name.
const WAYS = [
  { few: ' and more', many: (n) => ` ${'and more '.repeat(Math.ceil(n / 9)).slice(0, n)}` },
  { few: '_MORE', many: (n) => 'X'.repeat(n) },
  { few: 'more', many: (n) => 'x'.repeat(n) },
];

// One field of one example, far too long. A refusal is about length only when a little more of the same is
// taken: otherwise the field takes set words, or what is on a list, and there is no length to say.
async function probe(x, tool, example, f, problems) {
  const label = `${tool.name}.${f.at.join('.')}`;
  const said = saidOf(tool.inputSchema, f.at);
  const has = get(example, f.at);
  const send = async (v) => (await x.call(tool.name, put(example, f.at, v))).no;
  const unsaid = (what, no) => problems.push(`${label}: ${what} were refused, and its description doesn't say how many it takes. Description: "${said.trim()}". Refusal: "${no.slice(0, 200)}"`);
  const unclear = (no) => problems.push(`${label}: the refusal must open with what was not done, give what was sent, the limit and how much to cut, and end "${AGAIN}" (src/limits.js writes it): "${no.slice(0, 300)}"`);
  const inForm = (no) => /^Nothing /.test(no) && no.endsWith(AGAIN);
  if (f.kind === 'list') {
    if (!Array.isArray(has) || !has.length) return;
    const isFiles = f.at.at(-1) === 'files';
    const item = (i) => {
      if (isFiles) return x.files[i + 1];
      if (typeof has[0] === 'string') return `${has[0]} ${i + 2}`;
      return { ...has[0], ...(has[0].title ? { title: `${has[0].title} ${i}`, key: `k${i}` } : {}) };
    };
    const more = (n) => [...has, ...Array.from({ length: n }, (_, i) => item(i))];
    const n = isFiles ? 30 : MANY;
    const no = await send(more(n));
    if (!no || (await send(more(1)))) return;
    const sent = has.length + n;
    if (!numbers(no).some((v) => v < sent && numbers(said).includes(v))) unsaid(`${sent} items`, no);
    else if (!numbers(no).includes(sent) || !inForm(no)) unclear(no);
    return;
  }
  if (typeof has !== 'string') return;
  // Left empty first, and taken back: a call that goes through would be there already for the next one.
  const field = f.at.at(-1);
  x.db.exec('SAVEPOINT empty');
  const empty = typeof field === 'string' ? await send('') : '';
  x.db.exec('ROLLBACK TO empty; RELEASE empty');
  let no = '';
  for (const way of WAYS) {
    let long = `zqheadqz${has}${way.many(LONG)}zqtailqz`;
    if (/^https:/.test(has)) long = `${has}zqheadqz${way.many(LONG).replaceAll(' ', '')}zqtailqz`;
    if (/^[A-Z_]+$/.test(has)) long = has + way.many(LONG).trim().toUpperCase();
    no = await send(long);
    if (!no) break;
    if (await send(has + way.few)) continue;
    // Nothing by another name is taken: it names something already there, and a longer name isn't it.
    if (way === WAYS[0] && !/^https:/.test(has) && (await send('zqother'))) return;
    const most = numbers(no).find((v) => v > 1 && v < LONG / 2 && numbers(said).includes(v));
    const n = Math.max(...numbers(no));
    if (!most) unsaid(`${LONG} characters`, no);
    else if (n < LONG / 2 || !numbers(no).includes(n - most) || !inForm(no)) unclear(no);
    // A refusal that asks for the field is the only word on it an agent with an older copy of the tool
    // gets, so it says the limit too.
    if (most && new RegExp(`\\b${field}\\b`).test(empty) && !numbers(empty).includes(most)) problems.push(`${label}: left empty, the refusal asks for it without saying it takes ${most} characters at most (the limit's .most, src/limits.js): "${empty.slice(0, 300)}"`);
    return;
  }
  if (no) return;
  // Taken: then it is kept whole somewhere, or the description says where it is cut.
  const kept = stored(x.db, 'zqheadqz');
  if (!kept.length || kept.some((s) => /zqtailqz/i.test(s))) return;
  // As it was kept: up to the end of the value, or of the text it is part of (a list saved as one text).
  const at = kept.map((s) => s.slice(s.toLowerCase().indexOf('zqheadqz')).split('"')[0].length);
  if (!/cut off/.test(said) || !numbers(said).some((v) => at.some((n) => v - n >= 0 && v - n < 3))) problems.push(`${label}: ${LONG} characters were taken and quietly cut to ${Math.max(...at)}. Its description must say so (cutAt in src/limits.js), or keep it all. Description: "${said.trim()}"`);
}

test('every tool says how long each text and list may be, and refuses a longer one with what to do', { timeout: 600_000 }, async (t) => {
  const make = () => install(t);
  const team = () => install(t, { staff: true });
  const plain = await (await make()).list();
  const skills = (await (await team()).list()).filter((x) => /^team_skill/.test(x.name));
  const problems = [];
  for (const [tools, fresh] of [[plain, make], [skills, team]]) {
    for (const tool of tools) {
      const examples = EXAMPLES[tool.name];
      if (!examples) {
        problems.push(`${tool.name} is a new tool: add an example call of it to EXAMPLES in test/tool-limits.test.js, using every text and list it takes.`);
        continue;
      }
      // Every try starts from the same install: what it changed is taken back after it.
      const x = await fresh();
      const shapes = examples(x);
      const trying = async (fn) => {
        x.db.exec('BEGIN');
        try {
          await fn();
        } finally {
          x.db.exec('ROLLBACK');
        }
      };
      for (const [i, args] of shapes.entries()) {
        await trying(async () => {
          const { no } = await x.call(tool.name, args);
          if (no) problems.push(`${tool.name}: its example ${i + 1} must go through: ${no}`);
        });
      }
      for (const f of fieldsOf(tool.inputSchema)) {
        const name = f.at.filter((k) => typeof k === 'string').at(-1);
        if (name === 'run') continue;
        const used = [...shapes.keys()].filter((i) => get(shapes[i], f.at) !== undefined);
        if (!used.length && f.at.at(-1) !== 0 && !LOOKED_UP.has(name)) problems.push(`${tool.name}.${f.at.join('.')} is in no example call: add it to EXAMPLES in test/tool-limits.test.js (or to LOOKED_UP, when it only names something that is already there).`);
        for (const i of used) await trying(() => probe(x, tool, shapes[i], f, problems));
      }
    }
  }
  assert.deepEqual([...new Set(problems)], [], `\n${[...new Set(problems)].join('\n\n')}\n`);
});

// A refusal that sends the agent to another field, to write something new there, says how long that may be.
test('a refusal that asks for another field says that field\'s limit', async (t) => {
  const x = await install(t);
  const wait = { status: 'waiting', summary: 's', waiting_on: 'Acme Supplies', check_at: soon(1), give_up_at: soon(5), owner_action: 'nothing', our_action: 'nothing' };
  const review = { status: 'review', summary: 's', result: 'Done', purpose: 'Flour' };
  const refused = async (args, ...limits) => {
    const { no } = await x.call('task_update', { ref: x.ref, ...args });
    assert.ok(no, `refused: ${JSON.stringify(args)}`);
    for (const l of limits) assert.ok(no.includes(l.most), `"${l.most}" is not in: ${no}`);
  };
  await refused({ ...wait, owner_action: 'Pay the invoice' }, LIMITS.needs);
  await refused({ ...wait, our_action: 'Send the form' }, LIMITS.done_except);
  await refused({ ...wait, check_at: '' }, LIMITS.waiting_on);
  await refused({ ...wait, ref: x.asked }, LIMITS.question_settled, LIMITS.needs);
  await refused({ ...review, left_for_owner: 'Send the email' }, LIMITS.needs, LIMITS.action);
  await refused({ ...review, next_step: 'Build it' }, LIMITS.needs, LIMITS.action);
  await refused(review, LIMITS.needs, LIMITS.action);
  await refused({ status: 'needs_you', needs: 'Pick', options: ['Only one'] }, LIMITS.action);
  await refused({ status: 'needs_you', needs: 'Pick', options: ['A', 'B'], grant: 'task' }, LIMITS.action);
});

// A limit the schema itself holds (a number's range, a list's length) reads the same way to an agent:
// refused with no word of it in the description.
test('a limit in a tool\'s schema is in its description', async (t) => {
  const missing = [];
  const walk = (s, at, said = '') => {
    const words = `${s.description || said}`;
    for (const k of ['maxLength', 'maxItems', 'maximum']) {
      if (s[k] != null && s[k] !== Number.MAX_SAFE_INTEGER && !numbers(words).includes(s[k])) missing.push(`${at}: ${k} ${s[k]}`);
    }
    for (const a of s.anyOf || []) walk(a, at, words);
    if (s.items) walk(s.items, at, words);
    for (const [k, v] of Object.entries(s.properties || {})) walk(v, `${at}.${k}`);
  };
  for (const x of [await install(t), await install(t, { staff: true })]) for (const tool of await x.list()) walk(tool.inputSchema, tool.name);
  assert.deepEqual([...new Set(missing)], []);
});

// The form on the task page takes what a call does: a long job an agent set up can still be changed there.
test('a repeating job\'s words have no length limit, by tool or by form', async (t) => {
  const x = await install(t);
  const what = 'Check the oven. '.repeat(12_000).trim();
  const r = await x.call('task_repeat', { ref: x.ref, what, every: 'day', time: '08:00' });
  assert.equal(r.no, '');
  const id = x.db.prepare('SELECT id FROM repeats').get().id;
  const res = await fetch(`${x.base}/t/${x.ref}/repeat/${id}/edit`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: x.base }, body: new URLSearchParams({ what: `${what} Twice.`, every: 'day', time: '09:00' }) });
  assert.equal(res.status, 303, await res.text());
  assert.equal(x.db.prepare('SELECT what FROM repeats WHERE id = ?').get(id).what, `${what} Twice.`);
  assert.doesNotMatch(await (await fetch(`${x.base}/t/${x.ref}`)).text(), /name="what"[^>]*maxlength/);
});

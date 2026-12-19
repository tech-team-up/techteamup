import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import { createFiles, localFetcher, ownFolder } from '../src/files.js';
import { createApp, updateStrip } from '../src/server.js';
import { buildTimeline, inspects, refsIn } from '../src/timeline.js';
import { getTask as getTaskRow } from '../src/db.js';
import { quiet, setup } from './helpers.js';

// A client-report task's card, thread and Files showed six screenshots of
// another task's site build. Looking for a PDF, its agent ran `ls <that build's scratch folder>;
// grep -rl pdf <folder>`, and a database query that printed an old message naming one of them.
// The tool output listed the build's screenshots, and as nothing had recorded those files as the
// build's (most were made by its helpers and never named in a transcript), the first task to name
// them took them as its own. A call that only looks (a listing, a search, a read, a query) now
// attaches nothing; one that makes things still does, and so does the assistant naming a file.

const ts = (n) => 1_800_000_000 + n;
const call = (id, name, args, n) => ({ role: 'assistant', content: '', tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }], timestamp: ts(n) });
const out = (id, name, text, n) => ({ role: 'tool', tool_call_id: id, tool_name: name, content: JSON.stringify({ output: text, exit_code: 0, error: null }), timestamp: ts(n) });

async function world(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ll143-'));
  const shot = async (rel, background) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    await sharp({ create: { width: 40, height: 30, channels: 3, background } }).png().toFile(p);
    return p;
  };
  const hub = [await shot('sitebuild/p8/owner-sc-security-1440.png', '#1d4ed8'), await shot('sitebuild/p8/owner-todo-1440.png', '#15803d'), await shot('sitebuild/p5/final/jobs-390.png', '#b91c1c')];
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-ll143s-')), fetcher: localFetcher({ roots: [root] }), log: quiet });
  return { root, shot, hub, ctx, files };
}

test('what a listing, a search or a database query prints is not attached to the task', () => {
  const looks = [
    ['terminal', { command: 'ls ~/.hermes/tmp/sys56/ | head -50; grep -rl -i "pdf" ~/.hermes/tmp/sys56/ 2>/dev/null | head' }],
    ['terminal', { command: 'grep -n -i -E "report|pdf|monthly" ~/x/ACCEPTANCE.md | head -40; ls ~/x/p0 ~/x/review' }],
    ['terminal', { command: "cd ~ && python3 - <<'EOF'\nimport sqlite3\nc = sqlite3.connect('state.db')\nfor r in c.execute(\"select session_id, content from messages where content like '%LL-143%'\"):\n    print(r)\nEOF" }],
    ['terminal', { command: 'find /srv/storage -name "*.png" -mtime -1 2>&1 | sort | tail -5' }],
    ['terminal', { command: "ssh buildhost 'cd ~/x && ls shots | head; grep -rl foo .'" }],
    ['terminal', { command: 'for f in $(ls *.png); do echo $f; done' }],
    ['Bash', { command: 'ls -la /tmp/shots' }],
    ['exec_command', { command: ['bash', '-lc', 'rg --files | grep png'] }],
    ['search_files', { pattern: '*.png' }],
    ['mcp__fs__read_file', { path: '/x/STATUS.md' }],
    ['Glob', { pattern: '**/*.png' }],
    ['execute_code', { code: 'import sqlite3\nprint(db.execute("select path from files").fetchall())' }],
    ['tool_call', { calls: [{ name: 'search_files', arguments: { pattern: '*.png' } }] }],
  ];
  for (const [tool, args] of looks) {
    const [c] = buildTimeline([{ role: 'user', content: 'go' }, call('c1', tool, args, 1), out('c1', tool, '/home/max/.hermes/tmp/b/shot-1440.png', 2)]).filter((i) => i.kind === 'step');
    assert.equal(c.files.length, 1);
    assert.ok(c.files[0].looked, `${tool} ${JSON.stringify(args).slice(0, 60)} only looked`);
  }
  // Anything that runs something else may have made what it prints: it still counts.
  for (const [tool, args] of [
    ['terminal', { command: 'node shots.mjs && ls _verify/shots' }],
    ['terminal', { command: 'cd ~/x && node _verify/shot.mjs 2>&1 | tail -3' }],
    ['terminal', { command: "ssh buildhost 'cd x && node shots.mjs; ls shots'" }],
    ['terminal', { command: 'convert a.png b.png && ls -la b.png' }],
    ['image_generate', { prompt: 'a cat' }],
    ['browser_exec', { code: 'capture_screenshot()' }],
    ['execute_code', { code: 'page.screenshot(path="/tmp/a.png")\nprint("/tmp/a.png")' }],
  ]) {
    assert.equal(inspects(tool, args), false, `${tool} ${JSON.stringify(args).slice(0, 60)} may make files`);
    const [c] = buildTimeline([{ role: 'user', content: 'go' }, call('c1', tool, args, 1), out('c1', tool, 'Saved /home/max/.hermes/tmp/b/shot-1440.png', 2)]).filter((i) => i.kind === 'step');
    assert.equal(c.files.length, 1, `${tool} still shows the picture it printed`);
    assert.ok(!c.files[0].looked);
  }
});

test("a task's card, step previews and Files leave out pictures a listing printed, and keep the ones it made or named", async (t) => {
  const { shot, hub, ctx, files } = await world(t);
  const other = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Site care build', brief: 'b', start: false });
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'November work summary', brief: 'b', start: false });
  const taskRow = getTaskRow(ctx.db, task.ref);
  const made = await shot('report/summary-page-1.png', '#7c3aed');
  const named = await shot('report/cover.png', '#ea580c');
  // Another task's file, first seen there, that a script in this task happened to print.
  const theirs = await shot('sitebuild/p1/preview/home-table-desktop.png', '#0f766e');
  files.forPath(theirs, getTaskRow(ctx.db, other.ref).id);
  const folder = path.dirname(path.dirname(hub[0]));
  const messages = [
    { role: 'user', content: 'Send the November work summary to Priya', timestamp: ts(0) },
    call('c1', 'terminal', { command: `ls ${folder}/ | head -50; grep -rl -i "pdf" ${folder}/ 2>/dev/null | head` }, 1),
    out('c1', 'terminal', `ACCEPTANCE.md\np1\np5\np8\n${hub.join('\n')}`, 2),
    call('c2', 'terminal', { command: `cd ~ && python3 - <<'EOF'\nimport sqlite3\nfor r in c.execute("select role, content from messages where content like '%LL-143%'"):\n    print(r)\nEOF` }, 3),
    out('c2', 'terminal', `local-6204 user 2026-12-01 10:56:40 ${hub[2]}`, 4),
    call('c3', 'terminal', { command: 'node render-report.mjs' }, 5),
    out('c3', 'terminal', `Rendered ${made}\nAlso copied ${theirs}`, 6),
    { role: 'assistant', content: `The summary is ready. Cover:\nMEDIA:${named}`, timestamp: ts(7) },
  ];
  // The card.
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files }, taskRow, messages);
  const strip = JSON.parse(getTaskRow(ctx.db, task.ref).recent_files || '[]').map((id) => files.row(id).name);
  assert.deepEqual(strip.sort(), ['cover.png', 'summary-page-1.png'], 'only what this task made or showed is on its card');

  // Files.
  ctx.adapter.messagesBySession[taskRow.session_id] = messages;
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${server.address().port}/t/${task.ref}`;
  // The thread (step previews and messages) and Files.
  for (const [where, url] of [['the thread', base], ['Files', `${base}/files`]]) {
    const page = await (await fetch(url)).text();
    const listed = [...page.matchAll(/\/files\/([a-z0-9]{12,32})\/thumb/g)].map((m) => files.row(m[1])?.name);
    for (const p of [...hub, theirs]) assert.ok(!listed.includes(path.basename(p)), `${path.basename(p)} is not in ${where}`);
    assert.deepEqual([...new Set(listed)].sort(), ['cover.png', 'summary-page-1.png'], `${where} keeps what this task made and named`);
  }
});

test('the assistant naming a picture a listing found still shows it', async (t) => {
  const { hub, ctx, files } = await world(t);
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Pick a screenshot', brief: 'b', start: false });
  const taskRow = getTaskRow(ctx.db, task.ref);
  const messages = [
    call('c1', 'terminal', { command: `ls ${path.dirname(hub[0])}/*.png` }, 1),
    out('c1', 'terminal', hub.slice(0, 2).join('\n'), 2),
    { role: 'assistant', content: `This is the one to send: ${hub[1]}`, timestamp: ts(3) },
  ];
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files }, taskRow, messages);
  const strip = JSON.parse(getTaskRow(ctx.db, task.ref).recent_files || '[]').map((id) => files.row(id).name);
  assert.deepEqual(strip, ['owner-todo-1440.png']);
});

test("a listing of the task's own folder (named after its ref) still shows what it lists", async (t) => {
  assert.equal(ownFolder('/home/max/.hermes/tmp/sys42/p1/shot.png', 'SYS-42'), true);
  assert.equal(ownFolder('/home/max/.hermes/tmp/hc-203/shot.png', 'HC-203'), true);
  assert.equal(ownFolder('/home/max/.hermes/tmp/sys56/p8/shot.png', 'LL-143'), false);
  assert.equal(ownFolder('/home/max/.hermes/tmp/ab420/shot.png', 'AB-42'), false);
  assert.equal(ownFolder('/home/max/.hermes/tmp/x/sys42.png', 'SYS-42'), false, 'the folder, not the file name');
  const { shot, hub, ctx, files } = await world(t);
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Notetaker', brief: 'b', start: false });
  const taskRow = getTaskRow(ctx.db, task.ref);
  const mine = await shot(`${task.ref.toLowerCase().replace('-', '')}/p1/joined-call-1440.png`, '#9333ea');
  const messages = [
    call('c1', 'terminal', { command: `ls -t ${path.dirname(mine)}/*.png ${path.dirname(hub[0])}/*.png | head` }, 1),
    out('c1', 'terminal', [mine, hub[0]].join('\n'), 2),
  ];
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files }, taskRow, messages);
  const strip = JSON.parse(getTaskRow(ctx.db, task.ref).recent_files || '[]').map((id) => files.row(id).name);
  assert.deepEqual(strip, ['joined-call-1440.png']);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM files WHERE path = ?').get(hub[0]).n, 0, 'a listing never records another folder\'s file as this task\'s');
});

test("a helper's brief naming another task's picture does not put it on the card", async (t) => {
  const { shot, hub, ctx, files } = await world(t);
  const other = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Site care build', brief: 'b', start: false });
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'November work summary', brief: 'b', start: false });
  const taskRow = getTaskRow(ctx.db, task.ref);
  files.forPath(hub[0], getTaskRow(ctx.db, other.ref).id);
  const mine = await shot('report/draft.png', '#a16207');
  files.forPath(mine, taskRow.id);
  // The agent hands a fix to a helper, quoting the other task's screenshot and one of its own.
  const helper = [
    { role: 'user', content: `Fix the card: ${hub[0]} showed on it. Our own draft is ${mine}`, timestamp: ts(1) },
    { role: 'assistant', content: 'Fixed.', timestamp: ts(2) },
  ];
  const workers = { list: () => [{ kind: 'hermes_subagent' }], source: async () => ({ msgs: helper }) };
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files, workers }, taskRow, []);
  const strip = JSON.parse(getTaskRow(ctx.db, task.ref).recent_files || '[]').map((id) => files.row(id).name);
  assert.deepEqual(strip, ['draft.png']);
});


// After that fix, the same task's Files still held two clients'
// November report PDFs (made by helpers it started, in those clients' own task folders, for
// those tasks' approval cards), another task's report a honcho_search printed, another task's
// Sheet, and the same Drive PDF three times (".../view", ".../view?usp=drivesdk" and
// ".../view\nSaved" from output printed JSON-escaped). Every tool that only reads now looks; a
// helper's file made for another task is that task's; a Google file is one file however linked.
// And a task's own pictures must survive being listed later: a file its own calls wrote, or one in a
// folder it made, counts even when only a listing or a look names it.

async function world2(t, { under = '' } = {}) {
  const root = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-pics-x9')), under); // never reads as a task's folder (see refsIn)
  fs.mkdirSync(root, { recursive: true });
  const shot = async (rel, background) => {
    const p = path.join(root, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    await sharp({ create: { width: 40, height: 30, channels: 3, background } }).png().toFile(p);
    return p;
  };
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const files = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-pics-s-')), fetcher: localFetcher({ roots: [root] }), log: quiet });
  return { root, shot, ctx, files };
}
const strip = (ctx, files, ref) => JSON.parse(getTaskRow(ctx.db, ref).recent_files || '[]').map((id) => files.row(id).name);

test('every tool that only reads attaches nothing it prints', () => {
  assert.deepEqual(refsIn('/home/max/.hermes/tmp/ll144/gup.py /tmp/ttu-ll143-fix/a /x/tmp/hc-203/b'), ['LL-144', 'LL-143', 'HC-203']);
  assert.deepEqual(refsIn('/tmp/tmpab12cd/x /tmp/ttu-pics-x9Ab3x9q/a /srv/storage/xy277-shops/x'), [], 'not inside a random name, and only a folder in a tmp folder');
  const looks = [
    ['honcho_search', { query: 'monthly report PDF' }],
    ['mcp__honcho__honcho_reasoning', { query: 'x' }],
    ['honcho_conclude', { list: true }],
    ['web_search', { query: 'x' }],
    ['web_extract', { urls: ['https://example.com'] }],
    ['vision_analyze', { image_url: '/x/a.png', question: 'what is this' }],
    ['mcp__techteamup__task_get', { ref: 'HC-277' }],
    ['tool_call', { calls: [{ name: 'mcp__techteamup__task_list', arguments: { q: 'report' } }, { name: 'mcp__techteamup__strategy_get', arguments: { brand: 'HC' } }] }],
    ['skill_view', { name: 'x' }],
    ['mcp__ahrefs__site_explorer_organic_keywords_list', { target: 'x' }],
    ['chat_history_lookup', { query: 'x' }],
    ['terminal', { command: 'for u in https://a.com/contact/ https://b.com/; do curl -s $u | grep -o "src=[^ ]*png"; done' }],
    ['terminal', { command: "ssh site@1.2.3.4 'cd ~/files; wp option get bricks_theme_styles --format=json | head -c 4000; wp post list --post_type=attachment --fields=ID,guid'" }],
    ['terminal', { command: 'wget -qO- https://a.com | grep png' }],
  ];
  for (const [tool, args] of looks) assert.equal(inspects(tool, args), true, `${tool} ${JSON.stringify(args).slice(0, 70)} only reads`);
  for (const [tool, args] of [
    ['tool_call', { calls: [{ name: 'mcp__techteamup__task_get', arguments: { ref: 'X-1' } }, { name: 'image_generate', arguments: { prompt: 'a cat' } }] }],
    ['terminal', { command: 'curl -sSo /tmp/logo.png https://a.com/logo.png && ls -la /tmp/logo.png' }],
    ['terminal', { command: 'curl -s -X POST -F file=@a.pdf https://upload.example/api' }],
    ['terminal', { command: "ssh site 'wp eval \"echo 1;\"'" }],
    ['mcp__techteamup__task_update', { ref: 'X-1', summary: 's' }],
    ['process_manage', { action: 'log', session_id: 'x' }],
  ]) assert.equal(inspects(tool, args), false, `${tool} ${JSON.stringify(args).slice(0, 70)} may make or send things`);
  // What a read-only tool printed is marked looked, in a step and in a batch.
  const [c] = buildTimeline([{ role: 'user', content: 'go' }, call('c1', 'honcho_search', { query: 'pdf' }, 1), out('c1', 'honcho_search', `Saved https://drive.google.com/file/d/${'1' + 'E'.repeat(32)}/view and /home/max/.hermes/tmp/hc277/x.png`, 2)]).filter((i) => i.kind === 'step');
  assert.ok(c.files.length === 2 && c.files.every((f) => f.looked));
});

test("Files leave out what a helper made for another task, other tasks' files a read printed, and show a Drive file once", async (t) => {
  const { ctx, files } = await world2(t);
  const jordan = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: "Jordan's November report", brief: 'b', start: false });
  const chris = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: "Chris's November report", brief: 'b', start: false });
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'November work summary', brief: 'b', start: false });
  const taskRow = getTaskRow(ctx.db, task.ref);
  const dir = (ref) => `/home/max/.hermes/tmp/${ref.toLowerCase().replace('-', '')}`;
  const drive = (id, q = '') => `https://drive.google.com/file/d/${id}/view${q}`;
  const fakeId = (c) => '1' + c.repeat(32);
  const SUMMARY = fakeId('G');
  const JORDAN_PDF = fakeId('H');
  const CHRIS_PDF = fakeId('J');
  const OLD_PDF = fakeId('E');
  const SHEET = '1KKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKKK';
  const messages = [
    { role: 'user', content: 'Send the November work summary to Priya', timestamp: ts(0) },
    call('c1', 'honcho_search', { query: 'monthly report PDF' }, 1),
    out('c1', 'honcho_search', `Niche products report: ${drive(OLD_PDF)}`, 2),
    call('c2', 'terminal', { command: `cd ${dir(task.ref)} && python3 gup.py` }, 3),
    out('c2', 'terminal', `{"link": "${drive(SUMMARY)}"}`, 4),
    // The task's own approval card read back, its output JSON-escaped.
    call('c3', 'mcp__techteamup__task_update', { ref: task.ref, status: 'needs_you', context: `PDF: ${drive(SUMMARY)}` }, 5),
    { role: 'tool', tool_call_id: 'c3', tool_name: 'mcp__techteamup__task_update', content: JSON.stringify({ result: `{"context": "PDF to review: ${drive(SUMMARY)}\\nSaved in Clients", "url": "${drive(SUMMARY, '?usp=drivesdk')}"}` }), timestamp: ts(6) },
  ];
  // Helpers the task started: one built Jordan's report in Jordan's task's folder, one Chris's and put it
  // on Chris's task's card; each reported its link back.
  const jordanHelper = [
    { role: 'user', content: `Build Jordan's November PDF. Template: ${dir(task.ref)}/report-hc.json`, timestamp: ts(10) },
    call('h1', 'terminal', { command: `cd ${dir(jordan.ref)}; python3 -c "import json; print(json.load(open('facts.json'))['sheet'])"` }, 11),
    out('h1', 'terminal', `https://docs.google.com/spreadsheets/d/${SHEET}/edit`, 12),
    call('h2', 'terminal', { command: `cd ${dir(jordan.ref)} && python3 gup.py` }, 13),
    out('h2', 'terminal', `{"link": "${drive(JORDAN_PDF)}"}`, 14),
    { role: 'assistant', content: `Jordan's PDF is built: ${drive(JORDAN_PDF, '?usp=drivesdk')}. ${jordan.ref} is on Needs you.`, timestamp: ts(15) },
  ];
  const chrisHelper = [
    { role: 'user', content: "Build Chris's November PDF.", timestamp: ts(20) },
    call('b1', 'terminal', { command: 'python3 ~/bin/upload.py chris.pdf' }, 21),
    out('b1', 'terminal', `{"link": "${drive(CHRIS_PDF)}"}`, 22),
    call('b2', 'tool_call', { calls: [{ name: 'mcp__techteamup__task_update', arguments: { ref: chris.ref, status: 'needs_you', context: `PDF: ${drive(CHRIS_PDF)}` } }] }, 23),
    out('b2', 'mcp__techteamup__task_update', `{"ref": "${chris.ref}", "context": "PDF: ${drive(CHRIS_PDF)}"}`, 24),
    { role: 'assistant', content: `Chris's PDF: ${drive(CHRIS_PDF)}`, timestamp: ts(25) },
  ];
  const helpers = [jordanHelper, chrisHelper];
  const workers = { list: () => helpers.map((m, i) => ({ kind: 'hermes_subagent', i })), source: async (w) => ({ msgs: helpers[w.i] }) };
  ctx.adapter.messagesBySession[taskRow.session_id] = messages;
  const app = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, files, workers, mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const page = await (await fetch(`http://127.0.0.1:${server.address().port}/t/${task.ref}/files`)).text();
  const ids = (id) => page.split(id).length - 1;
  for (const [name, id] of [["Jordan's report (made in Jordan's task's folder)", JORDAN_PDF], ["Chris's report (put on Chris's task's card)", CHRIS_PDF], ['the report a memory search printed', OLD_PDF], ["Jordan's Sheet (read in Jordan's task's folder)", SHEET]]) assert.equal(ids(id), 0, `${name} is not in Files`);
  assert.equal((page.match(new RegExp(`href="https://drive\\.google\\.com/file/d/${SUMMARY}[^"]*"`, 'g')) || []).length, 1, 'the Harbour Coffee report shows once');
  assert.ok(!new RegExp(`${SUMMARY}/view\\\\`).test(page), 'no link carries the escaped newline');
  // Only the task's own two files are listed: no empty card for a file left out.
  assert.equal((page.slice(page.indexOf('files-page')).match(/class="fcard[ "]/g) || []).length, 1, 'one file card: no empty card for a file left out');
});

test("a task's own pictures stay when its agent only listed or looked at them afterwards", async (t) => {
  const { root, shot, ctx, files } = await world2(t);
  const other = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Affiliate sign-ups', brief: 'b', start: false });
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Affiliate screenshots', brief: 'b', start: false });
  const taskRow = getTaskRow(ctx.db, task.ref);
  // A script that saves screenshots without printing their paths, into a folder the task made.
  const run = path.join(root, 'affiliates', 'run');
  const a = await shot('affiliates/run/s001.png', '#1d4ed8');
  const b = await shot('affiliates/run/sc1.png', '#15803d');
  // A file written to a named target (--out), never printed, then listed.
  const report = await shot('reports/cover.png', '#b91c1c');
  // Another task's screenshot in a folder this task never made, listed beside them.
  const theirs = await shot('elsewhere/old/ps3.png', '#0f766e');
  files.forPath(theirs, getTaskRow(ctx.db, other.ref).id);
  const loose = await shot('elsewhere/old/ps4.png', '#a16207');
  const messages = [
    { role: 'user', content: 'Screenshot the affiliate dashboards', timestamp: ts(0) },
    call('c1', 'terminal', { command: `mkdir -p ${run} && node shoot.mjs ${run} 2>&1 | tail -1` }, 1),
    out('c1', 'terminal', 'done: 2 pages', 2),
    call('c2', 'terminal', { command: `node render.mjs --out ${report} >/dev/null` }, 3),
    out('c2', 'terminal', '', 4),
    call('c3', 'terminal', { command: `ls -la ${run}/* ${report} ${path.dirname(theirs)}/*` }, 5),
    out('c3', 'terminal', [a, b, report, theirs, loose].join('\n'), 6),
  ];
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files }, taskRow, messages);
  assert.deepEqual(strip(ctx, files, task.ref).sort(), ['cover.png', 's001.png', 'sc1.png'], 'what the task made is on its card; what it only listed elsewhere is not');

  // Made by a helper, listed by the task's own session.
  const t2 = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Design QA', brief: 'b', start: false });
  const t2Row = getTaskRow(ctx.db, t2.ref);
  const qa = path.join(root, 'design-qa');
  const q1 = await shot('design-qa/home_d_00.png', '#9333ea');
  const helper = [
    { role: 'user', content: 'Take the design QA screenshots', timestamp: ts(10) },
    call('h1', 'terminal', { command: `mkdir -p ${qa}; python3 shots.py ${qa} https://example.com` }, 11),
    out('h1', 'terminal', 'saved 1', 12),
  ];
  const workers = { list: () => [{ kind: 'hermes_subagent' }], source: async () => ({ msgs: helper }) };
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files, workers }, t2Row, [
    call('c1', 'vision_analyze', { image_url: q1, question: 'QA this screen' }, 13),
    out('c1', 'vision_analyze', 'The header is aligned.', 14),
    call('c2', 'vision_analyze', { image_url: theirs, question: 'what is this' }, 15),
    out('c2', 'vision_analyze', 'A dashboard.', 16),
  ]);
  assert.deepEqual(strip(ctx, files, t2.ref), ['home_d_00.png'], "a picture its helper made and it looked at is its own; another task's it looked at is not");

  // Made in code (a folder made with os.makedirs, a screenshot copied in), then looked at; and a
  // copy into an archive folder, listed (a review section's screenshots).
  const t3 = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Review section', brief: 'b', start: false });
  const t3Row = getTaskRow(ctx.db, t3.ref);
  const ev = path.join(root, 'events-sites', 'evidence-111');
  const r1 = await shot('events-sites/evidence-111/review-reply-1440.png', '#be185d');
  const arch = await shot('archive/proof/joined-1440.png', '#0369a1');
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files }, t3Row, [
    call('c1', 'browser_exec', { code: `import shutil, os\nos.makedirs('${ev}', exist_ok=True)\nfor w in (1440, 390):\n    p = capture_screenshot(); d = f'${ev}/review-reply-{w}.png'; shutil.copy(p, d)` }, 1),
    out('c1', 'browser_exec', 'ok', 2),
    call('c2', 'vision_analyze', { image_url: r1, question: 'Is the reply nested?' }, 3),
    out('c2', 'vision_analyze', 'Yes.', 4),
    call('c3', 'terminal', { command: `cp /home/max/.hermes/cache/scratch/joined-1440.png ${path.dirname(arch)}/` }, 5),
    out('c3', 'terminal', '', 6),
    call('c4', 'terminal', { command: `ls ${path.dirname(arch)}/*.png` }, 7),
    out('c4', 'terminal', arch, 8),
  ]);
  assert.deepEqual(strip(ctx, files, t3.ref).sort(), ['joined-1440.png', 'review-reply-1440.png']);

  // A crop saved by code the rule can't read (c.save(run + '/f-toast2.png')) in a folder the task
  // ran its QA script on, then looked at with vision_analyze (an app-store QA): its own. A
  // picture in that folder it only listed is not shown on that evidence alone.
  const t4 = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'App store QA', brief: 'b', start: false });
  const t4Row = getTaskRow(ctx.db, t4.ref);
  const runDir = path.join(root, 'app-build', 'runs', 'app-b5');
  const toast = await shot('app-build/runs/app-b5/f-toast2.png', '#4d7c0f');
  const listed = await shot('app-build/runs/app-b5/s-01.png', '#b45309');
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files }, t4Row, [
    call('c1', 'terminal', { command: `bash qa_session.sh app-5.ipa ${runDir} > ${runDir}.log 2>&1` }, 1),
    out('c1', 'terminal', '', 2),
    call('c2', 'execute_code', { code: "c = im.crop(box)\nc.save(run + '/f-toast2.png')" }, 3),
    out('c2', 'execute_code', '12.5', 4),
    call('c3', 'vision_analyze', { image_url: toast, question: 'Is there a toast?' }, 5),
    out('c3', 'vision_analyze', 'Yes, at the top.', 6),
    call('c4', 'terminal', { command: `ls ${runDir}/*.png` }, 7),
    out('c4', 'terminal', listed, 8),
  ]);
  assert.deepEqual(strip(ctx, files, t4.ref), ['f-toast2.png']);
});

test("a task's own pictures stay when a random folder name above them reads like a task's ref", async (t) => {
  // A scratch folder made with a random name (a name like ttu-testrun.ab1234, Python's tmpxy_ab123)
  // can hold a word shaped like a ref (AB-1234) that is no task at all. A task listing the pictures it
  // made there lost them from its card, as though they were that 'task's': only a task that exists
  // owns a folder.
  const { root, shot, ctx } = await world2(t, { under: 'tmp/ttu-testrun.ab1234' });
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Affiliate screenshots', brief: 'b', start: false });
  const other = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Client report', brief: 'b', start: false });
  const taskRow = getTaskRow(ctx.db, task.ref);
  const run = path.join(root, 'affiliates', 'run');
  await shot('affiliates/run/s001.png', '#1d4ed8');
  await shot('affiliates/run/sc1.png', '#15803d');
  // What it made in a real task's scratch folder (the other task's) is that task's, listed or not.
  const theirsDir = path.join(path.dirname(path.dirname(root)), 'tmp', other.ref.toLowerCase().replace('-', ''), 'out');
  fs.mkdirSync(theirsDir, { recursive: true });
  const theirs = path.join(theirsDir, 'p01.png');
  await sharp({ create: { width: 40, height: 30, channels: 3, background: '#0f766e' } }).png().toFile(theirs);
  const f2 = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-pics-s-')), fetcher: localFetcher({ roots: [path.dirname(path.dirname(root))] }), log: quiet });
  const messages = [
    { role: 'user', content: 'Screenshot the affiliate dashboards', timestamp: ts(0) },
    call('c1', 'terminal', { command: `mkdir -p ${run} ${theirsDir} && node shoot.mjs ${run} ${theirsDir} 2>&1 | tail -1` }, 1),
    out('c1', 'terminal', 'done: 3 pages', 2),
    call('c2', 'terminal', { command: `ls -la ${run}/* ${theirsDir}/*` }, 3),
    out('c2', 'terminal', [path.join(run, 's001.png'), path.join(run, 'sc1.png'), theirs].join('\n'), 4),
  ];
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files: f2 }, taskRow, messages);
  assert.deepEqual(strip(ctx, f2, task.ref).sort(), ['s001.png', 'sc1.png'], "its own pictures under the random name stay; the other task's folder stays that task's");
});

test("a file in another task's scratch folder that a tool printed is that task's, and is never taken", async (t) => {
  const { ctx } = await world2(t);
  const owner = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Client report', brief: 'b', start: false });
  const task = await ctx.tasks.create({ brand: 'SYS', project: 'Platform', title: 'Pictures audit', brief: 'b', start: false });
  const taskRow = getTaskRow(ctx.db, task.ref);
  // localFetcher only serves its roots: put the other task's scratch folder under one.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-pics-x9'));
  const folder = path.join(root, 'tmp', owner.ref.toLowerCase().replace('-', ''), 'out');
  fs.mkdirSync(folder, { recursive: true });
  const page = path.join(folder, 'p01.png');
  await sharp({ create: { width: 40, height: 30, channels: 3, background: '#1d4ed8' } }).png().toFile(page);
  const f2 = createFiles({ db: ctx.db, dir: fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-pics-s-')), fetcher: localFetcher({ roots: [root] }), log: quiet });
  // An audit script (not only looking) printed the other task's report page render.
  const messages = [
    call('c1', 'terminal', { command: 'node .audit/run.mjs; cat .audit/diff.json' }, 1),
    out('c1', 'terminal', `{"ref": "${owner.ref}", "now": ["${page}"]}`, 2),
  ];
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files: f2 }, taskRow, messages);
  assert.deepEqual(JSON.parse(getTaskRow(ctx.db, task.ref).recent_files || '[]'), [], 'not on the card');
  assert.equal(ctx.db.prepare('SELECT task_id FROM files WHERE path = ?').get(page)?.task_id ?? null, null, 'never recorded as this task\'s');
  // The assistant naming it on purpose still shows it.
  await updateStrip({ db: ctx.db, adapter: ctx.adapter, files: f2 }, taskRow, [...messages, { role: 'assistant', content: `This is the page: ${page}`, timestamp: ts(3) }]);
  assert.equal(JSON.parse(getTaskRow(ctx.db, task.ref).recent_files || '[]').length, 1);
  assert.equal(ctx.db.prepare('SELECT task_id FROM files WHERE path = ?').get(page)?.task_id ?? null, null, 'still not this task\'s');
});

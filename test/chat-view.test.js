// A project's or workspace's chat as a place to work from: its tasks' cards show in the conversation
// and are answered there by the same route as in Tasks, answered cards and finished work stay in it,
// the Chats list holds every chat with what needs the owner and a dot when something came back, and
// words typed in a chat never answer a card (chatcards.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { projectSet } from '../src/projects.js';
import { chatInstructions, workspaceChatInstructions } from '../src/tasks.js';
import { inAppChatVia } from '../src/chatcards.js';
import { quiet, setup, until } from './helpers.js';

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
const html = async (base, path) => (await fetch(`${base}${path}`)).text();
const chatRef = (db) => db.prepare("SELECT t.ref FROM tasks t JOIN task_projects tp ON tp.task_id = t.id JOIN projects p ON p.id = tp.project_id WHERE t.status = 'chat' AND p.slug = 'spring-shoot'").get().ref;
const thread = (page) => page.slice(page.indexOf('data-part="thread"'), page.indexOf('data-part="live"'));

// A project with three tasks: one asking a question, one ready for review, one finished.
async function project(ctx) {
  const { db, tasks } = ctx;
  projectSet(db, { name: 'Spring Shoot', brand: 'HC', ongoing: true });
  await tasks.create({ brand: 'HC', project: 'Spring Shoot', title: 'Draft the proposal', brief: 'b', start: false });
  await tasks.create({ brand: 'HC', project: 'Spring Shoot', title: 'Check kit availability', brief: 'b', start: false });
  await tasks.create({ brand: 'HC', project: 'Spring Shoot', title: 'Book the studio', brief: 'b', start: false });
  await tasks.create({ brand: 'SC', title: 'Somebody else entirely', brief: 'b', start: false });
  // The chat exists from its first opening, and shows what happens in its work from then on.
  await html(ctx.base, '/projects/spring-shoot');
  tasks.update('HC-1', { status: 'needs_you', needs: 'Which day for the shoot?', options: ['Monday', 'Tuesday'] });
  tasks.update('HC-2', { status: 'review', result: 'Kit is free all week', purpose: 'Know the kit is there' });
  tasks.update('HC-3', { status: 'review', result: 'Studio booked', purpose: 'p', summary: 'Studio booked for the 4th' });
  tasks.approve('HC-3');
  tasks.update('SC-1', { status: 'needs_you', needs: 'Not this chat' });
}

test("a project's chat shows its open cards at the foot, answerable by the task's own route, and its finished work", async (t) => {
  const ctx = await serve(t);
  await project(ctx);
  const page = await html(ctx.base, '/projects/spring-shoot');
  const th = thread(page);
  // The question's card, with its own answers posting to its own task, never to the chat.
  assert.match(th, /<li class="t-chat-card" data-card-of="HC-1">/);
  assert.match(th, /<form class="answer" method="post" action="\/t\/HC-1\/message" data-ref="HC-1"><input type="hidden" name="tap" value="1"><button[^>]*value="Monday">Monday<\/button>/);
  // Work to review, with Approve on its own task.
  assert.match(th, /<li class="t-chat-card" data-card-of="HC-2">.*action="\/t\/HC-2\/approve" data-ref="HC-2"/s);
  // Finished work comes back as one line with its link.
  assert.match(th, /<li class="t-sys t-chat-done">.*<a class="chat-task" href="\/t\/HC-3" data-task="HC-3">Book the studio<\/a> is done/s);
  assert.match(th, /Studio booked for the 4th/);
  // Another workspace's task is not this chat's.
  assert.doesNotMatch(th, /SC-1|Not this chat/);
  // Open cards stay at the foot: after the finished line, questions before work to review.
  assert.ok(th.indexOf('t-chat-done') < th.indexOf('data-card-of="HC-1"'));
  assert.ok(th.indexOf('data-card-of="HC-1"') < th.indexOf('data-card-of="HC-2"'));
  // The task beside the chat: the chat sits in a split with room for it on a computer.
  assert.match(page, /<div class="chat-split"><div class="task[^"]*chatview[^"]*" data-task-root data-ref="CHAT-\d+">/);
  assert.match(page, /<section class="beside" id="beside" aria-label="Task beside the chat" hidden><\/section><\/div>/);
});

test('a card answered in the chat answers its task (same checks) and stays in the conversation with how it ended', async (t) => {
  const ctx = await serve(t);
  await project(ctx);
  const chat = getTask(ctx.db, chatRef(ctx.db));
  // A tap on an answer the card no longer offers is refused, as in Tasks.
  const stale = await fetch(`${ctx.base}/t/HC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'Friday', tap: 1 }) });
  assert.equal(stale.status, 409);
  assert.equal(getTask(ctx.db, 'HC-1').status, 'needs_you');
  const r = await fetch(`${ctx.base}/t/HC-1/message`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify({ text: 'Tuesday', tap: 1 }) });
  assert.equal(r.status, 200);
  // The task has the answer; the chat itself got nothing.
  await until(() => getTask(ctx.db, 'HC-1').status === 'working');
  assert.equal(ctx.db.prepare('SELECT answer FROM decisions WHERE task_id = ? ORDER BY id DESC').get(getTask(ctx.db, 'HC-1').id).answer, 'Tuesday');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM task_runs WHERE task_id = ?').get(chat.id).n, 0);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) n FROM queued WHERE task_id = ?').get(chat.id).n, 0);
  const th = thread(await html(ctx.base, '/projects/spring-shoot'));
  assert.doesNotMatch(th, /data-card-of="HC-1"/);
  assert.match(th, /<li class="t-sys t-past t-past-card t-chat-past"><details><summary><span class="past-head"><span class="past-what"><a class="chat-task" href="\/t\/HC-1" data-task="HC-1">Draft the proposal<\/a>/);
  assert.match(th, /Which day for the shoot\?.*Answer: Tuesday.*Answers offered: Monday · Tuesday/s);
});

test("routine runs show in a chat only while they need the owner, never as finished lines", async (t) => {
  const ctx = await serve(t);
  await project(ctx);
  ctx.db.prepare("UPDATE tasks SET run_key = 'job-1:1' WHERE ref = 'HC-3'").run();
  assert.doesNotMatch(thread(await html(ctx.base, '/projects/spring-shoot')), /Book the studio/);
  ctx.db.prepare("UPDATE tasks SET run_key = 'job-1:2' WHERE ref = 'HC-1'").run();
  assert.match(thread(await html(ctx.base, '/projects/spring-shoot')), /data-card-of="HC-1"/);
});

test("a workspace's chat shows that workspace's cards; the Group chat shows none", async (t) => {
  const ctx = await serve(t);
  await project(ctx);
  const sc = ctx.db.prepare("SELECT tg.slug FROM brands b JOIN tags tg ON tg.brand_id = b.id AND tg.kind = 'brand' WHERE b.key = 'SC'").get().slug;
  const th = thread(await html(ctx.base, `/w/${sc}/chat`));
  assert.match(th, /data-card-of="SC-1"/);
  assert.doesNotMatch(th, /HC-1/);
  assert.doesNotMatch(thread(await html(ctx.base, '/w/group/chat')), /t-chat-card/);
});

test('the Chats list: the Group, each workspace and its used chats, with what needs the owner and a dot when something came back', async (t) => {
  const ctx = await serve(t);
  await project(ctx);
  const side = await html(ctx.base, '/');
  assert.match(side, /<a href="\/chats" class="nav-item">.*<span class="nav-label">Chats<\/span><\/a>/s);
  let list = await html(ctx.base, '/chats');
  assert.match(list, /<h1 class="headline">Chats<\/h1>/);
  assert.ok(list.indexOf('href="/chats/group"') < list.indexOf('href="/chats/p/spring-shoot"'), 'the Group comes first');
  // Two of the project's tasks need the owner (a question and a review); the Group counts all three.
  assert.match(list, /href="\/chats\/p\/spring-shoot" data-chat="p\/spring-shoot"><i class="new-dot"[^>]*><\/i><span class="row-body"><span class="row-title">Spring Shoot<\/span><\/span><span class="count c-needs"[^>]*>2<\/span>/);
  assert.match(list, /href="\/chats\/group" data-chat="group">.*?<span class="count c-needs"[^>]*>3<\/span>/s);
  // Opening the chat from the list keeps the list beside it and clears its dot.
  const open = await html(ctx.base, '/chats/p/spring-shoot');
  assert.match(open, /class="row chat-row chat-sub sel" href="\/chats\/p\/spring-shoot"/);
  assert.match(open, new RegExp(`data-task-root data-ref="${chatRef(ctx.db)}"`));
  list = await html(ctx.base, '/chats');
  assert.doesNotMatch(list, /data-chat="p\/spring-shoot"><i class="new-dot"/);
  // Something new comes back: the dot is there again.
  await new Promise((r) => setTimeout(r, 5));
  ctx.tasks.update('HC-1', { status: 'needs_you', needs: 'And the time?' });
  assert.match(await html(ctx.base, '/chats'), /data-chat="p\/spring-shoot"><i class="new-dot"/);
  assert.equal((await fetch(`${ctx.base}/chats/p/nope`)).status, 404);
  // The list refreshes live like any other.
  const live = await (await fetch(`${ctx.base}/live-list?path=${encodeURIComponent('/chats/p/spring-shoot')}`)).json();
  assert.match(live.list, /chat-row chat-sub sel/);
});

test("words from one of the app's own chats never answer a card; other chats still pass words on", async (t) => {
  const ctx = await serve(t);
  await project(ctx);
  const refused = await callTool(ctx.base, 'task_message', { ref: 'HC-1', text: 'yes, Monday', via: 'Spring Shoot chat' });
  assert.equal(refused.isError, true);
  assert.match(refused.data, /Not passed on: HC-1 \("Draft the proposal"\) is waiting on .*'s answer.*Nothing was changed/);
  assert.equal(getTask(ctx.db, 'HC-1').status, 'needs_you');
  assert.equal((await callTool(ctx.base, 'task_message', { ref: 'HC-2', text: 'approve it', via: 'Group chat' })).isError, true);
  assert.equal(getTask(ctx.db, 'HC-2').status, 'review');
  // Telegram has no card to tap: its words still go through as before.
  const ok = await callTool(ctx.base, 'task_message', { ref: 'HC-1', text: 'Monday', via: 'Telegram' });
  assert.equal(ok.isError, false);
  // A working task still takes words from a chat.
  ctx.tasks.update('HC-2', { status: 'working', summary: 'Rechecking' });
  assert.equal((await callTool(ctx.base, 'task_message', { ref: 'HC-2', text: 'check Friday too', via: 'Spring Shoot chat' })).isError, false);
  assert.equal(inAppChatVia(ctx.db, 'Big picture chat'), true);
  assert.equal(inAppChatVia(ctx.db, 'Telegram'), false);
  assert.equal(inAppChatVia(ctx.db, 'A random chat'), false);
});

test("a chat's run rules say cards are answered only on the card", () => {
  const p = chatInstructions({ ref: 'CHAT-1', status: 'chat', project: { name: 'Spring Shoot', slug: 'spring-shoot' } }, 'https://x');
  assert.match(p, /Cards are answered only on the card\. This project's questions and work to review show as cards in this chat.*never pass them on with task_message/);
  const w = workspaceChatInstructions({ ref: 'WCHAT-2', status: 'chat' }, 'https://x', { workspace: { name: 'Sample Co', slug: 'sample-co' } });
  assert.match(w, /This workspace's questions and work to review show as cards in this chat/);
  const g = chatInstructions({ ref: 'CHAT-0', status: 'chat', project: null }, 'https://x');
  assert.match(g, /A task's questions and work to review show as cards on their task/);
});

test("a change to a task in a chat's work tells the open chat to refresh", async (t) => {
  const ctx = await serve(t);
  await project(ctx);
  const ac = new AbortController();
  t.after(() => ac.abort());
  const res = await fetch(`${ctx.base}/t/${chatRef(ctx.db)}/live`, { signal: ac.signal });
  const reader = res.body.getReader();
  let got = '';
  const read = (async () => {
    for (;;) {
      const { value, done } = await reader.read().catch(() => ({ done: true }));
      if (done) return;
      got += new TextDecoder().decode(value);
    }
  })();
  await until(() => got.includes('"type":"replay"'));
  ctx.tasks.update('SC-1', { status: 'working', summary: 'elsewhere' });
  await new Promise((r) => setTimeout(r, 500));
  assert.doesNotMatch(got, /"type":"cards"/);
  ctx.tasks.update('HC-1', { status: 'needs_you', needs: 'A new question' });
  await until(() => got.includes('"type":"cards"'));
  ac.abort();
  await read;
});

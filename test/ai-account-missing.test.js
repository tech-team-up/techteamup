import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAsk } from '../src/ask.js';
import { createAiReady, isNoAiAccount } from '../src/aiready.js';
import { createTaskService } from '../src/tasks.js';
import { getTask, importSeed, openDb } from '../src/db.js';
import { addPerson } from '../src/auth.js';
import { addAgent } from '../src/people.js';
import { setupStrip } from '../src/views.js';
import { fakeAgent, quiet, seed, settling, until } from './helpers.js';

// Hermes' own words when the agent has no AI account (a new install's first ask).
const NO_CREDS = "⚠️ I couldn't connect to the AI model service, so this message wasn't processed. Use /login to sign in again, or /model to pick a different model. If it keeps failing, run `hermes doctor` on the host.";

// The accounts page's reader: no account until connect() is called.
function fakeAccounts() {
  const all = { anthropic: [], 'openai-codex': [], 'openai-api': [] };
  return {
    configured: () => true,
    status: async () => all,
    connect: () => all.anthropic.push({ id: 'a1', label: 'claude', kind: 'sign_in' }),
  };
}

function world({ accounts = fakeAccounts() } = {}) {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  const aiReady = createAiReady({ db, accounts, log: quiet });
  const tasks = settling(createTaskService({ db, adapter, telegram: { send: async () => {} }, baseUrl: 'https://app.test', log: quiet, pollMs: 10, aiReady }));
  const ask = createAsk({ db, adapter, baseUrl: 'https://app.test', tasks, log: quiet, pollMs: 5 });
  return { db, adapter, aiReady, tasks, ask, accounts };
}
const runsFor = (adapter, task) => adapter.runs.filter((r) => r.sessionId === task.session_id);

test("No AI account: Hermes' refusal is recognised, a rate limit is not", () => {
  assert.ok(isNoAiAccount(NO_CREDS));
  assert.ok(isNoAiAccount("No Anthropic credentials found. Run 'hermes auth add anthropic' to sign in"));
  assert.ok(!isNoAiAccount('Anthropic rate-limited every one of 3 attempts (HTTP 429)'));
  assert.ok(!isNoAiAccount('run failed', null, ''));
});

test("No AI account: an admin's first ask becomes a task that says to connect one, then starts by itself", async (t) => {
  const { db, adapter, aiReady, tasks, ask, accounts } = world();
  t.after(() => tasks.stop());

  // The intake reaches Hermes, which refuses it for want of an account.
  const id = ask.start('Write our returns policy');
  await until(() => adapter.runs.length === 1);
  adapter.status[adapter.runs[0].id] = { status: 'failed', error: NO_CREDS };
  await until(() => ask.get(id).status !== 'running');

  // Never a red "could not take this": the words are a task, and it says plainly why it waits.
  const got = ask.get(id);
  assert.equal(got.status, 'done');
  assert.ok(got.ref, 'the ask became a task');
  assert.equal(got.error, null);
  const task = getTask(db, got.ref);
  assert.equal(task.status, 'needs_you');
  assert.match(task.needs, /^Connect an AI account first/);
  assert.match(task.context, /https:\/\/app\.test\/admin\/ai-accounts/);
  assert.equal(task.request, 'Write our returns policy');
  assert.match(task.brief, /Write our returns policy/);
  assert.ok(task.ai_wait);
  assert.ok(aiReady.missing());
  assert.equal(runsFor(adapter, task).length, 0, 'no run was sent for a task that cannot run');
  assert.ok(aiReady.prompt(), 'the admin home shows the connect prompt');

  // A second ask while it is missing never reaches Hermes at all.
  const id2 = ask.start('And a privacy notice');
  await until(() => ask.get(id2).status === 'done');
  assert.equal(adapter.runs.length, 1);
  assert.equal(getTask(db, ask.get(id2).ref).status, 'needs_you');

  // An account is connected (the accounts page reads it): both start by themselves.
  accounts.connect();
  await aiReady.check();
  await until(() => runsFor(adapter, getTask(db, got.ref)).length === 1 && runsFor(adapter, getTask(db, ask.get(id2).ref)).length === 1);
  const after = getTask(db, got.ref);
  assert.equal(after.status, 'working');
  assert.equal(after.needs, '');
  assert.equal(after.ai_wait, null);
  assert.match(runsFor(adapter, after)[0].input, /Write our returns policy/);
  assert.ok(!aiReady.missing());
  assert.ok(!aiReady.prompt());
});

test("No AI account: a member is told their admin must connect one, and the admins get a card", async (t) => {
  const { db, adapter, aiReady, tasks, ask, accounts } = world();
  t.after(() => tasks.stop());
  const sam = await addPerson(db, { email: 'sam@example.test', name: 'Sam', role: 'member', password: 'a-long-test-password-1' });
  aiReady.mark('test: no account');

  const id = ask.start('Chase the courier about order 1182', { userId: sam });
  await until(() => ask.get(id).status === 'done');
  const task = getTask(db, ask.get(id).ref);
  assert.equal(task.owner_id, sam);
  assert.equal(task.status, 'needs_you');
  assert.equal(task.needs, 'Your admin needs to connect an AI account. This starts by itself once they do.');
  assert.doesNotMatch(task.context, /admin\/ai-accounts/, "a member gets no link to a page they can't open");
  assert.equal(adapter.runs.length, 0);

  // The admins' own card: one task listing what waits, with the link.
  const card = await until(() => db.prepare("SELECT ref FROM tasks WHERE title = 'Connect an AI account' AND status = 'needs_you'").get()).then(() => getTask(db, db.prepare("SELECT ref FROM tasks WHERE title = 'Connect an AI account'").get().ref));
  assert.equal(card.owner_id, null, "the account owner's");
  assert.match(card.needs, /^Connect an AI account first: a request is waiting/);
  assert.match(card.context, new RegExp(`https://app\\.test/t/${task.ref}, from Sam`));
  assert.match(card.context, /https:\/\/app\.test\/admin\/ai-accounts/);

  accounts.connect();
  await aiReady.check();
  await until(() => runsFor(adapter, getTask(db, task.ref)).length === 1);
  assert.equal(getTask(db, task.ref).status, 'working');
  await until(() => getTask(db, card.ref).status === 'done');
});

test('No AI account: a task whose run is refused waits for one instead of "run failed", then carries on', async (t) => {
  const { db, adapter, aiReady, tasks, accounts } = world();
  t.after(() => tasks.stop());
  const { ref } = await tasks.create({ brand: 'SC', title: 'Price check', brief: 'Check three rivals' });
  await until(() => adapter.runs.length === 1);
  adapter.status[adapter.runs[0].id] = { status: 'failed', error: NO_CREDS };
  await until(() => getTask(db, ref).status === 'needs_you');
  const task = getTask(db, ref);
  assert.match(task.needs, /^Connect an AI account first/);
  assert.doesNotMatch(task.needs, /run failed|Try again/i);
  assert.ok(aiReady.missing());
  // No carry-on turn was sent into a refusal.
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(adapter.runs.length, 1);

  // Work filed while it is missing waits without a run.
  const { ref: ref2 } = await tasks.create({ brand: 'SC', title: 'Second job', brief: 'Something else' });
  assert.equal(getTask(db, ref2).status, 'needs_you');
  assert.equal(adapter.runs.length, 1);

  accounts.connect();
  await aiReady.check();
  await until(() => adapter.runs.length === 3);
  assert.equal(getTask(db, ref).status, 'working');
  assert.equal(getTask(db, ref2).status, 'working');
});

test('Ask: an intake that fails for another reason still becomes a task, which starts', async (t) => {
  const { db, adapter, aiReady, tasks, ask } = world();
  t.after(() => tasks.stop());
  const id = ask.start('Book the van for Friday');
  await until(() => adapter.runs.length === 1);
  adapter.status[adapter.runs[0].id] = { status: 'failed', error: 'the model returned an empty reply' };
  await until(() => ask.get(id).status !== 'running');
  const got = ask.get(id);
  assert.equal(got.status, 'done');
  const task = getTask(db, got.ref);
  assert.equal(task.request, 'Book the van for Friday');
  assert.ok(!aiReady.missing());
  await until(() => runsFor(adapter, getTask(db, got.ref)).length === 1);
  assert.equal(getTask(db, got.ref).ai_wait, null);
});

test('Task text names the AI accounts page as a link in the same tab', async () => {
  const { richText } = await import('../src/views.js');
  const { names } = await import('../src/names.js');
  const was = names.baseUrl;
  names.baseUrl = 'https://app.test';
  try {
    const html = richText('Connect one in https://app.test/admin/ai-accounts. Done.');
    assert.match(html, /<a href="\/admin\/ai-accounts">Admin settings &gt; AI accounts<\/a>\. Done\./);
  } finally {
    names.baseUrl = was;
  }
});

test('Home: the connect prompt is one line above the setup strip, and not on the AI accounts page itself', () => {
  const html = setupStrip({ steps: true, left: 1, ai: true });
  assert.match(html, /<a class="setup-strip is-ai"[^>]*href="\/admin\/ai-accounts"><span>Connect an AI account so .* can start work<\/span>/);
  assert.match(html, /href="\/admin\/ai-accounts"/);
  assert.ok(html.indexOf('is-ai') < html.indexOf("Setup isn't finished"));
  assert.equal(setupStrip({ steps: false, ai: true }, 'admin'), '');
  assert.doesNotMatch(setupStrip({ steps: false, ai: false, left: 0 }), /AI account/);
});

test('The home prompt shows while the accounts page reads none; a run that completes anyway means another provider', async () => {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const accounts = fakeAccounts();
  const ai = createAiReady({ db, accounts, log: quiet });
  await ai.check();
  assert.ok(!ai.missing(), 'a reading alone never stops work');
  assert.ok(ai.prompt(), 'a fresh install (or one with every account gone) is told');
  ai.worked();
  await until(() => !ai.prompt());
  // A connected account shows no prompt, with no completed run needed.
  const db2 = openDb(':memory:');
  importSeed(db2, seed);
  const acc2 = fakeAccounts();
  acc2.connect();
  const ai2 = createAiReady({ db: db2, accounts: acc2, log: quiet });
  await ai2.check();
  assert.ok(!ai2.prompt());
  // Remembered across a restart.
  ai.mark('test');
  assert.ok(createAiReady({ db, accounts, log: quiet }).missing());
});

test('Several agents: another agent with no AI account says so on its task and never holds the main agent\'s work', async (t) => {
  const { db, adapter, aiReady, tasks } = world();
  t.after(() => tasks.stop());
  const robin = addAgent(db, { name: 'Robin', kind: 'hermes' });
  db.prepare('INSERT OR REPLACE INTO connections (key, settings, updated_at) VALUES (?, ?, ?)').run(`agent:${robin.key}`, '{}', Date.now());
  const { ref } = await tasks.create({ brand: 'SC', title: 'Robin job', brief: 'Do it', worker: `agent:${robin.id}` });
  await until(() => adapter.runs.length === 1);
  adapter.status[adapter.runs[0].id] = { status: 'failed', error: NO_CREDS };
  await until(() => getTask(db, ref).status === 'needs_you');
  assert.match(getTask(db, ref).needs, /^Robin has no AI account to work with/);
  assert.ok(!aiReady.missing(), "the main agent's work is not held");
  const { ref: mine } = await tasks.create({ brand: 'SC', title: 'Main job', brief: 'Do this too' });
  await until(() => runsFor(adapter, getTask(db, mine)).length === 1);
  assert.equal(getTask(db, mine).status, 'working');
});

test("The app files an ask in the first workspace when none is chosen, never just the last one", async (t) => {
  const { db, aiReady, tasks, ask } = world();
  t.after(() => tasks.stop());
  aiReady.mark('test: no account');
  // Like a new install: none chosen, Work first in the sidebar, Personal last.
  db.prepare('UPDATE brands SET is_default = 0').run();
  const all = db.prepare('SELECT * FROM brands ORDER BY sort, id').all();
  db.prepare("UPDATE brands SET name = 'Work', sort = -1 WHERE id = ?").run(all[1].id);
  db.prepare("UPDATE brands SET name = 'Personal', sort = 999 WHERE id = ?").run(all[0].id);
  const id = ask.start('Ask the supplier for lead times');
  await until(() => ask.get(id).status === 'done');
  assert.equal(db.prepare('SELECT b.name FROM tasks t JOIN brands b ON b.id = t.brand_id WHERE t.ref = ?').get(ask.get(id).ref).name, 'Work');
});

test('No AI account: one signed out of, or refused last time, does not start the waiting work over and over', async (t) => {
  for (const [stands, starts] of [[{ signedOut: true }, 0], [{ refused: true }, 0], [{ resting: true, limit: true }, 1], [{}, 1]]) {
    const accounts = fakeAccounts();
    accounts.connect();
    Object.assign((await accounts.status()).anthropic[0], stands);
    let n = 0;
    const ai = createAiReady({ accounts, log: quiet, checkMs: 15, retryMs: 60_000 });
    t.after(() => ai.stop());
    ai.start();
    await ai.check();
    ai.onConnected(() => n++);
    ai.mark('no credentials');
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(n, starts, JSON.stringify(stands));
    assert.equal(ai.missing(), !starts);
    assert.equal(ai.prompt(), !starts);
    // Signing in again beside it is an account to use.
    (await accounts.status()).anthropic.push({ id: 'b2', label: 'again', kind: 'sign_in' });
    await ai.check();
    assert.equal(ai.missing(), false);
    ai.stop();
  }
});

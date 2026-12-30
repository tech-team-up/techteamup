import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';
import { getTask } from '../src/db.js';
import { createRepeats, setupRepeats } from '../src/repeats.js';
import { parkedOn } from '../src/stale.js';
import { DATE_RULE, FAR_HOURS, FIXED_BY } from '../src/whydate.js';
import { quiet, setup, tick } from './helpers.js';

// Agents booked their own work days ahead, and held whole tasks, for dates nothing outside had set: the work
// could have been done the same day. A one-off job, or a pause with an end, further off than a day and a half
// now says what fixes its date, and the person sees that line wherever the wait is shown.

const HOUR = 3600_000;
const DAY = 24 * HOUR;
const MCP = 'key';
const WHY = 'Acme opens bookings on 3 March';
const parts = (ms) => ({ date: new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Europe/London' }), time: new Date(ms).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit' }) });
const once = (ms) => ({ what: 'Book the stand', every: 'once', ...parts(Date.now() + ms) });
const iso = (ms) => new Date(Date.now() + ms).toISOString();

async function start(t) {
  const ctx = setup();
  const { db, tasks, adapter } = ctx;
  const repeats = createRepeats({ db, tasks, on: true, log: quiet });
  const app = createApp({ db, tasks, repeats, adapter, mcpToken: MCP, log: quiet });
  const server = await new Promise((r) => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
  t.after(() => { tasks.stop(); server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const rpc = async (method, params) => (await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${MCP}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json()).result;
  const call = async (name, args) => {
    const r = await rpc('tools/call', { name, arguments: args });
    const text = r.content[0].text;
    try {
      return { fault: r.isError === true, ...JSON.parse(text) };
    } catch {
      return { fault: r.isError === true, refused: text };
    }
  };
  const page = async (path) => (await fetch(`${base}${path}`, { headers: { Accept: 'text/html' } })).text();
  const post = async (path, body) => fetch(`${base}${path}`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: base }, body: new URLSearchParams(body) });
  const make = async (title) => {
    const { ref } = await tasks.create({ brand: 'SC', title, brief: 'b', start: false });
    tasks.update(ref, { summary: 'Under way', notify: false });
    return ref;
  };
  const jobs = (ref) => repeats.forTask(getTask(db, ref).id);
  return { ...ctx, repeats, rpc, call, page, post, make, jobs };
}

test('a one-off booked further off than a day and a half is refused until it says what fixes the date', async (t) => {
  const c = await start(t);
  const ref = await c.make('Book the stand');
  for (const fixed_by of [undefined, '', '  ', 'nothing', 'None.', 'n/a', 'not sure', 'our choice', 'My own decision', 'we picked it', 'tbd']) {
    const r = await c.call('task_repeat', { ref, ...once(3 * DAY), ...(fixed_by === undefined ? {} : { fixed_by }) });
    assert.match(r.refused || '', /^Nothing was booked: /, `fixed_by ${JSON.stringify(fixed_by)}`);
    assert.equal(r.fault, false, 'an answer, not a fault: some agents drop a tool after a few faults');
    // What to do instead, and which field.
    assert.ok(r.refused.includes(DATE_RULE));
    assert.match(r.refused, /do the work now/);
    assert.match(r.refused, /do everything before it now and book only that step/);
    assert.match(r.refused, /fixed_by/);
  }
  assert.equal(c.jobs(ref).length, 0);
  const r = await c.call('task_repeat', { ref, ...once(3 * DAY), fixed_by: ` ${WHY}. ` });
  assert.equal(r.refused, undefined);
  assert.equal(r.repeats[0].fixed_by, WHY, 'trimmed, and read back to the agent');
  // Asked again word for word, without the reason: there is still one of it.
  assert.equal((await c.call('task_repeat', { ref, ...once(3 * DAY) })).repeats?.length, 1);
});

test('within a day and a half nothing is asked, and a repeating job never is', async (t) => {
  const c = await start(t);
  const ref = await c.make('Soon');
  assert.equal(FAR_HOURS, 36);
  assert.equal((await c.call('task_repeat', { ref, ...once(35 * HOUR) })).repeats?.length, 1);
  assert.match((await c.call('task_repeat', { ref, ...once(37 * HOUR) })).refused, /Nothing was booked/);
  assert.equal((await c.call('task_repeat', { ref, what: 'Send the figures', every: 'month', day: 1, time: '09:00' })).repeats?.length, 2);
});

test('moving a booked job needs a reason for its new date; other changes keep the one it has', async (t) => {
  const c = await start(t);
  const ref = await c.make('Move it');
  const id = (await c.call('task_repeat', { ref, ...once(3 * DAY), fixed_by: WHY })).repeats[0].id;
  assert.equal((await c.call('task_repeat', { ref, id, what: 'Book the bigger stand' })).repeats[0].fixed_by, WHY);
  const { date, time } = parts(Date.now() + 9 * DAY);
  const when = c.jobs(ref)[0].when;
  assert.match((await c.call('task_repeat', { ref, id, every: 'once', date, time })).refused, /^Nothing was changed: /);
  // A new date by itself moves the job (it used to be passed over in silence), so it is asked about too.
  assert.match((await c.call('task_repeat', { ref, id, date })).refused, /^Nothing was changed: /);
  assert.equal(c.jobs(ref)[0].when, when);
  const moved = await c.call('task_repeat', { ref, id, date, fixed_by: 'Acme moved it to the 9th' });
  assert.equal(moved.repeats[0].fixed_by, 'Acme moved it to the 9th');
  assert.notEqual(moved.repeats[0].when, when);
  // Sooner than a day and a half: no reason is asked, and the old one no longer holds.
  assert.equal((await c.call('task_repeat', { ref, id, every: 'once', ...parts(Date.now() + 5 * HOUR) })).repeats[0].fixed_by, undefined);
  // Every week from now on: nothing is left to explain.
  await c.call('task_repeat', { ref, id, date, fixed_by: WHY });
  assert.equal((await c.call('task_repeat', { ref, id, every: 'week', days: ['mon'], time: '09:00' })).repeats[0].fixed_by, undefined);
});

test('a job booked before this is left alone: it runs, and its words can be changed', async (t) => {
  const c = await start(t);
  const ref = await c.make('Old');
  const old = c.repeats.add(getTask(c.db, ref), null, once(5 * DAY));
  assert.equal(old.fixed_by, '');
  assert.equal((await c.call('task_repeat', { ref, id: old.id, what: 'Said better' })).repeats[0].what, 'Said better');
  // Its date said again as it stands is no new date, so it needs no reason.
  const { date, time } = old.rule;
  assert.equal((await c.call('task_repeat', { ref, id: old.id, what: 'Said better still', every: 'once', date, time })).repeats?.[0].what, 'Said better still');
  assert.doesNotMatch(await c.page(`/t/${ref}`), /Why then/);
});

test('the person changes a date in the app without being asked anything, and the line says it was them', async (t) => {
  const c = await start(t);
  const ref = await c.make('Theirs');
  const { id } = (await c.call('task_repeat', { ref, ...once(3 * DAY), fixed_by: WHY })).repeats[0];
  const { rule } = c.jobs(ref)[0];
  assert.equal((await c.post(`/t/${ref}/repeat/${id}/edit`, { what: 'Same day, new words', every: 'once', date: rule.date, time: rule.time })).status, 303);
  assert.equal(c.jobs(ref)[0].fixed_by, WHY, 'the date is the same');
  assert.equal((await c.post(`/t/${ref}/repeat/${id}/edit`, { what: 'x', every: 'once', ...parts(Date.now() + 12 * DAY) })).status, 303);
  assert.match(c.jobs(ref)[0].fixed_by, / set this date$/);
  const form = (await c.page(`/t/${ref}`)).split('class="rep-form"')[1].split('</form>')[0];
  assert.doesNotMatch(form, /fixed_by|Why then/, 'nothing more to fill in');
});

test('an agent holding a task to a date says what fixes it; the work goes on until it does', async (t) => {
  const c = await start(t);
  const ref = await c.make('Hold it');
  const r = await c.call('task_pause', { ref, until: iso(5 * DAY), note: 'leave it a while' });
  assert.match(r.refused, /^Nothing was paused: /);
  assert.ok(r.refused.includes(DATE_RULE));
  assert.equal(r.fault, false);
  assert.equal(getTask(c.db, ref).paused_at, null);
  const ok = await c.call('task_pause', { ref, until: iso(5 * DAY), note: 'hold it until the 9th', fixed_by: 'Alex: "hold it until the 9th"' });
  assert.equal(ok.paused.fixed_by, 'Alex: "hold it until the 9th"');
  // Held longer: the old reason was for the old date.
  assert.match((await c.call('task_pause', { ref, until: iso(9 * DAY) })).refused, /Nothing was paused/);
  assert.equal((await c.call('task_get', { ref })).paused.fixed_by, 'Alex: "hold it until the 9th"');
  // No end, or one that is near, asks nothing.
  assert.ok((await c.call('task_pause', { ref: await c.make('Open'), note: 'stop' })).paused);
  assert.ok((await c.call('task_pause', { ref: await c.make('Near'), until: iso(20 * HOUR) })).paused);
});

test('a refused pause leaves a yes still in its seconds of Undo alone', async (t) => {
  const c = await start(t);
  const ref = await c.make('Yes');
  let stopped = 0;
  c.tasks.heldYesBy?.({ stopTask: () => (stopped += 1) });
  await c.call('task_pause', { ref, until: iso(5 * DAY) });
  assert.equal(stopped, 0);
});

test('the person\'s own Delay asks nothing and shows no reason of an earlier one', async (t) => {
  const c = await start(t);
  const ref = await c.make('Delay');
  await c.call('task_pause', { ref, until: iso(5 * DAY), fixed_by: WHY });
  assert.match(await c.page(`/t/${ref}`), new RegExp(`Why then: ${WHY}`));
  const at = new Date(Date.now() + 8 * DAY).toISOString().slice(0, 16);
  assert.equal((await c.post(`/t/${ref}/pause`, { pause: 'on', until: 'at', at })).status, 303);
  assert.ok(getTask(c.db, ref).paused_until > Date.now() + 7 * DAY);
  assert.doesNotMatch(await c.page(`/t/${ref}`), /Why then/);
});

test('an agent whose copy of the tools is from before the field can still say it', async (t) => {
  const c = await start(t);
  const ref = await c.make('Old list');
  const b = once(3 * DAY);
  const r = await c.call('task_repeat', { ref, ...b, what: `${b.what}\nDate fixed by: ${WHY}` });
  assert.equal(r.repeats[0].fixed_by, WHY);
  assert.equal(r.repeats[0].what, b.what, 'the line is not part of the work');
  const p = await c.call('task_pause', { ref, until: iso(5 * DAY), note: `hold it\ndate fixed by: ${WHY}` });
  assert.equal(p.paused.fixed_by, WHY);
  // And the refusal tells it how.
  assert.match((await c.call('task_repeat', { ref, ...once(4 * DAY) })).refused, /Date fixed by:/);
});

// The refusal is the only place an agent with an older copy of the tools can learn the limit: one gave a
// reason two and a half times too long and was refused a second time for its length.
test('the first refusal says how long the reason may be, in the field and in the line', async (t) => {
  const c = await start(t);
  const ref = await c.make('How long');
  const { id } = (await c.call('task_repeat', { ref, ...once(3 * DAY), fixed_by: WHY })).repeats[0];
  const { date } = parts(Date.now() + 9 * DAY);
  for (const [tool, args, field] of [['task_repeat', once(4 * DAY), 'what'], ['task_repeat', { id, date }, 'what'], ['task_pause', { until: iso(5 * DAY) }, 'note']]) {
    const { refused } = await c.call(tool, { ref, ...args });
    assert.ok(refused.includes(`with fixed_by saying what (${FIXED_BY.most})`), refused);
    assert.ok(refused.includes(`end ${field} with a line "Date fixed by: ..." instead (${FIXED_BY.most})`), refused);
  }
  assert.equal(FIXED_BY.most, `${FIXED_BY.max} characters at most`);
  // Exactly that long goes through by either way.
  const long = 'x'.repeat(FIXED_BY.max);
  assert.equal((await c.call('task_repeat', { ref, ...once(5 * DAY), fixed_by: long })).refused, undefined);
  assert.equal((await c.call('task_pause', { ref, until: iso(5 * DAY), note: `hold it\nDate fixed by: ${long}` })).paused.fixed_by, long);
});

test('the reason is one short line on Upcoming, on the task and on a delayed task\'s row, with no refs', async (t) => {
  const c = await start(t);
  const other = await c.make('The other job');
  const ref = await c.make('Walrus census');
  await c.call('task_repeat', { ref, ...once(3 * DAY), fixed_by: `<b>Acme</b> opens after ${other}` });
  assert.ok(parkedOn(c.db, getTask(c.db, ref).id).why);
  const up = (await c.page('/?tab=upcoming')).split('data-panel="upcoming"')[1];
  const row = up.split('href="/t/').find((x) => x.startsWith(`${ref}"`));
  const line = /<span class="row-line up-why">([^]*?)<\/span>/.exec(row)?.[1];
  assert.match(line, /^Why then: &lt;b&gt;Acme&lt;\/b&gt; opens after /);
  assert.doesNotMatch(line, /SC-\d/, 'a title, never a ref');
  const top = (await c.page(`/t/${ref}`)).split('class="repeat"')[1].split('</summary>')[0];
  assert.match(top, /<span class="rep-next">Why then: &lt;b&gt;Acme/, 'seen without opening it');
  const held = await c.make('Ferret figures');
  await c.call('task_pause', { ref: held, until: iso(5 * DAY), fixed_by: WHY });
  await tick();
  const wait = (await c.page('/?tab=waiting')).split('data-panel="waiting"')[1].split('data-panel="done"')[0];
  assert.match(wait.split('href="/t/').find((x) => x.startsWith(`${held}"`)), new RegExp(`<span class="row-line up-why">Why then: ${WHY}</span>`));
});

test('the tool, the refusal and the run rules say it in the same words, the rules once', async (t) => {
  const c = await start(t);
  const { tools } = await c.rpc('tools/list', {});
  for (const name of ['task_repeat', 'task_pause']) {
    const tool = tools.find((x) => x.name === name);
    assert.ok(tool.description.includes(DATE_RULE), name);
    assert.ok(tool.inputSchema.properties.fixed_by.description.includes(FIXED_BY.says), name);
    assert.ok(!tool.inputSchema.required.includes('fixed_by'), 'an old call is answered, not turned away by the schema');
  }
  await c.tasks.create({ brand: 'SC', title: 'Run', brief: 'b' });
  assert.equal(c.adapter.runs.at(-1).instructions.split(DATE_RULE).length - 1, 1);
});

test('an install from before this gains the column and keeps its jobs', async (t) => {
  const c = await start(t);
  const ref = await c.make('Older install');
  c.repeats.add(getTask(c.db, ref), null, once(5 * DAY));
  c.db.exec('ALTER TABLE repeats DROP COLUMN fixed_by');
  setupRepeats(c.db);
  setupRepeats(c.db);
  assert.deepEqual(c.jobs(ref).map((r) => [r.what, r.fixed_by, r.status]), [['Book the stand', '', 'on']]);
});

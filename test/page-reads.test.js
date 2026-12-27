// What a task's page reads and holds the app's one thread for. A page naming many files asked the
// database who works the task, the whole task row each time, once or more for every file it named; and
// a long history's steps had their passwords looked for again on every load, all in one stretch.
// Pinned by what is read and what gets a turn, never by timing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/server.js';
import { createFiles } from '../src/files.js';
import { getTask } from '../src/db.js';
import { setOwner } from '../src/auth.js';
import { addAgent, agentById, saveAgentAccess } from '../src/people.js';
import { switchOn } from '../src/teams.js';
import { grownTranscript, groupSteps } from '../src/timeline.js';
import { shownCall, shownWords } from '../src/stepsecrets.js';
import { threadHtml, threadHtmlSoon } from '../src/views.js';
import { quiet, setup } from './helpers.js';

const AT = Date.now() / 1000 - 3600;
// A history of n calls, each making a picture; the last reply names them all too.
function drawing(n, tag = 'a') {
  const rows = [{ role: 'user', content: 'Task "Pictures": b', timestamp: AT }];
  const paths = Array.from({ length: n }, (_, i) => `/srv/work/${tag}/p${i}.png`);
  paths.forEach((p, i) => {
    rows.push({ role: 'assistant', content: `Drawing ${i}.`, tool_calls: [{ id: `${tag}_${i}`, function: { name: 'terminal', arguments: JSON.stringify({ command: `draw ${p}` }) } }], timestamp: AT + i * 2 });
    rows.push({ role: 'tool', tool_call_id: `${tag}_${i}`, content: JSON.stringify({ output: `saved ${p}`, exit_code: 0 }), timestamp: AT + i * 2 + 1 });
  });
  rows.push({ role: 'assistant', content: `All drawn:\n${paths.map((p) => `MEDIA:${p}`).join('\n')}`, timestamp: AT + n * 2 + 2 });
  return rows;
}

async function serve(t, { teams = false } = {}) {
  const ctx = setup();
  const { db } = ctx;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-reads-'));
  const asked = [];
  const fetcher = { kind: 'test', stat: async (p) => (asked.push(p), null), get: async () => false };
  const files = createFiles({ db, dir, fetcher, log: quiet });
  let user = null;
  if (teams) {
    await setOwner(db, 'o@example.test', 'correct horse battery staple');
    user = db.prepare("SELECT * FROM users WHERE email = 'o@example.test'").get();
    switchOn(db, user.id);
  }
  const auth = { middleware: (req, res, next) => ((req.user = user), next()), session: () => null, hasOwner: () => true };
  const app = createApp({ db, tasks: ctx.tasks, adapter: ctx.adapter, files, ...(user ? { auth } : {}), mcpToken: 'secret', log: quiet });
  const server = await new Promise((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  t.after(() => {
    ctx.tasks.stop();
    server.closeAllConnections();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const make = async (title, rows, sid) => {
    const made = await ctx.tasks.create({ brand: 'HC', title, brief: 'b', start: false });
    db.prepare("UPDATE tasks SET session_id = ?, status = 'review' WHERE ref = ?").run(sid, made.ref);
    ctx.adapter.messagesBySession[sid] = rows;
    return made.ref;
  };
  const draw = async (ref, what = 'pane') => {
    const r = await fetch(`${base}/t/${ref}/${what}`);
    assert.equal(r.status, 200);
    const j = await r.json();
    return j.html ?? j.thread;
  };
  // Every statement run while fn does, other than the ones that look a file up by its path or id.
  const reads = async (fn) => {
    const real = db.prepare;
    const seen = [];
    db.prepare = function (sql) {
      const st = real.call(this, sql);
      if (/^\s*(SELECT|INSERT|UPDATE)[^]*\bfiles\b[^]*(path|id) = \?|INTO files/i.test(sql) && !/FROM tasks/i.test(sql)) return st;
      return new Proxy(st, {
        get: (o, k) => {
          const f = o[k];
          if (typeof f !== 'function') return f;
          return (...a) => {
            if (['get', 'all', 'run', 'iterate'].includes(k)) seen.push(sql.replace(/\s+/g, ' ').trim());
            const out = f.apply(o, a);
            return out === o ? o : out;
          };
        },
      });
    };
    try {
      await fn();
    } finally {
      db.prepare = real;
    }
    return seen;
  };
  return { ...ctx, db, files, base, make, draw, reads, asked };
}

for (const teams of [false, true]) {
  test(`a page that names many files reads no more tasks, agents or settings than one that names a few${teams ? ' (workspace access on)' : ''}`, async (t) => {
    const x = await serve(t, { teams });
    const few = await x.make('Few', drawing(3, 'few'), 's-few');
    const many = await x.make('Many', drawing(120, 'many'), 's-many');
    for (const what of ['pane', 'partial']) {
      // Drawn once first: each file gets its row, and the history is held.
      for (const ref of [few, many]) assert.match(await x.draw(ref, what), /p0\.png/);
      const a = await x.reads(() => x.draw(few, what));
      const b = await x.reads(() => x.draw(many, what));
      const whole = (l) => l.filter((s) => /AS used_cost/.test(s)).length;
      assert.ok(a.length > 5, 'the reads were counted');
      assert.ok(whole(b) <= whole(a), `${what}: ${whole(b)} whole task reads for 120 files, ${whole(a)} for 3`);
      const extra = b.length - a.length;
      const by = {};
      for (const s of b) by[s.slice(0, 90)] = (by[s.slice(0, 90)] || 0) + 1;
      assert.ok(extra <= 10, `${what}: ${extra} more reads for 117 more files: ${JSON.stringify(Object.entries(by).sort((p, q) => q[1] - p[1]).slice(0, 4))}`);
    }
  });
}

test('a path a limited agent names is never made a file, from the next page drawn', async (t) => {
  const x = await serve(t);
  const ref = await x.make('Limited', drawing(4, 'lim'), 's-lim');
  const rows = () => x.db.prepare("SELECT COUNT(*) AS n FROM files WHERE source = 'remote'").get().n;
  const brand = x.db.prepare("SELECT id FROM brands WHERE key = 'HC'").get().id;
  const a = addAgent(x.db, { name: 'Sal', kind: 'hermes' });
  saveAgentAccess(x.db, a.id, { limited: true, workspaces: [brand] });
  x.db.prepare('UPDATE tasks SET worker = ? WHERE ref = ?').run(`agent:${a.id}`, ref);
  assert.ok(agentById(x.db, a.id).limited);
  for (const what of ['pane', 'partial']) assert.doesNotMatch(await x.draw(ref, what), /data-fid/, `${what}: a limited agent's path became a file`);
  assert.equal(rows(), 0, 'no row was made for one');
  assert.deepEqual(x.asked, [], 'none was looked for on the machine');
  // The main agent's: they show. And back to the limited one: they stop at once.
  x.db.prepare('UPDATE tasks SET worker = NULL WHERE ref = ?').run(ref);
  assert.match(await x.draw(ref), /data-fid/);
  assert.equal(rows(), 4);
  x.db.prepare('UPDATE tasks SET worker = ? WHERE ref = ?').run(`agent:${a.id}`, ref);
  assert.doesNotMatch(await x.draw(ref), /data-fid/);
  assert.equal(getTask(x.db, ref).worker, `agent:${a.id}`);
});

test("a call's shown words are worked out once for a history read again, and again when they change", () => {
  const PW = ['Tea', 'pot', '-91x'].join('');
  const rows = [
    { id: 1, role: 'user', content: 'go', timestamp: AT },
    { id: 2, role: 'assistant', content: `Signing in with password: ${PW}`, tool_calls: [{ id: 'c1', function: { name: 'terminal', arguments: JSON.stringify({ command: `login --password ${PW}` }) } }], timestamp: AT + 1 },
  ];
  const call = (r) => grownTranscript(structuredClone(r), { brief: true }).find((e) => e.kind === 'call');
  const waiting = call(rows);
  assert.equal(shownCall(waiting).result, null);
  const full = [...rows, { id: 3, role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ output: `hello ${PW}` }), timestamp: AT + 2 }];
  const one = call(full);
  const two = call(full);
  assert.notEqual(one, two, 'each read has its own copies');
  assert.match(shownCall(one).result, /hello \[hidden\]/, 'the answer that came in since is read');
  assert.equal(shownCall(one), shownCall(two), 'worked out again for the same history');
  assert.equal(shownWords(one, one.note), shownWords(two, two.note));
  assert.ok(!shownWords(one, one.note).includes(PW));
  // A copy somebody changed is read for what it says now.
  two.args = { command: `other --token ${PW}` };
  assert.match(shownCall(two).args, /other --token \[hidden\]/);
});

test('a long thread is drawn in slices, the same as drawn at once', async () => {
  const items = () => groupSteps(grownTranscript(drawing(60, 'slice'), { brief: true })).items;
  const opts = { calls: '/t/HC-1/calls', ref: 'HC-1' };
  let turns = 0;
  let on = true;
  const tick = () => on && (turns++, setTimeout(tick, 0));
  setTimeout(tick, 0);
  try {
    // No time to a slice: it stops after every step.
    const soon = await threadHtmlSoon(items(), opts, { sliceMs: 0 });
    assert.equal(soon, threadHtml(items(), opts));
    assert.match(soon, /p59\.png/);
    assert.ok(turns >= 60, `other work got ${turns} turns while 60 steps were drawn`);
  } finally {
    on = false;
  }
  // Every page with a thread draws it that way before its html is put together.
  const src = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /\bthreadHtml\(/, 'server.js draws a whole thread in one stretch: use threadHtmlSoon');
});

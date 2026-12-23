// One outage of a service is one error group whichever call failed last; a long one or another
// kind of failure still surfaces as new, even once the everyday group is marked ignored.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { createOutage } from '../src/agents/shared.js';
import { captureConsole, createErrorLog, ERRORS_SCHEMA, regroup } from '../src/errors.js';

const MIN = 60_000;
const BAD_GATEWAY = ['Hermes GET /api/jobs?include_disabled=true -> 502: ', 'Hermes POST /v1/runs -> 503: draining', 'Hermes GET /api/sessions?source=cron&limit=10&offset=0 -> 504: '];
const NO_ANSWER = [
  'Hermes GET /api/sessions?source=cron&limit=10&offset=0 failed: fetch failed (UND_ERR_CONNECT_TIMEOUT: Connect Timeout Error (attempted address: agent.example.net:8443, timeout: 10000ms))',
  'Hermes GET /v1/runs/run_15219e4b02024cbd9b56e489fc442219 failed: The operation was aborted due to timeout',
  'Hermes GET /api/jobs?include_disabled=true failed: fetch failed (connect EHOSTUNREACH 100.64.0.1:8443)',
];

// The real path: the outage reporter logs through the server's console into the error log.
function rig(name = 'Hermes') {
  const db = new Database(':memory:');
  db.exec(ERRORS_SCHEMA);
  let at = Date.UTC(2026, 11, 1);
  const fresh = [];
  const errors = createErrorLog({ db, build: 'b1', now: () => at, onNew: (id) => fresh.push(id), isOlderBuild: () => false });
  const con = { error() {}, log() {} };
  captureConsole(errors, con);
  const make = (n) => createOutage({ name: n, log: con, now: () => at });
  const outage = make(name);
  // Fails every 30 s for `ms`, the last error being `why`, then answers again.
  const fail = (why, ms = 90_000, o = outage) => {
    for (const end = at + ms; at <= end; at += 30_000) o.down(new Error(why), at);
    o.up();
    at += 60 * MIN;
  };
  return { db, errors, fresh, fail, make, groups: () => errors.groups() };
}

test('one kind of outage is one group whichever call failed last, and each occurrence keeps its full last error', () => {
  const r = rig();
  for (const why of BAD_GATEWAY) r.fail(why);
  assert.equal(r.groups().length, 1, 'the service answering 502, 503 or 504');
  for (const why of NO_ANSWER) r.fail(why);
  assert.equal(r.groups().length, 2, 'the host not answering is the other kind');
  assert.deepEqual(r.groups().map((g) => g.count), [3, 3]);
  const kept = r.groups().flatMap((g) => r.errors.events(g.id).map((e) => e.message));
  for (const why of [...BAD_GATEWAY, ...NO_ANSWER]) assert.ok(kept.some((m) => m.includes(why)), `kept in full: ${why}`);
});

test('another kind of failure, or another service, is its own new group', () => {
  const r = rig();
  r.fail(NO_ANSWER[0]);
  r.errors.mark(r.groups().map((g) => g.id), { status: 'ignored' });
  r.fail('Hermes GET /api/jobs failed: fetch failed (CERT_HAS_EXPIRED: certificate has expired)');
  r.fail('Hermes POST /v1/runs failed: fetch failed (CERT_HAS_EXPIRED: certificate has expired)');
  r.fail('Hermes GET /api/jobs failed: fetch failed (connect ECONNREFUSED 100.64.0.1:8642)');
  assert.deepEqual(r.groups().map((g) => [g.status, g.count]), [['new', 1], ['new', 2], ['ignored', 1]]);
  r.fail(NO_ANSWER[0], 90_000, r.make('OpenCode'));
  assert.equal(r.groups().length, 4);
});

test('an outage longer than any routine stop surfaces as new every time, though the short ones are ignored', () => {
  const r = rig();
  r.fail(BAD_GATEWAY[0], 562_000);
  assert.equal(r.groups().length, 1, 'the longest routine stop on record is only the everyday entry');
  r.errors.mark([r.groups()[0].id], { status: 'ignored' });
  r.fail(BAD_GATEWAY[1], 562_000);
  assert.equal(r.errors.openCount(), 0);

  r.fail(BAD_GATEWAY[2], 60 * MIN);
  const [long, short] = r.groups();
  assert.equal(r.groups().length, 2);
  assert.match(long.message, /^Hermes still unreachable after \d+s \(last error: Hermes GET \/api\/sessions/);
  assert.deepEqual([long.status, long.count, short.status, short.count], ['new', 1, 'ignored', 3], 'reported once more, not once per call');
  assert.equal(r.fresh.at(-1), long.id);

  // Ignoring one long outage never hides the next.
  r.errors.mark([long.id], { status: 'ignored' });
  r.fail(BAD_GATEWAY[0], 60 * MIN);
  assert.deepEqual([r.groups()[0].id, r.groups()[0].status, r.groups()[0].count], [long.id, 'new', 2]);
});

test('outages stored one group per call fold together at start, with counts, first seen and occurrences kept', () => {
  const db = new Database(':memory:');
  db.exec(ERRORS_SCHEMA);
  const add = db.prepare("INSERT INTO error_groups (fingerprint, source, kind, message, stack, where_at, count, first_seen, last_seen, status) VALUES (?, 'server', 'hermes', ?, ?, 'x', ?, ?, ?, ?)");
  const ev = db.prepare('INSERT INTO error_events (group_id, at, message) VALUES (?, ?, ?)');
  const said = (why) => `Hermes unreachable for 61s (last error: ${why})`;
  // The reporter moved file once: the stack is where it was logged, never which outage.
  const stack = (file) => `Error\n    at Object.down (file:///app/${file}:52:13)`;
  [[BAD_GATEWAY[0], 'src/hermes.js', 4, 100, 200, 'ignored'], [BAD_GATEWAY[1], 'src/agents/shared.js', 2, 300, 900, 'ignored'],
    [NO_ANSWER[0], 'src/hermes.js', 5, 50, 400, 'ignored'], [NO_ANSWER[1], 'src/agents/shared.js', 1, 800, 800, 'reviewed']].forEach(([why, file, count, first, last, status], i) => {
    const id = add.run(`old${i}`, said(why), stack(file), count, first, last, status).lastInsertRowid;
    ev.run(id, last, said(why));
  });
  regroup(db);
  const rows = db.prepare('SELECT id, count, first_seen, last_seen, status FROM error_groups ORDER BY id').all();
  assert.deepEqual(rows, [{ id: 2, count: 6, first_seen: 100, last_seen: 900, status: 'ignored' }, { id: 4, count: 6, first_seen: 50, last_seen: 800, status: 'reviewed' }]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM error_events').get().n, 4);
});

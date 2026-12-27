import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createWorkers } from '../src/workers.js';
import { setup } from './helpers.js';

// Agents attach release runs that live on another host ("buildhost:release.mjs ship v2/lifetime",
// "app-ship-r1", "app-release.service") as process workers. The app can only read the agent's
// own host, so those were refused, but the refusal never said how a process on ANOTHER host is
// attached, and for a unit it said to run systemctl "on the host where the unit runs" and send that
// PID, which means nothing on the agent's host. Every refusal now
// names the local follower recipe.

const FOLLOWER = /ssh <host> 'tail --pid=<remote pid> -n \+1 -f <remote log>' > ~\/\.hermes\/tmp\/<task>\/<name>\.log 2>&1/;
const quiet = { log() {}, error() {} };
const procHost = () => async (pids) => ({ now: Date.now() / 1000, procs: Object.fromEntries(pids.map((p) => [p, { alive: false }])) });
const noUnit = async (name) => ({ unit: name, found: false, active: 'inactive', pid: 0 });

async function ready(t, opts = {}) {
  const { db, adapter, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: 'SYS', project: 'Build host', title: 'Parent', brief: 'b', start: false });
  const units = [];
  const procUnit = async (n) => { units.push(n); return noUnit(n); };
  return { db, units, workers: createWorkers({ db, adapter, log: quiet, procs: procHost(), procUnit, ...opts }) };
}

test('a host-qualified id is refused with the follower recipe, never asked of the local host', async (t) => {
  const { db, units, workers } = await ready(t);
  for (const id of ['buildhost:release.mjs ship x', 'buildhost:release.mjs ship v2/lifetime', 'buildhost:4242', 'alex@buildhost:app-release.service']) {
    await assert.rejects(workers.attachTool('SYS-1', { kind: 'process', id, title: 'x' }), (e) => FOLLOWER.test(e.message) && /another host/.test(e.message) && /Send it changed/.test(e.message), id);
  }
  assert.deepEqual(units, []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workers').get().n, 0);
});

test('a plain name that is not a PID or unit names the follower recipe too', async (t) => {
  const { workers } = await ready(t);
  await assert.rejects(workers.attachTool('SYS-1', { kind: 'process', id: 'app-ship-r1', title: 'x' }), (e) => FOLLOWER.test(e.message) && /Don't send this again until it runs/.test(e.message));
});

test('a unit that is not on this host names the follower, not "run it on the other host and send its PID"', async (t) => {
  const { workers } = await ready(t);
  await assert.rejects(workers.attachTool('SYS-1', { kind: 'process', id: 'app-release.service', title: 'x' }), (e) =>
    FOLLOWER.test(e.message)
    && e.message.includes('ssh <host> systemctl --user show app-release.service -p MainPID --value')
    && !/on the host where the unit runs/.test(e.message)
    && /Don't send this again until it runs/.test(e.message));
});

test('pid-style ids and local PIDs still attach', async (t) => {
  const { db, workers } = await ready(t);
  assert.equal((await workers.attachTool('SYS-1', { kind: 'process', id: '3050208', title: 'x' })).worker, 'SYS-1/1');
  assert.equal((await workers.attachTool('SYS-1', { kind: 'process', id: 'pid:3050209', title: 'y' })).worker, 'SYS-1/2');
  assert.deepEqual(db.prepare('SELECT source_id FROM workers ORDER BY n').all().map((r) => r.source_id), ['3050208', '3050209']);
});

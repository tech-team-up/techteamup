// A process can never be its own ancestor. The
// rebuilt processes walk a process up to its top one (rootOf, rootId) with a plain loop
// over parent_id, and process_set saved part_of and sub_process steps without checking for a loop.
// One MCP call (a process part_of itself, or a sub-process step naming its own parent) then made
// every Processes page, process view and the processes tools spin forever on the app's only
// thread: the whole app stopped answering until the database was edited by hand. process_set now
// refuses a loop, and the walks stop at a process they have already seen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { listProcesses, processSet } from '../src/processes.js';
import { setup } from './helpers.js';

const refused = (fn, re) => assert.throws(fn, (e) => re.test(e.message) && /Nothing was saved/.test(e.message));
const parentOf = (db, name) => db.prepare('SELECT p.name FROM processes c LEFT JOIN processes p ON p.id = c.parent_id WHERE c.name = ?').get(name)?.name ?? null;

test('process_set refuses part_of or a sub-process step that would make a loop', (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  processSet(db, { name: 'Top', function: 'marketing', steps: [{ title: 'One' }] });
  processSet(db, { name: 'Middle', part_of: 'Top', steps: [{ title: 'Two' }] });
  processSet(db, { name: 'Leaf', part_of: 'Middle', steps: [{ title: 'Three' }] });
  // A process part of itself.
  refused(() => processSet(db, { name: 'Top', part_of: 'Top' }), /loop|itself/i);
  // A process part of one of its own sub-processes (two and three deep).
  refused(() => processSet(db, { name: 'Top', part_of: 'Middle' }), /loop/i);
  refused(() => processSet(db, { name: 'Top', part_of: 'Leaf' }), /loop/i);
  // A step whose sub-process is the process itself, or one of the processes above it.
  refused(() => processSet(db, { name: 'Top', steps: [{ title: 'One' }, { sub_process: 'Top' }] }), /loop|itself/i);
  refused(() => processSet(db, { name: 'Leaf', steps: [{ title: 'Three' }, { sub_process: 'Top' }] }), /loop/i);
  // A new process part of Top whose step takes Top as its sub-process.
  refused(() => processSet(db, { name: 'Fresh', part_of: 'Top', steps: [{ sub_process: 'Top' }] }), /loop/i);
  assert.equal(db.prepare('SELECT 1 FROM processes WHERE name = ?').get('Fresh'), undefined);
  // Nothing changed.
  assert.equal(parentOf(db, 'Top'), null);
  assert.equal(parentOf(db, 'Middle'), 'Top');
  assert.equal(parentOf(db, 'Leaf'), 'Middle');
  // A real move still works: Leaf straight under Top, and a sibling taken in as a sub-process step.
  processSet(db, { name: 'Leaf', part_of: 'Top' });
  assert.equal(parentOf(db, 'Leaf'), 'Top');
  processSet(db, { name: 'Side', function: 'marketing', steps: [{ title: 'Four' }] });
  processSet(db, { name: 'Middle', steps: [{ title: 'Two' }, { sub_process: 'Side' }] });
  assert.equal(parentOf(db, 'Side'), 'Middle');
  assert.ok(listProcesses(db), "the processes still list");
});

test('a loop already in the database never hangs the app (the walks stop)', () => {
  // Run in a child process with a time limit: a loop on the app's thread can't be interrupted.
  const code = `
    import { setup } from './test/helpers.js';
    import { listProcesses, processSet, systemsMap, getProcess } from './src/processes.js';
    const { db, tasks } = setup();
    processSet(db, { name: 'A', function: 'marketing', steps: [{ title: 'One' }] });
    processSet(db, { name: 'B', part_of: 'A', steps: [{ title: 'Two' }] });
    const id = (n) => db.prepare('SELECT id FROM processes WHERE name = ?').get(n).id;
    db.prepare('UPDATE processes SET parent_id = ? WHERE id = ?').run(id('B'), id('A'));
    db.prepare('INSERT INTO processes (slug, name, function, parent_id, created_at, updated_at) VALUES (?, ?, ?, ?, 0, 0)').run('c', 'C', 'marketing', null);
    db.prepare('UPDATE processes SET parent_id = id WHERE name = ?').run('C');
    listProcesses(db);
    systemsMap(db);
    getProcess(db, 'c');
    tasks.stop();
    console.log('walked');
    process.exit(0);
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: new URL('..', import.meta.url).pathname, timeout: 20_000, encoding: 'utf8' });
  assert.equal(r.signal, null, `the walk did not finish (killed by ${r.signal}): the app would have hung`);
  assert.match(r.stdout, /walked/, r.stderr);
});

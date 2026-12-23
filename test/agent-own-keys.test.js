import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { agentArgs, commandAgents } from '../src/agentcommand.js';
import { createKeyAsks } from '../src/keyasks.js';
import { setup } from './helpers.js';

// A delivery command that writes down the words it was given, and which file the value went to.
function fake(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-keys-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cmd = path.join(dir, 'deliver');
  fs.writeFileSync(cmd, `#!/bin/sh\necho "$*" >> ${dir}/calls\nw=main; [ "$1" = --agent ] && w=$2\ncat >> ${dir}/$w\n`, { mode: 0o755 });
  const read = (f) => (fs.existsSync(path.join(dir, f)) ? fs.readFileSync(path.join(dir, f), 'utf8') : '');
  return { cmd, read };
}

test('a key for one agent never goes to another', async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  const { cmd, read } = fake(t);
  const keys = createKeyAsks({ db, deliver: cmd, agents: ['a2'], log: { log() {} } });
  await keys.set({ name: 'XERO_TOKEN', label: 'Main one', value: 'main-secret' });
  await keys.set({ name: 'XERO_TOKEN', label: 'Finance one', value: 'finance-secret', agent: 'a2' });
  assert.deepEqual(read('calls').trim().split('\n'), ['set XERO_TOKEN', '--agent a2 set XERO_TOKEN']);
  assert.equal(read('main'), 'main-secret\n');
  assert.equal(read('a2'), 'finance-secret\n');
  assert.deepEqual([keys.names()[0].label, keys.names('a2')[0].label], ['Main one', 'Finance one']);
  const ask = keys.ask({ name: 'BANK_TOKEN', label: 'Bank', agent: 'a2' });
  await keys.give(ask.id, 'bank-secret');
  assert.ok(!read('main').includes('bank'));
  await keys.remove('XERO_TOKEN');
  assert.equal(keys.names('a2').length, 2, 'removing the main one leaves the other');
  await assert.rejects(keys.set({ name: 'X_TOKEN', value: 'v', agent: 'a3' }), /./, 'an agent the install does not serve');
  assert.ok(!read('calls').includes('a3'));
});

test('an agent\'s word for the command is its key and nothing else', () => {
  assert.deepEqual(commandAgents('a2, a3 a2 x; a0 --agent'), ['a2', 'a3']);
  assert.deepEqual(agentArgs('main'), []);
  assert.throws(() => agentArgs('a2; rm'), /No such agent/);
});

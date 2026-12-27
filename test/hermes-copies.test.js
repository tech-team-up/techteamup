import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

// The kit that sets up several copies of one Hermes (scripts/hermes-copies) is Python: its own tests run here.
const python = spawnSync('python3', ['-c', 'import yaml'], { encoding: 'utf8' });

test('the kit for several copies of one Hermes', { skip: python.status !== 0 && 'python3 with PyYAML is not here' }, () => {
  const r = spawnSync('python3', ['-B', 'scripts/hermes-copies/test_copies.py'], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(r.status, 0, r.stderr);
});

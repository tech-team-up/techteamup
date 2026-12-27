import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { listen, portFree } from '../src/server.js';

const ROOT = path.join(import.meta.dirname, '..');
const taken = async (t) => {
  const other = http.createServer((q, r) => r.end('someone else'));
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  t.after(() => other.close());
  return other.address().port;
};

// It said "techteamup ... on 127.0.0.1:3140" and stayed up with nothing listening, so the page opened
// was another program's and the service never tried again.
test('a port already in use stops the app, before it makes or opens a database', async (t) => {
  const port = await taken(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-port-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH, HOME: dir, PORT: String(port), DB_PATH: path.join(dir, 'data', 't.db'), CONFIG_DIR: dir };
  const r = spawnSync(process.execPath, ['src/server.js'], { cwd: ROOT, env, encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, new RegExp(`not starting: port ${port} on 127\\.0\\.0\\.1 is already in use.*set PORT`));
  assert.doesNotMatch(r.stdout, /techteamup .* on /);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('a free port is left free for the app, and one taken a moment later is never called listening', async (t) => {
  const port = await taken(t);
  await assert.rejects(portFree(port, '127.0.0.1'), /already in use/);
  await portFree(0, '127.0.0.1');
  const thrown = new Promise((resolve) => process.once('uncaughtException', resolve));
  const listeners = process.rawListeners('uncaughtException').filter((l) => l.listener === undefined);
  for (const l of listeners) process.off('uncaughtException', l);
  t.after(() => listeners.forEach((l) => process.on('uncaughtException', l)));
  let said = false;
  listen(express(), port, '127.0.0.1', () => { said = true; });
  assert.match((await thrown).message, /already in use/);
  assert.equal(said, false);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { seedPathOf } from '../src/firstrun.js';

// Which seed file a new install starts from (docs/install.md "Workspaces to start with"): SEED_PATH,
// else seed.json in THIS install's config folder, else the plain default. A second install made with
// `install.sh --name other` must never read the first install's ~/.config/techteamup/seed.json.

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DEFAULT = path.join(ROOT, 'seed', 'seed.default.json');

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'ttu-seed-'));
  const put = (rel) => {
    const p = path.join(h, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '{}');
    return p;
  };
  return { h, put };
}

test('seed path: with nothing set, the default-named install reads ~/.config/techteamup/seed.json (unchanged)', () => {
  const { h, put } = home();
  const mine = put('.config/techteamup/seed.json');
  assert.equal(seedPathOf({ env: {}, home: h, root: ROOT }), mine);
});

test('seed path: an install made with --name reads its own config folder, never the default install\'s seed', () => {
  const { h, put } = home();
  put('.config/techteamup/seed.json');
  const conf = path.join(h, '.config', 'tasks2');
  // The install script writes CONFIG_DIR; nothing of its own there yet = the plain default.
  assert.equal(seedPathOf({ env: { CONFIG_DIR: conf }, home: h, root: ROOT }), DEFAULT);
  assert.equal(seedPathOf({ env: { TTU_NAME: 'tasks2' }, home: h, root: ROOT }), DEFAULT);
  const own = put('.config/tasks2/seed.json');
  assert.equal(seedPathOf({ env: { CONFIG_DIR: conf }, home: h, root: ROOT }), own);
  assert.equal(seedPathOf({ env: { TTU_NAME: 'tasks2' }, home: h, root: ROOT }), own);
});

test('seed path: SEED_PATH still wins; a malformed install name is ignored rather than walked out of ~/.config', () => {
  const { h, put } = home();
  const given = put('elsewhere/my-seed.json');
  put('.config/tasks2/seed.json');
  assert.equal(seedPathOf({ env: { SEED_PATH: given, CONFIG_DIR: path.join(h, '.config', 'tasks2') }, home: h, root: ROOT }), given);
  put('secret/seed.json');
  assert.equal(seedPathOf({ env: { TTU_NAME: '../../secret' }, home: h, root: ROOT }), DEFAULT);
});

test('seed path: the install script tells the app its own config folder, on a new install and on an update', () => {
  const sh = fs.readFileSync(path.join(ROOT, 'scripts', 'install.sh'), 'utf8');
  assert.match(sh, /echo "CONFIG_DIR=\$CONF_DIR"/);
  assert.match(sh, /setline CONFIG_DIR "\$CONF_DIR"/);
});

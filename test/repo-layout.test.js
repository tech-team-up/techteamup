// The repo's layout (docs/internals.md 'Where things are'): every tracked file sits in a known place,
// so a contributor finds things where the map says and scratch files (screenshots, one-off scripts,
// logs, evidence) never ride into a commit. Images, audio and video live only where the app or the
// README uses them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const FOLDERS = ['.github', 'deploy', 'docs', 'native', 'public', 'relay', 'scripts', 'seed', 'src', 'test', 'transcribe', 'voice', 'whatsapp'];
const FILES = ['.dockerignore', '.env.example', '.gitignore', 'AGENTS.md', 'CLAUDE.md', 'compose.yaml', 'Dockerfile',
  'eslint.config.js', 'LICENSE', 'package-lock.json', 'package.json', 'README.md', 'VISION.md'];
const MEDIA = /\.(png|jpe?g|webp|gif|avif|wav|mp3|ogg|m4a|webm|mp4|mov)$/i;
const MEDIA_HOMES = ['public/', 'docs/images/', 'test/fixtures/'];

const tracked = () => {
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  return execFileSync('git', ['ls-files'], { cwd: root }).toString().split('\n').filter(Boolean);
};

test('every tracked file is in a folder the map names, or one of the root files', { skip: !tracked() && 'not a git checkout' }, () => {
  const stray = tracked().filter((f) => (f.includes('/') ? !FOLDERS.includes(f.split('/')[0]) : !FILES.includes(f)));
  assert.deepEqual(stray, [], 'add it to a folder in docs/internals.md, or keep it out of the repo');
});

test('images, audio and video live only where the app or the README uses them', { skip: !tracked() && 'not a git checkout' }, () => {
  const stray = tracked().filter((f) => MEDIA.test(f) && !MEDIA_HOMES.some((home) => f.startsWith(home)));
  assert.deepEqual(stray, [], 'screenshots and recordings from checks stay out of the repo');
});

test('CLAUDE.md imports AGENTS.md rather than copying it', () => {
  assert.equal(fs.readFileSync(path.join(root, 'CLAUDE.md'), 'utf8').trim(), '@AGENTS.md');
});

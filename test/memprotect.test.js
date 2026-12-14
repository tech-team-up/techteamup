import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { PROCESS_TITLE, nameProcess, ownCgroup, protection, protectionLine, protectionNeeded } from '../src/memprotect.js';

// The app's memory and its database file are kept by the host only as far as every cgroup above it
// keeps them; a busy host otherwise drops the database file first and every page read waits on the disk.

const G = 2 ** 30;
const fake = (mins) => (file) => {
  const dir = file.replace(/^\/sys\/fs\/cgroup\//, '').replace(/\/memory\.min$/, '');
  if (file === '/proc/self/cgroup') return '0::/user.slice/user-1000.slice/user@1000.service/techteamup.slice/techteamup.service\n';
  if (!(dir in mins)) throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
  return `${mins[dir]}\n`;
};
const CG = 'user.slice/user-1000.slice/user@1000.service/techteamup.slice/techteamup.service';

test('the protection in force is the smallest on the way up, the service itself left out', () => {
  const all = { 'user.slice': 4 * G, 'user.slice/user-1000.slice': 4 * G, 'user.slice/user-1000.slice/user@1000.service': 4 * G, 'user.slice/user-1000.slice/user@1000.service/techteamup.slice': 3 * G, [CG]: 0 };
  assert.equal(ownCgroup(fake(all)), `/${CG}`);
  assert.deepEqual(protection({ cg: `/${CG}`, read: fake(all) }), { bytes: 3 * G, limitedBy: 'user.slice/user-1000.slice/user@1000.service/techteamup.slice', cgroup: `/${CG}` });
  // The unit's slice asks for 3 GB, but the user's slices above it hold none: nothing is kept.
  const none = { ...all, 'user.slice': 0 };
  assert.deepEqual(protection({ cg: `/${CG}`, read: fake(none) }), { bytes: 0, limitedBy: 'user.slice', cgroup: `/${CG}` });
  // A level without the memory controller protects nothing either.
  const missing = { ...all };
  delete missing['user.slice/user-1000.slice'];
  assert.equal(protection({ cg: `/${CG}`, read: fake(missing) }).bytes, 0);
  // Not cgroup v2 (or not Linux): nothing to report.
  assert.deepEqual(protection({ cg: null }), { bytes: 0, limitedBy: null, cgroup: null });
});

test('the start-up line says whether the app and its database are kept, and where it stops', () => {
  const need = protectionNeeded({ cacheKib: 1_000_000, fileBytes: 680 * 2 ** 20 });
  assert.ok(need > 1.6 * G && need < 2.2 * G);
  assert.match(protectionLine({ have: { bytes: 3 * G, limitedBy: 'x', cgroup: '/a' }, need }), /^memory protection: 3\.0 GB kept for the app and its database/);
  const short = protectionLine({ have: { bytes: 0, limitedBy: 'user.slice', cgroup: '/a' }, need });
  assert.match(short, /0\.0 GB of the 2\.\d GB .*\(user\.slice has 0\.0 GB\).*Keeping the database in memory/);
  assert.equal(protectionLine({ have: { bytes: 0, limitedBy: null, cgroup: null }, need }), null);
});

test('the installed service runs in a slice of its own with a hard memory floor', () => {
  const sh = fs.readFileSync(new URL('../scripts/install.sh', import.meta.url), 'utf8');
  const service = sh.slice(sh.indexOf('cat > "$UNIT_DIR/$NAME.service"'));
  assert.match(service.slice(0, service.indexOf('\nEOF')), /\nSlice=\$SLICE\n/, 'the service names its slice');
  const slice = sh.slice(sh.indexOf('cat > "$UNIT_DIR/$SLICE"'));
  assert.match(slice.slice(0, slice.indexOf('\nEOF')), /\[Slice\]\nMemoryMin=\$\{MIN_MB\}M/, 'the slice has a hard floor (MemoryLow is breached under a burst)');
  // A dash in a slice name nests it inside another slice, which has no protection of its own.
  assert.match(sh, /SLICE="\$\(printf '%s' "\$NAME" \| tr -cd 'A-Za-z0-9_'\)\.slice"/);
});

// A user-space out-of-memory killer (earlyoom) ignores memory.min and picks by size and oom_score, so
// on a busy host the app (1.5 GB, the biggest program there) was killed five times in a row while
// warming its database, and the program actually filling memory carried on. Two things keep it off
// that list: the process goes by its own name, so the killer can be told to avoid it without avoiding
// every node program, and the unit asks for the lowest OOM score its user manager allows.
test('the app process goes by its own name, so an out-of-memory killer can be told to leave it alone', () => {
  assert.match(PROCESS_TITLE, /^techteamup/);
  // The kernel keeps the first 15 characters as the process name (/proc/<pid>/comm), which is what
  // earlyoom's --avoid matches: it must still start with techteamup, and still name the script.
  assert.match(PROCESS_TITLE.slice(0, 15), /^techteamup/);
  assert.match(PROCESS_TITLE, /src\/server\.js$/, 'tools that look for the app by its command line still find it');
  const proc = { title: 'node' };
  assert.equal(nameProcess(proc), PROCESS_TITLE);
  assert.equal(proc.title, PROCESS_TITLE);
  // The app names itself first thing when it is started as the app (never when a test imports it).
  const src = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const main = src.slice(src.indexOf('async function main() {'));
  assert.match(main.slice(0, main.indexOf('\n}\n')), /\n {2}nameProcess\(\);\n/);
});

test('on Linux the kernel really shows the new name, which is what earlyoom reads', { skip: process.platform !== 'linux' }, () => {
  const script = `import fs from 'node:fs'; import { nameProcess } from ${JSON.stringify(new URL('../src/memprotect.js', import.meta.url).href)}; nameProcess(); process.stdout.write(fs.readFileSync('/proc/self/comm', 'utf8'));`;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.equal(out.trim(), PROCESS_TITLE.slice(0, 15));
});

test('the installed service asks for the lowest out-of-memory score it is allowed', () => {
  const sh = fs.readFileSync(new URL('../scripts/install.sh', import.meta.url), 'utf8');
  const service = sh.slice(sh.indexOf('cat > "$UNIT_DIR/$NAME.service"'));
  // A user manager holds it at its own floor (100, against 200 for every other user service).
  assert.match(service.slice(0, service.indexOf('\nEOF')), /\nOOMScoreAdjust=-900\n/);
  // With earlyoom on the host, the installer says what to add to its avoid list (root only).
  assert.match(sh, /command -v earlyoom[^\n]*\n[^\n]*techteamup\.\*[^\n]*--avoid/);
});

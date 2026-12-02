// Checks the three native modules load and work on this machine (the install script and the
// container image run it straight after installing the packages). The packages are installed with
// --ignore-scripts: each ships ready-built binaries for Linux, macOS and Windows on x64 and arm64,
// and their install scripts would otherwise try to compile from source, which needs Python and a
// C++ compiler a clean machine doesn't have.
import Database from 'better-sqlite3';
import argon2 from 'argon2';
import sharp from 'sharp';

try {
  new Database(':memory:').prepare('SELECT 1').get();
  await argon2.hash('check');
  await sharp({ create: { width: 1, height: 1, channels: 3, background: '#ffffff' } }).png().toBuffer();
  console.log('native modules ok');
} catch (e) {
  console.error(`A native module did not load on this machine: ${e.message}`);
  process.exit(1);
}

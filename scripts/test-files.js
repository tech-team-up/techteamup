// Prints how many test files `npm test` runs at once (node --test-concurrency). Node's own default
// is one per processor thread less one: on a big machine that is dozens of files, many starting
// their own browser, and it ran the host so short of processor and memory that browsers were killed
// mid-test and other services missed their timeouts. Past MOST a run is hardly quicker and the load doubles
// (measured: docs/internals.md), so big machines stop there; small ones and CI keep Node's default.
//
//   TTU_TEST_FILES=4 npm test   run this many at once instead, higher or lower
import os from 'node:os';
import { pathToFileURL } from 'node:url';

export const MOST = 24;

export function testFiles(threads = os.availableParallelism(), override = process.env.TTU_TEST_FILES) {
  if (override) {
    if (/^[1-9]\d*$/.test(override)) return Number(override);
    console.error(`TTU_TEST_FILES is "${override}", not a whole number of 1 or more: ignored.`);
  }
  return Math.min(MOST, Math.max(1, threads - 1));
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) console.log(testFiles());

// Every test runs on one fixed clock and reply language (Admin settings > Time and language): a zone
// with summer time, so the cases around the clocks changing are real ones.
import fs from 'node:fs';
import { setClock } from '../src/clock.js';
import { wholeSuiteUnqueued } from '../scripts/test-files.js';

setClock({ zone: 'Europe/London', label: 'UK', language: 'UK English' });

// `node --test` with no file named (a file name in a script that came out empty) runs every test file,
// one per processor thread and outside the queue `npm test` waits in. Stop at once instead. Where a
// process can't read its parent's command (no /proc), nothing is checked.
if (process.env.NODE_TEST_CONTEXT) {
  let runner = null;
  try {
    runner = fs.readFileSync(`/proc/${process.ppid}/cmdline`, 'utf8').split('\0').filter(Boolean);
  } catch {
    // not Linux, or the runner has gone
  }
  if (runner && wholeSuiteUnqueued(runner)) {
    console.error('This would run the whole test suite outside the queue. Use `npm test` for all of it, or name the test files you want.');
    process.exit(1);
  }
}

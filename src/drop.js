// Deletes a file off the app's thread: removing one waits for the disk's journal like any other write, and on
// a busy host that wait can be over a second. Never throws: a file left behind is said, not a fault for the caller.
import fs from 'node:fs';

export const dropFile = (file, log = console) => fs.promises.rm(file, { force: true }).catch((e) => log.error?.(`could not delete ${file}: ${e.message}`));

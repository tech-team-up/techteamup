import { createApp } from '../../src/server.js';
import { createAsk } from '../../src/ask.js';
import { createHermes } from '../../src/agents/hermes/client.js';
import { openDb, importSeed } from '../../src/db.js';
import { writeLimit } from '../../src/slots.js';
import { createTaskService } from '../../src/tasks.js';
import { seed, quiet } from '../helpers.js';
// The app with run slots on and one slot (browser test), against a stand-in Hermes.
const db = openDb(process.env.TEST_DB);
importSeed(db, seed);
writeLimit(db, 1);
const adapter = createHermes({ url: process.env.TEST_HERMES, key: 'test', log: quiet, retryBaseMs: 5 });
const tasks = createTaskService({ db, adapter, baseUrl: 'http://test', log: quiet, pollMs: 100, telegram: { send: async () => {} }, slotsOn: true });
tasks.slots.start();
const ask = createAsk({ db, adapter, baseUrl: 'http://test', log: quiet, pollMs: 10, retryMs: 20 });
const server = createApp({ db, adapter, tasks, ask, log: quiet, mcpToken: 'test' }).listen(Number(process.env.TEST_PORT || 0), '127.0.0.1', () => process.send({ port: server.address().port }));

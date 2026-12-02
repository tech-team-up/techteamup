// One app process serving a given build (TEST_VERSION), for tests that simulate a release.
import { createApp } from '../../src/server.js';
import { setup, quiet } from '../helpers.js';
const ctx = setup();
const server = createApp({ db: ctx.db, tasks: ctx.tasks, adapter: ctx.adapter, mcpToken: 'test', version: process.env.TEST_VERSION, log: quiet }).listen(0, '127.0.0.1', () =>
  process.send({ port: server.address().port }),
);

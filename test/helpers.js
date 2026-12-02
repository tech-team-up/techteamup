import fs from 'node:fs';
import { importSeed, openDb } from '../src/db.js';
import { createTaskService } from '../src/tasks.js';

export const seed = JSON.parse(fs.readFileSync(new URL('../seed/seed.example.json', import.meta.url), 'utf8'));
export const quiet = { log() {}, error() {} };

// In-memory stand-in for the Hermes API.
export function fakeAgent() {
  const h = {
    sessions: [],
    runs: [],
    status: {},
    messagesBySession: {},
    async createSession(title, { id = null } = {}) {
      const sid = id || `api_${h.sessions.length + 1}`;
      h.sessions.push({ id: sid, title });
      return sid;
    },
    async startRun({ input, sessionId, instructions, author = null, scope = null }) {
      const id = `run_${h.runs.length + 1}`;
      h.runs.push({ id, input, sessionId, instructions, author, ...(scope ? { scope } : {}) });
      h.status[id] = { status: 'running' };
      return id;
    },
    async getRun(id) {
      return h.status[id];
    },
    streamRun(id, onEvent, signal) {
      return new Promise((resolve) => signal.addEventListener('abort', resolve));
    },
    async messages(sessionId) {
      return h.messagesBySession[sessionId] || [];
    },
    async lastMessage() {
      return null;
    },
  };
  return h;
}

// task_create answers as soon as the task is saved; its session and first run start in the
// background. Tests that read the first run straight after creating wait for that here.
export function settling(tasks) {
  const create = tasks.create;
  tasks.create = async (args) => {
    const out = await create(args);
    await tasks.settled(out.ref);
    return out;
  };
  return tasks;
}

export function setup() {
  const db = openDb(':memory:');
  importSeed(db, seed);
  const adapter = fakeAgent();
  const sent = [];
  const telegram = { send: async (t) => sent.push(t) };
  const tasks = settling(createTaskService({ db, adapter, telegram, baseUrl: 'https://app.test', log: quiet, pollMs: 10 }));
  return { db, adapter, sent, tasks };
}

export const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

// fn may be async (a check of a page): it is awaited, so a pending promise never counts as met.
// A met condition returns at once; the default limit is for a loaded host (the full suite runs
// every file at once): 1 s let a run that starts in milliseconds alone time out there.
export async function until(fn, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await tick(10);
  }
  throw new Error('condition not met in time');
}

// A proper outside wait: who, the next check and the give-up date.
export const WAIT = (o = {}) => ({ waiting_on: "Bob at the supplier", owner_action: "nothing", our_action: "nothing", check_at: new Date(Date.now() + 3600_000).toISOString(), give_up_at: new Date(Date.now() + 7 * 86400_000).toISOString(), ...o });

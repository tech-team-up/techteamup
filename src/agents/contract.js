// The agent adapter contract: the one place TechTeamUp meets the AI agent that does the work.
//
// TechTeamUp never modifies the agent. It talks to it through the agent's own standard API, by way
// of an adapter, and the agent talks back through TechTeamUp's MCP tools and the rules sent with
// each run. An adapter is a plain object of async functions, made by a factory in
// src/agents/<name>/index.js and listed in src/agents/index.js. https://techteamup.com/docs/agent-adapters/ explains every
// method with the shapes it takes and returns; this file checks an adapter keeps to it.
//
// The core is what every agent must do: keep a conversation (session) per task, start a run in it,
// say how the run is going, stop it, and give back what was said and done. Everything else is a
// capability: an adapter offers it or not, and the app turns the matching feature on or off.

import { saidMessage } from '../runrules.js';

// How a run reads that the agent ended by itself, with nobody asking for it (its machine stalled and it
// lost its hold on the conversation, a watchdog, its own shutdown): status interrupted and this error, with
// the agent's reason. The app carries such a turn on, as it does one a restart cut off. cancelled is only
// for a run somebody stopped, which the app leaves stopped.
const SELF_ENDED = 'the agent stopped the turn itself before it finished';
export const selfEnded = (reason) => (reason ? `${SELF_ENDED} (${reason})` : SELF_ENDED);
export const isSelfEnded = (error) => String(error || '').startsWith(SELF_ENDED);

// Required methods: without any one of these the app cannot run a task.
export const REQUIRED = Object.freeze({
  createSession: 'createSession(title, { id }) -> session id. With id (the app picks "ttu-task-<uuid>"), creating the same id twice returns it, never a second session.',
  startRun: 'startRun({ input, sessionId, instructions, idempotencyKey, priority, signal, onWait, onSend, author, urgent, strong }) -> run id. One turn of the agent in that session. strong: true on work marked for the stronger model (STRONG_MODEL); an adapter with no way to choose a model per turn ignores it. The same idempotencyKey never starts two runs.',
  getRun: 'getRun(runId) -> { status, error?, output?, agentFault?, runtime? }. runtime.model: the model that really answered, when the agent says. status: queued | running | completed | failed | cancelled | interrupted | unknown. agentFault: true on a failed run (here and on its run.failed event) when the agent\'s own software broke rather than the turn: the app waits and tries again instead of asking the owner. cancelled is for a run somebody stopped; one the agent ended by itself is interrupted, with the error selfEnded(reason), and the app carries it on.',
  streamRun: 'streamRun(runId, onEvent, signal, afterSeq) -> resolves when the stream ends. Calls onEvent for each run event (https://techteamup.com/docs/agent-adapters/#events), ending with run.<status>.',
  stopRun: 'stopRun(runId). Safe on a run that has already ended.',
  messages: 'messages(sessionId) -> the whole conversation, oldest first, as chat messages (https://techteamup.com/docs/agent-adapters/#messages).',
});

// Optional capabilities. Each is offered when the adapter has all of its methods; `gives` is the
// feature it turns on, `without` is what the app does when it is missing.
export const CAPABILITIES = Object.freeze({
  steer: {
    methods: ['steerRun'],
    gives: "Send now: the owner's words reach a running turn after its current step.",
    without: 'Words sent while a turn runs wait for it to end, then start the next turn.',
  },
  fork: {
    methods: ['forkSession'],
    gives: "A routine run opened as a task carries on in a copy of the run's own conversation.",
    without: "The task starts its own conversation; what the run reported is in the task's result.",
  },
  rename: {
    methods: ['renameSession'],
    gives: "The agent's own list of conversations shows each task's reference and title.",
    without: 'Conversations keep the title they were made with.',
  },
  remove: {
    methods: ['deleteSession'],
    gives: 'Throwaway conversations (one-off completions) are deleted afterwards.',
    without: 'They are left in place.',
  },
  lostRuns: {
    methods: ['resolveUnknownRun'],
    gives: 'A run the agent lost in a restart (status unknown) is closed, so later turns in its conversation can start.',
    without: 'The app treats an unknown run as interrupted and carries on.',
  },
  restarts: {
    methods: ['instanceId'],
    gives: "Runs cut off by the agent restarting are spotted at once, before the agent's own notice.",
    without: 'They are spotted when the run reports it ended, or by the hung-run check.',
  },
  subagents: {
    methods: ['children'],
    gives: 'Helpers the agent starts inside a task show there as sub-tasks with their own steps.',
    without: 'Helpers are not shown on their own; their work shows in the task\'s steps.',
  },
  sessionInfo: {
    methods: ['session'],
    gives: 'Worker and routine-run pages show when a conversation started, ended and was last active.',
    without: 'Those pages go by the messages alone.',
  },
  labels: {
    methods: ['complete'],
    gives: 'Steps are worded in plain words ("Read the pricing page") by a one-off model call.',
    without: "Steps keep the app's own wording, worked out from each call (e.g. 'Ran the outreach script').",
  },
  plain: {
    methods: ['plain'],
    gives: 'Who gets what: the agent’s AI account sorts information with no tools, files or memory attached.',
    without: 'Who gets what can’t be switched on.',
  },
  jobs: {
    methods: ['jobs'],
    gives: "Routines: the agent's scheduled jobs, listed and tied to processes and projects.",
    without: 'No routines; the Routines page says the agent has no scheduled jobs to show.',
  },
  jobControl: {
    methods: ['pauseJob', 'resumeJob'],
    gives: 'A scheduled check watching a paused task is paused with it, and resumed when it carries on.',
    without: 'Scheduled checks keep their own schedule while their task is paused.',
  },
  jobRuns: {
    methods: ['jobRuns', 'jobOfSession'],
    gives: "Each routine's runs, with what they reported, on the routine's page.",
    without: 'Routine pages show the schedule and last status only.',
  },
});

// Which capability, if any, a method belongs to.
const OWNER = new Map(Object.entries(CAPABILITIES).flatMap(([cap, c]) => c.methods.map((m) => [m, cap])));

const fn = (v) => typeof v === 'function';

// An adapter checked against the contract. Throws, naming what is missing, when a required method
// is absent or a capability is half there (e.g. pauseJob without resumeJob). The result carries
// `capabilities` (the set offered) and `can(cap)`, and leaves out every method of a capability it
// doesn't offer, so the app's `adapter.x?.()` guards and `can()` always agree. recentMessages and
// lastMessage are optional too: without them they are read from messages(). viewStart(sessionId) is
// optional: a value that changes when the agent has summarised the older part of a conversation.
export function defineAgent(impl) {
  if (!impl || typeof impl !== 'object') throw new Error('An agent adapter is an object of functions (https://techteamup.com/docs/agent-adapters/).');
  const id = String(impl.id || '').trim();
  const name = String(impl.name || '').trim();
  if (!/^[a-z][a-z0-9_-]*$/.test(id)) throw new Error('An agent adapter needs an id: lowercase letters, digits, - or _ (e.g. "hermes").');
  if (!name) throw new Error(`The ${id} adapter needs a name to show people (e.g. "Hermes").`);
  const missing = Object.keys(REQUIRED).filter((m) => !fn(impl[m]));
  if (missing.length) throw new Error(`The ${name} adapter is missing ${missing.join(', ')}: every adapter must have ${Object.keys(REQUIRED).join(', ')} (https://techteamup.com/docs/agent-adapters/).`);
  const capabilities = new Set();
  for (const [cap, c] of Object.entries(CAPABILITIES)) {
    const have = c.methods.filter((m) => fn(impl[m]));
    if (have.length === c.methods.length) capabilities.add(cap);
    else if (have.length) throw new Error(`The ${name} adapter has ${have.join(', ')} but not ${c.methods.filter((m) => !have.includes(m)).join(', ')}: the ${cap} capability needs all of ${c.methods.join(', ')}.`);
  }
  const out = { id, name };
  for (const [k, v] of Object.entries(impl)) {
    if (k === 'id' || k === 'name') continue;
    const cap = OWNER.get(k);
    if (cap && !capabilities.has(cap)) continue;
    out[k] = v;
  }
  // Quick reads of the newest messages (live progress, nudges, closing notices): taken from the
  // whole conversation when the adapter has no quicker way.
  if (!fn(out.recentMessages)) out.recentMessages = async (sessionId, n = 20) => (await impl.messages(sessionId)).slice(-n).reverse();
  if (!fn(out.lastMessage)) out.lastMessage = async (sessionId) => (await impl.messages(sessionId)).at(-1) || null;
  // What was said comes back without the app's own note to the agent (runrules.js), on every page and
  // in everything read from it: it is not the person's words, and it can hold a run key.
  const { messages, recentMessages, lastMessage } = out;
  const said = (list) => (Array.isArray(list) ? list.map(saidMessage) : list);
  out.messages = async (...a) => said(await messages(...a));
  out.recentMessages = async (...a) => said(await recentMessages(...a));
  out.lastMessage = async (...a) => saidMessage(await lastMessage(...a));
  // One of our runs ended (a slot is probably free): only adapters with a run queue care.
  if (!fn(out.runEnded)) out.runEnded = () => {};
  out.capabilities = capabilities;
  out.can = (cap) => {
    if (!(cap in CAPABILITIES)) throw new Error(`No capability called ${cap} (known: ${Object.keys(CAPABILITIES).join(', ')}).`);
    return capabilities.has(cap);
  };
  return out;
}

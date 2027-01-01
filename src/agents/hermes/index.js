// The Hermes adapter (https://techteamup.com/docs/agent-adapters/): TechTeamUp's link to a Hermes Agent through Hermes' own API
// server, nothing installed in Hermes. It offers every capability in ../contract.js.
//
// Settings: the API server's address and key are connected in Admin settings > Agents (kept
//   encrypted in the database). AGENT_URL, AGENT_KEY in the env file (or HERMES_API_URL and
//   HERMES_API_KEY, the names earlier installs used) are read once into it at start-up.
// Also in the env file:
//   STRONG_MODEL, STRONG_PROVIDER  the model for work that matters most (src/strong.js; unset = none)
//   LABEL_MODEL, LABEL_PROVIDER  the model that words steps (default claude-sonnet-5-6, anthropic)
//   LABEL_SSH_KEY (+ LABEL_SSH_HOST or FILES_SSH_HOST)  optional: word steps through a lean
//                         one-shot command on the agent's host instead of a full agent turn (./labels.js)
import { readStrong } from '../../strong.js';
import os from 'node:os';
import { createHermes } from './client.js';
import { copyAddresses, createCopies } from './copies.js';
import { sshLabelComplete } from './labels.js';
import { trimSlashes } from '../../slashes.js';

// Hermes names a scheduled job's run sessions cron_<job id>_<YYYYMMDD>_<HHMMSS>.
export function jobIdFromSession(id) {
  const m = String(id).match(/^cron_([0-9a-f]+)_\d{8}_\d{6}$/i);
  return m ? m[1] : null;
}

// optional: a new install starts before its agent is connected (it is connected on the page).
export function hermesSettings(env = process.env, { optional = false } = {}) {
  const url = env.AGENT_URL || env.HERMES_API_URL || '';
  const key = env.AGENT_KEY || env.HERMES_API_KEY || '';
  const missing = [!url && 'AGENT_URL (the Hermes API server address, e.g. http://127.0.0.1:8642)', !key && "AGENT_KEY (the API server's API_SERVER_KEY)"].filter(Boolean);
  if (missing.length && !(optional && !url && !key)) throw new Error(`Hermes adapter: ${missing.join(' and ')} not set`);
  const labelHost = env.LABEL_SSH_HOST || env.FILES_SSH_HOST;
  return { url, key, labelModel: env.LABEL_MODEL || undefined, labelProvider: env.LABEL_PROVIDER || undefined, labelHost: labelHost && env.LABEL_SSH_KEY ? labelHost : null, labelKey: env.LABEL_SSH_KEY ? env.LABEL_SSH_KEY.replace(/^~/, os.homedir()) : null };
}

const checkCopies = (v) => (copyAddresses(v).every((u) => /^https?:\/\/[^/]+/i.test(u)) ? '' : 'More copies of this agent: each should be a web address starting http:// or https://.');

// How Admin settings > Agents connects a Hermes Agent: its address and key, kept
// encrypted in the app's database, checked live before they are kept. AGENT_URL/AGENT_KEY (or the
// older HERMES_API_URL/HERMES_API_KEY) in the env file are read once into it, then can go.
export const HERMES_CONNECTION = Object.freeze({
  needs: "the Hermes API server's address and key",
  docs: 'https://techteamup.com/docs/connect-your-agent/#hermes',
  fields: [
    { name: 'url', label: 'API server address', required: true, placeholder: 'http://127.0.0.1:8642', help: "Hermes' API server (API_SERVER_ENABLED=true in the agent's env file; port 8642 unless changed)." },
    { name: 'key', label: 'API server key', secret: true, required: true, help: "The API_SERVER_KEY in the agent's env file." },
    { name: 'copies', label: 'More copies of this agent', placeholder: 'http://127.0.0.1:8652', help: 'Optional, for an agent with a lot to do at once. One Hermes uses about one processor core; each extra copy uses another, and new tasks go to the least busy. Their addresses, with a space between. They use the same key.', check: checkCopies, addresses: (v) => copyAddresses(v) },
  ],
  env: { url: ['AGENT_URL', 'HERMES_API_URL'], key: ['AGENT_KEY', 'HERMES_API_KEY'] },
  // Hermes sets its MCP servers and their headers once in its config, so a run can't carry its own
  // credential: a member run's key goes in the run's rules (https://techteamup.com/docs/security/#member-runs).
  runCredential: false,
  // How a Hermes Agent adds the workspace's MCP server, for the join instruction (firstrun.js).
  joinHelp: ({ url, name, tokenVar }) => [
    `Hermes Agent: put ${tokenVar}=<the token> in your Hermes env file, then add this to config.yaml. Hermes picks up a new server within a minute, no restart. If you already have one by this name, ask me before replacing it; a changed address or token is only used once the server is turned off and on again (enabled: false, then true) or Hermes restarts.`,
    'mcp_servers:',
    `  ${name}:`,
    `    url: ${url}`,
    '    headers:',
    `      Authorization: "Bearer \${${tokenVar}}"`,
  ],
  // Before new settings are kept: what goes on at a copy whose address is being taken out. Its tasks
  // would start again on another copy while it carried on. '' when there is nothing to say; a copy
  // that doesn't answer has nothing the app could wait for.
  async leaving(cfg, had, { fetchImpl } = {}) {
    const gone = copyAddresses(had?.copies, had?.url).filter((u) => u !== trimSlashes(cfg.url) && !copyAddresses(cfg.copies, cfg.url).includes(u));
    const busy = [];
    for (const url of gone) {
      const n = await createHermes({ url, key: had.key, ...(fetchImpl ? { fetchImpl } : {}), log: { log() {}, error() {}, warn() {} } }).load().then((l) => l.active, () => 0);
      if (n) busy.push(`${url} (${n})`);
    }
    return busy.length ? `Work is still going on at ${busy.join(' and ')}. If you take ${busy.length > 1 ? 'them' : 'it'} out now, those tasks start again on another copy while the old one carries on, so work can be done twice. Wait until it has finished, or pause those tasks first. To take ${busy.length > 1 ? 'them' : 'it'} out anyway, save the same change again within 10 minutes.` : '';
  },
  async test(cfg, { fetchImpl } = {}) {
    const ask = (url) => createHermes({ url, key: cfg.key, ...(fetchImpl ? { fetchImpl } : {}), log: { log() {}, error() {}, warn() {} } }).check();
    let at = '';
    try {
      const d = await ask(cfg.url);
      // Each more copy answers with the same key, and is a process of its own.
      const seen = new Map(d.pid ? [[d.pid, cfg.url]] : []);
      const more = copyAddresses(cfg.copies, cfg.url);
      for (at of more) {
        const c = await ask(at);
        if (c.pid && seen.has(c.pid)) return { ok: false, message: `${at} is the same Hermes as ${seen.get(c.pid)}. Each copy needs its own Hermes, with its own home folder.` };
        if (c.pid) seen.set(c.pid, at);
      }
      return { ok: true, message: more.length ? `Hermes answered on all ${more.length + 1} copies.` : `Hermes answered${d.pid ? ` (gateway process ${d.pid})` : ''}.` };
    } catch (e) {
      const m = String(e.message || e);
      if (at) return { ok: false, message: / 401\b|unauthor/i.test(m) ? `The copy at ${at} is up but did not accept the key: every copy uses the same one.` : `The copy at ${at} did not answer: ${m.replace(/^Hermes GET \/health\/detailed failed: /, '')}`.slice(0, 300) };
      return { ok: false, message: / 401\b|unauthor/i.test(m) ? 'Hermes is up but did not accept that key.' : `Hermes did not answer: ${m.replace(/^Hermes GET \/health\/detailed failed: /, '')}`.slice(0, 300) };
    }
  },
});

// fetchImpl, log and the client's timing options are for tests.
export function createHermesAgent({ env = process.env, fetchImpl, log, labelComplete, db = null, settings = null, ...timing } = {}) {
  const s = hermesSettings(env, { optional: true });
  const labels = labelComplete !== undefined
    ? labelComplete
    : s.labelHost ? sshLabelComplete({ host: s.labelHost, key: s.labelKey, model: s.labelModel, provider: s.labelProvider }) : null;
  const make = (url, key) => createHermes({ url, key, labelModel: s.labelModel, labelProvider: s.labelProvider, labelComplete: labels, strongModel: readStrong(env), ...(fetchImpl ? { fetchImpl } : {}), ...(log ? { log } : {}), ...timing });
  const c = createCopies({ url: s.url, key: s.key, copies: settings?.copies, make, db, ...(log ? { log } : {}) });
  return {
    id: 'hermes',
    name: 'Hermes',
    // core
    createSession: c.createSession,
    startRun: c.startRun,
    getRun: c.getRun,
    streamRun: c.streamRun,
    stopRun: c.stopRun,
    messages: c.messages,
    recentMessages: c.recentMessages,
    lastMessage: c.lastMessage,
    viewStart: c.viewStart,
    runEnded: c.runEnded,
    // capabilities
    steerRun: c.steerRun,
    forkSession: c.forkSession,
    renameSession: c.renameSession,
    deleteSession: c.deleteSession,
    resolveUnknownRun: c.resolveUnknownRun,
    // The gateway's process id: a new one means Hermes restarted in between.
    instanceId: c.gatewayPid,
    children: c.children,
    placeOf: c.placeOf,
    session: c.session,
    complete: c.complete,
    plain: c.plain,
    jobs: c.jobs,
    pauseJob: c.pauseJob,
    resumeJob: c.resumeJob,
    // Scheduled runs' sessions, newest activity first, each with the job it ran for.
    async jobRuns(limit, offset) {
      const d = await c.cronSessions(limit, offset);
      return { ...d, data: (d.data || []).map((x) => ({ ...x, job_id: jobIdFromSession(x.id) })) };
    },
    jobOfSession: jobIdFromSession,
    // Hermes-only: the client's run queue and outage record.
    gate: c.gate,
    outage: c.outage,
    // Admin settings > Agents: how it is connected, and new settings while running.
    connection: HERMES_CONNECTION,
    configure: c.configure,
  };
}

// The Hermes adapter (https://techteamup.com/docs/agent-adapters/): TechTeamUp's link to a Hermes Agent through Hermes' own API
// server, nothing installed in Hermes. It offers every capability in ../contract.js.
//
// Settings: the API server's address and key are connected in Admin settings > Agents (kept
//   encrypted in the database). AGENT_URL, AGENT_KEY in the env file (or HERMES_API_URL and
//   HERMES_API_KEY, the names earlier installs used) are read once into it at start-up.
// Also in the env file:
//   LABEL_MODEL, LABEL_PROVIDER  the model that words steps (default claude-sonnet-5-6, anthropic)
//   LABEL_SSH_KEY (+ LABEL_SSH_HOST or FILES_SSH_HOST)  optional: word steps through a lean
//                         one-shot command on the agent's host instead of a full agent turn (./labels.js)
import os from 'node:os';
import { createHermes } from './client.js';
import { sshLabelComplete } from './labels.js';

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

// How Admin settings > Agents connects a Hermes Agent: its address and key, kept
// encrypted in the app's database, checked live before they are kept. AGENT_URL/AGENT_KEY (or the
// older HERMES_API_URL/HERMES_API_KEY) in the env file are read once into it, then can go.
export const HERMES_CONNECTION = Object.freeze({
  needs: "the Hermes API server's address and key",
  docs: 'https://techteamup.com/docs/connect-your-agent/#hermes',
  fields: [
    { name: 'url', label: 'API server address', required: true, placeholder: 'http://127.0.0.1:8642', help: "Hermes' API server (API_SERVER_ENABLED=true in the agent's env file; port 8642 unless changed)." },
    { name: 'key', label: 'API server key', secret: true, required: true, help: "The API_SERVER_KEY in the agent's env file." },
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
  async test(cfg, { fetchImpl } = {}) {
    try {
      const c = createHermes({ url: cfg.url, key: cfg.key, ...(fetchImpl ? { fetchImpl } : {}), log: { log() {}, error() {}, warn() {} } });
      const d = await c.check();
      return { ok: true, message: `Hermes answered${d.pid ? ` (gateway process ${d.pid})` : ''}.` };
    } catch (e) {
      const m = String(e.message || e);
      return { ok: false, message: / 401\b|unauthor/i.test(m) ? 'Hermes is up but did not accept that key.' : `Hermes did not answer: ${m.replace(/^Hermes GET \/health\/detailed failed: /, '')}`.slice(0, 300) };
    }
  },
});

// fetchImpl, log and the client's timing options are for tests.
export function createHermesAgent({ env = process.env, fetchImpl, log, labelComplete, ...timing } = {}) {
  const s = hermesSettings(env, { optional: true });
  const labels = labelComplete !== undefined
    ? labelComplete
    : s.labelHost ? sshLabelComplete({ host: s.labelHost, key: s.labelKey, model: s.labelModel, provider: s.labelProvider }) : null;
  const c = createHermes({ url: s.url, key: s.key, labelModel: s.labelModel, labelProvider: s.labelProvider, labelComplete: labels, ...(fetchImpl ? { fetchImpl } : {}), ...(log ? { log } : {}), ...timing });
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
    session: c.session,
    complete: c.complete,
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

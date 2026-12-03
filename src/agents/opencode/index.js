// The OpenCode adapter (https://techteamup.com/docs/agent-adapters/): TechTeamUp's link to OpenCode
// (https://opencode.ai) through the HTTP server OpenCode runs with `opencode serve`, nothing
// installed in OpenCode. Plain fetch against OpenCode's documented API (./client.js).
//
// Settings: the server's address and password are connected in Admin settings > Agents (kept
//   encrypted in the database). AGENT_URL, AGENT_KEY in the env file are read once into it at start-up.
// TechTeamUp's MCP server is added to OpenCode through OpenCode's own API (useMcp), so there is no
//   join instruction to paste: OpenCode gets the workspace's tools when it is connected, and again
//   whenever it has restarted.
//
// Offered: steer (a prompt sent while a session is busy reaches the running turn after its current
// step), fork, rename, remove and sessionInfo.
// Off: labels (OpenCode's API has no plain completion: a prompt with its tools turned off never
// answered on 1.19.6, and with them on the model may act on the steps instead of wording them), lostRuns and restarts (OpenCode keeps no run records or instance id), subagents (OpenCode's
// helpers are sessions of its own kind, not yet shown as sub-tasks), jobs (OpenCode has no scheduler),
// and per-run credentials (OpenCode's MCP servers are set for the whole server, not per prompt).
import { createOpenCode, MCP_NAME } from './client.js';

export function openCodeSettings(env = process.env, { optional = false } = {}) {
  const url = env.AGENT_URL || env.OPENCODE_URL || '';
  const key = env.AGENT_KEY || env.OPENCODE_SERVER_PASSWORD || '';
  if (!url && !optional) throw new Error('OpenCode adapter: AGENT_URL (the OpenCode server address, e.g. http://127.0.0.1:4096) not set');
  return { url, key, user: env.OPENCODE_SERVER_USERNAME || 'opencode' };
}

// How Admin settings > Agents connects OpenCode: the server's address and its password, checked
// live before they are kept.
export const OPENCODE_CONNECTION = Object.freeze({
  needs: "the OpenCode server's address and password",
  fields: [
    { name: 'url', label: 'Server address', required: true, placeholder: 'http://127.0.0.1:4096', help: 'The address of the OpenCode server, started on its machine with OPENCODE_SERVER_PASSWORD=<a password> opencode serve --port 4096' },
    { name: 'key', label: 'Server password', secret: true, help: 'The password you started it with (OPENCODE_SERVER_PASSWORD). Leave it blank only if the server has none.' },
  ],
  env: { url: ['AGENT_URL', 'OPENCODE_URL'], key: ['AGENT_KEY', 'OPENCODE_SERVER_PASSWORD'] },
  // OpenCode's MCP servers are set for the whole server, not per prompt: a member run's key goes in
  // the run's rules (https://techteamup.com/docs/security/#member-runs).
  runCredential: false,
  // TechTeamUp adds its own tools to OpenCode through OpenCode's API: nothing to paste.
  joinsItself: true,
  docs: 'https://techteamup.com/docs/connect-your-agent#opencode',
  joinHelp: ({ url, name, tokenVar }) => [
    `OpenCode: there is nothing to do. TechTeamUp adds this server to OpenCode by itself once OpenCode is connected in Admin settings > Agents. Only if you also want it in chats you start in OpenCode yourself, put the token in ${tokenVar} in OpenCode's environment and add this to opencode.json:`,
    '"mcp": {',
    `  "${name || MCP_NAME}": {`,
    '    "type": "remote",',
    `    "url": "${url}",`,
    `    "headers": { "Authorization": "Bearer {env:${tokenVar}}" }`,
    '  }',
    '}',
  ],
  async test(cfg, { fetchImpl } = {}) {
    try {
      const c = createOpenCode({ url: cfg.url, key: cfg.key, ...(fetchImpl ? { fetchImpl } : {}), log: { log() {}, error() {}, warn() {} } });
      const d = await c.check();
      return { ok: true, message: `OpenCode answered${d.version ? ` (version ${d.version})` : ''}.` };
    } catch (e) {
      const m = String(e.message || e);
      if (/ 401\b|unauthor/i.test(m)) return { ok: false, message: cfg.key ? 'OpenCode is up but did not accept that password.' : 'OpenCode is up but needs its password (OPENCODE_SERVER_PASSWORD).' };
      return { ok: false, message: `OpenCode did not answer: ${m.replace(/^OpenCode GET \/global\/health failed: /, '')}`.slice(0, 300) };
    }
  },
});

// fetchImpl, log and the client's timing options are for tests.
// mcp(): the workspace's MCP endpoint and key ({ url, token }), as the app gives every adapter.
export function createOpenCodeAgent({ env = process.env, fetchImpl, log, mcp = null, ...rest } = {}) {
  // The client takes only its timing options from the rest (the app also passes connection, db...).
  const timing = Object.fromEntries(Object.entries(rest).filter(([k]) => !['connection', 'settings', 'dataDir', 'db'].includes(k)));
  const s = openCodeSettings(env, { optional: true });
  const c = createOpenCode({ url: s.url, key: s.key, user: s.user, ...(fetchImpl ? { fetchImpl } : {}), ...(log ? { log } : {}), ...timing });
  if (mcp) c.useMcp(() => mcp());
  return {
    id: 'opencode',
    name: 'OpenCode',
    // core
    createSession: c.createSession,
    startRun: c.startRun,
    getRun: c.getRun,
    streamRun: c.streamRun,
    stopRun: c.stopRun,
    messages: c.messages,
    recentMessages: c.recentMessages,
    lastMessage: c.lastMessage,
    runEnded: c.runEnded,
    // capabilities
    steerRun: c.steerRun,
    forkSession: c.forkSession,
    renameSession: c.renameSession,
    deleteSession: c.deleteSession,
    session: c.session,
    // OpenCode-only
    gate: c.gate,
    outage: c.outage,
    // Where TechTeamUp's MCP server is and its key ({ url, token }): added to OpenCode through its API.
    useMcp: c.useMcp,
    ensureMcp: c.ensureMcp,
    // Admin settings > Agents: how it is connected, and new settings while running.
    connection: OPENCODE_CONNECTION,
    configure: c.configure,
  };
}

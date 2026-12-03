// The OpenClaw adapter (https://techteamup.com/docs/agent-adapters/): TechTeamUp's link to an
// OpenClaw Gateway through the Gateway's own WebSocket API (./client.js), nothing installed in
// OpenClaw.
//
// Settings: the Gateway's address and token are connected in Admin settings > Agents (kept
//   encrypted in the database). AGENT_URL and AGENT_KEY in the env file are read once into it at
//   start-up. OPENCLAW_AGENT (optional) names the OpenClaw agent that works the tasks; without it
//   the Gateway's default agent does.
//
// What it offers, and why the rest stays off:
//   steer        chat.send in steer mode hands the owner's words to the going turn
//   fork         sessions.create with fork copies a conversation
//   rename       sessions.patch sets the conversation's label in OpenClaw's own list
//   remove       sessions.delete
//   restarts     the Gateway's boot id changes when it restarts
//   sessionInfo  sessions.describe
//   labels       a one-off turn with only the labelling instructions, in a throwaway session
//   off: lostRuns (OpenClaw closes a run lost in a restart itself), subagents and the jobs
//   family (OpenClaw's helpers and automations have no stable outside shape to tie to tasks yet).
import { createOpenClaw } from './client.js';

export function openclawSettings(env = process.env, { optional = false } = {}) {
  const url = env.AGENT_URL || '';
  const key = env.AGENT_KEY || '';
  const missing = [!url && 'AGENT_URL (the OpenClaw Gateway address, e.g. http://127.0.0.1:18789)', !key && 'AGENT_KEY (the Gateway token)'].filter(Boolean);
  if (missing.length && !(optional && !url && !key)) throw new Error(`OpenClaw adapter: ${missing.join(' and ')} not set`);
  return { url, key, agentId: String(env.OPENCLAW_AGENT || '').trim() || null };
}

// How Admin settings > Agents connects an OpenClaw Gateway: its address and token, kept encrypted
// in the app's database, checked live before they are kept.
export const OPENCLAW_CONNECTION = Object.freeze({
  needs: "the OpenClaw Gateway's address and token",
  docs: 'https://techteamup.com/docs/connect-your-agent#openclaw',
  fields: [
    { name: 'url', label: 'Gateway address', required: true, placeholder: 'http://127.0.0.1:18789', help: 'Where your OpenClaw Gateway listens, the address its Control UI opens at. Port 18789 unless you changed it.' },
    { name: 'key', label: 'Gateway token', secret: true, required: true, help: 'Run openclaw gateway auth-token --show on the machine OpenClaw runs on, and paste what it prints.' },
  ],
  env: { url: ['AGENT_URL'], key: ['AGENT_KEY'] },
  // OpenClaw sets its MCP servers once for the whole Gateway, so a run can't carry its own
  // credential: a member run's key goes in the run's rules (https://techteamup.com/docs/security/#member-runs).
  runCredential: false,
  // TechTeamUp adds its own MCP server to OpenClaw through the Gateway's config API as soon as the
  // Gateway is connected, so there is nothing to paste.
  joinsItself: true,
  // For when it can't (an agent added before it was connected, or a Gateway that refuses config
  // changes): the one command that does the same by hand.
  joinHelp: ({ url, name }) => [
    'OpenClaw: TechTeamUp adds itself to your OpenClaw when you connect the Gateway. If it could not, run this on the machine OpenClaw runs on, with the token above in place of <the token>. OpenClaw picks it up straight away, no restart.',
    `openclaw mcp set ${name} '${JSON.stringify({ url, transport: 'streamable-http', headers: { Authorization: 'Bearer <the token>' } })}'`,
  ],
  async test(cfg, { WebSocketImpl } = {}) {
    const c = createOpenClaw({ url: cfg.url, key: cfg.key, ...(WebSocketImpl ? { WebSocketImpl } : {}), log: { log() {}, error() {}, warn() {} }, connectTimeoutMs: 15_000 });
    try {
      const d = await c.check();
      return { ok: true, message: `OpenClaw answered${d.version ? ` (version ${d.version})` : ''}.` };
    } catch (e) {
      const m = String(e.message || e);
      if (/AUTH|UNAUTHORIZED|token mismatch|unauthori/i.test(`${e.code || ''} ${m}`)) return { ok: false, message: 'OpenClaw is up but did not accept that token.' };
      if (/NOT_PAIRED|PAIRING/i.test(`${e.code || ''} ${m}`)) return { ok: false, message: 'OpenClaw wants to approve this connection first. On the machine OpenClaw runs on, run openclaw devices list, then openclaw devices approve with the request shown, and connect again.' };
      return { ok: false, message: `OpenClaw did not answer: ${m.replace(/^OpenClaw /, '')}`.slice(0, 300) };
    } finally {
      c.close();
    }
  },
});

// WebSocketImpl, log and the client's timing options are for tests.
export function createOpenClawAgent({ env = process.env, WebSocketImpl, log, ...timing } = {}) {
  const s = openclawSettings(env, { optional: true });
  const c = createOpenClaw({ url: s.url, key: s.key, agentId: s.agentId, ...(WebSocketImpl ? { WebSocketImpl } : {}), ...(log ? { log } : {}), ...timing });
  return {
    id: 'openclaw',
    name: 'OpenClaw',
    // core
    createSession: c.createSession,
    startRun: c.startRun,
    getRun: c.getRun,
    streamRun: c.streamRun,
    stopRun: c.stopRun,
    messages: c.messages,
    runEnded: c.runEnded,
    // capabilities
    steerRun: c.steerRun,
    forkSession: c.forkSession,
    renameSession: c.renameSession,
    deleteSession: c.deleteSession,
    instanceId: c.instanceId,
    session: c.session,
    complete: c.complete,
    // OpenClaw-only: TechTeamUp's MCP server added to the Gateway (see OPENCLAW_CONNECTION.joinsItself).
    joinWorkspace: c.joinWorkspace,
    gate: c.gate,
    outage: c.outage,
    // Admin settings > Agents: how it is connected, and new settings while running.
    connection: OPENCLAW_CONNECTION,
    configure: c.configure,
    close: c.close,
  };
}

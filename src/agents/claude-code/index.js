// The Claude Code adapter (https://techteamup.com/docs/agent-adapters/): TechTeamUp's link to
// Claude Code through Anthropic's own Claude Agent SDK (@anthropic-ai/claude-agent-sdk), nothing
// installed in or changed in Claude Code. Claude Code runs on the same machine as the app, as the
// same user, in its working folder; each run is one SDK query (./client.js).
//
// Settings (Admin settings > Agents, kept encrypted in the database):
//   Working folder   where Claude Code works and keeps its files (blank: claude-code beside the database)
//   Sign-in token    optional: a `claude setup-token` token or an Anthropic API key (blank: the
//                    Claude Code sign-in already on this machine)
//   Permissions      what it may do without asking: edit files in its folder (default) or anything
// Also in the env file (optional):
//   CLAUDE_CODE_MAX_RUNS     runs going at once, each a Claude Code process (default 4)
//   CLAUDE_CODE_MODEL        the model for runs (default: Claude Code's own default)
//   CLAUDE_CODE_LABEL_MODEL  the model that words steps (default haiku; "off" words them the app's way)
//
// TechTeamUp's MCP server is attached to every run by the SDK, with the run's own key, so there
// is no join step and a member run carries its own credential (runCredential).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from '../../spawner.js';
import { createClaudeCode, failureText } from './client.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

// Where Claude Code works when no folder is given: claude-code beside the app's database.
export const defaultFolder = (env = process.env, dataDir = null) => path.join(dataDir || path.dirname(env.DB_PATH || path.join(ROOT, 'data', 'techteamup.db')), 'claude-code');

const expandHome = (p) => String(p || '').trim().replace(/^~(?=$|\/)/, process.env.HOME || '~');

// The SDK, loaded the first time Claude Code is used (an install working with another agent never loads it).
export async function loadClaudeSdk() {
  try {
    return await import('@anthropic-ai/claude-agent-sdk');
  } catch (e) {
    throw Object.assign(new Error(`The Claude Agent SDK is not installed (${e.message}). Run npm ci --omit=dev --ignore-scripts in the app's folder.`), { unreachable: true });
  }
}

export const PERMISSION_CHOICES = [
  ['edits', 'Edit files in its folder'],
  ['full', 'Anything, commands too'],
];

// Settings as the client takes them, from a saved connection ({ url, key, mode }).
const settingsOf = (cfg, env, dataDir) => ({
  folder: path.resolve(expandHome(cfg?.url) || defaultFolder(env, dataDir)),
  token: String(cfg?.key || '').trim(),
  mode: cfg?.mode === 'full' ? 'full' : 'edits',
});

// How Admin settings > Agents connects Claude Code. Nothing is required: blank uses the folder
// beside the database and the sign-in already on this machine. No env names are read into it, so
// a new install is never connected before its owner says so.
export const CLAUDE_CODE_CONNECTION = Object.freeze({
  needs: 'a Claude sign-in, either on the machine TechTeamUp runs on or a token pasted here',
  fields: [
    { name: 'url', label: 'Working folder', placeholder: 'Blank: beside the database', help: "Where Claude Code works and keeps the files it makes, on the machine TechTeamUp runs on. It is made if it isn't there. Leave it blank for a claude-code folder beside TechTeamUp's database." },
    { name: 'key', label: 'Sign-in token or API key', secret: true, help: 'Leave it blank to use the Claude Code sign-in already on the machine TechTeamUp runs on. Or run claude setup-token on any computer and paste the token it gives (it uses your Claude plan), or paste an Anthropic API key (paid per use).' },
    { name: 'mode', label: 'Without asking, Claude Code may', type: 'select', default: 'edits', options: PERMISSION_CHOICES, help: "Nobody is there to say yes while it works. With Edit files in its folder it reads files and the web and changes files only in its working folder. With Anything, commands too it can also run commands (not allowed when TechTeamUp runs as root). Anything else it tries is refused and the task says so. Commands you already allow in your own Claude Code settings still run." },
  ],
  // The SDK takes MCP servers and their headers per run: a member run's key goes as that run's bearer.
  runCredential: true,
  // TechTeamUp attaches its MCP server to every run itself: nothing for the owner to paste.
  joinsItself: true,
  // Claude Code runs on the app's own machine, as the app's user.
  local: true,
  docs: 'https://techteamup.com/docs/connect-your-agent#claude-code',
  joinHelp: () => ['Claude Code connected in TechTeamUp needs none of this: TechTeamUp gives it the workspace\'s tools on every run, so there is nothing to add.'],
  // A real one-turn answer, with no tools, through the same sign-in and folder the runs will use.
  async test(cfg, { sdk = loadClaudeSdk, spawnImpl = spawn, env = process.env, dataDir = null } = {}) {
    const s = settingsOf(cfg, env, dataDir);
    try {
      await fs.promises.mkdir(s.folder, { recursive: true });
      await fs.promises.access(s.folder, fs.constants.W_OK);
    } catch (e) {
      return { ok: false, message: `TechTeamUp can't use ${s.folder} as Claude Code's working folder (${e.code || e.message}).` };
    }
    try {
      const c = createClaudeCode({ sdk, ...s, spawnImpl, log: { log() {}, error() {}, warn() {} } });
      const text = await c.oneOff({ system: 'You are checking a connection. Reply with the single word OK and nothing else.', user: 'Reply with OK.', model: 'haiku', timeoutMs: 80_000 });
      if (!String(text).trim()) return { ok: false, message: 'Claude Code started but gave no answer.' };
      return { ok: true, message: `Claude Code answered, ${s.token ? 'with the token given' : "with this machine's Claude Code sign-in"}. It works in ${s.folder}.` };
    } catch (e) {
      return { ok: false, message: (e.why || failureText(e.message)).slice(0, 300) };
    }
  },
});

// connection: the saved settings ({ url, key, mode }), or null before the owner connects it.
// mcp(): { url, token } of the app's MCP server and the agent's key. dataDir: the database's folder.
// sdk, spawnImpl, log and timing options are for tests.
export function createClaudeCodeAgent({ env = process.env, connection = null, mcp = null, dataDir = null, sdk = loadClaudeSdk, spawnImpl = spawn, log, ...rest } = {}) {
  const cfg = connection || (env.AGENT_URL || env.AGENT_KEY ? { url: env.AGENT_URL, key: env.AGENT_KEY } : null);
  const s = cfg ? settingsOf(cfg, env, dataDir) : { folder: '', token: '', mode: 'edits' };
  const labelModel = String(env.CLAUDE_CODE_LABEL_MODEL || 'haiku').trim();
  const c = createClaudeCode({ sdk, ...s, model: env.CLAUDE_CODE_MODEL || '', labelModel, mcp, spawnImpl, maxRuns: Math.max(1, Number(env.CLAUDE_CODE_MAX_RUNS) || 4), ...(log ? { log } : {}), ...rest });
  return {
    id: 'claude-code',
    name: 'Claude Code',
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
    renameSession: c.renameSession,
    deleteSession: c.deleteSession,
    session: c.session,
    ...(labelModel.toLowerCase() === 'off' ? {} : { complete: c.complete }),
    // Claude Code-only: the run queue and outage record.
    gate: c.gate,
    outage: c.outage,
    connection: CLAUDE_CODE_CONNECTION,
    // New settings from Admin settings > Agents, used from the next run.
    configure(next) {
      if (next) c.configure(settingsOf(next, env, dataDir));
    },
  };
}

// A new install, from first start to working (https://techteamup.com/docs/install/).
//
// Nothing has to be hand-written before the first start: the secrets the app needs (the MCP token,
// the push keys) are made once beside the database when the env file doesn't give them, the app's
// address falls back to what the owner saves in the setup, and the agent is connected on the page.
//
// Until there is an account owner, anyone who can reach the app could take it over by creating
// the first login, so the setup page asks for a one-time setup code. It is made on start, kept
// in setup-code beside the database (so a restart keeps the same link) and deleted once the owner
// exists. The install script prints the link with it, once, to the person installing; the service log
// prints the setup address and where the code file is, never the code. Opening the link swaps the
// code for a short-lived cookie (setupProof) and drops it from the address, so it is not left in
// browser history or a proxy's later log lines.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as webpush from 'web-push';
import { getMeta, setMeta } from './db.js';
import { dropFile } from './drop.js';
import { accountOwnerId } from './people.js';
import { dropEndSlashes } from './slashes.js';

const SECRET_MODE = 0o600;
const writeSecret = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode: SECRET_MODE });
  fs.chmodSync(file, SECRET_MODE);
};
const readIf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '');

// The MCP token and the Web Push keys: the env file's when it sets them (older installs), else
// made once and kept beside the database (mcp.token, vapid.json), 0600.
export function installSecrets({ env = process.env, dir = '.', log = console } = {}) {
  const out = { made: [] };
  out.mcpToken = String(env.MCP_TOKEN || '').trim();
  if (!out.mcpToken) {
    const file = path.join(dir, 'mcp.token');
    out.mcpToken = readIf(file);
    if (!out.mcpToken) {
      out.mcpToken = crypto.randomBytes(32).toString('base64url');
      writeSecret(file, `${out.mcpToken}\n`);
      out.made.push(file);
    }
  }
  if (env.VAPID_PUBLIC_KEY && env.VAPID_PRIVATE_KEY) out.vapid = { publicKey: env.VAPID_PUBLIC_KEY, privateKey: env.VAPID_PRIVATE_KEY };
  else {
    const file = path.join(dir, 'vapid.json');
    try {
      const k = JSON.parse(readIf(file) || 'null');
      if (k?.publicKey && k?.privateKey) out.vapid = { publicKey: k.publicKey, privateKey: k.privateKey };
    } catch {
      // unreadable: made again below
    }
    if (!out.vapid) {
      const k = webpush.generateVAPIDKeys();
      out.vapid = { publicKey: k.publicKey, privateKey: k.privateKey };
      writeSecret(file, `${JSON.stringify(out.vapid)}\n`);
      out.made.push(file);
    }
  }
  if (out.made.length) log.log(`made on first start: ${out.made.join(', ')} (keep them with the database backups)`);
  return out;
}

// The app's public address, used in links in alerts and in the agent's instructions:
// APP_BASE_URL in the env file when set, else the one saved in the setup, else this host on its port.
// The seed file a new install starts from: SEED_PATH, else seed.json in this install's own config
// folder, else the plain default (Work and Personal). The install script writes CONFIG_DIR (the folder
// it made for --name); a hand-made install can give TTU_NAME instead; with neither it is
// ~/.config/techteamup, so a second install never reads another install's seed.
const INSTALL_NAME = /^[a-z][a-z0-9-]{0,39}$/;
export function seedPathOf({ env = process.env, home = os.homedir(), root = '.', exists = fs.existsSync } = {}) {
  const name = INSTALL_NAME.test(env.TTU_NAME || '') ? env.TTU_NAME : 'techteamup';
  const configDir = env.CONFIG_DIR || path.join(home, '.config', name);
  return [env.SEED_PATH, path.join(configDir, 'seed.json'), path.join(root, 'seed', 'seed.default.json')].find((f) => f && exists(f));
}

export function baseUrlOf(db, env = process.env) {
  const fromEnv = String(env.APP_BASE_URL || '').trim();
  if (fromEnv) return { url: dropEndSlashes(fromEnv), from: 'env' };
  const saved = getMeta(db, 'base_url');
  if (saved) return { url: saved, from: 'setup' };
  return { url: `http://localhost:${Number(env.PORT || 3140)}`, from: 'default' };
}

// An address the owner typed or the browser gave: its origin only (scheme, host, port).
export function cleanBaseUrl(input) {
  let u;
  try {
    u = new URL(String(input || '').trim());
  } catch {
    throw Object.assign(new Error('The address must be a full web address, like https://tasks.example.com.'), { status: 400 });
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw Object.assign(new Error('The address must start with http:// or https://.'), { status: 400 });
  return u.origin;
}

export function saveBaseUrl(db, input) {
  const url = cleanBaseUrl(input);
  setMeta(db, 'base_url', url);
  return url;
}

// The one-time setup code (see the top of this file). Returns null once there is an owner.
export function setupCode(db, { dir = '.' } = {}) {
  const file = path.join(dir, 'setup-code');
  if (accountOwnerId(db)) {
    if (fs.existsSync(file)) dropFile(file);
    return null;
  }
  let code = readIf(file);
  if (!/^[A-Z2-9]{12}$/.test(code)) {
    // No look-alike letters or digits (0/O, 1/I/L): it may be typed from a log on a phone.
    const ABC = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
    code = Array.from(crypto.randomBytes(12), (b) => ABC[b % ABC.length]).join('');
    writeSecret(file, `${code}\n`);
  }
  return code;
}

// The service log's line on each start while there is no owner: the address and the code's file.
export const setupLogLine = ({ baseUrl, file }) => `first-run setup: open ${dropEndSlashes(String(baseUrl))}/setup with the link the install printed; its one-time code is in ${file}`;

// Proof that this browser opened the setup link with the right code, for the setup cookie: when it
// runs out and an HMAC keyed with the code itself, so it is worth nothing once the code is used up.
export const SETUP_PROOF_MS = 30 * 60_000;
const proofMac = (code, exp) => crypto.createHmac('sha256', String(code)).update(`techteamup-setup:${exp}`).digest('base64url');
export const setupProof = (code, now = Date.now()) => {
  const exp = now + SETUP_PROOF_MS;
  return `${exp}.${proofMac(code, exp)}`;
};
export function proofOk(proof, code, now = Date.now()) {
  if (!code || typeof proof !== 'string') return false;
  const m = proof.match(/^(\d{1,15})\.([\w-]{43})$/);
  if (!m || Number(m[1]) < now || Number(m[1]) > now + SETUP_PROOF_MS) return false;
  const a = Buffer.from(m[2]);
  const b = Buffer.from(proofMac(code, m[1]));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function codeOk(given, code) {
  if (!code) return false;
  const a = Buffer.from(String(given || '').trim().toUpperCase().replace(/[\s-]/g, ''));
  const b = Buffer.from(code);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// The first time the agent reached the workspace through MCP (the join instruction worked).
export function markJoined(db) {
  if (!getMeta(db, 'agent_joined_at')) setMeta(db, 'agent_joined_at', new Date().toISOString());
}

// An install that was in use before the setup existed has nothing to set up.
export function markOlderInstallSetUp(db) {
  if (getMeta(db, 'setup_done') || !accountOwnerId(db)) return false;
  if (!db.prepare('SELECT 1 FROM tasks LIMIT 1').get()) return false;
  setMeta(db, 'setup_done', 'in use before the setup');
  return true;
}

// The alerts step answered without a device or Telegram ("Just use the app"), and the setup finished
// or hidden. Either can be undone by opening the setup again; nothing else depends on them.
export const chooseAlerts = (db, how) => setMeta(db, 'setup_alerts_chosen', String(how));
export const finishSetup = (db) => setMeta(db, 'setup_done', new Date().toISOString());

// Where the quick setup stands. Each step can be skipped and done later; done = the owner finished
// or skipped the last step.
// selfJoin: the app gives its kind of agent the workspace's tools itself, so there is nothing to send it.
export function setupState(db, { agentOn = false, alertsOn = false, selfJoin = false } = {}) {
  const joinedAt = getMeta(db, 'agent_joined_at') || '';
  const steps = {
    owner: !!accountOwnerId(db),
    agent: !!agentOn,
    alerts: !!alertsOn || !!getMeta(db, 'setup_alerts_chosen'),
    join: !!joinedAt || !!selfJoin,
  };
  return { steps, joinedAt, done: !!getMeta(db, 'setup_done'), left: Object.values(steps).filter((x) => !x).length };
}

// What the owner pastes to their agent so it joins the workspace: where the workspace's tools are
// (its MCP endpoint and token) and how to check it worked. Written for any agent that can take
// MCP servers; the agent's adapter can add how its own kind of agent does it (connection.joinHelp).
export function joinInstruction({ baseUrl, token, appName = 'TechTeamUp', joinHelp = null }) {
  const url = `${dropEndSlashes(String(baseUrl))}/mcp`;
  const own = typeof joinHelp === 'function' ? joinHelp({ url, name: 'techteamup', tokenVar: 'TECHTEAMUP_MCP_TOKEN' }) : [];
  return [
    `Please join my ${appName} workspace, where we'll keep our work as tasks. It is an MCP server:`,
    `- URL: ${url}`,
    `- Every request needs the header: Authorization: Bearer ${token}`,
    '',
    'Add it to your MCP servers under the name "techteamup" (a streamable HTTP server with that URL and header), keeping the token as a secret rather than in plain config.',
    ...own,
    '',
    `Then call its task_list tool to check you can see the workspace, and tell me whether it worked. From then on, when I ask you for real work, file it in ${appName} with task_create.`,
  ].join('\n');
}

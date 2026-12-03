// The keys agents use to reach the app: the MCP key (the main agent: MCP, file downloads, the run
// line and urgent requests) and the helper key for urgent requests only (URGENT_TOKEN).
//
// Each key works for the whole account, because the agent works for the account
// (https://techteamup.com/docs/agent-adapters/#key). If one leaks, an admin replaces it in Admin settings >
// Agents: the new key is made here, kept where the app keeps its keys (mcp.token / urgent.token
// beside the database, readable by the app's user only), and the old one stops working at once,
// with no restart. A key replaced in the app also wins over the env file's at the next start.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getMeta, setMeta } from './db.js';

const FILES = { mcp: 'mcp.token', urgent: 'urgent.token' };
const ISSUED = { mcp: 'mcp_key_issued_at', urgent: 'urgent_key_issued_at' };

const readIf = (file) => {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
};

// Written to a new file then moved over the old one, so a reader never sees half a key.
function writeKey(file, key) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${key}\n`, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

export const newKey = () => crypto.randomBytes(32).toString('base64url');

// dir: where the database is (null keeps keys in memory only). mcp / urgent: the keys the app
// started with (the env file's, else mcp.token's). db: notes when a key was replaced in the app.
export function createAgentKeys({ dir = null, db = null, mcp = '', urgent = '', log = null } = {}) {
  const now = { mcp: String(mcp || '').trim(), urgent: String(urgent || '').trim() };
  if (dir && db) {
    for (const kind of Object.keys(FILES)) {
      if (!getMeta(db, ISSUED[kind])) continue;
      const kept = readIf(path.join(dir, FILES[kind]));
      if (kept && kept !== now[kind]) {
        now[kind] = kept;
        log?.log?.(`${kind === 'mcp' ? 'MCP' : 'helper'} key: using the one issued in the app (${FILES[kind]}), not the env file's`);
      }
    }
  }
  function reissue(kind) {
    if (!FILES[kind]) throw new Error(`No key called ${kind}.`);
    if (kind === 'urgent' && !now.urgent) throw Object.assign(new Error('No helper key is set up, so there is none to replace.'), { status: 400 });
    const key = newKey();
    if (dir) writeKey(path.join(dir, FILES[kind]), key);
    if (db) setMeta(db, ISSUED[kind], new Date().toISOString());
    now[kind] = key;
    return key;
  }
  return { mcp: () => now.mcp, urgent: () => now.urgent, reissue, file: (kind) => (dir ? path.join(dir, FILES[kind]) : null) };
}

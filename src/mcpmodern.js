// MCP 2026-07-28, the version without a handshake or sessions
// (https://modelcontextprotocol.io/specification/2026-07-28/). The SDK in use answers the versions that
// start with `initialize`, and a client that speaks only the newer one could not connect. Such a client
// names its version in every request's _meta and repeats the version, the method and the tool in headers.
// This checks those, hands the same message to the same server, and adds the fields the newer version
// asks for. Both kinds of client use the same address: how a request arrives says which rules it gets.

import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';

export const MODERN = '2026-07-28';
const META = 'io.modelcontextprotocol/';

export const isModern = (headers, msg) => headers['mcp-protocol-version'] === MODERN || (!!msg && !Array.isArray(msg) && msg.params?._meta?.[`${META}protocolVersion`] !== undefined);

function headerText(headers, name) {
  const raw = String(headers[name] ?? '').trim();
  const encoded = raw.startsWith('=?base64?') && raw.endsWith('?=') ? raw.slice(9, -2) : null;
  return encoded === null ? raw : Buffer.from(encoded, 'base64').toString('utf8');
}

// What is wrong with the request, or null. A proxy may act on the headers, so they have to say what the body says.
function problem(headers, msg) {
  const refuse = (code, message, data) => ({ status: 400, body: { jsonrpc: '2.0', id: msg?.id ?? null, error: { code, message, ...(data ? { data } : {}) } } });
  if (!msg || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return refuse(-32600, 'Send one JSON-RPC 2.0 request at a time.');
  if (msg.id === undefined) return null; // a notification: nothing to answer
  const meta = msg.params?._meta || {};
  const version = String(meta[`${META}protocolVersion`] ?? '');
  if (!version || typeof meta[`${META}clientCapabilities`] !== 'object') return refuse(-32602, `Every request needs ${META}protocolVersion and ${META}clientCapabilities in _meta.`);
  if (headerText(headers, 'mcp-protocol-version') !== version) return refuse(-32020, "Header mismatch: MCP-Protocol-Version isn't the version in the body.");
  if (version !== MODERN) return refuse(-32022, 'Unsupported protocol version', { supported: [MODERN, ...SUPPORTED_PROTOCOL_VERSIONS], requested: version });
  if (headerText(headers, 'mcp-method') !== msg.method) return refuse(-32020, "Header mismatch: Mcp-Method isn't the method in the body.");
  if (msg.method === 'tools/call' && headerText(headers, 'mcp-name') !== String(msg.params?.name ?? '')) return refuse(-32020, "Header mismatch: Mcp-Name isn't the tool in the body.");
  return null;
}

// One request's answer: { status, body } (no body for a notification). server: the one the older
// versions get, with what it says about itself in `about`.
export async function answerModern(headers, msg, server) {
  const { info, instructions } = server.about;
  const wrong = problem(headers, msg);
  if (wrong) return wrong;
  if (msg.id === undefined) return { status: 202, body: null };
  // A list is private to the key that asked: another key may see other tools.
  const done = (result, list) => ({ status: 200, body: { jsonrpc: '2.0', id: msg.id, result: { resultType: 'complete', ...result, ...(list ? { ttlMs: 300_000, cacheScope: 'private' } : {}), _meta: { [`${META}serverInfo`]: info } } } });
  if (msg.method === 'server/discover') return done({ supportedVersions: [MODERN, ...SUPPORTED_PROTOCOL_VERSIONS], capabilities: { tools: {} }, instructions }, true);
  if (!['tools/list', 'tools/call'].includes(msg.method)) return { status: 404, body: { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Method ${msg.method} isn't supported.` } } };
  const [ours, theirs] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(theirs);
    const reply = await new Promise((resolve, reject) => {
      ours.onmessage = (m) => m.id === msg.id && resolve(m);
      ours.onclose = () => reject(new Error('closed before answering'));
      ours.start().then(() => ours.send(msg)).catch(reject);
    });
    return reply.error ? { status: 200, body: reply } : done(reply.result, msg.method === 'tools/list');
  } finally {
    await server.close();
  }
}

// One connection to a Codex app-server (openai/codex, `codex app-server --listen ws://IP:PORT`):
// JSON-RPC 2.0 over a WebSocket, with the server's capability token as a bearer. Everything that
// knows the wire lives here; ./index.js turns it into TechTeamUp's adapter.
//
// The app-server is marked experimental by OpenAI. This client was written and tested against
// Codex MIN_CODEX; an older one is refused with a message saying so, and a method the server does
// not know is reported as a protocol mismatch rather than a fault of the request.
import http from 'node:http';
import https from 'node:https';
import crypto from 'node:crypto';

export const MIN_CODEX = '0.173.0';

// "1.2.3" compared as numbers. Pre-release tails are ignored.
export function olderThan(v, min) {
  const p = (s) => String(s).split(/[.-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0);
  const a = p(v);
  const b = p(min);
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

// The Codex version in initialize's userAgent ("<client>/0.173.0 (Ubuntu ...) ...").
export const versionOf = (userAgent) => (String(userAgent || '').match(/\/(\d+\.\d+\.\d+)/) || [])[1] || null;

const unreachable = (msg, cause) => Object.assign(new Error(msg, cause ? { cause } : undefined), { unreachable: true });

// A JSON-RPC error from the server as an Error the app understands: a thread Codex no longer has
// is gone (known and permanent), a method it doesn't know is a protocol mismatch.
export function rpcError(method, err) {
  const msg = String(err?.message || 'error');
  const e = new Error(`Codex ${method} failed: ${msg.slice(0, 400)}`);
  e.code = err?.code;
  if (/no rollout found|thread not found|unknown thread|thread .* (?:was )?deleted|archived thread/i.test(msg)) {
    e.gone = true;
    e.status = 404;
  } else if (err?.code === -32601 || /unknown variant `/.test(msg)) {
    e.message = `This Codex app-server does not know ${method}: TechTeamUp needs Codex ${MIN_CODEX} or later (npm install -g @openai/codex@latest), and the app-server's protocol is still marked experimental, so a newer one may have changed it.`;
    e.mismatch = true;
    e.status = 501;
  } else if (/serverShuttingDown/.test(JSON.stringify(err?.data || ''))) {
    e.unreachable = true;
  }
  return e;
}

// What we answer when the server asks us something (an approval, a question for the user). Runs
// are started with approvals off, so these should not come; if they do, nothing waits on a person
// who is not there: commands, file changes and extra permissions are declined, MCP forms cancelled.
export function answerFor(method) {
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') return { result: { decision: 'decline' } };
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') return { result: { decision: 'denied' } };
  if (method === 'item/permissions/requestApproval') return { result: { permissions: {}, scope: 'turn' } };
  if (method === 'mcpServer/elicitation/request') return { result: { action: 'cancel', content: null, _meta: null } };
  if (method === 'item/tool/requestUserInput') return { result: { answers: {} } };
  return { error: { code: -32601, message: `TechTeamUp does not handle ${method}` } };
}

// The HTTP status the server gives a WebSocket upgrade with this token: 101 accepted, 401 the
// token refused, else whatever it said. Used only to say clearly why a connection failed.
export function upgradeStatus(url, token, timeoutMs = 5000) {
  return new Promise((resolve) => {
    let u;
    try {
      u = new URL(String(url).replace(/^ws/, 'http'));
    } catch {
      return resolve({ error: 'not a ws:// address' });
    }
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request(u, { headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64'), Authorization: `Bearer ${token}` }, timeout: timeoutMs });
    req.on('upgrade', (res, socket) => {
      socket.destroy();
      resolve({ status: res.statusCode });
    });
    req.on('response', (res) => {
      res.resume();
      resolve({ status: res.statusCode });
    });
    req.on('timeout', () => req.destroy(new Error('no answer in time')));
    req.on('error', (e) => resolve({ error: e.code || e.message }));
    req.end();
  });
}

// url, key: the app-server's ws:// address and capability token. WebSocketImpl: the WebSocket
// class (Node 22's own; it takes { headers }). onNotify(msg): every notification the server sends.
export function createCodexConnection({ url, key, WebSocketImpl = globalThis.WebSocket, onNotify = () => {}, onClose = () => {}, clientVersion = 'dev', callTimeoutMs = 60_000, connectTimeoutMs = 15_000 }) {
  let ws = null;
  let ready = null;
  let nextId = 0;
  const pending = new Map();
  let info = null;
  let warnings = [];

  function fail(err) {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    pending.clear();
  }

  function send(obj) {
    ws.send(JSON.stringify(obj));
  }

  function connect() {
    if (ready) return ready;
    if (!url) return Promise.reject(Object.assign(unreachable('No agent connected yet: connect it in Admin settings > Agents.'), { notConnected: true }));
    ready = new Promise((resolve, reject) => {
      let opened = false;
      let sock;
      try {
        sock = new WebSocketImpl(url, { headers: { Authorization: `Bearer ${key}` } });
      } catch (e) {
        ready = null;
        return reject(unreachable(`Codex app-server address ${url} is not usable: ${e.message}`, e));
      }
      ws = sock;
      const timer = setTimeout(() => {
        try {
          sock.close();
        } catch {
          // already closed
        }
        if (ready) ready = null;
        reject(unreachable(`Codex app-server at ${url} did not answer within ${Math.round(connectTimeoutMs / 1000)}s`));
      }, connectTimeoutMs);
      sock.onmessage = (m) => {
        let d;
        try {
          d = JSON.parse(typeof m.data === 'string' ? m.data : Buffer.from(m.data).toString('utf8'));
        } catch {
          return;
        }
        if (d.method && d.id != null) {
          // A request from the server (approvals, questions): answered at once.
          const a = answerFor(d.method);
          try {
            send({ jsonrpc: '2.0', id: d.id, ...a });
          } catch {
            // connection gone
          }
          return;
        }
        if (d.id != null && pending.has(d.id)) {
          const p = pending.get(d.id);
          pending.delete(d.id);
          clearTimeout(p.timer);
          if (d.error) p.reject(rpcError(p.method, d.error));
          else p.resolve(d.result);
          return;
        }
        if (d.method) {
          if (d.method === 'configWarning' && d.params?.summary) warnings.push(String(d.params.summary));
          try {
            onNotify(d);
          } catch {
            // a listener's fault is its own
          }
        }
      };
      sock.onerror = () => {};
      sock.onclose = () => {
        clearTimeout(timer);
        const was = ws === sock;
        if (was) {
          ws = null;
          ready = null;
        }
        const err = unreachable(opened ? `Codex app-server at ${url} closed the connection` : `Could not connect to the Codex app-server at ${url}`);
        fail(err);
        if (!opened) reject(err);
        if (was && opened) onClose(err);
      };
      sock.onopen = async () => {
        opened = true;
        try {
          warnings = [];
          const r = await rawCall('initialize', { clientInfo: { name: 'techteamup', title: 'TechTeamUp', version: clientVersion }, capabilities: null });
          const version = versionOf(r?.userAgent);
          if (version && olderThan(version, MIN_CODEX)) {
            const e = new Error(`Codex ${version} is older than TechTeamUp supports: update it to ${MIN_CODEX} or later (npm install -g @openai/codex@latest), then restart its app-server.`);
            e.mismatch = true;
            throw e;
          }
          send({ jsonrpc: '2.0', method: 'initialized' });
          info = { version, codexHome: r?.codexHome || null, userAgent: r?.userAgent || '' };
          clearTimeout(timer);
          resolve(info);
        } catch (e) {
          clearTimeout(timer);
          ready = null;
          try {
            sock.close();
          } catch {
            // already closed
          }
          reject(e);
        }
      };
    });
    // A failed connect is not kept: the next call tries again.
    ready.catch(() => {});
    return ready;
  }

  function rawCall(method, params, timeoutMs = callTimeoutMs) {
    return new Promise((resolve, reject) => {
      if (!ws) return reject(unreachable(`Codex app-server at ${url} is not connected`));
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Object.assign(unreachable(`Codex ${method} got no answer within ${Math.round(timeoutMs / 1000)}s`), { name: 'TimeoutError' }));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      try {
        send({ jsonrpc: '2.0', id, method, params });
      } catch (e) {
        clearTimeout(timer);
        pending.delete(id);
        reject(unreachable(`Codex app-server at ${url}: ${e.message}`, e));
      }
    });
  }

  return {
    connect,
    async call(method, params = {}, timeoutMs = callTimeoutMs) {
      await connect();
      return rawCall(method, params, timeoutMs);
    },
    info: () => info,
    warnings: () => warnings.slice(),
    connected: () => !!ws && !!info,
    close() {
      const s = ws;
      ws = null;
      ready = null;
      fail(unreachable('closed'));
      try {
        s?.close();
      } catch {
        // already closed
      }
    },
  };
}

// Idle keep-alive sockets must outlive the reverse proxy's pool.
// tailscale serve (Go http.Transport, ~90s idle) reuses idle upstream sockets; Node's
// default 5s keepAliveTimeout closed them first, so a tap written onto a closing socket
// came back as a proxy 502 although the server did the work.
import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import express from 'express';
import { listen, KEEP_ALIVE_MS, HEADERS_TIMEOUT_MS } from '../src/server.js';

const PROXY_IDLE_MS = 90_000;

function request(socket, path) {
  return new Promise((resolve, reject) => {
    let buf = '';
    const onData = (d) => {
      buf += d.toString();
      if (/\r\n\r\n/.test(buf) && buf.endsWith('ok')) done(null, buf);
    };
    const onClose = () => done(new Error('socket closed by server'));
    const done = (err, v) => {
      socket.off('data', onData);
      socket.off('close', onClose);
      socket.off('error', onClose);
      err ? reject(err) : resolve(v);
    };
    socket.on('data', onData);
    socket.on('close', onClose);
    socket.on('error', onClose);
    socket.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: keep-alive\r\n\r\n`);
  });
}

test('server timeouts sit above the proxy idle timeout', () => {
  assert.ok(KEEP_ALIVE_MS > PROXY_IDLE_MS, `keepAliveTimeout ${KEEP_ALIVE_MS} must exceed ${PROXY_IDLE_MS}`);
  assert.ok(HEADERS_TIMEOUT_MS > KEEP_ALIVE_MS);
});

test('an idle keep-alive socket is still usable after 6s, as the proxy expects', async () => {
  const app = express();
  app.get('/ping', (_req, res) => res.type('text').send('ok'));
  const server = await new Promise((resolve) => {
    const s = listen(app, 0, '127.0.0.1', () => resolve(s));
  });
  assert.equal(server.keepAliveTimeout, KEEP_ALIVE_MS);
  assert.equal(server.headersTimeout, HEADERS_TIMEOUT_MS);
  const socket = net.connect(server.address().port, '127.0.0.1');
  await new Promise((r) => socket.once('connect', r));
  try {
    assert.match(await request(socket, '/ping'), /^HTTP\/1\.1 200/);
    await new Promise((r) => setTimeout(r, 6000));
    assert.equal(socket.destroyed, false, 'server closed the idle socket before the proxy would');
    assert.match(await request(socket, '/ping'), /^HTTP\/1\.1 200/);
  } finally {
    socket.destroy();
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  }
});

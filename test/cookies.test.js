import test from 'node:test';
import assert from 'node:assert/strict';
import { portSuffix, cookieName } from '../src/cookies.js';
import { names } from '../src/names.js';
import { COOKIE, createAuth, setOwner } from '../src/auth.js';
import { openDb } from '../src/db.js';

// A second install on the same host name with its own port must not share the
// first install's cookies (browsers don't separate cookies by port).
test('an install on its own port adds the port to its cookie names', () => {
  assert.equal(portSuffix('https://tasks.example.com'), '');
  assert.equal(portSuffix('https://tasks.example.com:443'), '');
  assert.equal(portSuffix('https://tasks.example.com/'), '');
  assert.equal(portSuffix('https://tasks.example.com:8443'), '_8443');
  assert.equal(portSuffix('http://127.0.0.1:3160'), '_3160');
  assert.equal(portSuffix(''), '');
  assert.equal(portSuffix('not a url'), '');
});

test('signing in to a second install on another port leaves the first one signed in', async (t) => {
  const before = names.baseUrl;
  t.after(() => { names.baseUrl = before; });
  const db = openDb(':memory:');
  await setOwner(db, 'owner@example.com', 'a long enough password');
  const auth = createAuth({ db, delayMs: 0 });
  const login = async () => {
    const headers = {};
    const res = { setHeader: (k, v) => { headers[k] = v; } };
    const r = await auth.login({ ip: '127.0.0.1', headers: {} }, res, 'owner@example.com', 'a long enough password');
    assert.equal(r.ok, true);
    return headers['Set-Cookie'];
  };

  names.baseUrl = 'https://tasks.example.com';
  assert.equal(cookieName(COOKIE), 'ttu_session');
  assert.match(await login(), /^ttu_session=/);

  names.baseUrl = 'https://tasks.example.com:8443';
  assert.equal(cookieName(COOKIE), 'ttu_session_8443');
  const set = await login();
  assert.match(set, /^ttu_session_8443=/);
  // The session is read back from its own cookie only.
  const token = set.split(';')[0].split('=')[1];
  assert.ok(auth.session({ headers: { cookie: `ttu_session_8443=${token}` } }));
  assert.equal(auth.session({ headers: { cookie: `ttu_session=${token}` } }), null);
});

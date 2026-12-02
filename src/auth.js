import argon2 from 'argon2';
import crypto from 'node:crypto';
import { cookieName, secureAttr } from './cookies.js';
import { accountOwnerId, insertPerson, person, validEmail } from './people.js';

// Logins for the account's people (several people; before that one owner). Sessions are random tokens in an HttpOnly,
// Secure, SameSite=Lax cookie (stored hashed) with a 30-day sliding expiry
// (cut from 90 days in a security review).
// Failed logins are slowed down and then locked for a while. State-changing
// requests must come from this site (Origin check).

export const COOKIE = 'ttu_session';
const DAY = 86400_000;
const SESSION_MS = 30 * DAY;
const SLIDE_MS = DAY; // refresh the expiry at most once a day
const LOCK_AFTER = 5; // failed tries from one address
const LOCK_AFTER_ACCOUNT = 10; // failed tries at one account, from anywhere
const LOCK_MS = 15 * 60_000;
const WINDOW_MS = 15 * 60_000;
const PRUNE_MS = 60_000;
const MAX_TRACKED = 10_000;

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

export const hashPassword = (pw) => argon2.hash(pw, { type: argon2.argon2id });

// Paths that work without a login: the MCP endpoint and routine runs asking for a run slot
// (each checks its own Bearer token), the
// version check, and what the login page and installed app need to load.
const PUBLIC = [/^\/login$/, /^\/mcp$/, /^\/api\/slots\/routine(\/beat|\/release)?$/, /^\/api\/urgent(\/\d+(\/(cancel|report))?)?$/, /^\/api\/version$/, /^\/api\/voice\//, /^\/healthz$/, /^\/manifest\.webmanifest$/, /^\/sw\.js$/, /^\/favicon\.ico$/, /^\/static\//, /^\/fonts\//];
// Requests from page scripts get a 401 instead of a redirect to the login page.
const API = [/^\/api\/errors$/, /^\/api\/usage$/, /^\/api\/hold$/, /^\/files\//, /^\/live-list$/, /^\/events$/, /^\/inbox$/, /^\/ask(\/|$)/, /^\/later(\/|$)/, /^\/push\//, /^\/urgent$/, /^\/u\/\d+\/answer$/, /\/(partial|pane|live|message)$/];

const checkPassword = (password) => {
  if (String(password || '').length < 12) throw new Error('The password must be at least 12 characters.');
};

// Sets (or resets) the account owner's login: their email and password. Everyone else keeps their
// login (this used to empty the users table). A new password signs out the owner's own
// devices only. With no owner yet, the person with that email (or a new one) becomes the owner.
export function setOwner(db, email, password) {
  const e = String(email || '').trim().toLowerCase();
  if (!validEmail(e)) throw new Error('A valid email is required.');
  checkPassword(password);
  return hashPassword(password).then((hash) => {
    db.transaction(() => {
      const owner = accountOwnerId(db);
      const other = db.prepare('SELECT id FROM users WHERE email = ?').get(e);
      if (owner) {
        if (other && other.id !== owner) throw new Error(`${e} is already another person's login.`);
        db.prepare("UPDATE users SET email = ?, pass_hash = ?, role = 'admin' WHERE id = ?").run(e, hash, owner);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(owner);
      } else if (other) {
        db.prepare("UPDATE users SET pass_hash = ?, role = 'admin' WHERE id = ?").run(hash, other.id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(other.id);
        db.prepare('UPDATE accounts SET owner_user_id = ? WHERE id = 1').run(other.id);
      } else {
        const id = insertPerson(db, { email: e, role: 'admin', passHash: hash });
        db.prepare('UPDATE accounts SET owner_user_id = ? WHERE id = 1').run(id);
      }
    })();
  });
}

// A new person (an admin adds them): their own login, admin or member.
export async function addPerson(db, { email, name = '', role = 'member', password }) {
  checkPassword(password);
  if (!validEmail(email)) throw new Error('A valid email is required.');
  return insertPerson(db, { email, name, role, passHash: await hashPassword(password) });
}

// A person's new password (an admin resets it): signs out their devices.
export async function setPassword(db, id, password) {
  checkPassword(password);
  if (!person(db, id)) throw new Error('No such person.');
  const hash = await hashPassword(password);
  db.transaction(() => {
    db.prepare('UPDATE users SET pass_hash = ? WHERE id = ?').run(hash, id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
  })();
}

// A cookie whose value can't be decoded (a stray %E0 from another app on the host) is skipped:
// it threw here, so every page answered 500 for that browser and the call socket crashed the app.
export function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i <= 0) continue;
    try {
      out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* not a cookie this app set: skipped */
    }
  }
  return out;
}

// publicOrigin: the app's public address when one is set (APP_BASE_URL or the setup's), else null;
// a function, as the setup can change it while the app runs.
export function createAuth({ db, log = console, delayMs = 1000, now = () => Date.now(), bearer = '', publicOrigin = () => null, verify = (hash, pw) => argon2.verify(hash, pw) }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const hasOwner = () => !!db.prepare('SELECT 1 FROM users LIMIT 1').get();

  // Failed tries, per visitor address and per account. A try is counted from the moment it starts
  // (pending), so tries sent all at once can't each get a password check before the lock; old
  // entries are let go, so the maps never grow without end.
  function limiter(limit, what) {
    const map = new Map(); // key -> { times: [], lockedUntil, pending }
    let prunedAt = 0;
    const fresh = (f) => (f.times = f.times.filter((t) => t > now() - WINDOW_MS));
    const minsLeft = (f) => Math.max(1, Math.ceil((f.lockedUntil - now()) / 60000));
    function prune() {
      if (now() - prunedAt < PRUNE_MS && map.size < MAX_TRACKED) return;
      prunedAt = now();
      for (const [k, f] of map) if (f.lockedUntil <= now() && !f.pending && !fresh(f).length) map.delete(k);
      // Still too many (a flood of new addresses): the oldest go first.
      for (const k of map.keys()) {
        if (map.size <= MAX_TRACKED) break;
        map.delete(k);
      }
    }
    return {
      // A try starting: the minutes to wait when it may not, else 0 (and the try is counted).
      begin(key) {
        prune();
        const f = map.get(key) || { times: [], lockedUntil: 0, pending: 0 };
        if (f.lockedUntil > now()) return minsLeft(f);
        if (fresh(f).length + f.pending >= limit) return 1;
        f.pending++;
        map.set(key, f);
        return 0;
      },
      // The try's answer: a success clears the key, a failure counts toward its lock.
      end(key, ok) {
        const f = map.get(key);
        if (!f) return;
        f.pending = Math.max(0, f.pending - 1);
        if (ok) {
          f.times = [];
          if (!f.pending) map.delete(key);
          return;
        }
        fresh(f).push(now());
        if (f.times.length >= limit) {
          f.lockedUntil = now() + LOCK_MS;
          f.times = [];
          log.log(`login locked for ${what === 'address' ? key : 'an account'} after ${limit} failed attempts`);
        }
      },
      // A try that never got as far as a check (refused by the other lock).
      cancel(key) {
        const f = map.get(key);
        if (f) f.pending = Math.max(0, f.pending - 1);
      },
      size: () => (prune(), map.size),
    };
  }
  const byAddress = limiter(LOCK_AFTER, 'address');
  const byAccount = limiter(LOCK_AFTER_ACCOUNT, 'account');
  const tooMany = (mins) => ({ ok: false, status: 429, error: `Too many attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.` });
  // An email with no login gets the same password check (against a hash of nothing anyone knows),
  // so how long the answer takes doesn't say which emails have a login.
  let dummy = null;
  const dummyHash = () => (dummy ||= hashPassword(crypto.randomBytes(24).toString('base64url')));

  // Sessions made under the old 90-day rule are capped to 30 days from now, never
  // ended early: nobody is signed out by the change, and a device in use slides on.
  db.prepare('UPDATE sessions SET expires_at = ? WHERE expires_at > ?').run(now() + SESSION_MS, now() + SESSION_MS);

  function cookie(res, token, maxAgeMs) {
    res.setHeader('Set-Cookie', `${cookieName(COOKIE)}=${token}; Path=/; HttpOnly;${secureAttr()} SameSite=Lax; Max-Age=${Math.floor(maxAgeMs / 1000)}`);
  }

  function session(req, res) {
    const token = parseCookies(req.headers.cookie)[cookieName(COOKIE)];
    if (!token) return null;
    const row = db.prepare('SELECT s.*, u.email, u.name, u.role FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?').get(sha(token));
    if (!row) return null;
    if (row.expires_at < now()) {
      db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(row.token_hash);
      return null;
    }
    // Sliding expiry: in use means it keeps going.
    if (res && row.expires_at - now() < SESSION_MS - SLIDE_MS) {
      db.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?').run(now() + SESSION_MS, row.token_hash);
      cookie(res, token, SESSION_MS);
    }
    return row;
  }

  // Other secrets typed at the door (the setup's one-time code) share the per-address lock.
  // tryStart: minutes to wait, or 0; tryEnd: whether it was right.
  const tryStart = (req) => byAddress.begin(req.ip || 'unknown');
  const tryEnd = (req, ok) => byAddress.end(req.ip || 'unknown', ok);

  async function login(req, res, email, password) {
    const ip = req.ip || 'unknown';
    const who = String(email || '').trim().toLowerCase();
    const waitIp = byAddress.begin(ip);
    if (waitIp) return tooMany(waitIp);
    const waitAccount = byAccount.begin(who);
    if (waitAccount) {
      byAddress.cancel(ip);
      await sleep(delayMs);
      return tooMany(waitAccount);
    }
    let user;
    let good = false;
    try {
      user = db.prepare('SELECT * FROM users WHERE email = ?').get(who);
      const checked = await Promise.resolve(verify(user ? user.pass_hash : await dummyHash(), String(password || ''))).catch(() => false);
      good = !!user && !!checked;
    } finally {
      byAddress.end(ip, good);
      byAccount.end(who, good);
    }
    if (!good) {
      await sleep(delayMs); // every failure costs time
      return { ok: false, status: 401, error: 'That email and password do not match.' };
    }
    const token = crypto.randomBytes(32).toString('base64url');
    // The session is made only if the password checked is still the person's password: a reset
    // (which signs out their devices) landing while the check ran must not be undone by it.
    const made = db.transaction(() => {
      if (db.prepare('SELECT pass_hash FROM users WHERE id = ?').get(user.id)?.pass_hash !== user.pass_hash) return false;
      db.prepare('INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)').run(sha(token), user.id, now(), now() + SESSION_MS);
      return true;
    })();
    if (!made) {
      log.log(`login refused for person ${user.id}: their password changed while it was being checked`);
      return { ok: false, status: 401, error: 'That password has just been changed. Sign in with the new one.' };
    }
    cookie(res, token, SESSION_MS);
    return { ok: true };
  }

  function logout(req, res) {
    const token = parseCookies(req.headers.cookie)[cookieName(COOKIE)];
    if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha(token));
    res.setHeader('Set-Cookie', `${cookieName(COOKIE)}=; Path=/; HttpOnly;${secureAttr()} SameSite=Lax; Max-Age=0`);
  }

  // Changes must come from this site: the browser's Origin (or Referer) must match. With a public
  // address set, the whole origin (scheme, host and port) is compared: it must be that address, or
  // the address the request actually came to, scheme included, as the app or its trusted proxy saw
  // it (the same app opened at its address on the local network). Without one, as before: the
  // origin's host and port must be the Host the browser asked.
  function sameOrigin(req) {
    const src = req.headers.origin || req.headers.referer;
    if (!src) return false;
    let from;
    try {
      from = new URL(src);
    } catch {
      return false;
    }
    let pub;
    try {
      const p = typeof publicOrigin === 'function' ? publicOrigin() : publicOrigin;
      pub = p ? new URL(p) : null;
    } catch {
      pub = null;
    }
    if (!pub) return from.host === req.headers.host;
    if (from.origin === pub.origin) return true;
    let own;
    try {
      own = new URL(`${req.protocol || 'http'}://${req.headers.host}`).origin;
    } catch {
      return false;
    }
    return from.origin === own;
  }

  // The phone's share menu opening the app on a share (the manifest's share_target): the
  // browser makes that POST itself, so it may carry no Origin. Fetch metadata says it was the browser
  // or this site, never another site; the route only shows what was shared, nothing is sent from it.
  const shareLaunch = (req) => req.method === 'POST' && req.path === '/share' && ['none', 'same-origin'].includes(String(req.headers['sec-fetch-site'] || ''));

  function middleware(req, res, next) {
    const p = req.path;
    // A new install's setup page, until there is an owner (it checks its own one-time code).
    if (p === '/setup' && !hasOwner()) {
      if (req.method === 'POST' && !sameOrigin(req)) return res.status(403).type('text').send('Forbidden');
      return next();
    }
    if (PUBLIC.some((r) => r.test(p))) {
      if (p === '/login' && req.method === 'POST' && !sameOrigin(req)) return res.status(403).type('text').send('Forbidden');
      return next();
    }
    // The assistant fetches files (e.g. the owner's uploads) with its MCP Bearer token.
    // bearer may be a function: the key as it is now (an admin can replace it; agentkeys.js).
    const key = String((typeof bearer === 'function' ? bearer() : bearer) || '');
    if (p.startsWith('/files/') && key && req.method === 'GET') {
      const got = Buffer.from(String(req.headers.authorization || '').replace(/^Bearer\s+/i, ''));
      const want = Buffer.from(key);
      if (got.length === want.length && crypto.timingSafeEqual(got, want)) return next();
    }
    const s = session(req, res);
    if (!s) {
      // A new install with no login yet goes to its setup page, which says where the setup link is.
      if (req.method === 'GET' && !API.some((r) => r.test(p)) && req.accepts(['html', 'json']) === 'html') return res.redirect(303, hasOwner() ? `/login?next=${encodeURIComponent(req.originalUrl)}` : '/setup');
      if (shareLaunch(req)) return res.redirect(303, '/login?next=%2F');
      return res.status(401).json({ error: 'Sign in first.' });
    }
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !sameOrigin(req) && !shareLaunch(req)) return res.status(403).json({ error: 'Forbidden' });
    // Who is signed in: id, email, name, admin or member.
    req.user = { id: s.user_id, email: s.email, name: s.name || '', role: s.role || 'admin' };
    next();
  }

  return { middleware, login, logout, session, hasOwner, sameOrigin, tryStart, tryEnd, tracked: () => byAddress.size() + byAccount.size() };
}

// Only same-site paths after login (never another host).
export const safeNext = (n) => (typeof n === 'string' && n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : '/');

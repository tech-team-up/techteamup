// A second sign-in step: a code from an authenticator app, asked once on each device.
//
// It exists because a password can be reset by email, and an assistant that reads that mailbox could
// reset it. So the emailed link never gets past this step, never removes it, and someone who came in
// that way can't set it up for themselves either (mayStart): another owner has to let them, or, where
// there is only one, a command run on the server.
import crypto from 'node:crypto';

export const SECOND_STEP_SCHEMA = `
CREATE TABLE IF NOT EXISTS second_steps (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret TEXT NOT NULL,
  confirmed_at INTEGER,
  last_counter INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS second_step_spares (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  PRIMARY KEY (user_id, code_hash)
);
CREATE TABLE IF NOT EXISTS second_step_sessions (
  token_hash TEXT PRIMARY KEY REFERENCES sessions(token_hash) ON DELETE CASCADE,
  at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS second_step_codes (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS second_step_blocks (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  at INTEGER NOT NULL
);
`;
const STEP = 30_000;
const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const refuse = (message, status = 400) => Object.assign(new Error(message), { status });

export function base32(buf) {
  let bits = '';
  for (const b of buf) bits += b.toString(2).padStart(8, '0');
  return (bits.match(/.{1,5}/g) || []).map((x) => ALPHABET[parseInt(x.padEnd(5, '0'), 2)]).join('');
}
// RFC 6238, SHA-1, 6 digits: what every authenticator app does.
export function codeAt(secret, counter) {
  const c = Buffer.alloc(8);
  c.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', secret).update(c).digest();
  return String((h.readUInt32BE(h[19] & 15) & 0x7fffffff) % 1_000_000).padStart(6, '0');
}

// Blocks setting it up until the person types a code an owner (or the server command) gave them another way.
// The password alone is never enough: whoever has the lost phone may have that too.
export function blockWithCode(db, userId, now = Date.now()) {
  const code = base32(crypto.randomBytes(5));
  db.prepare('INSERT OR REPLACE INTO second_step_blocks VALUES (?, ?)').run(userId, now);
  db.prepare('INSERT OR REPLACE INTO second_step_codes VALUES (?, ?, ?)').run(userId, sha(code), now + 24 * 3600_000);
  return code.match(/.{4}/g).join('-');
}

export function createSecondStep({ db, box, now = Date.now, issuer = 'TechTeamUp' }) {
  db.exec(SECOND_STEP_SCHEMA);
  const tries = new Map(); // user id -> times of wrong codes in the last 15 minutes
  const row = (id) => db.prepare('SELECT * FROM second_steps WHERE user_id = ?').get(id);
  const has = (id) => !!row(id)?.confirmed_at;
  const secretOf = (r) => Buffer.from(box.open(r.secret), 'base64');

  function check(userId, code) {
    const recent = (tries.get(userId) || []).filter((t) => t > now() - 15 * 60_000);
    if (recent.length >= 5) throw refuse('Too many wrong codes. Try again in 15 minutes.', 429);
    const wrong = () => {
      tries.set(userId, [...recent, now()]);
      throw refuse('That code isn’t right. Use the one showing now.', 401);
    };
    const r = row(userId);
    const said = String(code || '').replace(/[\s-]/g, '').toUpperCase();
    if (!r) wrong();
    if (/^\d{6}$/.test(said)) {
      const at = Math.floor(now() / STEP);
      for (const c of [at, at - 1, at + 1]) {
        if (!crypto.timingSafeEqual(Buffer.from(codeAt(secretOf(r), c)), Buffer.from(said))) continue;
        // Each code works once.
        if (!db.prepare('UPDATE second_steps SET last_counter = ? WHERE user_id = ? AND last_counter < ?').run(c, userId, c).changes) wrong();
        tries.delete(userId);
        return;
      }
    } else if (r.confirmed_at && db.prepare('DELETE FROM second_step_spares WHERE user_id = ? AND code_hash = ?').run(userId, sha(said)).changes) {
      tries.delete(userId);
      return;
    }
    wrong();
  }
  const mark = (tokenHash) => db.prepare('INSERT OR REPLACE INTO second_step_sessions VALUES (?, ?)').run(tokenHash, now());

  return {
    has,
    // Has this person passed it on this device? The session must be theirs.
    passed: (userId, tokenHash) => has(userId) && !!db.prepare('SELECT 1 FROM second_step_sessions x JOIN sessions s ON s.token_hash = x.token_hash WHERE x.token_hash = ? AND s.user_id = ?').get(String(tokenHash || ''), userId),
    // Anyone here uses it, so it guards something.
    inUse: () => !!db.prepare('SELECT 1 FROM second_steps WHERE confirmed_at IS NOT NULL').get(),
    // A password somebody else may know: set from an emailed link, or chosen for them by an admin.
    passwordFromOthers(userId) {
      if (!has(userId)) db.prepare('INSERT OR REPLACE INTO second_step_blocks VALUES (?, ?)').run(userId, now());
    },
    mayStart: (userId) => !db.prepare('SELECT 1 FROM second_step_blocks WHERE user_id = ?').get(userId),
    // Theirs to finish: a code they were given that still works, or a set-up begun and left. My settings links to it.
    unfinished: (userId) => !has(userId) && (!!row(userId) || !!db.prepare('SELECT 1 FROM second_step_codes WHERE user_id = ? AND expires_at > ?').get(userId, now())),
    // Another owner, or the server command (by = null), after checking it really is them.
    allow(userId, by) {
      if (by === userId) throw refuse('Somebody else has to do this for you.', 403);
      return blockWithCode(db, userId, now());
    },
    // The code they were given lifts the block, once.
    unblock(userId, code) {
      const recent = (tries.get(userId) || []).filter((t) => t > now() - 15 * 60_000);
      if (recent.length >= 5) throw refuse('Too many wrong codes. Try again in 15 minutes.', 429);
      const said = String(code || '').replace(/[\s-]/g, '').toUpperCase();
      if (!db.prepare('DELETE FROM second_step_codes WHERE user_id = ? AND code_hash = ? AND expires_at > ?').run(userId, sha(said), now()).changes) {
        tries.set(userId, [...recent, now()]);
        throw refuse('That code isn’t right, or it has run out. Ask an owner for a new one.', 401);
      }
      tries.delete(userId);
      db.prepare('DELETE FROM second_step_blocks WHERE user_id = ?').run(userId);
    },
    // again: after a mistyped code, the key already on screen stays the one to use.
    start(userId, email, { again = false } = {}) {
      if (has(userId)) throw refuse('It’s already set up.', 409);
      if (!this.mayStart(userId)) throw refuse('Your password was set for you or from an emailed link, so an owner has to let you set this up.', 403);
      const open = again && row(userId);
      const secret = open ? secretOf(open) : crypto.randomBytes(20);
      if (!open) db.prepare('INSERT INTO second_steps (user_id, secret) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET secret = excluded.secret, last_counter = 0').run(userId, box.seal(secret.toString('base64')));
      const text = base32(secret);
      return { secret: text, url: `otpauth://totp/${encodeURIComponent(`${issuer}:${email}`)}?secret=${text}&issuer=${encodeURIComponent(issuer)}` };
    },
    // The first right code switches it on and gives spare codes, shown once.
    confirm(userId, tokenHash, code) {
      if (has(userId)) throw refuse('It’s already set up.', 409);
      if (!this.mayStart(userId)) throw refuse('Another owner has to let you set this up.', 403);
      check(userId, code);
      const spares = Array.from({ length: 8 }, () => base32(crypto.randomBytes(10)));
      db.transaction(() => {
        db.prepare('UPDATE second_steps SET confirmed_at = ? WHERE user_id = ?').run(now(), userId);
        db.prepare('DELETE FROM second_step_spares WHERE user_id = ?').run(userId);
        for (const s of spares) db.prepare('INSERT INTO second_step_spares VALUES (?, ?)').run(userId, sha(s));
        mark(tokenHash);
      })();
      return spares.map((s) => s.match(/.{4}/g).join('-'));
    },
    pass(userId, tokenHash, code) {
      if (!has(userId)) throw refuse('Set it up first.', 409);
      check(userId, code);
      mark(tokenHash);
    },
    // A lost phone with no spare codes: another owner clears it, never the person themselves.
    clear(userId, by) {
      if (by === userId) throw refuse('Somebody else has to do this for you.', 403);
      return db.transaction(() => {
        for (const t of ['second_steps', 'second_step_spares']) db.prepare(`DELETE FROM ${t} WHERE user_id = ?`).run(userId);
        db.prepare('DELETE FROM second_step_sessions WHERE token_hash IN (SELECT token_hash FROM sessions WHERE user_id = ?)').run(userId);
        // Signed out everywhere: left signed in, the lost phone could set the step up again and approve.
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
        return blockWithCode(db, userId, now());
      })();
    },
  };
}

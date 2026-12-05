// Keys for outside services, encrypted at rest.
//
// The server's env file keeps only the app's own master secrets. One of them, ENCRYPTION_KEY, locks
// every key an admin connects on the Connections page (AES-256-GCM, a fresh nonce per value). Without
// ENCRYPTION_KEY the app makes one on first start and keeps it beside the database in encryption.key
// (readable by the app's user only), the way n8n keeps its own. Lose it and the connected keys can't
// be read: connect them again. Keep a copy of it somewhere other than the database backups (the
// backup script copies the database only), so a stolen backup can't open the keys in it. A key given
// in ENCRYPTION_KEY must be at least 32 random bytes; a weaker one stops the start.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const PREFIX = 'v1';

// The 32-byte key from the text ENCRYPTION_KEY holds.
const derive = (secret) => crypto.createHash('sha256').update(`techteamup-connections:${secret}`).digest();

// About how many bits of randomness a key written as text can hold at most: its length times the
// bits per character of the alphabet it uses (hex 4, base64 6, otherwise the character classes it
// draws on). A key made of few different characters counts as weak whatever its length. An upper
// bound, so it only refuses keys that are surely too weak (a password, a phrase, a short hex).
export function keyStrengthBits(text) {
  const s = String(text || '');
  if (new Set(s).size < 12) return 0;
  let perChar;
  if (/^[0-9a-f]+$/i.test(s)) perChar = 4;
  else if (/^[A-Za-z0-9+/_-]+=*$/.test(s)) perChar = 6;
  else {
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].reduce((n, re, i) => n + (re.test(s) ? [26, 26, 10, 33][i] : 0), 0);
    perChar = Math.log2(classes);
  }
  return Math.floor(s.replace(/=+$/, '').length * perChar);
}
export const MIN_KEY_BITS = 256;

export function loadMasterKey({ env = process.env, dir = '.', log = console } = {}) {
  const given = String(env.ENCRYPTION_KEY || '').trim();
  if (given) {
    if (keyStrengthBits(given) < MIN_KEY_BITS) {
      throw new Error('ENCRYPTION_KEY is too weak: it must hold at least 32 random bytes (256 bits), e.g. the output of `openssl rand -base64 32`. A password or phrase is not enough. Changing it means connecting the saved services again (Admin settings > Connections); or remove the line to have the app make and keep its own key in encryption.key.');
    }
    return { key: derive(given), from: 'ENCRYPTION_KEY' };
  }
  const file = path.join(dir, 'encryption.key');
  if (fs.existsSync(file)) {
    // Readable by the app's user only, whatever it was left as.
    if ((fs.statSync(file).mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
    return { key: derive(fs.readFileSync(file, 'utf8').trim()), from: file };
  }
  const made = crypto.randomBytes(32).toString('base64url');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${made}\n`, { mode: 0o600 });
  log.log(`encryption key made: ${file} (keep it with the database backups, or set ENCRYPTION_KEY in the env file)`);
  return { key: derive(made), from: file };
}

export function createSecretBox(key) {
  if (!Buffer.isBuffer(key) || key.length !== 32) throw new Error('secret box: a 32-byte key is needed');
  return {
    seal(value) {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      const body = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()]);
      return [PREFIX, iv.toString('base64url'), c.getAuthTag().toString('base64url'), body.toString('base64url')].join(':');
    },
    // Throws when the text was sealed with another key or changed since.
    open(text) {
      const [v, iv, tag, body] = String(text || '').split(':');
      if (v !== PREFIX || !iv || !tag || body == null) throw new Error('not a sealed value');
      // The full 16-byte tag only: without authTagLength Node takes a shortened tag (4 bytes is a
      // 1 in 4 billion guess). seal() always writes 16.
      const t = Buffer.from(tag, 'base64url');
      if (t.length !== 16) throw new Error('not a sealed value');
      const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'), { authTagLength: 16 });
      d.setAuthTag(t);
      return JSON.parse(Buffer.concat([d.update(Buffer.from(body, 'base64url')), d.final()]).toString('utf8'));
    },
  };
}

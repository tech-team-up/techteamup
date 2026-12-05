import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createSecretBox } from '../src/secretbox.js';

// Security pass 5 Dec 2026: sealed secrets (connection keys and passwords) are AES-256-GCM. Opening one
// must insist on the full 16-byte tag: Node takes a shorter tag when no length is set, and a 4-byte tag
// is a 1 in 4 billion guess, not 1 in 2^128.

test('a sealed secret opens only with its full authentication tag', () => {
  const box = createSecretBox(crypto.randomBytes(32));
  const sealed = box.seal({ password: 'kept secret' });
  assert.deepEqual(box.open(sealed), { password: 'kept secret' });
  const [v, iv, tag, body] = sealed.split(':');
  const short = [v, iv, Buffer.from(tag, 'base64url').subarray(0, 4).toString('base64url'), body].join(':');
  assert.throws(() => box.open(short), 'a 4-byte tag was accepted');
});

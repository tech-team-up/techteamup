import { test } from 'node:test';
import assert from 'node:assert/strict';
import { addPerson, linkOf, makeLink, setOwner, setPassword } from '../src/auth.js';
import { accountOwnerId } from '../src/people.js';
import { setup } from './helpers.js';

// Security pass 5 Dec 2026: a password set for someone (an admin's Set password, or set-owner) is the
// password from then on. A reset or invite link emailed before it must stop working, or whoever holds
// that email (a week for an invite) can still choose the password and sign in.

test('a password set for a person ends the reset and invite links sent to them before', async (t) => {
  const ctx = setup();
  t.after(() => ctx.tasks.stop());
  const { db } = ctx;
  await setOwner(db, 'owner@example.test', 'correct horse battery staple');
  const kate = await addPerson(db, { email: 'kate@example.test', name: 'Kate', role: 'member', invite: true });
  const invite = makeLink(db, kate, 'invite');
  assert.ok(linkOf(db, invite), 'the invite works until a password is set');
  await setPassword(db, kate, 'a password the admin chose for kate');
  assert.equal(linkOf(db, invite), null, 'the invite link still works after an admin set her password');
  const owner = accountOwnerId(db);
  const reset = makeLink(db, owner, 'reset');
  await setOwner(db, 'owner@example.test', 'a brand new owner password');
  assert.equal(linkOf(db, reset), null, 'the reset link still works after set-owner changed the password');
});

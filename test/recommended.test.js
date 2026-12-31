import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createConnections } from '../src/connections.js';
import { createSecretBox } from '../src/secretbox.js';
import { connectionsPage, recommendedBlock } from '../src/views.js';
import { RECOMMENDED, AFFILIATE_NOTE } from '../src/recommended.js';
import { quiet, setup } from './helpers.js';

// Connections that only work with certain services list the ones we recommend; email, which takes any
// SMTP account, says so first. Affiliate links are marked and explained, and only those.

test('recommended services: shown on the cards that need a particular service, never on Telegram or the files card', () => {
  const c = createConnections({ db: setup().db, box: createSecretBox(crypto.randomBytes(32)), log: quiet });
  const html = connectionsPage({ list: c.list() });
  const card = (k) => html.slice(html.indexOf(`id="c-${k}"`), (html.indexOf('id="c-', html.indexOf(`id="c-${k}"`) + 1) + 1 || html.length + 1) - 1);
  assert.match(card('email'), /<summary>Recommended services<\/summary>[\s\S]*Any SMTP account works[\s\S]*href="https:\/\/dash\.emailit\.com\/\?ref=SAASPIC" target="_blank" rel="sponsored noopener">Emailit<\/a> <span class="svc-ours">our link<\/span>/);
  assert.match(card('transcribe'), /Your own Whisper costs nothing to run[\s\S]*Deepgram[\s\S]*Groq/);
  assert.match(card('voice'), /Claude[\s\S]*Deepgram[\s\S]*ElevenLabs/);
  assert.doesNotMatch(card('telegram'), /Recommended services/);
  assert.doesNotMatch(card('files'), /Recommended services/);
  // Affiliate links (Emailit, ElevenLabs) are marked and explained; the others are plain links.
  assert.match(card('voice'), /href="https:\/\/try\.elevenlabs\.io\/1eucvdb6n24c" target="_blank" rel="sponsored noopener">ElevenLabs<\/a> <span class="svc-ours">our link<\/span>[\s\S]*small commission/);
  assert.match(card('email'), /small commission, at no extra cost to you/);
  // ElevenLabs' affiliate terms: a disclosure beside the link and its trademark line, on that card only.
  assert.match(card('voice'), /independent affiliate of ElevenLabs and may receive compensation for referrals[\s\S]*ElevenLabs, Inc\. Used with permission\. TechTeamUp is not sponsored by/);
  assert.doesNotMatch(card('email'), /ElevenLabs/);
  assert.doesNotMatch(card('transcribe'), /our link|commission/);
  for (const r of Object.values(RECOMMENDED)) for (const x of r.list) assert.match(x.url, /^https:\/\//);
});

test('an affiliate link is marked "our link", carries rel=sponsored, and the card explains the commission', () => {
  const html = recommendedBlock({ list: [{ name: 'Acme', url: 'https://acme.test/?ref=ttu', why: 'Good.', affiliate: true }, { name: 'Other', url: 'https://other.test/', why: 'Also good.', affiliate: false }] });
  assert.match(html, /href="https:\/\/acme\.test\/\?ref=ttu" target="_blank" rel="sponsored noopener">Acme<\/a> <span class="svc-ours">our link<\/span><\/span><span class="set-note">Good\./);
  assert.match(html, /href="https:\/\/other\.test\/" target="_blank" rel="noopener">Other<\/a><\/span><span class="set-note">/);
  assert.ok(html.includes(AFFILIATE_NOTE.replace(/"/g, '&quot;')));
  assert.equal(recommendedBlock(undefined), '');
});

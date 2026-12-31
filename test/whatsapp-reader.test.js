import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createReader } from '../whatsapp/server.js';
import { readMessage } from '../whatsapp/message.js';
import { forgetful, readOnly } from '../whatsapp/link.js';
import { openStore } from '../whatsapp/store.js';

const KEY = 'k'.repeat(40);
const now = () => Math.floor(Date.now() / 1000);
const msg = (chat, id, text, more = {}) => ({ key: { remoteJid: chat, id, participant: more.participant }, pushName: more.name || 'Sam', messageTimestamp: now(), message: more.message || { conversation: text } });
const ORDERS = '111@g.us';
const FAMILY = '222@g.us';
const PRIVATE = '447700900001@s.whatsapp.net';

function fakeWhatsApp() {
  const socks = [];
  const sent = [];
  return {
    socks, sent,
    DisconnectReason: { loggedOut: 401, forbidden: 403, connectionReplaced: 440, restartRequired: 515 },
    useMultiFileAuthState: async (dir) => ({ state: {}, saveCreds: async () => fs.writeFileSync(path.join(dir, 'creds.json'), '{}') }),
    makeWASocket(o) {
      const s = { o, ev: new EventEmitter(), logout: async () => sent.push('logout'), end() {}, groupFetchAllParticipating: async () => ({ a: { id: ORDERS, subject: 'Trade orders' }, b: { id: FAMILY, subject: 'Family' } }) };
      for (const k of ['sendMessage', 'readMessages', 'sendPresenceUpdate', 'relayMessage']) s[k] = async () => sent.push(k);
      socks.push(s);
      return s;
    },
  };
}
async function setup(t, opts = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-'));
  const wa = fakeWhatsApp();
  const logger = { error() {}, warn() {} };
  const server = createReader({ dir, key: KEY, baileys: wa, logger, retryMs: 5, ...opts });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(() => { fs.rmSync(dir, { recursive: true, force: true }); r(); }); server.closeAllConnections(); }));
  const call = async (method, url, body, key = KEY) => {
    const r = await fetch(`http://127.0.0.1:${server.address().port}${url}`, { method, headers: { authorization: `Bearer ${key}` }, body: body && JSON.stringify(body) });
    return { status: r.status, body: await r.json() };
  };
  const emit = async (name, x) => {
    wa.socks.at(-1).ev.emit(name, x);
    await new Promise((r) => setTimeout(r, 20));
  };
  return { dir, wa, call, emit };
}
const everyByte = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(f.parentPath, f.name), 'latin1')).join('');

test('only the chats a person picks are kept, and nothing else reaches the disk', async (t) => {
  const { dir, wa, call, emit } = await setup(t);
  assert.equal((await call('POST', '/person-1/link')).body.state, 'starting');
  await emit('connection.update', { qr: 'QR-1' });
  assert.deepEqual((({ state, qr }) => ({ state, qr }))((await call('GET', '/person-1')).body), { state: 'scan', qr: 'QR-1' });
  await emit('creds.update', {});
  await emit('connection.update', { connection: 'open' });
  await emit('messaging-history.set', { chats: [{ id: PRIVATE, name: 'Mum' }], messages: [msg(ORDERS, 'a', 'ten boxes of cups please'), msg(FAMILY, 'b', 'SECRETFAMILY dinner'), msg(PRIVATE, 'c', 'SECRETMUM hello')] });
  assert.deepEqual((await call('GET', '/person-1/chats')).body.map((c) => c.name).sort(), ['Family', 'Mum', 'Trade orders']);
  assert.doesNotMatch(everyByte(dir), /SECRET|ten boxes/);
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS, workspace: null }] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'd', 'and forty lids'), msg(FAMILY, 'e', 'SECRETLATER')] });
  const all = (await call('POST', '/person-1/find', { chats: [ORDERS, FAMILY, PRIVATE] })).body;
  assert.deepEqual(all.map((m) => m.text), ['ten boxes of cups please', 'and forty lids']);
  assert.doesNotMatch(everyByte(dir), /SECRET/);
  assert.equal((await call('POST', '/person-1/find', { chats: [ORDERS], words: 'lids' })).body.length, 1);
  // Unticked: its words go.
  await call('PUT', '/person-1/chats', { chats: [] });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  assert.equal((await call('POST', '/person-1/find', { chats: [ORDERS] })).body.length, 0);
  assert.deepEqual(wa.sent, []);
});

test('it can not send, mark as read or show as online', async (t) => {
  const { wa, call } = await setup(t);
  await call('POST', '/person-1/link');
  const s = wa.socks[0];
  assert.equal(s.o.markOnlineOnConnect, false);
  assert.deepEqual(Object.keys(readOnly(s)).sort(), ['end', 'ev', 'groups', 'logout'], 'nothing else of the socket is within reach');
  assert.deepEqual(wa.sent, []);
  for (const url of ['/person-1/send', '/person-1/message']) assert.equal((await call('POST', url, { text: 'hi' })).status, 404);
});

test('one link never reads another, and a wrong key gets nothing', async (t) => {
  const { call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'for person one')] });
  assert.equal((await call('POST', '/person-2/find', { chats: [ORDERS] })).status, 404);
  assert.deepEqual((await call('GET', '/person-2/chats')).body, []);
  assert.equal((await call('GET', '/person-1/chats', null, 'x'.repeat(40))).status, 401);
  assert.equal((await call('GET', '/..%2Fperson-1/chats')).status, 404);
});

test('unlinking tells WhatsApp and removes the keys and the words', async (t) => {
  const { dir, wa, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('creds.update', {});
  await emit('connection.update', { connection: 'open' });
  assert.equal(fs.statSync(path.join(dir, 'person-1/auth')).mode & 0o777, 0o700);
  assert.deepEqual((await call('DELETE', '/person-1')).body, { told: true });
  assert.deepEqual(wa.sent, ['logout']);
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal((await call('GET', '/person-1')).body.state, 'off');
});

test('a dropped line comes back by itself, an unlinked phone does not', async (t) => {
  const { wa, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('creds.update', {});
  await emit('connection.update', { connection: 'open' });
  await emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } });
  assert.equal(wa.socks.length, 2);
  await emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  assert.equal(wa.socks.length, 2);
  const s = (await call('GET', '/person-1')).body;
  assert.deepEqual([s.state, s.linked, s.why], ['off', false, 'It was unlinked on the phone.']);
});

test('messages waiting for a choice are let go when nobody chooses', async (t) => {
  const { call, emit } = await setup(t, { holdMs: 30 });
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'early')] });
  await new Promise((r) => setTimeout(r, 40));
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [ORDERS] })).body, []);
});

test('deleted, edited, disappearing and view once messages are honoured', async (t) => {
  const { call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  const gone = { extendedTextMessage: { text: 'short lived', contextInfo: { expiration: 1 } } };
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'delete me'), msg(ORDERS, 'b', 'teh'), msg(ORDERS, 'c', '', { message: gone }), msg(ORDERS, 'd', '', { message: { viewOnceMessageV2: { message: { imageMessage: { caption: 'once' } } } } })] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'e', '', { message: { protocolMessage: { type: 0, key: { id: 'a' } } } }), msg(ORDERS, 'f', '', { message: { protocolMessage: { type: 14, key: { id: 'b' }, editedMessage: { conversation: 'the' } } } })] });
  await new Promise((r) => setTimeout(r, 1100));
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [ORDERS] })).body.map((m) => m.text), ['the']);
});

test('sign-in codes are left out, ordinary orders are not', () => {
  const text = (s) => readMessage(msg(PRIVATE, 'x', s)).text;
  assert.match(text('Your verification code is 482 913'), /left out/);
  assert.match(text('123456 is your Xero code'), /left out/);
  assert.equal(text('PO 48213, 40 boxes by Friday'), 'PO 48213, 40 boxes by Friday');
  assert.equal(readMessage(msg(PRIVATE, 'x', '', { message: { documentMessage: { fileName: 'PO-77.pdf', caption: 'new order' } } })).text, '[File PO-77.pdf]: new order');
});

test('one person under WhatsApp\'s two ids is one chat, and stays picked', async (t) => {
  const { call, emit } = await setup(t);
  const LID = '99887766@lid';
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await emit('messages.upsert', { messages: [msg(LID, 'a', 'first')] });
  await call('PUT', '/person-1/chats', { chats: [{ id: LID, workspace: 'w7' }] });
  const both = msg(LID, 'b', 'second');
  both.key.remoteJidAlt = PRIVATE;
  await emit('messages.upsert', { messages: [both, msg(PRIVATE, 'c', 'third'), msg(LID, 'd', 'fourth')] });
  const chats = (await call('GET', '/person-1/reading')).body;
  assert.deepEqual(chats.map((c) => [c.id, c.workspace]), [[PRIVATE, 'w7']]);
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [PRIVATE] })).body.map((m) => m.text), ['first', 'second', 'third', 'fourth']);
});

test('two ids picked for different people never mix their words', async (t) => {
  const { dir, call, emit } = await setup(t);
  const LID = '99887766@lid';
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await emit('messages.upsert', { messages: [msg(LID, 'a', 'only me'), msg(PRIVATE, 'b', 'for all')] });
  await call('PUT', '/person-1/chats', { chats: [{ id: LID, workspace: null }, { id: PRIVATE, workspace: 7 }] });
  await emit('messages.upsert', { messages: [msg(LID, 'c', 'only me too')] });
  await emit('lid-mapping.update', { lid: LID, pn: PRIVATE });
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [PRIVATE] })).body.map((m) => m.text), ['for all']);
  assert.doesNotMatch(everyByte(dir), /only me/, 'nor left on the disk');
});

const change = (id, by, type, text) => msg(ORDERS, `c${Math.random()}`, '', { participant: by, message: { protocolMessage: { type, key: { id }, ...(text ? { editedMessage: { conversation: text } } : {}) } } });
const BOSS = '447700900010@s.whatsapp.net';
const SAM = '447700900011@s.whatsapp.net';

test('only its writer changes a message, and only they or a group admin delete it', async (t) => {
  const { wa, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  wa.socks[0].groupFetchAllParticipating = async () => ({ a: { id: ORDERS, subject: 'Trade orders', participants: [{ id: '55@lid', lid: '55@lid', phoneNumber: BOSS, admin: 'admin' }, { id: SAM, admin: null }] } });
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'pay 100', { participant: '55@lid' }), msg(ORDERS, 'b', 'hello', { participant: SAM })] });
  const words = async () => (await call('POST', '/person-1/find', { chats: [ORDERS] })).body.map((m) => m.text);
  await emit('messages.upsert', { messages: [change('a', SAM, 14, 'pay 999'), change('a', undefined, 14, 'pay 999'), change('a', SAM, 0)] });
  assert.deepEqual(await words(), ['pay 100', 'hello']);
  await emit('messages.upsert', { messages: [change('a', BOSS, 14, 'pay 120'), change('b', '55@lid', 0)] });
  assert.deepEqual(await words(), ['pay 120']);
  // WhatsApp also wraps an edit once more.
  await emit('messages.upsert', { messages: [msg(ORDERS, 'w', '', { participant: BOSS, message: { editedMessage: { message: { protocolMessage: { type: 14, key: { id: 'a' }, editedMessage: { conversation: 'pay 130' } } } } } })] });
  assert.deepEqual(await words(), ['pay 130']);
});

test('deleted words leave the disk, not only the table', async (t) => {
  const { dir, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'WORDSONE'), msg(ORDERS, 'b', 'WORDSTWO')] });
  assert.match(everyByte(dir), /WORDSONE/);
  await emit('messages.upsert', { messages: [msg(ORDERS, 'c', '', { message: { protocolMessage: { type: 0, key: { id: 'a' } } } })] });
  assert.doesNotMatch(everyByte(dir), /WORDSONE/);
  await call('PUT', '/person-1/chats', { chats: [] });
  assert.doesNotMatch(everyByte(dir), /WORDS/);
});

test('linking again after the phone unlinked it starts with nothing chosen and nothing kept', async (t) => {
  const { dir, wa, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('creds.update', {});
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'OLDWORDS')] });
  await emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  assert.equal((await call('GET', '/person-1/reading')).body.length, 1, 'still there to be removed');
  await call('POST', '/person-1/link');
  assert.equal(wa.socks.length, 2);
  await emit('connection.update', { connection: 'open' });
  assert.deepEqual((await call('GET', '/person-1/reading')).body, []);
  assert.doesNotMatch(everyByte(dir), /OLDWORDS/);
  await emit('messages.upsert', { messages: [msg(ORDERS, 'b', 'NEWWORDS')] });
  assert.doesNotMatch(everyByte(dir), /NEWWORDS/);
});

test('the oldest second is given whole, and the library has a log of its own', async (t) => {
  const library = { silent: true };
  const { wa, call, emit } = await setup(t, { library });
  await call('POST', '/person-1/link');
  assert.equal(wa.socks[0].o.logger, library);
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  const at = now() - 100;
  await emit('messages.upsert', { messages: ['a', 'b', 'c', 'd'].map((id, i) => ({ ...msg(ORDERS, id, id), messageTimestamp: i < 3 ? at : at + 5 })) });
  assert.equal((await call('POST', '/person-1/find', { chats: [ORDERS], limit: 2 })).body.length, 4);
});

test('a link another program took over: linking again starts with nothing', async (t) => {
  const { dir, wa, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('creds.update', {});
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'OLDWORDS')] });
  await emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 440 } } } });
  assert.deepEqual((({ state, linked }) => [state, linked])((await call('GET', '/person-1')).body), ['off', true]);
  await call('POST', '/person-1/link');
  assert.equal(wa.socks.length, 2);
  assert.ok(!fs.existsSync(path.join(dir, 'person-1/auth/creds.json')), 'the old keys went');
  assert.doesNotMatch(everyByte(dir), /OLDWORDS/);
  await emit('messages.upsert', { messages: [msg(ORDERS, 'b', 'NEWWORDS')] });
  assert.doesNotMatch(everyByte(dir), /NEWWORDS/);
});

test('an admin\'s deletion counts when it comes before the admins are known, whichever id it carries', async (t) => {
  const { wa, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('creds.update', {});
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await emit('messages.upsert', { messages: ['a', 'b', 'c'].map((id) => msg(ORDERS, id, id, { participant: SAM })) });
  const words = async () => (await call('POST', '/person-1/find', { chats: [ORDERS] })).body.map((m) => m.text);
  // The line drops and comes back: the reader starts again with no list of admins.
  let open;
  const group = { id: ORDERS, subject: 'Trade orders', participants: [{ id: '55@lid', admin: 'admin' }, { id: SAM, admin: null }] };
  await emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 428 } } } });
  await new Promise((r) => setTimeout(r, 30));
  const s = wa.socks.at(-1);
  s.groupFetchAllParticipating = () => new Promise((r) => { open = () => r({ a: group }); });
  const byBoss = change('a', '55@lid', 0);
  byBoss.key.participantAlt = BOSS;
  assert.equal(wa.socks.length, 2);
  await emit('connection.update', { connection: 'open' });
  await emit('messages.upsert', { messages: [byBoss, change('b', '66@lid', 0)] });
  open?.();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(await words(), ['b', 'c']);
  const later = change('c', '55@lid', 0);
  later.key.participantAlt = BOSS;
  await emit('messages.upsert', { messages: [later] });
  assert.deepEqual(await words(), ['b']);
});

test('your own group messages: an edit counts even where the history left the sender off', async (t) => {
  const { call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  const own = msg(ORDERS, 'a', 'teh order');
  own.key.fromMe = true;
  const fix = change('a', SAM, 14, 'the order');
  fix.key.fromMe = true;
  await emit('messages.upsert', { messages: [own, change('a', SAM, 14, 'forged'), fix] });
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [ORDERS] })).body.map((m) => m.text), ['the order']);
});

test('a deletion counts whenever it comes: before the history, and before anybody has chosen', async (t) => {
  for (const choose of ['first', 'last']) {
    const { dir, wa, call, emit } = await setup(t);
    await call('POST', '/person-1/link');
    let open;
    wa.socks[0].groupFetchAllParticipating = () => new Promise((r) => { open = () => r({ a: { id: ORDERS, subject: 'Trade orders', participants: [{ id: BOSS, admin: 'admin' }] } }); });
    await emit('connection.update', { connection: 'open' });
    await emit('chats.upsert', [{ id: ORDERS, name: 'Trade orders' }]);
    const pick = () => call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
    if (choose === 'first') await pick();
    await emit('messages.upsert', { messages: [change('a', SAM, 0), change('b', BOSS, 0), change('c', '447700900099@s.whatsapp.net', 0), change('d', SAM, 14, 'dee')] });
    await emit('messaging-history.set', { messages: ['a', 'b', 'c', 'd'].map((id) => msg(ORDERS, id, `W${id}`, { participant: SAM })) });
    open();
    await new Promise((r) => setTimeout(r, 30));
    if (choose === 'last') await pick();
    assert.deepEqual((await call('POST', '/person-1/find', { chats: [ORDERS] })).body.map((m) => m.text).sort(), ['Wc', 'dee'], choose);
    assert.doesNotMatch(everyByte(dir), /Wa|Wb/);
  }
});

test('deleted on the person\'s own phone: one message, a chat emptied, a chat deleted', async (t) => {
  const { dir, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }, { id: FAMILY }] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'WONE', { participant: SAM }), msg(ORDERS, 'b', 'WTWO', { participant: SAM }), msg(FAMILY, 'c', 'WTHREE')] });
  const words = async () => (await call('POST', '/person-1/find', { chats: [ORDERS, FAMILY] })).body.map((m) => m.text).sort();
  await emit('messages.delete', { keys: [{ remoteJid: ORDERS, id: 'a', participant: SAM }] });
  assert.deepEqual(await words(), ['WTHREE', 'WTWO']);
  await emit('messages.delete', { jid: ORDERS, all: true });
  assert.deepEqual(await words(), ['WTHREE']);
  await emit('chats.delete', [FAMILY]);
  assert.deepEqual(await words(), []);
  assert.doesNotMatch(everyByte(dir), /WONE|WTWO|WTHREE/);
  await emit('messages.upsert', { messages: [msg(ORDERS, 'd', 'still ticked'), msg(FAMILY, 'e', 'WFOUR')] });
  assert.deepEqual(await words(), ['still ticked']);
});

test('an edit sent encrypted, as the library hands it over, counts from its writer only', async (t) => {
  const { call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'pay 100', { participant: BOSS })] });
  const update = (by, text) => [{ key: { remoteJid: ORDERS, id: 'a', participant: by }, update: { message: { editedMessage: { message: { conversation: text } } } } }];
  await emit('messages.update', update(SAM, 'pay 999'));
  await emit('messages.update', [{ key: { remoteJid: ORDERS, id: 'a' }, update: { status: 3 } }]);
  await emit('messages.update', update(BOSS, 'pay 120'));
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [ORDERS] })).body.map((m) => [m.text, m.edited > 0]), [['pay 120', true]]);
});

test('edits count in the order they were made, whenever they come', async (t) => {
  const { call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  const pick = () => call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await pick();
  const words = async () => (await call('POST', '/person-1/find', { chats: [ORDERS] })).body.map((m) => m.text);
  const at = (secs, x) => ({ ...x, messageTimestamp: now() + secs });
  await emit('messages.upsert', { messages: [at(10, change('a', SAM, 14, 'pay 120'))] });
  await emit('messages.upsert', { messages: [at(0, msg(ORDERS, 'a', 'pay 100', { participant: SAM }))] });
  assert.deepEqual(await words(), ['pay 120']);
  await emit('messages.upsert', { messages: [at(20, change('a', SAM, 14, 'pay 130'))] });
  await emit('messages.upsert', { messages: [at(10, change('a', SAM, 14, 'pay 120'))] });
  await pick();
  assert.deepEqual(await words(), ['pay 130']);
});

test('a chat ticked in a second save keeps its recent messages too, until the half hour is up', async (t) => {
  const { dir, call, emit } = await setup(t, { holdMs: 6000 });
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'one')] });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await emit('messaging-history.set', { messages: [msg(FAMILY, 'b', 'WLATE'), msg(PRIVATE, 'c', 'WNEVER')] });
  await emit('messages.upsert', { messages: [msg(PRIVATE, 'x', '', { message: { protocolMessage: { type: 14, key: { id: 'zz' }, editedMessage: { conversation: 'WEDIT' } } } })] });
  assert.doesNotMatch(everyByte(dir), /WLATE/);
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }, { id: FAMILY }] });
  assert.equal((await call('POST', '/person-1/find', { chats: [FAMILY] })).body.length, 1);
  await new Promise((r) => setTimeout(r, 6100));
  await call('PUT', '/person-1/chats', { chats: [{ id: PRIVATE }] });
  await emit('messages.upsert', { messages: [msg(PRIVATE, 'zz', 'first words')] });
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [PRIVATE] })).body.map((m) => m.text), ['first words'], 'nothing from before, an edit included');
});

test('an edit the library joined to its message says so', () => {
  assert.equal(readMessage(msg(ORDERS, 'x', '', { message: { editedMessage: { message: { conversation: 'pay 999' } } } })).text, 'pay 999 (edited)');
});

test('a link another program took stays off when the reader starts again', async (t) => {
  const { dir, wa, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('creds.update', {});
  await emit('connection.update', { connection: 'open' });
  await emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 440 } } } });
  const before = wa.socks.length;
  const again = createReader({ dir, key: KEY, baileys: wa, logger: { error() {}, warn() {} } });
  await new Promise((r) => again.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => again.close(r)));
  assert.equal(wa.socks.length, before);
  const r = await fetch(`http://127.0.0.1:${again.address().port}/person-1`, { headers: { authorization: `Bearer ${KEY}` } });
  assert.match((await r.json()).why, /Another program took this link/);
  again.closeAllConnections();
});

test('an edit joined to its message keeps its place among the others', async (t) => {
  const { call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  const T = now();
  const joined = (id) => ({ ...msg(ORDERS, id, '', { participant: SAM, message: { editedMessage: { message: { conversation: 'pay 130' } } } }), messageTimestamp: T + 20 });
  const edit120 = (id) => ({ ...change(id, SAM, 14, 'pay 120'), messageTimestamp: T + 10 });
  await emit('messages.upsert', { messages: [edit120('a')] });
  await emit('messages.upsert', { messages: [joined('a')] });
  await emit('messages.upsert', { messages: [joined('b')] });
  await emit('messages.upsert', { messages: [edit120('b')] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'c', 'pay 100', { participant: SAM })] });
  await emit('messaging-history.set', { messages: [joined('c')] });
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [ORDERS] })).body.map((m) => m.text), Array(3).fill('pay 130 (edited)'));
});

test('saved names come separately, and only for chats that are listed', async (t) => {
  const { dir, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await emit('chats.upsert', [{ id: PRIVATE }]);
  await emit('contacts.upsert', [{ id: PRIVATE, notify: 'sammy' }, { id: SAM, name: 'NOTACHAT' }]);
  await emit('contacts.upsert', [{ id: PRIVATE, name: 'Sam at Acme' }]);
  await emit('contacts.update', [{ id: PRIVATE, notify: 'sammy' }]);
  assert.equal((await call('GET', '/person-1/chats')).body.find((c) => c.id === PRIVATE).name, 'Sam at Acme');
  assert.doesNotMatch(everyByte(dir), /NOTACHAT/);
});

test('nothing about an unticked chat is on the disk, its name and number included, and it comes back when it is used', async (t) => {
  const { dir, wa, call, emit } = await setup(t);
  const mine = () => everyByte(path.join(dir, 'person-1'));
  await call('POST', '/person-1/link');
  await emit('creds.update', {});
  await emit('connection.update', { connection: 'open' });
  const LID = '55667788@lid';
  await emit('messaging-history.set', { chats: [{ id: PRIVATE, name: 'MUMNAME' }], messages: [msg(PRIVATE, 'a', 'hi'), msg(ORDERS, 'b', 'order')] });
  await emit('lid-mapping.update', { lid: LID, pn: PRIVATE });
  await emit('messages.delete', { keys: [{ remoteJid: PRIVATE, id: 'a' }] });
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  assert.doesNotMatch(mine(), /MUMNAME|447700900001|55667788|Family/);
  // Ticked: kept. Unticked: gone from the disk, still offered.
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }, { id: PRIVATE, workspace: 'w1' }] });
  await emit('messages.upsert', { messages: [msg(LID, 'c', 'WORDS')] });
  assert.match(mine(), /MUMNAME/);
  assert.equal((await call('POST', '/person-1/find', { chats: [PRIVATE] })).body.length, 1);
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  assert.doesNotMatch(mine(), /MUMNAME|447700900001|55667788|WORDS/);
  assert.ok((await call('GET', '/person-1/chats')).body.some((c) => c.name === 'MUMNAME'));
  // The program starts again: only ticked chats and groups, until the next message.
  const again = createReader({ dir, key: KEY, baileys: wa, logger: { error() {}, warn() {} } });
  await new Promise((r) => again.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => (again.close(r), again.closeAllConnections())));
  const list = async () => (await (await fetch(`http://127.0.0.1:${again.address().port}/person-1/chats`, { headers: { authorization: `Bearer ${KEY}` } })).json()).map((c) => [c.id, c.reads]);
  assert.deepEqual(await list(), [[ORDERS, true]]);
  await emit('messages.upsert', { messages: [msg(PRIVATE, 'd', 'again')] });
  assert.deepEqual((await list()).sort(), [[ORDERS, true], [PRIVATE, false]]);
});

test('of the library\'s records only those named reach the disk, and none shows a person', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const f of ['lid-mapping-447700900001.json', 'message-secret-a_b_c.json', 'tctoken-__index.json', 'session-55_1.0.json', 'pre-key-1.json', 'creds.json', 'creds.json.bak', 'new-kind-447700900001.json']) fs.writeFileSync(path.join(dir, f), '1');
  const disk = {};
  const inner = {
    get: async (type, ids) => Object.fromEntries(ids.map((id) => [id, disk[`${type}-${id}`]])),
    async set(d) {
      for (const [k, all] of Object.entries(d)) for (const [id, v] of Object.entries(all)) disk[`${k}-${id}`] = v;
    },
  };
  const store = openStore(path.join(dir, 'db'));
  t.after(() => store.close());
  store.chat({ id: ORDERS, name: 'Trade' });
  store.choose([{ id: ORDERS }]);
  const keys = forgetful(inner, dir, store);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['creds.json', 'creds.json.bak', 'db', 'names.key', 'pre-key-1.json']);
  const S = { secret: Buffer.alloc(32, 7), timestampS: now() };
  const [M1, M2, OLD] = [`${PRIVATE}_${PRIVATE}_M1`, `${ORDERS}_${PRIVATE}_M2`, `${PRIVATE}_${PRIVATE}_M3`];
  const about = {
    'lid-mapping': { 447700900001: '55' }, tctoken: { __index: ['447700900001'] }, 'device-list': { 447700900001: ['0'] },
    'sender-key-memory': { [FAMILY]: { 447700900001: true } }, 'some-later-kind': { 447700900001: 1 }, session: { '447700900001.0': 's' },
    'identity-key': { '447700900001.0': 'i' }, 'sender-key': { [`${FAMILY}::447700900001::0`]: 'k' }, 'pre-key': { 5: 'p' },
  };
  await keys.set({ ...about, 'message-secret': { [M1]: S, [M2]: S, [OLD]: { ...S, timestampS: now() - 100_000 } } });
  assert.doesNotMatch(JSON.stringify(disk), /447700900001|222@g/);
  assert.deepEqual(Object.keys(disk).map((k) => k.replace(/x[0-9a-f]{64}/, 'X')).sort(), ['identity-key-X', 'pre-key-5', 'sender-key-X', 'session-X']);
  for (const [type, all] of Object.entries(about)) assert.deepEqual(await keys.get(type, Object.keys(all)), all, type);
  assert.deepEqual(Object.keys(await keys.get('message-secret', [M1, M2, OLD])), [M1, M2], 'one over a day old is not held');
  // Started again: what was in memory has gone. The keys that open messages, and a ticked chat's secret, have not.
  const again = forgetful(inner, dir, store);
  assert.deepEqual(await again.get('lid-mapping', ['447700900001']), {});
  assert.deepEqual(await again.get('session', ['447700900001.0']), about.session);
  const after = await again.get('message-secret', [M1, M2]);
  assert.deepEqual(Object.keys(after), [M2]);
  assert.ok(S.secret.equals(after[M2].secret));
  store.choose([]);
  assert.deepEqual(await again.get('message-secret', [M2]), {}, 'unticked: gone');
  assert.doesNotMatch(everyByte(path.join(dir, 'db')), /_M2|447700900001/);
});

test('names saved by an earlier version leave the file as the reader starts', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  openStore(dir).close();
  const { default: Database } = await import('../whatsapp/node_modules/better-sqlite3/lib/index.js').catch(() => import('better-sqlite3'));
  const db = new Database(path.join(dir, 'messages.db'));
  for (let i = 0; i < 200; i++) db.prepare('INSERT INTO chats (id, name) VALUES (?, ?)').run(`${i}@g.us`, `OLDNAME${i}`);
  db.close();
  assert.match(everyByte(dir), /OLDNAME/);
  const s = openStore(dir);
  assert.doesNotMatch(everyByte(dir), /OLDNAME/);
  s.close();
});

test('a deletion under one id counts when the message comes under the other', async (t) => {
  const { call, emit } = await setup(t);
  const LID = '55667788@lid';
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await emit('chats.upsert', [{ id: PRIVATE, name: 'Sam' }]);
  await call('PUT', '/person-1/chats', { chats: [{ id: PRIVATE }] });
  await emit('messages.upsert', { messages: [msg(LID, 'z', '', { message: { protocolMessage: { type: 0, key: { id: 'a' } } } })] });
  await emit('lid-mapping.update', { lid: LID, pn: PRIVATE });
  await emit('messaging-history.set', { messages: [msg(PRIVATE, 'a', 'DELETED WORDS'), msg(PRIVATE, 'b', 'stays')] });
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [PRIVATE] })).body.map((m) => m.text), ['stays']);
});

test('an edit waiting on the member list is applied as the list comes', async (t) => {
  const { wa, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  let open;
  const group = { id: ORDERS, subject: 'Trade', participants: [{ id: '55@lid', lid: '55@lid', phoneNumber: BOSS }] };
  wa.socks[0].groupFetchAllParticipating = () => new Promise((r) => { open = () => r({ a: group }); });
  await emit('connection.update', { connection: 'open' });
  await emit('chats.upsert', [{ id: ORDERS, name: 'Trade' }]);
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'a', 'pay 100', { participant: BOSS })] });
  await emit('messages.upsert', { messages: [change('a', '55@lid', 14, 'pay 120')] });
  open();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [ORDERS] })).body.map((m) => m.text), ['pay 120']);
});

// The real library, where it is installed: what it writes for a message in a chat nobody ticked.
const LIB = new URL('../whatsapp/node_modules/@whiskeysockets/baileys/lib/', import.meta.url);
test('the library itself leaves nothing about an unticked chat', { skip: !fs.existsSync(LIB) && 'the reader is not installed' }, async (t) => {
  const { useMultiFileAuthState } = await import(new URL('index.js', LIB));
  const { MessageSecretStore } = await import(new URL('Utils/message-secret-store.js', LIB));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { state } = await useMultiFileAuthState(dir);
  const run = async (keys) => {
    const s = new MessageSecretStore(keys, () => '447700900099@s.whatsapp.net');
    s.remember({ remoteJid: PRIVATE, id: 'MSGA' }, { conversation: 'hi', messageContextInfo: { messageSecret: Buffer.alloc(32, 3) } }, now());
    await new Promise((r) => setTimeout(r, 300));
    return fs.readdirSync(dir).join(' ');
  };
  assert.match(await run(state.keys), /message-secret-447700900001/, 'as the library does it');
  assert.doesNotMatch(await run(forgetful(state.keys, dir)), /447700900001/);
});

test('check: words as they are now, deleted for everyone, and nothing from a chat nobody ticked', async (t) => {
  const { dir, call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await emit('chats.upsert', [{ id: ORDERS, name: 'Trade' }, { id: FAMILY, name: 'Family' }]);
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  for (const id of ['a', 'b', 'c']) await emit('messages.upsert', { messages: [msg(ORDERS, id, `words ${id}`, { participant: BOSS })] });
  await emit('messages.upsert', { messages: [msg(FAMILY, 'f', 'private', { participant: BOSS }), change('a', BOSS, 14, 'changed')] });
  await emit('messages.upsert', { messages: [msg(ORDERS, 'z', '', { participant: BOSS, message: { protocolMessage: { type: 0, key: { id: 'b' } } } })] });
  await emit('messages.delete', { keys: [{ remoteJid: ORDERS, id: 'c', participant: BOSS }] }); // only on their own phone
  const check = async (chat, ids) => (await call('POST', '/person-1/check', { chat, ids })).body;
  const got = await check(ORDERS, ['a', 'b', 'c', 'never']);
  assert.deepEqual(got.map((m) => [m.id, m.text, !!m.deleted, m.by]), [['a', 'changed', false, BOSS], ['b', undefined, true, BOSS]]);
  // Their own messages carry their own number, so another link's copy of one matches, and still do once the link ends.
  fs.writeFileSync(path.join(dir, 'person-1', 'auth', 'creds.json'), JSON.stringify({ me: { id: '447700900099:12@s.whatsapp.net' } }));
  await emit('messages.upsert', { messages: [{ ...msg(ORDERS, 'm', 'mine'), key: { id: 'm', remoteJid: ORDERS, fromMe: true } }] });
  await emit('connection.update', { connection: 'open' });
  const own = async () => (await check(ORDERS, ['m'])).map((m) => [m.mine, m.by]);
  assert.deepEqual(await own(), [[true, '447700900099@s.whatsapp.net']]);
  await emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: 401 } } } });
  assert.equal(fs.existsSync(path.join(dir, 'person-1', 'auth')), false);
  assert.deepEqual(await own(), [[true, '447700900099@s.whatsapp.net']]);
  await call('POST', '/person-1/link');
  assert.deepEqual(await own(), [], 'a new link starts with nothing');
  assert.deepEqual(await check(FAMILY, ['f']), []);
});

test('history that names the writer beside the key is still theirs to delete', async (t) => {
  const { call, emit } = await setup(t);
  await call('POST', '/person-1/link');
  await emit('connection.update', { connection: 'open' });
  await emit('chats.upsert', [{ id: ORDERS, name: 'Trade' }]);
  await call('PUT', '/person-1/chats', { chats: [{ id: ORDERS }] });
  await emit('messaging-history.set', { messages: [{ ...msg(ORDERS, 'h', 'from history'), participant: BOSS }] });
  assert.equal((await call('POST', '/person-1/check', { chat: ORDERS, ids: ['h'] })).body[0].by, BOSS);
  await emit('messages.upsert', { messages: [msg(ORDERS, 'z', '', { participant: BOSS, message: { protocolMessage: { type: 0, key: { id: 'h' } } } })] });
  assert.deepEqual((await call('POST', '/person-1/find', { chats: [ORDERS] })).body, []);
});

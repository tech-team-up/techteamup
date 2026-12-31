// One WhatsApp linked as WhatsApp Web is. It listens. Nothing here sends, reacts, marks as read or shows as online.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { openStore } from './store.js';
import { readMessage } from './message.js';

// What Baileys hands back can send. Only these four things are taken from it, none of which can.
export const readOnly = (sock) => ({ ev: sock.ev, logout: () => sock.logout(), end: (e) => sock.end?.(e), groups: () => sock.groupFetchAllParticipating() });

// What the library may write beside the link. It keeps a dozen kinds of record, most of them about people: its address
// book, a line for every message (who, where, when), tokens, devices. So only what is named here reaches the disk, and
// a kind added by a later version doesn't.
const PLAIN = ['pre-key', 'app-state-sync-key', 'app-state-sync-version']; // about nobody
const HIDDEN = ['session', 'identity-key', 'sender-key']; // needed to open messages: kept under a scrambled name
const SECRET = 'message-secret';
const DAY = 86_400_000;
const OURS = new RegExp(`^(?:names\\.key$|creds\\.json|(?:${PLAIN.join('|')})-|(?:${HIDDEN.join('|')})-x[0-9a-f]{64}\\.json)`);
export function forgetful(keys, dir, store) {
  const file = path.join(dir, 'names.key');
  if (!fs.existsSync(file)) fs.writeFileSync(file, crypto.randomBytes(32), { mode: 0o600 });
  const salt = fs.readFileSync(file);
  for (const f of fs.readdirSync(dir, { withFileTypes: true })) if (f.isFile() && !OURS.test(f.name)) fs.rmSync(path.join(dir, f.name), { force: true });
  if (!keys) return keys;
  const scrambled = (id) => `x${crypto.createHmac('sha256', salt).update(String(id)).digest('hex')}`;
  const mem = new Map();
  const of = (type) => mem.get(type) || mem.set(type, new Map()).get(type);
  // A message's own secret opens a later edit of it. WhatsApp allows edits for minutes, so a day is plenty. One from a
  // ticked chat is kept with that chat, in case the program starts again in between.
  const keep = (id, v) => {
    const chat = decodeURIComponent(id.split('_')[0]);
    of(SECRET).delete(id);
    if (!v) return store?.secret(chat, id, null);
    const at = v.timestampS ? v.timestampS * 1000 : Date.now();
    if (at < Date.now() - DAY) return undefined;
    const kept = store?.secret(chat, id, JSON.stringify({ ...v, secret: Buffer.from(v.secret).toString('base64') }), at);
    if (!kept) of(SECRET).set(id, { ...v, at });
    return undefined;
  };
  const recall = (id) => {
    const v = of(SECRET).get(id) || JSON.parse(store?.recall(id) || 'null');
    return v && { ...v, secret: Buffer.from(v.secret, 'base64') };
  };
  return {
    ...keys,
    async get(type, ids) {
      if (PLAIN.includes(type)) return keys.get(type, ids);
      const got = HIDDEN.includes(type) ? await keys.get(type, ids.map(scrambled)) : null;
      const read = got ? (id) => got[scrambled(id)] : type === SECRET ? recall : (id) => of(type).get(id);
      return Object.fromEntries(ids.map((id) => [id, read(id)]).filter(([, v]) => v != null));
    },
    async set(data) {
      const out = {};
      for (const [type, all] of Object.entries(data)) {
        if (PLAIN.includes(type)) out[type] = all;
        else if (HIDDEN.includes(type)) out[type] = Object.fromEntries(Object.entries(all).map(([id, v]) => [scrambled(id), v]));
        else if (type === SECRET) for (const [id, v] of Object.entries(all)) keep(id, v);
        else for (const [id, v] of Object.entries(all)) v == null ? of(type).delete(id) : of(type).set(id, v);
      }
      for (const [id, v] of of(SECRET)) if (v.at < Date.now() - DAY) of(SECRET).delete(id);
      if (Object.keys(out).length) await keys.set(out);
    },
  };
}

const HOLD_MOST = 50_000;
const HOLD_MS = 30 * 60_000; // how long recent messages wait, in memory only, for the person to choose their chats

export function createLink({ dir, baileys, logger, library = logger, retryMs = 5000, holdMs = HOLD_MS }) {
  let store = openStore(dir);
  let sock = null;
  let state = 'off';
  let qr = null;
  let why = '';
  let held = null; // [message] until the first choice, then null
  let holdTimer = null;
  let again = null;
  let turn = 0;
  const admins = new Map(); // group -> the ids of its admins, who may delete anyone's message there
  let early = []; // deletions that came before the groups' admins were known
  let late = []; // edits whose message isn't here yet (history can still be on its way), in memory only
  const auth = path.join(dir, 'auth');
  // Another program holds the link: it stays off, also after a restart, until the person links again.
  const taken = path.join(dir, 'taken');
  if (fs.existsSync(taken)) why = fs.readFileSync(taken, 'utf8');
  const linked = () => fs.existsSync(path.join(auth, 'creds.json'));
  const drop = () => {
    clearTimeout(holdTimer);
    held = null;
    late = late.filter((m) => store?.reads(store.one(m.chat)));
  };
  // Who wrote each one, so the app can tell the same message on two links from another given the same id. The writer's
  // program picks the id, so an id alone proves nothing.
  const signed = (rows) => rows.map((m) => ({ ...m, by: m.mine ? store.self() : m.who.endsWith('@g.us') ? '' : m.who })); // '' = not known
  // The person's own number, kept with their messages: those are still theirs once the link and its keys have gone.
  const remember = () => {
    try {
      const { id } = JSON.parse(fs.readFileSync(path.join(auth, 'creds.json'), 'utf8')).me;
      store.self(id.replace(/:\d+(?=@)/, ''));
    } catch {
      return; // not linked yet
    }
  };
  const isAdmin = (m) => m.by.some((x) => admins.get(m.chat)?.has(x) || admins.get(m.chat)?.has(store.one(x)));
  const take = (raw) => {
    const k = raw?.key || {};
    if (k.remoteJidAlt) store.same(k.remoteJid, k.remoteJidAlt);
    const m = readMessage(raw);
    if (!m) return;
    if (k.participantAlt) store.same(k.participant, k.participantAlt);
    m.chat = store.one(m.chat);
    m.who = m.who && store.one(m.who);
    if (m.kind === 'deleted' && m.chat.endsWith('@g.us')) {
      m.by = [k.participant, k.participantAlt, m.who].filter(Boolean);
      if (admins.has(m.chat)) m.admin = isAdmin(m);
      else if (early.length < 10_000) early.push(m);
    }
    if (m.kind === 'message') store.chat({ id: m.chat, name: !m.mine && !m.chat.endsWith('@g.us') ? m.name : '', at: m.at, weak: true });
    if (store.keep(m)) return m.kind === 'message' && late.length ? applyLate() : undefined;
    if (m.kind === 'message' && held && !store.reads(m.chat) && held.length < HOLD_MOST) held.push(m);
    if (m.kind === 'edited' && (held || store.reads(m.chat)) && late.length < 10_000) late.push(m);
    return undefined;
  };
  const now = (m) => ({ ...m, chat: store.one(m.chat), who: m.who && store.one(m.who) });
  const applyLate = () => (late = late.filter((m) => !store.keep(now(m))));
  // Deleted on this person's own phone: gone here too, whoever wrote it. (The library doesn't pass on Clear chat, so
  // the page says to untick a cleared chat.)
  const forget = (x) => {
    if (x.all) {
      const chat = store.one(x.jid);
      held = held && held.filter((m) => store.one(m.chat) !== chat);
      late = late.filter((m) => store.one(m.chat) !== chat);
      return store.empty(chat);
    }
    for (const k of x.keys || []) if (k?.id && k.remoteJid) store.keep({ kind: 'deleted', chat: store.one(k.remoteJid), id: k.id, mine: !!k.fromMe, who: '', admin: true });
    return undefined;
  };
  const safely = (fn) => (x) => {
    try {
      const r = fn(x);
      r?.catch?.((e) => logger.error({ err: e.message }, 'whatsapp reader'));
    } catch (e) {
      logger.error({ err: e.message }, 'whatsapp reader');
    }
  };

  // The phone's saved names, for chats already listed: an address book is never kept.
  const names = (contacts) => {
    const listed = new Set(store.chats({ all: true }).map((x) => x.id));
    for (const c of contacts) {
      if (!c?.id) continue;
      for (const o of [c.lid, c.phoneNumber]) if (o) store.same(c.id, o);
      if (listed.has(store.one(c.id))) store.chat({ id: c.id, name: c.name || c.verifiedName || c.notify, weak: !c.name });
    }
  };

  async function groups() {
    for (const g of Object.values(await sock.groups())) {
      store.chat({ id: g.id, name: g.subject });
      const ids = new Set();
      for (const p of g.participants || []) {
        if (p.lid && p.phoneNumber) store.same(p.lid, p.phoneNumber);
        if (p.admin || p.isAdmin || p.isSuperAdmin) for (const x of [p.id, p.lid, p.phoneNumber]) if (x) ids.add(x).add(store.one(x));
      }
      admins.set(g.id, ids);
    }
    const was = early;
    early = [];
    for (const m of was) store.keep({ ...now(m), admin: isAdmin(m) });
    applyLate(); // an edit under an id only the member list explains
  }

  async function start({ fresh = false } = {}) {
    clearTimeout(again);
    const mine = ++turn;
    admins.clear(); // who runs a group may have changed while the line was down
    if (fresh) {
      // A new link starts with nothing: no old keys, no old choices, no old words.
      fs.rmSync(auth, { recursive: true, force: true });
      fs.rmSync(taken, { force: true });
      store.clear();
      early = [];
      late = [];
      drop();
      held = [];
      holdTimer = setTimeout(drop, holdMs);
      holdTimer.unref?.();
    }
    state = 'starting';
    why = '';
    fs.mkdirSync(auth, { recursive: true, mode: 0o700 }); // its files are private by the reader's umask, and by this folder
    const { state: creds, saveCreds } = await baileys.useMultiFileAuthState(auth);
    if (mine !== turn) return;
    sock = readOnly(baileys.makeWASocket({ auth: { ...creds, keys: forgetful(creds.keys, auth, store) }, logger: library, markOnlineOnConnect: false, enableRecentMessageCache: false, syncFullHistory: false, generateHighQualityLinkPreview: false, browser: ['TechTeamUp (reads only)', 'Chrome', '1.0'] }));
    const on = (name, fn) => sock.ev.on(name, safely((x) => (mine === turn ? fn(x) : undefined)));
    on('creds.update', async () => {
      await saveCreds();
    });
    on('messaging-history.set', ({ chats = [], contacts = [], messages = [] }) => {
      for (const c of [...chats, ...contacts]) for (const o of [c.lid, c.lidJid, c.pnJid, c.phoneNumber]) if (o && c.id) store.same(c.id, o);
      for (const c of chats) store.chat({ id: c.id, name: c.name, at: Number(c.conversationTimestamp || 0) * 1000 });
      names(contacts);
      messages.forEach(take);
      applyLate();
    });
    on('contacts.upsert', names);
    on('contacts.update', names);
    on('chats.upsert', (cs) => cs.forEach((c) => store.chat({ id: c.id, name: c.name, at: Number(c.conversationTimestamp || 0) * 1000 })));
    on('groups.update', (gs) => gs.forEach((g) => g.subject && store.chat({ id: g.id, name: g.subject })));
    on('lid-mapping.update', (x) => [].concat(x).forEach((y) => y?.lid && y?.pn && store.same(y.lid, y.pn)));
    on('groups.upsert', () => groups());
    on('group-participants.update', (x) => (['promote', 'demote'].includes(x.action) ? groups() : undefined));
    on('messages.upsert', ({ messages }) => messages.forEach(take));
    // An edit WhatsApp sent encrypted comes here once it is opened, under its writer's key and the message's id.
    on('messages.update', (us) => us.forEach(({ key, update }) => {
      const edited = update?.message?.editedMessage?.message;
      if (edited && key?.id) take({ key, messageTimestamp: update.messageTimestamp, message: { protocolMessage: { type: 14, key: { id: key.id }, editedMessage: edited } } });
    }));
    on('messages.delete', forget);
    on('chats.delete', (ids) => ids.forEach((id) => {
      forget({ jid: id, all: true });
      store.empty(store.one(id), { all: true });
    }));
    on('connection.update', async (u) => {
      if (u.qr) {
        qr = u.qr;
        state = 'scan';
      }
      if (u.connection === 'open') {
        qr = null;
        state = 'on';
        remember();
        await groups().catch((e) => {
          logger.warn({ err: e.message }, 'whatsapp groups');
          setTimeout(safely(() => (mine === turn ? groups() : undefined)), 60_000).unref?.();
        });
      }
      if (u.connection === 'close') {
        qr = null;
        const code = u.lastDisconnect?.error?.output?.statusCode;
        const R = baileys.DisconnectReason;
        if (code === R.loggedOut || code === R.forbidden) {
          // Unlinked on the phone, or stopped by WhatsApp: the keys are dead. What was read stays until the person removes it.
          remember();
          fs.rmSync(auth, { recursive: true, force: true });
          drop();
          state = 'off';
          why = code === R.forbidden ? 'WhatsApp has restricted this account. Open WhatsApp on the phone to see why.' : 'It was unlinked on the phone.';
        } else if (code === R.connectionReplaced) {
          state = 'off';
          why = 'Another program took this link over. Before you link again, remove TechTeamUp on the phone, in Linked devices.';
          fs.writeFileSync(taken, why);
        } else if (!linked() && code !== R.restartRequired) {
          drop();
          state = 'off';
          why = 'The code wasn\u2019t scanned in time, or WhatsApp didn\u2019t accept the link. Try again.';
        } else {
          state = 'starting';
          again = setTimeout(safely(() => start()), code === R.restartRequired ? 0 : retryMs);
        }
      }
    });
  }

  return {
    start,
    linked,
    resumes: () => linked() && !fs.existsSync(taken),
    status: () => ({ state, qr, why, linked: linked(), choosing: !!held }),
    chats: (o) => store.chats(o),
    choose(list) {
      store.choose(list);
      // The rest go on waiting until the half hour is up, for chats that come late.
      held = held && held.filter((m) => !store.reads(store.one(m.chat)) || (store.keep(now(m)), false));
      if (!held) late = late.filter((m) => store.reads(store.one(m.chat)));
      applyLate();
    },
    find: (o) => signed(store.find(o)),
    check: (o) => signed(store.check(o)),
    sweep: () => store.sweep(),
    // Tells WhatsApp the link is over, then removes the keys and everything that was read.
    async remove() {
      turn += 1;
      clearTimeout(again);
      drop();
      let told = !linked();
      try {
        if (sock && linked()) {
          await Promise.race([sock.logout(), new Promise((_, no) => setTimeout(() => no(new Error('no answer')), 10_000).unref())]);
          told = true;
        }
      } catch (e) {
        logger.warn({ err: e.message }, 'whatsapp logout');
      }
      sock?.end?.(undefined);
      sock = null;
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
      store = null;
      state = 'off';
      return { told };
    },
    stop() {
      turn += 1;
      clearTimeout(again);
      drop();
      sock?.end?.(undefined);
      store?.close();
    },
  };
}

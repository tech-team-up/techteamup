// One linked WhatsApp's own database. On the disk (main): the ticked chats and their words. In memory only (mem), gone
// when the program stops: the names of every other chat, so they can be offered.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const like = (w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const WEEK = 7 * 86_400_000;

export function openStore(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'messages.db');
  const db = new Database(file);
  fs.chmodSync(file, 0o600);
  db.pragma('journal_mode = WAL');
  db.pragma('secure_delete = ON');
  db.exec("ATTACH ':memory:' AS mem");
  for (const at of ['main', 'mem']) db.exec(`CREATE TABLE IF NOT EXISTS ${at}.chats (id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', grp INTEGER NOT NULL DEFAULT 0, seen INTEGER NOT NULL DEFAULT 0, reads INTEGER NOT NULL DEFAULT 0, workspace TEXT);
    CREATE TABLE IF NOT EXISTS ${at}.dropped (chat TEXT NOT NULL, id TEXT NOT NULL, mine INTEGER NOT NULL, who TEXT NOT NULL, any INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (chat, id, mine, who, any));
    CREATE TABLE IF NOT EXISTS ${at}.same (lid TEXT PRIMARY KEY, id TEXT NOT NULL);`);
  db.exec(`CREATE TABLE IF NOT EXISTS messages (chat TEXT NOT NULL REFERENCES chats(id), id TEXT NOT NULL, at INTEGER NOT NULL, mine INTEGER NOT NULL, who TEXT NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, ends INTEGER, edited INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (chat, id));
    CREATE INDEX IF NOT EXISTS messages_at ON messages (chat, at);
    CREATE TABLE IF NOT EXISTS self (one INTEGER PRIMARY KEY CHECK (one = 1), id TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS secrets (id TEXT PRIMARY KEY, chat TEXT NOT NULL, value TEXT NOT NULL, at INTEGER NOT NULL);
    DELETE FROM main.same WHERE id NOT IN (SELECT id FROM main.chats WHERE reads = 1);
    DELETE FROM main.dropped WHERE chat NOT IN (SELECT id FROM main.chats WHERE reads = 1);
    DELETE FROM main.chats WHERE reads = 0;`);
  // WhatsApp has two ids for one person: a phone number's, and a private one (@lid). One chat here, whichever comes.
  const one = (id) => db.prepare('SELECT id FROM main.same WHERE lid = ? UNION ALL SELECT id FROM mem.same WHERE lid = ?').get(id, id)?.id || id;
  const reads = (id) => !!db.prepare('SELECT 1 FROM main.chats WHERE id = ?').get(id);
  const row = (id) => db.prepare('SELECT * FROM main.chats WHERE id = ? UNION ALL SELECT * FROM mem.chats WHERE id = ?').get(id, id);
  const put = (c) => db.prepare(`INSERT OR REPLACE INTO ${c.reads ? 'main' : 'mem'}.chats (id, name, grp, seen, reads, workspace) VALUES (?, ?, ?, ?, ?, ?)`).run(c.id, c.name, c.grp, c.seen, c.reads, c.workspace);
  // What belongs to a chat goes with it: to the disk when it is ticked, back to memory when it isn't.
  const move = (id, from, to) => {
    if (from === 'main') db.prepare('DELETE FROM secrets WHERE chat = ?').run(id);
    db.prepare(`INSERT OR REPLACE INTO ${to}.same SELECT * FROM ${from}.same WHERE id = ?`).run(id);
    db.prepare(`INSERT OR REPLACE INTO ${to}.dropped SELECT * FROM ${from}.dropped WHERE chat = ?`).run(id);
    db.prepare(`DELETE FROM ${from}.same WHERE id = ?`).run(id);
    db.prepare(`DELETE FROM ${from}.dropped WHERE chat = ?`).run(id);
    db.prepare(`DELETE FROM ${from}.chats WHERE id = ?`).run(id);
  };
  // Deleted means gone from the disk too: the write-ahead log would still hold the words.
  const wipe = () => db.pragma('wal_checkpoint(TRUNCATE)');
  db.exec('VACUUM main');
  wipe();
  const gone = (r) => (r.changes > 0 ? (wipe(), true) : false);
  const sweep = () => {
    for (const at of ['main', 'mem']) db.prepare(`DELETE FROM ${at}.dropped WHERE at < ?`).run(Date.now() - WEEK);
    db.prepare('DELETE FROM secrets WHERE at < ?').run(Date.now() - 86_400_000);
    return gone(db.prepare('DELETE FROM messages WHERE ends IS NOT NULL AND ends <= ?').run(Date.now()));
  };
  return {
    one,
    same(a, b) {
      const [lid, id] = String(a).endsWith('@lid') ? [a, b] : [b, a];
      if (!String(lid).endsWith('@lid') || !String(id).endsWith('@s.whatsapp.net') || one(lid) === id) return;
      db.transaction(() => {
        const was = row(lid);
        const is = row(id);
        const on = !!(is?.reads || was?.reads);
        db.prepare(`INSERT OR REPLACE INTO ${on ? 'main' : 'mem'}.same (lid, id) VALUES (?, ?)`).run(lid, id);
        db.prepare('UPDATE messages SET who = ? WHERE who = ?').run(id, lid);
        for (const at of ['main', 'mem']) {
          db.prepare(`UPDATE OR IGNORE ${at}.dropped SET who = ? WHERE who = ?`).run(id, lid);
          db.prepare(`UPDATE OR IGNORE ${at}.dropped SET chat = ? WHERE chat = ?`).run(id, lid);
        }
        if (on) move(id, 'mem', 'main'); // deletions remembered under the other id come too
        if (!was) return;
        // Both picked, for different workspaces: the choice already on the number's chat stands, and the other's words go.
        const pick = is?.reads ? is : was.reads ? was : is || was;
        put({ id, name: is?.name || was.name, grp: 0, seen: Math.max(is?.seen || 0, was.seen), reads: on ? 1 : 0, workspace: on ? pick.workspace : null });
        if (!is?.reads || is.workspace === was.workspace) db.prepare('UPDATE OR IGNORE messages SET chat = ? WHERE chat = ?').run(id, lid);
        db.prepare('DELETE FROM messages WHERE chat = ?').run(lid);
        db.prepare('UPDATE secrets SET chat = ? WHERE chat = ?').run(id, lid);
        for (const at of ['main', 'mem']) db.prepare(`DELETE FROM ${at}.chats WHERE id = ?`).run(lid);
      })();
      wipe();
    },
    // weak: only what the sender calls themselves, used until the phone gives the saved name.
    chat({ id, name = '', at = 0, weak = false }) {
      if (!/@(s\.whatsapp\.net|lid|g\.us)$/.test(id)) return; // no status posts, channels or broadcasts
      id = one(id);
      db.prepare(`INSERT INTO ${reads(id) ? 'main' : 'mem'}.chats (id, name, grp, seen) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = CASE WHEN excluded.name != '' AND (name = '' OR NOT ?) THEN excluded.name ELSE name END, seen = MAX(seen, excluded.seen)`).run(id, String(name || '').slice(0, 200), id.endsWith('@g.us') ? 1 : 0, at, weak ? 1 : 0);
    },
    reads,
    // The linked person's own number.
    self(id) {
      if (id) db.prepare('INSERT OR REPLACE INTO self (one, id) VALUES (1, ?)').run(id);
      return db.prepare('SELECT id FROM self').get()?.id || '';
    },
    // What this link knows of these messages, for a group that another link reads too: its words as they are now, and
    // who deleted one. The app decides whether they had the say (keep above has the rule). One somebody removed only
    // from their own phone (any, and nobody named) says nothing about the message.
    check({ chat, ids }) {
      if (!reads(chat)) return [];
      const list = JSON.stringify((ids || []).slice(0, 2000).map(String));
      return [
        ...db.prepare('SELECT id, mine, who, text, edited FROM messages WHERE chat = ? AND id IN (SELECT value FROM json_each(?))').all(chat, list),
        ...db.prepare("SELECT id, mine, who, any, 1 AS deleted FROM main.dropped WHERE chat = ? AND NOT (any = 1 AND who = '') AND id IN (SELECT value FROM json_each(?))").all(chat, list),
      ].map((m) => ({ ...m, mine: !!m.mine }));
    },
    // What opens a later edit of a ticked chat's message (link.js). false: not ticked, so it isn't kept here.
    secret(chat, id, value, at = 0) {
      if (value == null) return gone(db.prepare('DELETE FROM secrets WHERE id = ?').run(id));
      if (!reads(one(chat))) return false;
      db.prepare('INSERT OR REPLACE INTO secrets (id, chat, value, at) VALUES (?, ?, ?, ?)').run(id, one(chat), value, at);
      return true;
    },
    recall: (id) => db.prepare('SELECT value FROM secrets WHERE id = ?').get(id)?.value,
    // Everything forgotten: a new link starts with nothing chosen.
    clear() {
      db.exec('DELETE FROM messages; DELETE FROM secrets; DELETE FROM self');
      for (const at of ['main', 'mem']) db.exec(`DELETE FROM ${at}.chats; DELETE FROM ${at}.same; DELETE FROM ${at}.dropped`);
      wipe();
    },
    // The one way in for words: anything from a chat nobody chose stops here. A change to a message counts only from
    // whoever wrote it; an admin of the group (m.admin) may also delete one.
    keep(m) {
      if (!m) return false;
      // A deletion can come before the message does (history arrives late), so its id is remembered, never its words.
      if (m.kind === 'deleted') db.prepare(`INSERT OR REPLACE INTO ${reads(m.chat) ? 'main' : 'mem'}.dropped (chat, id, mine, who, any, at) VALUES (?, ?, ?, ?, ?, ?)`).run(m.chat, m.id, m.mine ? 1 : 0, m.who, m.admin ? 1 : 0, Date.now());
      if (!reads(m.chat)) return false;
      if (m.kind === 'deleted') return gone(db.prepare('DELETE FROM messages WHERE chat = ? AND id = ? AND (? OR (mine = ? AND (mine = 1 OR who = ?)))').run(m.chat, m.id, m.admin ? 1 : 0, m.mine ? 1 : 0, m.who));
      if (m.kind === 'edited') {
        const was = db.prepare('SELECT edited FROM messages WHERE chat = ? AND id = ? AND mine = ? AND (mine = 1 OR who = ?)').get(m.chat, m.id, m.mine ? 1 : 0, m.who);
        // An older edit that comes late never puts back what a newer one changed.
        if (was && m.at >= was.edited) gone(db.prepare('UPDATE messages SET text = ?, edited = ? WHERE chat = ? AND id = ?').run(m.text, m.at, m.chat, m.id));
        return !!was;
      }
      if (m.ends && m.ends <= Date.now()) return false;
      if (db.prepare('SELECT 1 FROM main.dropped WHERE chat = ? AND id = ? AND (any = 1 OR (mine = ? AND (mine = 1 OR who = ?)))').get(m.chat, m.id, m.mine ? 1 : 0, m.who)) return false;
      if (m.joined && this.keep({ ...m, kind: 'edited' })) return true;
      return db.prepare('INSERT OR IGNORE INTO messages (chat, id, at, mine, who, name, text, ends, edited) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(m.chat, m.id, m.at, m.mine ? 1 : 0, m.who, m.name, m.text, m.ends, m.joined ? m.at : 0).changes > 0;
    },
    // A chat emptied on the phone, or deleted there: then it is no longer ticked either.
    empty(id, { all = false } = {}) {
      db.prepare('DELETE FROM messages WHERE chat = ?').run(id);
      db.prepare('DELETE FROM secrets WHERE chat = ?').run(id);
      if (all) for (const at of ['main', 'mem']) for (const [t, k] of [['chats', 'id'], ['same', 'id'], ['dropped', 'chat']]) db.prepare(`DELETE FROM ${at}.${t} WHERE ${k} = ?`).run(id);
      wipe();
    },
    // The whole choice at once: [{ id, workspace }]. A chat left out is no longer read, and its words go.
    choose(list) {
      db.transaction(() => {
        const want = new Map(list.map((c) => [String(c.id), c.workspace ?? null]));
        for (const c of db.prepare('SELECT * FROM main.chats').all()) {
          if (want.has(c.id)) continue;
          db.prepare('DELETE FROM messages WHERE chat = ?').run(c.id);
          move(c.id, 'main', 'mem');
          put({ ...c, reads: 0, workspace: null });
        }
        for (const [id, w] of want) {
          const c = row(id);
          if (!c) throw Object.assign(new Error('One of those chats has gone. Open the page again.'), { status: 409 });
          if (c.reads) db.prepare('UPDATE main.chats SET workspace = ? WHERE id = ?').run(w, id);
          else {
            move(id, 'mem', 'main');
            put({ ...c, reads: 1, workspace: w });
          }
        }
      })();
      wipe();
    },
    chats: ({ all = false } = {}) => db.prepare(`SELECT id, name, grp AS "group", seen, reads, workspace FROM (SELECT * FROM main.chats${all ? ' UNION ALL SELECT * FROM mem.chats' : ''}) ORDER BY reads DESC, seen DESC, name`).all().map((c) => ({ ...c, group: !!c.group, reads: !!c.reads })),
    find({ chats, words = '', since = 0, before = Number.MAX_SAFE_INTEGER, limit = 60 }) {
      sweep();
      const from = [...new Set(chats)].filter(reads);
      if (!from.length) return [];
      const w = String(words).trim().split(/\s+/).filter(Boolean).slice(0, 8);
      const max = Math.min(Math.max(Number(limit) || 60, 1), 200);
      const got = db.prepare(`SELECT m.chat, c.name AS chat_name, m.at, m.mine, m.name, m.who, m.text, m.edited, m.id FROM messages m JOIN main.chats c ON c.id = m.chat
        WHERE m.chat IN (${from.map(() => '?').join(',')}) AND m.at >= ? AND m.at < ?${w.map(() => " AND m.text LIKE ? ESCAPE '\\'").join('')} ORDER BY m.at DESC LIMIT ?`)
        .all(...from, since, before, ...w.map(like), max + 500);
      // WhatsApp counts in whole seconds: the oldest second is given whole, so nothing in it is skipped.
      const edge = got[max - 1]?.at;
      return got.filter((m, i) => i < max || m.at === edge).reverse().map((m) => ({ ...m, mine: !!m.mine }));
    },
    sweep,
    close: () => db.close(),
  };
}

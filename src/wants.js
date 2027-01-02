// Somebody needs more than they get, or their job has changed. The agent puts it to a company owner, whose tap gives it
// (knows.js confirm). Until then nothing is any different, and the agent is never told which kinds it came to.
import { confirm, gains, jobOf, kindNamed, note, owners, readHref, rowsOf, sayLevel, sayNew, stamp, suggest, tell } from './knows.js';
import { isOwner } from './teams.js';

const bad = (m, status = 400) => Object.assign(new Error(m), { status });
const LEVEL = { none: 0, some: 1, all: 2 };
const same = (a, b) => stamp([{ ...a, kind_id: 0 }]) === stamp([{ ...b, kind_id: 0 }]);
// Nothing they have now would go: what somebody asks for themselves only ever adds.
const keeps = (r, was) => !was || LEVEL[r.level] > LEVEL[was.level] || (r.level === was.level && (r.level !== 'some' || ((r.whose === was.whose || was.whose === 'own') && r.leaves.every((l) => was.leaves.includes(l)))));

// What a yes would change, in words: [name, what of it, what they have now].
export function changes(db, uid) {
  const on = new Map(rowsOf(db, uid, 'on').map((r) => [r.kind_id, r]));
  const up = (s) => s[0].toUpperCase() + s.slice(1);
  return rowsOf(db, uid, 'suggested').filter((r) => { const was = on.get(r.kind_id); return was ? stamp([was]) !== stamp([r]) : r.level !== 'none'; })
    .map((r) => { const was = on.get(r.kind_id); return [r.name, r.level === 'none' ? 'Stops getting this' : up(sayNew(r, was)), was && was.level !== 'none' && r.level !== 'none' ? sayLevel(was) : '']; });
}

export function createWants({ db, sorts, tasks = null, log = console, now = Date.now }) {
  const nameOf = (id) => db.prepare('SELECT name FROM users WHERE id = ?').get(id)?.name || 'Somebody';
  const openFor = (uid) => db.prepare('SELECT * FROM info_wants WHERE user_id = ? AND ended_at IS NULL ORDER BY id').all(uid);
  const href = (id) => `/admin/knows/ask/${id}`;
  const api = {
    alert: () => {}, // (owner ids, title, line, url): set by the app, so it reaches their devices
    openFor,
    get: (id) => db.prepare('SELECT * FROM info_wants WHERE id = ?').get(id) || null,
    // by: whoever the work is for. uid: whose access. job: what they do now, where that has changed.
    async ask({ by, uid, what, job = '', taskId = null }) {
      const words = String(what || '').replace(/\s+/g, ' ').trim().slice(0, 300);
      if (!words) throw bad('Say what they need, in a few words.');
      const boss = isOwner(db, by);
      if (by !== uid && !boss) throw bad('Somebody can only ask for themselves. A company owner can ask for anybody.', 403);
      if (isOwner(db, uid)) return { asked: false, why: 'owner' };
      const now_ = String(job || '').replace(/\s+/g, ' ').trim().slice(0, 500);
      const on = new Map(rowsOf(db, uid, 'on').map((r) => [r.kind_id, r]));
      const mine = openFor(uid).flatMap((w) => JSON.parse(w.kinds));
      const waiting = new Map(rowsOf(db, uid, 'suggested').map((r) => [r.kind_id, r]));
      const rows = (await sorts.propose(uid, { say: words, job: now_, theirs: !boss })).flatMap((r) => {
        const kind = kindNamed(db, r.kind);
        if (!kind || kind.never || kind.open_all) return [];
        const was = waiting.get(kind.id) || on.get(kind.id);
        const row = { level: r.level, whose: r.level === 'some' ? r.whose : 'everyone', leaves: r.level === 'some' ? r.leaves : [], saw: kind.details };
        if (!was ? r.level === 'none' : same(row, was) && !gains(row, was).length) return [];
        return boss || keeps(row, was) ? [{ ...r, id: kind.id }] : [];
      });
      if (!rows.length && !now_) return { asked: false, why: 'nothing' };
      const id = db.transaction(() => {
        if (rows.length) suggest(db, uid, rows, rows);
        const ids = JSON.stringify([...new Set([...mine, ...rows.map((r) => r.id)])]);
        const had = openFor(uid).find((w) => w.task_id === taskId);
        db.prepare('UPDATE info_wants SET kinds = ? WHERE user_id = ? AND ended_at IS NULL').run(ids, uid);
        if (had) db.prepare('UPDATE info_wants SET what = ?, job = ? WHERE id = ?').run(words, now_ || had.job, had.id);
        const w = had?.id ?? Number(db.prepare('INSERT INTO info_wants (user_id, by_id, task_id, what, job, kinds, at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(uid, by, taskId, words, now_, ids, now()).lastInsertRowid);
        note(db, by, uid, `asked for a change in what they get: "${words}"`);
        return w;
      })();
      const line = by === uid ? `${nameOf(uid)} is asking for more from the agent.` : `What ${nameOf(uid)} gets is ready for your yes.`;
      for (const o of owners(db)) { readHref(db, o, href(id)); tell(db, o, line, href(id)); }
      try { api.alert(owners(db).filter((o) => o !== by), line, 'Have a look, then say yes or not now.', href(id)); } catch (e) { log.error?.(`who gets what, asking an owner: ${e.message}`); }
      return { asked: true, id, href: href(id) };
    },
    // An owner's answer. yes: with what they were shown (seen), so they give what they read.
    answer(id, by, yes, seen = '') {
      const w = api.get(id);
      if (!w) throw bad('That isn’t here any more.', 404);
      if (!isOwner(db, by)) throw bad('Only a company owner can decide who may have what.', 403);
      if (w.ended_at) throw bad('This has been answered already.', 409);
      if (yes) {
        const gave = changes(db, w.user_id);
        if (rowsOf(db, w.user_id, 'suggested').length) confirm(db, by, w.user_id, seen);
        else if (!w.job) throw bad('This changed while you were reading it. Have another look.', 409);
        db.prepare('UPDATE info_wants SET gave = ? WHERE user_id = ? AND ended_at IS NULL').run(JSON.stringify(gave), w.user_id);
        return api.settled(w.user_id, by);
      }
      for (const k of JSON.parse(w.kinds)) db.prepare("DELETE FROM info_access WHERE user_id = ? AND kind_id = ? AND state = 'suggested'").run(w.user_id, k);
      note(db, by, w.user_id, 'said not now');
      return end(w.user_id, by, 'no');
    },
    // Confirmed, here or on Who gets what: everything waiting for that person has its answer.
    settled(uid, by) {
      const job = openFor(uid).map((w) => w.job).filter(Boolean).at(-1);
      if (job && job !== jobOf(db, uid)) {
        db.prepare('INSERT INTO info_jobs (user_id, job, at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET job = excluded.job, at = excluded.at').run(uid, job, now());
        note(db, by, uid, `changed their job to "${job}"`);
      }
      return end(uid, by, 'yes');
    },
  };
  function end(uid, by, said) {
    const open = openFor(uid);
    for (const w of open) {
      db.prepare('UPDATE info_wants SET ended_at = ?, said = ?, answered_by = ? WHERE id = ?').run(now(), said, by, w.id);
      for (const o of owners(db)) readHref(db, o, href(w.id));
      const t = w.task_id && db.prepare('SELECT ref, status FROM tasks WHERE id = ? AND deleted_at IS NULL').get(w.task_id);
      // Never what it came to: others may read this task.
      const text = said === 'yes' ? `A company owner said yes to the change asked for ${nameOf(uid)}. What they get has changed, so look again at anything they were waiting for here, then carry on.` : `A company owner said not now to the change asked for ${nameOf(uid)}. Say so in a line, and don’t ask for it again unless they want you to.`;
      if (t) tasks?.note?.(t.ref, text, { source: 'Who gets what', act: true, from: w.by_id })?.catch?.((e) => log.error?.(`who gets what, telling ${t.ref}: ${e.message}`));
    }
    return { name: nameOf(uid), said, n: open.length };
  }
  return api;
}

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

// The newest job somebody is waiting to have put down, and everything an owner's yes would settle, in one string.
export const jobWaiting = (db, uid) => db.prepare("SELECT job FROM info_wants WHERE user_id = ? AND ended_at IS NULL AND job <> '' ORDER BY at DESC, id DESC LIMIT 1").get(uid)?.job || '';
export const shownOf = (db, uid) => JSON.stringify([stamp(rowsOf(db, uid, 'suggested')), jobWaiting(db, uid)]);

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
      const waiting = new Map(rowsOf(db, uid, 'suggested').map((r) => [r.kind_id, r]));
      let already = false; // the same change is waiting for an owner from another ask
      const rows = (await sorts.propose(uid, { say: words, job: now_, theirs: !boss, fromNow: true })).flatMap((r) => {
        const kind = kindNamed(db, r.kind);
        if (!r.asked || !kind || kind.never || kind.open_all) return [];
        const live = on.get(kind.id); const was = waiting.get(kind.id);
        const row = { level: r.level, whose: r.level === 'some' ? r.whose : 'everyone', leaves: r.level === 'some' ? r.leaves : [], saw: kind.details };
        if (live ? same(row, live) && !gains(row, live).length : r.level === 'none') return []; // as it is now
        if (was && same(row, was)) { already = true; return []; }
        return boss || (keeps(row, live) && keeps(row, was)) ? [{ ...r, id: kind.id }] : [];
      });
      // Waiting already: this joins it, so whoever asked here hears the answer too.
      if (!rows.length && !now_ && !(already && openFor(uid).length)) return { asked: false, why: 'nothing' };
      const id = db.transaction(() => {
        if (rows.length) suggest(db, uid, rows, rows);
        const touched = rowsOf(db, uid, 'suggested').filter((r) => rows.some((x) => x.id === r.kind_id)).map((r) => stamp([r]));
        const ids = JSON.stringify([...new Set([...openFor(uid).flatMap((w) => JSON.parse(w.kinds)), ...touched])]);
        const had = taskId != null && openFor(uid).find((w) => w.task_id === taskId && w.by_id === by);
        db.prepare('UPDATE info_wants SET kinds = ? WHERE user_id = ? AND ended_at IS NULL').run(ids, uid);
        if (had) db.prepare('UPDATE info_wants SET what = ?, job = ?, at = ? WHERE id = ?').run(words, now_ || had.job, now_ ? Math.max(now(), 1 + db.prepare('SELECT MAX(at) AS at FROM info_wants').get().at) : had.at, had.id);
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
      // Either answer is to what was on the page. Something asked for since gets an answer of its own.
      if (seen !== shownOf(db, w.user_id)) throw bad('This changed while you were reading it. Have another look.', 409);
      if (yes) {
        const rows = rowsOf(db, w.user_id, 'suggested');
        if ((!rows.length && !jobWaiting(db, w.user_id))) throw bad('This changed while you were reading it. Have another look.', 409);
        // Given, put down and answered in one go, or not at all. The tasks hear of it once it stands.
        const done = db.transaction(() => {
          const gave = changes(db, w.user_id);
          if (rows.length) confirm(db, by, w.user_id, stamp(rows));
          db.prepare('UPDATE info_wants SET gave = ? WHERE user_id = ? AND ended_at IS NULL').run(JSON.stringify(gave), w.user_id);
          return settle(w.user_id, by, jobWaiting(db, w.user_id));
        })();
        return hear(done);
      }
      // Only what was asked for here. What an owner has changed since is theirs, and stays for a yes.
      for (const r of rowsOf(db, w.user_id, 'suggested')) if (JSON.parse(w.kinds).includes(stamp([r]))) db.prepare("DELETE FROM info_access WHERE user_id = ? AND kind_id = ? AND state = 'suggested'").run(w.user_id, r.kind_id);
      note(db, by, w.user_id, 'said not now');
      return hear(end(w.user_id, by, 'no'));
    },
    // Confirmed, here or on Who gets what: everything waiting for that person has its answer. job: the one they were shown.
    settled: (uid, by, job = '') => hear(db.transaction(() => settle(uid, by, job))()),
  };
  function settle(uid, by, job) {
    if (job && job !== jobOf(db, uid)) {
      db.prepare('INSERT INTO info_jobs (user_id, job, at) VALUES (?, ?, ?) ON CONFLICT(user_id) DO UPDATE SET job = excluded.job, at = excluded.at').run(uid, job, now());
      note(db, by, uid, `changed their job to "${job}"`);
    }
    return end(uid, by, 'yes');
  }
  function end(uid, by, said) {
    const open = openFor(uid);
    for (const w of open) {
      db.prepare('UPDATE info_wants SET ended_at = ?, said = ?, answered_by = ? WHERE id = ?').run(now(), said, by, w.id);
      for (const o of owners(db)) readHref(db, o, href(w.id));
    }
    return { said, open };
  }
  // Never what it came to, nor whose: others may read the task.
  function hear({ said, open }) {
    const text = said === 'yes' ? 'A company owner said yes to what was asked for here. Look again at anything that was waiting for it, then carry on.' : 'A company owner said not now to what was asked for here. Say so in a line, and don’t ask for it again unless they want you to.';
    for (const w of open) {
      const t = w.task_id && db.prepare('SELECT ref FROM tasks WHERE id = ? AND deleted_at IS NULL').get(w.task_id);
      if (t) tasks?.note?.(t.ref, text, { source: 'Who gets what', act: true, from: w.by_id })?.catch?.((e) => log.error?.(`who gets what, telling ${t.ref}: ${e.message}`));
    }
    return { said, n: open.length };
  }
  return api;
}

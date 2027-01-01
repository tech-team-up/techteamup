// An agent asking a person to sign its browser in to a site, from the task it is for. It asks for nothing but
// their time: the person types the login in the live view (gatedroutes.js), and the agent never sees it.
import { textMax } from './limits.js';

const bad = (m) => Object.assign(new Error(m), { status: 400 });
const NOT_ASKED = { none: 'Nothing was asked', fail: bad };
export const SIGN_IN_WHY = textMax('why', 300, { rest: 'it is one line for the person, and more about it goes in the task', ...NOT_ASKED });
export const SIGN_IN_URL = textMax('url', 500, { rest: 'give the plain address of the sign-in page, without the tracking after it', ...NOT_ASKED });
export const SITE_SHOWS = textMax('shows', 160, { rest: 'it is a few words for the person', ...NOT_ASKED });
export function createSignInAsks({ db, now = Date.now }) {
  db.exec(`CREATE TABLE IF NOT EXISTS sign_in_asks (
    id INTEGER PRIMARY KEY,
    task_id INTEGER NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    agent TEXT NOT NULL,
    url TEXT NOT NULL,
    why TEXT NOT NULL,
    asked_at INTEGER NOT NULL,
    ended_at INTEGER,
    ended_by INTEGER
  );
  CREATE INDEX IF NOT EXISTS sign_in_asks_task ON sign_in_asks(task_id, ended_at);`);
  const has = db.prepare("SELECT name FROM pragma_table_info('sign_in_asks')").all().map((c) => c.name);
  // name: what they call it. left: what the browser couldn't do by itself, said to the person.
  for (const c of ['name', 'left_to_do']) if (!has.includes(c)) db.exec(`ALTER TABLE sign_in_asks ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
  // allow: the workspace that hasn't got this browser yet, for an owner to give it to first.
  if (!has.includes('allow')) db.exec('ALTER TABLE sign_in_asks ADD COLUMN allow INTEGER');
  // shows: what it would show that not everybody here should see, in the assistant's words.
  if (!has.includes('shows')) db.exec("ALTER TABLE sign_in_asks ADD COLUMN shows TEXT NOT NULL DEFAULT ''");
  // own: nobody has saved a login for it, so whoever signs in there uses one of their own.
  if (!has.includes('own')) db.exec('ALTER TABLE sign_in_asks ADD COLUMN own INTEGER NOT NULL DEFAULT 0');
  const view = (r) => r && { id: r.id, taskId: r.task_id, agent: r.agent, url: r.url, site: new URL(r.url).hostname, why: r.why, name: r.name || new URL(r.url).hostname.replace(/^www\./, ''), left: r.left_to_do, shows: r.shows, own: !!r.own, allow: r.allow, askedAt: r.asked_at, open: r.ended_at == null };
  function ask({ taskId, agent, url, why, name = '', left = '', allow = null, shows = '', own = false }) {
    let u;
    try {
      u = new URL(/^[a-z]+:\/\//i.test(String(url)) ? url : `https://${url}`);
    } catch {
      throw bad('Give the address of the page it signs in at.');
    }
    // A name before an @, or one made of look-alike letters, could show the person a site it isn't.
    if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.') || /(^|\.)xn--/.test(u.hostname)) throw bad('Give an ordinary https:// address.');
    u.hostname = u.hostname.replace(/\.+$/, ''); // one way to write a site, so what holds for it always does
    SIGN_IN_URL.check(u.href);
    const w = String(why || '').replace(/\s+/g, ' ').trim();
    if (!w) throw bad(`why is required: one line (${SIGN_IN_WHY.most}) on what it is for.`);
    SIGN_IN_WHY.check(w);
    const seen = String(shows || '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');
    SITE_SHOWS.check(seen);
    // One at a time for a task and browser: a new one takes the last one's place.
    return db.transaction(() => {
      db.prepare('UPDATE sign_in_asks SET ended_at = ? WHERE task_id = ? AND agent = ? AND ended_at IS NULL').run(now(), taskId, agent);
      return view(db.prepare('SELECT * FROM sign_in_asks WHERE id = ?').get(db.prepare('INSERT INTO sign_in_asks (task_id, agent, url, why, name, left_to_do, allow, shows, own, asked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(taskId, agent, u.href, w, String(name).slice(0, 60), String(left).slice(0, 300), allow, seen, own ? 1 : 0, now()).lastInsertRowid));
    })();
  }
  const get = (id) => view(db.prepare('SELECT * FROM sign_in_asks WHERE id = ?').get(Number(id)));
  const openOn = (taskId) => db.prepare('SELECT * FROM sign_in_asks WHERE task_id = ? AND ended_at IS NULL ORDER BY id').all(taskId).map(view);
  const end = (id, by) => db.prepare('UPDATE sign_in_asks SET ended_at = ?, ended_by = ? WHERE id = ? AND ended_at IS NULL').run(now(), by, Number(id)).changes > 0;
  return { ask, get, openOn, end };
}

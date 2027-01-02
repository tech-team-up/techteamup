// Any website or app connected for an assistant by being signed in to it, in the assistant's own browser. There is no
// list of which: the assistant names the site, the browser's gate signs in with a login saved in the company's 1Password
// (lib/browser/signin.py on the server), and only when a site needs a person does anybody get a button to press.
// Connected means its pages load (they often need a request the gate would otherwise hold). Sending still asks.
import { getMeta, setMeta } from './db.js';
import { textMax } from './limits.js';
import { SIGN_IN_URL } from './signinasks.js';

const bad = (m, status = 400) => Object.assign(new Error(m), { status });
export const SITE_NAME = textMax('system', 60, { rest: 'it is only what people call it', none: 'Nothing was done', fail: bad });
export function setupSites(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS connected_sites (
    id INTEGER PRIMARY KEY,
    browser TEXT NOT NULL,
    site TEXT NOT NULL,
    name TEXT NOT NULL,
    url TEXT NOT NULL,
    by_user INTEGER,
    at INTEGER NOT NULL,
    UNIQUE (browser, site)
  );`);
}
export function siteAddress(url) {
  SIGN_IN_URL.check(String(url));
  let u;
  try {
    u = new URL(/^[a-z]+:\/\//i.test(String(url)) ? url : `https://${url}`);
  } catch {
    throw bad('Give the https:// address of the page it signs in at (url). Nothing was done.');
  }
  // A name before an @, or one made of look-alike letters, could show the person a site it isn't.
  if (u.protocol !== 'https:' || u.username || u.password || !u.hostname.includes('.') || /(^|\.)xn--/.test(u.hostname)) throw bad('Give an ordinary https:// address (url). Nothing was done.');
  u.hostname = u.hostname.replace(/\.+$/, ''); // xero.com. is xero.com
  return u;
}

// Microsoft's own sites: Outlook, Teams, SharePoint and the rest open with one sign-in, so one can't be left in alone.
const TOGETHER = [new Set(['microsoft.com', 'microsoftonline.com', 'office.com', 'office365.com', 'office.net', 'cloud.microsoft', 'live.com', 'outlook.com', 'sharepoint.com', 'onedrive.com'])];

export function createSites({ db, call, now = Date.now }) {
  setupSites(db);
  const on = (browser = null) => db.prepare('SELECT * FROM connected_sites WHERE ? IS NULL OR browser = ? ORDER BY name COLLATE NOCASE').all(browser, browser);
  const host = (u) => new URL(u).hostname;
  const tell = (browser, more = []) => call(browser)('POST', '/connected-sites', { sites: [...new Set([...on(browser).map((r) => r.site), ...more])] });
  // The switch an owner has. On unless they turned it off.
  const signsItself = (browser) => getMeta(db, `browser_no_self_sign_in:${browser}`) !== '1';
  const setSignsItself = (browser, yes) => setMeta(db, `browser_no_self_sign_in:${browser}`, yes ? '' : '1');
  // Whether staff may sign in to an ordinary website themselves. An owner's switch too, and on unless turned off.
  const staffSignIn = () => getMeta(db, 'browser_no_staff_sign_in') !== '1';
  const setStaffSignIn = (yes) => setMeta(db, 'browser_no_staff_sign_in', yes ? '' : '1');
  async function add(browser, { url, name = '', by = null, person = false }) {
    const h = host(url);
    const before = on(browser).map((r) => r.site);
    const all = (await tell(browser, [h])).sites || [];
    // The gate knows where a site's own name ends (go.xero.com is xero.com, a shop on myshopify.com is itself).
    const site = all.find((s) => h === s || h.endsWith(`.${s}`)) || h;
    const called = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 60) || site;
    db.prepare('INSERT INTO connected_sites (browser, site, name, url, by_user, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(browser, site) DO UPDATE SET url = excluded.url, at = excluded.at').run(browser, site, called, url, by, now());
    // Somebody signed in there in person: the login in use is theirs now, whoever's it was.
    if (person && by != null) db.prepare('UPDATE connected_sites SET by_user = ? WHERE browser = ? AND site = ?').run(by, browser, site);
    return { ...db.prepare('SELECT * FROM connected_sites WHERE browser = ? AND site = ?').get(browser, site), fresh: !before.includes(site) };
  }
  // In the same browser only: a colleague's own Outlook has nothing to do with the company's.
  const sharing = (r) => on(r.browser).filter((x) => x.id !== r.id && TOGETHER.some((t) => t.has(r.site) && t.has(x.site)));
  async function remove(id) {
    const r = db.prepare('SELECT * FROM connected_sites WHERE id = ?').get(Number(id));
    if (!r) throw bad('That isn’t connected.', 404);
    // Off the list only once the browser has signed out: if it can't, the site still shows and can be tried again.
    // Others the same sign-in opens (Teams with Outlook) go with it. Only a plain yes counts.
    const both = [r, ...sharing(r)];
    const said = await call(r.browser)('POST', '/forget-site', { site: r.site, also: both.slice(1).map((g) => g.site) }, 90_000);
    if (!Number.isInteger(said.signed_out)) throw bad('It may still be signed in. Press Disconnect again in a minute.');
    // A gate from before it could take the others too doesn't name them: they are still signed in, so they stay listed.
    const gone = both.filter((x) => x.id === r.id || said.sites?.includes(x.site));
    for (const g of gone) db.prepare('DELETE FROM connected_sites WHERE id = ?').run(g.id);
    // The gate has taken them off its own list with the sign-in, so a miss here loses nothing.
    await tell(r.browser).catch(() => {});
    return { ...r, gone };
  }
  const find = (browser, what) => {
    const w = String(what || '').trim().toLowerCase();
    return on(browser).find((r) => r.name.toLowerCase() === w || r.site === w || r.site.split('.')[0] === w.replace(/\s+/g, '')) || null;
  };
  // Signing in by itself. { state: in | none | person | which | never | busy | off, why, titles, filled }
  async function signIn(browser, { url, login = '' }) {
    if (!signsItself(browser)) return { state: 'off', why: '', filled: [] };
    return call(browser)('POST', '/sign-in', { url, login }, 150_000);
  }
  // Whether it's one the browser is never signed in to (a bank), asked without signing in to anything. A gate from
  // before it knew the question doesn't answer it, and then a person is asked.
  const never = (browser, url) => call(browser)('POST', '/never', { url }).then((r) => !!r.never, () => false);
  // Whether the address does something by being opened (a cancel link), or leads to one that does. Signing in opens it with
  // nothing held back, so it is asked before anybody, or the browser itself, goes there.
  const acts = (browser, url) => call(browser)('POST', '/never', { url }).then((r) => r.acts === true, () => false);
  // Whether its gate can let somebody in to one site and no other. Asked before they are: an older one can't.
  const takesGuests = (browser, url) => call(browser)('POST', '/never', { url }).then((r) => r.guests === true && !r.never, () => false);
  return { on, sharing, add, remove, find, never, acts, takesGuests, signIn, signsItself, setSignsItself, staffSignIn, setStaffSignIn, tell };
}

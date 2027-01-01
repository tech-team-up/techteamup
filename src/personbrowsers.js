// Whose browser a step of the assistant's work happens in. With a browser for each person (BROWSER_PEOPLE=1) work uses
// the logins of whoever asked for it: the person whose words started the run, or who set up the repeating job, never the
// assistant's say and never the owner of the task when somebody else wrote. The gate in front of the browsers opens one
// only on a pass signed here (template: lib/browser/webgate.py), so nothing the assistant writes can choose.
import crypto from 'node:crypto';
import { getMeta, getTaskById, setMeta } from './db.js';
import { knowsOn } from './knows.js';
import { canSee, person } from './people.js';
import { personOfWork } from './runscope.js';
import { readers, teamsOn } from './teams.js';

export const COMPANY = 'main';
export const keyOfPerson = (id) => `p${id}`;
export const personOfKey = (k) => (/^p[1-9]\d{0,8}$/.test(String(k)) ? Number(String(k).slice(1)) : null);
const LASTS = 60; // seconds: one step, asked for again before the next
// Browsers of people who have gone. A person's number can be given to somebody new, so one listed here is wiped before
// anybody has it again, however the first try went.
const GOING = 'browsers_going';
const USED = 'browsers_people_used'; // there has been a browser for each person here, even if it is switched off now
const going = (db) => {
  try {
    const l = JSON.parse(getMeta(db, GOING) || '[]');
    return Array.isArray(l) ? l : [];
  } catch {
    return [];
  }
};
const siteOf = (url) => {
  try {
    const u = new URL(String(url));
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase().replace(/\.$/, '') : null;
  } catch {
    return null;
  }
};
const within = (host, site) => host === site || host.endsWith(`.${site}`);

// Whose browser something waiting for a yes is in, by the gate's own reference. null: the company's.
export const personOfHeld = (id) => personOfKey(/^(p\d+)-/.exec(String(id))?.[1]);

export function signPass(browser, sendKey, now = Date.now()) {
  const ends = Math.floor(now / 1000) + LASTS;
  return `${browser}.${ends}.${crypto.createHmac('sha256', sendKey).update(`browser.${browser}.${ends}`).digest('hex')}`;
}

// The conversation's task or question, by the agent's own record of it.
function workAt(db, sessionId) {
  const sid = String(sessionId ?? '');
  if (!sid) return null;
  const t = db.prepare('SELECT id FROM tasks WHERE session_id = ? LIMIT 1').get(sid);
  if (t) return { taskId: t.id };
  const a = db.prepare('SELECT id, team_id, own FROM asks WHERE session_id = ? ORDER BY started DESC LIMIT 1').get(sid);
  return a ? { askId: a.id, place: a.team_id == null ? null : { team: a.team_id, own: !!a.own } } : null;
}

// The sites a browser is signed in to: the one list of them (sites.js), by the name each site goes by.
export const sitesOf = (db, k) => {
  try {
    return db.prepare('SELECT site FROM connected_sites WHERE browser = ?').all(k).map((r) => r.site);
  } catch {
    return []; // no such list on this install
  }
};
export const companySites = (db) => sitesOf(db, COMPANY);
// Who may use the company's logins: an owner's choice of people, or everyone who has the browser (null).
const PEOPLE = 'company_browser_people';
export function companyPeople(db) {
  try {
    const l = JSON.parse(getMeta(db, PEOPLE) || 'null');
    return Array.isArray(l) ? l.map(Number) : null;
  } catch {
    return []; // unreadable: nobody, never everybody
  }
}
export const setCompanyPeople = (db, ids) => setMeta(db, PEOPLE, JSON.stringify(ids == null ? null : [...new Set(ids.map(Number))]));

const COMES = 10 * 60_000; // longer than any step is waited for
const NOT_KNOWN = 'TechTeamUp can’t tell whose work this is, so no browser was opened. Nothing was done.';
// Without workspaces nobody's work is kept from anybody, so there is no telling people apart.
const NO_TEAMS = 'Each person having their own browser needs workspace access switched on, in Admin settings, Workspaces. No browser was opened. Nothing was done.';
const BOTH = (host) => `There are two accounts for ${host}, the company's and one of the person you are working for. Nothing was opened. Decide from what they asked for and their job which one this is for, call connection_request with do use, url and whose (company or person), then open it again. Ask them only if it really could be either.`;
const NOT_COMPANY = 'That account belongs to the company, and not everyone who reads this work has the company’s logins for their job. Nothing was done.';
// Somebody has left: nothing of theirs is kept, and nothing passes to the next person with their number. Said whether it
// is switched on or not, as their browser is still on the server while it is off. null: nobody ever had one here.
export function personLeaves(db, id) {
  try {
    db.prepare('UPDATE connected_sites SET by_user = NULL WHERE by_user = ?').run(Number(id)); // the company keeps what they connected
  } catch {
    // no such list on this install
  }
  if (!getMeta(db, USED)) return null;
  const k = keyOfPerson(id);
  setMeta(db, GOING, JSON.stringify([...new Set([...going(db), k])]));
  try {
    db.prepare('DELETE FROM connected_sites WHERE browser = ?').run(k);
  } catch {
    // no such list on this install
  }
  const who = companyPeople(db);
  if (who) setCompanyPeople(db, who.filter((x) => x !== Number(id)));
  return k;
}
export const browserGone = (db, k) => setMeta(db, GOING, JSON.stringify(going(db).filter((x) => x !== k)));

// An account is the company's or one person's, and otherwise they are the same thing. Which one a piece of work uses
// follows from who asked and what their job lets them have: theirs is only ever for their own requests, the company's for
// those whose job includes it (mayCompany). Where a site has both, the assistant says which, and nothing here guesses.
export function createPersonBrowsers({ db, sendKey, mayCompany = (id) => companyPeople(db)?.includes(id) ?? true, mayCompanyHere = () => true, now = Date.now }) {
  setMeta(db, USED, '1');
  const made = new Map(); // browser -> it being made, or made: asked for once
  const at = new Map(); // conversation -> the browser its last page was opened in
  const coming = new Map(); // conversation -> [{ browser, at }] steps whose page hasn't been gone through yet
  const picked = new Map(); // conversation and person -> { host: browser }
  const turnOf = (sessionId, who) => `${who} ${sessionId}`;
  const no = (why) => ({ ok: false, why });
  // Only while they can still open that task, asked at every step.
  const whoseWork = (work) => {
    const who = work && teamsOn(db) ? personOfWork(work, now()) : null;
    if (who == null || work.taskId == null) return who;
    return canSee(db, person(db, who), getTaskById(db, work.taskId)) ? who : null;
  };
  // A company login is workspace-scoped, person-scoped, and only used where every reader may see it.
  const canUseCompany = (sessionId, work, who) => {
    const at = work.taskId ?? work.place;
    const all = at == null ? [who] : readers(db, who, at);
    // With Who gets what on, what comes off those sites is cut to what everyone reading may have (knowsrun.js cut), so it
    // goes by who asked. Without it, everyone reading needs those logins.
    return mayCompany(who) && mayCompanyHere(sessionId) && (knowsOn(db) || all.every(mayCompany));
  };
  const siteIn = (k, host) => sitesOf(db, k).find((s) => within(host, s)) || host;
  // The connected accounts for a site that this work may use.
  const accounts = (sessionId, work, who, host) => [keyOfPerson(who), COMPANY].filter((k) => sitesOf(db, k).some((s) => within(host, s)) && (k !== COMPANY || canUseCompany(sessionId, work, who)));
  return {
    // Whose browser a sign-in asked for on this work is. whose: 'company' or 'person', as the assistant judged it; left
    // out for a site already connected one way only.
    signsIn(sessionId, url, whose = null) {
      const work = workAt(db, sessionId);
      const who = whoseWork(work);
      if (who == null) return no(teamsOn(db) ? NOT_KNOWN : NO_TEAMS);
      const host = siteOf(url);
      if (!host) return no('Give the address it signs in at. Nothing was done.');
      const has = accounts(sessionId, work, who, host);
      const k = whose === 'company' ? COMPANY : whose === 'person' ? keyOfPerson(who) : has.length === 1 ? has[0] : null;
      if (!k) return has.length ? no(BOTH(host)) : { ok: false, unsaid: true, person: who, why: `Say whose account this is with whose: person for a login of the one who asked (their own mailbox, say), company for one the business has. Judge it from what they asked and their job, and ask only if it could be either. Nothing was done.` };
      if (k === COMPANY && !canUseCompany(sessionId, work, who)) return no(NOT_COMPANY);
      return { ok: true, browser: k, person: who };
    },
    // Whose work it is now. null: nobody's that is known, and then no account of anybody's is used.
    workOf: (sessionId) => whoseWork(workAt(db, sessionId)),
    // Which of two accounts for the same site this work uses from here on.
    use(sessionId, url, whose) {
      const r = this.signsIn(sessionId, url, whose);
      if (!r.ok) return r;
      const host = siteOf(url);
      if (!accounts(sessionId, workAt(db, sessionId), r.person, host).includes(r.browser)) return no('That account isn’t connected. Nothing was changed.');
      const turn = turnOf(sessionId, r.person);
      const was = picked.get(turn);
      if (picked.size > 2000) picked.delete(picked.keys().next().value);
      picked.set(turn, { ...was, [siteIn(r.browser, host)]: r.browser });
      return r;
    },
    // The browsers whose signed-in sites this work may use: those of the person it is for, and the company's.
    usable(sessionId) {
      const work = workAt(db, sessionId);
      const who = whoseWork(work);
      return who == null ? [] : [keyOfPerson(who), ...(canUseCompany(sessionId, work, who) ? [COMPANY] : [])];
    },
    // Whether this work may ask for that to go: only what waits in the browser of the person it is for, or the company's.
    mayAsk(sessionId, id) {
      const work = workAt(db, sessionId);
      const who = whoseWork(work);
      const theirs = personOfHeld(id);
      return who != null && (theirs == null ? canUseCompany(sessionId, work, who) : theirs === who);
    },
    // Made by itself the first time it is needed. make(key) is the server's own command.
    async ready(browser, make, drop = null) {
      if (browser === COMPANY || !make) return;
      if (going(db).includes(browser)) await this.gone(browser, drop);
      if (!made.has(browser)) made.set(browser, make(browser).catch((e) => (made.delete(browser), Promise.reject(e))));
      await made.get(browser);
    },
    leaves(id) {
      made.delete(keyOfPerson(id));
      return personLeaves(db, id);
    },
    async gone(k, drop) {
      if (!drop) throw new Error('This browser was somebody else’s and can’t be wiped here.');
      await drop(k);
      browserGone(db, k);
      made.delete(k);
    },
    waitingToGo: () => going(db),
    // Whose own browser the page that just came back is from, asked once for each. Steps can be going side by side and
    // come back in any order, so once two different ones were on their way together, none of those is told apart: null.
    // 0: the company's.
    pageOf(sessionId) {
      const l = (coming.get(sessionId) || []).filter((x) => now() - x.at < COMES);
      if (!l.length) { coming.delete(sessionId); return null; }
      const [first, ...rest] = l;
      const sure = l.every((x) => !x.mixed && x.browser === first.browser && (x.browser === COMPANY || x.who === first.who));
      if (rest.length) coming.set(sessionId, sure ? rest : rest.map((x) => ({ ...x, mixed: true })));
      else coming.delete(sessionId);
      return !sure ? null : first.browser === COMPANY ? 0 : first.browser === keyOfPerson(first.who) ? first.who : null;
    },
    // One step: { ok, pass, browser, person } or why not. url is given when the step opens an address.
    step(sessionId, url = null) {
      const work = workAt(db, sessionId);
      const who = whoseWork(work);
      if (who == null) return no(teamsOn(db) ? NOT_KNOWN : NO_TEAMS);
      const own = keyOfPerson(who);
      if (going(db).includes(own)) return no('This person’s browser is still being made. Nothing was done. Try again in a minute.');
      const was = at.get(sessionId);
      // A turn for somebody else in the same conversation never carries on in the last person's browser.
      let browser = was && was.who === who ? was.browser : own;
      if (url != null) {
        const host = siteOf(url);
        const has = host ? accounts(sessionId, work, who, host) : [];
        const p = picked.get(turnOf(sessionId, who));
        const said = has.length > 1 && p ? has.find((k) => p[siteIn(k, host)] === k) : null;
        if (has.length > 1 && !said) return no(BOTH(host));
        browser = said || has[0] || own;
      } else if (browser === COMPANY && !canUseCompany(sessionId, work, who)) browser = own;
      if (at.size > 2000) at.delete(at.keys().next().value);
      at.delete(sessionId);
      at.set(sessionId, { who, browser });
      if (coming.size > 2000) coming.delete(coming.keys().next().value);
      coming.set(sessionId, [...(coming.get(sessionId) || []).filter((x) => now() - x.at < COMES), { browser, who, at: now() }]);
      return { ok: true, browser, person: who, pass: signPass(browser, sendKey, now()) };
    },
  };
}

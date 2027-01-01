// Whose browser a step of the assistant's work happens in. With a browser for each person (BROWSER_PEOPLE=1) work uses
// the logins of whoever asked for it: the person whose words started the run, or who set up the repeating job, never the
// assistant's say and never the owner of the task when somebody else wrote. The gate in front of the browsers opens one
// only on a pass signed here (template: lib/browser/webgate.py), so nothing the assistant writes can choose.
import crypto from 'node:crypto';
import { getMeta, setMeta } from './db.js';
import { knowsOn, mayAll, SITES } from './knows.js';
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

// Anyone but this person who can read the work. A question with no place yet is its asker's alone.
export function othersRead(db, work, who) {
  const at = work.taskId ?? work.place;
  return at != null && readers(db, who, at).some((u) => u !== who);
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

const NOT_KNOWN = 'TechTeamUp can’t tell whose work this is, so no browser was opened. Nothing was done.';
// Without workspaces nobody's work is kept from anybody, so there is no telling people apart.
const NO_TEAMS = 'Each person having their own browser needs workspace access switched on, in Admin settings, Workspaces. No browser was opened. Nothing was done.';
const SHARED = 'Other people can read this work, so nobody’s own logins are opened in it. Nothing was done. Read public pages with web_extract. If a login is needed, offer to do that part in a private task for the person who asked.';
// Somebody has left: nothing of theirs is kept, and nothing passes to the next person with their number. Said whether it
// is switched on or not, as their browser is still on the server while it is off. null: nobody ever had one here.
export function personLeaves(db, id) {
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

// mayCompany(personId): whether this person may use the company's browser. What somebody's own logins show stays out of
// work others read until pages are trimmed for every reader (/api/agent/cut).
export function createPersonBrowsers({ db, sendKey, mayCompany = (id) => companyPeople(db)?.includes(id) ?? true, mayCompanyHere = () => true, now = Date.now }) {
  setMeta(db, USED, '1');
  const made = new Map(); // browser -> it being made, or made: asked for once
  const at = new Map(); // conversation -> the browser its last page was opened in
  const no = (why) => ({ ok: false, why });
  const whoseWork = (work) => (work && teamsOn(db) ? personOfWork(work, now()) : null);
  // A company login is workspace-scoped, person-scoped, and only used where every reader may see it.
  const canUseCompany = (sessionId, work, who) => {
    const at = work.taskId ?? work.place;
    const all = at == null ? [who] : readers(db, who, at);
    // With Who gets what on, what those sites hold is a kind of information too, and everyone reading has to have it.
    return mayCompany(who) && mayCompanyHere(sessionId) && all.every(mayCompany) && (!knowsOn(db) || mayAll(db, [...new Set([who, ...all])], SITES));
  };
  return {
    // Whose browser a sign-in asked for on this work is: the company's where that is the one in use, else the person's own.
    signsIn(sessionId, url) {
      const work = workAt(db, sessionId);
      const who = whoseWork(work);
      if (who == null) return no(teamsOn(db) ? NOT_KNOWN : NO_TEAMS);
      const host = siteOf(url);
      if (host && companySites(db).some((s) => within(host, s)) && canUseCompany(sessionId, work, who)) return { ok: true, browser: COMPANY, person: who };
      return othersRead(db, work, who) ? no(SHARED) : { ok: true, browser: keyOfPerson(who), person: who };
    },
    // Whether this work may ask for that to go: only what waits in the browser of the person it is for, or the company's.
    // The browsers whose signed-in sites this work may use: the person's own where nobody else reads it, and the company's.
    usable(sessionId) {
      const work = workAt(db, sessionId);
      const who = whoseWork(work);
      return who == null ? [] : [...(othersRead(db, work, who) ? [] : [keyOfPerson(who)]), ...(canUseCompany(sessionId, work, who) ? [COMPANY] : [])];
    },
    mayAsk(sessionId, id) {
      const work = workAt(db, sessionId);
      const who = whoseWork(work);
      const theirs = personOfHeld(id);
      return who != null && (theirs == null ? canUseCompany(sessionId, work, who) : theirs === who && !othersRead(db, work, who));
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
        browser = host && companySites(db).some((s) => within(host, s)) && canUseCompany(sessionId, work, who) ? COMPANY : own;
      } else if (browser === COMPANY && !canUseCompany(sessionId, work, who)) browser = own;
      if (browser === own && othersRead(db, work, who)) return no(SHARED);
      if (at.size > 2000) at.delete(at.keys().next().value);
      at.delete(sessionId);
      at.set(sessionId, { who, browser });
      return { ok: true, browser, person: who, pass: signPass(browser, sendKey, now()) };
    },
  };
}

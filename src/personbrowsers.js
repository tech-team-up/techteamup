// Whose browser a step of the assistant's work happens in. With a browser for each person (BROWSER_PEOPLE=1) work uses
// the logins of whoever asked for it: the person whose words started the run, or who set up the repeating job, never the
// assistant's say and never the owner of the task when somebody else wrote. The gate in front of the browsers opens one
// only on a pass signed here (template: lib/browser/webgate.py), so nothing the assistant writes can choose.
import crypto from 'node:crypto';
import { personOfWork } from './runscope.js';

export const COMPANY = 'main';
export const keyOfPerson = (id) => `p${id}`;
const LASTS = 60; // seconds: one step, asked for again before the next
const siteOf = (url) => {
  try {
    const u = new URL(String(url));
    return /^https?:$/.test(u.protocol) ? u.hostname.toLowerCase().replace(/\.$/, '') : null;
  } catch {
    return null;
  }
};
const within = (host, site) => host === site || host.endsWith(`.${site}`);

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
  const a = db.prepare('SELECT id FROM asks WHERE session_id = ? ORDER BY started DESC LIMIT 1').get(sid);
  return a ? { askId: a.id } : null;
}

// othersRead(work, personId): whether anyone but this person can read the work. What their own logins show stays out of
// it until pages are trimmed for every reader (/api/agent/cut).
// companySites(): sites the company's browser is signed in to. mayCompany(personId): whether this person may use it.
export function createPersonBrowsers({ db, sendKey, companySites, mayCompany, othersRead, now = Date.now }) {
  const at = new Map(); // conversation -> the browser its last page was opened in
  const no = (why) => ({ ok: false, why });
  return {
    // One step: { ok, pass, browser, person } or why not. url is given when the step opens an address.
    step(sessionId, url = null) {
      const work = workAt(db, sessionId);
      const who = work && personOfWork(work, now());
      if (who == null) return no('TechTeamUp can’t tell whose work this is, so no browser was opened. Nothing was done.');
      const own = keyOfPerson(who);
      const was = at.get(sessionId);
      // A turn for somebody else in the same conversation never carries on in the last person's browser.
      let browser = was && was.who === who ? was.browser : own;
      if (url != null) {
        const host = siteOf(url);
        browser = host && companySites().some((s) => within(host, s)) && mayCompany(who) ? COMPANY : own;
      } else if (browser === COMPANY && !mayCompany(who)) browser = own;
      if (browser === own && othersRead(work, who)) return no('Other people can read this work, so nobody’s own logins are opened in it. Nothing was done. Read public pages with web_extract. If a login is needed, offer to do that part in a private task for the person who asked.');
      if (at.size > 2000) at.delete(at.keys().next().value);
      at.delete(sessionId);
      at.set(sessionId, { who, browser });
      return { ok: true, browser, person: who, pass: signPass(browser, sendKey, now()) };
    },
  };
}

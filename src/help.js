// Help & feedback: what someone using this install wants the TechTeamUp project to know (a problem,
// an idea, a question) goes straight to the project on GitHub, without them touching GitHub.
//
//  1. They say it in the Help & feedback panel (typed, or a voice note this install types up).
//  2. The install's own agent writes it up the way the project's GitHub forms ask (src/help.js
//     WRITE_UP), in general terms: no people, businesses, tasks or links.
//  3. The app takes out anything private that is left (src/scrub.js, with every name the install
//     knows) and sends it to the project's relay (HELP_RELAY_URL, https://feedback.techteamup.com
//     unless set), which cleans it again and posts it with the project's own GitHub App: a Problem
//     becomes a Bug report issue, an Idea a post in Discussions > Ideas, a Question a post in
//     Discussions > Q&A. No install ever holds a GitHub token.
//  4. The panel shows the link to the post. Each report is kept here (help_reports), so the person
//     finds their earlier ones on /feedback (helpviews.js) and can send again one that could not be posted.
// HELP_PRIVATE=on, for a server someone else looks after: nothing goes to GitHub or the relay. The words stay in
// help_reports as they were sent, the people who run the server read them through the operator's socket
// (src/operator.js, which it needs), and each report is a page of its own, /feedback/<id>, with their answers and what
// the person writes back (help_replies). They may add one picture, of the page
// or one they choose, and see it before it goes. It is kept with the report (help_pictures), not among the install's
// files, so only the person who sent it and the people who run the server can open it.
// HELP_RELAY_URL=off turns it off (no button). A report for GitHub is public, so it never takes a picture.
import sharp from 'sharp';
import { scrub, scrubbedKinds } from './scrub.js';
import { dropEndSlashes } from './slashes.js';
import { refPattern } from './refs.js';

export const HELP_SCHEMA = `
CREATE TABLE IF NOT EXISTS help_reports (
  id INTEGER PRIMARY KEY,
  client_id TEXT UNIQUE,          -- made on the device: a retried send never makes a second report
  user_id INTEGER,
  kind TEXT NOT NULL,             -- problem | idea | question
  words TEXT NOT NULL DEFAULT '', -- what they typed
  voice_file TEXT,                -- a voice note, typed up before the write-up
  page TEXT NOT NULL DEFAULT '',  -- the screen it was sent from, private parts taken out
  device TEXT NOT NULL DEFAULT '',
  title TEXT,
  body TEXT,
  removed TEXT,                   -- which kinds of private detail were taken out (never the values)
  status TEXT NOT NULL DEFAULT 'writing', -- typing | writing | posting | posted | sent (private) | failed
  url TEXT,
  number INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL,
  posted_at INTEGER,
  answer TEXT,                    -- private reports: what the people who run the server said back
  answered_at INTEGER,
  answer_seen_at INTEGER,
  private INTEGER                 -- 1: sent where help is private, so it never goes to GitHub, whatever is set later
);
CREATE TABLE IF NOT EXISTS help_pictures (
  report_id INTEGER PRIMARY KEY REFERENCES help_reports(id) ON DELETE CASCADE,
  jpeg BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS help_replies (      -- what was said after a private report, by either side
  id INTEGER PRIMARY KEY,
  report_id INTEGER NOT NULL REFERENCES help_reports(id) ON DELETE CASCADE,
  client_id TEXT,                 -- made on the device: a retried reply is never there twice
  from_team INTEGER NOT NULL,     -- 1: from the people who run the server
  words TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seen_at INTEGER,                -- theirs: when the person opened it
  UNIQUE (report_id, client_id)
);
CREATE INDEX IF NOT EXISTS help_reports_user ON help_reports(user_id, created_at);
CREATE INDEX IF NOT EXISTS help_reports_created ON help_reports(created_at);
CREATE INDEX IF NOT EXISTS help_reports_status ON help_reports(status);`;

export const DEFAULT_RELAY = 'https://feedback.techteamup.com';
export const KINDS = {
  problem: { label: 'Problem', post: 'Bug report' },
  idea: { label: 'Idea', post: 'Idea' },
  question: { label: 'Question', post: 'Question' },
};
const UUID = /^[0-9a-f-]{36}$/i;
const HOUR = 60 * 60_000;
const MAX_WORDS = 5000;
// The panel draws every picture again at 2,000px at most, so anything near these didn't come from it.
const PICTURE_BYTES = 4 * 1024 * 1024;
const PICTURE_PIXELS = 12_000_000;

export class HelpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// The picture sent with a private report, drawn again as a plain JPEG: what isn't a picture is refused, and nothing
// that came inside the file (a phone photo's place and time) is kept.
export async function readPicture(dataUrl) {
  const m = /^data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  const buf = m && Buffer.from(m[1], 'base64');
  if (!buf?.length) throw new HelpError(422, 'Choose a PNG, JPG or WebP picture.');
  if (buf.length > PICTURE_BYTES) throw new HelpError(422, 'That picture is too big. Choose one under 4 MB.');
  try {
    const open = () => sharp(buf, { limitInputPixels: PICTURE_PIXELS });
    if (!['png', 'jpeg', 'webp'].includes((await open().metadata()).format)) throw new Error('not one of ours');
    return await open().rotate().flatten({ background: '#ffffff' }).resize(2400, 2400, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 88 }).toBuffer();
  } catch {
    throw new HelpError(422, "That picture couldn't be read. Try another one.");
  }
}

// The sections each kind is written up in: the project's GitHub forms (.github/ISSUE_TEMPLATE/bug.yml
// for problems), so a report from the app reads like one filed on GitHub.
export const SECTIONS = {
  problem: [
    ['did', 'What you did', 'The steps, so the developers can do the same, in general terms.'],
    ['happened', 'What you expected, and what happened instead', 'What should have happened, then what did.'],
  ],
  idea: [
    ['job', "The job you couldn't do", 'What they were trying to get done, and what stopped them.'],
    ['idea', 'What would help', 'Their idea, in their own terms.'],
  ],
  question: [['question', 'The question', 'What they want to know, with what they were doing when it came up.']],
};

const SYSTEM = `You write up a report for the developers of TechTeamUp, an open-source task and project app people use with their AI agents.
It will be posted in public on GitHub. Do not use any tools. Reply with JSON only.`;

export function writeUpPrompt({ kind, words, page, version, device }) {
  const secs = SECTIONS[kind] || SECTIONS.problem;
  return `Someone using TechTeamUp sent this ${KINDS[kind]?.label.toLowerCase() || 'problem'} from the app's Help & feedback button. Write it up for the developers.

Their words:
"""
${words}
"""

Screen they sent it from: ${page || 'not known'}. App version: ${version || 'not known'}. Device: ${device || 'not known'}.

Rules:
- Keep their meaning; don't add steps, causes or fixes they didn't say. If something is unclear, write it as they said it.
- Describe what the app did in general terms. Leave out anything private: names of people, businesses, clients, workspaces, projects or agents; task titles and refs; email addresses, phone numbers, web addresses; money, passwords and keys. Say "a task", "a workspace", "the agent" instead.
- Plain, short sentences in the first person, as they would write it ("I opened a task..."). No greetings, no sign-off.
- title: one line under 80 characters that says what is wrong or wanted, without a colon.

Reply with {"title": "...", ${secs.map(([k, , hint]) => `"${k}": "${hint}"`).join(', ')}}`;
}

const strip = (s) => String(s ?? '').replace(/\r/g, '').trim();

// The model's reply as { title, sections }, or null when it is not usable.
export function parseWriteUp(reply, kind) {
  const m = /\{[\s\S]*\}/.exec(String(reply || ''));
  if (!m) return null;
  let j;
  try {
    j = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const title = strip(j.title).replace(/\s+/g, ' ').slice(0, 120);
  const secs = (SECTIONS[kind] || SECTIONS.problem).map(([k, head]) => [head, strip(j[k])]);
  if (!title || secs.some(([, t]) => !t)) return null;
  return { title, sections: secs };
}

// Their own words as the report, when the agent can't write it up (no agent connected that can, or
// it failed twice): nothing is lost, it just reads as they said it.
export function plainWriteUp(kind, words) {
  const first = strip(words).split('\n')[0].replace(/\s+/g, ' ');
  const title = first.length > 80 ? `${first.slice(0, 77).replace(/\s+\S*$/, '')}...` : first;
  const head = (SECTIONS[kind] || SECTIONS.problem)[0][1];
  return { title, sections: [[head, strip(words)]] };
}

export function reportBody({ sections, page, version, device, kind }) {
  const parts = sections.map(([head, text]) => `### ${head}\n\n${text}`);
  if (kind === 'problem') parts.push(`### Version\n\n${version || 'not known'}`, `### Agent, device and browser\n\n${device || 'not known'}`);
  if (page) parts.push(`### Screen\n\n${page}`);
  return parts.join('\n\n');
}

// The screen as a pattern with nothing private in it: /t/ABC-12 -> /t/<task>, query strings dropped.
const REF_SEG = refPattern((ref) => `^${ref}$`, 'i');
export function pagePattern(url) {
  let p;
  try {
    p = new URL(String(url || ''), 'http://x').pathname;
  } catch {
    return '';
  }
  return p
    .split('/')
    .map((seg, i, all) => {
      if (!seg) return seg;
      if (all[i - 1] === 't' || REF_SEG().test(seg)) return '<task>';
      if (/^\d+$/.test(seg)) return '<n>';
      if (/^[0-9a-f-]{8,}$/i.test(seg) || seg.length > 24) return '<id>';
      if (['w', 'p', 'projects', 'process', 'type', 'run', 'files', 'u'].includes(all[i - 1])) return '<name>';
      return seg;
    })
    .join('/')
    .slice(0, 120);
}

// A private report says which screen it was, task ref and all, without anything after the ?.
export function screenOf(url) {
  try {
    return new URL(String(url || ''), 'http://x').pathname.slice(0, 200);
  } catch {
    return '';
  }
}

// Browser and system from the user agent, without version noise: "Chrome on Android".
export function deviceOf(ua, viewport = '') {
  const s = String(ua || '');
  const browser = /Edg\//.test(s) ? 'Edge' : /OPR\//.test(s) ? 'Opera' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari' : 'a browser';
  const os = /Android/.test(s) ? 'Android' : /iPhone|iPad/.test(s) ? 'iOS' : /Mac OS X/.test(s) ? 'macOS' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : '';
  const size = /^\d{2,5}x\d{2,5}$/.test(viewport) ? `, screen ${viewport}` : '';
  return `${browser}${os ? ` on ${os}` : ''}${size}`;
}

// Everything the install knows by name, for the scrubber: its people, agents, workspaces, projects,
// account and own address.
export function knownNames(db, { owner = '', assistant = '', baseUrl = '' } = {}) {
  const col = (sql) => {
    try {
      return db.prepare(sql).all().map((r) => r.v);
    } catch {
      return []; // a table this install doesn't have yet
    }
  };
  const host = (() => {
    try {
      return new URL(baseUrl).hostname;
    } catch {
      return '';
    }
  })();
  return [
    ...[owner, ...col("SELECT name v FROM users WHERE name != ''")].map((text) => ({ text, as: 'name' })),
    ...col("SELECT email v FROM users").map((text) => ({ text, as: 'email' })),
    ...[assistant, ...col('SELECT name v FROM agents')].map((text) => ({ text, as: 'agent' })),
    ...col('SELECT name v FROM brands').map((text) => ({ text, as: 'workspace' })),
    ...col('SELECT name v FROM projects').map((text) => ({ text, as: 'project' })),
    ...col("SELECT name v FROM accounts WHERE name != ''").map((text) => ({ text, as: 'name' })),
    ...(host ? [{ text: host, as: 'site' }] : []),
  ].filter((n) => n.text && !['the owner', 'Assistant'].includes(n.text));
}

// The relay: POST {kind, title, body, version} -> {url, number}. Its own errors come back in its words.
export async function postToRelay(relay, report, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  let r;
  try {
    r = await fetchImpl(`${dropEndSlashes(relay)}/api/report`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': `TechTeamUp/${report.version || 'dev'}` },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    throw Object.assign(new Error(`The TechTeamUp feedback service couldn't be reached (${e.name === 'TimeoutError' ? 'no answer in 30 seconds' : e.message}).`), { passing: true });
  }
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.url) throw Object.assign(new Error(j.error || `The TechTeamUp feedback service answered ${r.status}.`), { passing: r.status >= 500 || r.status === 429 });
  return { url: String(j.url), number: Number(j.number) || null };
}

// HELP_PRIVATE keeps words off a public page, so anything but a plain no means private.
export const wantsPrivate = (v) => !/^(off|false|no|0)?$/i.test(String(v ?? '').trim());

export function createHelp({ db, adapter = null, files = null, relayUrl = DEFAULT_RELAY, version = 'dev', baseUrl = '', names = null, fetchImpl = fetch, now = Date.now, log = console, typingWaitMs = 20 * 60_000, pollMs = 3000, retryMs = 60_000, keepPrivate = false }) {
  db.exec(HELP_SCHEMA);
  const have = new Set(db.prepare('PRAGMA table_info(help_reports)').all().map((c) => c.name));
  for (const [c, type] of [['answer', 'TEXT'], ['answered_at', 'INTEGER'], ['answer_seen_at', 'INTEGER'], ['private', 'INTEGER']]) if (!have.has(c)) db.exec(`ALTER TABLE help_reports ADD COLUMN ${c} ${type}`);
  if (keepPrivate) db.exec("UPDATE help_reports SET private = 1 WHERE private IS NULL AND status NOT IN ('posted')");
  // Answers from before help_replies, which is where they are read now. By time, so one given by an older version in between comes too.
  db.exec('INSERT INTO help_replies (report_id, from_team, words, created_at, seen_at) SELECT h.id, 1, h.answer, h.answered_at, h.answer_seen_at FROM help_reports h WHERE h.answer IS NOT NULL AND h.answered_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM help_replies r WHERE r.report_id = h.id AND r.from_team = 1 AND r.created_at >= h.answered_at)');
  const RETRIES = 12;
  const tries = new Map();
  const relay = String(relayUrl ?? DEFAULT_RELAY).trim();
  const enabled = keepPrivate || (!!relay && relay !== 'off' && /^https?:\/\//.test(relay));
  const baseOf = typeof baseUrl === 'function' ? baseUrl : () => baseUrl;
  const busy = new Set();
  const listeners = new Set();
  const get = (id) => db.prepare('SELECT * FROM help_reports WHERE id = ?').get(id) || null;
  const set = (id, fields) => {
    const keys = Object.keys(fields);
    db.prepare(`UPDATE help_reports SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`).run(...keys.map((k) => fields[k]), id);
    for (const fn of listeners) fn(get(id));
  };
  const scrubNames = () => knownNames(db, { owner: names?.owner || '', assistant: names?.assistant || '', baseUrl: baseOf() });

  const hasPicture = (id) => !!db.prepare('SELECT 1 FROM help_pictures WHERE report_id = ?').get(id);
  const pictureOf = (id) => db.prepare('SELECT jpeg FROM help_pictures WHERE report_id = ?').pluck().get(id) || null;

  // A voice note that will never give any words, so trying the report again can only send what was typed.
  // One still being typed up isn't lost: trying again waits for it.
  const noteLost = (r) => {
    if (!r.voice_file || r.title) return false;
    const f = files?.row(r.voice_file);
    return !f || f.transcript_status === 'off' || f.transcript_status === 'failed' || (f.transcript_status === 'done' && !strip(f.transcript));
  };

  // A report for the panel: never the words or write-up of someone else's.
  const shown = (r) =>
    r && {
      id: r.id,
      kind: r.kind,
      post: KINDS[r.kind]?.post || 'Report',
      status: r.status,
      title: r.title || plainWriteUp(r.kind, r.words || 'Voice note').title,
      url: r.url,
      number: r.number,
      error: r.error,
      ...(r.status === 'failed' && noteLost(r) ? { note_lost: true, typed: strip(r.words).length >= 3 } : {}),
      created_at: r.created_at,
      posted_at: r.posted_at,
      ...(keepPrivate ? { picture: hasPicture(r.id) } : {}),
    };

  async function typedUp(r) {
    if (!r.voice_file) return '';
    if (!files) throw new Error('Voice notes are not kept on this install, so it could not be typed up. Type it instead.');
    const until = now() + typingWaitMs;
    for (;;) {
      const f = files.row(r.voice_file);
      if (!f) throw new Error('The voice note was not found. Record it again, or type it instead.');
      if (f.transcript_status === 'done') return strip(f.transcript);
      if (f.transcript_status === 'off') throw new Error("Voice notes aren't typed up on this install (no speech-to-text connected). Type it instead.");
      if (f.transcript_status === 'failed') throw new Error(`The voice note couldn't be typed up (${f.transcript_error || 'no reason given'}). Type it instead.`);
      if (now() > until) throw new Error('The voice note is taking too long to type up. Try again in a minute, or type it instead.');
      await new Promise((ok) => setTimeout(ok, pollMs));
    }
  }

  // A member's words never go through the agent's one-off call: with some agents (Hermes without its
  // label bridge, OpenClaw) that call is a full turn on the account key with the agent's tools, so it
  // would reach more than the member's own access (member runs are scoped; this call is not). Their
  // report goes as their own words, cleaned like every report. Admins' reports are written up.
  const byMember = (r) => r.user_id != null && db.prepare('SELECT role FROM users WHERE id = ?').get(r.user_id)?.role === 'member';

  async function writeUp(r, words) {
    const ctx = { kind: r.kind, words, page: r.page, version, device: r.device };
    if (adapter?.complete && !byMember(r)) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const w = parseWriteUp(await adapter.complete(SYSTEM, writeUpPrompt(ctx)), r.kind);
          if (w) return w;
        } catch (e) {
          log.error(`help report ${r.id}: write-up failed: ${e.message}`);
        }
      }
    }
    return plainWriteUp(r.kind, words);
  }

  // Typed up, written up, cleaned and posted. Safe to call again after a restart or a failure:
  // a step already done is not redone (the write-up is kept once made).
  async function work(id) {
    if (busy.has(id)) return;
    busy.add(id);
    try {
      let r = get(id);
      if (!r || r.status === 'posted' || r.status === 'sent') return;
      if (r.private && !keepPrivate) throw new Error('It was written when help here was private, so it was not posted in public. Send it again if you want to.');
      // Written up for GitHub before this install went private, and not posted yet: it stays here too.
      if (keepPrivate && r.title) return set(id, { status: 'sent', body: null, posted_at: now(), error: null });
      if (!r.title) {
        let words = strip(r.words);
        if (r.voice_file) {
          set(id, { status: 'typing', error: null });
          const said = await typedUp(r);
          words = [said, words].filter(Boolean).join('\n\n');
          if (!words) throw new Error('No words were heard in the voice note. Record it again, or type it instead.');
          set(id, { words });
          files?.discard?.(r.voice_file); // the words are kept; the recording isn't needed
          set(id, { voice_file: null });
        }
        if (words.length < 3) throw new Error('There were no words to send. Type what you wanted to say, then send it again.');
        if (keepPrivate) {
          set(id, { status: 'sent', title: plainWriteUp(r.kind, words).title, posted_at: now(), error: null });
          return;
        }
        set(id, { status: 'writing', error: null });
        r = get(id);
        const w = await writeUp(r, words);
        const nm = scrubNames();
        const title = scrub(w.title, { names: nm }).slice(0, 120);
        const raw = reportBody({ sections: w.sections, page: r.page, version, device: r.device, kind: r.kind });
        const body = scrub(raw, { names: nm });
        set(id, { title, body, removed: scrubbedKinds(raw, body).join(',') || null });
      }
      set(id, { status: 'posting', error: null });
      r = get(id);
      const posted = await postToRelay(relay, { kind: r.kind, title: r.title, body: r.body, version }, { fetchImpl });
      set(id, { status: 'posted', url: posted.url, number: posted.number, posted_at: now(), error: null });
    } catch (e) {
      log.error(`help report ${id}: ${e.message}`);
      // The relay or GitHub not answering just now: kept and tried again by itself for about an
      // hour, so a report is never lost to a passing outage.
      const n = (tries.get(id) || 0) + 1;
      if (e.passing && n <= RETRIES) {
        tries.set(id, n);
        set(id, { status: 'posting', error: `${e.message} Trying again by itself.` });
        const t = setTimeout(() => work(id), retryMs * Math.min(n, 6));
        t.unref?.();
      } else {
        tries.delete(id);
        set(id, { status: 'failed', error: e.message });
      }
    } finally {
      busy.delete(id);
    }
  }

  // A report with a picture. Drawing one again is work, so what would be refused anyway is refused before it is opened,
  // and ten an hour are opened at most.
  let opened = []; // when each picture was opened this hour, whatever became of its report
  async function submitWith(raw, b, who) {
    const had = ready(b, who);
    if (had) return shown(had);
    opened = opened.filter((at) => at > now() - HOUR);
    if (opened.length >= 10) throw new HelpError(429, "That's a lot of pictures in an hour. Send your words without one, or try again later.");
    opened.push(now());
    return submit(b, { ...who, picture: await readPicture(raw) });
  }

  const idOf = (b) => (UUID.test(String(b.client_id || '')) ? String(b.client_id).toLowerCase() : null);
  // Whether it can be taken: refused with the reason, or the same report if this person's device sent it already.
  function ready(b, { userId = null, picture = null } = {}) {
    if (!enabled) throw new HelpError(404, 'Help & feedback is turned off on this install.');
    // Someone who left while their picture was being read has no report to leave behind.
    if (picture && userId != null && !db.prepare('SELECT 1 FROM users WHERE id = ? AND deleted_at IS NULL').get(userId)) throw new HelpError(401, 'Sign in again, then send it.');
    // The panel says what it told them. Help changed between private and public since that page opened: nothing goes.
    if (b.private != null && !!b.private !== keepPrivate) throw new HelpError(409, `Help & feedback ${keepPrivate ? 'is private here now' : 'is now posted in public on GitHub'}, and this page was opened before that changed. Copy your words, reload the page and send them again if you still want to.`);
    const words = strip(b.message);
    const voice = b.voice ? String(b.voice).slice(0, 64) : null;
    if ((picture || b.picture) && !keepPrivate) throw new HelpError(422, 'This report is posted in public, so it goes without a picture.');
    if (!voice && words.length < 3) throw new HelpError(422, 'Tell us a little more first.');
    if (words.length > MAX_WORDS) throw new HelpError(422, "That's very long. Keep it under 5,000 characters.");
    // The note must be the sender's own recording, not yet on any task: an upload id from anyone else
    // would have its words posted in public and the recording deleted (work() discards it).
    if (voice && files) {
      const f = files.row(voice);
      if (!f || f.source !== 'upload' || f.task_id != null || (userId != null && f.uploaded_by !== userId)) throw new HelpError(422, 'The voice note was not found. Record it again.');
    }
    const dup = idOf(b) && db.prepare('SELECT * FROM help_reports WHERE client_id = ? AND user_id IS ?').get(idOf(b), userId);
    if (dup) return dup;
    const recent = db.prepare('SELECT count(*) n FROM help_reports WHERE created_at > ?').get(now() - HOUR).n;
    if (recent >= 10) throw new HelpError(429, "That's a lot of reports in an hour. Try again later.");
    return null;
  }

  // picture: what readPicture made of the one they added (private reports only).
  function submit(b = {}, { userId = null, userAgent = '', picture = null } = {}) {
    const had = ready(b, { userId, picture });
    if (had) return shown(had);
    const kind = KINDS[b.kind] ? String(b.kind) : 'problem';
    const words = strip(b.message);
    const voice = b.voice ? String(b.voice).slice(0, 64) : null;
    // Made on a device, so another person's can only be the same by being copied: kept, without that number.
    const cid = idOf(b) && !db.prepare('SELECT 1 FROM help_reports WHERE client_id = ?').get(idOf(b)) ? idOf(b) : null;
    const page = keepPrivate ? screenOf(b.page) : pagePattern(b.page);
    const device = deviceOf(userAgent, String(b.viewport || '').slice(0, 20));
    const id = db.transaction(() => {
      const { lastInsertRowid } = db
        .prepare('INSERT INTO help_reports (client_id, user_id, kind, words, voice_file, page, device, status, created_at, private) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(cid, userId, kind, words, voice, page, device, voice ? 'typing' : 'writing', now(), keepPrivate ? 1 : 0);
      if (picture) db.prepare('INSERT INTO help_pictures (report_id, jpeg) VALUES (?, ?)').run(lastInsertRowid, picture);
      return lastInsertRowid;
    })();
    work(Number(id));
    return shown(get(Number(id)));
  }

  function retry(id, userId) {
    const r = get(id);
    if (!r || (userId != null && r.user_id != null && r.user_id !== userId)) throw new HelpError(404, 'not found');
    if (r.status === 'failed') {
      // the panel's button says "Send without the voice note" here
      if (noteLost(r)) set(id, { voice_file: null });
      work(id);
    }
    return shown(get(id));
  }

  const one = (id, userId) => {
    const r = get(id);
    return r && (userId == null || r.user_id == null || r.user_id === userId) ? shown(r) : null;
  };
  // The picture on a report: for the person who sent it, and nobody else signed in.
  const picture = (id, userId) => {
    const r = get(id);
    return keepPrivate && r && r.user_id === userId ? pictureOf(r.id) : null;
  };
  const replies = (id) => db.prepare('SELECT id, from_team, words, created_at, seen_at FROM help_replies WHERE report_id = ? ORDER BY id').all(id);
  // Everything this person sent, for /feedback: an answer not read yet first, then the latest.
  const mine = (userId) =>
    db
      .prepare(
        `SELECT h.*, r.n AS answers, r.unread, COALESCE(r.last, h.created_at) AS last_at, COALESCE((SELECT from_team FROM help_replies WHERE report_id = h.id ORDER BY id DESC LIMIT 1), 0) AS answered
         FROM help_reports h LEFT JOIN (SELECT report_id, sum(from_team) n, sum(from_team = 1 AND seen_at IS NULL) unread, max(created_at) last FROM help_replies GROUP BY report_id) r ON r.report_id = h.id
         WHERE h.user_id IS ? ORDER BY COALESCE(r.unread, 0) > 0 DESC, last_at DESC, h.id DESC`,
      )
      .all(userId)
      .map((r) => ({ ...shown(r), ...(r.status === 'sent' ? { title: strip(r.words).split('\n')[0] || r.title } : {}), unread: !!r.unread, answered: !!r.answered, last_at: r.last_at }));
  // A private report with everything said on it: the person who sent it only, whoever else is signed in.
  const own = (id, userId) => {
    const r = get(id);
    return r && r.status === 'sent' && r.user_id === userId ? r : null;
  };
  const ticket = (id, userId) => {
    const r = own(id, userId);
    return r && { id: r.id, kind: r.kind, words: r.words, picture: keepPrivate && hasPicture(r.id), created_at: r.created_at, open: keepPrivate, replies: replies(r.id) };
  };
  const read = (id, userId) => (own(id, userId) ? db.prepare('UPDATE help_replies SET seen_at = ? WHERE report_id = ? AND from_team = 1 AND seen_at IS NULL').run(now(), id).changes : 0);
  // What they write back. It puts the report in front of the people who run the server again (inbox).
  function reply(id, userId, b = {}) {
    if (!keepPrivate || !own(id, userId)) throw new HelpError(404, 'not found');
    const words = strip(b.message);
    if (!words) throw new HelpError(422, 'Write your reply first.');
    if (words.length > MAX_WORDS) throw new HelpError(422, "That's very long. Keep it under 5,000 characters.");
    const cid = idOf(b);
    const had = cid && db.prepare('SELECT id FROM help_replies WHERE report_id = ? AND client_id = ?').get(id, cid);
    if (had) return { id: had.id };
    if (db.prepare('SELECT count(*) n FROM help_replies r JOIN help_reports h ON h.id = r.report_id WHERE h.user_id IS ? AND r.from_team = 0 AND r.created_at > ?').get(userId, now() - HOUR).n >= 20) throw new HelpError(429, "That's a lot of replies in an hour. Try again later.");
    return { id: Number(db.prepare('INSERT INTO help_replies (report_id, client_id, from_team, words, created_at) VALUES (?, ?, 0, ?, ?)').run(id, cid, words, now()).lastInsertRowid) };
  }

  // Private reports waiting for an answer, for the people who run the server (the operator's socket): new ones, and ones
  // the person has written on since. words: all they said since the last answer, and parts the
  // same one by one (id: null for the report itself); reply: the last of it, to answer it by.
  const inbox = () =>
    db
      .prepare("SELECT h.id, h.kind, h.words, h.page, h.device, h.posted_at AS at, u.name, u.email, EXISTS (SELECT 1 FROM help_pictures p WHERE p.report_id = h.id) AS picture FROM help_reports h LEFT JOIN users u ON u.id = h.user_id WHERE h.status = 'sent' AND COALESCE((SELECT from_team FROM help_replies WHERE report_id = h.id ORDER BY id DESC LIMIT 1), 0) = 0 ORDER BY h.id")
      .all()
      .map((r) => {
        const all = [{ words: r.words, created_at: r.at }, ...replies(r.id)];
        const from = all.findLastIndex((x) => x.from_team) + 1;
        const last = all.at(-1);
        const more = last.id ? { words: all.slice(from).map((x) => x.words).join('\n\n'), at: last.created_at, reply: last.id, parts: all.slice(from).map((x) => ({ id: x.id ?? null, words: x.words })), earlier: all.slice(0, from).map((x) => ({ from: x.from_team ? 'support' : 'them', words: x.words, at: x.created_at })) } : {};
        return { ...r, ...more, picture: !!r.picture, version };
      });
  // Any private report's picture, answered or not.
  const inboxPicture = (id) => (keepPrivate ? pictureOf(Number(id)) : null);
  // upTo: the reply it answers. One that came in meanwhile would leave the inbox unread, so the answer is refused until it has been read.
  function answer(id, text, upTo = null) {
    const said = strip(text);
    const r = get(Number(id));
    if (!keepPrivate || !r || r.status !== 'sent') throw new HelpError(404, 'There is no such private report.');
    if (!said || said.length > MAX_WORDS) throw new HelpError(422, 'An answer is 1 to 5,000 characters.');
    const last = replies(r.id).at(-1);
    if (last && !last.from_team && last.id !== Number(upTo)) throw new HelpError(409, `They have written again since. Read it, then answer ${r.id}.${last.id}.`);
    db.prepare('INSERT INTO help_replies (report_id, from_team, words, created_at) VALUES (?, 1, ?, ?)').run(r.id, said, now());
    return { id: r.id, answer: replies(r.id).at(-1).words };
  }
  const unread = (userId) => (keepPrivate ? db.prepare("SELECT count(DISTINCT h.id) n FROM help_reports h JOIN help_replies r ON r.report_id = h.id WHERE h.user_id IS ? AND h.status = 'sent' AND r.from_team = 1 AND r.seen_at IS NULL").get(userId).n : 0);
  const any = (userId) => !!db.prepare('SELECT 1 FROM help_reports WHERE user_id IS ? LIMIT 1').get(userId);

  // After a restart: anything mid-way carries on.
  function resume() {
    const open = db.prepare("SELECT id FROM help_reports WHERE status IN ('typing', 'writing', 'posting')").all();
    for (const { id } of open) work(id);
    return open.length;
  }

  return { enabled, private: keepPrivate, inbox, inboxPicture, picture, answer, unread, any, ticket, read, reply, relay, submit, submitWith, retry, one, mine, resume, work, onChange: (fn) => listeners.add(fn) };
}

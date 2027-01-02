import { isHidden } from './testview.js';
import { cardKey } from './cards.js';
import * as webpush from 'web-push';
import { alertText, needsLine } from './telegram.js';
import { mailBody } from './mail.js';
import { plainText } from './views.js';
import { isSnoozed } from './snooze.js';
import { isPaused } from './pause.js';
import { urgentIdOf, urgentTag } from './urgent.js';
import { readQuiet, isQuiet, isPhone, heldRefs, setHeld, summaryRefs, setSummaryRefs, peopleHolding, SUMMARY_TAG, summaryTagOf, summaryUserOf } from './quiet.js';
import { readPrefs } from './prefs.js';
import { knowsOn, sinceOf } from './knows.js';
import { accountOwnerId, canSee, ownerIdOf, person, watchersOf } from './people.js';
import { nativeDevices, sendToDevice } from './nativeapp.js';
import { withButtons } from './alertactions.js';
import { ownerIds, teamsOn } from './teams.js';
import { madeWorkspace } from './whosees.js';

// The one notification that tells someone what was held during their quiet hours (one per person:
// the account owner's is tagged quiet-summary, anyone else's quiet-summary-<id>).
export { SUMMARY_TAG };
const taskByRef = (db, ref) => db.prepare('SELECT * FROM tasks WHERE ref = ?').get(ref);
// A summary stays on screen while anything it told of still needs its person.
const summaryWanted = (db, at, userId = null) =>
  summaryRefs(db, userId).some((ref) => {
    const t = taskByRef(db, ref);
    return t && stillWanted(t, at);
  });
// Everyone who has had a summary (the account owner as null).
const summaryPeople = (db) => db.prepare("SELECT key FROM meta WHERE key = 'quiet_summary' OR key LIKE 'quiet_summary:%'").all().map((r) => (r.key === 'quiet_summary' ? null : Number(r.key.split(':')[1])));

// Alerts for Needs you and Ready for review go to the task's owner, as they chose in My settings:
// which alerts, and how. App notifications go to every device they turned them on.
// Telegram (when connected and they gave a chat) goes as well ('always'), or only when push has not
// reached any of their devices in the last 7 days ('backup', the default; push is tried too, so a
// new device starts working), or never ('off'). Email (when connected) follows the same choice, made
// separately, to the person's sign-in address. Every delivery is logged.
const RECENT_MS = 7 * 86400_000;
// Watchers follow a task as closely as they chose: every update, status changes, or only when it is
// finished. event: 'update' (new summary or a message), 'status', 'done'.
const FOLLOWS = { all: ['update', 'status', 'done'], status: ['status', 'done'], done: ['done'] };
const STATUS_WORD = { working: 'Working', needs_you: 'Needs', waiting: 'Waiting', review: 'Ready for review', done: 'Done' };

// Each notification is tagged with its task's ref. The app remembers which tags each device is
// showing (push_shown: written on delivery, replaced by the device's own report whenever its tray
// changes), and when a task no longer needs the owner (answered, approved, reopened, snoozed,
// paused) the devices still showing it get a clear-up push that closes it. Only devices whose
// service worker has said it understands clear-ups get one: an older worker would show it as a
// blank notification.
//
// Chrome rule: every push must leave at least one of our notifications on screen. A push
// that leaves the tray empty is 'silent'; after a small allowance Chrome shows its own "This site
// has been updated in the background" notice. So a clear-up is only sent while the device will still show
// another notification afterwards. The last stale one closes when the app is opened (the page's
// 'sync') or when the next real alert arrives (every alert carries `open`, the tags still wanted,
// and the worker closes the rest after showing it). The worker also never empties the tray on a
// clear-up, in case the app's view of the tray is behind.
export const FORCED_TAG = 'user_visible_auto_notification';

// What a notification is about still needs the owner: the task is on Needs you or Ready for
// review, and not snoozed or paused.
export function stillWanted(task, at = Date.now()) {
  return !!task && !isHidden(task) && (task.status === 'needs_you' || task.status === 'review') && !isSnoozed(task, at) && !isPaused(task);
}

// An urgent request's notification (tag urgent-<id>) stays while the request is open and in time.
// A message about a task (tag msg-<ref>-<n>) stays until the person closes it or opens the app.
export const MESSAGE_TAG = /^msg-/;
function tagWanted(db, tag, at) {
  const summaryOf = summaryUserOf(tag);
  if (summaryOf !== undefined) return summaryWanted(db, at, summaryOf);
  if (MESSAGE_TAG.test(tag)) return true;
  const uid = urgentIdOf(tag);
  if (uid != null) return !!db.prepare("SELECT 1 FROM urgent_asks WHERE id = ? AND status = 'open' AND expires_at > ?").get(uid, at);
  return stillWanted(db.prepare('SELECT * FROM tasks WHERE ref = ?').get(tag), at);
}

// An urgent request on the phone: stays on screen until handled, buzzes, and a request to
// tap one answer carries its answers as buttons (Chrome shows two), so it is answered from the
// notification itself. A code to type opens the app straight on its box.
export function urgentPayload(u, at = Date.now()) {
  let options;
  try {
    options = JSON.parse(u.options || '[]');
  } catch {
    options = [];
  }
  const left = Math.max(1, Math.round((u.expires_at - at) / 60_000));
  const head = u.kind === 'code' ? 'Code needed' : 'Confirm now';
  const from = [u.source, u.task_title].filter(Boolean).join(' · ');
  return {
    title: `${head}: ${u.question}`.slice(0, 120),
    body: `${from ? `${from} · ` : ''}${left} min left`.slice(0, 180),
    url: `/?u=${u.id}`,
    tag: urgentTag(u.id),
    urgent: { id: u.id, kind: u.kind, options },
    actions: u.kind === 'confirm' ? options.slice(0, 2).map((o, i) => ({ action: `u${i}`, title: o })) : [],
  };
}

// Buttons on the phone's notification, each doing what the same button on the task page does: work ready for
// review can be approved; anything waiting on the owner can be snoozed until tomorrow morning. A decision (options, an
// approval of something we'll do, questions) is never answered from the notification: it needs its context, so a tap
// opens the task. Chrome on Android shows two buttons at most.
export function actionsFor(task) {
  if (task.status === 'review') return [{ action: 'approve', title: 'Approve' }, { action: 'snooze', title: 'Snooze until tomorrow' }];
  if (task.status === 'needs_you') return [{ action: 'snooze', title: 'Snooze until tomorrow' }];
  return [];
}

// Which device a subscription is (for the log and checks): "Android Chrome", "Windows Chrome"...
export function deviceName(ua) {
  ua = String(ua || '');
  if (!ua) return null;
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Windows/.test(ua) ? 'Windows' : /Mac OS X/.test(ua) ? 'Mac' : /Linux/.test(ua) ? 'Linux' : 'Other';
  if (/HeadlessChrome\//.test(ua)) return `${os} Headless Chrome`;
  const browser = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'browser';
  return `${os} ${browser}`;
}

// Push Topic header: replaces a message for the same task still waiting at the push service
// (phone offline), so a clear-up overtakes the alert it clears. URL-safe base64 characters, 32 at most.
const topicFor = (ref) => String(ref).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || undefined;

// Why a push failed, in words: the push service's status and reply when it answered,
// otherwise the network error's code and what it wraps. Node's connection racing gives an
// AggregateError with an empty message, which used to be logged as '()'.
export function pushReason(e) {
  if (!e) return 'unknown error';
  if (e.statusCode) return `${e.statusCode}${e.body ? ` ${String(e.body).replace(/\s+/g, ' ').trim()}` : ''}`.trim();
  const inner = Array.isArray(e.errors) ? e.errors.map((x) => x?.message || x?.code || String(x)).filter(Boolean) : [];
  const cause = e.cause && (e.cause.message || e.cause.code);
  const parts = [e.code, e.message, ...inner, cause].filter(Boolean);
  const unique = [...new Set(parts.map(String))];
  return unique.length ? `${e.name && e.name !== 'Error' ? `${e.name}: ` : ''}${unique.join('; ')}` : e.name || 'unknown error';
}

// Worth trying again: no answer from the push service (a network blip), it was busy (429) or
// broke (5xx). A 4xx is a refusal that would only repeat.
export function pushRetryable(e) {
  const s = e?.statusCode;
  return !s || s === 429 || s >= 500;
}

// The browsers' own push services: the only places a subscription may make the server send to.
// A subscription is the browser's word for where its pushes go, so without this a signed-in person
// could have the server make HTTPS requests anywhere it can reach (its own network included).
// Chrome, Edge on Android, Opera and Samsung Internet use Google's FCM; Firefox Mozilla's autopush;
// Safari (macOS and iOS) Apple's push service on any push.apple.com subdomain (Apple's own advice);
// Edge on Windows Microsoft's WNS. Checked when a device subscribes and again before every send.
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^(?:[a-z0-9-]+\.)*push\.services\.mozilla\.com$/, /^(?:[a-z0-9-]+\.)+push\.apple\.com$/, /^(?:[a-z0-9-]+\.)+notify\.windows\.com$/];
export function pushEndpointOk(endpoint) {
  let u;
  try {
    u = new URL(String(endpoint ?? ''));
  } catch {
    return false;
  }
  return u.protocol === 'https:' && !u.username && !u.password && (u.port === '' || u.port === '443') && PUSH_HOSTS.some((re) => re.test(u.hostname));
}

// What an iPhone is told: which kind of thing happened, never a task's title or anybody's words. Apple's terms for its
// push service have no data agreement and forbid confidential details about a person; Google's cover Android. The push
// relay has the words for each kind (relay/push/lib/relay.js, IPHONE_WORDS), so nothing written here can reach Apple.
// b: the alert as a browser gets it.
export function forIphone(db, b) {
  const tag = String(b.tag || '');
  const of = (kind, more = {}) => ({ title: 'TechTeamUp', body: '', kind, ...more });
  if (b.urgent) return of(b.urgent.kind === 'code' ? 'code' : 'confirm');
  if (summaryUserOf(tag) !== undefined) return of('several');
  if (/^msg-test-/.test(tag)) return of('test');
  // A project's address and tag hold its name, which is often a client's.
  if (/^msg-project-/.test(tag)) return of('project', { url: '/projects', tag: '' });
  const status = taskByRef(db, tag)?.status;
  return of(['needs_you', 'review', 'done'].includes(status) ? status : /^msg-/.test(tag) ? 'task' : 'news');
}

export function createNotifier({ db, telegram, mailer = null, baseUrl, vapid = {}, log = console, sender = webpush, sweepDelayMs = 500, retryDelaysMs = [1000, 3000], quietEveryMs = 60_000, now = Date.now, relay = null }) {
  const baseOf = typeof baseUrl === 'function' ? baseUrl : () => baseUrl; // live: the setup can change it
  let enabled = !!(vapid.publicKey && vapid.privateKey);
  if (enabled) {
    try {
      // The push services' contact: VAPID_SUBJECT, else this app's https address, else the project's
      // site (a new install on http://, e.g. localhost, still gets notifications).
      sender.setVapidDetails(vapid.subject || (/^https:\/\//.test(baseOf() || '') ? baseOf() : 'https://techteamup.com'), vapid.publicKey, vapid.privateKey);
    } catch (e) {
      // e.g. a bad VAPID_SUBJECT; alerts still go by Telegram.
      enabled = false;
      log.error(`push disabled: ${e.message} (set VAPID_SUBJECT to a mailto: or https: URL)`);
    }
  }
  // The phone apps get the same alerts through the push relay (nativeapp.js; PUSH_RELAY_URL).
  // enabled stays about Web Push (browsers and installed web apps); pushOn is either.
  const nativeOn = () => !!relay?.on;
  const pushOn = () => enabled || nativeOn();

  // Tags whose notification should still be showing (urgent requests open and in time, tasks still needing the owner).
  function openTagsNow(at = Date.now()) {
    const urgent = db.prepare("SELECT id FROM urgent_asks WHERE status = 'open' AND expires_at > ?").all(at).map((u) => urgentTag(u.id));
    return [...urgent, ...summaryPeople(db).filter((id) => summaryWanted(db, at, id)).map((id) => summaryTagOf(db, id)), ...db.prepare("SELECT * FROM tasks WHERE status IN ('needs_you', 'review')").all().filter((t) => stillWanted(t, at)).map((t) => t.ref)];
  }

  // The open tags a person may be told about: everything for an admin (and the account owner's
  // devices); for a member, only tasks they may see, urgent requests that are theirs and their own
  // summary, so a device never learns of work hidden from them.
  function visibleTags(tags, userId) {
    const u = userId == null ? (teamsOn(db) ? person(db, accountOwnerId(db)) : null) : person(db, userId);
    if (!u || (u.role !== 'member' && !teamsOn(db))) return tags;
    const urgentOwner = db.prepare('SELECT t.owner_id FROM urgent_asks u LEFT JOIN tasks t ON t.id = u.task_id WHERE u.id = ?');
    const taskId = db.prepare('SELECT id FROM tasks WHERE ref = ? COLLATE NOCASE');
    return tags.filter((tag) => {
      const uid = urgentIdOf(tag);
      if (uid != null) {
        const r = urgentOwner.get(uid);
        return !!r && (r.owner_id ?? accountOwnerId(db)) === u.id;
      }
      if (summaryUserOf(tag) !== undefined) return tag === summaryTagOf(db, u.id);
      const t = taskId.get(tag);
      return !!t && canSee(db, u, t);
    });
  }

  function payload(task, open = openTagsNow()) {
    const line = task.status === 'needs_you' ? needsLine(task) : task.status === 'review' ? `Ready for review: ${task.summary || task.result || ''}` : task.result || task.summary;
    let image;
    try {
      const id = JSON.parse(task.recent_files || '[]')[0];
      if (id) image = `/files/${id}/thumb`;
    } catch {
      // no image
    }
    return JSON.stringify({ title: task.title, body: plainText(line || (task.status === 'done' ? 'Done' : 'Needs you')).slice(0, 180), url: `/t/${task.ref}`, tag: task.ref, ...(image ? { image } : {}), actions: actionsFor(task), ...(task.status === 'review' ? { card: cardKey(task) } : {}), open });
  }

  // One push to one device. Returns whether it was delivered; an expired subscription is dropped.
  // A network blip or a push-service fault is tried again after a short wait, so one
  // dropped connection doesn't lose the alert on that device.
  async function send(s, body, what, topic) {
    let target = null;
    try {
      target = JSON.parse(s.sub);
    } catch {
      /* unreadable: dropped below */
    }
    if (!pushEndpointOk(s.endpoint) || !pushEndpointOk(target?.endpoint) || target.endpoint !== s.endpoint) {
      db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(s.endpoint);
      db.prepare('DELETE FROM push_shown WHERE endpoint = ?').run(s.endpoint);
      log.error(`push not sent: ${what}: the subscription is not a browser push service, so it was removed`);
      return false;
    }
    // What this device is told is still open: only what its person may see.
    try {
      const b = JSON.parse(body);
      if (Array.isArray(b.open)) body = JSON.stringify({ ...b, open: visibleTags(b.open, idOf(s.user_id)) });
    } catch {
      // not JSON: sent as it is
    }
    for (let attempt = 0; ; attempt++) {
      try {
        await sender.sendNotification(target, body, { TTL: 86400, ...(topic ? { topic } : {}) });
        db.prepare('UPDATE push_subs SET last_ok_at = ?, last_error = NULL WHERE endpoint = ?').run(Date.now(), s.endpoint);
        if (attempt) log.log(`push retry worked: ${what} -> ${s.device || new URL(s.endpoint).host} (try ${attempt + 1})`);
        return true;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) {
          db.prepare('DELETE FROM push_subs WHERE endpoint = ?').run(s.endpoint);
          db.prepare('DELETE FROM push_shown WHERE endpoint = ?').run(s.endpoint);
          log.log(`push subscription expired and removed (${e.statusCode})`);
          return false;
        }
        const reason = pushReason(e);
        const device = s.device || new URL(s.endpoint).host;
        if (pushRetryable(e) && attempt < retryDelaysMs.length) {
          log.log(`push retrying: ${what} -> ${device} in ${retryDelaysMs[attempt]}ms (${reason})`);
          await new Promise((r) => setTimeout(r, retryDelaysMs[attempt]));
          continue;
        }
        const tries = attempt + 1;
        const stored = `${reason}${tries > 1 ? ` (after ${tries} tries)` : ''}`;
        db.prepare('UPDATE push_subs SET last_error = ? WHERE endpoint = ?').run(stored.slice(0, 200), s.endpoint);
        log.error(`push failed: ${what} -> ${device} (${stored})`);
        return false;
      }
    }
  }

  // Whose devices: a device belongs to the person who turned its notifications on; ones
  // from before people existed are the account owner's. Person ids: null = the account owner.
  const idOf = (id) => (id == null ? accountOwnerId(db) : id);
  // How a person's devices are stored: the account owner's as NULL (as before people existed).
  const whoOf = (userId) => (userId == null || userId === accountOwnerId(db) ? null : userId);
  const ownedBy = (ids) => {
    const owner = accountOwnerId(db);
    const set = new Set(ids.map(idOf));
    return (s) => set.has(s.user_id ?? owner);
  };
  const ownersDevice = (s) => (s.user_id ?? accountOwnerId(db)) === accountOwnerId(db);
  const deviceOf = (id) => {
    const mine = ownedBy([id]);
    return (s) => mine(s);
  };
  // Has push reached any of this person's devices lately? (No person given: any device at all.)
  function pushWorksFor(id) {
    const since = Date.now() - RECENT_MS;
    if (id === undefined) return !!db.prepare('SELECT 1 FROM push_subs WHERE last_ok_at > ? LIMIT 1').get(since) || !!db.prepare('SELECT 1 FROM native_devices WHERE last_ok_at > ? LIMIT 1').get(since);
    const mine = deviceOf(id);
    return [...db.prepare('SELECT user_id, last_ok_at FROM push_subs WHERE last_ok_at > ?').all(since), ...db.prepare('SELECT user_id, last_ok_at FROM native_devices WHERE last_ok_at > ?').all(since)].some(mine);
  }
  const quietFor = (id, at = now()) => isQuiet(readQuiet(db, idOf(id)), at);
  const ownerName = (task) => person(db, idOf(ownerIdOf(db, task)))?.label || '';
  const phoneOf = (id) => {
    const mine = deviceOf(id);
    return (s) => isPhone(s.device) && mine(s);
  };
  // Telegram: connected (a stub without `on` counts as connected), and this person uses it.
  // Their own chat from My settings; the account owner with none set falls back to the Telegram
  // client's own default (null). false = not by Telegram.
  const telegramOn = () => !!telegram && telegram.on !== false;
  function chatOf(id, prefs) {
    if (!telegramOn() || prefs.telegram.when === 'off') return false;
    if (prefs.telegram.chat) return prefs.telegram.chat;
    return idOf(id) === accountOwnerId(db) ? null : false;
  }
  // Telegram for this person now? when = 'always', or 'backup' with push not reaching them lately.
  function telegramFor(id, prefs = readPrefs(db, idOf(id))) {
    const chat = chatOf(id, prefs);
    if (chat === false) return false;
    return prefs.telegram.when === 'always' || !pushWorksFor(idOf(id)) ? chat : false;
  }

  // Email: connected, and this person uses it ('always', or 'backup' with push not reaching them
  // lately). Their sign-in address, or false.
  const mailOn = () => !!mailer && mailer.on !== false;
  function emailOf(id) {
    return person(db, idOf(id) ?? accountOwnerId(db))?.email || '';
  }
  function emailFor(id, prefs = readPrefs(db, idOf(id)), { pushed = null } = {}) {
    if (!mailOn() || prefs.email.when === 'off') return false;
    const to = emailOf(id);
    if (!to) return false;
    return prefs.email.when === 'always' || pushed === 0 || !pushWorksFor(idOf(id)) ? to : false;
  }
  // One email: a heading, the line, and a button to the page.
  async function email(to, { subject, heading, line, url, label = 'Open in TechTeamUp' }, what) {
    const body = mailBody({ heading, lines: [line], button: { label, url: `${baseOf()}${url}` }, footer: 'You get these because email alerts are on in your TechTeamUp settings (My settings, Alerts).' });
    const ok = await mailer.send({ to, subject: String(subject).slice(0, 180), ...body });
    if (ok) log.log(`email alert sent: ${what}`);
    return ok;
  }
  const taskMail = (task) => {
    const t = plainText(task.title);
    if (task.status === 'needs_you') return { subject: `Needs you: ${t}`, heading: `${t} needs you`, line: plainText(needsLine(task)), url: `/t/${task.ref}`, label: 'Open the task' };
    if (task.status === 'review') return { subject: `Ready for review: ${t}`, heading: `${t} is ready for your review`, line: plainText(task.summary || task.result || ''), url: `/t/${task.ref}`, label: 'Review it' };
    return { subject: `Done: ${t}`, heading: `${t} is done`, line: plainText(task.summary || ''), url: `/t/${task.ref}`, label: 'Open the task' };
  };

  // to: which devices. A task's alert goes to whoever is named (its owner), on their own devices.
  async function pushAll(task, to = () => true, ids = [ownerIdOf(db, task)]) {
    if (!pushOn()) return 0;
    const people = ownedBy(ids);
    return pushBody(payload(task), task.ref, (s) => people(s) && to(s));
  }
  async function pushBody(body, tag, to = () => true) {
    let ok = 0;
    for (const s of enabled ? db.prepare('SELECT * FROM push_subs').all() : []) {
      if (!to(s)) continue;
      if (!(await send(s, body, tag, topicFor(tag)))) continue;
      db.prepare('INSERT INTO push_shown (endpoint, tag, shown_at) VALUES (?, ?, ?) ON CONFLICT(endpoint, tag) DO UPDATE SET shown_at = excluded.shown_at').run(s.endpoint, tag, Date.now());
      log.log(`push delivered: ${tag} -> ${s.device || new URL(s.endpoint).host}`);
      ok++;
    }
    return ok + (await pushNative(body, to));
  }
  // The same alert to every phone app the same rule picks (to: whose, and phones or not), through
  // the push relay: title, body, the page it opens, its tag, the badge (what still needs them), and the alert's
  // buttons on an app that can show them (alertactions.js).
  async function pushNative(body, to = () => true) {
    if (!nativeOn()) return 0;
    let b;
    try {
      b = JSON.parse(body);
    } catch {
      return 0;
    }
    const msg = { title: String(b.title || 'TechTeamUp').slice(0, 180), body: String(b.body || '').slice(0, 180), url: String(b.url || '/'), tag: String(b.tag || '') };
    const open = openTagsNow();
    let ok = 0;
    for (const d of nativeDevices(db)) {
      if (!to(d)) continue;
      const said = d.platform === 'ios' ? { ...msg, ...forIphone(db, b) } : msg;
      if (!(await sendToDevice(db, relay, d, withButtons(db, d, { ...said, badge: visibleTags(open, idOf(d.user_id)).length }, b), log))) continue;
      log.log(`push delivered: ${msg.tag} -> ${d.device}`);
      ok++;
    }
    return ok;
  }

  // Someone's working hours have started (or they turned quiet hours off): tell their phones, in one
  // notification, what was held and still needs them. A single task is sent as itself.
  async function quietTickFor(id, at) {
    const held = heldRefs(db, id);
    if (!held.length) return null;
    const q = readQuiet(db, idOf(id));
    if (isQuiet(q, at)) return null;
    setHeld(db, [], id);
    const list = held.map((ref) => taskByRef(db, ref)).filter((t) => t && stillWanted(t, at));
    if (!q.summary || !list.length || !pushOn()) {
      log.log(`quiet hours over${id == null ? '' : ` for person ${id}`}: ${held.length} held, ${list.length} still need you, ${q.summary ? 'nothing to tell' : 'summary turned off'}`);
      return null;
    }
    if (list.length === 1) {
      await pushAll(list[0], phoneOf(id), [id]);
      log.log(`quiet hours over: told ${list[0].ref}`);
      return list[0].ref;
    }
    const tag = summaryTagOf(db, id);
    setSummaryRefs(db, list.map((t) => t.ref), id);
    const body = JSON.stringify({ title: `${list.length} things need you`, body: plainText(list.map((t) => t.title).join(' · ')).slice(0, 180), url: '/', tag, actions: [], open: openTagsNow(at) });
    await pushBody(body, tag, phoneOf(id));
    log.log(`quiet hours over: summary of ${list.map((t) => t.ref).join(', ')}`);
    return tag;
  }
  // Each person holding anything; returns the account owner's result (what a one-person install had).
  async function quietTick(at = now()) {
    let mine = null;
    for (const id of peopleHolding(db)) {
      const r = await quietTickFor(id, at);
      if (id == null) mine = r;
    }
    return mine;
  }
  if (quietEveryMs) setInterval(() => quietTick().catch((e) => log.error(`quiet hours summary: ${e.message}`)), quietEveryMs).unref?.();

  // Close, on every device still showing them, the notifications whose task no longer needs the owner.
  async function sweepNow() {
    if (!enabled) return 0;
    const at = Date.now();
    const rows = db.prepare('SELECT s.endpoint, s.tag, p.sub, p.device FROM push_shown s JOIN push_subs p ON p.endpoint = s.endpoint WHERE p.clears = 1').all();
    const byDevice = new Map();
    for (const r of rows) {
      const d = byDevice.get(r.endpoint) || { endpoint: r.endpoint, sub: r.sub, device: r.device, tags: [], keep: 0 };
      if (tagWanted(db, r.tag, at)) d.keep++;
      else d.tags.push(r.tag);
      byDevice.set(r.endpoint, d);
    }
    let sent = 0;
    for (const d of byDevice.values()) {
      if (!d.tags.length) {
        held.delete(d.endpoint);
        continue;
      }
      // Clearing these would leave the device showing nothing: Chrome would count it as a silent push.
      if (!d.keep) {
        const key = d.tags.slice().sort().join(',');
        if (held.get(d.endpoint) !== key) log.log(`push clear-up held: ${d.tags.join(', ')} -> ${d.device || new URL(d.endpoint).host} (the last notification showing; closes when the app is opened or the next alert arrives)`);
        held.set(d.endpoint, key);
        continue;
      }
      held.delete(d.endpoint);
      const topic = d.tags.length === 1 ? topicFor(d.tags[0]) : undefined;
      if (!(await send(d, JSON.stringify({ type: 'clear', tags: d.tags }), `clear ${d.tags.join(',')}`, topic))) continue;
      const del = db.prepare('DELETE FROM push_shown WHERE endpoint = ? AND tag = ?');
      for (const t of d.tags) del.run(d.endpoint, t);
      log.log(`push cleared: ${d.tags.join(', ')} -> ${d.device || new URL(d.endpoint).host}`);
      sent++;
    }
    return sent;
  }
  // Devices whose last notification is waiting to close, and what was waiting (logged once per change).
  const held = new Map();
  // One pass at a time; a request while one is going runs once more after it.
  let sweeping = null;
  let again = false;
  function sweep() {
    if (sweeping) {
      again = true;
      return sweeping;
    }
    sweeping = sweepNow()
      .catch((e) => {
        log.error(`push clear-up: ${e.message}`);
        return 0;
      })
      .finally(() => {
        sweeping = null;
        if (again) {
          again = false;
          sweep();
        }
      });
    return sweeping;
  }
  // Something about a task changed: clear up shortly (several changes in a row make one pass).
  let soonTimer = null;
  function sweepSoon() {
    if (soonTimer || !enabled) return;
    soonTimer = setTimeout(() => {
      soonTimer = null;
      sweep();
    }, sweepDelayMs);
    soonTimer.unref?.();
  }

  return {
    publicKey: enabled ? vapid.publicKey : null,
    pushWorks: (id) => pushWorksFor(id),
    subscribe(sub, userAgent = '', userId = null) {
      if (!sub?.endpoint || !sub?.keys?.p256dh || !sub?.keys?.auth) throw new Error('Not a push subscription.');
      if (!pushEndpointOk(sub.endpoint)) throw new Error('Not a browser push service.');
      // Named now (not only at its first tray report), so quiet hours know a phone straight away.
      // Whose device it is: the person signed in; the account owner's are stored as NULL.
      const who = whoOf(userId);
      const clean = { endpoint: String(sub.endpoint), expirationTime: sub.expirationTime ?? null, keys: { p256dh: String(sub.keys.p256dh), auth: String(sub.keys.auth) } };
      // Another person's device moves to whoever signs in on it (a shared device) only from the
      // browser that holds it: its keys match. Knowing someone's endpoint alone takes nothing over.
      const had = db.prepare('SELECT sub, user_id FROM push_subs WHERE endpoint = ?').get(clean.endpoint);
      if (had && (had.user_id ?? null) !== who) {
        let k = {};
        try {
          k = JSON.parse(had.sub).keys || {};
        } catch {
          /* unreadable: no match */
        }
        if (k.p256dh !== clean.keys.p256dh || k.auth !== clean.keys.auth) throw new Error('That device is subscribed by someone else.');
      }
      db.prepare('INSERT INTO push_subs (endpoint, sub, created_at, device, user_id) VALUES (?, ?, ?, ?, ?) ON CONFLICT(endpoint) DO UPDATE SET sub = excluded.sub, device = COALESCE(excluded.device, push_subs.device), user_id = excluded.user_id').run(clean.endpoint, JSON.stringify(clean), Date.now(), deviceName(userAgent), who);
    },
    // A short note to some people about a task: a new task for them, a message on it, a
    // handover. Each gets it as they chose in My settings: kind 'messages' is one of the
    // alerts they can turn off; 'follow' is a task they watch (follow() picked who). Their own quiet
    // hours keep their phones silent; Telegram as their setting says.
    async tell(task, line, ids, kind = 'messages') {
      if (isHidden(task) || !ids?.length) return 0;
      const n = (db.prepare('SELECT COUNT(*) AS n FROM push_shown WHERE tag LIKE ?').get(`msg-${task.ref}-%`)?.n || 0) + 1;
      const tag = `msg-${task.ref}-${Date.now().toString(36)}${n}`;
      const body = JSON.stringify({ title: task.title, body: plainText(line).slice(0, 180), url: task.url || `/t/${task.ref}`, tag, actions: [], open: openTagsNow() });
      let sent = 0;
      for (const id of [...new Set(ids.map(idOf))]) {
        // With Who gets what, nobody is sent words from a task that closed to them.
        if (task.id != null && id != null && (knowsOn(db) || sinceOf(db)) && teamsOn(db) && !canSee(db, person(db, id), task)) continue;
        const prefs = readPrefs(db, id);
        if (prefs.alerts[kind] === false || (kind === 'messages' && !prefs.alerts.messages)) {
          log.log(`tell ${task.ref}: person ${id ?? 'owner'} turned these off`);
          continue;
        }
        const quiet = quietFor(id);
        const mine = deviceOf(id);
        if (pushOn()) sent += await pushBody(body, tag, (s) => mine(s) && !(quiet && isPhone(s.device)));
        const chat = quiet ? false : telegramFor(id, prefs);
        if (chat !== false && (await telegram.send(`${plainText(task.title)}: ${plainText(line)}\n${baseOf()}${task.url || `/t/${task.ref}`}`.slice(0, 600), chat))) log.log(`telegram note sent: ${task.ref} -> person ${id ?? 'owner'}`);
        const to = quiet ? false : emailFor(id, prefs);
        if (to) await email(to, { subject: plainText(task.title), heading: plainText(task.title), line: plainText(line), url: task.url || `/t/${task.ref}`, label: task.url ? 'Open' : 'Open the task' }, `${task.ref} note -> person ${id ?? 'owner'}`);
      }
      return sent;
    },
    // An assistant made a workspace: the owners are asked who should see it (whosees.js).
    whoSees(w, url) {
      return this.tell({ ref: `workspace-${w.id}`, title: `Who should see ${w.name}?`, url }, `${madeWorkspace(db, w.id)} made this workspace. Only company owners can see it until one of them chooses who else can.`, ownerIds(db), 'needs');
    },
    // A company owner opened someone's private task: its lead is told by whom and why, and so are the
    // other owners, without its title (they can't read it).
    async privateOpened(task, { by, why }) {
      const who = person(db, by)?.label || 'A company owner';
      const lead = task.owner_id ?? accountOwnerId(db);
      const line = `${who} opened this private task. Reason given: ${why}`;
      if (lead !== by) await this.tell(task, line, [lead], 'opened');
      const others = ownerIds(db).filter((id) => id !== by && id !== lead);
      if (others.length) await this.tell({ ...task, id: null, title: `A private task of ${person(db, lead)?.label || 'one person'}'s` }, `${who} opened it. Reason given: ${why}`, others, 'opened');
    },
    // Watchers follow a task as closely as they chose. by = who made the change (never
    // told of their own). event: 'update' | 'status' | 'done'; line = what to say (default from the task).
    async follow(task, event, { by = null, line = '' } = {}) {
      if (!task || isHidden(task) || task.status === 'chat') return 0;
      const who = watchersOf(db, task.id).map((p) => p.id).filter((id) => id !== by && (FOLLOWS[readPrefs(db, id).follow] || FOLLOWS.status).includes(event));
      if (!who.length) return 0;
      const say = line || (event === 'done' ? `Done: ${task.summary || task.result || ''}` : event === 'status' ? `${STATUS_WORD[task.status] || task.status}${task.status === 'needs_you' ? ` ${ownerName(task)}` : ''}: ${task.status === 'needs_you' ? needsLine(task) : task.summary || ''}` : task.summary || '');
      return this.tell(task, say.trim().replace(/:$/, ''), who, 'follow');
    },
    // userId: who is signed in; only their own device is turned off.
    unsubscribe(endpoint, userId = null) {
      const e = String(endpoint || '');
      const r = db.prepare('DELETE FROM push_subs WHERE endpoint = ? AND user_id IS ?').run(e, whoOf(userId));
      if (r.changes) db.prepare('DELETE FROM push_shown WHERE endpoint = ?').run(e);
      return r;
    },
    // A device's own account of the notifications in its tray (its service worker sends it whenever
    // the tray changes). Sending it also says the worker understands clear-ups.
    report(endpoint, tags, userAgent = '', forced = false, userId = null) {
      endpoint = String(endpoint || '');
      if (!db.prepare('SELECT 1 FROM push_subs WHERE endpoint = ? AND user_id IS ?').get(endpoint, whoOf(userId))) return false;
      const list = [...new Set((Array.isArray(tags) ? tags : []).map(String).filter((t) => t && t !== FORCED_TAG))].slice(0, 200);
      db.transaction(() => {
        db.prepare('UPDATE push_subs SET clears = 1, device = COALESCE(?, device) WHERE endpoint = ?').run(deviceName(userAgent), endpoint);
        db.prepare('DELETE FROM push_shown WHERE endpoint = ?').run(endpoint);
        const add = db.prepare('INSERT INTO push_shown (endpoint, tag, shown_at) VALUES (?, ?, ?)');
        for (const t of list) add.run(endpoint, t, Date.now());
      })();
      log.log(`push tray: ${deviceName(userAgent) || new URL(endpoint).host} shows ${list.length ? list.join(', ') : 'nothing'}${forced ? " (and Chrome's 'updated in the background' notice: a clear-up went over its silent allowance)" : ''}`);
      // Something it still shows may already be handled (e.g. done while it was offline).
      sweepSoon();
      return true;
    },
    // Refs whose notification should still be showing: an open page closes any other.
    // userId: the person asking (their device's tray); none = everything (the app itself).
    openTags(userId = null) {
      return userId == null ? openTagsNow() : visibleTags(openTagsNow(), userId);
    },
    // An urgent request: pushed to every device at once; Telegram too when push hasn't
    // worked lately (same rule as alerts), so it is never only on a device that is off.
    async urgent(u) {
      const body = JSON.stringify({ ...urgentPayload(u), open: openTagsNow() });
      let ok = 0;
      // To the owner of the task it is on; a request on no task is the account owner's.
      const t = u.task_id ? db.prepare('SELECT owner_id FROM tasks WHERE id = ?').get(u.task_id) : null;
      const mine = ownedBy([t?.owner_id ?? accountOwnerId(db)]);
      if (enabled) {
        for (const s of db.prepare('SELECT * FROM push_subs').all()) {
          if (!mine(s)) continue;
          if (!(await send(s, body, urgentTag(u.id), topicFor(urgentTag(u.id))))) continue;
          db.prepare('INSERT INTO push_shown (endpoint, tag, shown_at) VALUES (?, ?, ?) ON CONFLICT(endpoint, tag) DO UPDATE SET shown_at = excluded.shown_at').run(s.endpoint, urgentTag(u.id), Date.now());
          log.log(`push delivered: ${urgentTag(u.id)} -> ${s.device || new URL(s.endpoint).host}`);
          ok++;
        }
      }
      ok += await pushNative(body, mine);
      // Telegram: the request's person, when they have it and push isn't reaching them (or always).
      const whose = t?.owner_id ?? null;
      const prefs = readPrefs(db, idOf(whose));
      const base = chatOf(whose, prefs);
      const chat = base === false ? false : !ok || prefs.telegram.when === 'always' || !pushWorksFor(idOf(whose)) ? base : false;
      const to = emailFor(whose, prefs, { pushed: ok });
      if (to) {
        const p = urgentPayload(u);
        await email(to, { subject: `Urgent: ${p.title}`, heading: p.title, line: p.body, url: p.url, label: 'Answer it' }, urgentTag(u.id));
      }
      if (chat !== false) {
        const p = urgentPayload(u);
        if (await telegram.send(`${p.title}\n${p.body}\n${baseOf()}${p.url}`, chat)) log.log(`telegram alert sent: ${urgentTag(u.id)}`);
        return 'telegram';
      }
      return to ? 'email' : 'push';
    },
    sweep,
    sweepSoon,
    quietTick,
    async alert(task) {
      // A test task an automated check drives never reaches the owner's devices.
      if (isHidden(task)) {
        log.log(`test task ${task.ref}: no alert`);
        return 'test';
      }
      // To the task's owner, as they chose in My settings.
      const id = idOf(ownerIdOf(db, task));
      const prefs = readPrefs(db, id);
      const kind = task.status === 'review' ? 'review' : task.status === 'needs_you' ? 'needs' : null;
      if (kind && !prefs.alerts[kind]) {
        log.log(`${task.ref}: no alert (its owner turned ${kind === 'review' ? 'review' : 'Needs you'} alerts off)`);
        return 'off';
      }
      // Quiet hours: their phones are not buzzed (nor Telegram, which buzzes the phone too);
      // their other devices get it as usual, and the phone is told when their hours start.
      if (quietFor(id)) {
        setHeld(db, [...heldRefs(db, id), task.ref], id);
        const n = await pushAll(task, (s) => !isPhone(s.device), [id]);
        log.log(`quiet hours: ${task.ref} held from phones${n ? `, sent to ${n} other device${n > 1 ? 's' : ''}` : ''}`);
        return 'held';
      }
      const to = emailFor(id, prefs);
      if (to) await email(to, taskMail(task), `${task.ref} -> person ${id ?? 'owner'}`);
      const chat = telegramFor(id, prefs);
      if (chat === false) {
        await pushAll(task, () => true, [id]);
        return to ? 'email' : 'push';
      }
      if (await telegram.send(alertText(task, baseOf()), chat)) log.log(`telegram alert sent: ${task.ref}`);
      await pushAll(task, () => true, [id]);
      return 'telegram';
    },
    // A project sent for review (one alert, like a task ready for review) to the account owner: by
    // Telegram when they use it, otherwise as an app notification.
    async projectAlert(p) {
      const prefs = readPrefs(db, idOf(null));
      const text = `Project ready for your review: ${p.name}\n${p.result || ''}\n${baseOf()}/projects/${p.slug}`.replace(/\n{2,}/g, '\n');
      if (!prefs.alerts.review) return 'off';
      const to = quietFor(null) ? false : emailFor(null, prefs);
      if (to) await email(to, { subject: `Project ready for your review: ${p.name}`, heading: `${p.name} is ready for your review`, line: plainText(p.result || ''), url: `/projects/${p.slug}`, label: 'Review it' }, `project ${p.slug}`);
      const chat = chatOf(null, prefs);
      if (chat !== false && !quietFor(null)) {
        if (await telegram.send(text, chat)) return 'telegram';
      }
      if (!pushOn()) return 'none';
      const tag = `msg-project-${p.slug}-${Date.now().toString(36)}`;
      const body = JSON.stringify({ title: `Project ready for your review: ${p.name}`, body: plainText(p.result || '').slice(0, 180), url: `/projects/${p.slug}`, tag, actions: [], open: openTagsNow() });
      const quiet = quietFor(null);
      return (await pushBody(body, tag, (s) => ownersDevice(s) && !(quiet && isPhone(s.device)))) ? 'push' : 'none';
    },
    // A test alert someone asked for from My settings: through exactly what their real alerts use.
    async testAlert(userId) {
      const id = idOf(userId);
      const prefs = readPrefs(db, id);
      const out = { push: 0, tried: 0, telegram: null, email: null };
      if (pushOn()) {
        const body = JSON.stringify({ title: 'Test alert', body: 'Your alerts from TechTeamUp reach this device.', url: '/settings', tag: `msg-test-${Date.now().toString(36)}`, actions: [], open: openTagsNow() });
        const mine = deviceOf(id);
        // How many it should reach, so the page can say when one was missed.
        out.tried = [...(enabled ? db.prepare('SELECT * FROM push_subs').all() : []), ...(nativeOn() ? nativeDevices(db) : [])].filter(mine).length;
        out.push = await pushBody(body, JSON.parse(body).tag, mine);
      }
      const chat = chatOf(id, prefs);
      if (chat !== false && prefs.telegram.chat) out.telegram = await telegram.send('TechTeamUp test alert: your alerts reach Telegram.', chat);
      if (mailOn() && prefs.email.when !== 'off' && emailOf(id)) out.email = await email(emailOf(id), { subject: 'TechTeamUp test alert', heading: 'Your alerts reach your email', line: 'This is the test you asked for from My settings.', url: '/settings', label: 'Open My settings' }, `test -> person ${id ?? 'owner'}`);
      return out;
    },
    // Is Telegram there to use (connected)? Email?
    telegramOn,
    mailOn,
  };
}

import { Readable } from 'node:stream';
import { getTask } from './db.js';
import { workerOf } from './people.js';
import { withImages } from './tasks.js';

// The Feedback tab on every page (the house in-app feedback, the same jobs as a hosted feedback widget): the owner says what is
// wrong or what would help, with a screenshot of exactly the page they were on, and it becomes a task about this
// app that starts at once with the picture attached. This app is the team's inbox, so the task is the ticket:
// questions, answers and the fix happen in its thread like any other task.
// FEEDBACK_BRAND (and optional FEEDBACK_PROJECT) in the env file say where the task is filed; unset = no tab.

export const APP_FEEDBACK_SCHEMA = `
CREATE TABLE IF NOT EXISTS app_feedback (
  client_id TEXT PRIMARY KEY,   -- made on the device: a retried send never files a second task
  task_ref TEXT NOT NULL,
  created_at INTEGER NOT NULL
);`;

const KINDS = { problem: 'Problem', idea: 'Idea', question: 'Question' };
const UUID = /^[0-9a-f-]{36}$/i;
const HOUR = 60 * 60_000;

export class FeedbackError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// A data URL from the tab: png/jpeg/webp only, 3 MB at most, and the bytes must really be that image.
export function decodeImage(dataUrl) {
  const m = /^data:(image\/(png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(String(dataUrl));
  if (!m) throw new FeedbackError(422, 'Attach a PNG, JPG or WebP image.');
  const buf = Buffer.from(m[3], 'base64');
  if (buf.length > 3 * 1024 * 1024) throw new FeedbackError(422, 'That image is over 3 MB.');
  const magic = buf.subarray(0, 4).toString('hex');
  if (!(magic.startsWith('89504e47') || magic.startsWith('ffd8ff') || buf.subarray(8, 12).toString() === 'WEBP')) throw new FeedbackError(422, "That file isn't an image.");
  return { buf, mime: m[1], ext: m[2] === 'jpeg' ? 'jpg' : m[2] };
}

export function createAppFeedback({ db, tasks, files = null, baseUrl, brand, project = '', appName = 'TechTeamUp', now = Date.now, log = console }) {
  const baseOf = typeof baseUrl === 'function' ? baseUrl : () => baseUrl; // live: the setup can change it
  db.exec(APP_FEEDBACK_SCHEMA);
  // Who sent it. Older rows never said: they are the one person's where nobody else has ever been
  // added (people.js keeps the last number given), and otherwise nobody's.
  if (!db.prepare('PRAGMA table_info(app_feedback)').all().some((c) => c.name === 'user_id')) {
    db.exec('ALTER TABLE app_feedback ADD COLUMN user_id INTEGER');
    const people = db.prepare('SELECT id FROM users').all();
    if (people.length === 1 && !db.prepare("SELECT 1 FROM meta WHERE key = 'last_person_id'").get()) db.prepare('UPDATE app_feedback SET user_id = ?').run(people[0].id);
  }
  const enabled = !!brand;

  async function submit(b = {}, { userAgent = '', userId = null } = {}) {
    if (!enabled) throw new FeedbackError(404, 'Feedback is not set up.');
    const kind = KINDS[b.kind] ? String(b.kind) : 'problem';
    const message = String(b.message || '').trim();
    if (message.length < 3) throw new FeedbackError(422, 'Tell us a little more first.');
    if (message.length > 5000) throw new FeedbackError(422, "That's very long. Keep it under 5,000 characters.");
    const cid = UUID.test(String(b.client_id || '')) ? String(b.client_id).toLowerCase() : null;
    const thanks = (ref) => ({ ok: true, ref, url: `${baseOf()}/t/${ref}`, message: `Thanks, sent. It's in your tasks as ${ref}.` });
    const dup = cid && db.prepare('SELECT task_ref FROM app_feedback WHERE client_id = ?').get(cid);
    if (dup) return thanks(dup.task_ref);
    const recent = db.prepare('SELECT count(*) n FROM app_feedback WHERE created_at > ?').get(now() - HOUR).n;
    if (recent >= 20) throw new FeedbackError(429, "That's a lot of feedback in an hour. Add to an open task instead.");
    const img = b.image ? decodeImage(b.image) : null;
    const page = String(b.page || '').slice(0, 500);
    const viewport = String(b.viewport || '').slice(0, 40);
    const shot = img ? (b.auto_screenshot ? 'attached (the page as they saw it when they pressed Feedback)' : 'attached (a picture they chose)') : 'none sent';
    const brief = [
      `Feedback sent from the Feedback tab in ${appName} (${KINDS[kind]}).`,
      `Page: ${page || '-'}. Screen: ${viewport || '-'}. Browser: ${String(userAgent).slice(0, 300) || '-'}.`,
      `Screenshot: ${shot}. Look at it first.`,
      '',
      'Their words:',
      message,
      '',
      `Treat it like a support ticket about ${appName} itself: reproduce it on the live app, fix it at the root, release it and check it on the page it was sent from. Ask in this task if anything is unclear rather than guess. Then send this task for review with what changed and the evidence.`,
    ].join('\n');
    const title = `${appName} feedback: ${message.split('\n')[0].replace(/\s+/g, ' ').slice(0, 80)}`;
    let file = null;
    if (img && files) file = await files.saveUpload({ name: `feedback-screenshot-${new Date(now()).toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${img.ext}`, mime: img.mime, stream: Readable.from([img.buf]), taskId: null });
    // with a picture the task is started here, with the picture in its first message (as the Ask box does)
    const t = await tasks.create({ brand, project, tags: ['App build'], title, brief, request: message, start: !file });
    db.prepare('INSERT OR IGNORE INTO app_feedback (client_id, task_ref, created_at, user_id) VALUES (?, ?, ?, ?)').run(cid || `server-${t.ref}`, t.ref, now(), userId);
    if (file) {
      const taskId = getTask(db, t.ref).id;
      files.claim([file.id], taskId, 'request');
      if (workerOf(db, getTask(db, t.ref)).type !== 'agent') return thanks(t.ref); // the workspace gives new tasks to a person
      // Written down first, so a restart while it waits for a run slot still starts it (with the brief).
      db.prepare('UPDATE tasks SET start_pending = 1 WHERE id = ?').run(taskId);
      const att = await files.attachments([file.id], baseOf());
      tasks.serial(taskId, async () => {
        const task = getTask(db, t.ref);
        if (!task.start_pending || tasks.activeRun(taskId)) return;
        await tasks.startRun(task, 'start', withImages([task.brief, att?.text].filter(Boolean).join('\n\n'), att?.images));
      }).catch((e) => log.error(`feedback ${t.ref}: first run did not start: ${e.message}`));
    }
    return thanks(t.ref);
  }

  // The tasks made from what this person sent, for /feedback. A deleted one is left out.
  const sent = (userId) =>
    db
      .prepare('SELECT t.ref, t.title, t.status, f.created_at AS at FROM app_feedback f JOIN tasks t ON t.ref = f.task_ref WHERE f.user_id IS ? AND t.deleted_at IS NULL ORDER BY f.created_at DESC')
      .all(userId)
      .map((t) => ({ ...t, title: t.title.startsWith(`${appName} feedback: `) ? t.title.slice(appName.length + 11) : t.title }));

  return { enabled, submit, sent };
}

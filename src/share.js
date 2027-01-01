// Share to TechTeamUp: the app is in the phone's share menu (the manifest's share_target).
// Android hands the app text, a link and files (a WhatsApp message, a screenshot, a receipt or a PDF
// from Gmail or Files); the owner picks a task, or a new ask, and taps Send. What is sent then is
// exactly what the task's message box (or the Ask box) sends. The service worker takes a share in
// and keeps it on the device until it has gone (public/sw.js, public/shareout.js, public/share.js).
import { STATUS_LABELS } from './db.js';
import { scopeFor, waitsFor } from './people.js';
import { viewer } from './viewer.js';
import { workspaceIcon } from './workspaces.js';

// What the share menu may hand over. Android only lists the app for files every one of which is
// accepted here, so the list covers what the owner actually shares: pictures, screen recordings and
// videos, voice notes and audio, PDFs, and the office files and text files mail and Files carry.
export const SHARE_ACCEPT = [
  'image/*',
  'video/*',
  'audio/*',
  'application/pdf',
  'text/*',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.pdf',
  '.jpg',
  '.jpeg',
  '.png',
  '.heic',
  '.webp',
  '.mp3',
  '.m4a',
  '.ogg',
  '.opus',
  '.mp4',
  '.csv',
  '.txt',
  '.docx',
  '.xlsx',
];

export const SHARE_TARGET = {
  action: '/share',
  method: 'POST',
  enctype: 'multipart/form-data',
  params: { title: 'title', text: 'text', url: 'url', files: [{ name: 'files', accept: SHARE_ACCEPT }] },
};

// Everything a share may carry, at most (the message box's own limit per file).
export const SHARE_MAX_BYTES = 200 * 1024 * 1024;

// The tasks a share can go to: the most recently active first, or, with words, those whose title or
// ref has them. One walk of tasks_updated from the newest (no scan of every task); chats and routine
// runs are not offered (a run is the routine's record, not somewhere the owner sends things).
export function shareTasks(db, q = '', { limit = q ? 40 : 150 } = {}) {
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
  const like = (w) => `%${w.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
  const match = words.map(() => "(t.title LIKE ? ESCAPE '\\' OR t.ref LIKE ? ESCAPE '\\')").join(' AND ');
  const sc = scopeFor(db, viewer());
  const rows = db
    .prepare(`SELECT t.ref, t.title, t.status, t.owner_id, b.key AS brand FROM tasks t INDEXED BY tasks_updated JOIN brands b ON b.id = t.brand_id
      WHERE t.status != 'chat' AND t.run_key IS NULL${match ? ` AND ${match}` : ''}${sc ? ` AND ${sc.sql}` : ''} ORDER BY t.updated_at DESC LIMIT ?`)
    .all(...words.flatMap((w) => [like(w), like(w)]), ...(sc?.args || []), limit);
  const icons = {};
  for (const r of rows) icons[r.brand] ??= workspaceIcon(r.brand);
  return { tasks: rows.map((r) => ({ ref: r.ref, title: r.title, status: r.status, label: waitsFor(db, r) ? `Waiting for ${waitsFor(db, r)}` : STATUS_LABELS[r.status] || r.status, brand: r.brand })), icons };
}

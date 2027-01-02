import { spawn } from './spawner.js'; // never from the app itself
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { cutByStop, runSsh } from './bridge.js';
import { dropFile } from './drop.js';
import { allOwners, teamsOn } from './teams.js';
import { folderRefs, isFolderOf } from './refs.js';
import { knowsOn } from './knows.js';

// Files in tasks: detected in what the assistant wrote and what its tools returned,
// fetched lazily from where the assistant runs (over SSH, or the local disk), cached
// with thumbnails. Only an index lives in the database.

const KINDS = {
  image: ['png', 'jpg', 'jpeg', 'gif', 'webp'],
  video: ['mp4', 'mov', 'webm', 'm4v'],
  audio: ['mp3', 'm4a', 'wav', 'ogg', 'oga'],
  pdf: ['pdf'],
  doc: ['doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'zip', 'odt', 'ods', 'odp', 'key', 'numbers', 'pages'],
};
const EXT_KIND = Object.fromEntries(Object.entries(KINDS).flatMap(([k, list]) => list.map((e) => [e, k])));
const MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/mp4',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  pdf: 'application/pdf', csv: 'text/csv', zip: 'application/zip',
  doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const extOf = (p) => (String(p).match(/\.([a-z0-9]+)(?:$|[?#])/i)?.[1] || '').toLowerCase();
// A recording's mime decides over its name: a browser's voice note is audio in a .webm file.
export const kindOf = (name, mime = '') => (mime.startsWith('audio/') ? 'audio' : null) || EXT_KIND[extOf(name)] || (mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : mime.startsWith('audio/') ? 'audio' : mime === 'application/pdf' ? 'pdf' : 'doc');
export const mimeOf = (name) => MIME[extOf(name)] || 'application/octet-stream';

// A file the page can't show, by what its check found: refused by the host, not there, over the
// size limit, or empty (zero bytes: named like a picture but nothing in it). It stays as
// the words that name it.
export const UNAVAILABLE = ['denied', 'missing', 'toolarge', 'empty'];
export const unavailable = (status) => UNAVAILABLE.includes(status);
// What the image library or ffmpeg says when the file simply isn't a picture or video it can read
// (truncated, empty, another format under a picture's name): the file's problem, not the app's.
const UNREADABLE = /unsupported image format|premature end|corrupt|truncated|not a (?:jpeg|png|gif|webp)|bad (?:seek|header|huffman)|invalid (?:data|marker)|vips(?:jpeg|png|gif|webp|_?foreign)/i;

const EXTS = Object.keys(EXT_KIND).join('|');
// The most pages of a PDF the app's viewer shows; the rest are a tap away in the PDF itself.
// Stills from a video, for an agent that reads pictures and not film: one about every STILL_S seconds, spread out further
// in a long one.
const STILL_S = 5;
export const STILLS = 40;
// sharp (thumbnails, PDF pages, attached images), loaded once and shared. main() awaits it before the
// server listens: its CommonJS load reads dozens of files synchronously, and done by the first image job
// after a release (a cold disk cache) it held the app's thread over a second, recorded as a freeze.
let sharpLoad = null;
export const loadSharp = () => (sharpLoad ||= import('sharp').then((m) => m.default));

export const PDF_PAGES = 40;
// What an agent's box may hand back (server.js /api/agent/files): one file, and all of a task's together.
export const AGENT_FILE_MAX = 50 * 1024 * 1024;
export const AGENT_TASK_MAX = 1024 ** 3;
// Calls a minute: an agent's own, and wrong keys from one address before nothing more is looked up for it.
export const BOX_CALLS_MAX = 300;
export const BOX_WRONG_MAX = 20;
const TEXTS = ['txt', 'md', 'json', 'tsv', 'xml', 'py'];
export const handsOver = (name) => !!EXT_KIND[extOf(name)] || TEXTS.includes(extOf(name));
// Absolute paths to media/document files in running text (MEDIA:/path lines included). No spaces.
const PATH_RE = new RegExp(`(?:^|[\\s"'\`(=:,\\[])(\\/(?:[\\w.@+~-]+\\/)*[\\w.@+~-]+\\.(?:${EXTS}))(?=$|[\\s"'\`)\\],;:!?]|\\.(?:\\s|$))`, 'gim');
// A path on the agent's host the app may ask for: absolute, no '..', and only the characters real
// file names use (letters and digits in any language, space and . _ @ + ~ / - ( ) , : = %). Never
// ; | $ ` & < > quotes, backslashes or control characters, so a path can't change a remote command,
// even on a host whose ssh key has no forced command. Text naming anything else shows as words.
const HOST_PATH_CHARS = /^\/[\p{L}\p{M}\p{N}._@+~/ (),:=%-]*$/u;
export const safeHostPath = (p) => typeof p === 'string' && p.length <= 1024 && HOST_PATH_CHARS.test(p) && !p.split('/').includes('..');
// A path that is a whole line (or follows MEDIA:) is taken whole, spaces included.
const LINE_PATH_RE = new RegExp(`^[ \\t>*-]*(?:MEDIA:[ \\t]*)?[\`"']?(\\/[^\\n\`"']*\\.(?:${EXTS}))[\`"']?[ \\t]*$`, 'gim');
// A backslash never belongs to a link: output printed JSON-escaped puts "\n" straight after one
// ("…/view\nSaved"), which made three links of one Drive file.
const URL_RE = /(?:\[([^\]\n]{1,120})\]\()?(https?:\/\/[^\s<>"')\]\\]+[^\s<>"')\].,;:!?\\])\)?/g;

// The kind of file each Google link is, and what it is called when its own name can't be read.
export const GOOGLE_GENERIC = { gdoc: 'Google Doc', gsheet: 'Google Sheet', gslides: 'Google Slides', gform: 'Google Form', gdrive: 'Google Drive file' };
// Words that only say a link is a file ("Doc:", "Here -"), never which one.
const GENERIC_LABEL = /^(?:(?:the|a|an|this|that|my|our|your|new|see|open|link|links|here|doc|docs|document|sheet|sheets|spreadsheet|slides|deck|form|drive|folder|file|google|url|view|edit|preview|it|is|at|in|on|to)\b[\s:.-]*)+$/i;

// A short label written just before a link on its line ("Spec Doc: <link>", "- Branding guide -
// <link>"), used as its name when the file's own name can't be read. Only a label set
// off by a colon or dash counts; running words before a link ("the spec is here") are not a name.
export function labelBefore(text, index) {
  // Only the few words before the link on its own line are read: a label is short, and reading
  // back further made long texts slow (each link read everything before it).
  // The window is cut first and the line start found inside it, so a very long line costs the
  // same as a short one; text not ending in a colon or dash has no label and is left at once.
  const t = String(text || '');
  const win = t.slice(Math.max(0, index - 120), index);
  if (!/[:\u2013\u2014-]\s*$/.test(win)) return '';
  const line = win.slice(win.lastIndexOf('\n') + 1);
  const m = line.match(/([^.;!?()[\]]{2,80}?)\s*[:\u2013\u2014-]\s*$/);
  if (!m) return '';
  const label = m[1].replace(/^[\s>*#-]*(?:\d+[.)]\s*)?/, '').replace(/\*\*|__|`/g, '').replace(/^.*[,:]\s+/, '').replace(/^.*\S{15,}\/\S*\s+/, '').trim();
  if (label.length < 2 || label.split(/\s+/).length > 6 || !/[a-z]/i.test(label) || GENERIC_LABEL.test(label) || /https?:/.test(label)) return '';
  return label;
}

// One link: what it is and how to show it. A Google file carries its id (fileId) so its real name
// can show on its chip; `title` is the words written for it (the link text, else a label
// just before it), else what kind of file it is; `given` says whether words were written for it.
export function classifyUrl(url, title = '', label = '') {
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\./, '');
  // An address written shortened ("https://c.ststat.net/...jpg", "…/photo.jpg") is words about a
  // file, not a link to one: shown as a picture it was a broken image on the card.
  if (/\.{3}|…|%E2%80%A6/i.test(url)) return null;
  const given = String(title || label || '').trim();
  const g = url.match(/docs\.google\.com\/(?:a\/[^/]+\/)?(document|spreadsheets|presentation|forms)\/(?:u\/\d+\/)?d\/(e\/)?([\w-]+)/);
  if (g) {
    const kind = { document: 'gdoc', spreadsheets: 'gsheet', presentation: 'gslides', forms: 'gform' }[g[1]];
    // A published copy (/d/e/<id>) has an id the Drive API doesn't know.
    return { type: 'link', kind, url, fileId: g[2] ? null : g[3], title: given || GOOGLE_GENERIC[kind], given: !!given };
  }
  if (host === 'drive.google.com') {
    const id = (u.pathname.match(/\/(?:file\/d|folders)\/([\w-]+)/) || [])[1] || (/^\/(?:open|uc)$/.test(u.pathname) ? u.searchParams.get('id') : null);
    if (id || /^\/(?:file\/d|open|drive\/)/.test(u.pathname)) return { type: 'link', kind: 'gdrive', url, fileId: id && /^[\w-]{10,}$/.test(id) ? id : null, title: given || GOOGLE_GENERIC.gdrive, given: !!given };
  }
  const yt = host === 'youtu.be' ? u.pathname.slice(1) : /youtube\.com$/.test(host) ? u.searchParams.get('v') || (u.pathname.match(/\/(?:shorts|embed)\/([\w-]+)/) || [])[1] : null;
  if (yt) return { type: 'link', kind: 'youtube', url, id: yt, title: given || 'YouTube video', given: !!given };
  const ext = extOf(u.pathname);
  const k = EXT_KIND[ext];
  if (k === 'image' || k === 'video' || k === 'pdf') {
    let file = u.pathname.split('/').pop();
    try {
      file = decodeURIComponent(file);
    } catch {
      /* a malformed escape stays as written */
    }
    return { type: 'link', kind: k === 'pdf' ? 'pdflink' : k === 'image' ? 'imglink' : 'vidlink', url, title: String(title || '').trim() || file || host, given: !!title };
  }
  return null;
}

// A file in the task's own folder, named after its ref (~/.hermes/tmp/sys12/, sc-4/): a listing
// of it is the task looking at its own work, so what it lists still shows.
export function ownFolder(p, ref) {
  return String(p || '').split('/').slice(0, -1).some((d) => isFolderOf(d, ref));
}

// Another task's scratch folder (~/.hermes/tmp/<ref>/, named after an existing task that isn't this
// one): a file there is that task's work, so a tool's output naming it from another task doesn't make
// it this task's (an audit run on one task printed another task's report page renders and took
// them). Returns that task's id, or null. Only folders straight under a tmp folder, as refsIn().
export function otherFolderTask(db, p, ref) {
  const own = String(ref || '').toUpperCase();
  for (const m of String(p || '').matchAll(/\/tmp\/([A-Za-z0-9][\w.-]{0,40})(?=\/)/g)) {
    for (const other of folderRefs(m[1])) {
      if (other === own) return null;
      const t = db.prepare('SELECT id FROM tasks WHERE ref = ? COLLATE NOCASE').get(other);
      if (t) return t.id;
    }
  }
  return null;
}

// One key per file however it was written: an upload by id, a host path, a Google file by its id
// (the same Drive PDF linked as /view and /view?usp=drivesdk is one file), any other link by URL.
export function fileKey(f) {
  if (!f) return '';
  if (f.type === 'upload') return `u:${f.id}`;
  if (f.type === 'path') return `p:${f.path}`;
  if (f.fileId) return `g:${f.fileId}`;
  return `l:${f.url}`;
}

// Every file reference in a piece of text, in order, without repeats.
export function extractFiles(text, { appBase = '' } = {}) {
  const s = String(text || '');
  if (!s) return [];
  const out = [];
  const seen = new Set();
  const add = (f, key) => {
    if (!seen.has(key)) {
      seen.add(key);
      out.push(f);
    }
  };
  for (const m of s.matchAll(URL_RE)) {
    const url = m[2];
    const own = url.match(/\/files\/([a-z0-9]{12,32})(?:$|[/?#])/i);
    if (own && (!appBase || url.startsWith(appBase) || url.startsWith('/'))) {
      add({ type: 'upload', id: own[1] }, `u:${own[1]}`);
      continue;
    }
    const c = classifyUrl(url, m[1], m[1] ? '' : labelBefore(s, m.index));
    if (c) add(c, `l:${url}`);
  }
  // The app's own upload links written as a bare path ("/files/<id>").
  for (const m of s.matchAll(/(?:^|[\s(:])\/files\/([a-z0-9]{12,32})(?=$|[\s),.])/gi)) add({ type: 'upload', id: m[1] }, `u:${m[1]}`);
  const paths = [...s.matchAll(LINE_PATH_RE), ...s.matchAll(PATH_RE)].sort((a, b) => a.index - b.index);
  for (const m of paths) {
    const p = m[1];
    // Dotfiles (by name), system paths and the app's own paths are never shown. What may be
    // served is decided by the file source (the agent host's forced command or FILES_ROOTS).
    if (/\/\.[^/]*$|^\/(?:proc|sys|dev)\/|^\/(?:static|fonts|files)\//.test(p) || !safeHostPath(p)) continue;
    add({ type: 'path', path: p }, `p:${p}`);
  }
  return out;
}

// Where in a piece of text each file is named, so the words can show a file chip there
// instead of a bare path or link: [{ start, end, ref }] in order, never overlapping. A path in
// `backticks`, or after MEDIA:, is taken with them, so no stray marks are left beside the chip.
export function fileSpans(text, { appBase = '' } = {}) {
  const s = String(text || '');
  if (!s) return [];
  const spans = [];
  const at = (start, end, ref) => {
    if (s[start - 1] === '`' && s[end] === '`') {
      start -= 1;
      end += 1;
    }
    // [title](/files/<id>): the whole link.
    const md = s[end] === ')' && s.slice(Math.max(0, start - 124), start).match(/\[[^\]\n]{1,120}\]\($/);
    if (md) {
      start -= md[0].length;
      end += 1;
    }
    const media = s.slice(Math.max(0, start - 12), start).match(/MEDIA:[ \t]*$/);
    if (media) start -= media[0].length;
    spans.push({ start, end, ref });
  };
  for (const m of s.matchAll(URL_RE)) {
    const own = m[2].match(/\/files\/([a-z0-9]{12,32})(?:$|[/?#])/i);
    // [title](url) is taken whole; a bare URL's trailing ")" is not part of it.
    const whole = m[1] ? m[0] : m[2];
    const from = m.index + m[0].indexOf(whole);
    if (own && (!appBase || m[2].startsWith(appBase) || m[2].startsWith('/'))) at(from, from + whole.length, { type: 'upload', id: own[1] });
    else if (!own) {
      // A Google Doc, Sheet, Drive file, video or PDF link (classifyUrl): a chip too.
      const c = classifyUrl(m[2], m[1], m[1] ? '' : labelBefore(s, from));
      if (c) at(from, from + whole.length, c);
    }
  }
  for (const m of s.matchAll(/(?:^|[\s(:])(\/files\/([a-z0-9]{12,32}))(?=$|[\s),.])/gi)) at(m.index + m[0].indexOf(m[1]), m.index + m[0].indexOf(m[1]) + m[1].length, { type: 'upload', id: m[2] });
  for (const m of [...s.matchAll(LINE_PATH_RE), ...s.matchAll(PATH_RE)]) {
    const p = m[1];
    if (/\/\.[^/]*$|^\/(?:proc|sys|dev)\/|^\/(?:static|fonts|files)\//.test(p) || !safeHostPath(p)) continue;
    const start = m.index + m[0].indexOf(p);
    at(start, start + p.length, { type: 'path', path: p });
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const sp of spans) if (!out.length || sp.start >= out.at(-1).end) out.push(sp);
  return out;
}

// Hermes notes each picture that came with a message as "[Image attached at: <its copy>]" (or
// "[Image attached: <url>]"). The picture shows as a preview; the note is not the owner's words.
const IMAGE_HINT_RE = /\[Image attached(?: at)?: ([^\n\]]+)\]/g;

// The files an owner's message carries. Hermes' own copy of a picture the app uploaded is the
// same picture again, so it is left out when the message has the upload (a pasted
// screenshot showed twice); with no upload (a picture from another chat), its copy is the picture.
// How a voice note still being typed up is told to the assistant (swapped for the words once they are ready).
export const VOICE_PENDING = 'Voice note: still being typed up.';

export function ownerFiles(text, opts = {}) {
  const s = String(text || '');
  const list = extractFiles(s, opts);
  if (!list.some((f) => f.type === 'upload')) return list;
  const hinted = new Set([...s.matchAll(IMAGE_HINT_RE)].map((m) => m[1].trim()));
  return list.filter((f) => !(hinted.has(f.path) || hinted.has(f.url)));
}

// Removes the attachment lines the app adds to the owner's message (shown as previews instead),
// and Hermes' notes of the pictures that came with it.
export const stripAttachmentLines = (text) =>
  String(text || '')
    .replace(/\n*<memory-context>[\s\S]*$/, '')
    .replace(/\n*\[Image attached(?: at)?: [^\n\]]+\]/g, '')
    .replace(/\n*\[Attached files\][\s\S]*?(?=\n\n[^-\s]|$)/, '')
    .replace(/\n*\[screenshot\]/g, '')
    .trim();

// ---- Where files come from -------------------------------------------------------

// code -1: it never ran to an end of its own (it couldn't start, or the app's own stop cut it off), so
// the file is not judged by it.
const runCmd = (cmd, args, { out } = {}) =>
  new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ['ignore', out ? 'pipe' : 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    if (out) p.stdout.pipe(out);
    else p.stdout.on('data', (d) => (stdout += d));
    p.stderr.on('data', (d) => (stderr += d));
    p.on('close', async (code, signal) => resolve({ code: code !== 0 && (await cutByStop({ code, signal, stderr })) ? -1 : code, stdout, stderr }));
    p.on('error', (e) => resolve({ code: -1, stdout: '', stderr: e.message }));
  });

// SSH: a forced command on the agent's host (scripts/files-forced-command.py, or your own) answers
// `stat64 <base64 path>` with "<bytes> <mime>" and `get64 <base64 path>` with the bytes; it refuses
// anything outside its allowed roots. The path travels as one base64 word, and only a path that
// passes safeHostPath is ever sent. A host script that predates stat64 answers it as usage (2): the
// fetcher then uses the older `stat <path>` / `get <path>` for that host. Calls go through
// the shared ssh runner (bridge.js): one connection for this key, and a page full of thumbnails
// can't open dozens of logins at once (sshd drops them). `max` keeps file fetches from
// taking every one of the host's ssh slots.
export function sshFetcher({ host, key, timeoutSec = 20, max = 4, spawnImpl = spawn, log = console }) {
  const base = ['-i', key, '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${timeoutSec}`, host];
  let active = 0;
  const waiting = [];
  const run = async (args, { out } = {}) => {
    if (active >= max) await new Promise((r) => waiting.push(r));
    active++;
    try {
      const { out: buf, end } = await runSsh(spawnImpl, args, { out });
      return { code: end.error ? -1 : end.code ?? -1, stdout: buf.toString('utf8'), stderr: end.stderr || '' };
    } finally {
      active--;
      waiting.shift()?.();
    }
  };
  let legacy = false;
  const b64 = (p) => Buffer.from(p, 'utf8').toString('base64');
  const words = (verb, p) => (legacy ? [verb, p] : [`${verb}64`, b64(p)]);
  // Asks in the current form; an older host script that answers usage switches this host over.
  const ask = async (verb, p, opts) => {
    let r = await run([...base, ...words(verb, p)], opts);
    if (!legacy && r.code === 2 && !opts?.out) {
      const old = await run([...base, verb, p], opts);
      if (old.code !== 2) {
        legacy = true;
        log.log?.(`files: the agent host's file script predates ${verb}64; using ${verb} <path>. Install scripts/files-forced-command.py there (https://techteamup.com/docs/install/#files).`);
        r = old;
      }
    }
    return r;
  };
  return {
    kind: 'ssh',
    async stat(p) {
      if (!safeHostPath(p)) return { error: 'denied', detail: 'not a path the app asks the host for' };
      const r = await ask('stat', p);
      // The host's file script must take everything after "stat " as the path; until it does, a
      // path with spaces is refused as usage. Treated as passing, so it shows once the script can.
      if (r.code === 2 && /\s/.test(p)) return { error: 'error', detail: 'path with spaces refused by the host script' };
      if (r.code !== 0) return { error: { 2: 'usage', 3: 'missing', 4: 'denied', 5: 'denied', 6: 'too large' }[r.code] || 'error', detail: r.stderr.trim().slice(0, 120) };
      const [size, mime] = r.stdout.trim().split(/\s+/);
      return { size: Number(size), mime };
    },
    async get(p, dest) {
      if (!safeHostPath(p)) return false;
      const tmp = `${dest}.part`;
      const out = fs.createWriteStream(tmp);
      const r = await run([...base, ...words('get', p)], { out });
      await new Promise((res) => out.close(res));
      if (r.code !== 0) {
        await dropFile(tmp);
        return false;
      }
      await fs.promises.rename(tmp, dest);
      return true;
    },
  };
}

// Local disk, for when the app runs on the same host as the agent: only under the given
// roots, only media/document types, never dotfiles. The path as written and the file it really is
// (every link followed: fs.realpathSync, and for the copy the file actually opened) must both pass,
// so a link inside a root can't lead outside it. The copy is read from the one opened descriptor,
// so the path can't be swapped between the check and the read.
export function localFetcher({ roots }) {
  const allowed = roots.map((r) => path.resolve(r) + path.sep);
  const realRoots = () =>
    roots
      .map((r) => {
        try {
          return fs.realpathSync(path.resolve(r)) + path.sep;
        } catch {
          return null;
        }
      })
      .filter(Boolean);
  const shown = (abs) => !!EXT_KIND[extOf(abs)] && !/\/\./.test(abs);
  const ok = (p) => {
    const abs = path.resolve(p);
    return allowed.some((r) => abs.startsWith(r)) && shown(abs);
  };
  const inside = (real) => !!real && realRoots().some((r) => real.startsWith(r)) && shown(real);
  // The file an open descriptor really is (Linux names it under /proc), else null.
  const fdPath = (fd) => {
    try {
      return fs.readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      return null;
    }
  };
  return {
    kind: 'local',
    async stat(p) {
      if (!ok(p)) return { error: 'denied' };
      let real;
      try {
        real = fs.realpathSync(p);
      } catch {
        return { error: 'missing' };
      }
      if (!inside(real)) return { error: 'denied' };
      try {
        const st = fs.statSync(real);
        return st.isFile() ? { size: st.size, mime: mimeOf(p) } : { error: 'missing' };
      } catch {
        return { error: 'missing' };
      }
    },
    async get(p, dest) {
      if (!ok(p)) return false;
      let from;
      try {
        // Non-blocking: a pipe named like a picture can't hold the open.
        from = await fs.promises.open(p, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0));
      } catch {
        return false;
      }
      const tmp = `${dest}.part`;
      try {
        let real = fdPath(from.fd);
        if (real == null) {
          try {
            real = fs.realpathSync(p);
          } catch {
            return false;
          }
        }
        if (!inside(real) || !(await from.stat()).isFile()) return false;
        const out = await fs.promises.open(tmp, 'w', 0o600);
        try {
          const buf = Buffer.allocUnsafe(1 << 20);
          let n;
          while ((n = (await from.read(buf, 0, buf.length, null)).bytesRead) > 0) await out.writeFile(buf.subarray(0, n));
        } finally {
          await out.close();
        }
        await fs.promises.rename(tmp, dest);
        return true;
      } catch {
        await dropFile(tmp);
        return false;
      } finally {
        await from.close();
      }
    },
  };
}

// ---- The store ---------------------------------------------------------------------

// transcriber (src/transcribe.js): audio the owner uploads is typed up, and the words go to the
// assistant with the file.
// The upload space each person has: members 2 GB unless an admin changes it (Admin settings >
// General; 0 = no cap), admins (and installs with no logins) no cap.
export const DEFAULT_MEMBER_UPLOAD_GB = 2;
export function uploadCapBytes(db, user) {
  if (!user || user.role !== 'member') return Infinity;
  const gb = Number(db.prepare("SELECT value FROM meta WHERE key = 'upload_cap_member_gb'").get()?.value ?? DEFAULT_MEMBER_UPLOAD_GB);
  return Number.isFinite(gb) && gb > 0 ? Math.floor(gb * 1024 ** 3) : Infinity;
}

// The fetcher for the Agent's files connection's settings (connections.js), or null.
export function filesFetcherOf(cfg) {
  if (!cfg) return null;
  if (cfg.provider === 'ssh') return sshFetcher({ host: cfg.host, key: String(cfg.key || '').replace(/^~(?=\/|$)/, os.homedir()) });
  const roots = String(cfg.roots || '').split(/[\n:]/).map((r) => r.trim()).filter(Boolean);
  return roots.length ? localFetcher({ roots }) : null;
}

// Every file it writes, moves or deletes goes through Node's own threads, never the app's (test/disk-writes.test.js).
// fetcher: how files on the agent's side are reached (sshFetcher or localFetcher), or a function
// returning the current one (the Agent's files connection, which can change while the app runs).
export function createFiles({ db, dir, fetcher: given = null, transcriber = null, log = console }) {
  const fetcherNow = () => (typeof given === 'function' ? given() : given);
  for (const d of ['cache', 'uploads', 'thumbs', 'pages']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const newId = () => crypto.randomBytes(9).toString('base64url').replace(/[-_]/g, 'x').toLowerCase();

  const row = (id) => db.prepare('SELECT * FROM files WHERE id = ?').get(id) || null;

  // A stable id for a file on the agent's host (created on first sight).
  function forPath(p, taskId = null) {
    let r = db.prepare("SELECT * FROM files WHERE source = 'remote' AND path = ?").get(p);
    if (!r) {
      const id = newId();
      db.prepare("INSERT INTO files (id, source, path, name, mime, kind, status, task_id, created_at) VALUES (?, 'remote', ?, ?, ?, ?, 'unknown', ?, ?)")
        .run(id, p, path.basename(p), mimeOf(p), kindOf(p), taskId, Date.now());
      r = row(id);
    }
    return r;
  }

  // The row a path already has, or null (never makes one).
  const pathRow = (p) => db.prepare("SELECT * FROM files WHERE source = 'remote' AND path = ?").get(p) || null;

  // Bytes a person's uploads take up (sent or not).
  const uploadsUsed = (userId) => (userId == null ? 0 : db.prepare("SELECT COALESCE(SUM(size), 0) n FROM files WHERE source = 'upload' AND uploaded_by = ?").get(userId).n);

  // room: bytes the person has left (uploadCapBytes less what they use). Both limits are counted as
  // the file is read, so a body that is too big (with or without a Content-Length) is stopped there.
  // length: the size the request declared (Content-Length), when it gave one: over the limit or the
  // room left, the upload is refused before any of it is read (it read up to the limit first).
  async function saveUpload({ name, mime, stream, taskId, seconds = null, by = null, maxBytes = 200 * 1024 * 1024, room = Infinity, length = null }) {
    const full = () => Object.assign(new Error('Your upload space is full: remove files you no longer need, or ask an admin for more room.'), { status: 413 });
    const tooLarge = () => Object.assign(new Error(`File is too large (${Math.round(maxBytes / 1024 / 1024)} MB at most).`), { status: 413 });
    const declared = length == null || length === '' ? NaN : Number(length);
    if (room <= 0 || (Number.isFinite(declared) && declared > room)) throw full();
    if (Number.isFinite(declared) && declared > maxBytes) throw tooLarge();
    const id = newId();
    const clean = path.basename(String(name || 'file')).replace(/[^\w.@+ -]/g, '_').slice(0, 120) || 'file';
    const dest = path.join(dir, 'uploads', `${id}${path.extname(clean).toLowerCase()}`);
    let size = 0;
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(dest);
      stream.on('data', (c) => {
        size += c.length;
        if (size > maxBytes || size > room) {
          // Stop reading and writing; the caller answers 413 and closes the connection.
          stream.unpipe(out);
          stream.pause();
          // Answered once the file is closed, so the partial file removed below can't be made
          // again by an open still on its way.
          const err = size > maxBytes ? tooLarge() : full();
          out.once('close', () => reject(err));
          out.destroy();
        }
      });
      stream.on('error', reject);
      out.on('error', reject);
      out.on('finish', resolve);
      stream.pipe(out);
    }).catch(async (e) => {
      await dropFile(dest, log);
      throw e;
    });
    const type = mime && mime !== 'application/octet-stream' ? mime : mimeOf(clean);
    db.prepare("INSERT INTO files (id, source, path, name, mime, kind, size, status, cached, task_id, uploaded_by, created_at) VALUES (?, 'upload', ?, ?, ?, ?, ?, 'ok', ?, ?, ?, ?)")
      .run(id, dest, clean, type, kindOf(clean, type), size, dest, taskId, by ?? null, Date.now());
    // A recording's length as the browser timed it: shown at once, until the file itself is measured.
    const secs = Number(seconds);
    if (kindOf(clean, type) === 'audio' && Number.isFinite(secs) && secs > 0 && secs < 24 * 3600) db.prepare('UPDATE files SET duration = ? WHERE id = ?').run(secs, id);
    transcriber?.start(id);
    return row(id);
  }

  // Checks the file is there and allowed. Refusals are logged once and then remembered.
  async function check(f) {
    if (f.status !== 'unknown') return f;
    const fetcher = fetcherNow();
    if (!fetcher) {
      db.prepare("UPDATE files SET status = 'missing' WHERE id = ?").run(f.id);
      return row(f.id);
    }
    const st = await fetcher.stat(f.path);
    if (st.error === 'error') {
      log.log(`file check failed, will retry: ${f.path} ${st.detail || ''}`.trim());
      return f; // a passing failure (connection), not an answer: try again next time
    }
    if (st.error) {
      const status = st.error === 'denied' ? 'denied' : st.error === 'too large' ? 'toolarge' : 'missing';
      db.prepare('UPDATE files SET status = ? WHERE id = ?').run(status, f.id);
      log.log(`file not shown (${st.error}): ${f.path}`);
    } else if (st.size === 0 || st.mime === 'inode/x-empty') {
      db.prepare("UPDATE files SET status = 'empty', size = 0 WHERE id = ?").run(f.id);
      log.log(`file not shown (empty): ${f.path}`);
    } else {
      db.prepare("UPDATE files SET status = 'ok', size = ?, mime = COALESCE(?, mime) WHERE id = ?").run(st.size, st.mime || null, f.id);
    }
    return row(f.id);
  }

  // The local copy, fetched on first use.
  const fetching = new Map();
  async function local(f) {
    f = await check(f);
    if (f.status !== 'ok') return null;
    if (f.cached && fs.existsSync(f.cached)) return f.cached;
    if (fetching.has(f.id)) return fetching.get(f.id);
    const p = (async () => {
      const dest = path.join(dir, 'cache', `${crypto.createHash('sha1').update(`${f.path}:${f.size}`).digest('hex')}.${extOf(f.name) || 'bin'}`);
      if (!fs.existsSync(dest) && !(fetcherNow() && (await fetcherNow().get(f.path, dest)))) {
        db.prepare("UPDATE files SET status = 'unknown' WHERE id = ?").run(f.id); // checked again next time
        return null;
      }
      db.prepare('UPDATE files SET cached = ? WHERE id = ?').run(dest, f.id);
      return dest;
    })().finally(() => fetching.delete(f.id));
    fetching.set(f.id, p);
    return p;
  }

  // Thumbnails (images, video poster frames, first PDF page) and video duration.
  // A file that turns out not to be a picture/video/PDF the app can read is remembered (a marker
  // beside where its thumbnail would be, keyed to that version of the file) and not tried again on
  // every view until the file changes.
  // A thumbnail is made once (callers asking at the same moment share it) into a file of its own
  // and moved into place only when whole: written straight to its final name, a second request
  // arriving while it was written was sent half a picture, a broken image on the page.
  const thumbJobs = new Map();
  async function thumb(f) {
    const final = path.join(dir, 'thumbs', `${f.id}.webp`);
    if (fs.existsSync(final)) return final;
    if (thumbJobs.has(f.id)) return thumbJobs.get(f.id);
    const tmp = path.join(dir, 'thumbs', `.${f.id}-${crypto.randomBytes(4).toString('hex')}.webp`);
    const job = makeThumb(f, final, tmp)
      .then(async (made) => {
        if (!made) return null;
        await fs.promises.rename(tmp, final);
        return final;
      })
      .finally(() => {
        thumbJobs.delete(f.id);
        return dropFile(tmp, log);
      });
    thumbJobs.set(f.id, job);
    return job;
  }
  async function makeThumb(f, final, out) {
    if (!['image', 'video', 'pdf'].includes(f.kind)) return null;
    if (f.size === 0) return null;
    const failed = `${final}.unreadable`;
    const version = `${f.path}:${f.size}`;
    if ((await fs.promises.readFile(failed, 'utf8').catch(() => null)) === version) return null;
    const unreadable = async (why) => {
      await fs.promises.writeFile(failed, version);
      log.log(`thumbnail ${f.id}: not a ${f.kind} the app can read (${why}): ${f.path}`);
      return null;
    };
    const src = await local(f);
    if (!src) return null;
    const sharp = await loadSharp();
    try {
      if (f.kind === 'image') {
        await sharp(src, { animated: false }).rotate().resize(640, 640, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 78 }).toFile(out);
      } else if (f.kind === 'video') {
        const frame = `${out}.jpg`;
        const probe = await runCmd('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', src]);
        const dur = Number(probe.stdout.trim()) || null;
        if (dur) db.prepare('UPDATE files SET duration = ? WHERE id = ?').run(dur, f.id);
        const ff = await runCmd('ffmpeg', ['-y', '-v', 'error', '-ss', String(Math.min(1, (dur || 2) / 2)), '-i', src, '-frames:v', '1', frame]);
        // Cut off (code -1): what it wrote so far may be half a picture, which says nothing about the file.
        if (ff.code === -1) return await dropFile(frame, log), null;
        if (!fs.existsSync(frame)) return await unreadable(ff.stderr.trim().split('\n')[0]?.slice(0, 120) || 'no frame');
        await sharp(frame).resize(640, 640, { fit: 'inside' }).webp({ quality: 78 }).toFile(out);
        await dropFile(frame, log);
      } else {
        const base = `${out}-p`;
        const pp = await runCmd('pdftoppm', ['-png', '-f', '1', '-l', '1', '-scale-to', '640', '-singlefile', src, base]);
        if (pp.code === -1) return await dropFile(`${base}.png`, log), null;
        if (!fs.existsSync(`${base}.png`)) return await unreadable(pp.stderr.trim().split('\n')[0]?.slice(0, 120) || 'no page');
        await sharp(`${base}.png`).webp({ quality: 78 }).toFile(out);
        await dropFile(`${base}.png`, log);
      }
    } catch (e) {
      // Only a real fault (the image library or ffmpeg failing on a good file) is an app error.
      if (UNREADABLE.test(e.message)) return await unreadable(e.message);
      log.error(`thumbnail ${f.id}: ${e.message}`);
      return null;
    }
    return fs.existsSync(out) ? out : null;
  }

  // A PDF in the app's own viewer: its pages as images, so it opens over the task on a
  // phone and a computer alike (a phone's browser can't show a PDF inside a page, and a new tab
  // leaves the task). Pages are made on first view and kept; at most PDF_PAGES are shown.
  const pageCounts = new Map();
  async function pdfPages(f) {
    if (f.kind !== 'pdf') return 0;
    if (pageCounts.has(f.id)) return pageCounts.get(f.id);
    const src = await local(f);
    if (!src) return 0;
    const info = await runCmd('pdfinfo', [src]);
    const n = Number(info.stdout.match(/^Pages:\s+(\d+)/m)?.[1]) || 0;
    if (n) pageCounts.set(f.id, n);
    return n;
  }
  const pageJobs = new Map();
  async function pdfPage(f, n) {
    const pages = await pdfPages(f);
    if (!Number.isInteger(n) || n < 1 || n > Math.min(pages, PDF_PAGES)) return null;
    const out = path.join(dir, 'pages', `${f.id}-${n}.webp`);
    if (fs.existsSync(out)) return out;
    if (pageJobs.has(out)) return pageJobs.get(out);
    const job = (async () => {
      const base = `${out}-p`;
      const pp = await runCmd('pdftoppm', ['-png', '-f', String(n), '-l', String(n), '-scale-to', '1600', '-singlefile', await local(f), base]);
      if (pp.code === -1) return await dropFile(`${base}.png`, log), null; // cut off, perhaps half way through the page
      if (!fs.existsSync(`${base}.png`)) return null;
      const sharp = await loadSharp();
      // Whole or not at all (see thumb): another request may find the page file while it's written.
      const tmp = path.join(path.dirname(out), `.${path.basename(out, '.webp')}-${crypto.randomBytes(4).toString('hex')}.webp`);
      try {
        await sharp(`${base}.png`).webp({ quality: 82 }).toFile(tmp);
        await fs.promises.rename(tmp, out);
      } finally {
        await dropFile(tmp, log);
        await dropFile(`${base}.png`, log);
      }
      return out;
    })().catch((e) => {
      log.error(`pdf page ${f.id} ${n}: ${e.message}`);
      return null;
    }).finally(() => pageJobs.delete(out));
    pageJobs.set(out, job);
    return job;
  }

  // A video's stills, made on first view and kept beside the PDF pages (remove() clears both).
  const stillCount = (f) => (f?.kind === 'video' && f.duration > 0 ? Math.min(STILLS, Math.max(1, Math.ceil(f.duration / STILL_S))) : 0);
  const stillAt = (f, n) => ((n - 0.5) * f.duration) / stillCount(f);
  async function still(f, n) {
    if (f?.kind === 'video' && !f.duration) {
      await thumb(f).catch(() => null); // measures it
      f = row(f.id);
    }
    if (!Number.isInteger(n) || n < 1 || n > stillCount(f)) return null;
    const out = path.join(dir, 'pages', `${f.id}-s${n}.webp`);
    if (fs.existsSync(out)) return out;
    if (pageJobs.has(out)) return pageJobs.get(out);
    const job = (async () => {
      const src = await local(f);
      if (!src) return null;
      const tmp = path.join(path.dirname(out), `.${path.basename(out, '.webp')}-${crypto.randomBytes(4).toString('hex')}`);
      try {
        const ff = await runCmd('ffmpeg', ['-y', '-v', 'error', '-ss', stillAt(f, n).toFixed(2), '-i', src, '-frames:v', '1', `${tmp}.png`]);
        if (ff.code === -1 || !fs.existsSync(`${tmp}.png`)) return null;
        const sharp = await loadSharp();
        await sharp(`${tmp}.png`).resize(1920, 1920, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 82 }).toFile(`${tmp}.webp`);
        if (!row(f.id)) return null; // removed while it was being made
        await fs.promises.rename(`${tmp}.webp`, out);
        return out;
      } finally {
        await dropFile(`${tmp}.png`, log);
        await dropFile(`${tmp}.webp`, log);
      }
    })().catch((e) => {
      log.error(`still ${f.id} ${n}: ${e.message}`);
      return null;
    }).finally(() => pageJobs.delete(out));
    pageJobs.set(out, job);
    return job;
  }

  // A picture with nothing in it: all white, or wholly see-through (Word's spacer images,
  // ~WRD0002.jpg, are plain white 100x100 squares). On a card it looks like a picture that failed
  // to load, so the strip leaves it out. Read from its thumbnail, remembered beside it.
  async function blank(f) {
    if (f.kind !== 'image') return false;
    const t = await thumb(f).catch(() => null);
    if (!t) return false; // can't tell: a thumbnail that can't be made is dropped from the strip by its route
    const mark = `${t}.look`;
    const said = await fs.promises.readFile(mark, 'utf8').catch(() => ''); // '' = not looked at yet, or being written now
    if (said) return said === 'blank';
    const sharp = await loadSharp();
    const st = await sharp(t).stats().catch(() => null);
    if (!st) return false;
    const alpha = st.channels.length === 4 || st.channels.length === 2 ? st.channels.at(-1) : null;
    const colour = alpha ? st.channels.slice(0, -1) : st.channels;
    const empty = (alpha && alpha.max === 0) || colour.every((c) => c.stdev < 1.5 && c.mean > 247);
    await fs.promises.writeFile(mark, empty ? 'blank' : 'ok');
    return empty;
  }

  const worksLimited = (taskId) => {
    try {
      return !!db.prepare("SELECT 1 FROM tasks t JOIN agents a ON t.worker = 'agent:' || a.id WHERE t.id = ? AND a.limited = 1").get(taskId);
    } catch {
      return false; // a database from before agents could be limited
    }
  };
  // A task's newest images (up to 3), for the strip on its card. `list` is transcriptFiles().
  // Only images known to be there: one not checked yet is checked first, so a card never
  // carries an image that can't load (the page would hide it, then a refresh would bring it back).
  async function latestImages(list, taskId = null, ref = null) {
    const ids = [];
    for (const f of [...list].sort((a, b) => (b.ts || 0) - (a.ts || 0))) {
      // Printed by a call that only looked (a listing, a search, a query), unless it is in
      // the task's own folder. Checked before the path is recorded, so a listing never claims a file.
      if (f.looked && !(f.type === 'path' && ownFolder(f.path, ref))) continue;
      // Made by one of its helpers for another task.
      if (f.elsewhere) continue;
      // In another task's scratch folder (otherFolderTask): left out when only a tool named it, and
      // never recorded as this task's when the owner or the assistant did.
      const theirs = f.type === 'path' && !!ref && !ownFolder(f.path, ref) && !!otherFolderTask(db, f.path, ref);
      if (theirs && f.from === 'call') continue;
      // A path in people's words is shown only once it is this task's (the agent named it): it never
      // makes a file the app would fetch.
      const said = f.type === 'path' && f.from === 'owner';
      // Nor does a path a limited agent names: the app reads the main agent's machine only.
      if (f.type === 'path' && taskId != null && worksLimited(taskId)) continue;
      let r = f.type === 'upload' ? row(f.id) : f.type === 'path' && fetcherNow() ? (said ? (taskId != null && pathRow(f.path)?.task_id === taskId ? pathRow(f.path) : null) : forPath(f.path, theirs ? null : taskId)) : null;
      if (!r || r.kind !== 'image' || ids.includes(r.id)) continue;
      // The app's own link to another task's file, seen only in what a tool printed (a check that
      // listed the inbox's thumbnails, a database query): the tool was looking at the app, not
      // making a picture for this task. A review card once showed another task's three pictures, two of
      // them blank, that way. Only a file recorded as this task's counts there (older
      // files with no task recorded can't be told apart). The owner or the assistant naming one
      // still shows it.
      if (f.type === 'upload' && f.from === 'call' && taskId != null && r.task_id !== taskId) continue;
      // The same for a file on the agent's host first seen in another task (a folder listing that
      // printed another build's screenshots onto this task's card).
      if (f.type === 'path' && f.from === 'call' && taskId != null && r.task_id != null && r.task_id !== taskId) continue;
      if (r.status === 'unknown') r = await check(r);
      if (r.status === 'ok' && !(await blank(r))) ids.push(r.id);
      if (ids.length >= 3) break;
    }
    return ids;
  }

  // The owner's uploads as the assistant gets them: a URL it can fetch with its MCP token,
  // and images inline too (scaled down) so it can see them. Null when there are none.
  // wait: false for an answer to an open question: it is saved the moment it is sent,
  // and the words take the place of the "still being typed up" line when Whisper is done.
  async function attachments(ids, baseUrl, { wait = true } = {}) {
    if (transcriber && wait) await transcriber.wait(ids);
    const rows = (ids || []).map((id) => row(id)).filter((f) => f && f.source === 'upload');
    if (!rows.length) return null;
    const images = [];
    const sharp = await loadSharp();
    for (const f of rows.filter((x) => x.kind === 'image').slice(0, 6)) {
      const buf = await sharp(f.cached).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer().catch(() => null);
      if (buf) images.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
    }
    // What a video shows, in the places the pictures leave. Not while Who gets what is on: nobody has checked it.
    const films = knowsOn(db) ? [] : rows.filter((x) => x.kind === 'video');
    const own = images.length;
    for (const [i, v] of films.entries()) {
      if (!v.duration) await thumb(v).catch(() => null);
      const f = row(v.id);
      const all = stillCount(f);
      const take = Math.min(all, Math.floor((6 - images.length) / (films.length - i)));
      for (let k = 0; k < take; k++) {
        const p = await still(f, 1 + Math.floor((k * all) / take));
        const buf = p && (await sharp(p).resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer().catch(() => null));
        if (buf) images.push(`data:image/jpeg;base64,${buf.toString('base64')}`);
      }
    }
    if (films.length && knowsOn(db)) images.length = own;
    const text = `[Attached files]\n${rows.map((f) => fileLine(f.kind === 'video' ? row(f.id) || f : f, baseUrl)).join('\n')}`;
    // The words of the voice notes among them, for the record of what an answer said.
    const said = rows.filter((f) => f.kind === 'audio' && f.transcript).map((f) => f.transcript).join('\n\n');
    return { text, images, said, ids: rows.map((f) => f.id) };
  }

  // What the assistant is told about an audio file's words (voice notes).
  function spoken(f) {
    if (f.kind === 'video') return shown(f);
    if (f.kind !== 'audio') return '';
    if (f.transcript_status === 'done') return f.transcript ? `\n  Voice note, typed up by ${f.transcript_by || "TechTeamUp's own Whisper"} (take it as the owner's words): "${f.transcript}"` : '\n  Voice note: no words were heard in it.';
    if (f.transcript_status === 'failed') return `\n  Voice note: it could not be typed up (${f.transcript_error || 'unknown reason'}). Listen to it at the link above.`;
    if (f.transcript_status === 'pending') return `\n  ${VOICE_PENDING} Listen to it at the link above, or ask the owner.`;
    if (f.transcript_status === 'off') return '\n  Voice note: not typed up, as no speech-to-text service is connected in this workspace. Listen to it at the link above.';
    return '';
  }
  // And about a video: what is said in it, and where its stills are.
  function shown(f) {
    const n = stillCount(f);
    const stills = n ? `\n  Stills from it: the same link with /still/1${n > 1 ? ` to /still/${n}, one about every ${Math.round(f.duration / n)} seconds` : ''}.` : '';
    if (knowsOn(db)) return stills;
    const said = { done: f.transcript ? `What is said in it, typed up by ${f.transcript_by || "TechTeamUp's own Whisper"} (take it as the owner's words): "${f.transcript}"` : 'No words were heard in it.', failed: `What is said in it could not be typed up (${f.transcript_error || 'unknown reason'}).`, pending: 'What is said in it is still being typed up.' }[f.transcript_status];
    return `${said ? `\n  ${said}` : ''}${stills}`;
  }
  const kb = (n) => (n > 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
  const len = (s) => (s ? `, ${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}` : '');
  function fileLine(f, baseUrl) {
    return `- ${f.name} (${f.mime}, ${kb(f.size)}${len(f.duration)}): ${baseUrl}/files/${f.id} (GET with ${teamsOn(db) && !allOwners(db) ? "this run's key (run) as the Bearer token" : 'your TechTeamUp MCP Bearer token'})${spoken(f)}`;
  }
  // One file's line as it reads now (put in place of the one written while it was typed up).
  const lineFor = (id, baseUrl) => {
    const f = row(id);
    return f ? fileLine(f, baseUrl) : '';
  };

  // Uploads belong to no task until they are sent (with a message, or with the ask that files one).
  // sentWith: 'request' for the files that came with the request that filed the task, else 'message'.
  function claim(ids, taskId, sentWith = 'message') {
    const st = db.prepare("UPDATE files SET task_id = ?, sent_with = ? WHERE id = ? AND source = 'upload' AND task_id IS NULL");
    for (const id of ids || []) st.run(taskId, sentWith, id);
  }

  // The files sent with a task's request, in the order they were picked.
  const requestFiles = (taskId) => db.prepare("SELECT id FROM files WHERE source = 'upload' AND task_id = ? AND sent_with = 'request' ORDER BY created_at, rowid").all(taskId).map((r) => ({ type: 'upload', id: r.id }));

  // A file taken off a message before it was sent: gone, so it never shows in the task's files.
  function discard(id) {
    const f = row(id);
    if (!f || f.source !== 'upload' || f.task_id != null) return false;
    db.prepare('DELETE FROM files WHERE id = ?').run(id);
    dropFile(f.path, log);
    return true;
  }

  // A sent file removed for good: the file, its previews and its row. Backups made before keep it until they age out.
  function remove(id) {
    const f = row(id);
    if (!f || f.source !== 'upload') return false;
    db.prepare('DELETE FROM files WHERE id = ?').run(id);
    for (const p of [f.path, f.cached, path.join(dir, 'thumbs', `${f.id}.webp`)]) if (p) dropFile(p, log);
    for (const n of fs.readdirSync(path.join(dir, 'pages'))) if (n.startsWith(`${f.id}-`)) dropFile(path.join(dir, 'pages', n), log);
    return true;
  }

  // Uploads never sent (taken off nothing, left in a closed tab) are deleted after a day, unless a Send
  // later message, a held voice message or an Ask still carries them. Returns how many went.
  function sweepUnsent(now = Date.now(), ageMs = 24 * 3600 * 1000) {
    const holders = ['later', 'voice_sends', 'asks'].map((t) => {
      try {
        return db.prepare(`SELECT 1 FROM ${t} WHERE instr(files, ?) > 0 LIMIT 1`);
      } catch {
        return null; // that feature's table is not there
      }
    });
    let n = 0;
    for (const f of db.prepare("SELECT id FROM files WHERE source = 'upload' AND task_id IS NULL AND created_at < ?").all(now - ageMs)) {
      if (holders.some((h) => h?.get(`"${f.id}"`))) continue;
      if (discard(f.id)) n++;
    }
    return n;
  }

  return { dir, latestImages, forPath, pathRow, saveUpload, uploadsUsed, sweepUnsent, row, check, local, thumb, pdfPages, pdfPage, still, attachments, lineFor, claim, requestFiles, discard, remove, transcriber,
    get enabled() {
      return !!fetcherNow();
    },
  };
}

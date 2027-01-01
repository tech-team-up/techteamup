// Words, tables and pictures out of a Word, Excel, PowerPoint, OpenDocument or CSV file, for sorting who may have it
// (knowsrun.js). Everything in the file counts, not only what shows when it's opened: hidden sheets, comments, tracked
// changes, a chart's or pivot table's own copy of its figures. A part it can't read makes the whole file unreadable
// rather than read in part. Run as a process of its own, so a big or broken file can't hold up or use up the app.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { execFile } from './spawner.js';

export const OFFICE = /\.(docx|xlsx|pptx|odt|ods|odp|doc|xls|ppt|csv)$/i;
const OLD = { doc: 'docx', xls: 'xlsx', ppt: 'pptx' };
const MOST = 80 * 1024 * 1024; // unpacked, all parts together
const bad = (m) => { throw new Error(m); };

export function unzip(b) {
  let e = b.length - 22;
  while (e >= 0 && b.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) bad('not a zip (it may have a password)');
  const parts = new Map();
  let left = MOST;
  for (let i = 0, p = b.readUInt32LE(e + 16); i < b.readUInt16LE(e + 10); i++) {
    if (b.readUInt32LE(p) !== 0x02014b50) bad('broken zip');
    const [flags, how] = [b.readUInt16LE(p + 8), b.readUInt16LE(p + 10)];
    const [size, n, x, c, at] = [b.readUInt32LE(p + 20), b.readUInt16LE(p + 28), b.readUInt16LE(p + 30), b.readUInt16LE(p + 32), b.readUInt32LE(p + 42)];
    const name = b.toString('utf8', p + 46, p + 46 + n);
    if (flags & 1) bad('has a password');
    const from = at + 30 + b.readUInt16LE(at + 26) + b.readUInt16LE(at + 28);
    const raw = b.subarray(from, from + size);
    if (!name.endsWith('/')) {
      const got = how === 0 ? raw : how === 8 ? zlib.inflateRawSync(raw, { maxOutputLength: Math.max(1, left) }) : bad('unknown packing');
      left -= got.length;
      if (left <= 0) bad('too big');
      parts.set(name, got);
    }
    p += 46 + n + x + c;
  }
  return parts;
}

const CH = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const plain = (s) => s.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, (m, h, d, n) => (h || d ? String.fromCodePoint(Math.min(0x10ffff, h ? parseInt(h, 16) : Number(d))) : CH[n] ?? m));
const attr = (tag, k) => { const m = tag.match(new RegExp(`(?:^|\\s)${k}="([^"]*)"`)); return m ? plain(m[1]) : null; };
const bare = (xml) => xml.replace(/<(\/?)[\w.-]+:/g, '<$1'); // names without their prefix, which writers choose
// Any part's words, a line for each paragraph, row or cell.
const SPACE = /^<(?:tab|br)\b/;
const LINE = /^<\/(?:p|si|tr|row|comment|v|c|h|table-row|table-cell)>$/;
const wordsOf = (xml) => plain((bare(xml).match(/<[^>]*>|[^<]+/g) || []).map((x) => (x[0] !== '<' ? x : SPACE.test(x) ? ' ' : LINE.test(x) ? '\n' : '')).join('')).replace(/[ \t]+/g, ' ').replace(/\s*\n\s*/g, '\n').trim();
// A pivot table's own copy, a name for some cells and a picture's description keep words in attributes.
const saidInTags = (xml) => [...xml.matchAll(/\s(?:v|descr|title|name|author|tooltip|prompt|promptTitle|error|errorTitle|display)="([^"]+)"/g)].map((m) => plain(m[1])).filter((v) => /\p{L}{3}|\d{3}/u.test(v)).join('\n');

const col = (r) => [...r.match(/^[A-Z]+/)[0]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1;
function sheetsOf(parts) {
  const xml = (n) => bare(parts.get(n)?.toString('utf8') || '');
  const rels = Object.fromEntries([...xml('xl/_rels/workbook.xml.rels').matchAll(/<Relationship\b([^>]*)>/g)].map((m) => [attr(m[1], 'Id'), attr(m[1], 'Target')]));
  const strings = [...xml('xl/sharedStrings.xml').matchAll(/<si\b[^>]*?(?:\/>|>([\s\S]*?)<\/si>)/g)].map((m) => plain([...(m[1] || '').replace(/<rPh[\s\S]*?<\/rPh>/g, '').matchAll(/<t\b[^>]*>([^<]*)<\/t>/g)].map((t) => t[1]).join('')));
  const styles = xml('xl/styles.xml');
  const own = Object.fromEntries([...styles.matchAll(/<numFmt\b([^>]*)>/g)].map((m) => [attr(m[1], 'numFmtId'), attr(m[1], 'formatCode') || '']));
  const isDate = (id) => (id >= 14 && id <= 22) || /[dmy]{1,4}[/\-. ][dmy]/i.test((own[id] || '').replace(/"[^"]*"|\[[^\]]*\]|\\/g, ''));
  const dated = [...(styles.match(/<cellXfs[\s\S]*?<\/cellXfs>/)?.[0] || '').matchAll(/<xf\b([^>]*)>/g)].map((m) => isDate(attr(m[1], 'numFmtId')));
  const from1904 = /date1904="(?:1|true)"/.test(xml('xl/workbook.xml'));
  const day = (v) => { const d = new Date(Math.round((Number(v) - (from1904 ? 24107 : 25569)) * 86400000)); return Number.isNaN(+d) ? v : d.toISOString().slice(0, v % 1 ? 16 : 10).replace('T', ' '); };
  const used = new Set();
  const sums = new Set();
  const round = []; // what a sheet says outside its cells: headers, footers, hints and messages
  const sheets = [...xml('xl/workbook.xml').matchAll(/<sheet\b([^>]*)>/g)].map((m) => {
    const to = rels[attr(m[1], '\\w+:id')] || '';
    const part = to.startsWith('/') ? to.slice(1) : path.posix.join('xl', to);
    used.add(part);
    const outside = xml(part).replace(/<sheetData\b[\s\S]*?<\/sheetData>/g, '');
    round.push([wordsOf(outside), saidInTags(outside)].filter(Boolean).join('\n'));
    const rows = [...xml(part).matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((r) => {
      const row = [];
      let i = 0;
      for (const c of r[1].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const at = attr(c[1], 'r');
        i = at ? col(at) : i;
        const t = attr(c[1], 't');
        const v = c[2]?.match(/<v\b[^>]*>([^<]*)<\/v>/)?.[1];
        const got = t === 'inlineStr' ? wordsOf(c[2] || '') : v == null ? '' : t === 's' ? strings[Number(v)] ?? '' : t === 'b' ? (v === '1' ? 'yes' : 'no') : t && t !== 'n' ? plain(v) : dated[Number(attr(c[1], 's') || 0)] ? day(v) : v;
        if (i >= 2000 && got !== '') bad('is too wide to read');
        const f = c[2]?.match(/<f\b[^>]*>([^<]*)<\/f>/)?.[1];
        if (f && /"|&quot;|\d{3}/.test(f)) sums.add(plain(f)); // words and figures written inside a sum
        if (i < 2000) row[i] = String(got).trim();
        i++;
      }
      return Array.from(row, (x) => x ?? '');
    }).filter((r) => r.some(Boolean));
    return { name: attr(m[1], 'name') || 'Sheet', hidden: /hidden/i.test(attr(m[1], 'state') || ''), rows };
  });
  return { sheets, used, said: [...round.filter(Boolean), sums.size ? `Sums in it: ${[...sums].join('; ')}` : ''].filter(Boolean).join('\n') };
}

export function csvRows(s) {
  const first = s.slice(0, s.indexOf('\n') + 1 || s.length);
  const by = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [[]];
  let v = '';
  let q = false;
  const end = () => { rows.at(-1).push(v.trim()); v = ''; };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c !== '"') v += c;
      else if (s[i + 1] === '"') { v += c; i++; } else q = false;
    } else if (c === '"' && !v) q = true;
    else if (c === by) end();
    else if (c === '\n') { end(); rows.push([]); } else if (c !== '\r') v += c;
  }
  end();
  return rows.filter((r) => r.some(Boolean));
}

// Parts with nothing of anybody's in them: looks, fonts, and how the parts fit together.
const LOOKS = /(^|\/)(_rels|theme|fonts?|printerSettings|Thumbnails|Configurations2|slideLayouts|slideMasters|handoutMasters|notesMasters)\/|docProps\/thumbnail|(^|\/)(\[Content_Types\]|styles|stylesWithEffects|fontTable|webSettings|settings|calcChain|tableStyles|presProps|viewProps|manifest|layout-cache|mimetype|sheetMetadata|metadata)(\.\w+)?$/;
export function readParts(b, deep = 0) {
  const parts = unzip(b);
  const { sheets, used, said: round } = parts.has('xl/workbook.xml') ? sheetsOf(parts) : { sheets: [], used: new Set(), said: '' };
  const words = round ? [round] : [];
  const images = [];
  for (const [name, got] of parts) {
    if (LOOKS.test(name) || used.has(name) || name === 'xl/sharedStrings.xml') continue;
    if (/\.(xml|vml|rdf|txt)$/i.test(name)) {
      const xml = got.toString('utf8');
      const said = [wordsOf(xml), /pivotCache|drawing|workbook|comments|document\.xml|slide/i.test(name) ? saidInTags(xml) : ''].filter(Boolean).join('\n');
      if (said) words.push(said);
    } else if (/\.(png|jpe?g|gif|webp|bmp|tiff?)$/i.test(name)) images.push(got.toString('base64'));
    else if (deep < 2 && /\.(docx|xlsx|pptx)$/i.test(name)) {
      const r = readParts(got, deep + 1);
      words.push(r.words);
      sheets.push(...r.sheets);
      images.push(...r.images);
    } else if (got.length) bad(`has a part that can't be read: ${name}`);
  }
  return { words: words.join('\n\n'), sheets, images: [...new Set(images)] };
}

// One table as records, its first full row of words as the names of its columns.
export const key = (s) => String(s).replace(/[.[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
export function records(rows) {
  const named = (r) => { const got = r.filter(Boolean); return got.length > 1 && got.every((v) => v.length < 80 && !/^[-£$€]?[\d.,%]+$/.test(v)); };
  const head = rows.findIndex((r, i) => i < 20 && named(r));
  if (head < 0) return null;
  const names = [];
  rows[head].forEach((h, i) => { const k = key(h) || `Column ${i + 1}`; names[i] = names.includes(k) ? `${k} ${i + 1}` : k; });
  return rows.slice(head + 1).map((r) => Object.fromEntries(r.map((v, i) => [names[i] || `Column ${i + 1}`, v]).filter(([, v]) => v)));
}
// A table as words. A long one is its first rows and then every different thing written in each column, so a remark in
// row 9,000 is still read, and one figure of every shape, so an account number among prices is too.
const ROWS = 150;
const FIRST = 40;
export function tableWords({ name, hidden, rows }, whole = false) {
  const line = (r) => r.join(' | ');
  const top = `Sheet "${name}"${hidden ? ' (hidden)' : ''}, ${rows.length} rows`;
  if (whole || rows.length <= ROWS) return `${top}\n${rows.map(line).join('\n')}`;
  const wide = rows.reduce((n, r) => Math.max(n, r.length), 0);
  const rest = Array.from({ length: wide }, (_, i) => {
    const all = rows.slice(FIRST).map((r) => r[i]).filter(Boolean);
    const shapes = new Map(all.filter((v) => !/\p{L}/u.test(v)).map((v) => [v.replace(/\d/g, '9'), v])); // one figure of each shape
    const got = [...new Set(all.filter((v) => /\p{L}/u.test(v))), ...shapes.values()];
    return got.length ? `Column ${i + 1} (${rows[0][i] || 'no name'}) also says: ${got.join('; ')}` : '';
  }).filter(Boolean);
  return `${top}\n${rows.slice(0, FIRST).map(line).join('\n')}\n${rest.join('\n')}`;
}

const run = (cmd, args, o) => new Promise((ok, no) => { execFile(cmd, args, o, (e, out) => (e ? no(e) : ok(out))); });
// { words, sheets, images } or an error saying why not.
export async function readOffice(src, name) {
  const ext = name.split('.').pop().toLowerCase();
  let from = src;
  let dir = null;
  try {
    if (OLD[ext]) {
      dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'office-'));
      await fs.promises.copyFile(src, path.join(dir, `a.${ext}`));
      await run('soffice', [`-env:UserInstallation=file://${dir}/p`, '--headless', '--convert-to', OLD[ext], '--outdir', path.join(dir, 'out'), path.join(dir, `a.${ext}`)], { timeout: 90_000 });
      from = path.join(dir, 'out', `a.${OLD[ext]}`);
    }
    const out = await run(process.execPath, ['--max-old-space-size=700', fileURLToPath(import.meta.url), from, ext], { timeout: 60_000, maxBuffer: 120 * 1024 * 1024, env: { PATH: process.env.PATH } });
    return JSON.parse(out);
  } finally { if (dir) await fs.promises.rm(dir, { recursive: true, force: true }); }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const b = fs.readFileSync(process.argv[2]);
  const text = () => { const s = b.toString('utf8'); return s.includes('\ufffd') ? b.toString('latin1') : s.replace(/^\ufeff/, ''); };
  process.stdout.write(JSON.stringify(process.argv[3] === 'csv' ? { words: '', sheets: [{ name: 'CSV', hidden: false, rows: csvRows(text()) }], images: [] } : readParts(b)));
}

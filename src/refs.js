// What a task's ref looks like (SC-14), in one place. A ref is its workspace's key and a number, and
// a key is not always letters alone: db.js newBrandKey numbers a second workspace whose letters are
// taken (ABC2) and keeps a digit that is in the name ("365 Events" is 3E). So text can't be read with
// a letters-only pattern, and a pattern loose enough for every key would take A4-2 or 2026-12 for a
// ref. Letters are recognised by their shape; any other key only when a workspace here has it
// (noteKeys: db.js gives every key as the database opens and as a workspace is made).
// test/ref-shape.test.js refuses a ref pattern written anywhere else. No imports: the feedback relay
// uses this through scrub.js.
const LETTERS = '[A-Z]{2,4}';
const PLAIN = new RegExp(`^${LETTERS}$`);
const GLUED = new RegExp(`^(${LETTERS})(\\d{1,5})$`); // sc144, a folder's name
const TYPED = new RegExp(`^(${LETTERS})[- ]?(\\d+)$`, 'i'); // "sc 144", in the search box
// Any key a workspace could have, whether or not one does: only where what it finds is looked up.
const ANY = '(?:[A-Z0-9]{1,4}|[A-Z0-9]{1,3}\\d+)-\\d+';

const others = new Set(); // this install's keys that aren't plain letters
let version = 0;

export function noteKeys(keys) {
  for (const k of keys) {
    const key = String(k || '').toUpperCase();
    if (!key || PLAIN.test(key) || others.has(key)) continue;
    others.add(key);
    version++;
  }
}
export const otherKeys = () => [...others];

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// A ref as part of a pattern. A numbered key is read more strictly than letters, so a date or a figure
// (2026-12-03, 1.3E-12) isn't one.
function source() {
  const letters = `${LETTERS}-\\d+`;
  if (!others.size) return `(?:${letters})`;
  const keys = [...others].sort((a, b) => b.length - a.length).map(escapeRe).join('|');
  return `(?:${letters}|(?<!\\d[.,-])(?:${keys})-\\d+(?!\\d|-\\d))`;
}

// A pattern with a ref in it: build(ref) gives the whole of it. Call the result for the RegExp, which
// is made again only when the install gets a new kind of key.
export function refPattern(build, flags = '') {
  let re = null;
  let at = -1;
  return () => {
    if (at !== version) {
      re = new RegExp(build(source()), flags);
      at = version;
    }
    return re;
  };
}

// Every piece of the text that could be a ref, in order, for a caller that looks each one up.
// This install's own keys too: one from its seed file (BAKERY) can be longer than any the app makes.
const anyInText = refPattern((ref) => `\\b(?:${ANY}|${ref})\\b`, 'g');
export const maybeRefs = (text) => [...new Set(String(text ?? '').match(anyInText()) || [])];

// Any ref in an error's words, of a workspace here or not (errors.js groups by the words around it).
// It holds a letter, so a range or a date is not one.
export const REF_IN_ERROR = new RegExp(`\\b(?=\\d*[A-Z])${ANY}\\b`, 'gi');

// The refs a folder is named after (sc144, sc-203, ttu-sc143-fix): whole words of its name, never
// letters and digits inside a random one (tmpAb3x9q). With a workspace ABC2, abc2-12 is ABC2-12;
// without one it is the second round of ABC-2. abc2 and abc212 are always ABC's.
function refAt(words, i) {
  const w = words[i].toUpperCase();
  const num = /^\d{1,5}$/.test(words[i + 1] || '') ? Number(words[i + 1]) : null;
  if (num !== null && others.has(w)) return `${w}-${num}`;
  const glued = GLUED.exec(w);
  if (glued) return `${glued[1]}-${Number(glued[2])}`;
  for (const k of others) if (!/\d$/.test(k) && w.startsWith(k) && /^\d{1,5}$/.test(w.slice(k.length))) return `${k}-${Number(w.slice(k.length))}`;
  return num !== null && PLAIN.test(w) ? `${w}-${num}` : null;
}
export function folderRefs(name) {
  const words = String(name ?? '').split(/[-_.]/);
  // A name that starts with a number is a date or an id, unless that is how a key here starts.
  if (/^\d/.test(words[0]) && !refAt(words, 0)) return [];
  return [...new Set(words.map((_, i) => refAt(words, i)).filter(Boolean))];
}
// The one a folder's name starts with, or null.
export const folderRef = (name) => refAt(String(name ?? '').split(/[-_.]/), 0);

// Whether a folder is this ref's own, wherever the ref is in its name.
export function isFolderOf(name, ref) {
  const m = /^(\w+)-(\d+)$/.exec(String(ref ?? ''));
  if (!m) return false;
  const key = m[1].toUpperCase();
  const re = others.has(key)
    ? `(?:^|[^a-z0-9])${escapeRe(key)}${/\d$/.test(key) ? '[-_]' : '[-_]?'}${m[2]}(?!\\d)`
    : `(?:^|[^a-z])${key}(?:[-_]${m[2]}(?!\\d)|${m[2]}(?!\\d)${others.has(`${key}${m[2]}`) ? '(?![-_]\\d)' : ''})`; // abc2-1 is ABC2-1, not ABC-2's
  return new RegExp(re, 'i').test(String(name ?? ''));
}

// What a person typed as a ref, lower case ("sc 144" is sc-144): a list, as "abc212" may be ABC-212 or
// ABC2-12. Empty when it isn't one.
export function typedRefs(text) {
  const s = String(text ?? '').trim();
  const out = new Set();
  const m = TYPED.exec(s) || /^([a-z0-9]{1,8})[- ](\d+)$/i.exec(s);
  if (m) out.add(`${m[1]}-${m[2]}`.toLowerCase());
  for (const k of others) {
    const n = s.toUpperCase().startsWith(k) ? s.slice(k.length) : '';
    if (/^\d+$/.test(n)) out.add(`${k}-${n}`.toLowerCase());
  }
  return [...out];
}

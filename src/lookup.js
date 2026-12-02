// Names agents use for brands and projects. One resolver for every tool that reads by a
// brand or project name, so a reasonable name either resolves to the one thing it plainly means or
// is refused naming the closest real names, the same way from every tool. Agents name things the
// way people say them: a project without its bracketed note ("Riverside" for "Riverside
// (Jordan)"), with more words ("Riverside Dental"), a site without its address ending
// ("harbourcoffee" for harbourcoffee.co.uk), a brand by its key, slug or company name ("sample-co",
// "Sample Co Ltd"), or "group" for every business. Writes keep their exact lookups (findBrand,
// findProject): a loose match must never file work into the wrong project.
import { brandAliases, findBrand, nameKey, slugify } from './db.js';

// The whole group: every business at once.
export const GROUP_WORDS = new Set(['group', 'all', 'every business', 'everything', 'whole group', 'big picture', 'all brands', 'every brand']);
export const isGroupWord = (s) => GROUP_WORDS.has(String(s ?? '').trim().toLowerCase().replace(/\s+/g, ' '));

// A list of names however it was sent: an array, a comma list, or a JSON array sent as
// text ('["SC", "SEO"]', which split on commas would make a project called ["SC"]).
export function nameList(v) {
  const one = (x) => {
    const s = String(x ?? '').trim();
    if (/^\[.*\]$/s.test(s)) {
      try {
        const j = JSON.parse(s);
        if (Array.isArray(j)) return j.flatMap(one);
      } catch {
        // not JSON: taken as a comma list below
      }
    }
    return s.split(',').map((t) => t.trim().replace(/^["'[]+|["'\]]+$/g, '').trim()).filter(Boolean);
  };
  return (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]).flatMap(one);
}

// A website address and its name without the ending: pattesterkits.co.uk -> pattesterkits.
export const isDomain = (s) => /^[a-z0-9][a-z0-9-]*(\.[a-z]{2,})+$/i.test(String(s).trim());
const dropDomain = (s) => (isDomain(s) ? String(s).trim().replace(/(\.[a-z]{2,})+$/i, '') : String(s));
const dropBrackets = (s) => String(s).replace(/\([^)]*\)|\[[^\]]*\]/g, ' ');
const bracketNotes = (s) => [...String(s).matchAll(/\(([^)]*)\)/g)].map((m) => m[1]);
// Words only, "&" and "and" dropped, the way nameKey compares whole names.
const words = (s) => String(s).toLowerCase().replace(/&|\band\b/g, ' ').split(/[^a-z0-9]+/).filter(Boolean);

// Every whole-name form of a name: as given, without brackets, without the address ending, and the
// bracketed note on its own ("Chris (Leeds)" is also "Chris" and "Leeds").
function forms(name) {
  const s = String(name ?? '').trim();
  const out = new Set([nameKey(s), nameKey(dropBrackets(s)), nameKey(dropDomain(s)), nameKey(dropDomain(dropBrackets(s)))]);
  for (const n of bracketNotes(s)) if (nameKey(n).length >= 3) out.add(nameKey(n));
  out.delete('');
  return out;
}

// The words of a name's core (no brackets, no address ending).
const coreWords = (name) => words(dropDomain(dropBrackets(name).trim()));

// One name is the other with words added at the end: "Riverside Dental" and "Riverside". The
// shorter must be specific enough to mean one thing: two words or more, or a site's own name.
function wordPrefix(a, b, bIsSite) {
  const [x, y] = [coreWords(a), coreWords(b)];
  const [short, long, shortIsSite] = x.length <= y.length ? [x, y, false] : [y, x, bIsSite];
  if (!short.length || short.length === long.length) return false;
  if (short.length < 2 && !(shortIsSite && short[0].length >= 5)) return false;
  return short.every((w, i) => long[i] === w);
}

const allProjects = (db) => db.prepare('SELECT p.*, b.name AS brand FROM projects p JOIN brands b ON b.id = p.brand_id ORDER BY b.sort, p.id').all();
const preferOpen = (rows) => (rows.length > 1 && rows.some((r) => r.status !== 'finished') ? rows.filter((r) => r.status !== 'finished') : rows);

// The projects a name plainly means, best tier first: the exact name or slug; the same name in
// another form; the same name with words added or left off at the end. The first tier with any
// match decides. brandId narrows it to one brand. Returns { matches, how }.
export function projectMatches(db, s, { brandId = null } = {}) {
  const q = String(s ?? '').trim();
  if (!q || !nameKey(q)) return { matches: [], how: null };
  let rows;
  try {
    rows = allProjects(db).filter((r) => brandId == null || r.brand_id === brandId);
  } catch {
    return { matches: [], how: null };
  }
  const slug = slugify(q);
  const exact = rows.filter((r) => r.name.toLowerCase() === q.toLowerCase() || r.slug === slug || r.slug === q);
  if (exact.length) return { matches: preferOpen(exact), how: 'exact' };
  const qf = forms(q);
  const same = rows.filter((r) => [...forms(r.name)].some((f) => qf.has(f)));
  if (same.length) return { matches: preferOpen(same), how: 'same name' };
  const near = rows.filter((r) => wordPrefix(q, r.name, isDomain(r.name)));
  if (near.length) return { matches: preferOpen(near), how: 'longer or shorter name' };
  return { matches: [], how: null };
}

// A project for reading: the one project a name means, else null (none, or several).
export function lookupProject(db, s, { brandId = null } = {}) {
  const { matches } = projectMatches(db, s, { brandId });
  return matches.length === 1 ? matches[0] : null;
}

// A brand named with extra words after it ("Harbour Coffee Ltd", "Sample Co website"), for
// reading only. A one-word brand needs only company words after it ("Acme Group").
const COMPANY_WORDS = new Set(['ltd', 'limited', 'inc', 'plc', 'llp', 'llc', 'group', 'co', 'company', 'uk', 'the', 'business', 'brand', 'workspace']);
function brandByLeadingWords(db, s) {
  const q = words(s);
  if (q.length < 2) return null;
  const hits = db
    .prepare('SELECT * FROM brands ORDER BY sort, id')
    .all()
    .filter((b) => [b.name, ...brandAliases(b)].some((n) => {
      const w = words(n);
      if (!w.length || w.length >= q.length || !w.every((x, i) => q[i] === x)) return false;
      return w.length >= 2 || q.slice(w.length).every((x) => COMPANY_WORDS.has(x));
    }));
  return hits.length === 1 ? hits[0] : null;
}

// What a name means where a brand is read: the whole group, a brand, or the brand of the one
// project it plainly names. { group } | { brand } | { brand, project } | { ambiguous: [projects] } | null.
export function resolveBrandName(db, s) {
  const q = String(s ?? '').trim();
  if (!q || isGroupWord(q)) return { group: true };
  // Its name, key or another name, "&" and punctuation aside ("Event & Food Safety").
  const b = findBrand(db, q) || db.prepare('SELECT * FROM brands ORDER BY sort, id').all().find((x) => [x.name, x.key].some((n) => nameKey(n) && nameKey(n) === nameKey(q)));
  if (b) return { brand: b };
  const { matches } = projectMatches(db, q);
  const brands = new Set(matches.map((r) => r.brand_id));
  if (brands.size === 1) {
    const p = matches.length === 1 ? matches[0] : null;
    return { brand: db.prepare('SELECT * FROM brands WHERE id = ?').get(matches[0].brand_id), project: p ? p.name : null, projects: matches.map((r) => r.name) };
  }
  const lead = brandByLeadingWords(db, q);
  if (lead) return { brand: lead };
  if (matches.length) return { ambiguous: matches };
  return null;
}

// How alike two names are, 0..1: shared words first, then spelling (edit distance on the words-only key).
function likeness(a, b) {
  const [wa, wb] = [new Set(coreWords(a)), new Set(coreWords(b))];
  const shared = [...wa].filter((w) => wb.has(w) && w.length > 2).length;
  const byWords = shared / Math.max(1, Math.min(wa.size, wb.size));
  const [x, y] = [nameKey(dropDomain(dropBrackets(a))), nameKey(dropDomain(dropBrackets(b)))];
  if (!x || !y) return byWords;
  const d = editDistance(x, y);
  // Spelling counts only when close (a typo), never as loose likeness between different phrases.
  const ratio = 1 - d / Math.max(x.length, y.length);
  const bySpelling = ratio >= 0.7 ? ratio : 0;
  const contains = x.length >= 4 && y.length >= 4 && (x.includes(y) || y.includes(x)) ? 0.75 : 0;
  return Math.max(byWords, bySpelling, contains);
}

function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

// The closest real names to a name nobody has, best first, for refusals and empty answers.
export function closestNames(names, s, { limit = 5, min = 0.5 } = {}) {
  const seen = new Set();
  return names
    .map((n) => ({ n, score: likeness(s, n) }))
    .filter((x) => x.score >= min && !seen.has(x.n) && seen.add(x.n))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.n);
}

// The closest brands and projects ("Riverside (Jordan) in Harbour Coffee") to a name.
export function closestBrandsAndProjects(db, s, opts) {
  try {
    const brands = db.prepare('SELECT name FROM brands ORDER BY sort, id').all().map((r) => r.name);
    const projects = allProjects(db).filter((r) => r.status !== 'finished' && r.name !== 'Other').map((r) => `${r.name} (project in ${r.brand})`);
    const byName = new Map(projects.map((p) => [p.replace(/ \(project in [^)]*\)$/, ''), p]));
    return closestNames([...brands, ...byName.keys()], s, opts).map((n) => byName.get(n) || n);
  } catch {
    return [];
  }
}

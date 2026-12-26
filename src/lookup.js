// Names agents use for brands and projects. One resolver for every tool that reads by a
// brand or project name, so a reasonable name either resolves to the one thing it plainly means or
// is refused naming the closest real names, the same way from every tool. Agents name things the
// way people say them: a project without its bracketed note ("Riverside" for "Riverside
// (Jordan)"), with more words ("Riverside Dental"), a site without its address ending
// ("harbourcoffee" for harbourcoffee.co.uk), a site or client the project covers (its other names,
// set with project_set aliases: "Riverside Bakery" for "Chris (Leeds)" when it covers that site), a
// brand by its key, slug, company name or web address ("sample-co", "Sample Co Ltd",
// sampleco.co.uk), or "group" for every workspace. Writes keep their exact lookups (findBrand,
// findProject): a loose match must never file work into the wrong project.
// Any new reader of a brand name comes here (resolveBrandName, or listName where a tag or project may
// be meant too) and joins the table in test/brand-names.test.js.
import { brandAliases, brandTag, findBrand, findTag, nameKey, slugify } from './db.js';
import { brandInView, projectInView, workspaceInView } from './projectscope.js';

// The whole group: every workspace at once. The words for business and brand are older callers'.
export const GROUP_WORDS = new Set(['group', 'all', 'every workspace', 'all workspaces', 'every business', 'everything', 'whole group', 'big picture', 'all brands', 'every brand']);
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

// A website address and its name without the ending: acmewidgets.co.uk -> acmewidgets.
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

// Words that say what kind of thing a name is rather than which one (\"micro shop\", \"Ltd\",
// \"website\"), left out when names are compared by their distinctive words.
const GENERIC_WORDS = new Set(['ltd', 'limited', 'inc', 'plc', 'llp', 'llc', 'group', 'company', 'the', 'business', 'brand', 'workspace', 'shop', 'store', 'site', 'website', 'online', 'micro', 'project', 'service', 'services', 'page']);
const distinctWords = (name) => [...new Set(coreWords(name))].filter((w) => w.length >= 4 && !GENERIC_WORDS.has(w));

// How many distinctive words two names share with spaces aside, so \"Hand Wash Station\",
// \"Handwash station\" and \"handwashstation.co.uk\" share theirs: each name's words are looked
// for in the other written without spaces. { count, cover, low }: cover is the share of that name's
// distinctive words found, from whichever side finds more; low is the smaller share of each name's
// words (short ones included) found in the other.
function sharedWords(a, b) {
  const [ka, kb] = [coreWords(a).join(''), coreWords(b).join('')];
  const sides = [[distinctWords(b), ka], [distinctWords(a), kb]].map(([ws, key]) => {
    const count = ws.filter((w) => key.includes(w)).length;
    return { count, cover: ws.length ? count / ws.length : 0 };
  });
  const best = sides[0].count > sides[1].count || (sides[0].count === sides[1].count && sides[0].cover >= sides[1].cover) ? sides[0] : sides[1];
  // low counts short words too (\"YEG Real Estate\" is three words, not two), so one shared word
  // is weighed against everything each name says.
  const lowOf = (ws, key) => {
    const all = [...new Set(coreWords(ws))].filter((w) => w.length >= 3 && !GENERIC_WORDS.has(w));
    return all.length ? all.filter((w) => key.includes(w)).length / all.length : 0;
  };
  return { ...best, low: Math.min(lowOf(a, kb), lowOf(b, ka)) };
}

// A project's other names: the sites, companies or clients it covers (project_set aliases).
export function projectAliases(p) {
  try {
    const a = JSON.parse(p?.aliases || '[]');
    return Array.isArray(a) ? a.map(String).filter(Boolean) : [];
  } catch {
    return [];
  }
}
// Every name a project goes by: its own, then its other names. Each is read in the same tiers.
const namesOf = (r) => [r.name, ...projectAliases(r)];

// Only the projects the call may see (projectscope.js): a member's run never reads another workspace's.
const allProjects = (db) => db.prepare('SELECT p.*, b.name AS brand FROM projects p JOIN brands b ON b.id = p.brand_id ORDER BY b.sort, p.id').all().filter(projectInView);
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
  const exact = rows.filter((r) => r.slug === slug || r.slug === q || namesOf(r).some((n) => n.toLowerCase() === q.toLowerCase() || (slug && slugify(n) === slug)));
  if (exact.length) return { matches: preferOpen(exact), how: 'exact' };
  const qf = forms(q);
  const same = rows.filter((r) => namesOf(r).some((n) => [...forms(n)].some((f) => qf.has(f))));
  if (same.length) return { matches: preferOpen(same), how: 'same name' };
  const near = rows.filter((r) => namesOf(r).some((n) => wordPrefix(q, n, isDomain(n))));
  if (near.length) return { matches: preferOpen(near), how: 'longer or shorter name' };
  // A site's public name or address for a project named differently (\"Portable Hand Wash
  // Station\" or portablehandwashstation.co.uk for \"Handwash station micro shop\"): the name holds
  // every distinctive word of the project, two or more, spaces aside. A shortened name never
  // qualifies (\"Harbour Tech\" is not harbourtechnews.com). The projects with the most such words
  // win; several equally close are all returned, so the caller names them rather than guessing.
  const qKey = coreWords(q).join('');
  // Closeness is how much of the name those words cover, so \"Hand Wash\" and \"Handwash\" tie.
  const size = (ws) => ws.reduce((n, w) => n + w.length, 0);
  const scored = rows
    .map((r) => ({ r, ws: namesOf(r).map(distinctWords).filter((ws) => ws.length >= 2 && ws.every((w) => qKey.includes(w))).sort((a, b) => size(b) - size(a))[0] }))
    .filter(({ ws }) => ws);
  const top = Math.max(0, ...scored.map((x) => size(x.ws)));
  const best = scored.filter((x) => size(x.ws) === top).map((x) => x.r);
  if (best.length) return { matches: preferOpen(best), how: 'all its words' };
  return { matches: [], how: null };
}

// A project for reading: the one project a name means, else null (none, or several). A brand's own
// name is never read as the one project that sounds like it: that would answer for part of the
// brand as if it were all of it (brandInstead says what to use).
export function lookupProject(db, s, { brandId = null } = {}) {
  const { matches, how } = projectMatches(db, s, { brandId });
  return matches.length === 1 && (how === 'exact' || !brandInstead(db, s)) ? matches[0] : null;
}

// The projects carrying exactly this name or slug, open ones first; brandId narrows it to one brand.
export function projectsNamed(db, s, { brandId = null } = {}) {
  const q = String(s ?? '').replace(/\s+/g, ' ').trim();
  if (!q) return [];
  const slug = slugify(q);
  return preferOpen(allProjects(db).filter((p) => (brandId == null || p.brand_id === brandId) && (p.slug === q || (slug && p.slug === slug) || p.name.toLowerCase() === q.toLowerCase())));
}

// A brand named with extra words after it ("Harbour Coffee Ltd", "Sample Co website"), for
// reading only. A one-word brand needs only company words after it ("Acme Group").
const COMPANY_WORDS = new Set(['ltd', 'limited', 'inc', 'plc', 'llp', 'llc', 'group', 'co', 'company', 'uk', 'the', 'business', 'brand', 'workspace']);
function brandByLeadingWords(db, s, { companyOnly = false } = {}) {
  const q = words(s);
  if (q.length < 2) return null;
  const hits = brandsInView(db).filter((b) => [b.name, ...brandAliases(b)].some((n) => {
    const w = words(n);
    if (!w.length || w.length >= q.length || !w.every((x, i) => q[i] === x)) return false;
    return (!companyOnly && w.length >= 2) || q.slice(w.length).every((x) => COMPANY_WORDS.has(x));
  }));
  return hits.length === 1 && workspaceInView(hits[0].id) ? hits[0] : null;
}
const brandsInView = (db) => db.prepare('SELECT * FROM brands ORDER BY sort, id').all().filter((x) => brandInView(x.id));

// The ways a name is plainly a brand's: a recorded name, its company name ("Harbour Coffee Ltd"), its
// web address (sampleco.co.uk).
const recordedBrand = (db, s) => {
  const b = findBrand(db, s);
  return b && workspaceInView(b.id) ? b : null;
};
const brandByCompanyName = (db, s) => brandByLeadingWords(db, s, { companyOnly: true });
function brandByAddress(db, s) {
  if (!isDomain(s)) return null;
  const site = brandsInView(db).filter((x) => [x.name, ...brandAliases(x)].some((n) => nameKey(n) && nameKey(n) === nameKey(dropDomain(s))));
  return site.length === 1 && workspaceInView(site[0].id) ? site[0] : null;
}
export const plainBrand = (db, s) => recordedBrand(db, s) || brandByAddress(db, s) || brandByCompanyName(db, s);
// The brand a name given for a project really is (an address is as likely the site's own project).
export const brandInstead = (db, s) => recordedBrand(db, s) || brandByCompanyName(db, s);

// What a name means where a brand is read: the whole group, a brand, or the brand of the one
// project it plainly names. A brand's own names, address and company name come before a project that
// only sounds like one. { group } | { brand } | { brand, loose } (extra words after its name) |
// { brand, project, projects, matches } | { ambiguous: [projects] } | null.
export function resolveBrandName(db, s) {
  const q = String(s ?? '').trim();
  if (!q || isGroupWord(q)) return { group: true };
  // Its name, key or another name, "&" and punctuation aside ("Fish & Chips Co").
  const b = recordedBrand(db, q) || brandsInView(db).find((x) => nameKey(x.key) && nameKey(x.key) === nameKey(q) && workspaceInView(x.id));
  if (b) return { brand: b };
  // Its web address (sampleco.co.uk), before any project: a project elsewhere named like the brand
  // must not take the brand's own site.
  const site = brandByAddress(db, q);
  if (site) return { brand: site };
  const { matches, how } = projectMatches(db, q);
  const company = how === 'exact' ? null : brandByCompanyName(db, q);
  if (company) return { brand: company };
  const brands = new Set(matches.map((r) => r.brand_id));
  if (brands.size === 1) {
    const p = matches.length === 1 ? matches[0] : null;
    return { brand: db.prepare('SELECT * FROM brands WHERE id = ?').get(matches[0].brand_id), project: p ? p.name : null, projects: matches.map((r) => r.name), matches };
  }
  const lead = brandByLeadingWords(db, q);
  if (lead) return { brand: lead, loose: true };
  if (matches.length) return { ambiguous: matches };
  return null;
}

// The brand a tool's brand argument names for reading, or null: never a project's name.
export function readBrand(db, s) {
  const r = resolveBrandName(db, s);
  return r?.brand && !r.matches ? r.brand : null;
}

// A tag by name, slug or key, or the tag of the brand with that recorded name ("H&C Trading").
export function recordedTag(db, s) {
  const t = findTag(db, s);
  if (t) return t;
  const b = recordedBrand(db, s);
  return b ? brandTag(db, b.id) : null;
}

// What a name in a list's filters means: { tag }, { project } (its row), { group } (no filter),
// { several: [projects] } or null. brand: it was given as the brand, so it is read exactly as
// resolveBrandName reads it for every tool. In tags it may as well be a project: one of that very
// name comes first, and a name that only starts with a brand's is not the whole brand.
export function listName(db, s, { brand = false } = {}) {
  const tag = findTag(db, s);
  if (tag) return { tag };
  if (!brand) {
    const named = projectsNamed(db, s);
    if (named.length) return named.length === 1 ? { project: named[0] } : { several: named };
  }
  const r = resolveBrandName(db, s);
  if (!r || r.group) return r;
  const rows = r.ambiguous || r.matches;
  if (rows) return rows.length === 1 ? { project: rows[0] } : { several: rows };
  return r.loose && !brand ? null : { tag: brandTag(db, r.brand.id) };
}

// How alike two names are, 0..1: shared words first, then spelling (edit distance on the words-only key).
function likeness(a, b) {
  const [wa, wb] = [new Set(coreWords(a)), new Set(coreWords(b))];
  const shared = [...wa].filter((w) => wb.has(w) && w.length > 2).length;
  // Distinctive words shared spaces aside (\"Hand Wash\" and \"Handwash\") count as shared too.
  const glued = sharedWords(a, b);
  // One shared word alone (\"scrap\" in \"Calgary Scrap Auto\" and \"Scrap Car Offers\") says only
  // what kind of thing both are, not that one is the other: it counts when it is at least half of
  // both names, never as a hint towards an unrelated name that happens to use it.
  const byShared = shared >= 2 ? shared / Math.max(1, Math.min(wa.size, wb.size)) : shared / Math.max(1, wa.size, wb.size);
  const byGlued = glued.count >= 2 ? glued.cover : glued.count === 1 && glued.low >= 0.5 ? glued.cover : 0;
  const byWords = Math.max(byShared, byGlued);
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

// The closest brands and projects ("Riverside (Jordan) in Harbour Coffee") to a name. A project
// is also found by its other names, and named by its own.
export function closestBrandsAndProjects(db, s, opts) {
  try {
    const brands = db.prepare('SELECT id, name FROM brands ORDER BY sort, id').all().filter((r) => brandInView(r.id)).map((r) => r.name);
    const byName = new Map();
    for (const r of allProjects(db).filter((x) => x.status !== 'finished' && x.name !== 'Other')) {
      for (const n of namesOf(r)) if (!byName.has(n)) byName.set(n, `${r.name} (project in ${r.brand})`);
    }
    const out = closestNames([...brands, ...byName.keys()], s, { ...opts, limit: 50 }).map((n) => byName.get(n) || n);
    return [...new Set(out)].slice(0, opts?.limit ?? 5);
  } catch {
    return [];
  }
}
// A strategy is laid out top down, the way Dr Tamer Shahin, EOS and OKRs teach it:
// values (what the business always does and never does), vision (where it ends up), strategy (the
// few choices that get it there), then goals for 3 years, this year and this quarter, and the
// scorecard (src/goals.js). The older free text (text) stays as standing notes until each point has
// been sorted into those parts or into the process step it governs.
// Strategy: the owner's big picture, held where every run and every page can see it. One standing
// strategy per brand (what that business is for, its goals and the standard its work is judged
// by) plus one for the whole group. The owner states it in words (the Ask box, the Big picture
// chat, a project chat or a task); the assistant records it here with strategy_set, merged into
// what was there, and every task, chat and Ask run for that brand is given it. Memory and
// rulebooks point here rather than keeping their own copy (one fact, one home). Each change is
// kept with the owner's own words, so the history of the thinking survives.
import { closestBrandsAndProjects, GROUP_WORDS, resolveBrandName } from './lookup.js';
import { goalLine, goalsOf, HORIZON_LABELS, scorecardOf, setupGoals, UPKEEP_LABEL } from './goals.js';
import { appClock } from './clock.js';

export const STRATEGY_MAX = 6000;
// rules: the owner's working rules, word for word, each under the process step it governs (a step's own sop
// is a short pointer, so the rules themselves live here, one home per workspace).
export const PART_MAX = { values: 4000, vision: 800, strategy: 3000, rules: 8000 };
export { GROUP_WORDS };
export const GROUP = 0; // brand_id 0 = every business
const now = () => Date.now();

export const STRATEGY_SCHEMA = `
CREATE TABLE IF NOT EXISTS strategies (
  brand_id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  via TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS strategy_history (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL,
  text TEXT NOT NULL,
  owner_words TEXT NOT NULL DEFAULT '',
  via TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS strategy_history_brand ON strategy_history(brand_id, at);
`;

export function setupStrategy(db) {
  db.exec(STRATEGY_SCHEMA);
  for (const t of ['strategies', 'strategy_history']) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    for (const c of ['values_text', 'vision', 'choices', 'rules_text']) if (!cols.includes(c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
  }
  setupGoals(db);
}

// The brands a strategy can be for, read live (the descriptions and refusals list these).
export const brandNames = (db) => db.prepare('SELECT name FROM brands ORDER BY sort, id').all().map((r) => r.name);

// The refusal for a name that is not a brand, the same from every tool that takes one: the live
// brands, and what to do when it is a project.
export function unknownBrand(db, brand) {
  const s = String(brand ?? '').trim();
  const r = resolveBrandName(db, s);
  const p = r?.brand && r.project ? { name: r.project, brand: r.brand.name } : null;
  return new Error(`Unknown brand "${s}"${p ? `: it is a project in ${p.brand}, not a brand` : ''}. Use one of: ${brandNames(db).join(', ')}. ${PROJECT_NOT_BRAND}${p ? ` Next: brand "${p.brand}", project "${p.name}".` : notFound(db, s, r)}`);
}

// What a refusal adds for a name that is no brand and no one project: the projects it
// could mean, else the closest real names.
function notFound(db, s, r) {
  if (r?.ambiguous) return ` "${s}" could be any of: ${r.ambiguous.map((x) => `${x.name} (${x.brand})`).join(', ')}; name the brand.`;
  const near = closestBrandsAndProjects(db, s);
  return near.length ? ` Closest names: ${near.join(', ')}.` : '';
}

export const PROJECT_NOT_BRAND = 'Products, sites and clients (a SaaS, a website, a client) are projects inside a brand, not brands: their standing direction is part of that brand\'s strategy (projects_list shows which brand each project is in).';

// The brand a call names: a brand (name, key, tag slug, or the name with "&"/punctuation
// differences), or the whole group. Reading by a project's name reads its brand's strategy;
// writing by one is refused, because the text replaces the whole brand strategy.
export function strategyScope(db, brand, { write = false } = {}) {
  const s = String(brand ?? '').trim();
  const r = resolveBrandName(db, s);
  if (r?.group) return { brand_id: GROUP, name: 'Whole group' };
  // A project (or several, all in one brand) names its brand: read it, never write it.
  const project = r?.brand && (r.project || (r.projects?.length ? r.projects.join(', ') : null));
  if (r?.brand && !project) return { brand_id: r.brand.id, name: r.brand.name };
  if (r?.brand && !write) return { brand_id: r.brand.id, name: r.brand.name, project };
  if (r?.brand) throw new Error(`"${s}" is a project in ${r.brand.name}, not a brand, so it has no strategy of its own: its standing direction is part of the ${r.brand.name} strategy. Nothing was saved. Next: strategy_get(brand="${r.brand.name}"), merge the change into that whole text, then strategy_set(brand="${r.brand.name}").`);
  throw new Error(`No brand called "${s}". Use one of: ${brandNames(db).join(', ')}; or "group" for every business. ${PROJECT_NOT_BRAND}${notFound(db, s, r)}`);
}

const scopeName = (db, brandId) => (brandId === GROUP ? 'Whole group' : db.prepare('SELECT name FROM brands WHERE id = ?').get(brandId)?.name || `Brand ${brandId}`);
const brandSlug = (db, brandId) => (brandId === GROUP ? 'group' : db.prepare('SELECT slug FROM tags WHERE brand_id = ?').get(brandId)?.slug || `brand-${brandId}`);

function row(db, r, brandId = r?.brand_id) {
  const goals = goalsOf(db, brandId);
  const scorecard = scorecardOf(db, brandId);
  if (!r && !goals.length && !scorecard.length) return null;
  const text = r?.text || '';
  const updated = Math.max(r?.updated_at || 0, ...db.prepare('SELECT updated_at FROM goals WHERE brand_id = ? UNION ALL SELECT updated_at FROM scorecard WHERE brand_id = ?').all(brandId, brandId).map((x) => x.updated_at));
  // length and room_left let an agent merging a change see how much it may add before strategy_set
  // refuses it (agents shaved a few characters per attempt at the cap).
  return {
    brand: scopeName(db, brandId),
    brand_id: brandId,
    slug: brandSlug(db, brandId),
    values: r?.values_text || '',
    vision: r?.vision || '',
    strategy: r?.choices || '',
    rules: r?.rules_text || '',
    goals,
    scorecard,
    text,
    text_is: 'standing notes not yet sorted into values, vision, strategy, rules or goals',
    via: r?.via || '',
    updated_at: updated || Date.now(),
    length: text.length,
    limit: STRATEGY_MAX,
    room_left: Math.max(0, STRATEGY_MAX - text.length),
  };
}

export function getStrategy(db, brandId) {
  return row(db, db.prepare('SELECT * FROM strategies WHERE brand_id = ?').get(brandId), brandId);
}

// Every strategy: the group's first, then the brands in their order (a workspace with only goals
// counts too).
export function listStrategies(db) {
  const ids = [GROUP, ...db.prepare('SELECT id FROM brands ORDER BY sort, id').all().map((b) => b.id)];
  return ids.map((id) => getStrategy(db, id)).filter(Boolean);
}

export function strategyHistory(db, brandId, limit = 5) {
  return db
    .prepare('SELECT * FROM strategy_history WHERE brand_id = ? ORDER BY at DESC, id DESC LIMIT ?')
    .all(brandId, limit)
    .map((h) => ({ values: h.values_text, vision: h.vision, strategy: h.choices, rules: h.rules_text, text: h.text, owner_words: h.owner_words, via: h.via, at: new Date(h.at).toISOString() }));
}

// Write (or, with empty text, clear) one strategy. The text is the whole standing strategy after
// the change (merged by the assistant), not just the new part.
// values, vision and strategy are its parts: each given part replaces that part, a part
// left out stays as it is. text is the older free text (standing notes); left out, it stays.
const clean = (v) => String(v ?? '').replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
export function setStrategy(db, { brand, text, values, vision, strategy, rules, owner_words = '', via = '' } = {}) {
  const scope = strategyScope(db, brand, { write: true });
  const have = db.prepare('SELECT * FROM strategies WHERE brand_id = ?').get(scope.brand_id);
  if ([text, values, vision, strategy, rules].every((x) => x === undefined)) throw new Error('Give at least one of values, vision, strategy, rules or text. Nothing was saved.');
  const parts = { values, vision, strategy, rules };
  for (const [k, v] of Object.entries(parts)) {
    if (v !== undefined && clean(v).length > PART_MAX[k]) throw new Error(`${k} is ${clean(v).length.toLocaleString('en-GB')} characters; the limit is ${PART_MAX[k].toLocaleString('en-GB')}. Keep it to the few points that matter; detail belongs in goals, process steps or tasks. Nothing was saved.`);
  }
  const t = text === undefined ? have?.text || '' : clean(text);
  const vt = values === undefined ? have?.values_text || '' : clean(values);
  const vi = vision === undefined ? have?.vision || '' : clean(vision);
  const ch = strategy === undefined ? have?.choices || '' : clean(strategy);
  const ru = rules === undefined ? have?.rules_text || '' : clean(rules);
  if (t.length > STRATEGY_MAX) {
    throw new Error(`text is ${t.length.toLocaleString('en-GB')} characters; the limit is ${STRATEGY_MAX.toLocaleString('en-GB')}: cut at least ${(t.length - STRATEGY_MAX).toLocaleString('en-GB')} characters in one go (strategy_get shows room_left). Keep the standing goals and the standard work is judged by; detail and rules belong in tasks, project purposes or the rulebook. Send it again shortened, not the same text.`);
  }
  const at = now();
  const v = String(via || '').trim().slice(0, 80);
  const any = t || vt || vi || ch || ru;
  db.transaction(() => {
    if (any) db.prepare('INSERT INTO strategies (brand_id, text, values_text, vision, choices, rules_text, via, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(brand_id) DO UPDATE SET text = excluded.text, values_text = excluded.values_text, vision = excluded.vision, choices = excluded.choices, rules_text = excluded.rules_text, via = excluded.via, updated_at = excluded.updated_at').run(scope.brand_id, t, vt, vi, ch, ru, v, at);
    else db.prepare('DELETE FROM strategies WHERE brand_id = ?').run(scope.brand_id);
    db.prepare('INSERT INTO strategy_history (brand_id, text, values_text, vision, choices, rules_text, owner_words, via, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(scope.brand_id, t, vt, vi, ch, ru, String(owner_words || '').trim().slice(0, 6000), v, at);
  })();
  return { brand: scope.name, cleared: !any, strategy: getStrategy(db, scope.brand_id), changes: db.prepare('SELECT COUNT(*) AS n FROM strategy_history WHERE brand_id = ?').get(scope.brand_id).n };
}

// Whether any strategy changed since a moment (an Ask run that recorded big picture).
export const strategyRecordedSince = (db, since) => !!db.prepare('SELECT 1 FROM strategy_history WHERE at >= ? LIMIT 1').get(since);

// The brands a task or chat belongs to: its brand tags, then its project's brand.
export function brandsOf(db, task) {
  const ids = [];
  if (task?.id) for (const r of db.prepare("SELECT tg.brand_id FROM task_tags x JOIN tags tg ON tg.id = x.tag_id WHERE x.task_id = ? AND tg.kind = 'brand' AND tg.brand_id IS NOT NULL ORDER BY x.pos").all(task.id)) ids.push(r.brand_id);
  const p = task?.project?.slug ? db.prepare('SELECT brand_id FROM projects WHERE slug = ?').get(task.project.slug) : null;
  if (p) ids.push(p.brand_id);
  return [...new Set(ids)];
}

// The strategies a run is given: the group's and each of its brands' (all of them for the big
// picture: pass all=true).
export function strategiesFor(db, task, { all = false } = {}) {
  if (all) return listStrategies(db);
  return [GROUP, ...brandsOf(db, task)].map((id) => getStrategy(db, id)).filter(Boolean);
}

const ukDate = (ms) => new Intl.DateTimeFormat('en-GB', { timeZone: appClock.zone, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(ms));

// One strategy as run instructions: its parts in order, then its goals and scorecard.
export function strategyText(s) {
  const out = [];
  if (s.vision) out.push(`Vision: ${s.vision}`);
  if (s.strategy) out.push(`Strategy (the choices):\n${s.strategy}`);
  if (s.values) out.push(`Values (always and never):\n${s.values}`);
  if (s.rules) out.push(`Working rules (word for word, under the process step each governs; follow the ones for the job in hand):\n${s.rules}`);
  for (const h of ['3y', '1y', 'quarter']) {
    const gs = s.goals.filter((g) => g.horizon === h);
    if (gs.length) out.push(`Goals, ${HORIZON_LABELS[h].toLowerCase()} (id: goal):\n${gs.map((g) => `- ${goalLine(g)}`).join('\n')}`);
  }
  if (s.scorecard.length) out.push(`Scorecard (checked weekly):\n${s.scorecard.map((c) => `- ${c.name}: ${c.current ?? '?'}${c.target != null ? ` of ${c.target}` : ''}${c.unit ? ` ${c.unit}` : ''}${c.as_of ? ` (${c.as_of})` : ''}`).join('\n')}`);
  if (s.text) out.push(`${s.goals.length || s.values || s.rules ? 'Standing notes (not yet sorted into the parts above):\n' : ''}${s.text}`);
  return out.join('\n');
}

// The block of run instructions that carries the strategy, or '' when there is none.
export function strategyBlock(list, owner, baseUrl) {
  if (!list?.length) return '';
  const goals = list.some((s) => s.goals.length);
  return [
    `${owner}'s standing strategy (held in TechTeamUp on each workspace's page, ${baseUrl}/w/<workspace>, the Group's at ${baseUrl}/w/group; judge this work against it, and say so when something asked for or already planned conflicts with it):`,
    ...list.map((s) => `[${s.brand}, updated ${ukDate(s.updated_at)}]\n${strategyText(s)}`),
    goals ? goalRule() : '',
  ].filter(Boolean).join('\n');
}

// Every task and routine serves a goal: the rule each run is given.
export const goalRule = () => `Every task and routine serves one goal of its workspace or the group (by its id above), or keeps things running ("upkeep": maintenance, fixes, admin that serves no goal). Set it when you make the work (task_create goal, task_type_set goal) and keep it right (task_update goal) when the work turns out to serve another; never leave work you file unlinked. Work that serves no goal and is not upkeep is worth questioning before doing it: say so.`;
export const UPKEEP_NAME = UPKEEP_LABEL;

// How any run recognises and records big picture direction. Used by tasks, chats and the Ask box.
export function strategyRule(owner, baseUrl) {
  return `When ${owner} states standing direction (what a business or kind of work is for, its goals, priorities or the standard its work is judged by, meant to guide future work rather than this one job; e.g. "I want you to remember this", "our bigger picture thinking", "moving forward"), it is big picture: record it in TechTeamUp with strategy_set(brand, or "group" for every business; text = the whole standing strategy for that brand after the change, merged with what strategy_get shows, keeping ${owner}'s meaning and key words, short points; owner_words = their words verbatim; via = where they said it). Do not keep it only in your own memory or a skill: those may point to TechTeamUp (that workspace's page, ${baseUrl}/w/<workspace>), never hold a second copy. Then tell them in one line it is now on that workspace's page as its strategy (the Group's page for the whole group), and make sure existing plans, open tasks and routines in that brand get checked against it (a task, unless this run is already doing that).`;
}

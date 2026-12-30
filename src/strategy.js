// A strategy is laid out top down:
// values (what the workspace always does and never does), vision (where it ends up), strategy (the
// few choices that get it there), then goals for 3 years, this year and this quarter, and the
// scorecard (src/goals.js). The older free text (text) stays as standing notes until each point has
// been sorted into those parts or into the process step it governs.
// Strategy: the owner's big picture, held where every run and every page can see it. One standing
// strategy per brand (what that workspace is for, its goals and the standard its work is judged
// by) plus one for the whole group. The owner states it in words (the Ask box, the Big picture
// chat, a project chat or a task); the assistant records it here with strategy_set, merged into
// what was there, and every task, chat and Ask run for that brand is given it. Memory and
// rulebooks point here rather than keeping their own copy (one fact, one home). Each change is
// kept with the owner's own words, so the history of the thinking survives.
import { textMax } from './limits.js';
import { brandInView } from './projectscope.js';
import { closestBrandsAndProjects, GROUP_WORDS, resolveBrandName } from './lookup.js';
import { goalLine, goalsOf, HORIZON_LABELS, scorecardOf, setupGoals, UPKEEP_LABEL } from './goals.js';
import { appClock, formatter } from './clock.js';

export const STRATEGY_MAX = 6000;
// rules: the owner's working rules, word for word, each under the process step it governs (a step's own sop
// is a short pointer, so the rules themselves live here, one home per workspace). Each rule is its own
// row (strategy_rules), added, changed or removed on its own with rule_set, so a workspace's rules have
// no overall limit and one change never rewrites the others. Only a single rule and a step heading
// have a length limit.
const PART_REST = 'keep the few points that matter, and detail belongs in goals, process steps or tasks';
export const PARTS = { values: textMax('values', 4000, { rest: PART_REST }), vision: textMax('vision', 800, { rest: PART_REST }), strategy: textMax('strategy', 3000, { rest: PART_REST }) };
export const NOTES = textMax('text', STRATEGY_MAX, { rest: 'keep the standing goals and the standard work is judged by, and detail and rules belong in tasks, project purposes or rule_set (strategy_get shows room_left)' });
export const RULE = textMax('that rule', 1500, { rest: 'if it is really several rulings, add each with its own rule_set call' });
export const STEP = textMax('the step heading', 200, { rest: 'it names the process step, and the ruling goes in the rule itself' });
export const VIA_MAX = 80;
export { GROUP_WORDS };
export const GROUP = 0; // brand_id 0 = every workspace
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
CREATE TABLE IF NOT EXISTS strategy_rules (
  id INTEGER PRIMARY KEY,
  brand_id INTEGER NOT NULL,
  step TEXT NOT NULL,
  text TEXT NOT NULL,
  pos INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS strategy_rules_brand ON strategy_rules(brand_id, pos);
`;

export function setupStrategy(db) {
  db.exec(STRATEGY_SCHEMA);
  for (const t of ['strategies', 'strategy_history']) {
    const cols = db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);
    for (const c of ['values_text', 'vision', 'choices', 'rules_text']) if (!cols.includes(c)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
  }
  moveRulesToRows(db);
  setupGoals(db);
}

// Rules written as one text before they were held one per row move into rows once, word for word
// and in the same order; the text column is then emptied so the rows are their one home.
function moveRulesToRows(db) {
  const old = db.prepare("SELECT brand_id, rules_text, updated_at FROM strategies WHERE rules_text != ''").all();
  if (!old.length) return;
  db.transaction(() => {
    for (const o of old) {
      if (!db.prepare('SELECT 1 FROM strategy_rules WHERE brand_id = ? LIMIT 1').get(o.brand_id)) {
        insertRules(db, o.brand_id, parseRules(o.rules_text, { lenient: true }), o.updated_at || now());
      }
      db.prepare('UPDATE strategies SET rules_text = ? WHERE brand_id = ?').run('', o.brand_id);
    }
  })();
}

// Rules as text: a heading naming the process step, then its rules one per line starting "- ".
// lenient (moving old text only): a rule before any heading goes under "General" rather than refused.
const oneLine = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();
const ruleText = (v) => oneLine(v).replace(/^[-*\u2022]\s+/, '');
export function parseRules(text, { lenient = false } = {}) {
  const out = [];
  let step = '';
  for (const raw of clean(text).split('\n')) {
    const l = raw.trim();
    if (!l) continue;
    if (/^[-*\u2022]\s/.test(l)) {
      if (!step && !lenient) throw new Error(`The rule "${l.slice(0, 60)}" has no heading above it. Each rule goes under a heading naming the process step it governs (e.g. "Link building > Send free link asks and follow-ups"). Nothing was saved.`);
      out.push({ step: step || 'General', text: ruleText(l) });
    } else step = oneLine(l);
  }
  return out;
}

// The rules as one text, the way runs and pages read them: each step once, in the order its first
// rule was added, its rules under it.
export function composeRules(list) {
  const steps = [];
  const by = new Map();
  for (const r of list) {
    if (!by.has(r.step)) {
      by.set(r.step, []);
      steps.push(r.step);
    }
    by.get(r.step).push(r.text);
  }
  return steps.map((s) => `${s}\n${by.get(s).map((t) => `- ${t}`).join('\n')}`).join('\n\n');
}

export const rulesOf = (db, brandId) => db.prepare('SELECT id, step, text, pos FROM strategy_rules WHERE brand_id = ? ORDER BY pos, id').all(brandId);

function insertRules(db, brandId, list, at) {
  const ins = db.prepare('INSERT INTO strategy_rules (brand_id, step, text, pos, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)');
  list.forEach((r, i) => ins.run(brandId, r.step, r.text, i + 1, at, at));
}

// Renumber a workspace's rules in this order (steps kept together).
function renumber(db, brandId, rows) {
  const steps = [];
  for (const r of rows) if (!steps.includes(r.step)) steps.push(r.step);
  const up = db.prepare('UPDATE strategy_rules SET pos = ? WHERE id = ?');
  let n = 0;
  for (const s of steps) for (const r of rows.filter((x) => x.step === s)) up.run(++n, r.id);
}

function checkRule(step, text) {
  if (!text) throw new Error(`A rule needs its text (the ruling, word for word, ${RULE.most}). Nothing was saved.`);
  RULE.check(text);
  realText(text, 'rule');
  if (!step) throw new Error(`A rule needs its step: the heading (${STEP.most}) naming the process step it governs (e.g. "Link building > Send free link asks and follow-ups"). Nothing was saved.`);
  STEP.check(step);
}

// Replace every rule of a workspace with this list (the whole-text route), keeping the id of each
// rule whose step and words are unchanged.
function replaceRules(db, brandId, list, at) {
  for (const r of list) checkRule(r.step, r.text);
  const have = rulesOf(db, brandId);
  const used = new Set();
  const keep = [];
  for (const r of list) {
    const same = have.find((h) => !used.has(h.id) && h.step === r.step && h.text === r.text);
    if (same) {
      used.add(same.id);
      keep.push(same);
    } else {
      const id = db.prepare('INSERT INTO strategy_rules (brand_id, step, text, pos, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)').run(brandId, r.step, r.text, at, at).lastInsertRowid;
      keep.push({ id, step: r.step, text: r.text });
    }
  }
  for (const h of have) if (!used.has(h.id)) db.prepare('DELETE FROM strategy_rules WHERE id = ?').run(h.id);
  renumber(db, brandId, keep);
}

// The brands a strategy can be for, read live (the descriptions and refusals list these).
export const brandNames = (db) => db.prepare('SELECT id, name FROM brands WHERE archived_at IS NULL ORDER BY sort, id').all().filter((r) => brandInView(r.id)).map((r) => r.name);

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

export const PROJECT_NOT_BRAND = '"brand" in these tools means a workspace. Anything not listed as one (a product, a website, a client, an event) is a project inside a workspace, not a brand: its standing direction is part of that workspace\'s strategy (projects_list shows which workspace each project is in).';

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
  throw new Error(`No brand called "${s}". Use one of: ${brandNames(db).join(', ')}; or "group" for every workspace. ${PROJECT_NOT_BRAND}${notFound(db, s, r)}`);
}

const scopeName = (db, brandId) => (brandId === GROUP ? 'Whole group' : db.prepare('SELECT name FROM brands WHERE id = ?').get(brandId)?.name || `Brand ${brandId}`);
const brandSlug = (db, brandId) => (brandId === GROUP ? 'group' : db.prepare('SELECT slug FROM tags WHERE brand_id = ?').get(brandId)?.slug || `brand-${brandId}`);

function row(db, r, brandId = r?.brand_id) {
  const goals = goalsOf(db, brandId);
  const scorecard = scorecardOf(db, brandId);
  const rules = rulesOf(db, brandId);
  if (!r && !goals.length && !scorecard.length && !rules.length) return null;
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
    rules: composeRules(rules),
    rule_list: rules.map(({ id, step, text }) => ({ id, step, text })),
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
// A part is replaced whole, so a call made to try the tool, or text merged from an old copy, would lose
// the owner's lines without a word. The lines that would go are named and nothing is saved until the
// call says how many go; that number is only in the refusal, so it can't be sent without reading it.
const PLACEHOLDER = /^(?:[-*\u2022]\s*)?(?:x{1,3}|tests?|testing|probe|placeholder|todo|tbd|text|string|\.{3}|<<.*>>|\{\{.*\}\}|\$\w+|@?[~.]?\/\S+|@\S+\.\w+)[.!]*$/i;
const realText = (v, name) => {
  if (PLACEHOLDER.test(String(v ?? '').trim())) throw new Error(`"${String(v).trim().slice(0, 60)}" looks like a placeholder, not the ${name} itself, and this tool saves what it is given at once. Send the words themselves. Nothing was saved.`);
};
const linesOf = (v) => String(v || '').split('\n').map(oneLine).filter(Boolean);
function linesGoing(before, after) {
  const left = new Map();
  for (const l of linesOf(after)) left.set(l, (left.get(l) || 0) + 1);
  return linesOf(before).filter((l) => {
    const n = left.get(l) || 0;
    if (n) left.set(l, n - 1);
    return !n;
  });
}
function checkGoing(name, parts, said) {
  const going = parts.flatMap(([part, before, after]) => linesGoing(before, after).map((l) => `${part}: ${l}`));
  if (!going.length || Number(said) === going.length) return;
  const some = going.slice(0, 12).map((l) => `- ${l.length > 220 ? `${l.slice(0, 220)}...` : l}`).join('\n');
  throw new Error(`Nothing was saved. This would take ${going.length} line${going.length === 1 ? '' : 's'} out of ${name}'s strategy, or reword ${going.length === 1 ? 'it' : 'them'}:\n${some}${going.length > 12 ? `\n(and ${going.length - 12} more)` : ''}\nIf that wasn't meant, read strategy_get again and add your change to what is there now. If the owner wants every one of these gone or reworded, send the same call with lines_going: ${going.length}.`);
}

export function setStrategy(db, { brand, text, values, vision, strategy, rules, owner_words = '', via = '', lines_going } = {}) {
  const scope = strategyScope(db, brand, { write: true });
  const have = db.prepare('SELECT * FROM strategies WHERE brand_id = ?').get(scope.brand_id);
  if ([text, values, vision, strategy, rules].every((x) => x === undefined)) throw new Error('Give at least one of values, vision, strategy, rules or text. Nothing was saved.');
  for (const [k, v] of Object.entries({ values, vision, strategy })) if (v !== undefined) PARTS[k].check(clean(v));
  const t = text === undefined ? have?.text || '' : clean(text);
  const vt = values === undefined ? have?.values_text || '' : clean(values);
  const vi = vision === undefined ? have?.vision || '' : clean(vision);
  const ch = strategy === undefined ? have?.choices || '' : clean(strategy);
  const ruleList = rules === undefined ? null : parseRules(rules);
  if (ruleList) for (const r of ruleList) checkRule(r.step, r.text);
  NOTES.check(t);
  for (const [k, x] of Object.entries({ text, values, vision, strategy, rules })) if (x !== undefined) realText(x, k);
  checkGoing(scope.name, [
    ['text', have?.text, t],
    ['values', have?.values_text, vt],
    ['vision', have?.vision, vi],
    ['strategy', have?.choices, ch],
    ...(ruleList ? [['rules', rulesOf(db, scope.brand_id).map((r) => `${r.step} | ${r.text}`).join('\n'), ruleList.map((r) => `${r.step} | ${r.text}`).join('\n')]] : []),
  ], lines_going);
  const at = now();
  const v = String(via || '').trim().slice(0, VIA_MAX);
  let any = false;
  db.transaction(() => {
    if (ruleList) replaceRules(db, scope.brand_id, ruleList, at);
    const ru = composeRules(rulesOf(db, scope.brand_id));
    any = !!(t || vt || vi || ch || ru);
    if (any) db.prepare("INSERT INTO strategies (brand_id, text, values_text, vision, choices, rules_text, via, updated_at) VALUES (?, ?, ?, ?, ?, '', ?, ?) ON CONFLICT(brand_id) DO UPDATE SET text = excluded.text, values_text = excluded.values_text, vision = excluded.vision, choices = excluded.choices, via = excluded.via, updated_at = excluded.updated_at").run(scope.brand_id, t, vt, vi, ch, v, at);
    else db.prepare('DELETE FROM strategies WHERE brand_id = ?').run(scope.brand_id);
    history(db, scope.brand_id, { t, vt, vi, ch, ru }, owner_words, v, at);
  })();
  return { brand: scope.name, cleared: !any, strategy: getStrategy(db, scope.brand_id), changes: db.prepare('SELECT COUNT(*) AS n FROM strategy_history WHERE brand_id = ?').get(scope.brand_id).n };
}

// Each change is kept whole (every part as it stood after it), with the owner's words.
function history(db, brandId, { t, vt, vi, ch, ru }, words, via, at) {
  db.prepare('INSERT INTO strategy_history (brand_id, text, values_text, vision, choices, rules_text, owner_words, via, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(brandId, t, vt, vi, ch, ru, String(words || '').trim(), via, at);
}

// Add, change or remove ONE working rule, leaving every other rule as it is.
// Add: step + text (a step heading that matches an existing one, ignoring case and spacing, uses that
// heading). Change: id + the new text and/or step (a new step moves it to the end of that step).
// Remove: id + remove.
const stepKey = (s) => oneLine(s).toLowerCase();
export function setRule(db, { brand, id, step, text, remove = false, owner_words = '', via = '' } = {}) {
  const scope = strategyScope(db, brand, { write: true });
  const b = scope.brand_id;
  const have = rulesOf(db, b);
  const at = now();
  const v = String(via || '').trim().slice(0, VIA_MAX);
  const named = (s) => {
    const k = stepKey(s);
    return have.find((h) => stepKey(h.step) === k)?.step || oneLine(s);
  };
  let rule = null;
  let removed = null;
  const mine = (n) => {
    const r = have.find((h) => h.id === Number(n));
    if (!r) throw new Error(`No rule ${n} in ${scope.name}'s working rules. strategy_get(brand="${scope.name}") lists them with their ids in rule_list. Nothing was saved.`);
    return r;
  };
  db.transaction(() => {
    if (remove) {
      if (id === undefined || id === null) throw new Error('To remove a rule give its id (strategy_get rule_list). Nothing was saved.');
      removed = mine(id);
      db.prepare('DELETE FROM strategy_rules WHERE id = ?').run(removed.id);
    } else if (id !== undefined && id !== null) {
      const r = mine(id);
      const s = step === undefined ? r.step : named(step);
      const t = text === undefined ? r.text : ruleText(text);
      checkRule(s, t);
      if (s === r.step && t === r.text) throw new Error(`Rule ${r.id} already reads that, under that step. Nothing was saved.`);
      db.prepare('UPDATE strategy_rules SET step = ?, text = ?, updated_at = ? WHERE id = ?').run(s, t, at, r.id);
      if (s !== r.step) renumber(db, b, [...have.filter((h) => h.id !== r.id), { ...r, step: s }]);
      rule = { id: r.id, step: s, text: t };
    } else {
      const s = named(step);
      const t = ruleText(text);
      checkRule(s, t);
      if (String(text).includes('\n')) throw new Error('One rule per call: that text has several lines. Add each rule with its own rule_set call. Nothing was saved.');
      const dup = have.find((h) => h.step === s && h.text === t);
      if (dup) throw new Error(`That rule is already there (rule ${dup.id}, under "${s}"). Nothing was saved.`);
      const nid = db.prepare('INSERT INTO strategy_rules (brand_id, step, text, pos, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)').run(b, s, t, at, at).lastInsertRowid;
      renumber(db, b, [...have, { id: nid, step: s }]);
      rule = { id: Number(nid), step: s, text: t };
    }
    const cur = db.prepare('SELECT * FROM strategies WHERE brand_id = ?').get(b);
    if (cur) db.prepare('UPDATE strategies SET via = ?, updated_at = ? WHERE brand_id = ?').run(v, at, b);
    else db.prepare("INSERT INTO strategies (brand_id, text, values_text, vision, choices, rules_text, via, updated_at) VALUES (?, '', '', '', '', '', ?, ?)").run(b, v, at);
    const after = db.prepare('SELECT * FROM strategies WHERE brand_id = ?').get(b);
    history(db, b, { t: after.text, vt: after.values_text, vi: after.vision, ch: after.choices, ru: composeRules(rulesOf(db, b)) }, owner_words, v, at);
  })();
  const all = rulesOf(db, b);
  const s = (rule || removed).step;
  return {
    brand: scope.name,
    ...(rule ? { rule } : { removed: { id: removed.id, step: removed.step, text: removed.text } }),
    step_rules: all.filter((r) => r.step === s).map(({ id: i, text: x }) => ({ id: i, text: x })),
    rules_count: all.length,
  };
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

// A strategy as staff's work is given it: what the workspace always and never does, and its working
// rules. Where the workspace is going, its goals and its figures are on its page for admins only, so
// they never reach a member's run or an agent limited to workspaces (which staff can ask anything).
// company: the whole company's own too (sharing on: every task is worked by the same values and rules).
export function forStaff(list, seen, { company = false } = {}) {
  return list
    .filter((s) => (s.brand_id === GROUP ? company : seen?.has(s.brand_id)) && (s.values || s.rules))
    .map((s) => ({ ...s, vision: '', strategy: '', text: '', goals: [], scorecard: [], via: '', length: 0, room_left: undefined, limit: undefined }));
}

const ukDate = (ms) => formatter('en-GB', { timeZone: appClock.zone, day: 'numeric', month: 'short', year: 'numeric' }).format(new Date(ms));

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
export const goalRule = () => `Every task and routine serves one goal of its workspace or the group (by its id above), or another workspace's goal when that is what the work is really for (strategy_get with that workspace's name gives the id, and it is taken with no extra tag), or keeps things running ("upkeep": maintenance, fixes, admin that serves no goal). Set it when you make the work (task_create goal, task_type_set goal) and keep it right (task_update goal) when the work turns out to serve another; never leave work you file unlinked. Work that serves no goal and is not upkeep is worth questioning before doing it: say so.`;
export const UPKEEP_NAME = UPKEEP_LABEL;

// How any run recognises and records big picture direction. Used by tasks, chats and the Ask box.
export function strategyRule(owner, baseUrl) {
  return `When ${owner} states standing direction (what a workspace or kind of work is for, its goals, priorities or the standard its work is judged by, meant to guide future work rather than this one job; e.g. "I want you to remember this", "our bigger picture thinking", "moving forward"), it is big picture: record it in TechTeamUp with strategy_set(brand = the workspace, or "group" for every workspace; text = the whole standing strategy for it after the change, merged with what strategy_get shows, keeping ${owner}'s meaning and key words, short points; owner_words = their words verbatim; via = where they said it). A ruling on how one particular job is done is a working rule: add it with rule_set(brand, step = the process step it governs, text = the ruling with its date, the owner's words kept), one rule per call, never by rewriting the whole rules. Do not keep it only in your own memory or a skill: those may point to TechTeamUp (that workspace's page, ${baseUrl}/w/<workspace>), never hold a second copy. Then tell them in one line it is now on that workspace's page as its strategy (the Group's page for the whole group), and make sure existing plans, open tasks and routines in that workspace get checked against it (a task, unless this run is already doing that).`;
}

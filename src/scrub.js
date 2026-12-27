// Private details out of text that is about to be posted in public (Help & feedback reports to
// the TechTeamUp project on GitHub). Plain functions with nothing of the app's behind them: the app (src/help.js) and the
// relay that posts the reports (relay/functions/api/report.js) both run the same rules, so a report
// is cleaned on the install before it leaves and again by the relay before it is posted.
//
// What goes: email addresses, GitHub @mentions, web links, phone numbers, IP addresses, keys and tokens, task refs
// (ABC-12), and every name the install knows (its people, agents, workspaces, projects, its own web
// address). Each becomes a short placeholder in square brackets, so the report still reads.
import { refPattern } from './refs.js';

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// http(s) links, www. links and bare host names with a path (example.com/x); a bare word with a dot
// (Node.js, v1.2) is left alone.
const LINK = /\b(?:https?:\/\/|www\.)[^\s<>()"'`]+|\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|co|uk|ca|dev|app|ai|xyz|me|info|biz|eu|de|fr|us|au|nz|in)(?:\.[a-z]{2})?\/[^\s<>()"'`]*/gi;
const SECRET = [
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // a JWT
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{12,}/g, // API keys in the sk-... style
  /\b(?:ghp|gho|ghs|ghu|ghr|github_pat)_[A-Za-z0-9_]{12,}/g, // GitHub tokens
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access keys
  /\b[0-9a-f]{32,}\b/gi, // long hex (hashes, keys)
  /\b(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[A-Za-z])[A-Za-z0-9+/_-]{40,}={0,2}/g, // long base64-ish strings
];
const IP = /\b(?:\d{1,3}\.){3}\d{1,3}\b|\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b/gi;
// 7 or more digits, maybe with a leading + and spaces, dots, dashes or brackets between them.
const PHONE = /(?<![\w.])\+?\(?\d[\d\s().-]{6,}\d(?![\w.])/g;
const REF = refPattern((ref) => `\\b${ref}(?:/\\d+)?\\b`, 'g');
// A GitHub @mention (a person, or an org's team): posted by the project's app it would notify them.
const MENTION = /(?<![\w@.])@[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})(?:\/[A-Za-z0-9_.-]+)?/g;

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// names: [{ text, as }] or strings; each is removed wherever it appears as a whole word, any case.
// Short or common words are not taken out on their own (a workspace called 'Me' or 'Home' would
// wreck the sentence), so names under three letters are skipped.
function nameRules(names) {
  const seen = new Set();
  const out = [];
  for (const n of names || []) {
    const text = String(typeof n === 'string' ? n : n?.text || '').trim();
    const as = (typeof n === 'string' ? '' : n?.as) || 'name';
    if (text.length < 3 || seen.has(text.toLowerCase())) continue;
    seen.add(text.toLowerCase());
    out.push({ text, as });
    // A person's first name on its own counts too (Sam Lee -> Sam).
    const first = text.split(/\s+/)[0];
    if (as === 'name' && first !== text && first.length >= 3 && !seen.has(first.toLowerCase())) {
      seen.add(first.toLowerCase());
      out.push({ text: first, as });
    }
  }
  // Longest first, so 'Acme Widgets Ltd' goes before 'Acme Widgets'.
  return out.sort((a, b) => b.text.length - a.text.length).map(({ text, as }) => ({ re: new RegExp(`(?<![\\w])${escapeRe(text)}(?![\\w])`, 'gi'), as }));
}

export function scrub(text, { names = [] } = {}) {
  let s = String(text ?? '');
  s = s.replace(EMAIL, '[email]');
  s = s.replace(MENTION, '[mention]');
  s = s.replace(LINK, '[link]');
  for (const re of SECRET) s = s.replace(re, '[secret]');
  s = s.replace(IP, '[address]');
  // dates and times are not phone numbers (2026-12-03, 03.12.2026 14:05)
  s = s.replace(PHONE, (m) => ((m.match(/\d/g) || []).length >= 7 && !/^\s*(\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{2,4})\b/.test(m) ? '[phone]' : m));
  s = s.replace(REF(), '[task]');
  for (const { re, as } of nameRules(names)) s = s.replace(re, `[${as}]`);
  return s;
}

// What was taken out, for the record on the install (never the values themselves).
export function scrubbedKinds(before, after) {
  const kinds = new Set();
  for (const m of String(after).matchAll(/\[(email|mention|link|secret|address|phone|task|name|workspace|project|agent|site)\]/g)) if (!String(before).includes(m[0])) kinds.add(m[1]);
  return [...kinds];
}

// Passwords, codes, card numbers and keys kept out of the approvals record (src/gated.js), which nobody can change
// afterwards. By what they are called and what they look like, so one with no name beside it can still be missed.

const LOGIN = String.raw`pass(?:word|wd|code|phrase)|pwd|pin|otp|totp|cvv2?|cvc2?|(?:one[ -]?time|verification|security|sign[ -]?in|log[ -]?in|login|2fa|recovery|backup)[ _-]?code|(?:api|secret|private|access)[ _-]?key|(?:client|app|shared)?[ _-]?secret`;
const TOKEN = String.raw`token|session(?:[ _-]?id)?|authori[sz]ation|auth|signature|sig|csrf|xsrf|nonce|credential`;
// name: value, name=value, "name":"value", with the value in quotes read to the closing one
const named = (names) => new RegExp(String.raw`(?<![A-Za-z])((?:[\w-]{0,40}[_-]|[a-z]{0,20})(?:${names})(?:\\?["'])?\s*[:=]\s*)(?:(\\?["'])([^]*?)(?:\2|$)|(?:(?:Bearer|Basic)\s+)?([^\s"'&,;<>}]+))`, 'gis');
const LOGINS = named(LOGIN);
const ANY = named(`${LOGIN}|${TOKEN}`);
const SAID = new RegExp(String.raw`(?<![A-Za-z])((?:${LOGIN}) (?:is|was|will be) )["']?([^\s"',;<>]*\d[^\s"',;<>]*)`, 'gi');
const LOOKS = [
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g,
  /\b(?:sk|pk|rk|whsec|ghp|gho|ghs|ghu|ghr|github_pat|xox[abprs]|glpat|shpat|shpss)[_-][\w-]{12,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[^]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:Bearer|Basic)\s+[\w.~+/=-]{8,}/g,
  /\b[0-9a-f]{32,}\b/gi,
  /(?<![\w-])(?=[\w-]*[a-z])(?=[\w-]*[A-Z])(?=[\w-]*\d)[\w-]{40,}/g,
];
const CARD = /(?<!\d)[2-6](?:[ -]?\d){14,15}(?!\d)/g;
export const HIDDEN = '[hidden]';

const isCard = (s) => {
  const d = [...s.replace(/\D/g, '')].reverse().map(Number);
  return d.reduce((n, x, i) => n + (i % 2 ? (x * 2 > 9 ? x * 2 - 9 : x * 2) : x), 0) % 10 === 0;
};
const real = (keys) => keys.filter((k) => k.length >= 6 && !HIDDEN.includes(k));

// Every one in it, taken out. keys: the ones the app holds, so theirs go wherever they turn up.
// plain: a value that is only code saying where one is kept, or that there is none, which may stay.
// found: a Set given each value taken out by its name, to take out wherever else it turns up.
export function hide(text, keys = [], { plain = null, found = null } = {}) {
  let s = String(text ?? '');
  for (const k of real(keys)) s = s.split(k).join(HIDDEN);
  s = s.replace(ANY, (m, name, q, quoted, bare) => {
    if ((q && !quoted) || plain?.test(quoted ?? bare ?? '')) return m;
    found?.add(quoted ?? bare);
    return `${name}${q || ''}${HIDDEN}${q || ''}`;
  }).replace(SAID, (m, before, v) => {
    found?.add(v);
    return before + HIDDEN;
  });
  for (const re of LOOKS) s = s.replace(re, HIDDEN);
  return s.replace(CARD, (m) => (isCard(m) ? HIDDEN : m));
}
export const hideIn = (v, keys) => (typeof v === 'string' ? hide(v, keys)
  : Array.isArray(v) ? v.map((x) => hideIn(x, keys))
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'hash' ? x : hideIn(x, keys)])) : v);

// One a person must not be asked to approve: a login or a card, never a site's own form token.
export function carriesLogin(field, text, keys = []) {
  const s = String(text ?? '');
  if (real(keys).some((k) => s.includes(k)) || new RegExp(`(?:^|[_-])(?:${LOGIN})$`, 'i').test(field)) return true;
  if ([...s.matchAll(LOGINS)].some((m) => /[\d!@#$%^*?+]/.test(m[3] ?? m[4] ?? '')) || s.search(SAID) >= 0) return true;
  return (s.match(CARD) || []).some(isCard);
}

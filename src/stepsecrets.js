// Passwords and keys kept out of the steps shown on a task, for everyone who can open it: what a step was given,
// what came back, its line in the list and the live updates. The agent's own history is not changed. By what they
// are called and what they look like (src/recordsecrets.js), plus the ways a command line carries one, so an
// ordinary code is sometimes hidden too and one that looks like nothing can still be missed.
import { HIDDEN, hide } from './recordsecrets.js';

// true, null, $API_KEY, process.env.API_KEY: no secret in them, and a step reads better with them.
const PLAIN = /^(?:true|false|null|undefined|none|yes|no|\*+|\$\{?[A-Z][A-Z0-9_]*\}?|(?:process\.env|os\.environ|import\.meta\.env)[\w.[\]'"]*)$/i;
const IN_LINK = /\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:/@"'\\]{0,100}:)([^\s@"'\\]{1,300})(?=@)/gi;
const FLAG = /((?:^|[\s"'])--?(?:[a-z]{1,20}-)?(?:password|passwd|pass|passphrase|token|secret|api-?key|access-?key)(?:\s+|=)\\?["']?)([^\s"'\\]+)/gi;
const SSHPASS = /(\bsshpass\s+-p\s*\\?["']?)([^\s"'\\]+)/g;
const CURL_USER = /(\bcurl\b[^\n]{0,400}?\s(?:-u|--user)\s*\\?["']?[^\s:"'\\]{1,100}:)([^\s"'\\]+)/g;
// "password Teapot-91x accepted": said without 'is', so only what has letters and digits both.
const SAID_BARE = /(\b(?:password|passcode|passphrase|secret|api key)\s+["']?)((?=[^\s"',;]*[a-z])(?=[^\s"',;]*\d)[^\s"',;<>()]{6,})/gi;
const PASS_VAR = /(\b(?:[A-Z0-9]+_)*PASS=\\?["']?)([^\s"'\\]+)/g;

// known: the values already taken out of the same task's steps (a Set). They go wherever they turn up again, and
// any new one is added, so a password given in a command is not read out by the answer to it.
const again = (v) => typeof v === 'string' && v.length >= 6 && /\d/.test(v) && !v.includes(HIDDEN) && !PLAIN.test(v);
export function hideInStep(text, known = null) {
  let s = String(text ?? '');
  if (s.length < 4) return s;
  const found = new Set();
  for (const re of [IN_LINK, FLAG, SSHPASS, CURL_USER, SAID_BARE, PASS_VAR]) {
    s = s.replace(re, (m, before, v) => {
      if (PLAIN.test(v)) return m;
      found.add(v);
      return before + HIDDEN;
    });
  }
  s = hide(s, [], { plain: PLAIN, found });
  if (known) for (const v of found) if (again(v) && known.size < 200) known.add(v);
  for (const v of new Set([...found, ...(known || [])])) if (again(v)) s = s.split(v).join(HIDDEN);
  return s;
}

// The same history is drawn again and again, and each reading of it gets its own copies of the calls (timeline.js
// finish), so what is worked out for a call is kept by the reader's own one that they were copied from.
const copied = new WeakMap();
export const copyOf = (copy, of) => (copied.set(copy, of), copy);
export const sameCall = (c) => copied.get(c) || c;

// A call as it may be shown, kept for as long as it says the same.
const shown = new WeakMap();
export function shownCall(c) {
  const had = shown.get(sameCall(c));
  if (had && had.of === c.result && had.given === c.args && had.line === c.preview) return had;
  const known = new Set();
  const read = () => [Object.keys(c.args || {}).length ? hideInStep(JSON.stringify(c.args, null, 2), known) : '', c.result == null ? null : hideInStep(c.result, known), hideInStep(c.preview, known)];
  read(); // once to find them all, then again so one named only in the answer goes from the question too
  const [args, result, preview] = read();
  const now = { of: c.result, given: c.args, line: c.preview, args, result, preview };
  shown.set(sameCall(c), now);
  return now;
}

// The words about a step (its label, why it failed, what was said before it) as they may be shown, kept with its
// first call.
const words = new WeakMap();
export function shownWords(c, text) {
  if (!c) return hideInStep(text);
  const key = sameCall(c);
  let had = words.get(key);
  if (!had || had.size > 12) words.set(key, (had = new Map()));
  const s = String(text ?? '');
  if (!had.has(s)) had.set(s, hideInStep(s));
  return had.get(s);
}

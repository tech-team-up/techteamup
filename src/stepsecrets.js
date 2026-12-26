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

// A call as it may be shown. Kept per call: the same history is drawn again and again.
const shown = new WeakMap();
export function shownCall(c) {
  const had = shown.get(c);
  if (had && had.of === c.result) return had;
  const known = new Set();
  const read = () => [Object.keys(c.args || {}).length ? hideInStep(JSON.stringify(c.args, null, 2), known) : '', c.result == null ? null : hideInStep(c.result, known), hideInStep(c.preview, known)];
  read(); // once to find them all, then again so one named only in the answer goes from the question too
  const [args, result, preview] = read();
  const now = { of: c.result, args, result, preview };
  shown.set(c, now);
  return now;
}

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
const PASS_VAR = /(\b(?:[A-Z0-9]+_)*PASS=\\?["']?)([^\s"'\\]+)/g;

export function hideInStep(text) {
  let s = String(text ?? '');
  if (s.length < 4) return s;
  for (const re of [IN_LINK, FLAG, SSHPASS, CURL_USER, PASS_VAR]) s = s.replace(re, (m, before, v) => (PLAIN.test(v) ? m : before + HIDDEN));
  return hide(s, [], { plain: PLAIN });
}

// A call as it may be shown. Kept per call: the same history is drawn again and again.
const shown = new WeakMap();
export function shownCall(c) {
  const had = shown.get(c);
  if (had && had.of === c.result) return had;
  const args = Object.keys(c.args || {}).length ? hideInStep(JSON.stringify(c.args, null, 2)) : '';
  const now = { of: c.result, args, result: c.result == null ? null : hideInStep(c.result), preview: hideInStep(c.preview) };
  shown.set(c, now);
  return now;
}

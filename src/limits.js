// How long a text, or how many of something, an agent's call may give. One limit is made once, here, and
// both sides read it: the field's description (says), so the agent knows before it writes, and the
// refusal (check), which gives what was sent, the limit, how much to cut and where the rest goes. Said
// only in the refusal, every agent had to be refused once to learn it.
//
// test/tool-limits.test.js sends every text and list of every tool far too long and fails when one is
// refused, or quietly cut, without its description saying so.
//
// A limit is kept only where it protects something: a button's width, a line read at a glance, a text
// given to every run. A text nobody needs short has none.
import { localeNumber } from './clock.js';

const num = (n) => localeNumber(n);
const sentence = (s) => (s ? ` ${s[0].toUpperCase()}${s.slice(1)}.` : '');
export const SEND_AGAIN = 'Send it again changed, not the same text.';
export const NOT_APPLIED = 'Nothing in this update was applied';

// most: the limit alone, for a refusal that asks for the field. An agent keeps the tools it read when it
// started, so for a field newer than its copy that refusal is the only place it can learn the limit.
// rest: where what doesn't fit goes, as words that end a sentence ("the detail goes in context").
// none: what the refusal opens with. fail: makes the error, for a module with its own kind.
export function textMax(field, max, { rest = '', none = 'Nothing was saved', fail = (m) => new Error(m) } = {}) {
  const most = `${num(max)} characters at most`;
  return {
    max,
    most,
    says: `${most}${rest ? `; ${rest}` : ''}`,
    // as: the field in this place, when there are several ("question 2").
    check(text, as = field) {
      const n = String(text).length;
      if (n > max) throw fail(`${none}: ${as} is ${num(n)} characters; the limit is ${num(max)}: cut at least ${num(n - max)} characters.${sentence(rest)} ${SEND_AGAIN}`);
    },
  };
}

export function countMax(field, max, { of = 'items', rest = '', none = 'Nothing was saved', fail = (m) => new Error(m) } = {}) {
  return {
    max,
    says: `${num(max)} ${of} at most${rest ? `; ${rest}` : ''}`,
    check(list, as = field) {
      const n = list.length;
      if (n > max) throw fail(`${none}: ${as} has ${num(n)} ${of}; the limit is ${num(max)}: leave out at least ${num(n - max)}.${sentence(rest)} ${SEND_AGAIN}`);
    },
  };
}

// For a text that is taken at any length and kept only up to max: said in its description.
export const cutAt = (max) => `Kept to ${num(max)} characters: anything after that is cut off.`;

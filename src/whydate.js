// What a date set by an agent rests on. An agent that books its own work for next week, or holds a task until
// then, often could do the work today: nothing outside had set the date. So a one-off job (task_repeat) or a
// pause with an end (task_pause) further off than FAR_HOURS is refused until it says what fixes its date.
// That line (fixed_by) is shown wherever the wait is. A date a person sets themselves in the app asks nothing.
import { textMax } from './limits.js';
import { ukWhen } from './pause.js';

export const FAR_HOURS = 36;

// Said once in the run rules, and in the same words by the tools and their refusals.
export const DATE_RULE = `A date more than ${FAR_HOURS} hours ahead must rest on something outside: a named party's own date, a real event, the owner's words (quoted), an outside limit, or a test that has to run its length. If nothing outside fixes it, do the work now. If only the last step is fixed, do everything before it now and book only that step.`;

const EXAMPLE = '"Acme opens bookings on 3 March"';
export const FIXED_BY = textMax('fixed_by', 100, { rest: 'it is one short line, and the detail goes with the work itself', none: 'Nothing was set' });
export const fixedByField = (when) => `${when}, needed when that is more than ${FAR_HOURS} hours ahead: what outside fixes the date, e.g. ${EXAMPLE}. Shown to people beside the date. ${FIXED_BY.says}.`;

// Words that say nothing outside fixes it.
const NO_REASON = /^(?:nothing|none|no(?:body| one| reason)?|n\/?a|not sure|unknown|tb[cd]|(?:just |only )?(?:our|my) (?:own )?(?:choice|decision|pick|plan|preference)|(?:we|i) (?:just )?(?:chose|picked|decided)(?: (?:it|this|that))?)$/i;

// An agent keeps the tools it read when it started, so one from before fixed_by can give it as a last line of
// the text it does have. Returns that text without the line, and the reason.
const LINE = /(?:^|\n)[ \t]*Date fixed by:[ \t]*([^\n]*)\s*$/i;
export function reasonIn(text) {
  const m = LINE.exec(String(text ?? ''));
  return m ? { text: String(text).slice(0, m.index).trimEnd(), reason: m[1] } : { text, reason: '' };
}

const tidy = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().replace(/\.$/, '');

// The reason for a date an agent gives, tidied, or the refusal. none: what the refusal opens with; field: the
// text the line above can go in.
export function whatFixes(given, at, { nowMs = Date.now(), none, field }) {
  const reason = tidy(given);
  FIXED_BY.check(reason);
  const real = !!reason && !NO_REASON.test(reason);
  if (at - nowMs > FAR_HOURS * 3600_000 && !real) {
    throw Object.assign(new Error(`${none}: ${ukWhen(at, nowMs)} is more than ${FAR_HOURS} hours ahead, and ${reason ? `"${reason}" isn't something outside that fixes it` : 'nothing says what fixes it'}. ${DATE_RULE} When something outside does fix it, send this again with fixed_by saying what (${FIXED_BY.most}), e.g. ${EXAMPLE}. If your copy of this tool has no fixed_by, end ${field} with a line "Date fixed by: ..." instead (${FIXED_BY.most}).`), { answer: true });
  }
  return real ? reason : '';
}

// The line people see.
export const whyLine = (reason) => (reason ? `Why then: ${reason}` : '');

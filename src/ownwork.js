// What a task waits on that is our own work (a routine, a test, a usage limit), not an outside party.
//
// The line names who or what is waited on FIRST ("Acme to approve our application and send the
// invite"), so only that opening is judged: the words before what they are to do, or before any more
// detail. Words like "our ... check" or "our ... send" further on say what the outside party does with
// something of ours, and never make the wait ours.

// Things of ours a task can wait on. They count when the opening ends with one: "our test" is ours,
// "our test supplier" is a supplier.
const WORK = '(?:routine|job|cron|run|test|build|worker|helper|script|send|queue|limit|allowance|session|check|process)s?';
// Where the opening stops: what they are to do, more detail, or a new clause.
const STOP = /:(?!\d)|[,;()[\]\u2013\u2014]|\s-\s|\.\s|\s(?:to|for|on|at|in|by|from|with|of|about|before|after|until|so|then|and|or|which|that|is|are|was|has|will)\b/i;
// "The result of our test", "Monday's run of our routine": what follows "of" is what is waited on.
const PART = /^(?:the\s+)?(?:(?:next|last|first|final|full|tonight's|tomorrow's|today's|(?:mon|tues|wednes|thurs|fri|satur|sun)day's)\s+)*(?:results?|outcome|output|end|finish|completion|rest|start|run)\s+(?:of|from)\s+/i;
// What our own work does by itself, after its name: "our nightly job finishing".
const DOES = /\s+(?:results?|outcome|output|resets?|resetting|window|slot|ends?|ending|finish(?:es|ing)?|complet(?:es|ing|ion)|runs?|running)$/i;
const OURS = new RegExp(`^(?:our|my|own)\\b(?:\\s+[\\w:-]+){0,3}?\\s+${WORK}$`, 'i');
// Work that is ours without saying so. Not a named company's: "Acme's next run" is Acme's.
const PLAIN = /^(?:[Tt]he |[Aa]n? |[Tt]his )?(?:[a-z][\w'-]* ){0,2}?(?:[Nn]ext run|[Pp]aper test)$/;
const LIMIT = /\b(?:usage|weekly|session)\s+limits?$/i;
// The AI tools we work with: on their own, or with their work or limits. "Claude Dupont" is a person.
const TOOL = new RegExp(`^(?:claude|codex)(?:\\s+(?:code|main))?(?:'s)?(?:(?:\\s+[\\w-]+){0,2}?\\s+(?:${WORK}|usage|quota|capacity|login))?$`, 'i');
// Someone outside who does it, named after our thing: "our app build, in review with Apple".
const BY = /\b(?:from|with|by) (?:the )?([A-Z][\w'-]*)/g;
const NOT_WHO = /^(?:(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?|jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|christmas|claude|codex)$/i;

// Said in the refusal and in task_update's description of waiting_on.
export const PARTY_FIRST = 'put them first and then what they are to do, e.g. "Acme Supplies to approve our test order"';

export function isOwnWork(line) {
  const text = String(line || '').replace(/[\u2018\u2019]/g, "'").replace(/\s+/g, ' ').trim()
    .replace(/^waiting (?:on|for) /i, '').replace(PART, '');
  let head = text.split(STOP)[0].trim();
  while (DOES.test(head) && !PLAIN.test(head)) head = head.replace(DOES, '');
  if (!(OURS.test(head) || PLAIN.test(head) || LIMIT.test(head) || TOOL.test(head))) return false;
  return ![...text.matchAll(BY)].some(([, who]) => !NOT_WHO.test(who));
}

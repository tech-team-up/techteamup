// Display names: the account owner's own name (My settings) and the main agent's (Admin settings >
// Agents). Both are read from the database each time they are used (readNamesFrom), so a change shows
// at once; until then, and with none given, they read as below.
const reads = { owner: () => '', assistant: () => '' };
export const names = {
  get owner() {
    return reads.owner() || 'the owner';
  },
  get assistant() {
    return reads.assistant() || 'Assistant';
  },
  baseUrl: '',
};

export function setNames({ baseUrl } = {}) {
  if (baseUrl) names.baseUrl = baseUrl;
}

// Where the names come from: functions returning the current name ('' when none).
export function readNamesFrom({ owner, assistant } = {}) {
  if (owner) reads.owner = owner;
  if (assistant) reads.assistant = assistant;
}

// Task refs (SYS-12, SYS-12/1) are never shown: a known one reads as the task's title.
export function refsToTitles(text, title) {
  return String(text ?? '').replace(/\b([A-Z]{2,5}-\d+)(?:\/\d+)?\b/g, (m, ref) => {
    const t = title(ref);
    return t ? `“${t}”` : m;
  });
}

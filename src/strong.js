// The stronger model an install keeps for the work that matters most (STRONG_MODEL). A task marked for
// it has every turn started on that model; everything else runs on the agent's usual one. Whoever files
// the task marks it, the agent can mark it later once it sees what the work is, and an owner can change
// it on the task's page. With no STRONG_MODEL set nothing about it shows and no tool offers it.
//
// The agent falls back by itself when the model is at its limit or down (its own fallback settings), so
// work never stops for it. The app then reads which model really answered (runtime on the finished run),
// says so on the task, and tells the next turn to check again what the other model did.

const pretty = (id) => id.split('/').pop().split('-').map((w) => (/^\d+$/.test(w) ? w : w[0].toUpperCase() + w.slice(1))).join(' ').replace(/(\d) (?=\d)/g, '$1.');

export function readStrong(env) {
  const id = String(env.STRONG_MODEL || '').trim();
  if (!id) return null;
  return { id, provider: String(env.STRONG_PROVIDER || '').trim(), name: String(env.STRONG_NAME || '').trim() || pretty(id) };
}

let current = readStrong(process.env);
export const strongModel = () => current;
// For tests, and for an install that reads its settings later.
export const setStrongModel = (env) => (current = env ? readStrong(env) : null);
export const modelName = (id) => (current && id === current.id ? current.name : pretty(String(id || 'another model')));

// How to tell which work it is for. Said once here, for the tool fields, the Ask box and the run rules.
export const STRONG_JUDGE = "Judge by what a mistake in the work could do, never by the words in the title: lose or misdirect money, get tax, insurance, a contract or another legal duty wrong, expose people's data or let the wrong person in, harm someone, or do something that can't be undone. Work that only touches such a subject (a typo on a prices page) is not it";

export const strongField = () => `true = this work runs on ${current.name}, the stronger model kept for the work that matters most. ${STRONG_JUDGE}. false = the usual model.`;
export const strongIntake = () => (current ? `Work that matters most runs on ${current.name}, a stronger model: add strong=true to task_create for it. ${STRONG_JUDGE}.` : '');
export const strongRule = (task) => {
  if (!current) return '';
  return task.strong
    ? `This task is marked as work that matters most, so its turns run on ${current.name}. If it turns out not to be, set task_update(ref "${task.ref}", strong=false).`
    : `This task runs on the usual model. Work that matters most runs on ${current.name}. ${STRONG_JUDGE}. If this task is, or becomes, such work, call task_update(ref "${task.ref}", strong=true) before doing it and end your turn: the next turn starts by itself on ${current.name}.`;
};
export const strongCarryOn = () => `[TechTeamUp] You marked this task as work that matters most, so this turn runs on ${current?.name || 'the stronger model'}. Carry on with it, and check again anything already worked out here that the result rests on.`;
export const missedNote = (model) => `The last turn on this task ran on ${modelName(model)}, because ${current?.name || 'the stronger model'} was not available. Check again the figures, facts and decisions it reached before relying on them.`;

// A routine whose scheduled job is set to that model: its run tasks carry on with it too.
export const onStrongModel = (db, task) => !!current && !!task && (!!task.strong
  || (/^RUN-/i.test(task.ref || '') && !!task.task_type_id && db.prepare('SELECT job_model FROM task_types WHERE id = ?').get(task.task_type_id)?.job_model === current.id));

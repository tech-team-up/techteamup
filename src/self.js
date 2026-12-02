// This app's own agent, as the add-on bridges (runs, usage, routine outcomes) name it: they read every
// agent on the host and report each under an id, and this is the id of the one the app talks to
// (SELF_AGENT in the env file, default 'main'). Any other id is another agent on the same host.
export const selfAgent = { id: 'main' };
export const isSelfAgent = (a) => !a || a === selfAgent.id;
export function setSelfAgent(id) {
  const v = String(id || '').trim().toLowerCase();
  if (/^[a-z][a-z0-9_-]{0,39}$/.test(v)) selfAgent.id = v;
}

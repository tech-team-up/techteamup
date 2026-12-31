// What a limited agent's key may do (Admin settings > Agents: "Workspaces it reaches").
//
// The limit is held here, on the server, for every call made with that agent's own key, or with the
// run key of a member's run given to it. It never rests on what the agent was asked, what it passes,
// or whether it follows its rules: a task outside its workspaces is not found, a tool not listed here
// does not exist for it (so a tool added later is closed until it is listed), and it can act only on
// work that is its own. Someone who talks a limited agent round, or takes its key off its machine,
// gets no further than those workspaces.
import { agentCanSee, agentById, agentWorkspaces, isLimited, parseWorker, resolveWorker, workerOf } from './people.js';
import { findBrand, getTask } from './db.js';
import { UPKEEP } from './goals.js';
import { noTask } from './unknownref.js';

// The tools a limited agent has. Everything else (strategy and rules, routines, processes, holds,
// errors, estimates, feedback, tags, and keys, which go to the main agent's settings) acts on the whole account and stays with admins and the main agent.
export const LIMITED_TOOLS = new Set(['tags_list', 'whatsapp_read', 'projects_list', 'strategy_get', 'task_create', 'task_update', 'task_get', 'task_list', 'task_pause', 'task_resume', 'task_message', 'task_note', 'worker_attach', 'worker_update', 'urgent_ask', 'urgent_wait', 'urgent_cancel', 'key_request', 'action_request', 'browser_sign_in', 'connections', 'connection_request', 'task_repeat', 'keys_list', 'team_skill_list', 'team_skill_get', 'team_skill_save']);
// Tools that read one task; the others naming a task (ref) change it.
const READ_TOOLS = new Set(['task_get']);
const REF_TOOLS = new Set(['task_get', 'task_update', 'task_pause', 'task_resume', 'task_message', 'task_note', 'worker_attach', 'worker_update', 'urgent_ask', 'key_request', 'action_request', 'browser_sign_in', 'connection_request', 'task_repeat']);
const HELPER_KINDS = new Set(['hermes_subagent', 'hermes_session']);

// The agent whose limit a call is under: the caller's, or the one a member's run key was given to.
export function limitedCaller(db, { caller = null, scope = null } = {}) {
  for (const id of [caller, scope?.agentId]) {
    const a = id == null ? null : agentById(db, id);
    if (isLimited(a)) return a;
    // A key whose agent is gone reaches nothing (agentOfKey refuses it before this).
  }
  return null;
}

// Whether a session is this agent's own, so attaching it can't show another agent's conversation.
async function ownSession(adapter, agent, sid) {
  if (!adapter?.forAgent) return false;
  try {
    const own = adapter.forAgent(agent.id);
    if (!own?.session) return false;
    const s = await own.session(sid);
    return !!s;
  } catch {
    return false;
  }
}

// Checks one call before it runs. Throws the refusal; returns the arguments to run it with.
// member: the call carries a member's run key (their own access was checked first, memberGate).
export async function agentGate(db, name, agent, a = {}, { adapter = null, member = null } = {}) {
  const no = (m) => new Error(`${m} Nothing was done.`);
  if (!LIMITED_TOOLS.has(name)) throw no(`${name} is not available to ${agent.name}: it works in its own workspaces only, and that is for an admin.`);
  const ids = agentWorkspaces(db, agent);
  const mine = `agent:${agent.id}`;
  const out = { ...a };
  if (REF_TOOLS.has(name)) {
    if (!a.ref) throw no(`${name} names one of ${agent.name}'s tasks (ref).`);
    const t = getTask(db, a.ref);
    if (!t || !agentCanSee(db, agent, t)) throw noTask(a.ref);
    if (!READ_TOOLS.has(name)) {
      if (!agentCanSee(db, agent, t, { own: true })) throw no(`${t.ref} is open to read here, but ${agent.name} changes only its own workspaces' tasks.`);
      const w = workerOf(db, t);
      if (w.type === 'agent' && w.key !== mine) throw no(`${t.ref} is worked by another agent, so ${agent.name} can read it but not change it.`);
    }
  }
  if (name === 'urgent_wait' || name === 'urgent_cancel') {
    const row = db.prepare('SELECT t.* FROM urgent_asks u JOIN tasks t ON t.id = u.task_id WHERE u.id = ?').get(Number(a.id));
    if (!row || !agentCanSee(db, agent, row) || workerOf(db, row).key !== mine) throw new Error(`No urgent request ${a.id}.`);
  }
  if (name === 'task_message') {
    // Its words count as a person's, so only a run made for that person may pass them on.
    if (!member) throw no("In this run task_message can't be used: pass on what you found with task_note.");
    if (a.ask && db.prepare('SELECT user_id FROM asks WHERE id = ?').get(String(a.ask))?.user_id !== member.id) throw no("That ask is not this person's.");
  }
  if (name === 'task_create' || name === 'task_update') {
    if (a.worker != null && a.worker !== '') {
      let w;
      try {
        w = parseWorker(resolveWorker(db, a.worker));
      } catch {
        throw no('No such person or agent.');
      }
      if (w?.type === 'agent' && w.id !== agent.id) throw no(`${agent.name} can't hand work to another agent: an admin does that on the task.`);
    }
    // Who owns or follows a task decides who can read it: a person changes that, or their own run does.
    if (!member && ['owner', 'watchers', 'add_watchers', 'remove_watchers'].some((k) => a[k] != null && [].concat(a[k]).some((x) => String(x).trim()))) throw no(`${agent.name} doesn't choose who owns or watches a task: a person does that on the task.`);
    if (a.goal != null && a.goal !== '' && !/^(upkeep|keeping things running|0)$/i.test(String(a.goal).trim())) {
      const g = String(a.goal).trim();
      const rows = /^\d+$/.test(g) ? db.prepare('SELECT brand_id FROM goals WHERE id = ?').all(Number(g)) : db.prepare('SELECT brand_id FROM goals WHERE lower(title) = lower(?)').all(g);
      if (!rows.some((r) => ids.has(r.brand_id))) throw no(`goal "${g}" is not a goal of ${agent.name}'s workspaces: strategy_get lists them, or use "upkeep".`);
    }
  }
  if (name === 'task_create') {
    const b = findBrand(db, a.brand);
    if (!b || !ids.has(b.id)) throw no(`No brand called "${a.brand}". Use one of: ${db.prepare('SELECT id, name FROM brands ORDER BY sort, id').all().filter((x) => ids.has(x.id)).map((x) => x.name).join(', ') || 'none'}.`);
    if (a.ask && !member) throw no('An ask is filed only in the run made for it.');
  }
  if (name === 'worker_attach') {
    // Other kinds are read from the main agent's machine, which is not this agent's to look into.
    if (!HELPER_KINDS.has(a.kind)) throw no(`${agent.name} can attach its own helper sessions only (hermes_subagent, hermes_session); say in the task's summary what else is running.`);
    if (!(await ownSession(adapter, agent, String(a.id || '').trim()))) throw no(`${agent.name} has no session ${a.id}. Helpers started with delegate_task show by themselves.`);
    delete out.progress;
  }
  if (name === 'worker_update') delete out.progress;
  return out;
}

// A tool's answer as a limited agent gets it: a task's goal kept outside its workspaces (the whole
// group's) is not named.
export function trimResult(db, agent, r) {
  const text = r?.content?.[0]?.text;
  if (r?.isError || typeof text !== 'string') return r;
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return r;
  }
  const ids = agentWorkspaces(db, agent);
  const trim = (t) => {
    if (!t || typeof t !== 'object' || t.goal == null || !t.ref) return t;
    const id = db.prepare('SELECT goal_id FROM tasks WHERE ref = ?').get(t.ref)?.goal_id;
    if (id == null || id === UPKEEP || ids?.has(db.prepare('SELECT brand_id FROM goals WHERE id = ?').get(id)?.brand_id)) return t;
    return { ...t, goal: null };
  };
  const out = Array.isArray(v) ? v.map(trim) : trim(v);
  return { ...r, content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] };
}

// The words added to a limited agent's run rules, so it isn't left trying what the server refuses.
export function limitedRunRules(db, agent, owner) {
  const ids = agentWorkspaces(db, agent);
  if (!ids) return '';
  const list = db.prepare('SELECT id, name FROM brands ORDER BY sort, id').all().filter((b) => ids.has(b.id)).map((b) => b.name);
  return `[TechTeamUp] You work in ${list.join(', ') || 'no workspace'} only. TechTeamUp's tools give you nothing else: other workspaces' tasks, files, projects and strategy are not found with your key, and strategy_set, rule_set, project_set, project_date, task_type_set and the other account-wide tools are not yours (leave out any step above that names one; tell the person an admin does it). You can file and change your own tasks. If someone asks for something outside ${list.join(', ') || 'your workspaces'}, say you don't have it and that ${owner} can be asked directly.`;
}

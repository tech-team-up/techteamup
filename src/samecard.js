// Cards that are saved whole (a person's workspaces, a workspace's people, who may use an agent, its rules).
// Two people can have the same one open, and a plain save from the older page would put back what the other
// had just changed: someone taken out of a workspace was let in again by a colleague correcting their name.
// Each form carries a mark of what it was drawn from, and a save is refused once that has changed.
import crypto from 'node:crypto';
import { accessOf, agentById, agentWorkspaces, person, workspaceRule } from './people.js';
import { agentOff, peopleIn, processAccess, sharesOf, standing, team, teamsOf } from './teams.js';

const mark = (...parts) => crypto.createHash('sha256').update(JSON.stringify(parts)).digest('base64url').slice(0, 16);
const sorted = (l) => [...l].sort((a, b) => a - b);

export const MARKS = {
  person(db, id) {
    const p = person(db, id);
    return mark(p?.name, p?.role, accessOf(db, id), db.prepare('SELECT agent_id FROM user_agents WHERE user_id = ? ORDER BY agent_id').all(id).map((a) => a.agent_id), sorted(teamsOf(db, id)), standing(db, id), agentOff(db, id), processAccess(db, id));
  },
  workspace: (db, id) => mark(team(db, id), peopleIn(db, id), sorted(sharesOf(db, id)), workspaceRule(db, id)),
  newTasks: (db, id) => mark(workspaceRule(db, id)),
  agentPeople: (db, id) => mark(db.prepare('SELECT user_id FROM user_agents WHERE agent_id = ? ORDER BY user_id').all(id).map((r) => r.user_id)),
  agentAccess(db, id) {
    const a = agentById(db, id);
    return mark(a?.limited, sorted(agentWorkspaces(db, a) || []));
  },
  agentAbout(db, id) {
    const a = agentById(db, id);
    return mark(a?.name, a?.rules);
  },
};

export const markField = (db, kind, id) => `<input type="hidden" name="was" value="${MARKS[kind](db, Number(id))}">`;

// Throws when the card has changed since the form was drawn. A form that carries no mark (a page from an
// older version, a script) saves as before. what: how the message names the card.
export function sameCard(db, kind, id, was, what) {
  if (!was || String(was) === MARKS[kind](db, Number(id))) return;
  throw Object.assign(new Error(`Someone else changed ${what} while you had it open, so nothing was saved. This is how it is now: make your change again.`), { status: 409, moved: true });
}

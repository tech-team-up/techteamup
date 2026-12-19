// Which workspaces' projects a call may name. A member's run (mcp.js memberGate) sees only the
// projects of the workspaces they see: a lookup by name or other name never finds one elsewhere,
// the closest-name hints list none from elsewhere, and a task they file under a name used
// elsewhere goes into a project of its own workspace. Unset (an admin's call): every project.
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

// Runs fn with only these workspaces' (brand ids) projects in view; null = all of them.
export const withProjectScope = (seen, fn) => (seen ? store.run(seen, fn) : fn());
// Whether a project (a row with brand_id) is in view of the call running now.
export const projectInView = (p) => {
  const seen = store.getStore();
  return !!p && (!seen || seen.has(p.brand_id));
};
// The project itself when it is in view, else null.
export const inView = (p) => (projectInView(p) ? p : null);

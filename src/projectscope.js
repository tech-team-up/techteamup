// Which workspaces' projects a call may name. A member's run (mcp.js memberGate) sees only the
// projects of the workspaces they see: a lookup by name or other name never finds one elsewhere,
// the closest-name hints list none from elsewhere, and a task they file under a name used
// elsewhere goes into a project of its own workspace. Unset (an admin's call): every project.
import { AsyncLocalStorage } from 'node:async_hooks';

const store = new AsyncLocalStorage();

// Runs fn with only these workspaces' (brand ids) projects in view; null = all of them.
// brands: the other workspaces' names are out of view too (a limited agent's calls; a member's run
// still names every workspace).
export const withProjectScope = (seen, fn, { brands = false } = {}) => (seen ? store.run({ seen, brands }, fn) : fn());
// Whether a workspace (brand id) may be named to the call running now.
export const brandInView = (id) => {
  const s = store.getStore();
  return !s?.brands || s.seen.has(id);
};
// Whether the call running now sees this workspace's work (brand id). A name for it beyond its own (its
// other names, web address, company name) is read only then, so none is confirmed to anyone else.
export const workspaceInView = (id) => {
  const s = store.getStore();
  return !s || s.seen.has(id);
};
// Whether a project (a row with brand_id) is in view of the call running now.
export const projectInView = (p) => {
  const s = store.getStore();
  return !!p && (!s || s.seen.has(p.brand_id));
};
// The project itself when it is in view, else null.
export const inView = (p) => (projectInView(p) ? p : null);
// Work of the app's own that starts inside such a call (a card for the admins) is not the caller's:
// it runs with every workspace in view.
export const outsideScope = (fn) => store.exit(fn);

import { AsyncLocalStorage } from 'node:async_hooks';

// Who is looking: the person signed in for this request, so every task list, count and
// badge shows them only what they may see and what waits on them. Set once per request after login
// (server.js); anything outside a request (the agent's MCP calls, alerts, background work) has no
// viewer and sees everything, as the app itself.
const store = new AsyncLocalStorage();
export const withViewer = (user, fn, session = null) => store.run({ user: user || null, session }, fn);
// The device they're on, for what asks for a second step (null outside a signed-in request).
export const viewerSession = () => store.getStore()?.session || null;
export const viewer = () => store.getStore()?.user || null;

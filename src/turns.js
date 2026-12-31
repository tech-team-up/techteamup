// Pages take turns on the app's one thread.
//
// One change makes every open page ask for its list again, and those requests arrive together: Node
// then runs their handlers back to back without going round its loop, so ten lists of 0.2 s each held
// every other request, live stream and timer for two seconds, though no single one was slow. Each
// request that draws a page now starts on its own pass of the loop: the app answers whatever else came
// in, then draws the next one. A request with no page to draw (files, live streams, the agents' calls,
// a tap) never waits here.
import { AsyncResource } from 'node:async_hooks';

// Reads that draw nothing, or stay open: they go straight through.
const NO_DRAW = /^\/(static|logo|fonts|api|mcp|events|healthz|files|push|sw\.js|favicon\.ico|manifest\.webmanifest)(\/|$)|\/live$/;
export const drawsPage = (method, path) => method === 'GET' && !NO_DRAW.test(path);

// watch: the freeze watch (stall.js), told that a request waiting here is doing nothing, and which
// request each stretch of work belongs to.
export function pageTurns({ watch = null } = {}) {
  const line = [];
  let going = false;
  // The next pass is asked for only once this one's page is drawn: a timer set before it would already
  // be due by then, and Node would run it at once without looking at anything else that came in.
  const next = () => {
    const draw = line.shift();
    try {
      draw?.();
    } finally {
      if (line.length) setTimeout(next, 0);
      else going = false;
    }
  };
  return (req, res, go) => {
    if (!drawsPage(req.method, req.path)) return go();
    const ready = watch?.waits(req);
    line.push(AsyncResource.bind(() => {
      ready?.();
      if (res.destroyed) return; // the page has gone: nothing to draw for
      if (watch) watch.working(req, go);
      else go();
    }));
    if (going) return;
    going = true;
    setTimeout(next, 0);
  };
}

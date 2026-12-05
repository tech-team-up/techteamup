// The slashes a path or an address ends in, dropped with a loop. Not /\/+$/: on a long run of
// slashes followed by something else that pattern backtracks for seconds (100,000 slashes: ~8 s), and
// it was used on paths read out of the agent's tool calls (timeline.js) on every task page render.

// s without the slashes it ends in (nothing else changed).
export function dropEndSlashes(s) {
  const t = String(s ?? '');
  let end = t.length;
  while (end > 0 && t.charCodeAt(end - 1) === 47) end--;
  return t.slice(0, end);
}

// An address as typed: spaces round it and the slashes it ends in dropped.
export const trimSlashes = (u) => dropEndSlashes(String(u ?? '').trim());

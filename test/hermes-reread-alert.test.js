// The 7 Dec 2026 slowdown: the app asked Hermes again and again for histories that had not changed
// (140-620 whole re-reads an hour-old session per 10 minutes, most of them sessions Hermes had
// pruned). A sustained flood is logged once as an error naming the sessions asked for most; normal
// traffic (a restart reading each history once, a few re-reads) never is.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHermes, REREAD_ALERT } from "../src/agents/hermes/client.js";

function client() {
  let t = 1_790_000_000_000;
  const errors = [];
  const fetchImpl = async (url) => {
    const id = decodeURIComponent(new URL(url).pathname.split("/")[3]);
    if (id.startsWith("gone")) return Response.json({ error: { message: `Session not found: ${id}`, code: "session_not_found" } }, { status: 404 });
    return Response.json({ object: "list", data: [{ id: 1, role: "user", content: "hi", timestamp: 1 }] });
  };
  const h = createHermes({ url: "http://hermes.test", key: "k", fetchImpl, log: { log() {}, warn() {}, error: (m) => errors.push(m) }, now: () => t });
  return { h, errors, advance: (ms) => (t += ms) };
}
const WINDOW = 10 * 60_000;

test("asking again and again for pruned sessions is logged once the flood lasts two windows", async () => {
  const { h, errors, advance } = client();
  const ask = async (n) => { for (let i = 0; i < n; i++) await h.messages(`gone-${i % 20}`).catch(() => null); };
  await ask(REREAD_ALERT + 30);
  advance(WINDOW);
  await ask(REREAD_ALERT + 30);
  assert.equal(errors.length, 0, "one flooded window is not enough");
  advance(WINDOW);
  await ask(1);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^Hermes history re-read flood: \d+ whole re-reads/);
  assert.match(errors[0], /\(\d+ of them sessions Hermes no longer has\)/);
  assert.match(errors[0], /Most asked: gone-\d+ x\d+/);
});

test("normal traffic is never logged: a history read once after a restart, held ones extended", async () => {
  const { h, errors, advance } = client();
  for (let w = 0; w < 4; w++) {
    // Each window: 150 different sessions read for the first time (a restart catch-up), then the same
    // ones again (held: extended, not re-read whole) plus a handful of real re-reads.
    for (let i = 0; i < 150; i++) await h.messages(`s-${w}-${i}`);
    for (let i = 0; i < 150; i++) await h.messages(`s-${w}-${i}`);
    for (let i = 0; i < 30; i++) await h.messages(`gone-${w}-${i % 3}`).catch(() => null);
    advance(WINDOW);
  }
  await h.messages("s-last");
  assert.deepEqual(errors, []);
});

// 30 Dec 2026: the flood was logged with the stack of whoever read next, which was not what caused it.
test("the flood names what asked for the most re-reads, not whoever read last", async () => {
  const { h, errors, advance } = client();
  async function readsEverything(n) { for (let i = 0; i < n; i++) await h.messages(`gone-${i % 20}`).catch(() => null); }
  async function readsAFew() { for (let i = 0; i < 8; i++) await h.messages("gone-1").catch(() => null); }
  async function bystander() { await h.messages("gone-3").catch(() => null); }
  for (let w = 0; w < 2; w++) {
    await readsEverything(REREAD_ALERT + 30);
    await readsAFew();
    advance(WINDOW);
  }
  await bystander();
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Asked by: readsEverything \(test\/hermes-reread-alert\.test\.js\)[^,;]* x\d{3}\. Most asked: /);
  assert.doesNotMatch(errors[0], /bystander|readsAFew/, "only what made a fair share of them");
});

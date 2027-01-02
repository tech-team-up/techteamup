import { test } from "node:test";
import assert from "node:assert/strict";
import { rulesForAgent, runInstructions } from "../src/tasks.js";

// The run rules are worded for the agent doing the run: lines about features its adapter lacks go.
const task = { id: 1, ref: "ME-1", title: "Pick a name", tags: [], status: "working" };

test("run rules: an agent with every capability (or none given) gets the full text", () => {
  const full = runInstructions(task, "http://app.test");
  assert.equal(rulesForAgent(full, null), full);
  assert.equal(runInstructions(task, "http://app.test", { caps: new Set(["steer", "subagents", "jobs"]) }), full);
  assert.match(full, /OUT-OF-BAND USER MESSAGE/);
  assert.match(full, /delegate_task/);
  assert.match(full, /Hermes cron one-off/);
});

test("run rules: without steer, helpers or jobs those lines go or are said the general way", () => {
  const t = runInstructions(task, "http://app.test", { caps: new Set() });
  assert.doesNotMatch(t, /OUT-OF-BAND USER MESSAGE/);
  assert.doesNotMatch(t, /delegate_task/);
  assert.doesNotMatch(t, /Hermes/);
  assert.match(t, /your own scheduler/);
  assert.match(t, /End every turn with the task status correct/);
});

test("run rules: a very long owner name cannot slow the wording down", () => {
  const long = `${"When ".repeat(20000)}x`;
  const t0 = Date.now();
  rulesForAgent(long, new Set());
  assert.ok(Date.now() - t0 < 200);
});

test("run rules: every task and chat says how to write to a person", () => {
  const named = { ...task, people: { owner: { label: "Dana Reed" } } };
  for (const caps of [null, new Set()]) {
    const t = runInstructions(named, "http://app.test", { caps });
    assert.equal(t.match(/How to write what Dana Reed reads here/g)?.length, 1);
    assert.match(t, /no bold/);
    assert.match(t, /keep every cost, risk, limit and thing you couldn't check/);
    assert.match(t, /this install's own rules on writing, come before this/);
  }
  const chat = runInstructions({ ...task, ref: "CHAT-1", status: "chat", project: { name: "Shop", slug: "shop" } }, "http://app.test");
  assert.match(chat, /Replies are short and plain/);
  assert.match(chat, /no bold/);
});

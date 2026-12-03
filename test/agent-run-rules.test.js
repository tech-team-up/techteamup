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

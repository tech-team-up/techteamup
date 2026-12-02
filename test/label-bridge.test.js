import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { sshLabelComplete } from "../src/agents/hermes/labels.js";
import { createHermes } from "../src/agents/hermes/client.js";
import { createLabeller, isOutage } from "../src/labeller.js";
import { openDb } from "../src/db.js";

// A step label sent through the API server ran as a full agent turn (~95k input tokens
// for a reply under 200). With the host bridge configured, labels go over ssh to a forced command
// that runs the same request lean; the API route must not be used at all.

function fakeSpawn(reply, { code = 0, error = null } = {}) {
  const calls = [];
  const spawnImpl = (cmd, args) => {
    const p = new EventEmitter();
    p.stdout = new PassThrough();
    p.stderr = new PassThrough();
    p.stdin = new PassThrough();
    let input = "";
    p.stdin.on("data", (d) => (input += d));
    p.stdin.on("finish", () => {
      calls.push({ cmd, args, input: JSON.parse(input) });
      setImmediate(() => {
        if (error) return p.emit("error", error);
        if (reply != null) p.stdout.end(typeof reply === "string" ? reply : JSON.stringify(reply));
        else p.stdout.end();
        setImmediate(() => p.emit("close", code));
      });
    });
    p.kill = () => {};
    return p;
  };
  return { spawnImpl, calls };
}

test("bridge sends system, words, model and provider and returns the reply", async () => {
  const { spawnImpl, calls } = fakeSpawn({ content: "{\"steps\":[]}", failed: false, error: "" });
  const complete = sshLabelComplete({ host: "agent@agent-host", key: "/k", model: "claude-sonnet-5-5", provider: "anthropic", spawnImpl });
  assert.equal(await complete("SYS", "USER"), "{\"steps\":[]}");
  assert.equal(calls[0].cmd, "ssh");
  assert.deepEqual(calls[0].args.slice(-2), ["agent@agent-host", "label"]);
  assert.deepEqual(calls[0].input, { system: "SYS", user: "USER", model: "claude-sonnet-5-5", provider: "anthropic" });
});

test("a model failure, a dead host or a garbled answer is an outage, never bad output", async () => {
  for (const [reply, opts] of [
    [{ content: "", failed: true, error: "rate-limited" }, {}],
    [null, { code: 255 }],
    ["not json", { code: 0 }],
    [null, { error: new Error("spawn ssh ENOENT") }],
  ]) {
    const { spawnImpl } = fakeSpawn(reply, opts);
    const complete = sshLabelComplete({ host: "h", key: "/k", spawnImpl });
    await assert.rejects(complete("S", "U"), (e) => isOutage(e) && e.modelUnavailable === true);
  }
});

test("with the bridge set, labels never touch the API server and never take a run slot", async () => {
  const hits = [];
  const fetchImpl = async (url) => {
    hits.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: [] }) };
  };
  const seen = [];
  const adapter = createHermes({ url: "http://h", key: "k", fetchImpl, labelComplete: async (s, u) => (seen.push([s, u]), "{\"steps\":[{\"from\":0,\"to\":0,\"label\":\"Did it\"}]}") });
  const reply = await adapter.complete("SYS", "USER");
  assert.match(reply, /Did it/);
  assert.deepEqual(seen, [["SYS", "USER"]]);
  assert.equal(hits.filter((u) => u.includes("/v1/chat/completions") || u.includes("/api/sessions/ttu-label")).length, 0);
});

test("labeller end to end through the bridge stores the labels", async () => {
  const db = openDb(":memory:");
  const msgs = [{ role: "user", content: "Build it" }];
  for (let i = 0; i < 3; i++) {
    msgs.push({ role: "assistant", content: "", tool_calls: JSON.stringify([{ id: `c${i}`, function: { name: "terminal", arguments: JSON.stringify({ command: `echo ${i}` }) } }]) });
    msgs.push({ role: "tool", tool_call_id: `c${i}`, content: `ok ${i}` });
  }
  const reply = { content: JSON.stringify({ steps: [0, 1, 2].map((i) => ({ from: i, to: i, label: `Ran step ${i}` })) }), failed: false };
  const { spawnImpl, calls } = fakeSpawn(reply);
  const adapter = createHermes({ url: "http://h", key: "k", fetchImpl: async () => { throw new Error("API must not be called"); }, labelComplete: sshLabelComplete({ host: "h", key: "/k", spawnImpl }) });
  let done;
  const finished = new Promise((r) => (done = r));
  const labeller = createLabeller({ db, adapter, log: { log() {}, error() {} }, onLabelled: () => done() });
  labeller.request("s1", "Task", {}, async () => msgs);
  await finished;
  assert.equal(calls.length, 1);
  assert.deepEqual(labeller.stored("s1").map((r) => r.label), ["Ran step 0", "Ran step 1", "Ran step 2"]);
});

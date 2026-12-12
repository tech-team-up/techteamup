import { test } from "node:test";
import assert from "node:assert/strict";
import { getTask } from "../src/db.js";
import { setup } from "./helpers.js";

// A wait that resumes after a spell in Working (a relayed message or a review reopened it) used to be
// refused for a missing give-up date: leaving Waiting dropped the date and nothing said so. Now the date
// stays on the task; the same wait coming back keeps it while it is still ahead, and any other resumed
// wait is refused naming the last date, in the house refusal shape.

const H = 3600_000;
const iso = (ms) => new Date(Date.now() + ms).toISOString();

async function fixture(t) {
  const f = setup();
  t.after(() => f.tasks.stop());
  await f.tasks.create({ brand: "SC", title: "Coursera profile fix", brief: "Get the profile corrected", start: false });
  return f;
}

const wait = (o = {}) => ({ status: "waiting", summary: "Waiting on Coursera", waiting_on: "Coursera Support (case 06706874)", check_at: iso(2 * H), owner_action: "nothing", our_action: "nothing", ...o });

test("a wait resumed after Working on the same party keeps its give-up date, logged", async (t) => {
  const { db, tasks } = await fixture(t);
  const giveUp = iso(5 * 24 * H);
  tasks.update("SC-1", wait({ give_up_at: giveUp }));
  tasks.update("SC-1", { status: "working", summary: "Answering Evelyn" });
  assert.equal(tasks.publicTask(getTask(db, "SC-1")).waiting, undefined, "a Working task shows no wait");
  tasks.update("SC-1", wait({ waiting_on: "coursera support (case 06706874) " }));
  const g = tasks.publicTask(getTask(db, "SC-1"));
  assert.equal(g.status, "waiting");
  assert.equal(Date.parse(g.waiting.give_up_at), Date.parse(giveUp));
  assert.match(g.waiting.log[0].what, /^Give-up date kept from the previous wait/);
});

test("a resumed wait on someone else, or past its last date, is refused naming the last date; nothing applied", async (t) => {
  const { db, tasks } = await fixture(t);
  tasks.update("SC-1", wait({ give_up_at: iso(5 * 24 * H) }));
  tasks.update("SC-1", { status: "working", summary: "Answering Evelyn" });
  assert.throws(() => tasks.update("SC-1", wait({ waiting_on: "Jordan at Acme Supplies", summary: "changed" })),
    (e) => /^Nothing in this update was applied: SC-1 left Waiting, so its last give-up date \(.+\) no longer carries/.test(e.message)
      && /Coursera Support \(case 06706874\)/.test(e.message) && /Send it again changed, not the same text\.$/.test(e.message));
  assert.equal(getTask(db, "SC-1").status, "working");
  assert.equal(getTask(db, "SC-1").summary, "Answering Evelyn", "nothing landed");
  // The same party, but its last date has passed.
  db.prepare("UPDATE tasks SET give_up_at = ? WHERE ref = ?").run(Date.now() - H, "SC-1");
  assert.throws(() => tasks.update("SC-1", wait()), (e) => /^Nothing in this update was applied: SC-1 left Waiting, so its last give-up date \(.+\) has passed\. To resume the wait, send give_up_at again with a new date/.test(e.message));
  // Sending give_up_at again works.
  tasks.update("SC-1", wait({ give_up_at: iso(3 * 24 * H) }));
  assert.equal(getTask(db, "SC-1").status, "waiting");
});

test("a first wait with no give-up date gets the house refusal shape", async (t) => {
  const { db, tasks } = await fixture(t);
  assert.throws(() => tasks.update("SC-1", wait()), (e) => /^Nothing in this update was applied: give_up_at is missing/.test(e.message) && /Send it again changed, not the same text\.$/.test(e.message));
  assert.equal(getTask(db, "SC-1").status, "working");
});

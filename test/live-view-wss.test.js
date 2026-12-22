import { test } from "node:test";
import assert from "node:assert/strict";
import { getTask } from "../src/db.js";
import { liveSocket } from "../public/livetype.js";
import { setup } from "./helpers.js";

// The live view link is checked to start with Browserbase s
// address, but the page connection it names (its wss= part) was not. The type box under
// the live view sends what the owner types (passwords and codes included) straight to that connection,
// so a link that passed the check could send the owner s typing to any host. Only a Browserbase page
// connection is accepted, by the app and by the type box itself.

const GOOD = "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.euc1.browserbase.com/debug/s1/devtools/page/P1?t=tok&debug=true";
const BAD = [
  "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=evil.example.com/debug/s1/devtools/page/P1",
  "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.euc1.browserbase.com.evil.example/x",
  "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=user@evil.example/x",
  "https://www.browserbase.com/devtools-fullscreen/inspector.html?ws=evil.example/x&wss=connect.euc1.browserbase.com/debug/s1/devtools/page/P1",
  "https://www.browserbase.com/devtools-fullscreen/inspector.html?navbar=false",
];

test("the live view link must name a Browserbase page connection", async (t) => {
  const { db, tasks } = setup();
  t.after(() => tasks.stop());
  await tasks.create({ brand: "SC", title: "Directory signup", brief: "b", start: false });
  for (const bad of BAD) {
    assert.throws(() => tasks.update("SC-1", { status: "needs_you", needs: "Tick the box", options: ["Done", "Cant do it"], browser: bad }), /live view link of the browser you are working in/, bad);
    assert.equal(getTask(db, "SC-1").browser_url || "", "", bad);
  }
  tasks.update("SC-1", { status: "needs_you", needs: "Tick the box", options: ["Done", "Cant do it"], browser: GOOD });
  assert.equal(getTask(db, "SC-1").browser_url, GOOD);
  const PLAIN = "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.browserbase.com/debug/s2/devtools/page/P2?debug=true";
  tasks.update("SC-1", { browser: PLAIN });
  assert.equal(getTask(db, "SC-1").browser_url, PLAIN);
});

test("the type box only ever connects to a Browserbase page connection", () => {
  assert.equal(liveSocket(`${GOOD}&navbar=false`), "wss://connect.euc1.browserbase.com/debug/s1/devtools/page/P1?t=tok");
  for (const bad of BAD) assert.equal(liveSocket(`${bad}&navbar=false`), "", bad);
  assert.equal(liveSocket("https://evil.example/devtools-fullscreen/inspector.html?wss=connect.euc1.browserbase.com/x"), "");
  // Browserbase also gives links with no region in the host (its own docs: connect.browserbase.com).
  assert.equal(liveSocket("https://www.browserbase.com/devtools/inspector.html?wss=connect.browserbase.com/debug/f8/devtools/page/54?debug=true"), "wss://connect.browserbase.com/debug/f8/devtools/page/54?debug=true");
  assert.equal(liveSocket("https://www.browserbase.com/devtools/inspector.html?wss=connect.browserbase.com:4443/debug/f8"), "");
});

test("an install's own live browser: its links are shown only on its own hosts, and only with a page connection on that same host", async (t) => {
  const OWN = "https://browser.example.ts.net:10020/live/hb-1?t=k&wss=browser.example.ts.net:10020/cdp/hb-1/page?t=k";
  const hosts = ["browser.example.ts.net:10020"];
  assert.equal(liveSocket(OWN, hosts), "wss://browser.example.ts.net:10020/cdp/hb-1/page?t=k");
  assert.equal(liveSocket(OWN), "");
  for (const bad of [
    "https://browser.example.ts.net:10020/live/hb-1?wss=evil.example/cdp/x",
    "https://browser.example.ts.net:10020/live/hb-1?wss=browser.example.ts.net:10021/cdp/x",
    "https://browser.example.ts.net:10020/other/hb-1?wss=browser.example.ts.net:10020/cdp/x",
    "https://browser.example.ts.net:10020/live/hb-1?ws=evil.example/x&wss=browser.example.ts.net:10020/cdp/x",
    "https://evil.example/live/hb-1?wss=evil.example/cdp/x",
    "http://browser.example.ts.net:10020/live/hb-1?wss=browser.example.ts.net:10020/cdp/x",
  ]) assert.equal(liveSocket(bad, hosts), "", bad);
  const { db, tasks } = setup();
  t.after(() => { tasks.stop(); delete process.env.LIVE_BROWSER_HOSTS; });
  await tasks.create({ brand: "SC", title: "Signup check", brief: "b", start: false });
  assert.throws(() => tasks.update("SC-1", { status: "needs_you", needs: "Tick the box", options: ["Done", "Cant do it"], browser: OWN }), /LIVE_BROWSER_HOSTS/);
  process.env.LIVE_BROWSER_HOSTS = "browser.example.ts.net:10020";
  tasks.update("SC-1", { status: "needs_you", needs: "Tick the box", options: ["Done", "Cant do it"], browser: OWN });
  assert.equal(getTask(db, "SC-1").browser_url, OWN);
});

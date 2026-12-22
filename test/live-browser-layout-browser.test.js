/* global document, location */
import { test } from "node:test";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import http from "node:http";
import { fork } from "node:child_process"; import { once } from "node:events";
import assert from "node:assert/strict";
import { chromium } from "playwright-core"; import { until } from "./helpers.js";
const LIVE = "https://www.browserbase.com/devtools-fullscreen/inspector.html?wss=connect.euc1.browserbase.com/debug/s1/devtools/page/P1?t=tok&debug=true";
// On a phone the live browser and the decision it serves share one screen: open as the drawer, the card and
// its answers come first with the browser straight under them; folded, the browser sits above the card,
// whose bar stays pinned in view. The browser folds to its head line (kept through live updates), and once
// the owner has answered it folds by itself. Real page and server; the Browserbase page is a stand-in.
test("the live browser on a phone: next to its decision, folds away, and folds itself once answered", { timeout: 120000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lblayout-")); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); const runs = [];
  const stub = http.createServer(async (req, res) => { let raw = ""; for await (const c of req) raw += c; const body = raw ? JSON.parse(raw) : {};
    const reply = (code, data) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(data)); }; const url = new URL(req.url, "http://x");
    if (req.method === "POST" && url.pathname === "/api/sessions") return reply(201, { session: { id: body.id || "api_1" } });
    if (url.pathname.endsWith("/messages")) return reply(200, { data: [] });
    if (url.pathname.startsWith("/api/sessions/")) return reply(200, { session: {} });
    if (req.method === "POST" && url.pathname === "/v1/runs") { runs.push(body); return reply(200, { run_id: `run-${runs.length}` }); }
    if (/^\/v1\/runs\/[^/]+$/.test(url.pathname)) return reply(200, { status: "running" }); return reply(404, {}); }).listen(0, "127.0.0.1");
  await once(stub, "listening");
  const child = fork(new URL("./fixtures/line-app.js", import.meta.url), [], { env: { ...process.env, TEST_DB: path.join(dir, "app.db"), TEST_PORT: "0", TEST_HERMES: `http://127.0.0.1:${stub.address().port}` }, stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const port = (await once(child, "message"))[0].port;
  const tool = (name, args) => fetch(`http://127.0.0.1:${port}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: "Bearer test" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) }).then((r) => r.json()).then((j) => JSON.parse(j.result.content[0].text));
  const ref = (await tool("task_create", { brand: "SYS", title: "Sign in to the account", brief: "brief" })).ref;
  await until(() => runs.length === 1, 10000);
  await tool("task_update", { ref, status: "needs_you", needs: "Tick the box in the live browser below", options: ["Done", "Can\u2019t do it"], browser: LIVE, context: "Long context. ".repeat(120) });
  const browser = await chromium.launch({ executablePath: "/usr/bin/google-chrome" });
  const page = await browser.newPage({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await page.route("https://www.browserbase.com/**", (r) => r.fulfill({ contentType: "text/html", body: "<!doctype html><body style=\"margin:0;background:#9cf\"><h1>REMOTE PAGE</h1></body>" }));
  await page.goto(`http://127.0.0.1:${port}/t/${ref}`); await page.waitForTimeout(2500);
  const info = () => page.evaluate(() => { const r = (s) => { const e = document.querySelector(s); if (!e) return null; const b = e.getBoundingClientRect(); return [Math.round(b.top), Math.round(b.bottom)]; }; const btn=[...document.querySelectorAll(".decide-box form.answer button")].find(x=>x.textContent==="Done"); const bb=btn&&btn.getBoundingClientRect(); const hit=bb&&document.elementFromPoint(bb.left+bb.width/2, bb.top+bb.height/2); return JSON.stringify({ done: bb&&[Math.round(bb.top),Math.round(bb.bottom)], doneHittable: !!hit && (hit===btn||btn.contains(hit)), bar: r(".drawer-bar"), lb: r("[data-live-browser]"), lbOpen: document.querySelector("[data-live-browser]")?.open, cls: document.querySelector(".task").className }); });
  let i = JSON.parse(await info()); assert.ok(i.doneHittable, "Done in reach with the drawer open"); assert.ok(i.done[0] < i.lb[0], "answers above the browser in the open drawer");
  await page.evaluate(() => document.querySelector(".task-top").scrollTo(0, 300)); await page.waitForTimeout(400);
  i = JSON.parse(await info()); assert.ok(i.doneHittable);
  await page.locator(".drawer-close").click(); await page.waitForTimeout(800);
  await page.evaluate(() => document.querySelector(".task-top").scrollTo(0, 400)); await page.waitForTimeout(400);
  i = JSON.parse(await info()); assert.ok(i.bar[1] > i.bar[0] && i.bar[0] >= i.lb[1] - 1, "folded: the bar under the browser, in view"); assert.ok(i.bar[1] <= 915);
  await page.locator(".lb-head").click(); await page.waitForTimeout(500);
  i = JSON.parse(await info()); assert.equal(i.lbOpen, false); assert.ok(i.lb[1] - i.lb[0] < 70, "hidden: just its head line");
  await page.evaluate(() => fetch(location.pathname + "/partial").then(() => 0)); await page.waitForTimeout(6000); i = JSON.parse(await info()); assert.equal(i.lbOpen, false, "a live update keeps it hidden");
  await page.locator(".drawer-bar").click(); await page.waitForTimeout(600);
  await page.locator(".decide-box form.answer button", { hasText: "Done" }).click(); await page.waitForTimeout(3000);
  await until(async () => !(await page.evaluate(() => document.querySelector("[data-live-browser]")?.open)), 15000);
  await browser.close(); child.kill("SIGKILL"); stub.closeAllConnections(); stub.close();
});

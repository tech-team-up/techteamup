// The task list is called Tasks, not Inbox, wherever the owner sees its name.
import { test } from "node:test";
import assert from "node:assert/strict";
import { layout } from "../src/views.js";

test("the sidebar and phone bar call the task list Tasks", () => {
  const nav = { tags: [], counts: { total: 3, byTag: {} }, signedIn: true, errors: false };
  for (const active of ["overview", "routines"]) {
    const html = layout({ title: "x", page: "wide", nav, active });
    assert.match(html, /<span class="nav-label">Tasks<\/span>/, "sidebar item");
    assert.doesNotMatch(html.replace(/<svg[\s\S]*?<\/svg>|class="[^"]*"|data-[\w-]+="[^"]*"|aria-hidden="true"/g, ""), />[^<]*\bInbox\b[^<]*</, "no visible Inbox label");
    assert.doesNotMatch(html, /aria-label="[^"]*Inbox|title="[^"]*Inbox/, "no Inbox in labels");
  }
});

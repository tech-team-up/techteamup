// My settings, Quiet hours on a phone: the From and To time fields share one row. iOS WebKit gives
// <input type="time"> a wide minimum width, so without min-width: 0 the two grid cells overlapped and the
// To field ran past the card (TechTeamUp iPhone app, 390-440px wide).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const css = fs.readFileSync(new URL("../public/app.css", import.meta.url), "utf8");

test("quiet hours time fields can shrink to their grid cell on phones", () => {
  const phone = css.slice(css.indexOf("@media (max-width: 1099px) { .set-acts"));
  const block = phone.slice(0, phone.indexOf("\n"));
  assert.match(block, /\.set-times label \{ min-width: 0; \}/);
  assert.match(block, /\.set-times input \{ width: 100%; min-width: 0; max-width: 100%; \}/);
});

test("on iPhones the time fields drop the native look that keeps them wide", () => {
  assert.match(css, /@supports \(-webkit-touch-callout: none\) \{ @media \(max-width: 1099px\) \{ \.set-times input \{ -webkit-appearance: none; appearance: none; display: block; \}/);
});

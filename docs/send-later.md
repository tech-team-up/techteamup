# Send later

The clock beside Send in the Ask box and a task's ordinary message box holds the current message until a chosen date/time. The existing Send button and keyboard send shortcuts still send immediately. Question-answer boxes do not offer scheduling; Ask reply mode also keeps its existing immediate reply path.

The menu offers an hour, tomorrow at 08:00, Monday at 08:00, or a custom date/time. All dates are in the install's time zone (Admin settings > Time and language), whatever the browser's own time zone. Times skipped or repeated when the clocks change are refused rather than silently changed.

Held asks appear above the Ask box on any device. Held task messages appear beneath their task conversation. Edit changes the words and time; Send now sends immediately; Cancel requires a second tap and prevents delivery. Attachments stay with the message. A failed schedule submission leaves the draft intact. Long held-message previews are clamped so the scheduled time and controls stay visible in the compact phone conversation; Edit keeps the full text.

## Persistence and delivery

`src/later.js` owns the SQLite `later` table and a 15-second due check. Nothing is filed or started before a message is due. An overdue item is delivered on startup after downtime. Asks use the normal intake, so real work is filed/started then and quick questions are answered normally. Task messages use the same message acceptance path as Send now, including queueing while a run is busy.

A pending row is claimed synchronously before delivery. An ask's deterministic ID prevents a second intake after a crash. Task acceptance commits a `message_receipts` row atomically with the question answer or queued message; recovery retries with the same receipt. Unrelated task changes are never taken as proof of delivery. Failed deliveries retain their text and report the error in the UI.

The routes require a signed-in user and the same-origin checks. No separate service, cron job or browser storage is required for the scheduled items.

## Verification

- `test/later.test.js`: winter and summer time, times skipped or repeated at a clock change, persistence through database reopen, no early task/ask creation, edit/cancel, overlapping ticks, ask crash window, task acceptance crash windows, attachments and unchanged immediate delivery.
- `test/later-browser.test.js`: actual Ask and task forms on desktop and phone, with the browser in a different time zone (America/New_York) from the install. Schedule, edit words/time, cancel, kill/restart the app, automatic due delivery, and normal Send. Screenshots via `SHOTS_DIR`.
- `npm run check` must pass.

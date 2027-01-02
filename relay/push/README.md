# Push relay

The TechTeamUp phone apps get their notifications through this relay. Firebase Cloud Messaging
(Android) and Apple's push service (iPhone) only accept messages signed with the app publisher's own
keys, so a TechTeamUp install can't send to the store apps itself. Every install, self-hosted or
managed, sends here instead, and the relay forwards with the publisher's keys. It runs as a
Cloudflare Pages function at https://push.techteamup.com (the free plan is enough).

## Privacy

- **No message, token or name is stored.** A notification is forwarded and forgotten; message text is
  never logged. What is kept, for up to 400 days and only as keyed hashes that can't be turned back:
  that a phone makes its own keys (below), and which of those keys are switched off.
- **A pushKey is sealed.** When the app gives your server its device token, your server registers it
  here and gets back a pushKey: the token sealed (AES-GCM) under a key only the relay holds. The token
  is never handed back, and a pushKey can't be made, altered or moved to another device without that
  key, so an install can only reach the devices that registered through it.
- **Limits.** 120 notifications an hour per device and 3,000 requests an hour per sending address.
  The counts live in memory and in Cloudflare's cache, keyed by a keyed hash (never the token or your
  address), and expire after the hour.

## One app, several servers

A phone app that holds several servers makes a pushKey for each one itself (`/v1/bind`) and gives the
server that key where an older app gave it the phone's token. The server registers and sends as always,
so installs of any version work with it. The key names the server, so:

- the relay marks each alert with the server it is from (`srv`), and a server can't say it is another;
- a server never holds the phone's token;
- removing a server from the phone switches its key off (`/v1/revoke`), and the next send answers `410`;
- each server on a phone has its own hourly limit.

Once a server has confirmed its key, the app says so (`/v1/settle`) and keys made from the phone's token stop
working (`410`), or every alert would come twice. A key lasts 390 days; the app makes a new one every 30 days it
is used. `claim` is a secret the app makes and keeps: whoever binds a phone first is the only one who
can bind it again, so a server that was given the token by an older app can't.

## API

All requests are `POST` with a JSON body; answers are JSON.

| Call | Body | Answer |
| --- | --- | --- |
| `/v1/register` | `{"app": "com.techteamup.app", "platform": "android" or "ios", "token": "<device token>"}` | `200 {"pushKey"}`. The same token always gets the same pushKey. |
| `/v1/send` | `{"pushKey", "title", "body", "url", "tag", "kind"?, "badge"?, "data"?, "actions"?, "action_token"?}` | `202 {"ok": true}` sent; `410 {"error": "gone", "reason"}` the device is gone, delete it; `429` over a limit (`Retry-After`); `400` a bad request or a pushKey this relay didn't issue; `502`/`503` Firebase or Apple couldn't be reached or refused, try again later. |
| `/v1/unregister` | `{"pushKey"}` | `200 {"ok": true}` (nothing is stored, so this only checks the pushKey). |
| `/v1/bind` (the app) | `{"app", "platform", "token", "claim": 43 characters, "srv": 16 hex characters, "label"?, "several"?}` | `200 {"pushKey"}`. `label` (up to 60 characters) is shown on iPhone alerts under the title; `several` leaves the icon number alone. `403` another copy of the app holds this phone; `503` the relay has no store. |
| `/v1/settle` (the app) | `{"pushKey", "claim"}` | `200 {"ok": true}`: keys made from this phone's token no longer send. |
| `/v1/revoke` (the app) | `{"pushKey"}` | `200 {"ok": true}`: this key no longer sends. |
| `GET /healthz` | | `200 {"ok": true, "fcm", "apns", "apps"}` |

- `title` is required (up to 200 characters), `body` up to 1,000.
- `url` is a path on your own server, such as `/t/ABC-12`. Tapping the notification opens it in the
  app, which only ever talks to the server it signed in to.
- `tag`: a later notification with the same tag replaces the earlier one (up to 64 bytes; a longer
  tag is shortened).
- `badge`: the number on the app icon (iPhone; a count on Android launchers that show one).
- `kind`: what an iPhone is told, one of `needs_you`, `review`, `done`, `task`, `several`, `project`, `code`,
  `confirm`, `test` or `news` (the default). An iPhone never gets `title`, `body` or `data`. The relay writes the
  words itself, and passes on a page or tag only when it's a task's or one of a few fixed ones. Apple's developer
  terms have no data agreement for its push service and forbid confidential details about a person in a
  notification. Android isn't affected.
- `data`: up to ten extra text values for the app (Android only).
- `actions` and `action_token` (Android, always together): up to three buttons, `[{"id": "snooze", "title":
  "Snooze until tomorrow"}]`, and a random token your server made for this one alert (32 to 64 characters
  of `A-Z a-z 0-9 - _`). An id is up to 20 small letters, digits or `_`, starting with a letter, and no two are
  the same. A title is up to 40 characters on one line. Anything else in a button is a `400`, and the whole
  notification with it. Send them only to an app whose user agent says `AppShellPush/3` or later: an
  older one shows nothing. iPhones get the alert without buttons.

### What the phone receives

Android (FCM HTTP v1): a notification on channel `alerts` with the small icon `ic_stat_notify`,
colour `#07b2d0`, `tag` as the notification tag and collapse key, high priority, kept for a day if
the phone is offline, and data `{url, tag, ...data}`.

iPhone (APNs, topic = the app id): `aps.alert` (the relay's own words for `kind`), `sound: default`, `thread-id` and the
collapse id set to `tag`, `badge`, plus `url` and `tag` beside `aps` (only the shapes above).

With a key made by `/v1/bind`, the phone also gets `srv`, the collapse id on iPhone is `<srv>:<tag>` so two
servers' alerts for the same task stay apart, and Android always gets the data-only message below, with no collapse
key (Firebase keeps four at most for a phone that is off).

With `actions`, Android gets a data-only message (`shell`, `title`, `body`, `url`, `tag`, `badge`,
`actions`, `action_token`) and the app draws the notification. A pressed button posts the token to the
server the app is signed in to, with the app's own sign-in. The token has to be worthless without that
sign-in, since the relay and Google both carry it.

## Running your own

A fork that publishes its own app runs its own relay and points its installs at it with
`PUSH_RELAY_URL` in the app's env file (`PUSH_RELAY_URL=off` turns phone notifications off).

1. Firebase: in your Firebase project, create a service account that can only send messages (a
   custom role with `cloudmessaging.messages.create`, or the Firebase Cloud Messaging API Admin
   role) and download a JSON key.
2. Apple: an APNs auth key (Certificates, Identifiers & Profiles > Keys, Apple Push Notifications
   service) gives you the `.p8` file and its Key ID; your Team ID is on the membership page.
3. Deploy this folder to Cloudflare Pages:

   ```sh
   cd relay/push
   npx wrangler pages project create my-push-relay --production-branch main
   openssl rand -base64 48 | npx wrangler pages secret put RELAY_SECRET --project-name my-push-relay
   npx wrangler pages secret put FCM_SERVICE_ACCOUNT --project-name my-push-relay < service-account.json
   npx wrangler pages secret put APNS_KEY --project-name my-push-relay < AuthKey_XXXXXXXXXX.p8
   npx wrangler pages secret put APNS_KEY_ID --project-name my-push-relay
   npx wrangler pages secret put APNS_TEAM_ID --project-name my-push-relay
   npx wrangler pages secret put APPS --project-name my-push-relay   # your app id(s), comma-separated
   npx wrangler pages deploy public --project-name my-push-relay --branch main
   ```

4. Make a Workers KV namespace (`npx wrangler kv namespace create push-keys`) and bind it to the project as
   `KEYS` (Workers & Pages > the project > Settings > Bindings), then deploy again. Without it everything else
   works, but an app that holds several servers gets no notifications.
5. Add your own domain to the project in the Cloudflare dashboard (Workers & Pages > the project >
   Custom domains) and check `https://<your domain>/healthz` says `"fcm": true, "apns": true`.

Keep `RELAY_SECRET` safe and don't change it: every pushKey is sealed with it, so a new one means
every device has to register again. Leave out the Firebase or Apple secrets to run one platform only.

The code is `lib/relay.js`; its tests are `test/push-relay.test.js` (`npm test`).

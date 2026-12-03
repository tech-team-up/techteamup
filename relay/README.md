# Feedback relay

The Help & feedback button in every TechTeamUp install sends reports here. The relay posts them to
this repository with the project's own GitHub App, so no install ever needs a GitHub account or token.

- A **Problem** becomes an issue labelled `bug` and `from-app`, laid out like the Bug report form.
- An **Idea** becomes a post in Discussions > Ideas, labelled `from-app`.
- A **Question** becomes a post in Discussions > Q&A, labelled `from-app`.

What reaches it has already been written up by the sender's own agent and cleaned by their install
(`src/help.js`, `src/scrub.js`). The relay runs the same clean-up again before posting, takes no
screenshots or files, and keeps nothing: it answers with the link and forgets the report.

## Limits

- Six reports an hour from one address, forty an hour from everyone (counted from what GitHub
  already holds with the `from-app` label).
- The same report sent twice within a day gets the first post's link back.
- Titles up to 120 characters, reports up to 8,000.

## API

`POST /api/report` with JSON `{ "kind": "problem" | "idea" | "question", "title": "...", "body": "...", "version": "..." }`.
It answers `201 { "url", "number", "type" }`, or an error status with `{ "error" }` in plain words.

## Running your own

A fork can run its own relay and point its installs at it with `HELP_RELAY_URL` in the app's env
file (`HELP_RELAY_URL=off` removes the button).

1. Create a GitHub App owned by your account or organisation with **Issues: read and write**,
   **Discussions: read and write** and **Metadata: read**, no webhook, and install it on your
   repository only. Create a `from-app` label and the `Ideas` and `Q&A` discussion categories.
2. Convert the app's private key to PKCS#8:
   `openssl pkcs8 -topk8 -nocrypt -in app.private-key.pem -out app.pkcs8.pem`
3. Deploy this folder to Cloudflare Pages (the free plan is enough):

   ```sh
   cd relay
   npx wrangler pages project create ttu-feedback --production-branch main
   npx wrangler pages secret put GITHUB_APP_ID --project-name ttu-feedback
   npx wrangler pages secret put GITHUB_INSTALLATION_ID --project-name ttu-feedback
   npx wrangler pages secret put GITHUB_APP_KEY --project-name ttu-feedback < app.pkcs8.pem
   npx wrangler pages secret put GITHUB_REPO --project-name ttu-feedback   # owner/name
   npx wrangler pages deploy public --project-name ttu-feedback --branch main
   ```

4. Add your own domain to the project in the Cloudflare dashboard (Workers & Pages > the project >
   Custom domains).

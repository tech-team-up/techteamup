# Contributing

Thanks for helping. Bug reports, ideas and code are all welcome. Please read the [vision](VISION.md) first: it is what every change is judged against.

## Bugs

Open an issue with the bug template: what you did, what you expected, what happened, and your version (`/api/version` on your install). Security problems go privately, never in an issue ([SECURITY.md](SECURITY.md)).

## Ideas

Start a discussion in the Ideas category. Describe the job you couldn't do, not the feature you'd build. That is what gets weighed against the vision.

## Pull requests

- Fixes and small improvements can go straight to a pull request. For anything bigger, or anything that changes what the product does or how it feels, start with an idea discussion so no work is wasted.
- Keep it simple: every option, screen or word is something every user has to understand. The smallest change that does the job wins.
- No build step, no new frameworks. Plain Node 22, Express, SQLite and server-rendered HTML.
- Add a test for new behaviour, and run `npm run check` (lint, tests, and the voice service's tests once `voice/setup.sh` has made `voice/.venv`). The same checks run on every pull request.
- Screens must work on a phone (360 to 412px wide) and a computer, in light and dark.
- Update the docs in the same pull request when behaviour changes.
- Never commit secrets, personal data or deployment details. Examples and fixtures use made-up people and companies (the seed's Sample Co, Harbour Coffee, Lumen Lighting) and example.com addresses. Configuration goes in the env file (see `.env.example`).

## How changes are reviewed

Every issue, idea and pull request is read and tracked by the maintainers. Fixes and small improvements that fit the vision are tested and merged. Changes to what the product does or how it feels are decided by the maintainers, and we'll say why either way.

By contributing you agree your work is licensed under the [MIT licence](LICENSE).

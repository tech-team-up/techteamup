# Contributing

Thanks for helping. Bug reports, ideas and code are all welcome. Please read the [vision](../VISION.md) first: every change is judged against it.

The full guide is at [techteamup.com/docs/contributing](https://techteamup.com/docs/contributing/). In short:

- Bugs: open an issue with the bug template, with your version from `/api/version`. Security problems go privately ([SECURITY.md](SECURITY.md)).
- Ideas: start a discussion in the Ideas category. Describe the job you couldn't do, not the feature you'd build.
- Pull requests: keep it simple, no build step or new frameworks, add a test and run `npm run check`, and make screens work on a phone and a computer, in light and dark. Never commit secrets, personal data or deployment details.

## The documentation lives on techteamup.com

The docs are at [techteamup.com/docs](https://techteamup.com/docs/), not in this repository. A pull request that changes what the product does must say which docs page (and section) needs updating and what it should now say. Every review checks the site's docs against the change before it is merged, and the page is updated when the change is released. How the code works, with file and test names, is in [docs/internals.md](../docs/internals.md): keep it current when you change the code it describes.

By contributing you agree your work is licensed under the [MIT licence](../LICENSE).

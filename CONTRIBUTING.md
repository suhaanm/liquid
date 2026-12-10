# Contributing to Liquid

Thanks for helping. Bug reports, ideas, docs fixes and pull requests are all welcome.

## Reporting bugs and asking for features

Open an [issue](https://github.com/suhaanm/liquid/issues/new/choose). For bugs, include the output of `liquid doctor`, your
stack (framework, browser, Node version), what you asked Liquid to do, and what happened. Remove tokens and keys first.
Security problems go through [private reporting](SECURITY.md), not issues.

## Setting up the repository

You need Node.js 22.13+ and git.

```bash
git clone https://github.com/suhaanm/liquid.git
cd liquid
npm install
npm run build          # builds dist/: the widget and dashboard bundles
npx playwright install chromium   # for the browser tests and `liquid check`
npm link               # optional: makes `liquid` run your working copy
```

Run Liquid from the repository with `node src/cli/index.js <command>` (or `liquid` after `npm link`). The server rebuilds the
browser bundles when you change files in `src/client`, `src/shared` or `dashboard`, so restarting `liquid dev` picks up edits.

For a quick loop with no AI calls, run the server with the scripted test agent:

```bash
cd demos && LIQUID_MOCK=../test/mock-agent.mjs LIQUID_PORT=4410 LIQUID_DATA_DIR=/tmp/liquid-mock node ../src/cli/index.js dev
```

## Where things are

| Path | What it is |
|---|---|
| `src/client/` | the browser script: widget (`widget/`), change runtime, page snapshots, sync and offline store |
| `src/server/` | the HTTP server (`app.js`), agent runs (`runs.js`, `agent/`), validation, sandboxed functions, data connectors (`data/`), settings, proxy, promote |
| `src/cli/` | the `liquid` command and `liquid init`'s stack detection (`install.js`) |
| `src/adapters/` | React, Next.js, Vue, Svelte and Node helpers |
| `dashboard/` | the owner console (vanilla JS, bundled by `scripts/build.mjs`) |
| `test/` | test suites; see [docs/testing.md](docs/testing.md) |
| `demos/` | the "Ops Desk" demo app built on eleven stacks, plus the real-world zoo |
| `docs/`, `website/` | documentation and the project site (deployed to GitHub Pages) |
| `install.sh` | the installer served at https://suhaanm.github.io/liquid/install.sh |
| `demos/real-world/` | harder apps; five open-source ones are fetched and patched by `clones.mjs` |

## Tests

```bash
npm test                      # fast: unit, sandbox, providers, API edge cases, data connectors, liquid init, AI settings
node test/package.test.mjs    # packs the npm package, installs it with install.sh, runs init, the server and a browser request
node test/runtime.test.mjs    # the change runtime in a real browser
```

The end-to-end suites, the demo apps and the real-world projects are described in [docs/testing.md](docs/testing.md). CI runs
`npm test` and the package test on every pull request.

## Pull requests

- Keep each pull request to one change, and describe what it does and how you tested it.
- Add or update a test for behaviour you change. Browser behaviour belongs in a Playwright suite.
- Match the existing style: modern JavaScript modules, no framework, small dependencies, comments that say why.
- Update the docs and `CHANGELOG.md` (under "Unreleased") when you change something people use.
- User-facing text should be plain and short, like the rest of the widget and dashboard.

## Releasing (maintainers)

1. Update `version` in `package.json` and move the "Unreleased" notes in `CHANGELOG.md` under the new version.
2. Commit and push `main`.
3. If the repository has no `NPM_TOKEN` secret or npm trusted publishing, publish to npm first with
   `npm publish --access public` (npm asks for your approval in the browser; the workflow skips versions already on npm).
4. Tag and push: `git tag v0.5.0 && git push origin v0.5.0`. The release workflow runs the tests, publishes `useliquid`
   to npm with provenance (unless it is already there), publishes the Docker images to `ghcr.io/suhaanm/liquid`, and
   creates the GitHub release with the changelog notes.

By contributing you agree that your contributions are licensed under the [MIT License](LICENSE), and to follow the
[code of conduct](CODE_OF_CONDUCT.md).

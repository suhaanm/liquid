# Troubleshooting

Start with `liquid doctor` in your app's folder. It checks Node, the AI provider in effect, the config, source access,
data connectors and whether the server is running, and says what to do about anything that's wrong. `liquid doctor --ai`
also sends one small request to the AI provider.

## Installing

**`liquid: command not found` right after installing.** The installer added Liquid's folder to your shell profile; open a new
terminal, or run the `export PATH=…` line it printed.

**"Liquid needs Node.js 22.13 or newer".** Liquid stores its data with Node's built-in SQLite, which arrived in 22.13. Install a
current Node from [nodejs.org](https://nodejs.org/en/download) (or `brew install node`, or `nvm install 22`).

**`npm install -g` fails with `EACCES`.** npm's global folder needs root on your system. Use the install script, which installs
into `~/.useliquid` instead. Don't use `sudo npm install -g`.

**The install is large or slow.** `npm install -g useliquid` includes the Claude Code binary that can ship with the Claude Agent
SDK (a 190 MB download) as an optional dependency, and npm doesn't let global installs skip it. The install script leaves it out;
Liquid then uses the `claude` on your PATH, or an API key.

**Windows.** The `liquid` command installs with `npm install -g useliquid`, but Liquid is developed and tested on macOS and Linux.
WSL is the most reliable way to run it on Windows today.

**Uninstall.** If you used the install script: `curl -fsSL https://suhaanm.github.io/liquid/install.sh | sh -s -- --uninstall`
(it removes `~/.useliquid` and the PATH line). With npm: `npm uninstall -g useliquid`. Each project's data stays in its
`.liquid/` folder.

## The orb doesn't appear

- Check the page has the script tag (view source) and that `http://localhost:4400/liquid.js` loads in a new tab while
  `liquid dev` is running.
- Look in the browser console. A CORS error means the page's origin isn't in `origins` (the default allows any
  `localhost` port); add it in `liquid.config.json`.
- If the app sends a Content-Security-Policy that lists hosts, add the Liquid server to `script-src` and `connect-src`
  (Liquid works with nonce and `strict-dynamic` policies too).
- A live site can't load scripts from your machine's `localhost`: deploy Liquid next to it over HTTPS
  ([Deploying](deploying.md)).
- Something already in the bottom-right corner? The orb moves clear of it; drag it to another corner, or set
  `data-position`.
- Add `?liquid=on` to the URL if safe mode was switched on (`?liquid=off` loads the app with no changes).

## Requests don't run

**"No AI provider is set up" / "Requests can't run yet".** Open the dashboard (the link `liquid dev` prints, or `liquid token`),
go to **Settings → AI provider**, choose a provider, paste a key, press **Test connection**, then **Save**.

**"Liquid could not sign in to Claude Code".** Run `claude` in a terminal and log in, then try again. Or choose an API provider in
Settings. `liquid doctor` shows which Claude Code binary Liquid uses.

**Test connection fails with a model.** Liquid needs a model that supports tool calling. Small local models often don't call
tools reliably; try a larger one, or another provider.

**"You have reached today's limit for changes".** Each person has a daily budget (`ai.budgetPerUserPerDayUsd`, default $10), adjustable in
Settings → AI provider → Advanced and limits.

## The server

**`Port 4400 is in use`.** Another Liquid (or something else) is running. Stop it, or use `liquid dev --port 4500` and point the
script tag at that port (`liquid init --server http://localhost:4500` does both).

**The dashboard asks for an admin token, or says "That token was not accepted".** Open it with the link `liquid dev` prints (it
carries the admin token after `#token=`), or run `liquid token`. On a server the token is `LIQUID_ADMIN_TOKEN`.

**Changes from before are gone.** Liquid keeps everything in the project's `.liquid/` folder (or `LIQUID_DATA_DIR`). On a server,
make sure that folder is on a persistent disk.

## Still stuck

Open an [issue](https://github.com/suhaanm/liquid/issues/new/choose) with the output of `liquid doctor`, your stack, and what you
expected to happen. Please remove tokens and keys first.

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)

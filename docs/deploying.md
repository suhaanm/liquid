# Deploying to a server

Changes live in Liquid's database and are applied by the script in each person's browser, so making, keeping, repairing or
undoing a change never redeploys your app. You deploy Liquid once, next to your app, and choose the AI model in its dashboard.

## What a deployment needs

- A host that runs Node 22.13+ or containers (a VM, Fly.io, Render, Railway, Kubernetes…), reachable over **HTTPS**. Browsers
  block public sites from loading scripts from `http://` or from someone's localhost.
- A **persistent disk** for `LIQUID_DATA_DIR` (one SQLite database).
- **Signed identity**, so people can't pretend to be each other: your backend signs a short token for the signed-in person.
  See [Identity](identity.md).
- An **API key** for an AI provider. The Claude Code sign-in is for your own machine; servers use a key.

## Option A: the Docker image

```bash
docker run -d --name liquid -p 4400:4400 -v liquid-data:/data \
  -e LIQUID_PROJECT=my-app \
  -e LIQUID_ORIGINS=https://app.example.com \
  -e LIQUID_IDENTITY=signed \
  -e LIQUID_SECRET=$(openssl rand -hex 32) \
  -e LIQUID_SETTINGS_KEY=$(openssl rand -hex 32) \
  -e LIQUID_ADMIN_TOKEN=$(openssl rand -hex 24) \
  ghcr.io/suhaanm/liquid
```

Keep the three secrets somewhere safe (your platform's secret store): `LIQUID_SECRET` signs people's tokens (your backend needs it
too), `LIQUID_SETTINGS_KEY` encrypts the API keys you save in the dashboard, and `LIQUID_ADMIN_TOKEN` opens the dashboard.

For anything beyond these variables (data connectors, capabilities, several projects), mount a config file:
`-v "$PWD/liquid.config.json:/app/liquid.config.json:ro"`. The image is built from the [Dockerfile](../Dockerfile) in this repo,
if you'd rather build your own.

## Option B: Node directly

```bash
curl -fsSL https://suhaanm.github.io/liquid/install.sh | sh     # or: npm install -g useliquid
LIQUID_HOST=0.0.0.0 LIQUID_PORT=4400 LIQUID_DATA_DIR=/var/lib/liquid \
LIQUID_ORIGINS=https://app.example.com LIQUID_IDENTITY=signed \
LIQUID_SECRET=… LIQUID_SETTINGS_KEY=… LIQUID_ADMIN_TOKEN=… liquid start
```

Run it under your usual process manager (systemd, pm2, your platform's runner) from a folder holding `liquid.config.json` if you
have one. The install script puts the command at `~/.useliquid/bin/liquid`; use that full path in a service file.

## Then

1. **Point your app at it**: `<script src="https://liquid.example.com/liquid.js" data-project="my-app" data-token="…" async></script>`,
   where `data-token` is the signed token for the person viewing the page (or use `data-identity="/api/me"`, see [Identity](identity.md)).
2. **Choose the AI** at `https://liquid.example.com/dashboard#token=<LIQUID_ADMIN_TOKEN>`: Settings → AI provider → choose a
   provider → paste an API key → Test connection → Save. The next request uses it, with no restart. See [AI providers](ai-providers.md).
3. **Check it**: `liquid doctor --ai` on the server (or `docker exec liquid node src/cli/index.js doctor --ai`).

## Behind a reverse proxy

Forward the public host, and let server-sent events through unbuffered. For nginx:

```nginx
location / {
  proxy_pass http://127.0.0.1:4400;
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-Host $host;
  proxy_http_version 1.1;
}
location ~ ^/v1/(stream|runs/.*/events) {
  proxy_pass http://127.0.0.1:4400;
  proxy_set_header Host $host;
  proxy_http_version 1.1;
  proxy_buffering off;
  proxy_read_timeout 1h;
}
```

The dashboard is served by Liquid itself and doesn't need to be listed in `origins`.

## Environment variables

| Variable | Meaning |
|---|---|
| `LIQUID_HOST` | address to listen on (`127.0.0.1` by default; `0.0.0.0` on a server; the Docker image sets it) |
| `LIQUID_PORT` | port (4400) |
| `LIQUID_DATA_DIR` | where the SQLite database and admin token live (`.liquid`; `/data` in the Docker image) |
| `LIQUID_PROJECT` | the project id (defaults to the folder name) |
| `LIQUID_ORIGINS` | comma-separated sites allowed to embed Liquid, e.g. `https://app.example.com,https://*.example.com` |
| `LIQUID_IDENTITY` | `open` (default, for local use) or `signed` |
| `LIQUID_SECRET` | the HS256 secret your backend signs people's tokens with (required for `signed`) |
| `LIQUID_OWNERS` | comma-separated user ids who get owner tools |
| `LIQUID_ADMIN_TOKEN` | the dashboard's admin token (otherwise generated and stored in the data folder) |
| `LIQUID_SETTINGS_KEY` | encrypts API keys saved in the dashboard (otherwise derived from a secret in the database) |
| `LIQUID_PROVIDER`, `LIQUID_MODEL`, `LIQUID_EFFORT` | the AI provider, model and effort when nothing is saved in the dashboard |
| `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, … | provider keys; see [AI providers](ai-providers.md) |
| `RESEND_API_KEY` | send server-function emails through Resend |

Settings saved in the dashboard win over the config file and these variables. The full config file is described in
[Configuration](configuration.md).

---
[Docs home](README.md) · [Getting started](getting-started.md) · [AI providers](ai-providers.md) · [Deploying](deploying.md) · [Configuration](configuration.md) · [CLI](cli.md)

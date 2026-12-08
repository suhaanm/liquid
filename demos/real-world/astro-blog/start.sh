#!/bin/sh
# Liquid zoo: astro-blog (Astro blog template + Preact islands) on http://localhost:5205
set -e
cd "$(dirname "$0")"
[ -d node_modules ] || npm install --no-audit --no-fund
export ASTRO_TELEMETRY_DISABLED=1
# --ignore-lock keeps the server in the foreground: Astro 7 otherwise detaches into a
# background daemon when it detects an AI agent, which start.mjs could not stop.
exec ./node_modules/.bin/astro dev --port 5205 --ignore-lock

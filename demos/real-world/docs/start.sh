#!/bin/sh
# Liquid zoo: docs (Docusaurus classic) on http://localhost:5204
set -e
cd "$(dirname "$0")"
[ -d node_modules ] || npm install --no-audit --no-fund
export NO_UPDATE_NOTIFIER=1
exec ./node_modules/.bin/docusaurus start --port 5204 --no-open

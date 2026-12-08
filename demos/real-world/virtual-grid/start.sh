#!/bin/sh
# Liquid zoo: virtual-grid (Vite + React + TanStack Table v8 + TanStack Virtual) on http://localhost:5209
set -e
cd "$(dirname "$0")"
[ -d node_modules ] || npm install --no-audit --no-fund
exec ./node_modules/.bin/vite --port 5209 --strictPort

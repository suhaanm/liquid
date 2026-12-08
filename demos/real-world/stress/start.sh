#!/bin/sh
# Liquid zoo: stress (hand-written vanilla page, node:http, no dependencies) on http://localhost:5208
set -e
cd "$(dirname "$0")"
exec node server.mjs

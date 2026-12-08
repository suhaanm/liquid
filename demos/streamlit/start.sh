#!/usr/bin/env bash
# Ops Desk - Streamlit demo. Creates ./.venv on first run, installs pinned deps, starts on :5110.
# DEMO_VERSION=2 ./start.sh starts "release 2" (renamed labels/columns/containers, same features).
set -euo pipefail
cd "$(dirname "$0")"

PYTHON="${PYTHON:-python3}"
if [ ! -x .venv/bin/python ]; then
  echo "Creating virtualenv in $(pwd)/.venv"
  "$PYTHON" -m venv .venv
fi

# Reinstall only when requirements.txt changes.
STAMP=.venv/.requirements.sha256
SUM="$(.venv/bin/python -c 'import hashlib;print(hashlib.sha256(open("requirements.txt","rb").read()).hexdigest())')"
if [ ! -f "$STAMP" ] || [ "$(cat "$STAMP")" != "$SUM" ]; then
  echo "Installing requirements (first run can take a minute)"
  .venv/bin/python -m pip install --disable-pip-version-check --quiet -r requirements.txt
  echo "$SUM" > "$STAMP"
fi

export PYTHONUNBUFFERED=1
exec .venv/bin/python -m streamlit run app.py \
  --server.headless true \
  --browser.gatherUsageStats false \
  --server.port 5110

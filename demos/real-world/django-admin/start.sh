#!/bin/sh
# Liquid zoo: django-admin (Django 5.2 admin, login-protected) on http://127.0.0.1:5206/admin/
# Creates .venv on first run, migrates, seeds once (test login in seed.json), then serves.
set -e
cd "$(dirname "$0")"
[ -x .venv/bin/python ] || python3 -m venv .venv
.venv/bin/python -c "import django" 2>/dev/null ||
  .venv/bin/python -m pip install --quiet --disable-pip-version-check -r requirements.txt
.venv/bin/python manage.py migrate --noinput
.venv/bin/python manage.py seed_demo
exec .venv/bin/python manage.py runserver 127.0.0.1:5206

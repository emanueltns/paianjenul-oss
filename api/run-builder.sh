#!/bin/sh
# Runs one builder with the settings from .env, for cron:
#   run-builder.sh refresh.py
#   run-builder.sh anaf_status.py backfill --days 30
cd "$(dirname "$0")" || exit 1
set -a
. ./.env
set +a
exec python3 "$@"

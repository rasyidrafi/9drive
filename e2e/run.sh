#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
project="nine-e2e-$(date +%s)-$$-$RANDOM"
compose() { docker compose --env-file /dev/null -p "$project" -f compose.yaml "$@"; }
cleanup() { compose down --volumes --remove-orphans --rmi local; }
trap cleanup EXIT
compose build
compose up --wait --wait-timeout 150 frontend
compose run --rm --no-deps browser

#!/usr/bin/env bash
# A separate Compose project, with no host ports, external credentials or data.
set -euo pipefail
cd "$(dirname "$0")"
project="nine-media-e2e-$(date +%s)-$$-$RANDOM"
export FIXTURE_THUMBNAIL_ID="$(openssl rand -hex 16)" FIXTURE_COMPRESSION_ID="$(openssl rand -hex 16)"
export FIXTURE_PROCESSING_ID="$(openssl rand -hex 16)" FIXTURE_RECOVERY_ID="$(openssl rand -hex 16)"
# Keep the base Compose file's feature switches independent of the caller's
# shell, just as --env-file /dev/null isolates it from deployment .env files.
export VITE_THUMBNAIL_REUSE=true
# Use Compose directly for the processing Dockerfile outside the backend context.
compose() { COMPOSE_BAKE=false docker compose --env-file /dev/null -p "$project" -f compose.yaml -f compose.media.yaml "$@"; }
cleanup() { compose down --volumes --remove-orphans --rmi local; }
trap cleanup EXIT

compose build s3-cert backend worker-seed media-worker compression-worker processing-worker recovery-coordinator recovery-worker rendition-image rendition-video frontend s3 media-browser
compose up --wait --wait-timeout 180 frontend
compose up -d --no-deps worker-seed media-worker compression-worker processing-worker recovery-coordinator recovery-worker rendition-image rendition-video
if (( $# )); then
  compose run --rm --no-deps -T media-browser bun test "$@" ./media-preview.mjs
else
  compose run --rm --no-deps -T media-browser
fi

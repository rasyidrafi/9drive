#!/usr/bin/env bash
# A separate Compose project, with no host ports, external credentials or data.
set -euo pipefail
cd "$(dirname "$0")"
project="nine-media-e2e-$(date +%s)-$$-$RANDOM"
# Keep the base Compose file's feature switches independent of the caller's
# shell, just as --env-file /dev/null isolates it from deployment .env files.
export THUMBNAIL_REVALIDATION=true VITE_THUMBNAIL_REUSE=true
export COMPRESSION_IMAGE_ENABLED=true COMPRESSION_VIDEO_ENABLED=false
# Use Compose directly for the processing Dockerfile outside the backend context.
compose() { COMPOSE_BAKE=false docker compose --env-file /dev/null -p "$project" -f compose.yaml -f compose.media.yaml "$@"; }
cleanup() { compose down --volumes --remove-orphans --rmi local; }
trap cleanup EXIT

compose build backend media-worker compression-worker processing-worker frontend s3 media-browser rendition-image rendition-video
compose up --wait --wait-timeout 180 frontend rendition-image rendition-video
if (( $# )); then
  compose run --rm --no-deps -T media-browser node --test "$@" media-preview.mjs
else
  compose run --rm --no-deps -T media-browser
fi

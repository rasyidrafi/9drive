#!/bin/sh
set -eu
umask 077

# Read the shared credential created by the backend into process.env before
# loading the media worker. Only the stable token file is mounted; provider
# credentials and the durable output volume are never exposed to this service.
token_file="${MEDIA_WORKER_TOKEN_FILE:-/var/lib/9drive/media-secrets/token}"
token_helper="${WORKER_TOKEN_HELPER:-/usr/local/lib/9drive/worker-token.cjs}"

attempt=0
while [ ! -s "$token_file" ]; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 90 ]; then
    echo 'Media worker credential is not available.' >&2
    exit 1
  fi
  sleep 1
done
node "$token_helper" check "$token_file"
MEDIA_WORKER_TOKEN="$(cat -- "$token_file")"
export MEDIA_WORKER_TOKEN

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

exec node dist/scripts/media-worker.js

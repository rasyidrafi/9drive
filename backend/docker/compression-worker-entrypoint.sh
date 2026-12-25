#!/bin/sh
set -eu
umask 077

# Read the shared credential created by the backend into process.env before
# loading the compression worker. Only the stable token file is mounted;
# provider credentials, the database and the durable media volume are never
# exposed to this service.
token_file="${COMPRESSION_WORKER_TOKEN_FILE:-/var/lib/9drive/compression-secrets/token}"
token_helper="${WORKER_TOKEN_HELPER:-/usr/local/lib/9drive/worker-token.cjs}"

attempt=0
while [ ! -s "$token_file" ]; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 90 ]; then
    echo 'Compression worker credential is not available.' >&2
    exit 1
  fi
  sleep 1
done
node "$token_helper" check "$token_file"
COMPRESSION_WORKER_TOKEN="$(cat -- "$token_file")"
export COMPRESSION_WORKER_TOKEN

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

exec node dist/scripts/compression-worker.js

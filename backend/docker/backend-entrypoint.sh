#!/bin/sh
set -eu
umask 077

# Provision/read the deployment-generated worker credentials before Node loads.
# The values are never printed; they are read from private shared volumes.
token_file="${MEDIA_WORKER_TOKEN_FILE:-/var/lib/9drive/media-secrets/token}"
token_helper="${WORKER_TOKEN_HELPER:-/usr/local/lib/9drive/worker-token.cjs}"
node "$token_helper" ensure "$token_file"
MEDIA_WORKER_TOKEN="$(cat -- "$token_file")"
export MEDIA_WORKER_TOKEN

if [ -n "${COMPRESSION_WORKER_TOKEN_FILE:-}" ]; then
  compression_token_file="$COMPRESSION_WORKER_TOKEN_FILE"
  node "$token_helper" ensure "$compression_token_file"
  COMPRESSION_WORKER_TOKEN="$(cat -- "$compression_token_file")"
  export COMPRESSION_WORKER_TOKEN
fi

if [ -n "${PROCESSING_WORKER_TOKEN_FILE:-}" ]; then
  node "$token_helper" ensure "$PROCESSING_WORKER_TOKEN_FILE"
  PROCESSING_WORKER_TOKEN="$(cat -- "$PROCESSING_WORKER_TOKEN_FILE")"
  export PROCESSING_WORKER_TOKEN
fi

# Extra arguments support `docker compose run backend <command>` while keeping
# the same environment preparation and never bypassing the credential.
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

npm run db:migrate:deploy
npm run seed:google-config:docker
exec node dist/server.js

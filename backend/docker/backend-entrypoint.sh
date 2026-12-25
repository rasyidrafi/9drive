#!/bin/sh
set -eu
umask 077

# Provision/read the deployment-generated media credential before Node loads.
# The value is never printed; it is read from the private shared volume.
token_file="${MEDIA_WORKER_TOKEN_FILE:-/var/lib/9drive/media-secrets/token}"
token_helper="${MEDIA_TOKEN_HELPER:-/usr/local/lib/9drive/media-token.cjs}"
node "$token_helper" ensure "$token_file"
MEDIA_WORKER_TOKEN="$(cat -- "$token_file")"
export MEDIA_WORKER_TOKEN

# Extra arguments support `docker compose run backend <command>` while keeping
# the same environment preparation and never bypassing the credential.
if [ "$#" -gt 0 ]; then
  exec "$@"
fi

npm run db:migrate:deploy
npm run seed:google-config:docker
exec node dist/server.js

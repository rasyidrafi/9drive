#!/bin/sh
set -eu
umask 077

if [ "$#" -gt 0 ]; then
  exec "$@"
fi

bun run db:migrate:deploy
bun run seed:google-config:docker
exec bun src/server.ts

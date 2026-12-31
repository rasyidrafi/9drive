#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source /etc/os-release
[[ $ID == debian && $VERSION_ID == 13 && $(uname -m) == x86_64 ]]
[[ $(bun --version) == 1.5.0 ]]
BUN_BIN=$(bun -e 'process.stdout.write(process.execPath)')
[[ -x $BUN_BIN && $("$BUN_BIN" --version) == 1.5.0 ]]
[[ $1 =~ ^[a-f0-9]{40}$ ]]
# Package only a clean export, never local environment files or development dependencies.
for dir in frontend backend backend/src/modules/ai; do
  [[ ! -d $dir/node_modules && ! -e $dir/.env ]]
done
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage"/{bin,backend,contracts/ai}
install -m755 "$BUN_BIN" "$stage/bin/bun"
cp contracts/ai/profiles.json "$stage/contracts/ai/"
cp LICENSE "$stage/"
printf '%s\n' "$1" > "$stage/REVISION"
(
  cd frontend
  bun install --frozen-lockfile
  VITE_API_URL=/api bun run build:ai
  cp -R dist "$stage/frontend"
  # WHY: Files copied from the git export (PWA icons, favicon, licenses) keep
  # their 0600 mode through `cp -R`; on Ono nginx runs as www-data (neither
  # root nor nineapp) and 403s them, breaking PWA installability and the
  # service-worker precache. Built assets are already world-readable.
  chmod -R a+rX "$stage/frontend"
)
(
  cd backend
  cp -R prisma package.json bun.lock "$stage/backend/"
  bun install --frozen-lockfile
  (cd src/modules/ai && bun install --frozen-lockfile)
  bun run prisma:generate
  bun run build:ai
  bun native/stage-control-source.mjs ai "$stage/backend/src"
  cp src/modules/ai/{package.json,bun.lock} "$stage/backend/src/modules/ai/"
)
(
  cd "$stage/backend"
  PRISMA_SKIP_POSTINSTALL_GENERATE=true bun install --frozen-lockfile --omit dev --omit optional
  [[ ! -e node_modules/sharp && ! -e node_modules/exifr && ! -e node_modules/@img ]]
  (cd src/modules/ai && bun install --frozen-lockfile --omit dev)
  bun run prisma:generate
  bun -e 'import { hash, verify } from "argon2"; if (!await verify(await hash("fixture"), "fixture")) process.exit(1)'
)
asset=9drive-debian13-amd64.tar.gz
tar -C "$stage" -czf "$asset" .
sha256sum "$asset" > "$asset.sha256"

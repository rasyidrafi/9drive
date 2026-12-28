#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
source /etc/os-release
[[ $ID == debian && $VERSION_ID == 13 && $(uname -m) == x86_64 ]]
[[ $(bun --version) == 1.5.0 ]]
[[ $1 =~ ^[a-f0-9]{40}$ ]]
# Package only a clean export, never local environment files or development dependencies.
for dir in frontend backend backend/src/modules/ai; do
  [[ ! -d $dir/node_modules && ! -e $dir/.env ]]
done
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage"/{bin,backend,contracts/ai}
install -m755 "$(command -v bun)" "$stage/bin/bun"
sh backend/native/build.sh "$stage/bin/9drive-video"
cp contracts/ai/profiles.json "$stage/contracts/ai/"
cp LICENSE "$stage/"
printf '%s\n' "$1" > "$stage/REVISION"
(
  cd frontend
  bun install --frozen-lockfile
  VITE_API_URL=/api bun run build:ai
  cp -R dist "$stage/frontend"
)
(
  cd backend
  cp -R src prisma package.json bun.lock "$stage/backend/"
  bun install --frozen-lockfile
  (cd src/modules/ai && bun install --frozen-lockfile)
  bun run prisma:generate
  bun run build:ai
)
(
  cd "$stage/backend"
  PRISMA_SKIP_POSTINSTALL_GENERATE=true bun install --frozen-lockfile --omit dev
  (cd src/modules/ai && bun install --frozen-lockfile --omit dev)
  bun run prisma:generate
)
asset=9drive-debian13-amd64.tar.gz
tar -C "$stage" -czf "$asset" .
sha256sum "$asset" > "$asset.sha256"

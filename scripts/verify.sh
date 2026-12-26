#!/usr/bin/env bash
# Run in a clean checkout. DB calls in the unit suites are mocked.
set -euo pipefail
cd "$(dirname "$0")/.."
case ${1:-core} in
  core|ai) ;;
  *) echo 'Usage: scripts/verify.sh [core|ai]' >&2; exit 2 ;;
esac
command -v ffmpeg >/dev/null || { echo 'FFmpeg is required for the media tests.' >&2; exit 1; }
(
  cd backend
  tools=$(mktemp -d)
  trap 'rm -rf -- "$tools"' EXIT
  sh native/build.sh "$tools/9drive-video"
  export PATH="$tools:$PATH"
  npm ci --include=dev --no-audit --no-fund
  export DATABASE_URL=mysql://fixture:fixture@127.0.0.1:1/unused
  npx --no-install prisma validate
  npx --no-install prisma generate
  if [[ ${1:-core} == ai ]]; then
    npm ci --prefix src/modules/ai --no-audit --no-fund
    npm run build:ai
    npm run test:ai
  else
    npm run build
    npm run test:1
    npm run test:2
    npm run test:3
  fi
)
(
  cd frontend
  npm ci --include=dev --no-audit --no-fund
  if [[ ${1:-core} == ai ]]; then
    npm run build:ai
    npm run test:ai
  else
    npm run build
    npm run test:1
    npm run test:2
  fi
)
if [[ ${1:-core} == core ]]; then
  node scripts/check-core.mjs
  exit 0
fi
(
  cd worker
  python3 -B -m unittest discover -s tests
)

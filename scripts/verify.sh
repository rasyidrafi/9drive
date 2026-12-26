#!/usr/bin/env bash
# Run in a clean checkout. DB calls in the unit suites are mocked.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:-core}
case $mode in
  core|backend|frontend|ai) ;;
  *) echo 'Usage: scripts/verify.sh [core|backend|frontend|ai]' >&2; exit 2 ;;
esac

verify_backend() (
  command -v ffmpeg >/dev/null || { echo 'FFmpeg is required for the media tests.' >&2; exit 1; }
  cd backend
  tools=$(mktemp -d)
  trap 'rm -rf -- "$tools"' EXIT
  sh native/build.sh "$tools/9drive-video"
  export PATH="$tools:$PATH"
  npm ci --include=dev --no-audit --no-fund
  export DATABASE_URL=mysql://fixture:fixture@127.0.0.1:1/unused
  npx --no-install prisma validate
  npx --no-install prisma generate
  if [[ $mode == ai ]]; then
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

verify_frontend() (
  cd frontend
  npm ci --include=dev --no-audit --no-fund
  if [[ $mode == ai ]]; then
    npm run build:ai
    npm run test:ai
  else
    npm run build
    npm run test:1
    npm run test:2
  fi
)

if [[ $mode != frontend ]]; then
  verify_backend
fi
if [[ $mode != backend ]]; then
  verify_frontend
fi
case $mode in
  core) node scripts/check-core.mjs ;;
  backend|frontend) node scripts/check-core.mjs "$mode" ;;
  ai) (cd worker && python3 -B -m unittest discover -s tests) ;;
esac

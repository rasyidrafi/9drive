#!/usr/bin/env bash
# Run in a clean checkout. DB calls in the unit suites are mocked.
set -euo pipefail
cd "$(dirname "$0")/.."
mode=${1:-core}
if [[ $# -gt 1 || ! $mode =~ ^(core|backend|frontend|ai)$ ]]; then
  echo 'Usage: scripts/verify.sh [core|backend|frontend|ai]' >&2
  exit 2
fi

verify_backend() (
  command -v ffmpeg >/dev/null || { echo 'FFmpeg is required for the media tests.' >&2; exit 1; }
  cd backend
  tools=$(mktemp -d)
  trap 'rm -rf -- "$tools"' EXIT
  sh native/build.sh "$tools/9drive-video"
  export PATH="$tools:$PATH"
  bun install --frozen-lockfile
  export DATABASE_URL=mysql://fixture:fixture@127.0.0.1:1/unused
  bun run --bun prisma validate
  bun run prisma:generate
  if [[ $mode == ai ]]; then
    (cd src/modules/ai && bun install --frozen-lockfile)
    bun run build:ai
    bun run test:ai
  else
    bun run build
    bun native/stage-control-source.mjs ai --check
    bun run test:1
    bun run test:2
    bun run test:3
  fi
)

verify_frontend() (
  cd frontend
  bun install --frozen-lockfile
  if [[ $mode == ai ]]; then
    bun run build:ai
    bun run test:ai
  else
    bun run build
    bun run test:1
    bun run test:2
  fi
)

if [[ $mode != frontend ]]; then
  verify_backend
fi
if [[ $mode != backend ]]; then
  verify_frontend
fi
case $mode in
  core) bun scripts/check-core.mjs ;;
  backend|frontend) bun scripts/check-core.mjs "$mode" ;;
  ai) (cd worker && python3 -B -m unittest discover -s tests) ;;
esac

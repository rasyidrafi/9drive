#!/usr/bin/env bash
# Run in a clean checkout. DB calls in the unit suites are mocked.
set -euo pipefail
cd "$(dirname "$0")/.."
command -v ffmpeg >/dev/null || { echo 'FFmpeg is required for the media tests.' >&2; exit 1; }
(
  cd backend
  npm ci --include=dev --no-audit --no-fund
  export DATABASE_URL=mysql://fixture:fixture@127.0.0.1:1/unused
  npx --no-install prisma validate
  npx --no-install prisma generate
  npm run build
  node --import tsx --test tests/*.test.ts
)
(
  cd frontend
  npm ci --include=dev --no-audit --no-fund
  npm run build
  npm test
)
(
  cd worker
  python3 -B -m unittest discover -s tests
)

#!/usr/bin/env bash
# Match backend/Dockerfile: older distro FFmpeg builds cannot decode piped APNG.
set -euo pipefail
cd "$(dirname "$0")/.."
docker run --rm -v "$PWD:/app" -w /app node:24-alpine sh -ec '
  if [ "${1:-core}" = frontend ]; then
    apk add --no-cache bash
  else
    apk add --no-cache bash build-base ffmpeg ffmpeg-dev pkgconf python3
  fi
  exec scripts/verify.sh "$@"
' sh "$@"

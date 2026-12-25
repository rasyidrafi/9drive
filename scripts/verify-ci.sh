#!/usr/bin/env bash
# Match backend/Dockerfile: older distro FFmpeg builds cannot decode piped APNG.
set -euo pipefail
cd "$(dirname "$0")/.."
docker run --rm -v "$PWD:/app" -w /app node:24-alpine sh -ec '
  apk add --no-cache bash build-base ffmpeg ffmpeg-dev pkgconf python3
  exec scripts/verify.sh "$@"
' sh "$@"

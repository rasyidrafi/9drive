#!/usr/bin/env bash
# Match backend/Dockerfile: older distro FFmpeg builds cannot decode piped APNG.
set -euo pipefail
cd "$(dirname "$0")/.."
cache_args=()
if [[ ${VERIFY_CI_CACHE_DOWNLOADS:-} == 1 && $# == 1 && $1 =~ ^(backend|frontend)$ ]]; then
  cache_dir=${RUNNER_TEMP:?Runner temp directory is required}/9drive-bun-downloads
  [[ ! -L $cache_dir ]] || { echo 'Refusing a symlinked Bun cache directory.' >&2; exit 1; }
  mkdir -p -- "$cache_dir"
  cache_args=(
    --mount "type=bind,source=$cache_dir,target=/bun-downloads"
    -e BUN_INSTALL_CACHE_DIR=/bun-downloads
    -e "VERIFY_CI_RUN_AS=$(id -u):$(id -g)"
  )
fi
test_args=()
if [[ ${GITHUB_ACTIONS:-} == true && ${VERIFY_CI_PARALLEL_SHARDS:-} == 1 && $# == 1 && $1 =~ ^(backend|frontend)$ ]]; then
  test_args=(-e VERIFY_CI_PARALLEL_SHARDS=1)
fi
docker run --rm -v "$PWD:/app" "${cache_args[@]}" "${test_args[@]}" -w /app --entrypoint sh \
  "oven/bun:${VERIFY_CI_BUN_VERSION:-1.5.0}-alpine" -ec '
  extra=
  if [ -n "${VERIFY_CI_RUN_AS:-}" ]; then extra=su-exec; fi
  if [ "${1:-core}" = frontend ]; then
    apk add --no-cache bash $extra
  else
    apk add --no-cache bash build-base ffmpeg ffmpeg-dev openssl pkgconf python3 $extra
  fi
  if [ -n "${VERIFY_CI_RUN_AS:-}" ]; then
    # Keep cache entries runner-owned and all other home data container-local.
    HOME=$(mktemp -d)
    export HOME
    chown "$VERIFY_CI_RUN_AS" "$HOME"
    exec su-exec "$VERIFY_CI_RUN_AS" scripts/verify.sh "$@"
  fi
  exec scripts/verify.sh "$@"
' sh "$@"

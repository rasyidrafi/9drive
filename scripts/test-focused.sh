#!/usr/bin/env bash
set -euo pipefail

case ${PWD##*/} in
  backend) extension=ts; example=tests/google-startup.test.ts ;;
  frontend) extension=mjs; example=tests/video-player.test.mjs ;;
  *) echo 'Run from backend/ or frontend/.' >&2; exit 2 ;;
esac

usage() {
  echo 'ERROR: Full npm test is disabled. Run only tests affected by your changes.' >&2
  echo "Example: ../scripts/safe-check.sh npm test -- $example" >&2
  exit 2
}

(( $# > 0 )) || usage
# A shell may expand tests/*.test.* before npm receives it.
core=(tests/*.test."$extension")
(( $# < ${#core[@]} )) || usage
for file in "$@"; do
  [[ $file =~ ^(\./)?tests/(ai/)?[a-zA-Z0-9_.-]+\.test\.$extension$ && -f $file ]] || usage
done

export NODE_COMPILE_CACHE=./node_modules/.cache/node-compile
if [[ $extension == ts ]]; then
  exec sh native/with-video.sh node --import tsx --test --test-concurrency=1 "$@"
fi
exec node --test --test-concurrency=1 "$@"

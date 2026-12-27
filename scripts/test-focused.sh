#!/usr/bin/env bash
set -euo pipefail

case ${PWD##*/} in
  backend) extension=ts; example=tests/google-startup.test.ts ;;
  frontend) extension=mjs; example=tests/video-player.test.mjs ;;
  *) echo 'Run from backend/ or frontend/.' >&2; exit 2 ;;
esac

usage() {
  echo 'ERROR: Full bun run test is disabled. Run only tests affected by your changes.' >&2
  echo "Example: ../scripts/safe-check.sh bun run test -- $example" >&2
  exit 2
}

if [[ ${1:-} == -- ]]; then shift; fi
(( $# > 0 )) || usage
# A shell may expand tests/*.test.* before Bun receives it.
core=(tests/*.test."$extension")
(( $# < ${#core[@]} )) || usage
files=()
for file in "$@"; do
  [[ $file =~ ^(\./)?tests/(ai/)?[a-zA-Z0-9_.-]+\.test\.$extension$ && -f $file ]] || usage
  files+=("./${file#./}")
done

command=(bun test --isolate --timeout 30000 "${files[@]}")
if [[ $extension == ts ]]; then
  exec sh native/with-video.sh "${command[@]}"
fi
exec "${command[@]}"

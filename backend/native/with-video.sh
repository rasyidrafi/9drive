#!/bin/sh
# verify.sh already supplies a freshly built decoder. Standalone npm tests need one too.
set -eu
if command -v 9drive-video >/dev/null; then
  exec "$@"
fi

tools=$(mktemp -d)
trap 'rm -rf -- "$tools"' EXIT
# Mise may install FFmpeg and its development libraries under a private prefix.
prefix=$(dirname "$(dirname "$(command -v ffmpeg)")")
if [ -f "$prefix/lib/pkgconfig/libavformat.pc" ]; then
  export PKG_CONFIG_PATH="$prefix/lib/pkgconfig${PKG_CONFIG_PATH:+:$PKG_CONFIG_PATH}"
fi
# The decoder intentionally receives only PATH, not LD_LIBRARY_PATH.
LD_RUN_PATH=$(pkg-config --variable=libdir libavformat)
export LD_RUN_PATH
sh native/build.sh "$tools/9drive-video"
PATH="$tools:$PATH" "$@"

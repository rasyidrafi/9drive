#!/bin/sh
set -eu
cd "$(dirname "$0")"
# Intentionally link only the demux, decode, pixel conversion and utility APIs.
# shellcheck disable=SC2046
exec "${CC:-cc}" -std=c11 -O2 -Wall -Wextra -Werror=implicit-function-declaration \
  -o "${1:?output executable required}" video.c \
  $(pkg-config --cflags --libs libavformat libavcodec libavutil libswscale) -lm

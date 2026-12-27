# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0-alpine AS bun-base
# Use the same Alpine release as the runtime for the libav ABI. Only the
# pipe-based seek adapter is copied; compilers and headers stay in this stage.
FROM bun-base AS video-build
RUN --mount=type=cache,target=/var/cache/apk,sharing=locked \
    apk --cache-dir /var/cache/apk add build-base ffmpeg-dev pkgconf
COPY native/build.sh native/video.c /src/native/
RUN sh /src/native/build.sh /9drive-video

FROM bun-base AS ai-deps
WORKDIR /deps
ARG AI_ENABLED=false
# Keep a required input so the glob can be empty in a core-only checkout.
COPY native/build.sh src/modules/ai/package.json* src/modules/ai/bun.lock* /inputs/
RUN --mount=type=cache,id=9drive-bun-1.5-ai,target=/root/.bun/install/cache,sharing=locked \
    mkdir /installed && if [ "$AI_ENABLED" = true ]; then \
      cp /inputs/package.json /inputs/bun.lock ./ && \
      bun install --frozen-lockfile --omit dev --cache-dir /root/.bun/install/cache && \
      mkdir -p /installed/src/modules/ai && mv node_modules /installed/src/modules/ai/; \
    fi

FROM bun-base AS base

WORKDIR /app

# The built-in workers run as this unprivileged user; images stay shared with
# the backend so all services use the same Sharp/FFmpeg and credential wrappers.
RUN addgroup -S -g 10001 media \
  && adduser -S -D -H -u 10001 -G media media \
  && mkdir -p /var/lib/9drive /var/lib/9drive/renditions \
  && chmod 0755 /var/lib/9drive \
  && mkdir -p /var/lib/9drive/worker-budget /var/lib/9drive/scratch \
  && chmod 0700 /var/lib/9drive/scratch && chown media:media /var/lib/9drive/worker-budget /var/lib/9drive/scratch \
  && chmod 0700 /var/lib/9drive/worker-budget \
  && chmod 0750 /var/lib/9drive/renditions

# Bounded media decoding for thumbnail workers and optional AI previews (see
# src/modules/media-frames/still.ts). Alpine's ffmpeg ships the HEVC,
# AV1 (dav1d/aom), VP8/VP9 and H.264 decoders thumbnails need; it is only
# invoked with strict input whitelists. Rendition
# workers share this image and additionally require ffprobe plus CPU H.264/AAC
# encoding; GPU selection is an optional runtime override with CPU fallback.
RUN --mount=type=cache,target=/var/cache/apk,sharing=locked \
    apk --cache-dir /var/cache/apk add ffmpeg openssl \
  && ffmpeg -version >/dev/null \
  && ffprobe -version >/dev/null \
  && ffmpeg -hide_banner -decoders 2>/dev/null | grep -q ' hevc ' \
  && ffmpeg -hide_banner -decoders 2>/dev/null | grep -q 'libdav1d' \
  && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q ' libx264 ' \
  && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q ' aac '

COPY --chmod=0644 package.json bun.lock ./
# Sharp's platform-specific native packages are optional dependencies.
RUN --mount=type=cache,id=9drive-bun-1.5-backend,target=/root/.bun/install/cache,sharing=locked \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true bun install --frozen-lockfile --omit dev --cache-dir /root/.bun/install/cache

COPY prisma/schema.prisma ./prisma/
RUN bun run prisma:generate

COPY --link --from=ai-deps /installed/ /app/
ARG AI_ENABLED=false
# Merge sources into the cached dependency tree; Bun executes them directly.
RUN --mount=type=bind,source=src,target=/source \
    mkdir -p src && cp -R /source/. src/ && \
    if [ "$AI_ENABLED" != true ]; then rm -rf src/modules/ai; fi

COPY --link --chmod=0755 --from=video-build /9drive-video /usr/local/bin/9drive-video
RUN ldd /usr/local/bin/9drive-video >/dev/null

COPY --link prisma/migrations ./prisma/migrations
COPY --link --chmod=0644 docker/worker-token.cjs /usr/local/lib/9drive/worker-token.cjs
# COPY --link can apply the file mode to the new directory as well.
RUN chmod 0755 /usr/local/lib/9drive
COPY --link --chmod=0755 docker/backend-entrypoint.sh /usr/local/bin/9drive-backend-entrypoint
COPY --link --chmod=0755 docker/media-worker-entrypoint.sh /usr/local/bin/9drive-media-worker-entrypoint
COPY --link --chmod=0755 docker/compression-worker-entrypoint.sh /usr/local/bin/9drive-compression-worker-entrypoint

ENV MEDIA_OUTPUT_DIR=/var/lib/9drive/media \
    MEDIA_WORKER_TOKEN_FILE=/var/lib/9drive/media-secrets/token \
    COMPRESSION_WORKER_TOKEN_FILE=/var/lib/9drive/compression-secrets/token

EXPOSE 4000

ENTRYPOINT ["/usr/local/bin/9drive-backend-entrypoint"]

# AI images need the reviewed shared catalog; compose supplies the named context.
FROM base AS with-contracts
COPY --from=contracts --chmod=0644 /ai/profiles.json /contracts/ai/profiles.json

FROM base AS core-only
RUN test "$AI_ENABLED" = false || { echo "AI_ENABLED=true requires the with-contracts target and contracts build context" >&2; exit 1; }

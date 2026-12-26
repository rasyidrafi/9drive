# Use the same Alpine release as the runtime for the libav ABI. Only the
# pipe-based seek adapter is copied; compilers and headers stay in this stage.
FROM node:24-alpine AS video-build
RUN apk add --no-cache build-base ffmpeg-dev pkgconf
COPY native /src/native
RUN sh /src/native/build.sh /9drive-video

FROM node:24-alpine AS ai-deps
WORKDIR /deps
ARG AI_ENABLED=false
# Keep a required input so the glob can be empty in a core-only checkout.
COPY tsconfig.json src/modules/ai/package*.json ./
RUN --mount=type=cache,target=/root/.npm \
    mkdir /installed && if [ "$AI_ENABLED" = true ]; then \
      npm ci && mv node_modules /installed/; \
    fi

FROM node:24-alpine AS base

WORKDIR /app

# The built-in workers run as this unprivileged user; images stay shared with
# the backend so all services use the same Sharp/FFmpeg and credential wrappers.
RUN addgroup -S -g 10001 media \
  && adduser -S -D -H -u 10001 -G media media \
  && mkdir -p /var/lib/9drive /var/lib/9drive/renditions \
  && chmod 0755 /var/lib/9drive \
  && chmod 0750 /var/lib/9drive/renditions

COPY package*.json ./
COPY prisma ./prisma

RUN --mount=type=cache,target=/root/.npm npm ci

# Bounded media decoding for thumbnail workers and optional AI previews (see
# src/modules/media-frames/still.ts). Alpine's ffmpeg ships the HEVC,
# AV1 (dav1d/aom), VP8/VP9 and H.264 decoders thumbnails need; it is only
# invoked with strict input whitelists. Rendition
# workers share this image and additionally require ffprobe plus CPU H.264/AAC
# encoding; GPU selection is an optional runtime override with CPU fallback.
RUN apk add --no-cache ffmpeg \
  && ffmpeg -version >/dev/null \
  && ffprobe -version >/dev/null \
  && ffmpeg -hide_banner -decoders 2>/dev/null | grep -q ' hevc ' \
  && ffmpeg -hide_banner -decoders 2>/dev/null | grep -q 'libdav1d' \
  && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q ' libx264 ' \
  && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q ' aac '

COPY --from=video-build /9drive-video /usr/local/bin/9drive-video
RUN ldd /usr/local/bin/9drive-video >/dev/null

COPY tsconfig*.json ./
ARG AI_ENABLED=false
RUN --mount=type=bind,source=src,target=/source \
    --mount=type=bind,from=ai-deps,source=/installed,target=/installed \
    cp -R /source ./src && npx prisma generate && \
    if [ "$AI_ENABLED" = true ]; then \
      cp -a /installed/node_modules src/modules/ai/ && npm run build:ai; \
    else \
      rm -rf src/modules/ai && npm run build; \
    fi

COPY docker/worker-token.cjs /usr/local/lib/9drive/worker-token.cjs
COPY docker/backend-entrypoint.sh /usr/local/bin/9drive-backend-entrypoint
COPY docker/media-worker-entrypoint.sh /usr/local/bin/9drive-media-worker-entrypoint
COPY docker/compression-worker-entrypoint.sh /usr/local/bin/9drive-compression-worker-entrypoint
RUN chmod 0644 /usr/local/lib/9drive/worker-token.cjs \
  && chmod 0755 /usr/local/bin/9drive-backend-entrypoint \
    /usr/local/bin/9drive-media-worker-entrypoint \
    /usr/local/bin/9drive-compression-worker-entrypoint

ENV MEDIA_OUTPUT_DIR=/var/lib/9drive/media \
    MEDIA_WORKER_TOKEN_FILE=/var/lib/9drive/media-secrets/token \
    COMPRESSION_WORKER_TOKEN_FILE=/var/lib/9drive/compression-secrets/token

EXPOSE 4000

ENTRYPOINT ["/usr/local/bin/9drive-backend-entrypoint"]

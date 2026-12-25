FROM node:24-alpine AS base

WORKDIR /app

# The media worker runs as this unprivileged user; images stay shared with the
# backend so both services use the same Sharp/FFmpeg and credential wrappers.
RUN addgroup -S -g 10001 media \
  && adduser -S -D -H -u 10001 -G media media \
  && mkdir -p /var/lib/9drive \
  && chmod 0755 /var/lib/9drive

COPY package*.json ./
COPY prisma ./prisma

RUN npm ci

# Bounded media decoding for thumbnail workers and optional AI previews (see
# src/modules/files/thumbnail-media.ts). Alpine's ffmpeg ships the HEVC,
# AV1 (dav1d/aom), VP8/VP9 and H.264 decoders thumbnails need; it is only
# ever invoked on in-memory pipe input with strict whitelists.
RUN apk add --no-cache ffmpeg \
  && ffmpeg -version >/dev/null \
  && ffmpeg -hide_banner -decoders 2>/dev/null | grep -q ' hevc ' \
  && ffmpeg -hide_banner -decoders 2>/dev/null | grep -q 'libdav1d'

COPY tsconfig*.json ./
ARG AI_ENABLED=false
RUN --mount=type=bind,source=src,target=/source \
    cp -R /source ./src && npx prisma generate && \
    if [ "$AI_ENABLED" = true ]; then \
      npm ci --prefix src/modules/ai && npm run build:ai; \
    else \
      rm -rf src/modules/ai && npm run build; \
    fi

COPY docker/media-token.cjs /usr/local/lib/9drive/media-token.cjs
COPY docker/backend-entrypoint.sh /usr/local/bin/9drive-backend-entrypoint
COPY docker/media-worker-entrypoint.sh /usr/local/bin/9drive-media-worker-entrypoint
RUN chmod 0644 /usr/local/lib/9drive/media-token.cjs \
  && chmod 0755 /usr/local/bin/9drive-backend-entrypoint \
    /usr/local/bin/9drive-media-worker-entrypoint

ENV MEDIA_OUTPUT_DIR=/var/lib/9drive/media \
    MEDIA_WORKER_TOKEN_FILE=/var/lib/9drive/media-secrets/token

EXPOSE 4000

ENTRYPOINT ["/usr/local/bin/9drive-backend-entrypoint"]

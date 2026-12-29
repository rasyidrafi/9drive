# syntax=docker/dockerfile:1
# Standalone external worker images. Build context is 9drive/backend.
# The processing target also takes the named contracts context (9drive/contracts).
# Targets: compression, thumbnail, processing, recovery-direct. No database or provider
# credentials are copied or generated; each worker reads its secret at runtime.

ARG BUN_IMAGE=oven/bun:1.5.0-alpine
FROM ${BUN_IMAGE} AS video-build
RUN --mount=type=cache,target=/var/cache/apk,sharing=locked \
    apk --cache-dir /var/cache/apk add build-base ffmpeg-dev pkgconf
COPY native/build.sh native/video.c /src/native/
RUN sh /src/native/build.sh /9drive-video

FROM ${BUN_IMAGE} AS worker-source
WORKDIR /build
COPY package.json ./
COPY native/stage-worker-source.mjs ./

FROM worker-source AS compression-source
RUN --mount=type=bind,source=src,target=/build/src \
    bun stage-worker-source.mjs compression /worker/src

FROM worker-source AS thumbnail-source
RUN --mount=type=bind,source=src,target=/build/src \
    bun stage-worker-source.mjs thumbnail /worker/src

FROM worker-source AS recovery-source
RUN --mount=type=bind,source=src,target=/build/src \
    bun stage-worker-source.mjs recovery-direct /worker/src

FROM worker-source AS processing-source
RUN --mount=type=bind,source=src,target=/build/src \
    bun stage-worker-source.mjs processing /worker/src

FROM ${BUN_IMAGE} AS runtime-deps
WORKDIR /app
COPY package.json bun.lock ./
# Workers have no runtime Prisma dependency; do not generate a client.
RUN --mount=type=cache,id=9drive-bun-1.5-backend,target=/root/.bun/install/cache,sharing=locked \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true bun install --frozen-lockfile --production --cache-dir /root/.bun/install/cache \
    && rm -rf node_modules/prisma node_modules/@prisma node_modules/.prisma node_modules/.bin/prisma

FROM ${BUN_IMAGE} AS runtime-base
WORKDIR /app

RUN addgroup -S -g 10001 media \
    && adduser -S -D -H -u 10001 -G media media \
    && mkdir -p /var/lib/9drive/worker-budget /var/lib/9drive/scratch \
    && chmod 0700 /var/lib/9drive/scratch && chown media:media /var/lib/9drive/worker-budget /var/lib/9drive/scratch \
    && chmod 0700 /var/lib/9drive/worker-budget

RUN --mount=type=cache,target=/var/cache/apk,sharing=locked \
    apk --cache-dir /var/cache/apk add ffmpeg \
    && ffmpeg -version >/dev/null \
    && ffprobe -version >/dev/null \
    && ffmpeg -hide_banner -decoders 2>/dev/null | grep -q ' hevc ' \
    && ffmpeg -hide_banner -decoders 2>/dev/null | grep -q 'libdav1d' \
    && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q ' libx264 ' \
    && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q ' aac '

COPY --from=runtime-deps /app/node_modules ./node_modules
COPY --from=runtime-deps /app/package.json ./package.json

ENV NODE_ENV=production \
    HOME=/tmp \
    TMPDIR=/tmp

# Compression and recovery use Debian's merged /usr layout inside Bubblewrap.
FROM oven/bun:1.5.0 AS recovery-runtime
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap util-linux ca-certificates ffmpeg \
    && rm -rf /var/lib/apt/lists/* \
    && install -d -m 0700 -o 10001 -g 10001 /var/lib/9drive/scratch /var/lib/9drive/worker-budget
WORKDIR /app
ENV NODE_ENV=production HOME=/tmp TMPDIR=/tmp

FROM recovery-runtime AS recovery-direct
COPY --from=runtime-deps /app/node_modules/zod ./node_modules/zod
COPY --from=recovery-source /worker/src ./src
ENV MEDIA_RECOVERY_DIRECTORY=/var/lib/9drive/scratch
STOPSIGNAL SIGTERM
USER 10001:10001
ENTRYPOINT ["bun", "src/recovery-direct-worker.ts"]

FROM recovery-runtime AS compression-deps
COPY package.json bun.lock ./
RUN PRISMA_SKIP_POSTINSTALL_GENERATE=true bun install --frozen-lockfile --production \
    && rm -rf node_modules/prisma node_modules/@prisma node_modules/.prisma node_modules/.bin/prisma

FROM recovery-runtime AS compression
COPY --from=compression-deps /app/package.json ./package.json
COPY --from=compression-deps /app/node_modules ./node_modules
COPY --from=compression-source /worker/src ./src
STOPSIGNAL SIGTERM
USER 10001:10001
ENTRYPOINT ["bun", "src/scripts/compression-worker.ts"]

FROM runtime-base AS thumbnail
COPY --link --chmod=0755 --from=video-build /9drive-video /usr/local/bin/9drive-video
RUN ldd /usr/local/bin/9drive-video >/dev/null
COPY --from=thumbnail-source /worker/src ./src
STOPSIGNAL SIGTERM
USER 10001:10001
ENTRYPOINT ["bun", "src/scripts/media-worker.ts"]

FROM runtime-base AS processing
COPY --from=contracts --chmod=0644 /ai/profiles.json /contracts/ai/profiles.json
# COPY can apply the file mode to newly created directories as well.
RUN chmod 0711 /contracts /contracts/ai
COPY --link --chmod=0755 --from=video-build /9drive-video /usr/local/bin/9drive-video
RUN ldd /usr/local/bin/9drive-video >/dev/null \
    && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q ' libwebp '
COPY --from=processing-source /worker/src ./src
STOPSIGNAL SIGTERM
USER 10001:10001
ENTRYPOINT ["bun", "src/scripts/processing-worker.ts"]

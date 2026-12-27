# syntax=docker/dockerfile:1
# Standalone external worker images. Build context is 9drive/backend.
# The processing target also takes the named contracts context (9drive/contracts).
# Targets: compression, thumbnail, processing. No database or provider
# credentials are copied or generated; each worker reads its secret at runtime.

FROM node:24-alpine AS video-build
RUN --mount=type=cache,target=/var/cache/apk,sharing=locked \
    apk --cache-dir /var/cache/apk add build-base ffmpeg-dev pkgconf
COPY native/build.sh native/video.c /src/native/
RUN sh /src/native/build.sh /9drive-video

FROM node:24-alpine AS deps
WORKDIR /build
COPY package.json package-lock.json ./
# Type-only Prisma references are absent from worker graphs, so no client generation is needed.
RUN --mount=type=cache,target=/root/.npm \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true npm ci --prefer-offline --no-audit --no-fund
COPY src ./src

FROM deps AS compression-build
RUN ./node_modules/.bin/tsc --ignoreConfig --outDir dist --rootDir src \
    --target ES2022 --module NodeNext --moduleResolution NodeNext \
    --rewriteRelativeImportExtensions --strict --esModuleInterop \
    --forceConsistentCasingInFileNames --skipLibCheck \
    src/scripts/compression-worker.ts

FROM deps AS thumbnail-build
RUN ./node_modules/.bin/tsc --ignoreConfig --outDir dist --rootDir src \
    --target ES2022 --module NodeNext --moduleResolution NodeNext \
    --rewriteRelativeImportExtensions --strict --esModuleInterop \
    --forceConsistentCasingInFileNames --skipLibCheck \
    src/scripts/media-worker.ts

FROM deps AS processing-build
# Optional AI engines and the isolated preview decoder are loaded by path at
# runtime, so list them explicitly as compiler roots.
RUN ./node_modules/.bin/tsc --ignoreConfig --outDir dist --rootDir src \
    --target ES2022 --module NodeNext --moduleResolution NodeNext \
    --rewriteRelativeImportExtensions --strict --esModuleInterop \
    --forceConsistentCasingInFileNames --skipLibCheck \
    src/scripts/processing-worker.ts \
    src/modules/renditions/remote-engine.ts \
    src/modules/ai/preview-remote-engine.ts \
    src/modules/ai/people-remote-engine.ts \
    src/modules/ai/still-preview-decoder.ts \
    && test ! -e dist/config/prisma.js

FROM node:24-alpine AS runtime-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true npm ci --omit=dev --prefer-offline --no-audit --no-fund \
    && rm -rf node_modules/prisma node_modules/@prisma node_modules/.prisma node_modules/.bin/prisma

FROM node:24-alpine AS runtime-base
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

FROM runtime-base AS compression
COPY --from=compression-build /build/dist ./dist
STOPSIGNAL SIGTERM
USER 10001:10001
ENTRYPOINT ["node", "dist/scripts/compression-worker.js"]

FROM runtime-base AS thumbnail
COPY --link --chmod=0755 --from=video-build /9drive-video /usr/local/bin/9drive-video
RUN ldd /usr/local/bin/9drive-video >/dev/null
COPY --from=thumbnail-build /build/dist ./dist
STOPSIGNAL SIGTERM
USER 10001:10001
ENTRYPOINT ["node", "dist/scripts/media-worker.js"]

FROM runtime-base AS processing
COPY --from=contracts --chmod=0644 /ai/profiles.json /contracts/ai/profiles.json
COPY --link --chmod=0755 --from=video-build /9drive-video /usr/local/bin/9drive-video
RUN ldd /usr/local/bin/9drive-video >/dev/null \
    && ffmpeg -hide_banner -encoders 2>/dev/null | grep -q ' libwebp '
COPY --from=processing-build /build/dist ./dist
STOPSIGNAL SIGTERM
USER 10001:10001
ENTRYPOINT ["node", "dist/scripts/processing-worker.js"]

# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0-alpine AS bun-base

FROM bun-base AS control-source
WORKDIR /build
ARG AI_ENABLED=false
COPY native/stage-control-source.mjs ./
RUN --mount=type=bind,source=src,target=/build/src \
    case "$AI_ENABLED" in true) target=ai ;; false) target=core ;; *) exit 1 ;; esac && \
    bun stage-control-source.mjs "$target" /control/src

FROM bun-base AS ai-deps
WORKDIR /deps
ARG AI_ENABLED=false
# Keep a required input so the glob can be empty in a core-only checkout.
COPY native/stage-control-source.mjs src/modules/ai/package.json* src/modules/ai/bun.lock* /inputs/
RUN --mount=type=cache,id=9drive-bun-1.5-ai,target=/root/.bun/install/cache,sharing=locked \
    mkdir /installed && if [ "$AI_ENABLED" = true ]; then \
      cp /inputs/package.json /inputs/bun.lock ./ && \
      bun install --frozen-lockfile --omit dev --cache-dir /root/.bun/install/cache && \
      mkdir -p /installed/src/modules/ai && mv node_modules /installed/src/modules/ai/; \
    fi

FROM bun-base AS base
LABEL io.9drive.control-plane="direct-s3-v1"
WORKDIR /app
ARG AI_ENABLED=false
RUN --mount=type=cache,target=/var/cache/apk,sharing=locked \
    apk --cache-dir /var/cache/apk add openssl && \
    mkdir -p /var/lib/9drive/renditions && chmod 0750 /var/lib/9drive/renditions
COPY --chmod=0644 package.json bun.lock ./
RUN --mount=type=cache,id=9drive-bun-1.5-backend,target=/root/.bun/install/cache,sharing=locked \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true bun install --frozen-lockfile --omit dev --omit optional --cache-dir /root/.bun/install/cache && \
    test ! -e node_modules/sharp && test ! -e node_modules/exifr && test ! -e node_modules/@img
COPY prisma/schema.prisma ./prisma/
RUN bun run prisma:generate
COPY --link --from=ai-deps /installed/ /app/
COPY --link --from=control-source /control/ /app/
COPY --link prisma/migrations ./prisma/migrations
COPY --link --chmod=0755 docker/backend-entrypoint.sh /usr/local/bin/9drive-backend-entrypoint
EXPOSE 4000
ENTRYPOINT ["/usr/local/bin/9drive-backend-entrypoint"]

FROM base AS with-contracts
COPY --from=contracts --chmod=0644 /ai/profiles.json /contracts/ai/profiles.json

FROM base AS core-only
RUN test "$AI_ENABLED" = false || { echo "AI_ENABLED=true requires the with-contracts target and contracts build context" >&2; exit 1; }

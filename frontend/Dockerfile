# syntax=docker/dockerfile:1
FROM oven/bun:1.5.0-alpine AS build

WORKDIR /app

COPY package.json bun.lock ./
RUN --mount=type=cache,id=9drive-bun-1.5-frontend,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile --cache-dir /root/.bun/install/cache

COPY tsconfig.json tsconfig.ai.json ./
COPY src/ ./src/
ARG AI_ENABLED=false
RUN --mount=type=cache,id=9drive-frontend-ts,target=/app/node_modules/.cache,sharing=locked \
    if [ "$AI_ENABLED" = true ]; then bun run typecheck:ai; \
    else rm -rf src/modules/ai && bun run typecheck; fi

COPY index.html postcss.config.js vite.config.ts ./
COPY public/ ./public/

ARG VITE_API_URL=http://localhost:4000
ARG VITE_RECAPTCHA_SITE_KEY=
ARG VITE_THUMBNAIL_REUSE=true
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_RECAPTCHA_SITE_KEY=$VITE_RECAPTCHA_SITE_KEY
ENV VITE_THUMBNAIL_REUSE=$VITE_THUMBNAIL_REUSE

RUN if [ "$AI_ENABLED" = true ]; then bun run --bun vite build --mode ai; \
    else bun run --bun vite build; fi && \
    chmod -R u=rwX,go=rX dist

FROM nginx:1.27-alpine
LABEL io.9drive.control-plane="direct-s3-v1"

COPY --from=build /app/dist /usr/share/nginx/html
COPY --chmod=0644 nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]

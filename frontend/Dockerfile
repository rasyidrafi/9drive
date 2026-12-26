FROM node:24-alpine AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --include=dev --prefer-offline --no-audit --no-fund

COPY tsconfig.json tsconfig.ai.json ./
COPY src/ ./src/
ARG AI_ENABLED=false
RUN --mount=type=cache,id=9drive-frontend-ts,target=/app/node_modules/.cache,sharing=locked \
    if [ "$AI_ENABLED" = true ]; then npm run typecheck:ai; \
    else rm -rf src/modules/ai && npm run typecheck; fi

COPY index.html postcss.config.js vite.config.ts ./
COPY public/ ./public/

ARG VITE_API_URL=http://localhost:4000
ARG VITE_RECAPTCHA_SITE_KEY=
ARG VITE_THUMBNAIL_REUSE=true
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_RECAPTCHA_SITE_KEY=$VITE_RECAPTCHA_SITE_KEY
ENV VITE_THUMBNAIL_REUSE=$VITE_THUMBNAIL_REUSE

RUN if [ "$AI_ENABLED" = true ]; then ./node_modules/.bin/vite build --mode ai; \
    else ./node_modules/.bin/vite build; fi && \
    chmod -R u=rwX,go=rX dist

FROM nginx:1.27-alpine

COPY --from=build /app/dist /usr/share/nginx/html
COPY --chmod=0644 nginx.conf /etc/nginx/conf.d/default.conf

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]

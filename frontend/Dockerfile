FROM node:24-alpine AS build

WORKDIR /app

COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

ARG VITE_API_URL=http://localhost:4000
ARG VITE_RECAPTCHA_SITE_KEY=
ARG VITE_THUMBNAIL_REUSE=true
ENV VITE_API_URL=$VITE_API_URL
ENV VITE_RECAPTCHA_SITE_KEY=$VITE_RECAPTCHA_SITE_KEY
ENV VITE_THUMBNAIL_REUSE=$VITE_THUMBNAIL_REUSE

COPY . .
ARG AI_ENABLED=false
RUN --mount=type=cache,id=9drive-frontend-ts,target=/app/node_modules/.cache,sharing=locked \
    if [ "$AI_ENABLED" = true ]; then npm run build:ai; \
    else rm -rf src/modules/ai && npm run build; fi

FROM nginx:1.27-alpine

COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80

CMD ["nginx", "-g", "daemon off;"]

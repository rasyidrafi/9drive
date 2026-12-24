FROM node:24-alpine AS base

WORKDIR /app

COPY package*.json ./
COPY prisma ./prisma

RUN npm ci

# Local, bounded media decoding for video/HEIC thumbnails (see
# src/modules/files/thumbnail-media.ts). Alpine's ffmpeg ships the HEVC,
# AV1 (dav1d/aom), VP8/VP9 and H.264 decoders thumbnails need; it is only
# ever invoked on in-memory pipe input with strict whitelists.
RUN apk add --no-cache ffmpeg \
  && ffmpeg -version >/dev/null \
  && ffmpeg -hide_banner -decoders 2>/dev/null | grep -q ' hevc ' \
  && ffmpeg -hide_banner -decoders 2>/dev/null | grep -q 'libdav1d'

COPY tsconfig.json ./
COPY src ./src

RUN npm run build && npx prisma generate

EXPOSE 4000

CMD ["sh", "-c", "npm run db:migrate:deploy && npm run seed:google-config:docker && node dist/server.js"]

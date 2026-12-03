# TechTeamUp container image (https://techteamup.com/docs/install/#docker). The data (database, its keys, backups) lives in /data:
# keep it on a volume. Build: docker build -t techteamup --build-arg TTU_VERSION=$(git rev-parse --short HEAD) .
# The SQLite extension that keeps long values in the app's own cache (src/cachedreads.js) is compiled
# in a stage with a compiler, so the image itself stays compiler-free.
FROM node:22-bookworm AS native
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error
COPY native ./native
RUN mkdir -p build \
 && cc -O2 -shared -fPIC -I node_modules/better-sqlite3/deps/sqlite3 -o build/cachedreads.so native/cachedreads.c

FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3140 \
    DB_PATH=/data/techteamup.db \
    BACKUP_DIR=/data/backups

# ffmpeg: video thumbnails and voice note lengths; poppler-utils: PDFs shown as their pages.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg poppler-utils \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts/check-native.js ./scripts/check-native.js
# Ready-built native modules, no compiler needed (scripts/check-native.js says why).
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error \
 && npm cache clean --force \
 && node scripts/check-native.js
COPY src ./src
COPY public ./public
COPY seed ./seed
COPY scripts ./scripts
COPY native ./native
COPY --from=native /app/build ./build
COPY LICENSE README.md ./

ARG TTU_VERSION=dev
ENV TTU_VERSION=${TTU_VERSION}

RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 3140
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3140)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "src/server.js"]

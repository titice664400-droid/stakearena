# Docker image for Cloudflare Containers.
# Runs the Node.js server (Express + Socket.IO + SQLite) unchanged.
FROM node:24-bookworm-slim AS deps
WORKDIR /app
# Build tools are only needed if better-sqlite3 has no prebuilt binary for this platform.
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080
COPY --from=deps /app/node_modules ./node_modules
COPY package.json server.js index.html admin.html fonts.css socket.io.js ./
COPY dmsans-00.woff2 dmsans-01.woff2 fraunces-02.woff2 fraunces-03.woff2 fraunces-04.woff2 ./
COPY icon.svg icon-matatu.svg icon-chess.svg icon-ludo.svg ./
COPY public ./public
EXPOSE 8080
CMD ["node", "server.js"]

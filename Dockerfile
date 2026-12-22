# Server-only image. The local client needs visibility into host Steam
# processes, so run it directly on the machine with Steam instead of in Docker.
FROM node:22-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./
COPY server/package.json server/
COPY client/package.json client/

RUN npm ci

COPY server server
RUN npm run build --workspace=server

ENV NODE_ENV=production
WORKDIR /app/server
ENV MATRIX_STORAGE_PATH=/data/bot.json
ENV STATE_DB_PATH=/data/presence.db
VOLUME ["/data"]
EXPOSE 3000

CMD ["node", "dist/index.js"]

# privatekotha: one small image. Node 22 is needed for the built-in node:sqlite module.
FROM node:22-bookworm-slim

ENV NODE_ENV=production \
    PORT=3000 \
    DB_FILE=/app/data/forum.db

WORKDIR /app

# Dependencies first, so this layer is reused until package*.json changes.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# ffmpeg re-encodes uploaded videos (media.js). The server turns video off if it's missing.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*

COPY server.js media.js create-admin.js ./
COPY public ./public

# Data and uploads live in volumes (see docker-compose.yml). The app runs as the unprivileged "node" user.
RUN mkdir -p /app/data /app/uploads && chown -R node:node /app/data /app/uploads
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/api/config').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"

CMD ["node", "server.js"]

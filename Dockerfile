# Build from the repository root:  docker build -t teamtally .
# Run:  docker run -d -p 8787:8787 -v teamtally-data:/data --env-file server/.env teamtally
# Or:   docker compose up -d   (see docker-compose.yml)
FROM node:24-alpine
LABEL org.opencontainers.image.title="Teamtally" \
      org.opencontainers.image.description="Self-hosted team dashboard for Claude Code and Codex token usage" \
      org.opencontainers.image.source="https://github.com/ankit961/teamtally" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
COPY tracker/tracker.py tracker/tracker.py
COPY server/package.json server/package.json
COPY server/src server/src
COPY server/public server/public
RUN mkdir -p /data && chown node:node /data
WORKDIR /app/server
ENV NODE_ENV=production PORT=8787 HOST=0.0.0.0 DB_PATH=/data/usage.db
VOLUME /data
EXPOSE 8787
USER node
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8787/healthz || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]

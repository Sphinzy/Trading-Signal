FROM node:24-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY src ./src
COPY config ./config
COPY scripts ./scripts
COPY backtesting ./backtesting

RUN mkdir -p /data /app/logs && chown -R node:node /data /app
USER node

ENV NODE_ENV=production \
    PORT=3000 \
    DB_PATH=/data/ict-bot.sqlite \
    DRY_RUN=true

VOLUME ["/data"]
EXPOSE 3000

HEALTHCHECK --interval=60s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3000) + '/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "server.js"]

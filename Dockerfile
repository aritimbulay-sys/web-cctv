FROM node:20-trixie-slim

WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev

COPY server.js ./
COPY lib ./lib
COPY public ./public

RUN mkdir -p /app/data /tmp/web-cctv-hls

ENV NODE_ENV=production \
    PORT=3100 \
    DATA_DIR=/app/data \
    STREAM_DIR=/tmp/web-cctv-hls \
    STREAM_ENCODER=libx264

EXPOSE 3100

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3100/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]

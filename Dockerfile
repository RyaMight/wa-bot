FROM node:22-bookworm-slim

ENV PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    SHARP_IGNORE_GLOBAL_LIBVIPS=1

RUN apt-get update && apt-get install -y --no-install-recommends \
    chromium \
    ffmpeg \
    zstd \
    git \
    python3 \
    make \
    g++ \
    ca-certificates \
    fonts-liberation \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund

COPY index.js ./
RUN mkdir -p /app/session && chown -R node:node /app
USER node

CMD ["node", "index.js"]

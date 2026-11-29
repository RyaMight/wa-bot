# syntax=docker/dockerfile:1

# Node 20 sesuai kebutuhan proyek. Debian bookworm dipilih agar nama paket
# Chromium/ffmpeg/font stabil dan tersedia di repository resmi Debian.
FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NODE_ENV=production \
    PUPPETEER_SKIP_CHROMIUM_DOWNLOAD=true \
    PUPPETEER_SKIP_DOWNLOAD=true \
    PUPPETEER_EXECUTABLE_PATH=/usr/bin/chromium \
    CHROME_BIN=/usr/bin/chromium \
    LANG=C.UTF-8 \
    LANGUAGE=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    HOME=/home/node \
    WA_SESSION_ID=session \
    WA_SESSION_DATA_PATH=/app/session

# Chromium + ffmpeg + font emoji + library pendukung Chromium.
# --no-install-recommends dipakai agar image tidak membengkak tanpa perlu.
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      ffmpeg \
      fontconfig \
      fonts-liberation \
      fonts-noto-color-emoji \
      libasound2 \
      libatk-bridge2.0-0 \
      libatk1.0-0 \
      libatspi2.0-0 \
      libcairo2 \
      libcups2 \
      libdbus-1-3 \
      libdrm2 \
      libgbm1 \
      libglib2.0-0 \
      libgtk-3-0 \
      libnspr4 \
      libnss3 \
      libpango-1.0-0 \
      libpangocairo-1.0-0 \
      libu2f-udev \
      libvulkan1 \
      libx11-6 \
      libx11-xcb1 \
      libxcb1 \
      libxcb-dri3-0 \
      libxcomposite1 \
      libxdamage1 \
      libxext6 \
      libxfixes3 \
      libxkbcommon0 \
      libxrandr2 \
      libxshmfence1 \
      libxss1 \
      libxtst6 \
      xdg-utils \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/archives/*

WORKDIR /app

# Install dependency Node tanpa mengunduh Chromium lagi.
COPY package*.json ./
RUN npm install --omit=dev --no-audit --no-fund \
    && npm cache clean --force

COPY --chown=node:node index.js ./

# Folder session harus bisa ditulis oleh user non-root "node" (UID 1000).
# Saat memakai bind mount, permission folder host tetap perlu disesuaikan.
RUN mkdir -p /app/session \
    && chmod 700 /app/session \
    && chown -R node:node /app

USER node

# Bot berjalan dalam mode SDK (tanpa HTTP API), jadi tidak ada port yang perlu
# diekspos. Kode tautan cukup dilihat dari docker logs.
CMD ["node", "index.js"]

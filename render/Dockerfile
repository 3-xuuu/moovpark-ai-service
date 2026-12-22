# Dịch vụ dựng ảnh khối (T8). Build: docker build -t moov-block-render render
FROM node:22-bookworm-slim
# chromium + font: Liberation Sans thay Arial (cùng số đo chữ), Noto cho dấu tiếng Việt.
RUN apt-get update && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-core ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# Sân khấu Khối đúng bản moov-app ghim; sai mã băm thì build hỏng.
COPY stage.lock.json ./
RUN url=$(node -p "require('./stage.lock.json').url") && sha=$(node -p "require('./stage.lock.json').sha256") \
    && curl -fsSL "$url" -o /tmp/stage.tgz && echo "$sha  /tmp/stage.tgz" | sha256sum -c - \
    && mkdir -p /opt/stage && tar -xzf /tmp/stage.tgz -C /opt/stage && rm /tmp/stage.tgz
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY server.mjs blocks.js starter.sb3 ./
# HOME trong /tmp: container chạy read-only, Chromium cần chỗ ghi hồ sơ tạm.
ENV NODE_ENV=production STAGE_DIR=/opt/stage CHROME_PATH=/usr/bin/chromium HOME=/tmp HOST=0.0.0.0
USER node
EXPOSE 8091
CMD ["node", "server.mjs"]

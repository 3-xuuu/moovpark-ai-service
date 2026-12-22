# ── build ──────────────────────────────────────────────
FROM node:22-alpine AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

# ── runtime ────────────────────────────────────────────
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
# pdftoppm: đổi trang PDF scan thành ảnh để OCR (sources/extract).
RUN apk add --no-cache poppler-utils
COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=build /app/dist ./dist
# prompts/ + drizzle/ đọc lúc runtime (builder.ts, migrate.ts) — path tương đối từ dist/.
COPY prompts ./prompts
COPY drizzle ./drizzle
# CI truyền SHA commit; /healthz trả về để bước deploy biết container mới đã chạy đúng bản.
ARG GIT_SHA=dev
ENV GIT_SHA=$GIT_SHA
# Volume ai-course-drafts mount vào đây: thư mục có sẵn trong image với chủ là node thì volume mới tạo cũng thuộc node (ghi được).
RUN mkdir -p /data/course-drafts && chown node:node /data/course-drafts
EXPOSE 8090
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD wget -qO- http://127.0.0.1:8090/healthz || exit 1
USER node
CMD ["node", "dist/index.js"]

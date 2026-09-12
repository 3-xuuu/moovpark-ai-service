#!/usr/bin/env bash
# Deploy tay lên VM (chưa có CI): nén source → scp → build image tại VM → compose up.
# Dùng: bash scripts/deploy-vm.sh   (cần ~/.ssh/google_compute_engine)
# ⚠️ Đây là PROD (ai.moovpark.com) — hỏi user trước khi chạy.
set -euo pipefail
HOST="${AI_VM_HOST:-moovpark@34.142.129.242}"
KEY="${AI_VM_KEY:-$HOME/.ssh/google_compute_engine}"
cd "$(dirname "$0")/.."
tar --exclude=node_modules --exclude=dist --exclude=.env --exclude=.git -czf /tmp/ai-src.tgz .
ssh -i "$KEY" "$HOST" 'mkdir -p ~/moovpark-ai'
scp -i "$KEY" /tmp/ai-src.tgz "$HOST:~/moovpark-ai/src.tgz"
ssh -i "$KEY" "$HOST" 'cd ~/moovpark-ai && tar xzf src.tgz && rm src.tgz \
  && docker compose build 2>&1 | tail -2 && docker compose up -d && sleep 15 \
  && docker compose ps && curl -s localhost:8090/healthz && echo'

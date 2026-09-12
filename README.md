# moovpark-ai-service

Moov AI — trợ lý tư vấn tuyển sinh (chat) + nháp báo cáo tiến độ (evaluation) cho MoovPark.
Thay service ngoài `ai.moovpark.asia`, **giữ nguyên contract FE**. LLM: Qwen 3.7 Flash (DashScope).

Kế hoạch đầy đủ: [docs/AI_SERVICE_PLAN.md](docs/AI_SERVICE_PLAN.md). Hướng dẫn cho Claude Code: [CLAUDE.md](CLAUDE.md).

## Chạy local

```bash
cp .env.example .env        # sửa DATABASE_URL; LLM_MODE=mock nếu chưa có key DashScope
npm install
npm run db:migrate
npm run dev                 # http://localhost:8090  · WS ws://localhost:8090/api/chat/ws
npm test                    # unit + contract (tự tạo DB <tên>-test)
npm run eval                # bộ golden, cần LLM_MODE=live (tốn tiền)
```

FE trỏ sang service này (web + family-web `.env.local`):
```
NEXT_PUBLIC_AI_CHAT_WS_URL=ws://localhost:8090/api/chat/ws
AI_CHAT_API_URL=http://localhost:8090/api
```

## Cấu trúc

```
prompts/      nguồn chân lý prompt (system, tools JSON, global policy, CHANGELOG)
drizzle/      migration SQL thuần, chạy theo tên, không sửa file đã chạy
src/
  llm/        gateway.ts (điểm duy nhất gọi LLM) · mock.ts · cost.ts
  chat/       consultant.ts (1 lượt chat) · meta.ts (sentinel filter) · pii.ts (mask/vault)
  context/    be-client.ts (ai-context slices + cache) · tenant-block.ts
  prompt/     builder.ts (layout cache-first)
  repo/       chats.ts (mọi query scope partner_id)
  ws/         chat-ws.ts (contract §4.1) · http/conversation.ts (contract §4.2)
test/         pii · meta · contract (server thật + LLM mock + fake BE)
evals/        golden set + run-eval.ts
```

## Deploy
CI (`.github/workflows/deploy.yml`): test → build image → Docker Hub → SSH compose. **Push `main` = prod.**
Server cần `.env` với `DASHSCOPE_API_KEY, AI_DB_PASSWORD, APP_AI_SERVICE_KEY, AI_PII_KEY, DOCKERHUB_USERNAME`.

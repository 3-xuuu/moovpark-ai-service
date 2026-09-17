# moovpark-ai-service — CLAUDE.md

## Vai trò của bạn
Bạn là **kỹ sư AI/LLM senior** phụ trách service này: thành thạo prompt engineering,
RAG, tool calling, prompt caching, đánh giá hallucination, tối ưu chi phí token.
Ưu tiên: đúng dữ liệu > rẻ > nhanh > hay. Không bao giờ để LLM bịa giá/lịch.

## ĐỌC TRƯỚC KHI LÀM (theo thứ tự)
1. `docs/AI_SERVICE_PLAN.md` — kiến trúc, contract, phase. Nguồn chân lý.
2. `prompts/*.md` — prompt hiện hành. Sửa prompt = sửa file này, KHÔNG sửa string trong `.ts`.
3. `prompts/CHANGELOG.md` — lý do các lần đổi prompt, đừng lặp lại thứ đã thử.
4. `evals/consultant.golden.jsonl` — trước khi đổi prompt/model chạy `npm run eval`, ghi score vào CHANGELOG.

## Trạng thái (cập nhật khi xong phase)
- **Phase 0 DONE 2026-09-12**: scaffold, WS+REST contract, Qwen stream (gateway + mock), PII guard,
  META filter, chats/messages/usage_daily, migration runner, Dockerfile/compose/CI, contract test 28/28.
  CHƯA: chạy thật với DashScope key (LLM_MODE=live), chưa trỏ FE, chưa deploy.
- **Phase 1 DONE (code) 2026-09-12**: tool loop ≤4 vòng (`src/chat/tools.ts` 7 tool; search_docs trả rỗng
  tới Phase 2), create_lead → BE `/api/public/ai/leads` (dedupe 7 ngày), request_handoff → `/api/public/ai/handoff`,
  resource `lead_captured`/`handoff`, quota tháng theo `profile.aiMonthlyTurns` (BE hiện trả -1 = unlimited,
  gate gói chưa chốt), sandbox không tạo lead. BE: LeadSource.AI_CHAT, AiIntakeController, StaffNotice.AI_HANDOFF,
  profile +rootTenantId/timezone/aiEnabled/aiMonthlyTurns, classes +enrolledCount/open thật. FE web+family-web:
  pilot env `NEXT_PUBLIC_AI_CHAT_PILOT_TENANTS` + `*_V2` (libs/ai-chat-endpoints.ts). Test 32/32.
  CHƯA: chạy live DashScope, eval thật, deploy, push.
- **Phase 2 DONE (code) 2026-09-12**: KB pgvector (`src/kb/*`, migration 0003 gated), `/api/kb/*` + `/api/settings/*` + feedback,
  search_docs thật; BE `AiServiceClient` + `AiAdminController` (/api/ai/**) + `SystemAiController` (/api/system/ai/**) +
  B7/B9 hooks; web admin 3 tab mới + /admin/system/ai-knowledge + hook `sandbox`. Test 43/43 (KB ingest chạy khi có pgvector).
- **Phase 3 DONE (code) 2026-09-12**: `POST /api/evaluation/report-draft` (`src/evaluation/report-draft.ts`, TypeBox in/out,
  thinking ON + JSON mode, retry 1); BE `ReportServiceImpl.generateAiDraft` + `ReportAiDraftSupport` (section score, Levenshtein)
  + `/api/reports/ai-draft` + cột `reports.ai_draft_used/ai_draft_edit_ratio` (V20260912_02); teacher-web nút "AI gợi ý".
  CHƯA: radar recharts, nháp cả lớp, eval prompt evaluation với Qwen thật.
- **Phase 4a/4b DONE (code) 2026-09-12**: provider abstraction (`LLM_PROVIDER`), `/api/usage[/:rootId]`, CSAT thumbs
  ở widget web+family (POST feedback qua proxy Next), tab Thống kê + bảng usage system admin.
- Còn: Messenger adapter, RN widget, semantic cache (§16.3), radar recharts, nháp cả lớp — làm sau khi có model chạy thật.
- **Review logic AI 2026-09-16** (CHANGELOG consultant-v4): grounding check số liệu `src/chat/grounding.ts` → `messages.meta.ungrounded_numbers`,
  `usage_daily.ungrounded` (0007), eval in `hallucination-suspect`. Đang ĐO, chưa chặn — có số liệu prod rồi mới quyết regenerate.
  lead_state merge bỏ null (`mergeLeadState`); de-mask xoá ref lạ; visible rỗng → fallback; classes preload vào tenant block.
- **Review logic AI 2026-09-17 (P1 học phí + P2 handoff)** (CHANGELOG consultant-v6): AI trước đó KHÔNG biết
  `tuition_plans` tồn tại (chỉ có slice `pricing` = MoovPass `center_key_configs`) → gán nhầm session pass
  làm học phí lớp. BE thêm `GET /api/public/ai-context/{pid}/tuition-plans` + `ClassInfo.tuition[]`
  (`AiContextServiceImpl.classTuition`, giá đã resolve override + số buổi lớp thật); tenant-block tách khối
  `<data type="tuition">` (nguồn DUY NHẤT cho học phí) khỏi `<data type="passes">` (MoovPass); lớp đầy gắn
  nhãn FULL ngay trong khối classes. `request_handoff`: thêm `DEFAULT_HANDOFF_KEYWORDS` (luôn bật, merge
  settings.handoffKeywords) — trước đó "nói chuyện với nhân viên thật" chỉ trông vào model tự gọi tool, model
  hay hứa suông không gọi. Eval 22-24/28 qua 3 run (fail chủ yếu closing-question flaky có từ trước);
  hallucination-suspect 1-2/28 — RESIDUAL: tenant KHÔNG có tuition data ở bất kỳ lớp nào thỉnh thoảng vẫn bịa
  số dù data đã nói rõ "chưa cấu hình" — theo dõi tiếp qua `usage_daily.ungrounded` prod.
  CHƯA: chạy thật trên tenant có TuitionPlan thật (chỉ test qua fixture); BE chưa deploy.
- **Review logic AI 2026-09-17 (siết rule 1b lần 2)**: đo lại residual ở trên → hoá ra model không chỉ bịa
  số cho lớp mà còn GÁN GIÁ BỊA cho tên CHƯƠNG TRÌNH (`<data type="programs">`, ví dụ "STEM Junior:
  12.000.000 VND") khi tenant zero-tuition — rule 1b cũ chỉ cấm cho lớp. Viết lại rule 1b (mọi số tiền
  phải copy-paste từ `tuition`/`passes`, program/course không bao giờ có giá) + thêm dòng deterministic
  ngay trong data block `programs` ("no pricing here"). Kết quả: case zero-tuition-data 0/11 run riêng lẻ
  (trước ~2/12); full suite hallucination-suspect 0-1/34 (case còn lại không liên quan, đã biết từ trước).
  Cũng sửa 3 golden case bị false-positive do assertion quá rộng (chặn nhầm cả câu trả lời đúng, có nguồn).

## Bất biến (KHÔNG được phá)
- WS contract `chat.generate → chunk/resource/done/stop` + REST `/api/conversation/*`
  (plan §4). 2 app FE (web, family-web) parse đúng shape này. Thêm field = OK, đổi/xoá = KHÔNG.
  `test/contract.test.ts` là hàng rào — phải pass.
- PII guard (plan §5.4): text tới LLM phải qua `maskPii()`. LLM không được thấy SĐT/email thật.
  DB lưu bản mask; chỉ chiều ra client mới de-mask.
- Prompt layout cache-first (plan §16.1): phần TĨNH lên đầu (persona → policy → tenant block),
  phần ĐỘNG cuối (history → lead_state → user). `cache_control` đúng 4 mốc (`src/prompt/builder.ts`).
  Không chèn timestamp/random/ngày giờ vào phần tĩnh — "hôm nay" đi trong `<state>` ở user message cuối.
- Mọi call LLM đi qua `src/llm/gateway.ts` (1 chỗ log usage/cached_tokens/latency/cost). Không gọi
  `openai.chat.completions` trực tiếp ở nơi khác.
- Tool result / dữ liệu BE bọc `<data>…</data>` (`tenant-block.ts` đã strip tag giả); không nối thẳng
  nội dung tài liệu vào system prompt mà không qua sanitize (prompt injection).
- `partner_id` scope MỌI query DB (chats, kb_chunks, settings). Global KB = partner_id 0.
- Migration `drizzle/*.sql`: file đã chạy KHÔNG sửa — thêm file mới (kỷ luật Flyway).

## Stack
Node 22, TypeScript strict (NodeNext ESM — import nội bộ phải có đuôi `.js`), Fastify 5 +
@fastify/websocket, `openai` SDK (baseURL DashScope), Drizzle + postgres.js, pino, vitest.
`npm run dev` (port 8090), `npm test`, `npm run eval`, `npm run db:migrate`, `npm run typecheck`.

## Model / provider (đổi bằng ENV, không sửa code)
- `LLM_PROVIDER=dashscope|openai|anthropic` + `LLM_API_KEY` + `LLM_BASE_URL` + `CHAT_MODEL` + `EVAL_MODEL` (xem .env.example).
  `gateway.ts` giữ contract OpenAI-format; `provider-anthropic.ts` convert sang Anthropic (system/cache_control/tool_use).
  `openai` = mọi endpoint OpenAI-compatible (OpenAI, Gemini, OpenRouter…) — strip `enable_thinking`/`cache_control`.
- Mặc định: Qwen `qwen3.7-flash` (thinking OFF chat / ON evaluation). Khuyến nghị khi đổi: Claude Haiku 4.5 chat +
  Sonnet 5 evaluation (Haiku dùng `budget_tokens`, 4.6+/5 dùng adaptive — `thinkingParam()` tự chọn).
- Embedding LUÔN OpenAI-compatible (`EMB_BASE_URL/EMB_API_KEY/EMB_MODEL`), ép `dimensions=1024` khớp `vector(1024)`.
  Anthropic không có embedding → Voyage/OpenAI. Đổi EMB_MODEL = re-index toàn bộ KB.
- Giá tính cost_usd qua `PRICE_*_PER_M` — nhớ đổi khi đổi model.

## Khi sửa prompt
1. Sửa `prompts/*.md`. 2. `npm run eval` → so score với CHANGELOG. 3. Ghi 1 dòng CHANGELOG.
4. Nếu đổi phần TĨNH của system prompt: cache cũ mất — bình thường, nhưng đừng đổi mỗi ngày.

## Dev local (máy này: KHÔNG có Docker, có PostgreSQL 16 local)
- `.env` (gitignored) trỏ `DATABASE_URL=postgres://postgres:...@localhost:5432/moovpark-ai`, `LLM_MODE=mock`.
- Test tự tạo DB `moovpark-ai-test`, drop schema + migrate lại mỗi run (`test/setup.ts`).
- Fake BE cho test/eval: `test/fake-be.ts` (pid 12 = tenant VN).
- Chạy thật: `LLM_MODE=live` + `DASHSCOPE_API_KEY` + BE local chạy port 8080 với `APP_AI_SERVICE_KEY` trùng.
- Trỏ FE: web/family-web `.env.local` → `NEXT_PUBLIC_AI_CHAT_WS_URL=ws://localhost:8090/api/chat/ws`,
  `AI_CHAT_API_URL=http://localhost:8090/api`.

## Gotcha đã biết
- DashScope cache tối thiểu 1.024 token → system prompt ngắn hơn = không cache (đo bằng
  `usage.prompt_tokens_details.cached_tokens`, log `cached` trong gateway).
- Explicit cache và implicit loại trừ nhau; đã dùng `cache_control` thì đừng mong implicit.
- FE gửi `language: "auto"` khi không rõ → fallback lang tenant (`pickLang`).
- `customer_id` khách vãng lai là số random 9 chữ số từ localStorage — không phải user id BE.
- BE `X-AI-Service-Key` blank ở dev = bỏ gate; prod bắt buộc khớp. ai-service dùng cùng quy tắc cho
  endpoint BE-only (`requireServiceKey`).
- `MetaStreamFilter` giữ tail 12 ký tự + không cắt giữa `<…>` → sentinel/ref PII không lọt/đứt.
- 2 `chat.generate` liên tiếp cùng kết nối → lượt cũ nhận `stop{superseded}`; frame trễ của lượt cũ bị nuốt.
- Bash heredoc trên máy này hay vỡ với file TS dài (bash parse cả block) → dùng Write tool.
- Push `main` = deploy PROD (CI). Hỏi user trước khi push.
- Không commit `.env`. Key DashScope chỉ qua env.

## Ngôn ngữ
Comment code + docs: tiếng Việt (giống các repo moovpark khác), thuật ngữ kỹ thuật giữ tiếng Anh.
Prompt: tiếng Anh (token rẻ hơn). Commit message: tiếng Anh, Conventional Commits.

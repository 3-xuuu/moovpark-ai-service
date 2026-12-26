import "dotenv/config";
import os from "node:os";
import path from "node:path";

/**
 * config — đọc env 1 lần lúc boot, fail sớm nếu thiếu biến bắt buộc.
 *
 * WHY không đọc process.env rải rác?
 *   → 1 chỗ khai báo = 1 chỗ nhìn thấy toàn bộ contract env (.env.example phải khớp).
 */
function str(name: string, def?: string): string {
    const v = process.env[name];
    if (v === undefined || v === "") {
        if (def !== undefined) return def;
        throw new Error(`Missing env ${name}`);
    }
    return v;
}
function num(name: string, def: number): number {
    const v = process.env[name];
    if (v === undefined || v === "") return def;
    const n = Number(v);
    if (!Number.isFinite(n)) throw new Error(`Env ${name} must be number`);
    return n;
}

/** Số nguyên ≥ 0 (cột bigint): 1000000.5 làm câu SQL lỗi, số âm lặng lẽ tắt tính năng → báo ngay lúc khởi động. */
function whole(name: string, def: number): number {
    const n = num(name, def);
    if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Env ${name} must be a whole number ≥ 0`);
    return n;
}

export type LlmMode = "live" | "mock";
export type LlmProvider = "dashscope" | "openai" | "anthropic";

// Giá gốc PRICE_* — nhấc lên vì config không tham chiếu được chính nó lúc khởi tạo (default của moovAppPrice).
const priceInPerM = num("PRICE_IN_PER_M", 0.03);
const priceOutPerM = num("PRICE_OUT_PER_M", 0.13);

export const config = {
    port: num("PORT", 8090),
    logLevel: str("LOG_LEVEL", "info"),
    corsOrigins: str("CORS_ORIGINS", "*"),
    llmMode: str("LLM_MODE", "live") as LlmMode,

    /**
     * LLM provider (plan §2: đổi model/provider không sửa code ngoài gateway).
     *   dashscope  = Qwen qua OpenAI-compatible (enable_thinking, cache_control kiểu OpenAI-compat)
     *   openai     = OpenAI / bất kỳ endpoint OpenAI-compatible chuẩn (Gemini, OpenRouter, DeepSeek…)
     *   anthropic  = Claude qua SDK Anthropic (system/cache_control/tool_use format riêng)
     * DASHSCOPE_* giữ làm alias cũ của LLM_*.
     */
    llm: {
        provider: str("LLM_PROVIDER", "dashscope") as LlmProvider,
        apiKey: str("LLM_API_KEY", str("DASHSCOPE_API_KEY", "")),
        baseUrl: str("LLM_BASE_URL", str("DASHSCOPE_BASE_URL", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1")),
        chatModel: str("CHAT_MODEL", "qwen3.7-flash"),
        /** Model cho evaluation (nháp báo cáo) — mặc định = CHAT_MODEL. */
        evalModel: str("EVAL_MODEL", str("CHAT_MODEL", "qwen3.7-flash")),
        /** Model riêng cho các tính năng Moov App (activity/hint/pronunciation/code-debug…) — mặc định = EVAL_MODEL. */
        moovAppModel: str("MOOV_APP_MODEL", str("EVAL_MODEL", str("CHAT_MODEL", "qwen3.7-flash"))),
        /** OCR ảnh/PDF scan (sources/extract). Eval 16/12: qwen3.8-flash đọc đúng 46/46 phép tính, qwen-vl-ocr bỏ qua prompt (trả LaTeX/HTML, mất hình). */
        visionModel: str("VISION_MODEL", "qwen3.8-flash"),
        fallbackModel: str("LLM_FALLBACK_MODEL", ""),
        /** Kiểm chéo khoá (T11): model KHÁC họ model sinh khoá để lỗi không trùng kiểu. Giá 18/12 (Singapore, giờ cao điểm): 0,3/1,2 USD mỗi triệu token. */
        crossCheckModel: str("CROSSCHECK_MODEL", "deepseek-v4.1-flash"),
    },
    /** Embedding luôn qua endpoint OpenAI-compatible (DashScope/OpenAI/Gemini/Voyage đều có). Mặc định dùng chung LLM_*. */
    emb: {
        baseUrl: str("EMB_BASE_URL", str("LLM_BASE_URL", str("DASHSCOPE_BASE_URL", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"))),
        apiKey: str("EMB_API_KEY", str("LLM_API_KEY", str("DASHSCOPE_API_KEY", ""))),
        model: str("EMB_MODEL", "text-embedding-v4"),
        /** Schema kb_chunks.embedding = vector(1024) → provider nào cũng phải ra 1024 (truyền `dimensions`). */
        dimensions: 1024,
    },
    price: {
        inPerM: priceInPerM,
        cachedPerM: num("PRICE_CACHED_PER_M", 0.003),
        outPerM: priceOutPerM,
        /**
         * Giá embedding — KB index. Trước đây KHÔNG được đo ở đâu cả (costUsd chỉ nhận
         * prompt/cached/completion), nên chi phí ingest KB là điểm mù duy nhất của hệ
         * thống. Mặc định 0.02 là ƯỚC LƯỢNG, chưa xác minh với bảng giá text-embedding-v4
         * → đo lại rồi chỉnh env, và chỉnh `CREDITS_KB_CHUNKS_PER` nếu lệch xa.
         */
        embPerM: num("PRICE_EMB_PER_M", 0.02),
    },

    /** Bảng giá riêng cho Moov App model — tách khỏi price để MoovPark không bị đổi giá khi Moov App đổi model. */
    moovAppPrice: {
        inPerM: num("MOOV_APP_PRICE_IN_PER_M", priceInPerM),
        outPerM: num("MOOV_APP_PRICE_OUT_PER_M", priceOutPerM),
    },
    /** moov-app web hiện được bảng Markdown chưa (RichText cần remark-gfm). Chưa thì server đổi bảng thành gạch đầu dòng. */
    moovAppMarkdownTables: str("MOOV_APP_MARKDOWN_TABLES", "") !== "false",
    /** Giá model OCR khi khác model Moov App (trùng thì dùng moovAppPrice). Mặc định = giá qwen3.8-flash. */
    visionPrice: {
        inPerM: num("VISION_PRICE_IN_PER_M", 0.15),
        outPerM: num("VISION_PRICE_OUT_PER_M", 0.47),
    },
    crossCheckPrice: {
        inPerM: num("CROSSCHECK_PRICE_IN_PER_M", 0.3),
        outPerM: num("CROSSCHECK_PRICE_OUT_PER_M", 1.2),
    },
    ocr: {
        maxPages: num("OCR_MAX_PAGES", 10),
        maxImageBytes: num("OCR_MAX_IMAGE_BYTES", 7 * 1024 * 1024),
        /** `sources/extract?images=1` (gọi từ job nền của BE, T6): đọc nhiều trang scan hơn, hạn dài hơn. */
        jobMaxPages: num("OCR_JOB_MAX_PAGES", 60),
        jobDeadlineMs: num("SOURCE_JOB_DEADLINE_MS", 300_000),
    },
    /**
     * Ảnh tách từ file nguồn (T6): trần số ảnh và tổng dung lượng trả về một lần. Container AI 400 MB; JSON base64 ×1,33 + bản sao lúc
     * serialize. Đo 21/12 (dev/tsx): giáo trình ScratchJr 28 MB với trần 30 MB → đỉnh 458 MB.
     * shortcut: trả ảnh base64 trong JSON; giáo trình nhiều ảnh to hơn trần thì phần dư vào `over_limit` — job nền T2 đọc ảnh trong tiến trình sẽ bỏ trần này.
     */
    sourceImages: {
        maxImages: num("SOURCE_MAX_IMAGES", 150),
        maxTotalBytes: num("SOURCE_MAX_IMAGE_TOTAL_BYTES", 15 * 1024 * 1024),
    },

    /**
     * Kho bản nháp khoá T1 cho moov-app kéo về (`src/course-build/draft-store.ts`). BE kéo lúc giáo viên bấm nhập → giữ ≥ 7 ngày
     * (mặc định 8 ngày cho chắc); đĩa VPS backend còn ~2,8 GB (BE đo 21/12) → BE 22/12 chốt trần khởi đầu 600 MB, nâng 1 GB khi BE dọn đĩa xong.
     * Prod: volume `ai-course-drafts`.
     */
    courseDrafts: {
        dir: str("COURSE_DRAFT_DIR", path.join(os.tmpdir(), "moovpark-course-drafts")),
        maxBytes: num("COURSE_DRAFT_MAX_BYTES", 600 * 1024 * 1024),
        keepMs: Math.max(7, num("COURSE_DRAFT_KEEP_DAYS", 8)) * 24 * 3600 * 1000,
        /** Job dựng khoá (T2): hạn một job (khoá 20 bài + kiểm chéo ~15–30 phút) và số job chờ tối đa khi một job đang chạy. */
        // Kẹp về khoảng hợp lệ: AbortSignal.timeout ném lỗi với số lẻ/âm/quá lớn, hàng chờ 0 thì mọi POST đều 429.
        buildDeadlineMs: Math.min(Math.max(Math.round(num("COURSE_BUILD_DEADLINE_MS", 60 * 60 * 1000)), 60_000), 6 * 60 * 60 * 1000),
        buildMaxQueued: Math.max(1, Math.round(num("COURSE_BUILD_MAX_QUEUED", 3))),
    },

    /**
     * Rate card credit (AI_ADDON_PRICING_PLAN §2). Để env override được vì bảng giá bán
     * phải sửa được mà không deploy lại — nhưng KHÔNG đổi tuỳ tiện: đây là cam kết với
     * khách đang dùng, không phải tham số tuning.
     */
    credits: {
        chatBase: num("CREDITS_CHAT_BASE", 1),
        /** Từ vòng tool thứ mấy thì cộng thêm 2 (thay vì 1). */
        toolLoopThreshold: num("CREDITS_TOOL_LOOP_THRESHOLD", 3),
        /** Trần 1 lượt chat = trần reserve. Lượt xấu nhất (lạnh+RAG+3 vòng) bị kẹp ở đây. */
        chatReserveMax: num("CREDITS_CHAT_RESERVE_MAX", 4),
        /** Nháp báo cáo. Nếu sau này tách EVAL_MODEL sang Sonnet 5 thì phải nâng lên 14. */
        reportDraft: num("CREDITS_REPORT_DRAFT", 4),
        /** Hồ sơ phát triển dài hạn. */
        growthProfile: num("CREDITS_GROWTH_PROFILE", 8),
        /** Diễn giải một học viên đã được D1 gắn cờ churn. */
        churnExplanation: num("CREDITS_CHURN_EXPLANATION", 1),
        satisfactionClassification: num("CREDITS_SATISFACTION_CLASSIFICATION", 1),
        satisfactionSummary: num("CREDITS_SATISFACTION_SUMMARY", 4),
        teacherCoaching: num("CREDITS_TEACHER_COACHING", 4),
        voiceNotes: num("CREDITS_VOICE_NOTES", 1),
        /** Gợi ý gắn kỹ năng cho các mục của 1 template báo cáo cũ (1 lượt / template). */
        skillMapping: num("CREDITS_SKILL_MAPPING", 1),
        /** Gợi ý map cột khi import dữ liệu (1 lượt / file). */
        migrationMapping: num("CREDITS_MIGRATION_MAPPING", 1),
        /** Tóm tắt tuần cho chủ trung tâm (job thứ Hai). */
        executiveSummary: num("CREDITS_EXECUTIVE_SUMMARY", 2),
        /** Nháp tin nhắn chăm sóc lead. */
        salesMessageDraft: num("CREDITS_SALES_MESSAGE_DRAFT", 1),
        /** 1 credit cho mỗi N chunk (≈17 credit/MB với CHUNK_SIZE=1500, OVERLAP=200). */
        kbChunksPerCredit: num("CREDITS_KB_CHUNKS_PER", 50),
        /**
         * Trần chunk KB được index MỖI THÁNG theo root (AI_ADDON_PRICING_PLAN §2.1).
         *
         * WHY cần trần riêng dù đã tính tiền: index KB cố ý bán DƯỚI giá vốn (~2,5×)
         * để khuyến khích upload tài liệu. Rẻ + không trần = ai đó đổ 200MB corpus
         * vào và ta gánh toàn bộ chi phí embedding. Trần là thứ giữ cho quyết định
         * bán-dưới-giá-vốn không thành lỗ hổng.
         *
         * 20.000 chunk ≈ 25MB text — lớn hơn nhiều lần KB thật của một trung tâm
         * (brochure + FAQ + chính sách thường dưới 5MB), nên khách thật không chạm tới.
         * 0 = tắt trần (chỉ dùng nội bộ).
         */
        kbMaxChunksPerMonth: num("KB_MAX_CHUNKS_PER_MONTH", 20000),
    },

    databaseUrl: str("DATABASE_URL"),

    be: {
        baseUrl: str("BE_BASE_URL", "http://localhost:8080"),
        serviceKey: str("AI_SERVICE_KEY", ""),
    },

    piiKey: str("AI_PII_KEY", ""),

    /**
     * Máy chấm nói Alibaba (智能科教内容生成平台 → 口语评测, chỉ có trên aliyun.com bản Trung Quốc). AppKey/AppSecret lấy
     * trong console aicontent.console.aliyun.com; KHÔNG phải key DashScope. Tài khoản thử nghiệm phải dùng URL staging
     * (lỗi 430005): http://trial.cloud.ssapi.cn:8080/auth/authorize.
     */
    /** Container chạy code AI viết cho CODE_TEXT (docker-compose `code-runner`). "inline" = chạy trong tiến trình, chỉ dùng cho test. */
    codeRunner: {
        url: str("CODE_RUNNER_URL", "http://code-runner:8091"),
    },

    /**
     * Đọc to cho Moov App: Google Cloud Text-to-Speech, giọng Chirp 3 HD (user chốt 16/12/2026, bỏ Alibaba). Key API của project Google
     * riêng cho Moov App (chỉ bật Text-to-Speech API), chung tài khoản thanh toán với GuidePass. Rỗng = đọc bằng Alibaba (dự phòng).
     * `monthlyChars`: trần ký tự gửi Google mỗi tháng (user chốt 1 triệu, 16/12/2026); chạm trần → Alibaba tới tháng sau.
     */
    tts: {
        apiKey: str("GOOGLE_TTS_API_KEY", ""),
        monthlyChars: whole("GOOGLE_TTS_MONTHLY_CHARS", 1_000_000),
    },
    oralEval: {
        appKey: str("ORAL_EVAL_APP_KEY", ""),
        appSecret: str("ORAL_EVAL_APP_SECRET", ""),
        authUrl: str("ORAL_EVAL_AUTH_URL", "https://api.cloud.ssapi.cn/auth/authorize"),
    },
    /**
     * Máy chấm phát âm tự chạy (wav2vec2 + GOP, máy GPU công ty, không API key bên ngoài; user chốt 24/12/2026). `url` vd "http://10.0.0.5:8771",
     * `key` = PRONUN_KEY của dịch vụ đó. Một trong hai rỗng → `speaking/pronunciation` trả 503 NOT_CONFIGURED.
     */
    pronun: {
        url: str("PRONUN_URL", ""),
        key: str("PRONUN_KEY", ""),
        /** Hợp đồng 4.2: ai-service dừng sau 12 giây, moov-app chờ 15 giây. */
        deadlineMs: num("PRONUN_DEADLINE_MS", 12_000),
        // bài đọc dài (> 200 ký tự / > 60 từ): bản ghi 60 giây chấm ~25 giây trên máy GPU; moov-app chờ 55 giây
        longDeadlineMs: num("PRONUN_LONG_DEADLINE_MS", 50_000),
    },

    chat: {
        /** Số tin lịch sử nạp vào prompt (plan §16.2). */
        historyWindow: 30,
        maxTokens: 600,
        temperature: 0.3,
        /** LLM không phản hồi trong ngưỡng này → fallback câu chuẩn (plan §16.5). */
        llmTimeoutMs: 20_000,
        maxMessageChars: 2000,
        /** TC-G-08: soft-delete live conversations older than this many days. 0 = keep forever. */
        retentionDays: num("CHAT_RETENTION_DAYS", 0),
        /** Cache tenant block từ BE (plan §5.2). */
        tenantCacheMs: 10 * 60_000,
        /**
         * Tổng thời hạn 1 nháp báo cáo (cả 2 lần thử + fallback model). Phải NHỎ HƠN read timeout của
         * BE (`AiServiceClient` 45s): quá hạn mà vẫn chạy tiếp là giáo viên thấy lỗi nhưng vẫn bị trừ
         * credit (review 2026-09-25 P1-9).
         */
        reportDraftDeadlineMs: num("REPORT_DRAFT_DEADLINE_MS", 40_000),
        growthProfileDeadlineMs: num("GROWTH_PROFILE_DEADLINE_MS", 60_000),
        churnExplanationDeadlineMs: num("CHURN_EXPLANATION_DEADLINE_MS", 40_000),
        satisfactionClassificationDeadlineMs: num("SATISFACTION_CLASSIFICATION_DEADLINE_MS", 40_000),
        satisfactionSummaryDeadlineMs: num("SATISFACTION_SUMMARY_DEADLINE_MS", 40_000),
        teacherCoachingDeadlineMs: num("TEACHER_COACHING_DEADLINE_MS", 40_000),
        /** Dàn bài cả khóa: output dài (tới vài nghìn token) nên cần lâu hơn. BE phải chờ lâu hơn số này (BE chốt 2026-11-25). */
        courseOutlineDeadlineMs: num("COURSE_OUTLINE_DEADLINE_MS", 180_000),
        /** Sinh 1 bài (tối đa 3 lượt model + lượt kiểm): moov-app chờ 60 giây (GENERATE_READ_TIMEOUT) → dừng trước đó. */
        activityGenerateDeadlineMs: num("ACTIVITY_GENERATE_DEADLINE_MS", 55_000),
        /** Dịch bài và dịch chữ rời của Moov App. */
        activityTranslateDeadlineMs: num("ACTIVITY_TRANSLATE_DEADLINE_MS", 55_000),
        /** Gợi ý cho học sinh: em đang chờ trên app nên cắt sớm (bình thường 1–3 giây). */
        hintDeadlineMs: num("HINT_DEADLINE_MS", 15_000),
        /** Tra từ/dịch khi học sinh bôi đen chữ: em đang chờ popup, moov-app đọc 15 giây (hợp đồng 22/12). */
        lookupDeadlineMs: num("LOOKUP_DEADLINE_MS", 12_000),
        /** Chấm bài viết: moov-app chờ 45 giây (hợp đồng 23/12) → dừng ở 40 giây. */
        writingGradeDeadlineMs: num("WRITING_GRADE_DEADLINE_MS", 40_000),
        /** Chấm nói: moov-app chờ 110 giây (hợp đồng 23/12 mục 4.3) → dừng ở 100 giây, tính từ lúc nhận request (gồm lúc nhận file). */
        speakingGradeDeadlineMs: num("SPEAKING_GRADE_DEADLINE_MS", 100_000),
        // moov-app chờ 20 giây (hợp đồng code/debug) → tự dừng sớm hơn.
        codeDebugDeadlineMs: num("CODE_DEBUG_DEADLINE_MS", 15_000),
        /** Chấm phát âm (xin vé + viết nhận xét): người học đang chờ trên app. */
        pronunciationDeadlineMs: num("PRONUNCIATION_DEADLINE_MS", 15_000),
        /** Đọc to (TTS): moov-app chờ 30 giây mỗi lượt → dừng sớm hơn. */
        ttsDeadlineMs: num("TTS_DEADLINE_MS", 25_000),
        // Bài nghe nhiều dòng (`lines`): đọc từng nhóm 4 dòng rồi ghép; moov-app chờ ≥ 60 s.
        ttsLinesDeadlineMs: num("TTS_LINES_DEADLINE_MS", 55_000),
        ocrDeadlineMs: num("OCR_DEADLINE_MS", 80_000),
        /** Dịch nội dung moovOS (BE đọc tối đa 70s): chừa 10s cho transport như growthProfile. */
        contentTranslateDeadlineMs: num("CONTENT_TRANSLATE_DEADLINE_MS", 60_000),
        profileCacheMs: 5 * 60_000,
    },
    ws: {
        pingIntervalMs: 30_000,
        /** Rate limit plan §12. */
        msgPerMinutePerChat: 20,
        /** Theo IP/tenant (audit P0-3). Env để test nới (cùng IP loopback bắn hàng chục tin/phút). */
        msgPerMinutePerIp: num("WS_MSG_PER_MIN_PER_IP", 30),
        msgPerHourPerTenant: num("WS_MSG_PER_HOUR_PER_TENANT", 1500),
        /** Public visitor budget per rolling session. Key = customer + IP. */
        msgPerVisitorSession: num("WS_MSG_PER_VISITOR_SESSION", 30),
        visitorSessionMs: num("WS_VISITOR_SESSION_MS", 24 * 60 * 60_000),
        /** Trần (IP, tenant)/24h — chặn đổi customer_id để lách trần visitor (review 2026-09-25 P1-4). */
        msgPerDayPerIpTenant: num("WS_MSG_PER_DAY_PER_IP_TENANT", 200),
        /**
         * Kết nối WS đồng thời / IP. URL WS không mang tenant nên chỉ đếm được theo IP; 3 (cũ) chặn
         * nhầm trường học/quán cà phê sau NAT/CGNAT và PH mở vài tab (review AI 2026-09-25 P2-9).
         * Chi phí vẫn do trần theo TIN NHẮN (IP/phút, (IP, tenant)/ngày, visitor, tenant/giờ) giữ.
         */
        maxConnPerIp: num("WS_MAX_CONN_PER_IP", 20),
    },
} as const;

if (!["live", "mock"].includes(config.llmMode)) {
    throw new Error(`LLM_MODE must be live|mock, got "${config.llmMode}"`);
}
if (config.llmMode === "live" && !config.llm.apiKey) {
    throw new Error("LLM_API_KEY (or DASHSCOPE_API_KEY) required when LLM_MODE=live (set LLM_MODE=mock for dev without key)");
}
// Production KHÔNG được fail-open: key rỗng = bỏ gate server-to-server (auth.ts) / khoá PII dev cố định
// (pii.ts). Dev/test vẫn được để trống (audit 2026-09-15 P0-4).
if (process.env.NODE_ENV === "production") {
    if (!config.be.serviceKey) throw new Error("AI_SERVICE_KEY is required in production (server-to-server gate)");
    if (!config.piiKey) throw new Error("AI_PII_KEY is required in production (PII vault)");
}
if (!["dashscope", "openai", "anthropic"].includes(config.llm.provider)) {
    throw new Error(`LLM_PROVIDER must be dashscope|openai|anthropic, got ${config.llm.provider}`);
}

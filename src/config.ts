import "dotenv/config";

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

export type LlmMode = "live" | "mock";

export const config = {
    port: num("PORT", 8090),
    logLevel: str("LOG_LEVEL", "info"),
    corsOrigins: str("CORS_ORIGINS", "*"),
    llmMode: str("LLM_MODE", "live") as LlmMode,

    dashscope: {
        apiKey: str("DASHSCOPE_API_KEY", ""),
        baseUrl: str("DASHSCOPE_BASE_URL", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
        chatModel: str("CHAT_MODEL", "qwen3.7-flash"),
        fallbackModel: str("LLM_FALLBACK_MODEL", ""),
        embModel: str("EMB_MODEL", "text-embedding-v4"),
    },
    price: {
        inPerM: num("PRICE_IN_PER_M", 0.03),
        cachedPerM: num("PRICE_CACHED_PER_M", 0.003),
        outPerM: num("PRICE_OUT_PER_M", 0.13),
    },

    databaseUrl: str("DATABASE_URL"),

    be: {
        baseUrl: str("BE_BASE_URL", "http://localhost:8080"),
        serviceKey: str("AI_SERVICE_KEY", ""),
    },

    piiKey: str("AI_PII_KEY", ""),

    chat: {
        /** Số tin lịch sử nạp vào prompt (plan §16.2). */
        historyWindow: 30,
        maxTokens: 600,
        temperature: 0.3,
        /** LLM không phản hồi trong ngưỡng này → fallback câu chuẩn (plan §16.5). */
        llmTimeoutMs: 20_000,
        maxMessageChars: 2000,
        /** Cache tenant block từ BE (plan §5.2). */
        tenantCacheMs: 10 * 60_000,
        profileCacheMs: 5 * 60_000,
    },
    ws: {
        pingIntervalMs: 30_000,
        /** Rate limit plan §12. */
        msgPerMinutePerChat: 20,
        maxConnPerIp: 3,
    },
} as const;

if (config.llmMode === "live" && !config.dashscope.apiKey) {
    throw new Error(
        "DASHSCOPE_API_KEY required when LLM_MODE=live (set LLM_MODE=mock for dev without key)",
    );
}

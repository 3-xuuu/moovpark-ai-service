import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { Usage } from "./cost.js";
import { costUsd } from "./cost.js";
import { mockStream } from "./mock.js";
import { anthropicStream, PROVIDER_CONTENT_KEY } from "./provider-anthropic.js";

/**
 * gateway — ĐIỂM DUY NHẤT gọi LLM (CLAUDE.md bất biến).
 *
 * WHY 1 chỗ?
 *   → log usage/cached_tokens/latency/cost đồng nhất; đổi provider/model/fallback
 *     không đụng consultant/evaluation. Mock mode cho contract test + FE dev không key.
 *
 * Contract nội bộ = OpenAI chat format (messages/tools). Provider:
 *   - dashscope: OpenAI-compatible + `enable_thinking` top-level + cache_control trên content part.
 *   - openai: OpenAI-compatible chuẩn (OpenAI/Gemini/OpenRouter/DeepSeek) — strip field lạ.
 *   - anthropic: SDK Anthropic, convert format trong provider-anthropic.ts.
 * Đổi provider = đổi env LLM_PROVIDER/LLM_BASE_URL/LLM_API_KEY/CHAT_MODEL, KHÔNG sửa caller.
 */

export type LlmMessage = ChatCompletionMessageParam;
export type LlmTool = ChatCompletionTool;

export interface ToolCallOut {
    id: string;
    name: string;
    /** JSON string thô như model trả. */
    arguments: string;
}

export interface StreamParams {
    messages: LlmMessage[];
    tools?: LlmTool[];
    toolChoice?: "auto" | "none";
    temperature?: number;
    /** Cùng seed + temperature 0 → kết quả lặp lại ổn định hơn (chấm điểm). */
    seed?: number;
    maxTokens?: number;
    thinking?: boolean;
    thinkingBudget?: number;
    jsonMode?: boolean;
    signal?: AbortSignal;
    /** false: không chuyển sang LLM_FALLBACK_MODEL (kiểm chéo phải là model khác model sinh bài). */
    fallback?: false;
    /** Gọi mỗi token text (KHÔNG gồm tool call). */
    onToken?: (token: string) => void;
    /** Nhãn để log/mock chọn kịch bản (consultant | evaluation | eval-judge | course-build). */
    purpose: string;
    /** Override model (mặc định: consultant → CHAT_MODEL, evaluation → EVAL_MODEL). */
    model?: string;
}

export interface StreamResult {
    content: string;
    toolCalls: ToolCallOut[];
    usage: Usage;
    costUsd: number;
    latencyMs: number;
    ttftMs: number | null;
    model: string;
    finishReason: string | null;
    /**
     * Anthropic: content block GỐC của lượt assistant (thinking + chữ ký, text, tool_use). Khi thinking
     * bật (Sonnet 5 / Opus 5 bật MẶC ĐỊNH), vòng tool kế tiếp phải gửi lại nguyên vẹn các block này;
     * dựng lại từ `tool_calls` kiểu OpenAI là mất thinking block (review 2026-09-25 P1-10).
     * consultant.ts gắn vào message assistant dưới khoá PROVIDER_CONTENT_KEY.
     */
    providerContent?: unknown[];
}

export { PROVIDER_CONTENT_KEY };

/** Bỏ các trường nội bộ khỏi messages trước khi gửi endpoint OpenAI-compatible (field lạ → 400). */
export function stripInternalFields(messages: LlmMessage[]): LlmMessage[] {
    return messages.map((m) => {
        if (!(PROVIDER_CONTENT_KEY in m)) return m;
        const { [PROVIDER_CONTENT_KEY]: _drop, ...rest } = m as LlmMessage & Record<string, unknown>;
        return rest as LlmMessage;
    });
}

let client: OpenAI | null = null;
function openai(): OpenAI {
    if (!client) {
        client = new OpenAI({
            apiKey: config.llm.apiKey,
            baseURL: config.llm.baseUrl,
            timeout: config.chat.llmTimeoutMs,
            maxRetries: 0,
        });
    }
    return client;
}

/** Purpose Moov App dùng model riêng moovAppModel (rẻ, tách khỏi MoovPark) — thêm purpose mới của app phải vào đây. */
const MOOV_APP_PURPOSES = new Set(["activity-generate", "translate", "course-outline", "course-build", "hint", "pronunciation", "code-debug", "buddy", "source-check", "parent-pulse", "lookup", "writing-grade", "speaking-grade"]);

/** Xuất để test routing model (test/llm-model-routing.test.ts). */
export function defaultModel(p: Pick<StreamParams, "purpose" | "model">): string {
    if (p.model) return p.model;
    if (p.purpose === "ocr") return config.llm.visionModel;
    if (MOOV_APP_PURPOSES.has(p.purpose)) return config.llm.moovAppModel;
    return p.purpose === "evaluation" || p.purpose === "skill-mapping" || p.purpose === "growth-profile" || p.purpose === "churn-explanation" || p.purpose === "satisfaction-classification" || p.purpose === "satisfaction-summary" || p.purpose === "executive-weekly-summary" || p.purpose === "sales-message-draft" || p.purpose === "content-translate"
        ? config.llm.evalModel
        : config.llm.chatModel;
}

export async function streamChat(p: StreamParams): Promise<StreamResult> {
    if (config.llmMode === "mock") return mockStream(p);
    const model = defaultModel(p);
    // Fallback chỉ khi primary CHƯA đẩy token nào ra client: đã stream dở mà chạy lại model khác
    // → 2 câu trả lời nối vào nhau (audit 2026-09-15 P1-7). Đã có token → ném lỗi, consultant dùng câu fallback.
    let emitted = false;
    const onToken = p.onToken;
    const tracked: StreamParams = onToken
        ? {
              ...p,
              onToken: (tk) => {
                  emitted = true;
                  onToken(tk);
              },
          }
        : p;
    try {
        return await streamWithModel(model, tracked);
    } catch (e) {
        const fb = config.llm.fallbackModel;
        if (!fb || fb === model || p.fallback === false || p.signal?.aborted || emitted) throw e;
        // Không log nguyên lỗi: chữ lỗi phía AI có thể chép lại request (ảnh base64 của Buddy).
        // Chấm viết/nói: hợp đồng chỉ cho log mã lỗi (chữ lỗi có thể chép lại bài của em).
        const err = p.purpose === "writing-grade" || p.purpose === "speaking-grade" ? (e as Error)?.name ?? "Error" : String((e as Error)?.message ?? e).replace(/data:[^"'\s]+/g, "data:…").slice(0, 300);
        logger.warn({ err, purpose: p.purpose }, "primary model failed → fallback");
        return streamWithModel(fb, tracked);
    }
}

async function streamWithModel(model: string, p: StreamParams): Promise<StreamResult> {
    const t0 = Date.now();
    const res = config.llm.provider === "anthropic" ? await anthropicStream(model, p) : await openaiCompatStream(model, p);
    logger.info(
        {
            purpose: p.purpose,
            provider: config.llm.provider,
            model,
            prompt: res.usage.promptTokens,
            cached: res.usage.cachedTokens,
            out: res.usage.completionTokens,
            cost: res.costUsd,
            ms: Date.now() - t0,
            ttft: res.ttftMs,
            tools: res.toolCalls.map((t) => t.name),
        },
        "llm",
    );
    return res;
}

/** Bỏ cache_control (chỉ DashScope/Anthropic hiểu) → content thành string cho endpoint OpenAI chuẩn; tin có ảnh giữ dạng mảng [text, image_url]. */
function stripCacheMarkers(messages: LlmMessage[]): LlmMessage[] {
    return messages.map((m) => {
        if (!Array.isArray(m.content)) return m;
        const parts = m.content as { type: string; text?: string; image_url?: unknown }[];
        if (parts.some((part) => part.type === "image_url")) {
            return { ...m, content: parts.filter((part) => part.type === "text" || part.type === "image_url").map(({ type, text, image_url }) => type === "text" ? { type, text: text ?? "" } : { type, image_url }) } as LlmMessage;
        }
        return { ...m, content: parts.map((part) => (part.type === "text" ? part.text ?? "" : "")).join("") } as LlmMessage;
    });
}

async function openaiCompatStream(model: string, p: StreamParams): Promise<StreamResult> {
    const t0 = Date.now();
    let ttft: number | null = null;
    let content = "";
    const toolAcc = new Map<number, ToolCallOut>();
    let usage: Usage = { promptTokens: 0, cachedTokens: 0, completionTokens: 0 };
    let finishReason: string | null = null;
    const dashscope = config.llm.provider === "dashscope";

    // Field ngoài OpenAI spec chỉ gửi cho DashScope (endpoint khác có thể 400 vì field lạ).
    const extra: Record<string, unknown> = dashscope ? { enable_thinking: p.thinking === true } : {};
    if (dashscope && p.thinking && p.thinkingBudget) extra.thinking_budget = p.thinkingBudget;

    const stream = await openai().chat.completions.create(
        {
            model,
            messages: dashscope ? stripInternalFields(p.messages) : stripCacheMarkers(stripInternalFields(p.messages)),
            stream: true,
            stream_options: { include_usage: true },
            temperature: p.temperature ?? config.chat.temperature,
            max_tokens: p.maxTokens ?? config.chat.maxTokens,
            ...(p.seed != null ? { seed: p.seed } : {}),
            ...(p.tools?.length ? { tools: p.tools, tool_choice: p.toolChoice ?? "auto" } : {}),
            ...(p.jsonMode ? { response_format: { type: "json_object" as const } } : {}),
            ...extra,
        },
        { signal: p.signal },
    );

    for await (const chunk of stream) {
        const choice = chunk.choices?.[0];
        if (choice) {
            const delta = choice.delta;
            if (delta?.content) {
                if (ttft === null) ttft = Date.now() - t0;
                content += delta.content;
                p.onToken?.(delta.content);
            }
            for (const tc of delta?.tool_calls ?? []) {
                const cur = toolAcc.get(tc.index) ?? { id: "", name: "", arguments: "" };
                if (tc.id) cur.id = tc.id;
                if (tc.function?.name) cur.name += tc.function.name;
                if (tc.function?.arguments) cur.arguments += tc.function.arguments;
                toolAcc.set(tc.index, cur);
            }
            if (choice.finish_reason) finishReason = choice.finish_reason;
        }
        if (chunk.usage) {
            const details = (chunk.usage as { prompt_tokens_details?: { cached_tokens?: number } }).prompt_tokens_details;
            usage = {
                promptTokens: chunk.usage.prompt_tokens ?? 0,
                cachedTokens: details?.cached_tokens ?? 0,
                completionTokens: chunk.usage.completion_tokens ?? 0,
            };
        }
    }

    return {
        content,
        toolCalls: [...toolAcc.values()],
        usage,
        costUsd: costUsd(usage, model),
        latencyMs: Date.now() - t0,
        ttftMs: ttft,
        model,
        finishReason,
    };
}

let embClient: OpenAI | null = null;

/** Embedding — luôn OpenAI-compatible (EMB_*). Ép `dimensions` = 1024 khớp schema pgvector. */
export async function embed(texts: string[]): Promise<number[][]> {
    if (config.llmMode === "mock") return texts.map(() => new Array(config.emb.dimensions).fill(0));
    if (!embClient) embClient = new OpenAI({ apiKey: config.emb.apiKey, baseURL: config.emb.baseUrl, timeout: 30_000, maxRetries: 1 });
    const r = await embClient.embeddings.create({ model: config.emb.model, input: texts, dimensions: config.emb.dimensions });
    const out = r.data.map((d) => d.embedding);
    if (out[0] && out[0].length !== config.emb.dimensions) {
        throw new Error(`embedding dims ${out[0].length} != ${config.emb.dimensions} (model ${config.emb.model})`);
    }
    return out;
}

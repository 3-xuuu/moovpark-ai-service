import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import { config } from "../config.js";
import { logger } from "../logger.js";
import type { Usage } from "./cost.js";
import { costUsd } from "./cost.js";
import { mockStream } from "./mock.js";

/**
 * gateway — ĐIỂM DUY NHẤT gọi LLM (CLAUDE.md bất biến).
 *
 * WHY 1 chỗ?
 *   → log usage/cached_tokens/latency/cost đồng nhất; đổi provider/model/fallback
 *     không đụng consultant/evaluation. Mock mode cho contract test + FE dev không key.
 *
 * DashScope OpenAI-compatible:
 *   - `enable_thinking` truyền TOP-LEVEL (Node SDK cho phép field lạ), không phải extra_body.
 *   - cache_control trên content part: { type:"text", text, cache_control:{type:"ephemeral"} }.
 *   - usage.prompt_tokens_details.cached_tokens = số token hit cache.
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
    maxTokens?: number;
    thinking?: boolean;
    thinkingBudget?: number;
    jsonMode?: boolean;
    signal?: AbortSignal;
    /** Gọi mỗi token text (KHÔNG gồm tool call). */
    onToken?: (token: string) => void;
    /** Nhãn để log/mock chọn kịch bản (consultant | evaluation | eval-judge). */
    purpose: string;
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
}

let client: OpenAI | null = null;
function openai(): OpenAI {
    if (!client) {
        client = new OpenAI({
            apiKey: config.dashscope.apiKey,
            baseURL: config.dashscope.baseUrl,
            timeout: config.chat.llmTimeoutMs,
            maxRetries: 0,
        });
    }
    return client;
}

export async function streamChat(p: StreamParams): Promise<StreamResult> {
    if (config.llmMode === "mock") return mockStream(p);
    try {
        return await streamWithModel(config.dashscope.chatModel, p);
    } catch (e) {
        const fb = config.dashscope.fallbackModel;
        if (!fb || p.signal?.aborted) throw e;
        logger.warn({ err: e, purpose: p.purpose }, "primary model failed → fallback");
        return streamWithModel(fb, p);
    }
}

async function streamWithModel(model: string, p: StreamParams): Promise<StreamResult> {
    const t0 = Date.now();
    let ttft: number | null = null;
    let content = "";
    const toolAcc = new Map<number, ToolCallOut>();
    let usage: Usage = { promptTokens: 0, cachedTokens: 0, completionTokens: 0 };
    let finishReason: string | null = null;

    // Field ngoài OpenAI spec (DashScope) → ép kiểu 1 chỗ ở đây.
    const extra: Record<string, unknown> = { enable_thinking: p.thinking === true };
    if (p.thinking && p.thinkingBudget) extra.thinking_budget = p.thinkingBudget;

    const stream = await openai().chat.completions.create(
        {
            model,
            messages: p.messages,
            stream: true,
            stream_options: { include_usage: true },
            temperature: p.temperature ?? config.chat.temperature,
            max_tokens: p.maxTokens ?? config.chat.maxTokens,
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
            const details = (chunk.usage as { prompt_tokens_details?: { cached_tokens?: number } })
                .prompt_tokens_details;
            usage = {
                promptTokens: chunk.usage.prompt_tokens ?? 0,
                cachedTokens: details?.cached_tokens ?? 0,
                completionTokens: chunk.usage.completion_tokens ?? 0,
            };
        }
    }

    const res: StreamResult = {
        content,
        toolCalls: [...toolAcc.values()],
        usage,
        costUsd: costUsd(usage),
        latencyMs: Date.now() - t0,
        ttftMs: ttft,
        model,
        finishReason,
    };
    logger.info(
        {
            purpose: p.purpose,
            model,
            prompt: usage.promptTokens,
            cached: usage.cachedTokens,
            out: usage.completionTokens,
            cost: res.costUsd,
            ms: res.latencyMs,
            ttft,
            tools: res.toolCalls.map((t) => t.name),
        },
        "llm",
    );
    return res;
}

/** Embedding — Phase 2 dùng cho KB. Để sẵn cùng gateway để log usage 1 chỗ. */
export async function embed(texts: string[]): Promise<number[][]> {
    if (config.llmMode === "mock") return texts.map(() => new Array(1024).fill(0));
    const r = await openai().embeddings.create({ model: config.dashscope.embModel, input: texts });
    return r.data.map((d) => d.embedding);
}

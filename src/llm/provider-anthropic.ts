import Anthropic from "@anthropic-ai/sdk";
import { config } from "../config.js";
import { costUsd } from "./cost.js";
import type { LlmMessage, LlmTool, StreamParams, StreamResult, ToolCallOut } from "./gateway.js";

/** Khoá nội bộ gắn content gốc của provider vào LlmMessage assistant — gateway bỏ đi trước khi gửi endpoint OpenAI. */
export const PROVIDER_CONTENT_KEY = "provider_content";

/**
 * provider-anthropic — chuyển contract nội bộ (OpenAI chat format) sang Anthropic Messages API.
 *
 * Map:
 *   system (content parts + cache_control)  → `system: [{type:"text", text, cache_control}]` (giữ 3 marker)
 *   assistant.tool_calls                     → content blocks `tool_use {id,name,input}`
 *   role "tool" (tool_call_id, content)      → user message chứa `tool_result`
 *   tools (function {name,description,parameters}) → {name, description, input_schema}
 *   toolChoice "none"                        → tool_choice {type:"none"}; "auto" → auto
 *   jsonMode                                 → không có JSON mode; prompt đã yêu cầu JSON, caller tự parse.
 *   thinking                                 → Haiku 4.5: {type:"enabled", budget_tokens}; model 4.6+/5: {type:"adaptive"}.
 *   usage                                    → cachedTokens = cache_read_input_tokens; promptTokens = input + cache_read + cache_creation.
 * cache_control ở history (tin áp chót) giữ nguyên → 4 breakpoint như DashScope (Anthropic max 4).
 */

let client: Anthropic | null = null;
function anthropic(): Anthropic {
    if (!client) {
        client = new Anthropic({
            apiKey: config.llm.apiKey,
            ...(config.llm.baseUrl && !config.llm.baseUrl.includes("aliyuncs") ? { baseURL: config.llm.baseUrl } : {}),
            timeout: Math.max(config.chat.llmTimeoutMs, 60_000),
            maxRetries: 0,
        });
    }
    return client;
}

type Part = { type: string; text?: string; cache_control?: { type: "ephemeral" } };

function textParts(content: LlmMessage["content"]): Anthropic.TextBlockParam[] {
    if (typeof content === "string") return content ? [{ type: "text", text: content }] : [];
    if (!Array.isArray(content)) return [];
    return (content as Part[])
        .filter((c) => c.type === "text" && c.text)
        .map((c) => ({ type: "text", text: c.text!, ...(c.cache_control ? { cache_control: c.cache_control } : {}) }));
}

export function convertMessages(messages: LlmMessage[]): { system: Anthropic.TextBlockParam[]; messages: Anthropic.MessageParam[] } {
    const system: Anthropic.TextBlockParam[] = [];
    const out: Anthropic.MessageParam[] = [];
    // Anthropic yêu cầu user/assistant xen kẽ; gom tool_result liên tiếp vào 1 user message.
    const push = (m: Anthropic.MessageParam) => {
        const last = out[out.length - 1];
        if (last && last.role === m.role && Array.isArray(last.content) && Array.isArray(m.content)) {
            (last.content as Anthropic.ContentBlockParam[]).push(...(m.content as Anthropic.ContentBlockParam[]));
            return;
        }
        out.push(m);
    };
    for (const m of messages) {
        if (m.role === "system") {
            system.push(...textParts(m.content));
        } else if (m.role === "user") {
            push({ role: "user", content: textParts(m.content) });
        } else if (m.role === "assistant") {
            // Lượt assistant của CHÍNH vòng tool này: gửi lại nguyên content gốc (gồm thinking block +
            // chữ ký) — API bắt buộc khi thinking bật; dựng lại từ tool_calls sẽ mất thinking.
            const native = (m as unknown as Record<string, unknown>)[PROVIDER_CONTENT_KEY];
            if (Array.isArray(native) && native.length) {
                push({ role: "assistant", content: native as Anthropic.ContentBlockParam[] });
                continue;
            }
            const blocks: Anthropic.ContentBlockParam[] = [...textParts(m.content)];
            for (const tc of m.tool_calls ?? []) {
                if (tc.type !== "function") continue;
                let input: unknown;
                try {
                    input = JSON.parse(tc.function.arguments || "{}");
                } catch {
                    input = {};
                }
                blocks.push({ type: "tool_use", id: tc.id, name: tc.function.name, input });
            }
            if (blocks.length) push({ role: "assistant", content: blocks });
        } else if (m.role === "tool") {
            push({
                role: "user",
                content: [{ type: "tool_result", tool_use_id: m.tool_call_id, content: typeof m.content === "string" ? m.content : JSON.stringify(m.content) }],
            });
        }
    }
    return { system, messages: out };
}

export function convertTools(tools: LlmTool[] | undefined): Anthropic.Tool[] | undefined {
    if (!tools?.length) return undefined;
    return tools
        .filter((t) => t.type === "function")
        .map((t) => ({
            name: t.function.name,
            description: t.function.description ?? "",
            input_schema: (t.function.parameters ?? { type: "object", properties: {} }) as Anthropic.Tool["input_schema"],
        }));
}

/** Haiku 4.5 (và cũ hơn) dùng budget_tokens; 4.6+/5 dùng adaptive. */
const LEGACY_THINKING = /haiku-4-5|sonnet-4-5|opus-4-5|opus-4-1|sonnet-4(?!-6)|opus-4(?!-[678])/;
/**
 * Model còn nhận sampling params (temperature/top_p): Haiku 4.5, họ 4.5 và 4.6. Opus 4.7+/Opus 5/Sonnet 5/
 * Fable 5 TRẢ 400 nếu gửi temperature (kể cả khi thinking tắt) — CLAUDE.md nói "đổi model bằng env", nên
 * phải gate ở đây, không để CHAT_MODEL=claude-sonnet-5 vỡ ngay lượt đầu (review 2026-09-16).
 */
const ACCEPTS_TEMPERATURE = /haiku-4-5|sonnet-4-5|opus-4-5|opus-4-1|sonnet-4-6|opus-4-6|sonnet-4(?!-[6-9])|opus-4(?!-[6-9])|claude-3/;

function thinkingParam(model: string, p: StreamParams): Anthropic.MessageCreateParams["thinking"] | undefined {
    if (!p.thinking) return undefined;
    if (LEGACY_THINKING.test(model)) return { type: "enabled", budget_tokens: Math.max(1024, p.thinkingBudget ?? 2000) };
    return { type: "adaptive" };
}

/**
 * Model tự BẬT thinking khi không truyền `thinking`: Sonnet 5, Opus 5, Opus 5.5 (không tắt được),
 * Fable/Mythos (luôn bật). Thinking ăn vào max_tokens → chat 600 token có thể hết trước khi ra chữ.
 */
const DEFAULT_THINKING_ON = /sonnet-5|opus-5|fable|mythos/;
/** Chỗ cho thinking + câu trả lời. Không tốn thêm tiền: chỉ tính token thật sự sinh ra. */
const THINKING_HEADROOM = 8000;

/** max_tokens theo model — tách ra để test không cần gọi API (review 2026-09-25 P1-10). */
export function maxTokensFor(model: string, p: StreamParams): number {
    const base = p.maxTokens ?? config.chat.maxTokens;
    const thinking = thinkingParam(model, p);
    // enabled: Anthropic bắt buộc max_tokens > budget_tokens.
    if (thinking?.type === "enabled") return Math.max(base, thinking.budget_tokens + 512);
    if (thinking || DEFAULT_THINKING_ON.test(model)) return Math.max(base, THINKING_HEADROOM);
    return base;
}

/** Phần thinking/temperature của request theo model — tách ra để test không cần gọi API. */
export function generationParams(model: string, p: StreamParams): Pick<Anthropic.MessageCreateParams, "thinking" | "temperature"> {
    const thinking = thinkingParam(model, p);
    // temperature không dùng cùng thinking (API từ chối) và chỉ model cũ (≤4.6) còn nhận → set khi
    // thinking tắt VÀ model chấp nhận. Lưu ý Opus 5 bỏ trống `thinking` = adaptive BẬT mặc định.
    if (thinking) return { thinking };
    return ACCEPTS_TEMPERATURE.test(model) ? { temperature: p.temperature ?? config.chat.temperature } : {};
}

export async function anthropicStream(model: string, p: StreamParams): Promise<StreamResult> {
    const t0 = Date.now();
    let ttft: number | null = null;
    const { system, messages } = convertMessages(p.messages);
    const tools = convertTools(p.tools);
    const maxTokens = maxTokensFor(model, p);

    const stream = anthropic().messages.stream(
        {
            model,
            max_tokens: maxTokens,
            ...(system.length ? { system } : {}),
            messages,
            ...(tools ? { tools, tool_choice: p.toolChoice === "none" ? { type: "none" } : { type: "auto" } } : {}),
            ...generationParams(model, p),
        },
        { signal: p.signal },
    );
    stream.on("text", (delta) => {
        if (ttft === null) ttft = Date.now() - t0;
        p.onToken?.(delta);
    });
    const msg = await stream.finalMessage();

    const content = msg.content.filter((b): b is Anthropic.TextBlock => b.type === "text").map((b) => b.text).join("");
    const toolCalls: ToolCallOut[] = msg.content
        .filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use")
        .map((b) => ({ id: b.id, name: b.name, arguments: JSON.stringify(b.input ?? {}) }));
    const u = msg.usage;
    const cached = u.cache_read_input_tokens ?? 0;
    const usage = {
        promptTokens: u.input_tokens + cached + (u.cache_creation_input_tokens ?? 0),
        cachedTokens: cached,
        completionTokens: u.output_tokens,
    };
    return {
        content,
        toolCalls,
        usage,
        costUsd: costUsd(usage),
        latencyMs: Date.now() - t0,
        ttftMs: ttft,
        model,
        finishReason: msg.stop_reason,
        // Chỉ cần khi có vòng tool tiếp theo (consultant gắn vào message assistant).
        ...(toolCalls.length ? { providerContent: msg.content as unknown[] } : {}),
    };
}

import type { StreamParams, StreamResult } from "./gateway.js";
import { META_SENTINEL } from "../chat/meta.js";

/**
 * Mock LLM (LLM_MODE=mock) — kịch bản cố định, không tốn tiền.
 * Dùng cho contract test + FE dev không có API key. Stream từng "token" có delay nhỏ
 * để test chat.stop giữa chừng hoạt động thật.
 */
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function lastUserText(p: StreamParams): string {
    for (let i = p.messages.length - 1; i >= 0; i--) {
        const m = p.messages[i];
        if (m && m.role === "user") {
            const c = m.content;
            if (typeof c === "string") return c;
            if (Array.isArray(c)) return c.map((x) => ("text" in x ? x.text : "")).join("");
        }
    }
    return "";
}

export async function mockStream(p: StreamParams): Promise<StreamResult> {
    const t0 = Date.now();
    const user = lastUserText(p);
    // Lấy dòng cuối (message thật) — bỏ tag <state .../> ở đầu.
    const q = user.split("\n").pop()?.trim() ?? "";

    let visible: string;
    let meta: Record<string, unknown>;
    if (p.purpose === "evaluation") {
        visible = JSON.stringify({
            comment: "{{child}} tiến bộ rõ rệt trong kỳ này. (mock)",
            strengths: ["Tập trung tốt"],
            improvements: ["Làm việc nhóm"],
            next_steps: ["Đăng ký khoá tiếp theo"],
        });
        meta = {};
    } else {
        visible = `Dạ, em đã nhận câu hỏi: "${q}". Đây là câu trả lời **mock** (LLM_MODE=mock). Anh/chị muốn em tư vấn thêm về lớp nào ạ?`;
        meta = {
            lead_state: {},
            suggest: ["Học phí bao nhiêu?", "Lịch học thế nào?", "Có học thử không?"],
            answered: true,
            source: "none",
        };
    }

    const full = p.purpose === "evaluation" ? visible : `${visible}\n${META_SENTINEL}\n${JSON.stringify(meta)}`;
    // Token ~4 ký tự để mô phỏng stream thật.
    const tokens = full.match(/.{1,4}/gs) ?? [];
    let content = "";
    let ttft: number | null = null;
    for (const tk of tokens) {
        if (p.signal?.aborted) break;
        await sleep(8);
        if (ttft === null) ttft = Date.now() - t0;
        content += tk;
        p.onToken?.(tk);
    }
    const usage = { promptTokens: 1200, cachedTokens: 1000, completionTokens: tokens.length };
    return {
        content,
        toolCalls: [],
        usage,
        costUsd: 0,
        latencyMs: Date.now() - t0,
        ttftMs: ttft,
        model: "mock",
        finishReason: p.signal?.aborted ? "abort" : "stop",
    };
}

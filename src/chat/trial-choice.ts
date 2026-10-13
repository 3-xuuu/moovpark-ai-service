import { logger } from "../logger.js";
import { streamChat } from "../llm/gateway.js";
import type { Usage } from "../llm/cost.js";
import { TRIAL_CHOICE_PROMPT } from "../prompt/builder.js";

/**
 * trial-choice — khách đã CHỌN buổi học thử nào chưa (docs/VONG_DOI_HOC_VIEN_PLAN.md L3).
 *
 * Model chính (Qwen Flash) hay viết "em sẽ đặt chỗ" mà không gọi book_trial, nên việc chọn buổi tách thành một call phụ rẻ
 * (JSON mode, thinking OFF, ~60 token out) chạy TRƯỚC lượt chính. Có schedule_id → server tự đặt chỗ và báo kết quả thật cho
 * model xác nhận; không → model chỉ giới thiệu buổi / hỏi liên hệ như thường. Sai thì rẻ: câu xác nhận có lớp / ngày / giờ do
 * BE trả, khách thấy ngay và nhân viên huỷ được; không bao giờ đặt buổi ngoài danh sách đang mở.
 */

/** Một buổi học thử như model nhìn thấy (đúng shape tool get_trial_slots trả). */
export interface TrialSlotView {
    schedule_id: number;
    class: string;
    course?: string | null;
    branch?: string | null;
    date: string;
    time: string;
    seats_left?: number | null;
}

export interface TrialPick {
    /** null = chưa chọn rõ một buổi (hoặc call phụ lỗi). */
    scheduleId: number | null;
    childAge: number | null;
    usage: Usage;
    costUsd: number;
}

const ZERO: Usage = { promptTokens: 0, cachedTokens: 0, completionTokens: 0 };
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** Đọc `items` từ khối `<data type="trial_slots">` mà tool get_trial_slots trả; sai dạng → rỗng. */
export function parseTrialSlots(content: string): TrialSlotView[] {
    const raw = /<data type="trial_slots">([\s\S]*)<\/data>/.exec(content)?.[1];
    if (!raw) return [];
    try {
        const items = (JSON.parse(raw) as { items?: unknown }).items;
        if (!Array.isArray(items)) return [];
        return items.filter(
            (i): i is TrialSlotView => !!i && typeof i === "object" && Number.isInteger((i as TrialSlotView).schedule_id) && typeof (i as TrialSlotView).date === "string",
        );
    } catch {
        return [];
    }
}

/** Lấy JSON từ câu trả lời của model (chịu được rào ```json). */
function parseJson(content: string): Record<string, unknown> | null {
    const m = /\{[\s\S]*\}/.exec(content);
    if (!m) return null;
    try {
        const v = JSON.parse(m[0]);
        return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
    } catch {
        return null;
    }
}

export async function pickTrialSession(p: {
    slots: TrialSlotView[];
    history: { role: "user" | "assistant"; content: string }[];
    userMasked: string;
    signal: AbortSignal;
}): Promise<TrialPick> {
    const open = p.slots.map((s) => ({
        schedule_id: s.schedule_id,
        class: s.class,
        weekday: WEEKDAYS[new Date(`${s.date}T00:00:00Z`).getUTCDay()] ?? "",
        date: s.date,
        time: s.time,
    }));
    const recent = p.history
        .slice(-6)
        .map((m) => `${m.role}: ${m.content.slice(0, 500)}`)
        .join("\n");
    try {
        const r = await streamChat({
            purpose: "trial-choice",
            messages: [
                { role: "system", content: TRIAL_CHOICE_PROMPT },
                {
                    role: "user",
                    content: `<data type="open_sessions">${JSON.stringify(open)}</data>\n<data type="conversation">\n${recent}\n</data>\n<data type="latest_parent_message">${p.userMasked.slice(0, 600)}</data>`,
                },
            ],
            jsonMode: true,
            thinking: false,
            temperature: 0,
            maxTokens: 80,
            signal: p.signal,
        });
        const out = parseJson(r.content);
        const id = Number(out?.schedule_id);
        const age = Number(out?.child_age);
        // Chỉ nhận schedule_id nằm trong danh sách đang mở: model bịa / chép sai số thì coi như chưa chọn.
        const valid = Number.isInteger(id) && p.slots.some((s) => s.schedule_id === id);
        return {
            scheduleId: valid ? id : null,
            childAge: Number.isInteger(age) && age >= 0 && age <= 30 ? age : null,
            usage: r.usage,
            costUsd: r.costUsd,
        };
    } catch (e) {
        logger.warn({ err: (e as Error).message }, "trial choice extract failed");
        return { scheduleId: null, childAge: null, usage: ZERO, costUsd: 0 };
    }
}

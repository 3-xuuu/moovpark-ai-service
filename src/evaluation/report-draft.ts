import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { streamChat } from "../llm/gateway.js";
import { EVALUATION_PROMPT } from "../prompt/builder.js";
import { logger } from "../logger.js";

/**
 * evaluation — nháp nhận xét báo cáo tiến độ (plan §7). BE gọi server-to-server.
 * BE đã tính section_scores; AI KHÔNG sinh số, chỉ văn. Tên trẻ = literal {{child}} (BE thay sau).
 * Qwen thinking ON + JSON mode; validate TypeBox, fail → retry 1 lần kèm lỗi.
 */

export const DraftRequest = Type.Object({
    /**
     * Ví credit (root tenant). OPTIONAL vì BE cũ chưa gửi — bắt buộc sẽ làm mọi
     * nháp báo cáo 400 ngay khi ai-service deploy trước BE. Thiếu → chạy nhưng
     * KHÔNG tính tiền được, và ghi warn để thấy cửa sổ đó đang mở.
     */
    root_id: Type.Optional(Type.Number()),
    /** Node thật sự phát sinh (chi nhánh). Mặc định = root_id. */
    partner_id: Type.Optional(Type.Number()),
    lang: Type.String({ minLength: 2, maxLength: 5 }),
    period_type: Type.Optional(Type.Union([Type.Literal("TERM"), Type.Literal("SESSION")])),
    session_date: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    student: Type.Object({
        placeholder: Type.Optional(Type.String()),
        age: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
        gender: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }),
    course: Type.Object({
        title: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        level: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        term: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    }),
    criteria: Type.Array(
        Type.Object({
            section: Type.Union([Type.String(), Type.Null()]),
            label: Type.String(),
            type: Type.String(),
            value: Type.Union([Type.String(), Type.Null()]),
            max: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
        }),
    ),
    section_scores: Type.Array(Type.Object({ section: Type.String(), score: Type.Number() })),
    /**
     * Điểm section CỦA REPORT TRƯỚC ĐÓ (BE tính, cùng công thức section_scores) — cho phép so
     * sánh tiến bộ ĐÚNG SỐ (rồi viết lại bằng lời, không nêu số — rule 3) thay vì chỉ dựa vào
     * previous_report_summary (văn tự do, không có con số để đối chiếu). Ghép theo tên section
     * TRÙNG với section_scores; section không khớp = không có dữ liệu so sánh, bỏ qua.
     */
    section_scores_previous: Type.Optional(Type.Array(Type.Object({ section: Type.String(), score: Type.Number() }))),
    attendance: Type.Optional(
        Type.Union(
            [
                Type.Object({
                    present: Type.Number(),
                    /** Vắng KHÔNG PHÉP (không tính nghỉ có phép — xem `excused`). */
                    absent: Type.Number(),
                    late: Type.Number(),
                    total: Type.Number(),
                    /** Nghỉ CÓ PHÉP (LEAVE_APPROVED/LEAVE_REQUESTED) — không được coi là dấu hiệu tiêu cực. Optional: BE cũ chưa gửi. */
                    excused: Type.Optional(Type.Number()),
                }),
                Type.Null(),
            ],
        ),
    ),
    moovpass: Type.Optional(Type.Union([Type.Object({ scans: Type.Number(), period_days: Type.Number() }), Type.Null()])),
    /**
     * Bài tập về nhà trong kỳ này (BE gom từ Assignment + AssignmentSubmission) — dấu hiệu THÁI ĐỘ
     * học tập thật, không phải suy diễn. Rỗng/undefined = lớp không giao bài tập hoặc BE cũ chưa gửi.
     */
    homework: Type.Optional(
        Type.Union(
            [
                Type.Object({
                    assigned: Type.Number(),
                    submitted: Type.Number(),
                    late: Type.Number(),
                    /** Tối đa vài bài gần nhất kèm điểm/feedback GV — không phải toàn bộ lịch sử. */
                    items: Type.Array(
                        Type.Object({
                            title: Type.String(),
                            submitted: Type.Boolean(),
                            late: Type.Boolean(),
                            grade: Type.Union([Type.String(), Type.Null()]),
                            feedback: Type.Union([Type.String(), Type.Null()]),
                        }),
                    ),
                }),
                Type.Null(),
            ],
        ),
    ),
    /** Tên bài học/chủ đề lớp đã học trong kỳ này — để next_steps gợi ý cụ thể thay vì chung chung. */
    lessons_covered: Type.Optional(Type.Array(Type.String())),
    /**
     * Ghi chú 1 dòng của GV mỗi buổi điểm danh trong kỳ (tối đa 20 dòng gần nhất, theo thứ tự
     * thời gian) — nguồn quan sát THẬT duy nhất giữa 2 kỳ báo cáo, khác `teacher_notes` (1 câu
     * GV gõ 1 lần lúc tạo report). Dùng để bám sát thay đổi/thói quen thật, không suy diễn.
     */
    session_notes: Type.Optional(Type.Array(Type.String())),
    teacher_notes: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    previous_report_summary: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});
export type DraftRequestT = Static<typeof DraftRequest>;

export const DraftResponse = Type.Object({
    comment: Type.String({ minLength: 20 }),
    strengths: Type.Array(Type.String()),
    improvements: Type.Array(Type.String()),
    next_steps: Type.Array(Type.String()),
});
export type DraftResponseT = Static<typeof DraftResponse>;

const VI_DIACRITICS = /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ]/i;
const SCORE_LIKE = /\d+(?:[.,]\d+)?\s?%|\b\d+(?:[.,]\d+)?\s*\/\s*(?:5|10|100)\b|\b(?:score|điểm|points?)\s*[:=]?\s*\d/i;
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/**
 * Semantic validator (audit 2026-09-15 P1-8): TypeBox chỉ kiểm shape. Trả lý do (đưa lại model ở lần
 * retry) hoặc null nếu đạt. Ngưỡng nới hơn prompt (120–180 từ) để không đốt retry vì lệch nhỏ.
 */
export function validateDraft(d: DraftResponseT, lang: string): string | null {
    const issues: string[] = [];
    if (!d.comment.includes("{{child}}")) issues.push("comment must use the literal placeholder {{child}} for the child's name");
    const cjk = ["zh", "ja", "th"].includes(lang);
    const len = cjk ? d.comment.length : words(d.comment);
    const [lo, hi] = cjk ? [100, 700] : [80, 260];
    if (len < lo || len > hi) issues.push(`comment length ${len} ${cjk ? "chars" : "words"} outside ${lo}–${hi}`);
    for (const [k, arr] of [["strengths", d.strengths], ["improvements", d.improvements], ["next_steps", d.next_steps]] as const) {
        if (arr.length < 1 || arr.length > 6) issues.push(`${k} must have 1–6 items`);
        if (arr.some((x) => !x.trim() || words(x) > 40)) issues.push(`${k} items must be non-empty and ≤ 40 words`);
    }
    const all = [d.comment, ...d.strengths, ...d.improvements, ...d.next_steps].join("\n");
    if (SCORE_LIKE.test(all)) issues.push("do not quote scores, percentages or x/10 numbers");
    // Đếm ký tự có dấu thay vì test 1 lần: báo cáo tiếng Anh nhắc tên lớp "Lớp Mầm" không bị đánh sai.
    const viChars = (all.match(new RegExp(VI_DIACRITICS.source, "gi")) ?? []).length;
    if (lang === "vi" && viChars < 5) issues.push("must be written in Vietnamese");
    if (lang === "en" && viChars > 10) issues.push("must be written in English");
    return issues.length ? issues.join("; ") : null;
}

function extractJson(s: string): unknown {
    const t = s.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const a = t.indexOf("{");
    const b = t.lastIndexOf("}");
    if (a < 0 || b <= a) throw new Error("no JSON object in model output");
    return JSON.parse(t.slice(a, b + 1));
}

export async function generateReportDraft(input: DraftRequestT, signal?: AbortSignal): Promise<DraftResponseT & { usage: { promptTokens: number; completionTokens: number }; model: string }> {
    const userMsg = `<data type="report_input">${JSON.stringify(input)}</data>\nWrite the report now in language "${input.lang}".`;
    const messages = [
        { role: "system" as const, content: EVALUATION_PROMPT },
        { role: "user" as const, content: userMsg },
    ];
    let lastErr = "";
    const usage = { promptTokens: 0, completionTokens: 0 };
    for (let attempt = 1; attempt <= 2; attempt++) {
        const r = await streamChat({
            purpose: "evaluation",
            messages: attempt === 1 ? messages : [...messages, { role: "user" as const, content: `Your previous output was invalid: ${lastErr}. Return ONLY the JSON object.` }],
            thinking: true,
            thinkingBudget: 2000,
            temperature: 0.5,
            maxTokens: 1500,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += r.usage.promptTokens;
        usage.completionTokens += r.usage.completionTokens;
        try {
            const obj = extractJson(r.content);
            if (!Value.Check(DraftResponse, obj)) {
                lastErr = [...Value.Errors(DraftResponse, obj)].slice(0, 3).map((e) => `${e.path} ${e.message}`).join("; ");
                throw new Error(lastErr);
            }
            const semantic = validateDraft(obj, input.lang);
            if (semantic) throw new Error(semantic);
            // usage = tổng cả lần retry (trước chỉ tính lần cuối — audit P1-7).
            return { ...obj, usage, model: r.model };
        } catch (e) {
            lastErr = (e as Error).message;
            logger.warn({ attempt, err: lastErr }, "report draft invalid");
        }
    }
    throw new Error(`report draft failed: ${lastErr}`);
}

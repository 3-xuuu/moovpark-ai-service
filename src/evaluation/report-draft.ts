import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { streamChat } from "../llm/gateway.js";
import { EVALUATION_PROMPT } from "../prompt/builder.js";
import { logger } from "../logger.js";
import { maskPii } from "../chat/pii.js";

/**
 * evaluation — nháp nhận xét báo cáo tiến độ (plan §7). BE gọi server-to-server.
 * BE đã tính section_scores; AI KHÔNG sinh số, chỉ văn. Tên trẻ = literal {{child}} (BE thay sau).
 * Qwen thinking ON + JSON mode; validate TypeBox, fail → retry 1 lần kèm lỗi.
 */

export const DraftRequest = Type.Object({
    /** Ví credit (root tenant). Bắt buộc để không có lượt AI miễn phí ngoài ý muốn. */
    root_id: Type.Integer({ minimum: 1 }),
    /** Node thật sự phát sinh (chi nhánh). */
    partner_id: Type.Integer({ minimum: 1 }),
    lang: Type.String({ minLength: 2, maxLength: 5 }),
    period_type: Type.Optional(Type.Union([Type.Literal("TERM"), Type.Literal("SESSION")])),
    session_date: Type.Optional(Type.Union([Type.String({ maxLength: 32 }), Type.Null()])),
    student: Type.Object({
        placeholder: Type.Optional(Type.String({ maxLength: 32 })),
        age: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
        gender: Type.Optional(Type.Union([Type.String({ maxLength: 32 }), Type.Null()])),
    }, { additionalProperties: false }),
    course: Type.Object({
        title: Type.Optional(Type.Union([Type.String({ maxLength: 300 }), Type.Null()])),
        level: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
        term: Type.Optional(Type.Union([Type.String({ maxLength: 120 }), Type.Null()])),
    }, { additionalProperties: false }),
    criteria: Type.Array(
        Type.Object({
            section: Type.Union([Type.String({ maxLength: 120 }), Type.Null()]),
            label: Type.String({ maxLength: 300 }),
            type: Type.String({ maxLength: 32 }),
            value: Type.Union([Type.String({ maxLength: 2000 }), Type.Null()]),
            max: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
        }, { additionalProperties: false }),
        { maxItems: 200 },
    ),
    section_scores: Type.Array(Type.Object({ section: Type.String({ maxLength: 120 }), score: Type.Number() }, { additionalProperties: false }), { maxItems: 100 }),
    /**
     * Điểm section CỦA REPORT TRƯỚC ĐÓ (BE tính, cùng công thức section_scores) — cho phép so
     * sánh tiến bộ ĐÚNG SỐ (rồi viết lại bằng lời, không nêu số — rule 3) thay vì chỉ dựa vào
     * previous_report_summary (văn tự do, không có con số để đối chiếu). Ghép theo tên section
     * TRÙNG với section_scores; section không khớp = không có dữ liệu so sánh, bỏ qua.
     */
    section_scores_previous: Type.Optional(Type.Array(Type.Object({ section: Type.String({ maxLength: 120 }), score: Type.Number() }, { additionalProperties: false }), { maxItems: 100 })),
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
                            title: Type.String({ maxLength: 300 }),
                            submitted: Type.Boolean(),
                            late: Type.Boolean(),
                            grade: Type.Union([Type.String({ maxLength: 120 }), Type.Null()]),
                            feedback: Type.Union([Type.String({ maxLength: 2000 }), Type.Null()]),
                        }, { additionalProperties: false }),
                        { maxItems: 20 },
                    ),
                }),
                Type.Null(),
            ],
        ),
    ),
    /** Tên bài học/chủ đề lớp đã học trong kỳ này — để next_steps gợi ý cụ thể thay vì chung chung. */
    lessons_covered: Type.Optional(Type.Array(Type.String({ maxLength: 300 }), { maxItems: 100 })),
    /**
     * Ghi chú 1 dòng của GV mỗi buổi điểm danh trong kỳ (tối đa 20 dòng gần nhất, theo thứ tự
     * thời gian) — nguồn quan sát THẬT duy nhất giữa 2 kỳ báo cáo, khác `teacher_notes` (1 câu
     * GV gõ 1 lần lúc tạo report). Dùng để bám sát thay đổi/thói quen thật, không suy diễn.
     */
    session_notes: Type.Optional(Type.Array(Type.String({ maxLength: 2000 }), { maxItems: 30 })),
    teacher_notes: Type.Optional(Type.Union([Type.String({ maxLength: 5000 }), Type.Null()])),
    previous_report_summary: Type.Optional(Type.Union([Type.String({ maxLength: 5000 }), Type.Null()])),
}, { additionalProperties: false });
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
// "đi học đầy đủ 100%" / "100% attendance": là cách nói "chuyên cần tuyệt đối" (rule 5 cho phép nhắc),
// không phải lộ điểm số. Chỉ bỏ qua khi data điểm danh THẬT SỰ tuyệt đối — nếu không vẫn bị chặn như số bịa.
const ATTENDANCE_WORDS = "đi học|chuyên cần|điểm danh|có mặt|lên lớp|attendance|attended|attending|出勤|出席|การเข้าเรียน|kehadiran";
const PERFECT_ATTENDANCE_PCT = new RegExp(
    String.raw`(?:${ATTENDANCE_WORDS})[^.!?。\n]{0,25}?100\s?%|100\s?%[^.!?。\n]{0,15}?(?:${ATTENDANCE_WORDS})`,
    "giu",
);
type Attendance = DraftRequestT["attendance"];
const isPerfectAttendance = (a: Attendance) => !!a && a.total > 0 && a.absent === 0 && a.late === 0;
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/**
 * Semantic validator (audit 2026-09-15 P1-8): TypeBox chỉ kiểm shape. Trả lý do (đưa lại model ở lần
 * retry) hoặc null nếu đạt. Ngưỡng nới hơn prompt (120–180 từ) để không đốt retry vì lệch nhỏ.
 */
export function validateDraft(d: DraftResponseT, lang: string, attendance?: Attendance): string | null {
    const issues: string[] = [];
    if (!d.comment.includes("{{child}}")) issues.push("comment must use the literal placeholder {{child}} for the child's name");
    const cjk = ["zh", "ja", "th"].includes(lang);
    const len = cjk ? d.comment.length : words(d.comment);
    const [lo, hi] = cjk ? [120, 600] : [120, 180];
    if (len < lo || len > hi) issues.push(`comment length ${len} ${cjk ? "chars" : "words"} outside ${lo}–${hi}`);
    for (const [k, arr] of [["strengths", d.strengths], ["improvements", d.improvements], ["next_steps", d.next_steps]] as const) {
        if (arr.length < 1 || arr.length > 6) issues.push(`${k} must have 1–6 items`);
        if (arr.some((x) => !x.trim() || words(x) > 20)) issues.push(`${k} items must be non-empty and ≤ 20 words`);
    }
    const all = [d.comment, ...d.strengths, ...d.improvements, ...d.next_steps].join("\n");
    const scored = isPerfectAttendance(attendance) ? all.replace(PERFECT_ATTENDANCE_PCT, "") : all;
    if (SCORE_LIKE.test(scored)) issues.push("do not quote scores, percentages or x/10 numbers");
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

/**
 * Văn bản tự do GV gõ (ghi chú buổi, ghi chú lúc tạo báo cáo, feedback bài tập, tiêu chí TEXT, comment
 * kỳ trước) có thể chứa SĐT/email PH → che trước khi tới LLM, giống bất biến PII của chat (plan §5.4).
 * Tên thật do BE che (ReportAiDraftSupport.NameMasker — chỉ BE biết tên bé + bạn cùng lớp).
 * Review AI 2026-09-25 P2-10.
 */
function scrubText(s: string): string;
function scrubText(s: string | null | undefined): string | null | undefined;
function scrubText(s: string | null | undefined) {
    if (!s) return s;
    return maskPii(s).masked.replace(/<(PHONE|EMAIL)_\d+>/g, (_m, k: string) => (k === "PHONE" ? "[phone]" : "[email]"));
}
export function scrubReportInput(input: DraftRequestT): DraftRequestT {
    return {
        ...input,
        criteria: input.criteria.map((c) => ({ ...c, value: scrubText(c.value) ?? null })),
        ...(input.homework ? { homework: { ...input.homework, items: input.homework.items.map((h) => ({ ...h, feedback: scrubText(h.feedback) ?? null })) } } : {}),
        ...(input.session_notes ? { session_notes: input.session_notes.map((n) => scrubText(n)) } : {}),
        ...(input.teacher_notes !== undefined ? { teacher_notes: scrubText(input.teacher_notes) } : {}),
        ...(input.previous_report_summary !== undefined ? { previous_report_summary: scrubText(input.previous_report_summary) } : {}),
    };
}

export async function generateReportDraft(input: DraftRequestT, signal?: AbortSignal): Promise<DraftResponseT & { usage: { promptTokens: number; completionTokens: number }; model: string }> {
    // Escape < > (JSON vẫn hợp lệ): ghi chú GV chứa "</data>" không đóng được khối dữ liệu (prompt injection).
    const payload = JSON.stringify(scrubReportInput(input)).replace(/</g, "\\u003c").replace(/>/g, "\\u003e");
    const userMsg = `<data type="report_input">${payload}</data>\nWrite the report now in language "${input.lang}".`;
    const messages = [
        { role: "system" as const, content: EVALUATION_PROMPT },
        { role: "user" as const, content: userMsg },
    ];
    let lastErr = "";
    const usage = { promptTokens: 0, completionTokens: 0 };
    for (let attempt = 1; attempt <= 2; attempt++) {
        // Quá hạn / BE đã bỏ đi giữa 2 lần thử → dừng, không đốt thêm 1 call (http/evaluation.ts).
        if (signal?.aborted) throw new Error(`report draft aborted${lastErr ? ` after: ${lastErr}` : ""}`);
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
            const semantic = validateDraft(obj, input.lang, input.attendance);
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

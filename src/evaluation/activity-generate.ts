import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { maskPii } from "../chat/pii.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { ACTIVITY_GENERATE_PROMPT } from "../prompt/builder.js";
import { AiActionError } from "../billing/charged.js";
import { logger } from "../logger.js";

/**
 * activity-generate — sinh 1 Activity cho Moov App Studio theo hợp đồng dữ liệu V1
 * (moov-app-ai-input-output.pdf, 18/11/2026). BE moov-app lưu `activity` thẳng vào
 * POST /api/admin/courses/{courseId}/lessons/{lessonId}/activities.
 *
 * Model chỉ viết nội dung. type/points/section/ID do server gán theo input: BE dựa vào các trường này
 * để lưu và chấm bài, không được tin model. `content` dựng lại từ đúng các trường hợp đồng cho phép
 * (moov-app từ chối trường lạ trong content).
 *
 * Đợt 1: 5 loại chỉ có chữ, kiểm tra tự động được. CONTENT/NUMERIC/DIALOGUE/WRITING → 400.
 */

const Nullable = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));

/** Trần source.text (hợp đồng V1). API đọc file cắt chữ theo đúng số này để BE gửi thẳng sang sinh bài được. */
export const SOURCE_MAX_CHARS = 100_000;

export const ActivityGenerateRequest = Type.Object(
    {
        // Tạm ẩn (BE moov-app chốt 2026-11-25): đang miễn phí nên nhận nhưng chưa dùng. Khi thu phí: bắt buộc lại và bọc
        // route bằng runCharged như bản trừ credit cũ (commit 490256e).
        root_id: Type.Optional(Type.Integer({ minimum: 1 })),
        partner_id: Type.Optional(Type.Integer({ minimum: 1 })),
        requested_type: Type.Union([
            Type.Literal("MCQ"), Type.Literal("FILL_BLANK"), Type.Literal("MATCH"), Type.Literal("ORDER"), Type.Literal("FLASHCARD"),
            Type.Literal("CONTENT"), Type.Literal("NUMERIC"), Type.Literal("DIALOGUE"), Type.Literal("WRITING"),
        ]),
        lesson_kind: Type.Union([Type.Literal("STANDARD"), Type.Literal("EXAM")]),
        subject: Nullable(Type.String({ maxLength: 60 })),
        level: Nullable(Type.String({ maxLength: 40 })),
        learner_age: Nullable(Type.Integer({ minimum: 2, maximum: 99 })),
        instruction_language: Type.String({ minLength: 2, maxLength: 10 }),
        content_language: Type.String({ minLength: 2, maxLength: 10 }),
        topic: Nullable(Type.String({ maxLength: 300 })),
        objective: Nullable(Type.String({ maxLength: 1000 })),
        source: Nullable(Type.Object({ kind: Type.Literal("TEXT"), text: Type.String({ maxLength: SOURCE_MAX_CHARS }) }, { additionalProperties: false })),
        instructions: Nullable(Type.String({ maxLength: 2000 })),
        points: Nullable(Type.Integer({ minimum: 0, maximum: 1000 })),
        section: Nullable(Type.String({ maxLength: 60 })),
        // Nhận để BE gửi đúng hợp đồng; đợt 1 (5 loại chỉ có chữ) chưa dùng, mọi mediaId trả về là null.
        available_media: Type.Optional(
            Type.Array(
                Type.Object(
                    { mediaId: Type.String({ maxLength: 64 }), kind: Type.String({ maxLength: 20 }), description: Nullable(Type.String({ maxLength: 300 })) },
                    { additionalProperties: false },
                ),
                { maxItems: 100 },
            ),
        ),
    },
    { additionalProperties: false },
);
export type ActivityGenerateRequestT = Static<typeof ActivityGenerateRequest>;

export const SUPPORTED_TYPES = ["MCQ", "FILL_BLANK", "MATCH", "ORDER", "FLASHCARD"] as const;
type SupportedType = (typeof SUPPORTED_TYPES)[number];

export interface ApiError {
    code: string;
    message: string;
}

/** Message trong hợp đồng (trang 10). */
export const GENERATION_INVALID: ApiError = {
    code: "ACTIVITY_GENERATION_INVALID",
    message: "Không tạo được bài tập hợp lệ. Vui lòng bổ sung nội dung nguồn hoặc thử lại.",
};

/** Luật input không diễn được bằng schema. Chặn trước khi gọi LLM để khỏi tốn tiền. */
export function validateActivityInput(input: ActivityGenerateRequestT): ApiError | null {
    if (!(SUPPORTED_TYPES as readonly string[]).includes(input.requested_type)) {
        return { code: "ACTIVITY_TYPE_NOT_SUPPORTED", message: `Chưa hỗ trợ loại ${input.requested_type}. Hiện có: ${SUPPORTED_TYPES.join(", ")}.` };
    }
    if (input.lesson_kind === "STANDARD" && input.section != null) {
        return { code: "INVALID_REQUEST", message: "section phải là null khi lesson_kind là STANDARD." };
    }
    if (![input.topic, input.instructions, input.source?.text].some((s) => s?.trim())) {
        return { code: "INVALID_REQUEST", message: "Cần ít nhất một trong topic, instructions hoặc source.text." };
    }
    return null;
}

/** Văn bản GV dán vào có thể chứa SĐT/email (bất biến PII, plan §5.4). Cùng cách che với report-draft. */
export function scrub(s: string | null | undefined): string | null {
    if (!s) return s ?? null;
    return maskPii(s).masked.replace(/<(PHONE|EMAIL)_\d+>/g, (_m, k: string) => (k === "PHONE" ? "[phone]" : "[email]"));
}

export function buildActivityMessages(input: ActivityGenerateRequestT): LlmMessage[] {
    const data = {
        requested_type: input.requested_type,
        lesson_kind: input.lesson_kind,
        subject: input.subject,
        level: input.level,
        learner_age: input.learner_age,
        instruction_language: input.instruction_language,
        content_language: input.content_language,
        topic: input.topic,
        objective: input.objective,
        instructions: scrub(input.instructions),
        source_text: scrub(input.source?.text),
    };
    return [
        { role: "system", content: ACTIVITY_GENERATE_PROMPT },
        {
            role: "user",
            content: `<data type="activity_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nWrite one ${input.requested_type} activity. Return only the JSON object.`,
        },
    ];
}

// ---- Kiểm tra output model, dựng content đúng hợp đồng (trang 4–6, 10) ----

const MASKED = /\[(phone|email)\]/i;

export function obj(v: unknown, field: string): Record<string, unknown> {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${field} must be an object`);
    return v as Record<string, unknown>;
}

export function str(v: unknown, field: string, max: number): string {
    if (typeof v !== "string" || !v.trim()) throw new Error(`${field} must be a non-empty string`);
    const s = v.trim();
    if (s.length > max) throw new Error(`${field} exceeds ${max} characters`);
    if (MASKED.test(s)) throw new Error(`${field} copies a removed contact placeholder`);
    return s;
}

function list(v: unknown, field: string, min: number, max: number): unknown[] {
    if (!Array.isArray(v) || v.length < min || v.length > max) throw new Error(`${field} must have ${min}-${max} entries`);
    return v;
}

/**
 * Mặc định không phân biệt hoa/thường ("Yellow"/"yellow" là cùng một lựa chọn với người học).
 * ORDER thì phân biệt: xếp câu "The cat … the sofa" cần cả "The" lẫn "the" (eval live 2026-11-23).
 */
export function unique(values: string[], field: string, caseSensitive = false): void {
    const key = (s: string) => (caseSensitive ? s : s.toLowerCase()).normalize("NFC").replace(/\s+/g, " ");
    if (new Set(values.map(key)).size !== values.length) throw new Error(`${field} must not repeat`);
}

function shuffle<T>(xs: T[], rng: () => number): T[] {
    const a = [...xs];
    for (let i = a.length - 1; i > 0; i--) {
        const j = Math.floor(rng() * (i + 1));
        [a[i], a[j]] = [a[j] as T, a[i] as T];
    }
    return a;
}

type Builder = (o: Record<string, unknown>, rng: () => number) => Record<string, unknown>;

const BUILDERS: Record<SupportedType, Builder> = {
    MCQ(o, rng) {
        const options = list(o.options, "options", 2, 8).map((x, i) => {
            const opt = obj(x, `options[${i}]`);
            return { text: str(opt.text, `options[${i}].text`, 300), correct: opt.correct === true };
        });
        unique(options.map((x) => x.text), "options text");
        const multiple = o.multiple === true;
        const correct = options.filter((x) => x.correct).length;
        if (multiple ? correct < 1 : correct !== 1) {
            throw new Error(multiple ? "multiple=true needs at least one correct option" : "multiple=false needs exactly one correct option");
        }
        return {
            prompt: [{ type: "TEXT", markdown: str(o.question, "question", 4000) }],
            // Model hay dồn đáp án đúng vào lựa chọn đầu; hợp đồng không nói app xáo MCQ → xáo trước khi đánh ID.
            options: shuffle(options, rng).map((x, i) => ({ id: "abcdefgh"[i], text: x.text, correct: x.correct })),
            multiple,
            explanation: str(o.explanation, "explanation", 1000),
        };
    },
    FILL_BLANK(o) {
        let text = str(o.text, "text", 1000);
        const blanks = list(o.blanks, "blanks", 1, 20).map((x, i) => {
            const b = obj(x, `blanks[${i}]`);
            const answers = list(b.answers, `blanks[${i}].answers`, 1, 10).map((a, j) => str(a, `blanks[${i}].answers[${j}]`, 100));
            return { answers, caseSensitive: b.caseSensitive === true };
        });
        const placeholders = () => [...text.matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
        // Lỗi live hay gặp của qwen3.7 (2/4 lần, kể cả khi thử lại kèm lý do): khai đủ blanks nhưng quên đặt {{k}},
        // viết thẳng đáp án vào câu. Đáp án xuất hiện ĐÚNG 1 lần → che chữ đó thành {{k}}: bài vẫn đúng mà khỏi gọi lại LLM.
        // Xuất hiện ≥2 lần thì không sửa (che 1 chỗ vẫn lộ đáp án chỗ khác) → để luồng thử lại / 422 xử lý.
        blanks.forEach((b, i) => {
            if (placeholders().includes(i + 1)) return;
            for (const answer of b.answers) {
                const escaped = answer.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                const re = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, b.caseSensitive ? "gu" : "giu");
                if ((text.match(re) ?? []).length === 1) {
                    text = text.replace(re, `{{${i + 1}}}`);
                    return;
                }
            }
        });
        const used = placeholders();
        const expected = blanks.map((_, i) => i + 1);
        if (used.length !== expected.length || expected.some((n) => !used.includes(n))) {
            // Lỗi live hay gặp: khai 2 blanks nhưng chỉ đặt {{1}}, đáp án ô 2 viết thẳng vào text → nói rõ để model sửa đúng chỗ.
            throw new Error(
                `text has placeholders [${used.join(", ")}] but blanks has ${expected.length} entries; ` +
                    `put each of {{1}}..{{${expected.length}}} exactly once in text where its answer goes`,
            );
        }
        return { text, blanks, explanation: str(o.explanation, "explanation", 1000) };
    },
    MATCH(o) {
        const pairs = list(o.pairs, "pairs", 2, 10).map((x, i) => {
            const p = obj(x, `pairs[${i}]`);
            return { left: str(p.left, `pairs[${i}].left`, 300), right: str(p.right, `pairs[${i}].right`, 300) };
        });
        unique(pairs.map((p) => p.left), "pairs left");
        unique(pairs.map((p) => p.right), "pairs right");
        return {
            pairs: pairs.map((p, i) => ({ id: `p${i + 1}`, left: p.left, leftImageMediaId: null, right: p.right })),
            explanation: str(o.explanation, "explanation", 1000),
        };
    },
    ORDER(o) {
        // Chấp nhận cả ["The", …] lẫn [{text: "The"}, …]: model hay trả dạng thứ hai, lệch nhỏ không đáng một lượt thử lại.
        const items = list(o.items, "items", 2, 10).map((x, i) =>
            str(x && typeof x === "object" ? (x as { text?: unknown }).text : x, `items[${i}]`, 300),
        );
        unique(items, "items", true);
        return { items: items.map((text, i) => ({ id: `w${i + 1}`, text })), explanation: str(o.explanation, "explanation", 1000) };
    },
    FLASHCARD(o) {
        const cards = list(o.cards, "cards", 1, 60).map((x, i) => {
            const c = obj(x, `cards[${i}]`);
            return { front: str(c.front, `cards[${i}].front`, 300), back: str(c.back, `cards[${i}].back`, 300), imageMediaId: null, audioMediaId: null };
        });
        return { cards };
    },
};

export interface Activity {
    type: SupportedType;
    title: string;
    points: number | null;
    section: string | null;
    content: Record<string, unknown>;
}

/** Output model (đã parse) → Activity đúng hợp đồng. Sai luật → throw kèm lý do (gửi lại cho model ở lượt thử lại). */
export function toActivity(input: ActivityGenerateRequestT, raw: unknown, rng: () => number = Math.random): Activity {
    const type = input.requested_type as SupportedType;
    const o = obj(raw, "output");
    const content = BUILDERS[type](o, rng);
    // Seed platform_settings (trang 10). Không chặn cứng theo setting thật — BE vẫn kiểm khi lưu.
    if (JSON.stringify(content).length > 32_000) throw new Error("content exceeds 32000 characters");
    return {
        type,
        title: str(o.title, "title", 200),
        // FLASHCARD không chấm điểm: hợp đồng luôn lưu 0. null = BE dùng điểm mặc định của setting.
        points: type === "FLASHCARD" ? 0 : (input.points ?? null),
        section: input.section ?? null,
        content,
    };
}

export function parseJson(text: string): unknown {
    const t = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    return JSON.parse(t.slice(t.indexOf("{"), t.lastIndexOf("}") + 1));
}

/**
 * Gọi model, thử lại 1 lần kèm lý do nếu output sai luật; vẫn sai → 422 theo hợp đồng.
 * Lỗi gọi LLM (mạng, timeout, hết hạn) ném thẳng ra để runCharged trả 502 và không trừ credit.
 */
export async function generateActivity(input: ActivityGenerateRequestT, signal?: AbortSignal) {
    const messages = buildActivityMessages(input);
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        // Thử lại kèm chính output sai: model sửa đúng chỗ hỏng thay vì viết lại từ đầu rồi lặp lỗi cũ (eval live 2026-11-23).
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        const result = await streamChat({
            purpose: "activity-generate",
            messages: [...messages, ...retry],
            thinking: false,
            temperature: 0.4,
            maxTokens: 3000,
            jsonMode: true,
            signal,
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            return { activity: toActivity(input, parseJson(result.content)), model: result.model, usage };
        } catch (error) {
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    // Ghi một đoạn output hỏng để biết model sai kiểu gì khi sửa prompt (nội dung đã che SĐT/email từ input).
    logger.warn({ type: input.requested_type, reason: lastError, usage, output: lastOutput.slice(0, 500) }, "activity generation invalid after retry");
    // usage kèm theo để eval/log biết lượt hỏng đã tốn bao nhiêu token (credit không trừ, nhưng tiền LLM đã chi).
    throw Object.assign(new AiActionError(422, { error: GENERATION_INVALID }, `activity generation invalid: ${lastError}`), { usage });
}

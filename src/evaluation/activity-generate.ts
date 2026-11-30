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

/**
 * Model trả {"unusable": ...} thay cho bài tập khi tài liệu/yêu cầu không phù hợp học sinh hoặc không có gì để dạy.
 * Test file lạ 2026-11-30: trước đây quảng cáo casino → "đăng ký được thưởng bao nhiêu?", tin đâm chém → câu hỏi về vụ đâm,
 * chữ vô nghĩa → bịa câu hỏi trái cây không liên quan tài liệu.
 */
export const SOURCE_UNSUITABLE: ApiError = {
    code: "SOURCE_UNSUITABLE",
    message: "Tài liệu hoặc yêu cầu có nội dung không phù hợp với học sinh (ví dụ cờ bạc, bạo lực, nội dung người lớn). Vui lòng chọn tài liệu khác.",
};
export const SOURCE_NO_CONTENT: ApiError = {
    code: "SOURCE_NO_CONTENT",
    message: "Tài liệu không có nội dung đọc được để tạo bài tập. Vui lòng chọn tài liệu khác hoặc ghi rõ chủ đề cần tạo.",
};

/** Output model là {"unusable": "unsuitable" | "no_content"} → ném 422 ngay, không thử lại. */
export function throwIfUnusable(raw: unknown, usage: object): void {
    const reason = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { unusable?: unknown }).unusable : undefined;
    if (reason !== "unsuitable" && reason !== "no_content") return;
    const error = reason === "unsuitable" ? SOURCE_UNSUITABLE : SOURCE_NO_CONTENT;
    throw Object.assign(new AiActionError(422, { error }, `source unusable: ${reason}`), { usage });
}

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

// Dòng giấy tờ cá nhân trong CV, đơn từ, hoá đơn: nhãn + giá trị. Test file lạ 2026-11-30: CV người thật → bài hỏi địa chỉ nhà,
// ngày sinh; che bằng "[personal]" thì model lại hỏi đúng chỗ bị che → bỏ hẳn cả nhãn lẫn giá trị.
const PERSONAL_FIELD =
    /(?<![\p{L}])(home address|address|địa chỉ|date of birth|dob|ngày sinh|id card|id number|cccd|cmnd|passport|hộ chiếu|bank account|account number|số tài khoản|stk|phone|tel|điện thoại|sđt|e-?mail)\s*[:：]\s*[^\n.;|]+[.;]?/giu;
/** Tài liệu nguồn: như scrub, rồi bỏ các dòng giấy tờ cá nhân. Không dùng cho bản dịch (phải giữ nguyên chữ). */
export function scrubSource(s: string | null | undefined): string | null {
    return scrub(s)?.replace(PERSONAL_FIELD, "") ?? null;
}

/** Tên ngôn ngữ tiếng Anh từ mã ISO ("en" → "English") để nhắc model ở câu lệnh cuối. */
export const languageName = (code: string) => {
    try {
        return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
    } catch {
        return code;
    }
};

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
        source_text: scrubSource(input.source?.text),
    };
    return [
        { role: "system", content: ACTIVITY_GENERATE_PROMPT },
        {
            role: "user",
            content: `<data type="activity_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nWrite one ${input.requested_type} activity: what the learner reads and answers in ${languageName(input.content_language)}, the title and explanation in ${languageName(input.instruction_language)}. Return only the JSON object.`,
        },
    ];
}

// ---- Kiểm tra output model, dựng content đúng hợp đồng (trang 4–6, 10) ----

const MASKED = /\[(phone|email|personal)\]/i;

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
export const VI_MARKS = /[ăâđêôơưàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/i;
/** Tỉ lệ từ có dấu tiếng Việt trong các đoạn chữ. */
export const viShare = (texts: string[]) => {
    const words = texts.join(" ").split(/\s+/).filter(Boolean);
    return words.filter((w) => VI_MARKS.test(w)).length / Math.max(1, words.length);
};
type C = Record<string, unknown>;
/** Phần người học đọc và trả lời (viết theo content_language). */
function learnerTexts(type: SupportedType, c: C): string[] {
    switch (type) {
        case "MCQ": return [...(c.prompt as { markdown: string }[]).map((b) => b.markdown), ...(c.options as { text: string }[]).map((x) => x.text)];
        case "FILL_BLANK": return [String(c.text), ...(c.blanks as { answers: string[] }[]).flatMap((b) => b.answers)];
        case "MATCH": return (c.pairs as { left: string }[]).map((p) => p.left);
        case "ORDER": return (c.items as { text: string }[]).map((x) => x.text);
        case "FLASHCARD": return (c.cards as { front: string }[]).map((x) => x.front);
    }
}
const words = (s: string) => ` ${s.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()} `;

const stripMarks = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D");
/**
 * Đáp án đầu tiên chỉ khác tài liệu ở dấu ("khi cacbonic" khi tài liệu ghi "khí cacbonic") → lấy đúng chữ trong tài liệu.
 * Model hay chép theo cách giáo viên gõ không dấu; bắt làm lại thì có lần 2 lượt liền vẫn sai (eval 2026-11-30).
 */
function fixBlankSpelling(c: C, source: string) {
    const src = words(source);
    const srcWords = source.normalize("NFC").match(/[\p{L}\p{N}]+/gu) ?? [];
    const bare = srcWords.map((w) => stripMarks(w.toLowerCase()));
    for (const b of c.blanks as { answers: string[] }[]) {
        const first = b.answers[0] ?? "";
        if (src.includes(words(first))) continue;
        const target = stripMarks(first.normalize("NFC").toLowerCase()).match(/[\p{L}\p{N}]+/gu) ?? [];
        if (!target.length) continue;
        for (let i = 0; i + target.length <= bare.length; i++) {
            if (target.every((t, k) => bare[i + k] === t)) {
                const found = srcWords.slice(i, i + target.length).join(" ");
                const fixed = first === first.toLowerCase() ? found.toLowerCase() : found;
                b.answers = [fixed, ...b.answers.slice(1).filter((a) => words(a) !== words(fixed))];
                break;
            }
        }
    }
}

// Số lượng giáo viên gõ trong instructions ("3 cho trong", "~6 the", "10 đáp án", "5 cap") và trần theo loại bài.
const COUNT: Record<SupportedType, { unit: RegExp; max: number; list: string; name: string }> = {
    MCQ: { unit: /đáp án|dap an|lựa chọn|lua chon|options?|choices?/, max: 8, list: "options", name: "options" },
    FILL_BLANK: { unit: /chỗ trống|cho trong|ô trống|o trong|ô|blanks?|gaps?/, max: 20, list: "blanks", name: "blanks" },
    MATCH: { unit: /cặp|cap|pairs?/, max: 10, list: "pairs", name: "pairs" },
    ORDER: { unit: /mục|muc|bước|buoc|từ|items?|steps?|words?/, max: 10, list: "items", name: "items" },
    FLASHCARD: { unit: /thẻ|the|cards?|flashcards?/, max: 60, list: "cards", name: "cards" },
};
export function requestedCount(type: SupportedType, instructions: string | null | undefined): number | null {
    const m = new RegExp(`(\\d+)\\s*(?:${COUNT[type].unit.source})(?![\\p{L}])`, "iu").exec((instructions ?? "").normalize("NFC"));
    return m ? Math.min(Number(m[1]), COUNT[type].max) : null;
}

/**
 * Luật ngôn ngữ và nguồn mà model hay bỏ qua với tài liệu thật (test 27 file 2026-11-30, tài liệu tiếng Anh, giáo viên Việt):
 * 54% title và 40% explanation viết tiếng Anh, 12% bài viết phần học sinh đọc bằng tiếng Việt, đáp án điền từ lấy ngoài tài liệu.
 */
function contentProblem(input: ActivityGenerateRequestT, type: SupportedType, title: string, c: C): { message: string; soft: boolean } | null {
    // Sai ngôn ngữ = "mềm": thử lại 1 lần, vẫn sai thì vẫn trả bài (chặn cứng làm 45/120 lượt test thật thành 422).
    const soft = (message: string) => ({ message, soft: true });
    if (input.instruction_language === "vi") {
        if (!VI_MARKS.test(title)) return soft('write "title" in Vietnamese (instruction_language "vi"), even when the source and the content are in another language');
        if (typeof c.explanation === "string" && !VI_MARKS.test(c.explanation)) return soft('write "explanation" in Vietnamese (instruction_language "vi"), quoting content-language words when needed');
    }
    // Test thật: "3 cho trong" có lúc ra 1–2 ô, "15 chỗ trống" ra 8–10 ô.
    const asked = requestedCount(type, input.instructions);
    const got = (c[COUNT[type].list] as unknown[]).length;
    if (asked && got !== asked) return soft(`the teacher asked for ${asked} ${COUNT[type].name}, you wrote ${got}; write exactly ${asked}`);
    if (input.content_language !== "vi" && viShare(learnerTexts(type, c)) > 0.3) {
        return soft(`write what the learner reads and answers (question, options, sentence and blank answers, items, left side of pairs, card fronts) in ${languageName(input.content_language)}, not in Vietnamese; keep only the title and explanation in ${languageName(input.instruction_language)}`);
    }
    // Đáp án điền từ phải chép từ tài liệu. Chỉ bắt khi phần lớn ô đã khớp tài liệu: không ô nào khớp thường là tài liệu khác ngôn ngữ bài tập.
    if (type === "FILL_BLANK" && input.source?.text) {
        const src = words(input.source.text);
        // Đáp án đầu tiên là đáp án app hiện cho học sinh: phải đúng chính tả như tài liệu ("khi cacbonic" khi tài liệu ghi "khí cacbonic").
        const missing = (c.blanks as { answers: string[] }[]).flatMap((b, i) => (src.includes(words(b.answers[0] ?? "")) ? [] : [i + 1]));
        if (missing.length && missing.length * 2 < (c.blanks as unknown[]).length) {
            return { message: `the first answer of blank ${missing.join(", ")} does not appear in source_text; the first answer of every blank must be copied exactly from the source (same spelling and tone marks), other spellings may follow it. Keep the same number of blanks and change only those answers`, soft: false };
        }
    }
    return null;
}

export function toActivity(input: ActivityGenerateRequestT, raw: unknown, rng: () => number = Math.random): Activity {
    const type = input.requested_type as SupportedType;
    const o = obj(raw, "output");
    const content = BUILDERS[type](o, rng);
    // Seed platform_settings (trang 10). Không chặn cứng theo setting thật — BE vẫn kiểm khi lưu.
    if (JSON.stringify(content).length > 32_000) throw new Error("content exceeds 32000 characters");
    const title = str(o.title, "title", 200);
    if (type === "FILL_BLANK" && input.source?.text) fixBlankSpelling(content as C, input.source.text);
    const problem = contentProblem(input, type, title, content as C);
    const activity: Activity = {
        type,
        title,
        // FLASHCARD không chấm điểm: hợp đồng luôn lưu 0. null = BE dùng điểm mặc định của setting.
        points: type === "FLASHCARD" ? 0 : (input.points ?? null),
        section: input.section ?? null,
        content,
    };
    // Lỗi "mềm" mang theo bài đã dựng để lượt cuối vẫn trả được.
    if (problem) throw Object.assign(new Error(problem.message), { soft: problem.soft, activity });
    return activity;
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
            const raw = parseJson(result.content);
            throwIfUnusable(raw, usage);
            return { activity: toActivity(input, raw), model: result.model, usage };
        } catch (error) {
            if (error instanceof AiActionError) throw error;
            const softError = error as { soft?: boolean; activity?: Activity };
            if (attempt === 2 && softError.soft && softError.activity) {
                logger.warn({ type: input.requested_type, reason: (error as Error).message }, "activity language still off after retry, returned anyway");
                return { activity: softError.activity, model: result.model, usage };
            }
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    // Ghi một đoạn output hỏng để biết model sai kiểu gì khi sửa prompt (nội dung đã che SĐT/email từ input).
    logger.warn({ type: input.requested_type, reason: lastError, usage, output: lastOutput.slice(0, 500) }, "activity generation invalid after retry");
    // usage kèm theo để eval/log biết lượt hỏng đã tốn bao nhiêu token (credit không trừ, nhưng tiền LLM đã chi).
    throw Object.assign(new AiActionError(422, { error: GENERATION_INVALID }, `activity generation invalid: ${lastError}`), { usage });
}

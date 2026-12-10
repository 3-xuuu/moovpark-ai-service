import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { HINT_PROMPT } from "../prompt/builder.js";
import { CJK, isCjkLanguage, languageName, noMarks, obj, parseJson, scrub, str, type ApiError } from "./activity-generate.js";

/**
 * hint — học sinh làm sai, bấm "Gợi ý" → 1 gợi ý theo bậc (1 nhắc kiến thức, 2 chỉ chỗ sai, 3 dẫn từng bước tới sát
 * đáp số). Không bao giờ lộ đáp án: hết 3 bậc thì app hiện `explanation` có sẵn. Đợt 1: MCQ, FILL_BLANK, NUMERIC.
 *
 * Server tự chấm bài (luật hợp đồng V1) và nói cho model biết phần nào sai — model không tự chấm. Gợi ý model trả
 * được kiểm bằng code: nhắc tới đáp án đúng → thử lại kèm lý do, vẫn lộ → 422.
 */

const Nullable = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));

export const HintRequest = Type.Object(
    {
        // Nhận cả trường BE lưu thêm (id, thời gian…); server chỉ đọc phần cần dùng.
        activity: Type.Object(
            { type: Type.String({ maxLength: 20 }), title: Type.Optional(Type.String({ maxLength: 200 })), content: Type.Record(Type.String(), Type.Unknown()) },
            { additionalProperties: true },
        ),
        // Dạng theo loại bài, kiểm trong readAnswer: MCQ {selected}, FILL_BLANK {blanks}, NUMERIC {value}.
        student_answer: Type.Record(Type.String(), Type.Unknown()),
        hint_level: Type.Integer({ minimum: 1, maximum: 3 }),
        previous_hints: Type.Optional(Type.Array(Type.String({ maxLength: 1000 }), { maxItems: 2 })),
        language: Type.String({ minLength: 2, maxLength: 10 }),
        learner_age: Nullable(Type.Integer({ minimum: 2, maximum: 99 })),
        level: Nullable(Type.String({ maxLength: 40 })),
    },
    { additionalProperties: false },
);
export type HintRequestT = Static<typeof HintRequest>;

export const HINT_TYPES = ["MCQ", "FILL_BLANK", "NUMERIC"] as const;
export const HINT_MAX_CHARS = 400;
export const HINT_INVALID: ApiError = { code: "HINT_INVALID", message: "Chưa tạo được gợi ý cho câu này. Vui lòng thử lại." };

// ---- Đọc bài tập + bài làm theo hợp đồng V1 ----

// `media`: hình/âm thanh học sinh thấy mà model không xem được ("IMAGE", "AUDIO"…).
type View = { title: string; media: string[]; explanation: string | null } & (
    | { type: "MCQ"; question: string; options: { id: string; text: string; correct: boolean }[] }
    | { type: "FILL_BLANK"; sentence: string; blanks: { answers: string[]; caseSensitive: boolean }[] }
    | { type: "NUMERIC"; question: string; answer: number; tolerance: number; unit: string | null }
);

type Answer = { selected: string[] } | { blanks: string[] } | { value: number };

const text = (v: unknown, field: string): string => {
    if (typeof v !== "string") throw new Error(`${field} must be a string`);
    return v;
};
const list = (v: unknown, field: string): unknown[] => {
    if (!Array.isArray(v) || v.length === 0) throw new Error(`${field} must be a non-empty array`);
    return v;
};
const optional = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
/** Chữ đề bài = các khối TEXT của prompt (model không xem được IMAGE/GRAPH). */
const promptText = (v: unknown) =>
    (Array.isArray(v) ? v : [])
        .filter((b): b is { type: string; markdown: string } => !!b && (b as { type?: unknown }).type === "TEXT" && typeof (b as { markdown?: unknown }).markdown === "string")
        .map((b) => b.markdown)
        .join("\n");

/** Khối đề không phải chữ (IMAGE, GRAPH, AUDIO…) và hình/âm thanh gắn vào lựa chọn, thẻ ("imageMediaId": "m1", "audioMediaIds": ["a1"]). */
export function unseenMedia(c: Record<string, unknown>): string[] {
    const kinds = new Set((Array.isArray(c.prompt) ? c.prompt : []).map((b) => String((b as { type?: unknown } | null)?.type ?? "")).filter((t) => t && t !== "TEXT"));
    for (const m of JSON.stringify(c).matchAll(/"(image|audio|video)MediaIds?"\s*:\s*(?:"[^"]|\[\s*")/gi)) kinds.add(m[1]!.toUpperCase());
    return [...kinds].sort();
}

function readView(a: HintRequestT["activity"]): View {
    const c = a.content;
    const base = { title: a.title ?? "", media: unseenMedia(c), explanation: optional(c.explanation) };
    switch (a.type) {
        case "MCQ": {
            const options = list(c.options, "content.options").map((x, i) => {
                const o = obj(x, `content.options[${i}]`);
                return { id: text(o.id, `content.options[${i}].id`), text: text(o.text, `content.options[${i}].text`), correct: o.correct === true };
            });
            if (!options.some((o) => o.correct)) throw new Error("content.options has no correct option");
            return { ...base, type: "MCQ", question: promptText(c.prompt), options };
        }
        case "FILL_BLANK": {
            const blanks = list(c.blanks, "content.blanks").map((x, i) => {
                const b = obj(x, `content.blanks[${i}]`);
                return { answers: list(b.answers, `content.blanks[${i}].answers`).map((s, j) => text(s, `content.blanks[${i}].answers[${j}]`)), caseSensitive: b.caseSensitive === true };
            });
            return { ...base, type: "FILL_BLANK", sentence: text(c.text, "content.text"), blanks };
        }
        default: {
            if (typeof c.answer !== "number" || !Number.isFinite(c.answer)) throw new Error("content.answer must be a finite number");
            const tolerance = typeof c.tolerance === "number" && c.tolerance >= 0 ? c.tolerance : 0;
            return { ...base, type: "NUMERIC", question: promptText(c.prompt), answer: c.answer, tolerance, unit: optional(c.unit) };
        }
    }
}

function readAnswer(v: View, a: Record<string, unknown>): Answer {
    if (v.type === "MCQ") {
        const ids = new Set(v.options.map((o) => o.id));
        const selected = list(a.selected, "student_answer.selected").map((s, i) => text(s, `student_answer.selected[${i}]`));
        if (selected.some((s) => !ids.has(s))) throw new Error("student_answer.selected has an id that is not an option");
        return { selected: [...new Set(selected)] };
    }
    if (v.type === "FILL_BLANK") {
        const blanks = list(a.blanks, "student_answer.blanks").map((s, i) => text(s, `student_answer.blanks[${i}]`).slice(0, 200));
        if (blanks.length !== v.blanks.length) throw new Error(`student_answer.blanks must have ${v.blanks.length} entries`);
        return { blanks };
    }
    if (typeof a.value !== "number" || !Number.isFinite(a.value)) throw new Error("student_answer.value must be a finite number");
    return { value: a.value };
}

const norm = (s: string, caseSensitive: boolean) => {
    const t = s.normalize("NFC").trim().replace(/\s+/g, " ");
    return caseSensitive ? t : t.toLowerCase();
};

/** Chấm tất định theo luật hợp đồng V1. Trả phần sai (rỗng = học sinh làm đúng). */
export function gradeAnswer(v: View, a: Answer): { wrongOptions: string[]; missedOptions: string[]; wrongBlanks: number[]; wrongValue: boolean } {
    const out = { wrongOptions: [] as string[], missedOptions: [] as string[], wrongBlanks: [] as number[], wrongValue: false };
    if (v.type === "MCQ" && "selected" in a) {
        out.wrongOptions = a.selected.filter((id) => !v.options.find((o) => o.id === id)?.correct);
        out.missedOptions = v.options.filter((o) => o.correct && !a.selected.includes(o.id)).map((o) => o.id);
    } else if (v.type === "FILL_BLANK" && "blanks" in a) {
        v.blanks.forEach((b, i) => {
            const given = norm(a.blanks[i] ?? "", b.caseSensitive);
            if (!b.answers.some((ans) => norm(ans, b.caseSensitive) === given)) out.wrongBlanks.push(i + 1);
        });
    } else if (v.type === "NUMERIC" && "value" in a) {
        out.wrongValue = Math.abs(a.value - v.answer) > v.tolerance;
    }
    return out;
}
type Grade = ReturnType<typeof gradeAnswer>;
const isCorrect = (g: Grade) => !g.wrongOptions.length && !g.missedOptions.length && !g.wrongBlanks.length && !g.wrongValue;

// ---- Sai "gần đúng": học sinh gõ thiếu dấu, sai chính tả, thừa số 0… ----
// Model không tự nhận ra (test kiểu người thật 2026-11-26): "luc lap" → bảo "viết hoa"; 60 thay vì 6 → bịa "em đã nhân 10 với 4".


/** Khoảng cách sửa chữ, đảo 2 chữ liền nhau tính 1 lỗi ("tow" ↔ "two": lỗi gõ phím hay gặp nhất). */
function editDistance(a: string, b: string): number {
    const d = Array.from({ length: a.length + 1 }, (_, i) => Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)));
    const at = (i: number, j: number) => d[i]?.[j] ?? 0;
    for (let i = 1; i <= a.length; i++) {
        for (let j = 1; j <= b.length; j++) {
            let v = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + (a[i - 1] === b[j - 1] ? 0 : 1));
            if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, at(i - 2, j - 2) + 1);
            d[i]![j] = v;
        }
    }
    return at(a.length, b.length);
}

export type NearMiss = "capitalization" | "diacritics" | "spelling" | "place_value" | "digit_order" | "sign";

/** Kiểu sai gần đúng của 1 ô FILL_BLANK, hoặc null nếu sai hẳn. */
export function blankNearMiss(given: string, answers: string[], caseSensitive: boolean): NearMiss | null {
    const g = norm(given, false);
    if (!g) return null;
    const keys = answers.map((a) => norm(a, false));
    if (caseSensitive && keys.includes(g)) return "capitalization";
    if (keys.some((a) => noMarks(a) === noMarks(g))) return "diacritics";
    // Sai 1 chữ cái với từ ngắn, 2 chữ cái với từ ≥ 6 ký tự; từ < 3 ký tự thì sai 1 chữ đã là từ khác.
    if (keys.some((a) => a.length >= 3 && editDistance(noMarks(a), noMarks(g)) <= (a.length >= 6 ? 2 : 1))) return "spelling";
    return null;
}

/** Kiểu sai gần đúng của NUMERIC: đúng chữ số nhưng sai hàng (thừa/thiếu 0, sai dấu phẩy), đảo chữ số, sai dấu. */
export function numericNearMiss(value: number, answer: number): NearMiss | null {
    if (value === 0 || answer === 0) return null;
    if (value === -answer) return "sign";
    const ratio = Math.log10(Math.abs(value / answer));
    if (Math.abs(ratio - Math.round(ratio)) < 1e-9 && Math.round(ratio) !== 0 && Math.sign(value) === Math.sign(answer)) return "place_value";
    const digits = (n: number) => [...String(Math.abs(n)).replace(".", "")].sort().join("");
    if (Number.isInteger(value) && Number.isInteger(answer) && digits(value) === digits(answer)) return "digit_order";
    return null;
}

// ---- Chặn lộ đáp án ----

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasWord = (hay: string, word: string, caseSensitive: boolean) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(word.normalize("NFC"))}(?![\\p{L}\\p{N}])`, caseSensitive ? "u" : "iu").test(hay.normalize("NFC"));
/**
 * Mọi số trong chữ: "$\frac{1}{2}$" là 0,5; số tách hàng nghìn đọc theo ngôn ngữ của gợi ý (tiếng Việt "1.000" = 1000, "2,5" = 2,5;
 * tiếng Anh "5,000" = 5000, "2.5" = 2,5); ngôn ngữ khác thì đọc cả hai nghĩa (đọc thừa chỉ làm chặt hơn việc chặn lộ đáp án).
 */
const numbersIn = (s: string, language = "") => {
    const group = language.startsWith("vi") ? "." : language.startsWith("en") ? "," : null;
    return [...s.replace(/\\[dt]?frac\{(\d+)\}\{(\d+)\}/g, (_m, a: string, b: string) => ` ${Number(a) / Number(b)} `).matchAll(/(?<![\p{L}\p{N}])-?\d+(?:[.,]\d+)*/gu)].flatMap((m) => {
        const raw = m[0];
        const grouped = /^-?\d{1,3}(?:[.,]\d{3})+$/.test(raw);
        const decimal = /^-?\d+(?:[.,]\d+)?$/.test(raw);
        if (grouped && (group === null || !raw.includes(group === "." ? "," : "."))) {
            const asGroup = Number(raw.replace(/[.,]/g, ""));
            return group === null && decimal ? [asGroup, Number(raw.replace(",", "."))] : [asGroup];
        }
        return decimal ? [Number(raw.replace(",", "."))] : [];
    });
};
const asNumber = (s: string) => (/^-?\d+(?:[.,]\d+)?$/.test(s.trim()) ? Number(s.trim().replace(",", ".")) : null);

/**
 * Gợi ý có nhắc tới đáp án `target` không. Đáp án là số → so giá trị (± tolerance) với mọi số trong gợi ý; là chữ → so cả từ.
 * Bỏ qua khi chính đề bài đã có số/chữ đó (nhắc lại đề không phải lộ đáp án), và chữ 1 ký tự (quá dễ trùng nhầm).
 */
function mentions(hint: string, target: string | number, visible: string, caseSensitive = false, tolerance = 0, language = ""): boolean {
    const n = typeof target === "number" ? target : asNumber(target);
    if (n !== null) {
        const near = (s: string) => numbersIn(s, language).some((x) => Math.abs(x - n) <= Math.max(tolerance, 1e-9));
        return near(hint) && !near(visible);
    }
    const t = String(target).trim();
    return t.length >= 2 && hasWord(hint, t, caseSensitive) && !hasWord(visible, t, caseSensitive);
}

/** Gợi ý chớ chen chữ Trung/Nhật/Hàn (Qwen hay làm với câu tiếng Việt); zh/ja/ko thì bỏ qua vì đó là ngôn ngữ đích. */
export function scriptProblem(hint: string, language: string): string | null {
    if (isCjkLanguage(language)) return null;
    return CJK.test(hint) ? `the hint contains Chinese, Japanese or Korean characters; write it only in ${languageName(language)}` : null;
}

/**
 * Lý do gợi ý bị từ chối (gửi lại model ở lượt thử lại), hoặc null nếu dùng được. Lý do KHÔNG trích đáp án: test thật
 * 2026-11-26, lý do có chữ "two" → model chép lại đúng chữ "two" ở lượt thử lại.
 */
const tokens = (s: string) => new Set((s.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => w.length > 1));
/**
 * Lựa chọn đúng dài bị kể lại bằng lời khác (test Studio 07/12: "Hãy tìm quy tắc chỉ dùng chữ cái, số và gạch dưới" = đáp án A).
 * Chữ riêng của lựa chọn đúng = chữ không có trong đề và các lựa chọn khác; gợi ý dùng ≥ 3 chữ và ≥ một nửa số đó là kể lại.
 */
function describes(hint: string, option: string, others: string[]): boolean {
    const seen = new Set(others.flatMap((t) => [...tokens(t)]));
    const own = [...tokens(option)].filter((w) => !seen.has(w));
    if (own.length < 3) return false;
    const h = tokens(hint);
    const used = own.filter((w) => h.has(w)).length;
    return used >= 3 && used * 2 >= own.length;
}

export function findLeak(hint: string, v: View, g: Grade, language = ""): string | null {
    if (v.type === "MCQ") {
        const visible = `${v.title}\n${v.question}`;
        const named = v.options.find((o) => g.missedOptions.includes(o.id) && mentions(hint, o.text, visible, false, 0, language));
        if (named) return "the hint names the correct option; remove it and guide the student without naming it";
        return v.options.some((o) => g.missedOptions.includes(o.id) && describes(hint, o.text, [visible, ...v.options.filter((x) => !g.missedOptions.includes(x.id)).map((x) => x.text)]))
            ? "the hint describes the correct option in other words; say only why the student's choice does not fit, without describing the right one"
            : null;
    }
    if (v.type === "FILL_BLANK") {
        const visible = `${v.title}\n${v.sentence.replace(/\{\{\d+\}\}/g, " ")}`;
        for (const n of g.wrongBlanks) {
            const b = v.blanks[n - 1];
            const given = b?.answers.find((ans) => mentions(hint, ans, visible, b.caseSensitive, 0, language));
            if (given) return `the hint writes the answer of blank ${n}; remove that word and point at the slip without writing the word`;
        }
        return null;
    }
    return mentions(hint, v.answer, `${v.title}\n${v.question}`, false, v.tolerance, language)
        ? "the hint states the final result; stop one step before it and let the student finish"
        : null;
}

/** Kiểu sai gần đúng khi học sinh chỉ sai đúng 1 chỗ (1 ô hoặc đáp số); MCQ không có. */
/** `allBlanks`: nhiều ô cùng sai một kiểu vẫn tính (câu mẫu dự phòng; bài chính tả 2 ô gõ không dấu trước đây ra 422, eval 09/12). */
function nearMissOf(p: PreparedHint, allBlanks = false): NearMiss | null {
    const { view: v, answer: a, grade: g } = p;
    if (v.type === "NUMERIC" && "value" in a) return numericNearMiss(a.value, v.answer);
    if (v.type !== "FILL_BLANK" || !("blanks" in a) || (g.wrongBlanks.length !== 1 && !allBlanks)) return null;
    const kinds = new Set(g.wrongBlanks.map((n) => {
        const b = v.blanks[n - 1];
        return b ? blankNearMiss(a.blanks[n - 1] ?? "", b.answers, b.caseSensitive) : null;
    }));
    return kinds.size === 1 ? ([...kinds][0] ?? null) : null;
}

// Tên dấu thanh/dấu chữ, hoặc 1 chữ cái đặt trong ngoặc ('u', "a").
const NAMED_MARK = /dấu\s+(sắc|huyền|hỏi|ngã|nặng|mũ|móc|trăng)|['"‘’“”]\p{L}['"‘’“”]/iu;

/**
 * Sai gần đúng về dấu/chính tả: gợi ý không được nói cụ thể dấu nào, chữ nào. Test thật 2026-11-29: đáp án "lục lạp",
 * học sinh gõ "luc lap" → 2/6 lượt model viết "thêm dấu sắc ở chữ đầu", "có chữ 'u' và 'a'": vừa hé đáp án vừa sai.
 */
export function slipProblem(hint: string, p: PreparedHint): string | null {
    const miss = nearMissOf(p);
    return (miss === "diacritics" || miss === "spelling") && NAMED_MARK.test(hint)
        ? "the hint names exact tone marks or letters; only ask the student to check the marks or spelling, without saying which"
        : null;
}

const TEMPLATES: Record<string, Record<NearMiss, string>> = {
    vi: {
        diacritics: "Em gần đúng rồi! Chữ em điền còn thiếu hoặc sai dấu, em kiểm tra lại các dấu nhé.",
        spelling: "Em gần đúng rồi! Có một vài chữ cái chưa đúng, em kiểm tra lại chính tả nhé.",
        capitalization: "Em gần đúng rồi! Em kiểm tra lại chữ hoa, chữ thường nhé.",
        place_value: "Em gần đúng rồi! Các chữ số đã đúng, em kiểm tra lại số chữ số 0 hoặc vị trí dấu phẩy nhé.",
        digit_order: "Em gần đúng rồi! Các chữ số đã đúng nhưng thứ tự chưa đúng, em kiểm tra lại nhé.",
        sign: "Em gần đúng rồi! Em kiểm tra lại kết quả mang dấu âm hay dương nhé.",
    },
    en: {
        diacritics: "You're very close! Check the accent marks in your answer.",
        spelling: "You're very close! A letter or two is off, so check your spelling.",
        capitalization: "You're very close! Check the capital letters.",
        place_value: "You're very close! The digits are right; check the zeros or where the decimal point goes.",
        digit_order: "You're very close! The digits are right but in the wrong order.",
        sign: "You're very close! Check whether the answer should be positive or negative.",
    },
};

// "vi-VN" → "vi" (schema nhận mã tới 10 ký tự).
const primaryLang = (code: string) => code.toLowerCase().split(/[-_]/)[0] ?? "";

/** Câu mẫu cho lỗi gần đúng (chỉ vi/en), dùng khi model 2 lần đều viết lộ đáp án. */
export function templateHint(p: PreparedHint): string | null {
    const miss = nearMissOf(p, true);
    return miss ? (TEMPLATES[primaryLang(p.input.language)]?.[miss] ?? null) : null;
}

// ---- Chuẩn bị, cache, gọi model ----

export interface PreparedHint {
    input: HintRequestT;
    view: View;
    answer: Answer;
    grade: Grade;
    key: string;
}

/** Kiểm input + chấm bài trước khi gọi LLM (khỏi tốn tiền cho request sai hoặc bài đã đúng). */
export function prepareHint(input: HintRequestT): PreparedHint | { error: ApiError } {
    if (!(HINT_TYPES as readonly string[]).includes(input.activity.type)) {
        return { error: { code: "HINT_TYPE_NOT_SUPPORTED", message: `Chưa có gợi ý cho loại ${input.activity.type}. Hiện có: ${HINT_TYPES.join(", ")}.` } };
    }
    // Trần content 32.000 ký tự theo hợp đồng V1: bài đúng hợp đồng không bao giờ vượt.
    if (JSON.stringify(input.activity.content).length > 32_000) return { error: { code: "INVALID_REQUEST", message: "activity.content vượt 32.000 ký tự." } };
    let view: View;
    let answer: Answer;
    try {
        view = readView(input.activity);
        answer = readAnswer(view, input.student_answer);
    } catch (e) {
        return { error: { code: "INVALID_REQUEST", message: (e as Error).message } };
    }
    const grade = gradeAnswer(view, answer);
    if (isCorrect(grade)) return { error: { code: "ANSWER_IS_CORRECT", message: "Bài làm này đã đúng, không cần gợi ý." } };
    // Bài làm chuẩn hoá vào key: "Vàng " và "vàng" là cùng một lỗi sai → cùng gợi ý.
    const normAnswer = "blanks" in answer && view.type === "FILL_BLANK" ? answer.blanks.map((s, i) => norm(s, view.blanks[i]?.caseSensitive ?? false)) : answer;
    const key = JSON.stringify([view, normAnswer, input.hint_level, input.language, input.learner_age ?? null, input.level ?? null]);
    return { input, view, answer, grade, key };
}

// Nhiều học sinh sai giống nhau ở cùng một câu → trúng cache, không gọi AI.
// shortcut: cache trong RAM, mất khi restart và không chia sẻ giữa nhiều instance; chạy nhiều instance thì chuyển sang bảng DB.
const CACHE_MAX = 5_000;
const cache = new Map<string, { hint: string; model: string }>();

export const cachedHint = (p: PreparedHint) => cache.get(p.key);

export function buildHintMessages(p: PreparedHint): LlmMessage[] {
    const { view: v, answer: a, grade: g, input } = p;
    const optionText = (id: string) => (v.type === "MCQ" ? v.options.find((o) => o.id === id)?.text : undefined);
    const task =
        v.type === "MCQ"
            ? {
                  question: scrub(v.question || v.title),
                  options: v.options.map((o) => ({ text: o.text, correct: o.correct })),
                  answer_key: v.options.filter((o) => o.correct).map((o) => o.text),
                  student_answer: "selected" in a ? a.selected.map(optionText) : [],
                  wrong: { chosen_wrong: g.wrongOptions.map(optionText), correct_not_chosen: g.missedOptions.map(optionText) },
              }
            : v.type === "FILL_BLANK"
              ? {
                    question: scrub(v.title),
                    sentence: scrub(v.sentence),
                    answer_key: v.blanks.map((b, i) => ({ blank: i + 1, answers: b.answers })),
                    student_answer: "blanks" in a ? a.blanks.map((s, i) => ({ blank: i + 1, answer: scrub(s) })) : [],
                    wrong: g.wrongBlanks.map((n) => {
                        const b = v.blanks[n - 1];
                        const given = "blanks" in a ? (a.blanks[n - 1] ?? "") : "";
                        return { blank: n, near_miss: b ? blankNearMiss(given, b.answers, b.caseSensitive) : null };
                    }),
                }
              : {
                    question: scrub(v.question || v.title),
                    answer_key: { answer: v.answer, tolerance: v.tolerance, unit: v.unit },
                    student_answer: { value: "value" in a ? a.value : null, unit: v.unit },
                    wrong: { value: true, near_miss: "value" in a ? numericNearMiss(a.value, v.answer) : null },
                };
    const data = {
        language: input.language,
        learner_age: input.learner_age ?? null,
        level: input.level ?? null,
        activity_type: v.type,
        ...task,
        ...(v.media.length ? { unseen_media: v.media } : {}),
        explanation: scrub(v.explanation),
        hint_level: input.hint_level,
        previous_hints: (input.previous_hints ?? []).map((h) => scrub(h)),
    };
    return [
        { role: "system", content: HINT_PROMPT },
        {
            role: "user",
            content: `<data type="hint_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nWrite the level ${input.hint_level} hint. Return only the JSON object.`,
        },
    ];
}

// Câu có hình model không xem được: gợi ý không được nói "mình không nhìn thấy hình" (user 09/12: nói cho khéo, dẫn học sinh tự nhìn hình).
const BLIND = /(?:mình|tôi|cô|thầy|AI)\s+(?:không|chưa|ko)\s+(?:thể\s+)?(?:nhìn\s+)?(?:thấy|xem|nghe)(?:\s+được)?\s+(?:hình|ảnh|bức|tranh|biểu đồ|đồ thị|đoạn|âm thanh)|(?:^|[.!?]\s*)(?:không|chưa)\s+(?:có|thấy|xem được)\s+(?:hình|ảnh)|\b(?:I|we)\s+(?:can(?:no|['’])t|cannot|can\s+not|could(?:n['’]t|\s+not)|don['’]t|do\s+not)\s+(?:see|view|hear|look\s+at|access)\s+(?:the\s+|this\s+|that\s+|your\s+|any\s+)?(?:picture|image|photo|chart|graph|diagram|drawing|figure|audio|recording|sound)s?\b|\bwithout\s+seeing\s+(?:the\s+)?(?:picture|image|photo|chart|graph|diagram|drawing|figure)/iu;

// Gợi ý chính tả hỏi/ngã: model hay "dạy" mẹo giọng đọc sai (prod 09/12: "giọng bị thắt lại ở giữa thì là dấu hỏi", thật ra là ngã;
// nhiều vùng đọc hỏi/ngã như nhau). Câu nhắc dấu hỏi/ngã mà tả giọng/cách đọc → làm lại.
const TONE_NAME = /dấu\s+(?:hỏi(?!\s*chấm)|ngã|thanh|gì|nào)|(?<!\p{L})(?:hỏi\s*(?:hay|hoặc|\/)\s*ngã|ngã\s*(?:hay|hoặc|\/)\s*hỏi)(?!\p{L})/iu;
const TONE_VOICE = /(?<!\p{L})(?:giọng|thanh điệu|âm điệu|cao độ|trầm|bổng|gãy|thắt|uốn|vút|luyến|ngắt|lên cao|xuống thấp|đi lên|đi xuống|kéo dài|nghe như|đọc to|đọc lên|đọc thành tiếng|phát âm)(?!\p{L})/iu;
export const describesToneSound = (hint: string) => TONE_NAME.test(hint.normalize("NFC")) && TONE_VOICE.test(hint.normalize("NFC"));
// Bài luyện hỏi/ngã: bỏ các cụm hỏi để học sinh tự chọn ("dấu hỏi hay dấu ngã", "từ nào cần dấu hỏi", "ngược dấu hỏi và dấu ngã");
// còn sót tên dấu hoặc 1 chữ cái trong ngoặc là nói hẳn đáp án (prod 10/12: "chỗ trống 2 thiếu dấu hỏi, chỗ 3 chữ đầu là 'v' và có dấu ngã").
const MARK_CHOICE = /dấu\s+(?:hỏi|ngã)\s*(?:hay là|hay|hoặc|và|với|\/)\s*(?:dấu\s+)?(?:hỏi|ngã)|(?:nào|gì)\s+(?:cần|có|mang|dùng|là)\s+(?:thêm\s+)?dấu\s+(?:hỏi|ngã)/giu;
export const assertsMark = (hint: string) => /dấu\s+(?:hỏi(?!\s*chấm)|ngã)/iu.test(hint.normalize("NFC").replace(MARK_CHOICE, ""));
// Chỉ kiểm khi đáp án đúng có chữ mang dấu hỏi/ngã: bài dấu câu ("dấu hỏi ở cuối câu thì đọc lên giọng") là dạy đúng.
const tonedAnswer = (v: View) => /[\u0309\u0303]/.test(
    (v.type === "FILL_BLANK" ? v.blanks.flatMap((b) => b.answers) : v.type === "MCQ" ? v.options.filter((o) => o.correct).map((o) => o.text) : []).join(" ").normalize("NFD"),
);
// Bài luyện dấu server tạo (PR #34): ô nào cũng có chữ bỏ dấu trong ngoặc ngay sau, khớp đáp án → học sinh đã thấy chữ, chỉ cần chọn dấu.
// So sau khi bỏ RIÊNG dấu hỏi/ngã: "(do)" cho "đổ" còn thiếu đ và dấu mũ, không phải bài chỉ chọn dấu (review 10/12).
const dropHoiNga = (w: string) => w.toLowerCase().normalize("NFD").replace(/[\u0309\u0303]/g, "").normalize("NFC").trim();
const HOI_NGA = /[\u0309\u0303]/;
const toneLesson = (v: View) => v.type === "FILL_BLANK" && v.blanks.every((b, i) => {
    const shown = new RegExp(`\\{\\{${i + 1}\\}\\}\\s*\\(([^)]+)\\)`).exec(v.sentence)?.[1];
    // Ngoặc chưa có dấu hỏi/ngã, MỌI đáp án mang hỏi/ngã và chỉ khác ngoặc ở dấu đó; bài phân biệt hoa/thường để model lo (review 10/12).
    return shown !== undefined && !b.caseSensitive && !HOI_NGA.test(shown.normalize("NFD"))
        && b.answers.every((a) => HOI_NGA.test(a.normalize("NFD")) && dropHoiNga(a) === dropHoiNga(shown));
});

/**
 * Bài luyện dấu (tiếng Việt): server tự viết gợi ý theo vị trí ô, không gọi model. Model nhỏ hay giải nghĩa sai từ trong ngoặc
 * ("võng" → "cái giường nhỏ", prod 10/12) dù đã cấm và chặn từng kiểu; với bài chỉ chọn dấu, gợi ý đúng chỉ là "ô nào, hỏi hay ngã".
 */
export function toneLessonHint(p: PreparedHint): string | null {
    const { view: v, answer: a, grade: g } = p;
    const lang = primaryLang(p.input.language);
    if ((lang !== "vi" && lang !== "en") || v.type !== "FILL_BLANK" || !("blanks" in a) || !g.wrongBlanks.length || !toneLesson(v)) return null;
    const ns = g.wrongBlanks;
    const many = ns.length > 1;
    const list = many ? `${ns.slice(0, -1).join(", ")} ${lang === "vi" ? "và" : "and"} ${ns.at(-1)}` : `${ns[0]}`;
    // Chỉ sai dấu hỏi/ngã ("vong", đảo dấu hai ô) hay còn sai chữ ("ro", ô trống, "rua" thiếu ư của "rửa": thêm hỏi vẫn ra "rủa").
    const marksOnly = ns.every((n) => (v.blanks[n - 1]?.answers ?? []).some((ans) => dropHoiNga(ans) === dropHoiNga(a.blanks[n - 1] ?? "")));
    if (lang === "en") {
        const where = `blank${many ? "s" : ""} ${list}`;
        if (p.input.hint_level === 1) return marksOnly ? `You're very close! Check the tone mark in ${where}.` : `Check ${where} again.`;
        if (p.input.hint_level === 2) {
            return marksOnly
                ? `The letters are right; only the mark is wrong in ${where}. Does ${many ? "each word" : "it"} need dấu hỏi or dấu ngã?`
                : `${where[0]!.toUpperCase()}${where.slice(1)} ${many ? "are" : "is"} not right yet. Copy the letters from the brackets, then choose dấu hỏi or dấu ngã.`;
        }
        return `Read the whole sentence again. In ${where}, ${marksOnly ? "" : "copy the letters from the brackets, then "}try both dấu hỏi and dấu ngã and pick the spelling that looks familiar.`;
    }
    const where = `chỗ trống số ${list}`;
    if (p.input.hint_level === 1) return marksOnly ? `Em gần đúng rồi! Em xem lại dấu ở ${where} nhé.` : `Em xem lại ${where} nhé.`;
    if (p.input.hint_level === 2) {
        return marksOnly
            ? `Em viết đúng chữ rồi, chỉ sai dấu ở ${where}. ${many ? "Mỗi từ" : "Từ đó"} cần dấu hỏi hay dấu ngã?`
            : `${many ? "Các" : "Từ ở"} ${where} chưa đúng. Em viết đủ các chữ như từ trong ngoặc, rồi chọn dấu hỏi hay dấu ngã nhé.`;
    }
    return `Em đọc lại cả câu. Ở ${where}, em ${marksOnly ? "" : "viết đủ các chữ như từ trong ngoặc, rồi "}thử cả dấu hỏi và dấu ngã, chọn cách viết em thấy quen mắt nhé.`;
}
const remember = (key: string, value: { hint: string; model: string }) => {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, value);
};

/** Gọi model, thử lại 1 lần kèm lý do nếu gợi ý lộ đáp án / sai luật; vẫn sai → 422. Lỗi gọi LLM ném thẳng ra (route trả 502). */
export async function generateHint(p: PreparedHint, signal?: AbortSignal) {
    const usage = { promptTokens: 0, completionTokens: 0 };
    const own = toneLessonHint(p);
    if (own) return { hint: own, model: "template", usage };
    const messages = buildHintMessages(p);
    let lastError = "";
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        // Thử lại KHÔNG kèm gợi ý hỏng: kèm vào thì model chép lại đúng chữ đã lộ (test thật 2026-11-26, case "tow" → "two").
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "user", content: `A previous hint was rejected: ${lastError}. Write a different hint and return only the JSON object.` },
        ];
        const result = await streamChat({ purpose: "hint", messages: [...messages, ...retry], thinking: false, temperature: 0.3, maxTokens: 500, jsonMode: true, signal });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const hint = str(obj(parseJson(result.content), "output").hint, "hint", HINT_MAX_CHARS);
            // Học sinh không được thấy ô giữ chỗ {{1}} (test thật: gợi ý chép nguyên câu đề có {{1}}).
            if (/\{\{\d+\}\}/.test(hint)) throw new Error('the hint shows a {{n}} placeholder; call it "the blank" instead');
            const script = scriptProblem(hint, p.input.language); // Qwen hay chen chữ Trung vào gợi ý tiếng Việt.
            if (script) throw new Error(script);
            if (BLIND.test(hint)) throw new Error("the hint says you cannot see the picture or recording; never mention that, guide the student to look at (or listen to) the right part of it again");
            if (tonedAnswer(p.view) && describesToneSound(hint)) throw new Error("the hint describes how a tone mark sounds (voice, pitch or reading aloud); such tips are often wrong, so never describe the sound of a mark: quote the words around the blank and ask the student to check its mark");
            if (tonedAnswer(p.view) && assertsMark(hint)) throw new Error("the hint says which mark (dấu hỏi or dấu ngã) or which letter a blank needs, which gives the answer away; ask whether each blank needs dấu hỏi or dấu ngã and let the student choose");
            const leak = findLeak(hint, p.view, p.grade, p.input.language) ?? slipProblem(hint, p);
            if (leak) throw new Error(leak);
            remember(p.key, { hint, model: result.model });
            return { hint, model: result.model, usage };
        } catch (error) {
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    logger.warn({ type: p.view.type, level: p.input.hint_level, reason: lastError, usage, output: lastOutput.slice(0, 300) }, "hint invalid after retry");
    // Học sinh gõ gần đúng là lúc model hay "sửa giúp" nhất (lộ ~3/5 lượt với "tow"): trả câu mẫu an toàn thay vì báo lỗi.
    const fallback = templateHint(p);
    if (fallback) {
        remember(p.key, { hint: fallback, model: "template" });
        return { hint: fallback, model: "template", usage };
    }
    throw Object.assign(new AiActionError(422, { error: HINT_INVALID }, `hint invalid: ${lastError}`), { usage });
}

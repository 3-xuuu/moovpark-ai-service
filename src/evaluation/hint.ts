import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { HINT_PROMPT } from "../prompt/builder.js";
import { obj, parseJson, scrub, str, type ApiError } from "./activity-generate.js";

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

type View =
    | { type: "MCQ"; title: string; question: string; options: { id: string; text: string; correct: boolean }[]; explanation: string | null }
    | { type: "FILL_BLANK"; title: string; sentence: string; blanks: { answers: string[]; caseSensitive: boolean }[]; explanation: string | null }
    | { type: "NUMERIC"; title: string; question: string; answer: number; tolerance: number; unit: string | null; explanation: string | null };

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

function readView(a: HintRequestT["activity"]): View {
    const c = a.content;
    const title = a.title ?? "";
    switch (a.type) {
        case "MCQ": {
            const options = list(c.options, "content.options").map((x, i) => {
                const o = obj(x, `content.options[${i}]`);
                return { id: text(o.id, `content.options[${i}].id`), text: text(o.text, `content.options[${i}].text`), correct: o.correct === true };
            });
            if (!options.some((o) => o.correct)) throw new Error("content.options has no correct option");
            return { type: "MCQ", title, question: promptText(c.prompt), options, explanation: optional(c.explanation) };
        }
        case "FILL_BLANK": {
            const blanks = list(c.blanks, "content.blanks").map((x, i) => {
                const b = obj(x, `content.blanks[${i}]`);
                return { answers: list(b.answers, `content.blanks[${i}].answers`).map((s, j) => text(s, `content.blanks[${i}].answers[${j}]`)), caseSensitive: b.caseSensitive === true };
            });
            return { type: "FILL_BLANK", title, sentence: text(c.text, "content.text"), blanks, explanation: optional(c.explanation) };
        }
        default: {
            if (typeof c.answer !== "number" || !Number.isFinite(c.answer)) throw new Error("content.answer must be a finite number");
            const tolerance = typeof c.tolerance === "number" && c.tolerance >= 0 ? c.tolerance : 0;
            return { type: "NUMERIC", title, question: promptText(c.prompt), answer: c.answer, tolerance, unit: optional(c.unit), explanation: optional(c.explanation) };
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

// ---- Chặn lộ đáp án ----

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasWord = (hay: string, word: string, caseSensitive: boolean) =>
    new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(word.normalize("NFC"))}(?![\\p{L}\\p{N}])`, caseSensitive ? "u" : "iu").test(hay.normalize("NFC"));
const numbersIn = (s: string) => [...s.matchAll(/(?<![\p{L}\p{N}])-?\d+(?:[.,]\d+)?/gu)].map((m) => Number(m[0].replace(",", ".")));
const asNumber = (s: string) => (/^-?\d+(?:[.,]\d+)?$/.test(s.trim()) ? Number(s.trim().replace(",", ".")) : null);

/**
 * Gợi ý có nhắc tới đáp án `target` không. Đáp án là số → so giá trị (± tolerance) với mọi số trong gợi ý; là chữ → so cả từ.
 * Bỏ qua khi chính đề bài đã có số/chữ đó (nhắc lại đề không phải lộ đáp án), và chữ 1 ký tự (quá dễ trùng nhầm).
 */
function mentions(hint: string, target: string | number, visible: string, caseSensitive = false, tolerance = 0): boolean {
    const n = typeof target === "number" ? target : asNumber(target);
    if (n !== null) {
        const near = (s: string) => numbersIn(s).some((x) => Math.abs(x - n) <= Math.max(tolerance, 1e-9));
        return near(hint) && !near(visible);
    }
    const t = String(target).trim();
    return t.length >= 2 && hasWord(hint, t, caseSensitive) && !hasWord(visible, t, caseSensitive);
}

/** Lý do gợi ý bị từ chối (gửi lại model ở lượt thử lại), hoặc null nếu dùng được. */
export function findLeak(hint: string, v: View, g: Grade): string | null {
    if (v.type === "MCQ") {
        const visible = `${v.title}\n${v.question}`;
        const named = v.options.find((o) => g.missedOptions.includes(o.id) && mentions(hint, o.text, visible));
        return named ? `the hint names the correct option "${named.text}"; guide the student without naming it` : null;
    }
    if (v.type === "FILL_BLANK") {
        const visible = `${v.title}\n${v.sentence.replace(/\{\{\d+\}\}/g, " ")}`;
        for (const n of g.wrongBlanks) {
            const b = v.blanks[n - 1];
            const given = b?.answers.find((ans) => mentions(hint, ans, visible, b.caseSensitive));
            if (given) return `the hint gives away "${given}", the answer of blank {{${n}}}; guide the student without writing it`;
        }
        return null;
    }
    return mentions(hint, v.answer, `${v.title}\n${v.question}`, false, v.tolerance)
        ? `the hint states the final result ${v.answer}; stop one step before it and let the student finish`
        : null;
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
                    wrong: { blanks: g.wrongBlanks },
                }
              : {
                    question: scrub(v.question || v.title),
                    answer_key: { answer: v.answer, tolerance: v.tolerance, unit: v.unit },
                    student_answer: { value: "value" in a ? a.value : null, unit: v.unit },
                    wrong: "the value",
                };
    const data = {
        language: input.language,
        learner_age: input.learner_age ?? null,
        level: input.level ?? null,
        activity_type: v.type,
        ...task,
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

/** Gọi model, thử lại 1 lần kèm lý do nếu gợi ý lộ đáp án / sai luật; vẫn sai → 422. Lỗi gọi LLM ném thẳng ra (route trả 502). */
export async function generateHint(p: PreparedHint, signal?: AbortSignal) {
    const messages = buildHintMessages(p);
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That hint is invalid: ${lastError}. Write a new hint and return only the JSON object.` },
        ];
        const result = await streamChat({ purpose: "hint", messages: [...messages, ...retry], thinking: false, temperature: 0.3, maxTokens: 500, jsonMode: true, signal });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const hint = str(obj(parseJson(result.content), "output").hint, "hint", HINT_MAX_CHARS);
            const leak = findLeak(hint, p.view, p.grade);
            if (leak) throw new Error(leak);
            if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
            cache.set(p.key, { hint, model: result.model });
            return { hint, model: result.model, usage };
        } catch (error) {
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    logger.warn({ type: p.view.type, level: p.input.hint_level, reason: lastError, usage }, "hint invalid after retry");
    throw Object.assign(new AiActionError(422, { error: HINT_INVALID }, `hint invalid: ${lastError}`), { usage });
}

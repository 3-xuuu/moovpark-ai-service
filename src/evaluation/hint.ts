import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { HINT_PROMPT } from "../prompt/builder.js";
import { CJK, COMPARE_WORDS_ALL, compareGroup, displayPlain, isCjkLanguage, languageName, noMarks, obj, parseJson, scrub, str, viShare, withoutWordBox, type ApiError } from "./activity-generate.js";
import { blockNote, languageNote, newLanguage, type NewLanguage, withoutQuotes, wrongAddress, wrongLanguage } from "./reply-language.js";
import { namesMissingLetter } from "./letter-gaps.js";
import { LEGACY_BLOCK_LABELS } from "../blocks/index.js";
import { APP_NAMES, BLOCK_NAMES, blockGroup, JR_IDS } from "./block-projects.js";

/**
 * hint — học sinh làm sai, bấm "Gợi ý" → 1 gợi ý theo bậc (1 nhắc kiến thức, 2 chỉ chỗ sai, 3 dẫn từng bước tới sát
 * đáp số). Không bao giờ lộ đáp án: hết 3 bậc thì app hiện `explanation` có sẵn. Đợt 1: MCQ, FILL_BLANK, NUMERIC; đợt 2 (BE 10/12):
 * bài dự án APP_BUILDER/BLOCK_STAGE/BLOCK_JR, MATCH, ORDER, PASSAGE, DIALOGUE.
 *
 * Server tự chấm bài (luật hợp đồng V1) và nói cho model biết phần nào sai — model không tự chấm. Gợi ý model trả
 * được kiểm bằng code: nhắc tới đáp án đúng → thử lại kèm lý do, vẫn lộ → câu mẫu theo loại (không có, hoặc chính câu mẫu lộ → 422).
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
        // PASSAGE: câu con học sinh đang hỏi; vắng thì server chọn câu sai đầu tiên.
        focus_question_id: Nullable(Type.String({ maxLength: 40 })),
    },
    { additionalProperties: false },
);
export type HintRequestT = Static<typeof HintRequest>;

export const HINT_TYPES = ["MCQ", "FILL_BLANK", "NUMERIC", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR", "MATCH", "ORDER", "PASSAGE", "DIALOGUE"] as const;
type ProjectType = "APP_BUILDER" | "BLOCK_STAGE" | "BLOCK_JR";
export const HINT_MAX_CHARS = 400;
export const HINT_INVALID: ApiError = { code: "HINT_INVALID", message: "Chưa tạo được gợi ý cho câu này. Vui lòng thử lại." };

// ---- Đọc bài tập + bài làm theo hợp đồng V1 ----

// `media`: hình/âm thanh học sinh thấy mà model không xem được ("IMAGE", "AUDIO"…).
type Option = { id: string; text: string; correct: boolean };
type SubQuestion = { id: string; kind: "MCQ" | "TFNG" | "FILL"; prompt: string; options: Option[]; answer: string | null; answers: string[]; caseSensitive: boolean };
type Turn = { id: string; student: boolean; text: string; options: Option[] };
type View = { title: string; media: string[]; explanation: string | null } & (
    | { type: "MCQ"; question: string; options: Option[] }
    | { type: "FILL_BLANK"; sentence: string; blanks: { answers: string[]; caseSensitive: boolean }[] }
    | { type: "NUMERIC"; question: string; answer: number; tolerance: number; unit: string | null }
    | { type: ProjectType; task: string }
    | { type: "MATCH"; pairs: { id: string; left: string; right: string }[] }
    | { type: "ORDER"; items: { id: string; text: string }[] }
    | { type: "PASSAGE"; passage: string; questions: SubQuestion[] }
    | { type: "DIALOGUE"; partnerName: string; turns: Turn[] }
);

/** Một tiêu chí moov-app đã chấm trên dự án em nộp (không có file dự án, không có chữ em gõ). */
type Check = { kind: string; name: string; ok: boolean };
type SubAnswer = { optionIds: string[] } | { value: string } | { text: string };
type Answer =
    | { unanswered: true }
    | { selected: string[] }
    | { blanks: string[] }
    | { value: number }
    | { project: { unreadable: boolean; checks: Check[]; used: string[] } }
    | { pairs: Record<string, string> }
    | { itemIds: string[] }
    | { answers: Record<string, SubAnswer> }
    | { choices: Record<string, string> };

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

// App vẽ công thức ở lựa chọn (`$$…$$`); gợi ý viết chữ thường nên so và gửi model bằng chữ thường.
const options = (v: unknown, field: string): Option[] =>
    list(v, field).map((x, i) => {
        const o = obj(x, `${field}[${i}]`);
        return { id: text(o.id, `${field}[${i}].id`), text: displayPlain(text(o.text, `${field}[${i}].text`)), correct: o.correct === true };
    });
/** Có lựa chọn khác chỉ khác chữ hoa ("AaBb"/"aabb"): nhắc lựa chọn kia không phải là lộ đáp án. */
const hasTwin = (o: Option, all: Option[]) => all.some((x) => x !== o && x.text.toLowerCase() === o.text.toLowerCase());
const answerList = (v: unknown, field: string) => list(v, field).map((s, j) => text(s, `${field}[${j}]`));
const uniqueIds = (ids: string[], field: string) => {
    if (new Set(ids).size !== ids.length) throw new Error(`${field} has the same id twice`);
};

function readView(a: HintRequestT["activity"]): View {
    const c = a.content;
    const base = { title: a.title ?? "", media: unseenMedia(c), explanation: displayPlain(optional(c.explanation) ?? "") || null };
    switch (a.type) {
        case "MCQ": {
            const opts = options(c.options, "content.options");
            if (!opts.some((o) => o.correct)) throw new Error("content.options has no correct option");
            return { ...base, type: "MCQ", question: promptText(c.prompt), options: opts };
        }
        case "FILL_BLANK": {
            const blanks = list(c.blanks, "content.blanks").map((x, i) => {
                const b = obj(x, `content.blanks[${i}]`);
                return { answers: answerList(b.answers, `content.blanks[${i}].answers`), caseSensitive: b.caseSensitive === true };
            });
            return { ...base, type: "FILL_BLANK", sentence: text(c.text, "content.text"), blanks };
        }
        case "NUMERIC": {
            if (typeof c.answer !== "number" || !Number.isFinite(c.answer)) throw new Error("content.answer must be a finite number");
            const tolerance = typeof c.tolerance === "number" && c.tolerance >= 0 ? c.tolerance : 0;
            return { ...base, type: "NUMERIC", question: promptText(c.prompt), answer: c.answer, tolerance, unit: optional(c.unit) };
        }
        case "APP_BUILDER":
        case "BLOCK_STAGE":
        case "BLOCK_JR": {
            // Đề lưu ở `prompt` (khối TEXT hay chuỗi, ví dụ của BE) hoặc `task`.
            const task = typeof c.prompt === "string" ? c.prompt : promptText(c.prompt) || (typeof c.task === "string" ? c.task : "");
            if (!task.trim()) throw new Error("content.prompt must have the task text");
            return { ...base, type: a.type, task };
        }
        case "MATCH": {
            const pairs = list(c.pairs, "content.pairs").map((x, i) => {
                const p = obj(x, `content.pairs[${i}]`);
                return { id: text(p.id, `content.pairs[${i}].id`), left: text(p.left, `content.pairs[${i}].left`), right: text(p.right, `content.pairs[${i}].right`) };
            });
            uniqueIds(pairs.map((p) => p.id), "content.pairs");
            return { ...base, type: "MATCH", pairs };
        }
        case "ORDER": {
            const items = list(c.items, "content.items").map((x, i) => {
                const it = obj(x, `content.items[${i}]`);
                return { id: text(it.id, `content.items[${i}].id`), text: text(it.text, `content.items[${i}].text`) };
            });
            uniqueIds(items.map((it) => it.id), "content.items");
            return { ...base, type: "ORDER", items };
        }
        case "PASSAGE": {
            const questions = list(c.questions, "content.questions").map((x, i): SubQuestion => {
                const q = obj(x, `content.questions[${i}]`);
                const f = `content.questions[${i}]`;
                const out = { id: text(q.id, `${f}.id`), prompt: text(q.prompt, `${f}.prompt`), options: [] as Option[], answer: null as string | null, answers: [] as string[], caseSensitive: q.caseSensitive === true };
                if (q.kind === "MCQ") {
                    out.options = options(q.options, `${f}.options`);
                    if (!out.options.some((o) => o.correct)) throw new Error(`${f}.options has no correct option`);
                    return { ...out, kind: "MCQ" };
                }
                if (q.kind === "TFNG") {
                    if (q.answer !== "TRUE" && q.answer !== "FALSE" && q.answer !== "NOT_GIVEN") throw new Error(`${f}.answer must be TRUE, FALSE or NOT_GIVEN`);
                    return { ...out, kind: "TFNG", answer: q.answer };
                }
                if (q.kind === "FILL") return { ...out, kind: "FILL", answers: answerList(q.answers, `${f}.answers`) };
                throw new Error(`${f}.kind must be MCQ, TFNG or FILL`);
            });
            uniqueIds(questions.map((q) => q.id), "content.questions");
            const passage = promptText(c.blocks);
            if (!passage.trim()) throw new Error("content.blocks must have the passage text");
            return { ...base, type: "PASSAGE", passage, questions };
        }
        case "DIALOGUE": {
            const turns = list(c.turns, "content.turns").map((x, i): Turn => {
                const t = obj(x, `content.turns[${i}]`);
                const student = t.speaker === "STUDENT";
                if (!student && t.speaker !== "PARTNER") throw new Error(`content.turns[${i}].speaker must be PARTNER or STUDENT`);
                const opts = student ? options(t.options, `content.turns[${i}].options`) : [];
                if (student && !opts.some((o) => o.correct)) throw new Error(`content.turns[${i}].options has no correct option`);
                return { id: text(t.id, `content.turns[${i}].id`), student, text: typeof t.text === "string" ? t.text : "", options: opts };
            });
            uniqueIds(turns.map((t) => t.id), "content.turns");
            if (!turns.some((t) => t.student)) throw new Error("content.turns has no STUDENT turn");
            return { ...base, type: "DIALOGUE", partnerName: typeof c.partnerName === "string" ? c.partnerName : "", turns };
        }
        default:
            // HINT_TYPES chặn trước; loại mới quên viết nhánh thì báo rõ thay vì đọc nhầm thành NUMERIC (BE L6).
            throw new Error(`unsupported activity type ${a.type}`);
    }
}

const record = (v: unknown, field: string): Record<string, unknown> => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${field} must be an object`);
    return v as Record<string, unknown>;
};

function readAnswer(v: View, a: Record<string, unknown>): Answer {
    switch (v.type) {
        case "MCQ": {
            const ids = new Set(v.options.map((o) => o.id));
            const selected = list(a.selected, "student_answer.selected").map((s, i) => text(s, `student_answer.selected[${i}]`));
            if (selected.some((s) => !ids.has(s))) throw new Error("student_answer.selected has an id that is not an option");
            return { selected: [...new Set(selected)] };
        }
        case "FILL_BLANK": {
            const blanks = list(a.blanks, "student_answer.blanks").map((s, i) => text(s, `student_answer.blanks[${i}]`).slice(0, 200));
            if (blanks.length !== v.blanks.length) throw new Error(`student_answer.blanks must have ${v.blanks.length} entries`);
            return { blanks };
        }
        case "NUMERIC":
            if (typeof a.value !== "number" || !Number.isFinite(a.value)) throw new Error("student_answer.value must be a finite number");
            return { value: a.value };
        case "APP_BUILDER":
        case "BLOCK_STAGE":
        case "BLOCK_JR": {
            const p = record(a.project, "student_answer.project");
            const raw = Array.isArray(p.checks) ? p.checks : null;
            if (!raw || raw.length > 100) throw new Error("student_answer.project.checks must be an array of at most 100 checks");
            const checks = raw.map((x, i) => {
                const c = obj(x, `student_answer.project.checks[${i}]`);
                if (typeof c.ok !== "boolean") throw new Error(`student_answer.project.checks[${i}].ok must be a boolean`);
                return { kind: text(c.kind, `student_answer.project.checks[${i}].kind`).slice(0, 40), name: text(c.name, `student_answer.project.checks[${i}].name`).slice(0, 100), ok: c.ok };
            });
            // Khối/thành phần em đã dùng: chỉ là tên loại (opcode, Button…), không phải chữ em gõ.
            const opcodes = p.opcodes && typeof p.opcodes === "object" && !Array.isArray(p.opcodes) ? Object.keys(p.opcodes) : [];
            const names = (x: unknown) => (Array.isArray(x) ? x.filter((y): y is string => typeof y === "string") : []);
            const used = [...new Set([...opcodes, ...names(p.componentTypes), ...names(p.events)])].slice(0, 60).map((s) => s.slice(0, 60));
            if (p.unreadable !== true && !checks.length) throw new Error("student_answer.project.checks is empty");
            return { project: { unreadable: p.unreadable === true, checks, used } };
        }
        case "MATCH": {
            const raw = record(a.pairs, "student_answer.pairs");
            const ids = new Set(v.pairs.map((p) => p.id));
            const pairs: Record<string, string> = {};
            for (const [left, right] of Object.entries(raw)) {
                if (!ids.has(left) || typeof right !== "string" || !ids.has(right)) throw new Error("student_answer.pairs must map pair ids to pair ids");
                pairs[left] = right;
            }
            return { pairs };
        }
        case "ORDER": {
            const itemIds = list(a.itemIds, "student_answer.itemIds").map((s, i) => text(s, `student_answer.itemIds[${i}]`));
            const ids = v.items.map((it) => it.id);
            if (itemIds.length !== ids.length || new Set(itemIds).size !== ids.length || itemIds.some((id) => !ids.includes(id))) {
                throw new Error("student_answer.itemIds must list every item id once");
            }
            return { itemIds };
        }
        case "PASSAGE": {
            const raw = record(a.answers, "student_answer.answers");
            const answers: Record<string, SubAnswer> = {};
            for (const q of v.questions) {
                const x = raw[q.id];
                if (x == null) continue; // câu chưa trả lời = sai
                const o = record(x, `student_answer.answers.${q.id}`);
                if (q.kind === "MCQ") {
                    const ids = answerList(o.optionIds, `student_answer.answers.${q.id}.optionIds`);
                    if (ids.some((id) => !q.options.some((op) => op.id === id))) throw new Error(`student_answer.answers.${q.id}.optionIds has an id that is not an option`);
                    answers[q.id] = { optionIds: [...new Set(ids)] };
                } else if (q.kind === "TFNG") answers[q.id] = { value: text(o.value, `student_answer.answers.${q.id}.value`).slice(0, 20) };
                else answers[q.id] = { text: text(o.text, `student_answer.answers.${q.id}.text`).slice(0, 200) };
            }
            return { answers };
        }
        case "DIALOGUE": {
            const raw = record(a.choices, "student_answer.choices");
            const choices: Record<string, string> = {};
            for (const t of v.turns.filter((x) => x.student)) {
                const id = raw[t.id];
                if (id == null) continue;
                if (typeof id !== "string" || !t.options.some((o) => o.id === id)) throw new Error(`student_answer.choices.${t.id} is not an option of that turn`);
                choices[t.id] = id;
            }
            return { choices };
        }
    }
}

/** Bàn phím iPhone, iPad đổi ' và " thành dấu cong; app coi là một (ActivityScorer, 27/12). */
const straight = (s: string) => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
const norm = (s: string, caseSensitive: boolean) => {
    const t = straight(s).normalize("NFC").trim().replace(/\s+/g, " ");
    return caseSensitive ? t : t.toLowerCase();
};
const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

function subCorrect(q: SubQuestion, a: SubAnswer | undefined): boolean {
    if (!a) return false;
    if (q.kind === "MCQ") return "optionIds" in a && sameSet(a.optionIds, q.options.filter((o) => o.correct).map((o) => o.id));
    if (q.kind === "TFNG") return "value" in a && a.value.trim().toUpperCase().replace(/[\s-]+/g, "_") === q.answer;
    return "text" in a && q.answers.some((ans) => norm(ans, q.caseSensitive) === norm(a.text, q.caseSensitive));
}

/**
 * Chấm tất định theo luật hợp đồng (moov-app ActivityScorer). Trả phần sai (rỗng = học sinh làm đúng).
 * `wrong`: id phần sai của các loại mới (cặp MATCH theo id bên trái, mục ORDER đứng sai chỗ, câu con PASSAGE, lượt DIALOGUE,
 * vị trí tiêu chí dự án chưa đạt); `focus`: phần gợi ý nói tới (mỗi gợi ý một chỗ).
 */
export function gradeAnswer(v: View, a: Answer, focusId?: string | null) {
    const out = { wrongOptions: [] as string[], missedOptions: [] as string[], wrongBlanks: [] as number[], wrongValue: false, wrong: [] as string[], focus: null as string | null };
    if ("unanswered" in a) {
        // Chưa nộp bài (gợi ý xin trước): mọi phần còn phải làm, không có chỗ sai cụ thể nào.
        if (v.type === "MCQ") out.missedOptions = v.options.filter((o) => o.correct).map((o) => o.id);
        else if (v.type === "FILL_BLANK") out.wrongBlanks = v.blanks.map((_, i) => i + 1);
        else if (v.type === "NUMERIC") out.wrongValue = true;
        // Mọi cặp, mục, câu, lượt đều còn phải làm: chốt chống lộ đáp án (findLeak) chặn đủ cả bài.
        else if (v.type === "MATCH") out.wrong = v.pairs.map((p) => p.id);
        else if (v.type === "ORDER") out.wrong = v.items.map((it) => it.id);
        else if (v.type === "PASSAGE") out.wrong = v.questions.map((q) => q.id);
        else if (v.type === "DIALOGUE") out.wrong = v.turns.filter((t) => t.student).map((t) => t.id);
    } else if (v.type === "MCQ" && "selected" in a) {
        out.wrongOptions = a.selected.filter((id) => !v.options.find((o) => o.id === id)?.correct);
        out.missedOptions = v.options.filter((o) => o.correct && !a.selected.includes(o.id)).map((o) => o.id);
    } else if (v.type === "FILL_BLANK" && "blanks" in a) {
        v.blanks.forEach((b, i) => {
            const given = norm(a.blanks[i] ?? "", b.caseSensitive);
            if (!b.answers.some((ans) => norm(ans, b.caseSensitive) === given)) out.wrongBlanks.push(i + 1);
        });
    } else if (v.type === "NUMERIC" && "value" in a) {
        out.wrongValue = Math.abs(a.value - v.answer) > v.tolerance;
    } else if ("project" in a) {
        // Dự án moov-app không đọc được (luật mới chặt hơn lúc nộp): server nói em mở lại rồi lưu, không gọi model.
        out.wrong = a.project.unreadable ? ["unreadable"] : a.project.checks.flatMap((c, i) => (c.ok ? [] : [String(i)]));
    } else if (v.type === "MATCH" && "pairs" in a) {
        out.wrong = v.pairs.filter((p) => a.pairs[p.id] !== p.id).map((p) => p.id);
    } else if (v.type === "ORDER" && "itemIds" in a) {
        out.wrong = v.items.filter((it, i) => a.itemIds[i] !== it.id).map((it) => it.id);
    } else if (v.type === "PASSAGE" && "answers" in a) {
        out.wrong = v.questions.filter((q) => !subCorrect(q, a.answers[q.id])).map((q) => q.id);
    } else if (v.type === "DIALOGUE" && "choices" in a) {
        out.wrong = v.turns.filter((t) => t.student && !t.options.find((o) => o.id === a.choices[t.id])?.correct).map((t) => t.id);
    }
    out.focus = focusId && out.wrong.includes(focusId) ? focusId : (out.wrong[0] ?? null);
    return out;
}
type Grade = ReturnType<typeof gradeAnswer>;
const isCorrect = (g: Grade) => !g.wrongOptions.length && !g.missedOptions.length && !g.wrongBlanks.length && !g.wrongValue && !g.wrong.length;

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

// Từ bất quy tắc, trợ động từ, đại từ hay điền nhầm dạng. Chỉ cần các nhóm có hai dạng gần giống nhau: "go/went" lệch hẳn nên vốn không bị coi là sai chính tả.
const IRREGULAR = "have has had|do does did done|don't doesn't didn't|isn't aren't wasn't weren't|haven't hasn't hadn't|am is are was were|a an|this these|that those|it its|you your yours|they them their theirs|she her hers|he him his|run ran|come came|become became|give gave given|get got|sit sat|sing sang sung|ring rang rung|swim swam swum|drink drank drunk|begin began begun|write wrote written|ride rode ridden|drive drove driven|rise rose risen|speak spoke spoken|break broke broken|choose chose chosen|wake woke woken|wear wore worn|know knew known|grow grew grown|throw threw thrown|fly flew flown|draw drew drawn|blow blew blown|eat ate eaten|fall fell fallen|keep kept|sleep slept|meet met|feed fed|lead led|leave left|lose lost|build built|send sent|spend spent|lend lent|make made|take took taken|shake shook shaken|find found|hold held|stand stood|win won|shoot shot|hide hid hidden|bite bit bitten|tell told|sell sold|hear heard|say said|pay paid|see saw seen|show showed shown|forget forgot forgotten|man men|woman women|foot feet|tooth teeth|goose geese|knife knives|wife wives|life lives|leaf leaves|wolf wolves|half halves|learn learnt|burn burnt|mean meant|dream dreamt|understand understood|steal stole stolen|freeze froze frozen|tear tore torn|beat beaten|forgive forgave forgiven|sink sank sunk|dig dug|can could|will would|himself herself itself|its it's|rain rainy|wind windy|cloud cloudy|health healthy|luck lucky|noise noisy|sun sunny"
    .split("|").map((g) => g.split(" "));
// Chữ s cuối không phải đuôi thêm vào: "alway" là gõ thiếu chữ.
const NOT_INFLECTED = /^(?:always|perhaps|besides|trousers|scissors|tennis|sometimes|jeans|clothes|glasses|physics|mathematics|christmas)$/;
const ENDINGS = ["ed", "er", "est", "ing", "ly", "s"] as const;
/** Từ gốc tiếng Anh thêm đuôi, viết đúng luật ("write" + ing = "writing", "stop" + ed = "stopped", "study" + s = "studies"). */
function inflect(base: string, ending: (typeof ENDINGS)[number]): string[] {
    const y = /[^aeiou]y$/.test(base);
    if (ending === "s") return [y ? `${base.slice(0, -1)}ies` : /(?:[sxz]|[cs]h)$/.test(base) ? `${base}es` : `${base}s`, ...(base.endsWith("o") ? [`${base}es`] : [])];
    if (ending === "ly") return [y ? `${base.slice(0, -1)}ily` : /[^aeiou]le$/.test(base) ? `${base.slice(0, -1)}y` : `${base}ly`];
    if (ending === "ing") return /[^eoy]e$/.test(base) ? [`${base.slice(0, -1)}ing`] : [`${base}ing`, `${base}${base.at(-1)}ing`];
    if (base.endsWith("e")) return [base + ending.slice(1)];
    return y ? [`${base.slice(0, -1)}i${ending}`] : [base + ending, `${base}${base.at(-1)}${ending}`];
}
/** Hai chữ là hai dạng viết ĐÚNG của cùng một từ ("play"/"plays", "run"/"ran"). "writeing"/"writing", "gos"/"goes" thì không: đó là sai chính tả thật. */
function otherForm(a: string, b: string): boolean {
    if (!/^[a-z']+$/.test(a) || !/^[a-z']+$/.test(b) || NOT_INFLECTED.test(a) || NOT_INFLECTED.test(b)) return false;
    if (IRREGULAR.some((g) => g.includes(a) && g.includes(b))) return true;
    const bases = [a, b].flatMap((w) => [w, ...ENDINGS.flatMap((e) => {
        const cut = w.endsWith(e) ? w.slice(0, -e.length) : "";
        return cut ? [cut, `${cut}e`, cut.replace(/(.)\1$/, "$1"), cut.replace(/i$/, "y"), cut.replace(/ie$/, "y"), cut.replace(/(?<=[sxzoh])e$/, "")] : [];
    })]).filter((w) => w.length >= 3);
    const endingOf = (w: string, base: string) => (w === base ? "" : ENDINGS.find((e) => inflect(base, e).includes(w)));
    return bases.some((base) => {
        const [x, y] = [endingOf(a, base), endingOf(b, base)];
        return x !== undefined && y !== undefined && x !== y;
    });
}

export type NearMiss = "capitalization" | "diacritics" | "spelling" | "place_value" | "digit_order" | "sign";

/** Em viết đúng các từ của đáp án nhưng có từ sai dạng ("have live" ở ô nhận "have lived"). Hai tham số đã qua `norm`. */
function wrongForm(given: string, keys: string[]): boolean {
    const words = (t: string) => t.split(" ");
    const mine = words(given);
    return keys.some((key) => {
        const right = words(key);
        return right.join(" ") !== mine.join(" ") && right.length === mine.length && right.every((w, i) => w === mine[i] || otherForm(mine[i]!, w));
    });
}

/** Kiểu sai gần đúng của 1 ô FILL_BLANK, hoặc null nếu sai hẳn. */
export function blankNearMiss(given: string, answers: string[], caseSensitive: boolean): NearMiss | null {
    const g = norm(given, false);
    if (!g) return null;
    const keys = answers.map((a) => norm(a, false));
    if (caseSensitive && keys.includes(g)) return "capitalization";
    if (keys.some((a) => noMarks(a) === noMarks(g))) return "diacritics";
    // "bé hơn" ở ô nhận "to hơn" là chọn nhầm chiều so sánh, không phải sai chính tả (ô so sánh nhận thêm từ cùng nghĩa từ 22/12).
    if (compareGroup([g])) return null;
    // "play" ở ô nhận "plays", "have live" ở ô nhận "have lived": viết đúng chính tả nhưng sai ngữ pháp. "Kiểm tra lại chính tả" chỉ sai đường (prod 27/12: 11/11 câu) → để model gợi ý.
    if (wrongForm(g, keys)) return null;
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
/** Trước/sau một từ hay một số không được là chữ khác. Chữ Hán không tính: tiếng Trung viết liền, "选苹果吧", "是5" phải bắt được "苹果" và 5. */
const EDGE_L = "(?<!(?!\\p{Script=Han})[\\p{L}\\p{N}])";
const EDGE_R = "(?!(?!\\p{Script=Han})[\\p{L}\\p{N}])";
const NUMBER_RUN = /(?<![\p{L}\p{N}])-?\d+(?:[.,]\d+)*/gu;
const NUMBER_RUN_HAN = new RegExp(`${EDGE_L}-?\\d+(?:[.,]\\d+)*`, "gu");
// Chỉ gợi ý bốn tiếng mới đổi cách tách từ; gợi ý vi, en của bài có chữ Hán giữ nguyên cách cũ (review 29/12).
const numberRun = (language: string) => (newLanguage(language) ? NUMBER_RUN_HAN : NUMBER_RUN);
const hasWord = (hay: string, word: string, caseSensitive: boolean, language: string) =>
    new RegExp(`${newLanguage(language) ? EDGE_L : "(?<![\\p{L}\\p{N}])"}${escapeRe(straight(word).normalize("NFC"))}${newLanguage(language) ? EDGE_R : "(?![\\p{L}\\p{N}])"}`, caseSensitive ? "u" : "iu").test(straight(hay).normalize("NFC"));
/**
 * Mọi số trong chữ: "$\frac{1}{2}$" là 0,5; số tách hàng nghìn đọc theo ngôn ngữ của gợi ý (tiếng Việt "1.000" = 1000, "2,5" = 2,5;
 * tiếng Anh "5,000" = 5000, "2.5" = 2,5); ngôn ngữ khác thì đọc cả hai nghĩa (đọc thừa chỉ làm chặt hơn việc chặn lộ đáp án).
 */
const numbersIn = (s: string, language = "") => {
    const group = language.startsWith("vi") ? "." : language.startsWith("en") ? "," : null;
    return [...s.replace(/\\[dt]?frac\{(\d+)\}\{(\d+)\}/g, (_m, a: string, b: string) => ` ${Number(a) / Number(b)} `).matchAll(numberRun(language))].flatMap((m) => {
        const raw = m[0];
        // Có cả tách nghìn lẫn phần thập phân: "1,000.5" (en), "1.000,5" (vi).
        const mixed = /^-?\d{1,3}([.,])\d{3}(?:\1\d{3})*(?!\1)[.,]\d+$/.exec(raw);
        if (mixed) return group === null || group === mixed[1] ? [Number(raw.split(mixed[1]!).join("").replace(",", "."))] : [];
        const grouped = /^-?\d{1,3}(?:[.,]\d{3})+$/.test(raw);
        const decimal = /^-?\d+(?:[.,]\d+)?$/.test(raw);
        if (grouped && (group === null || !raw.includes(group === "." ? "," : "."))) {
            const asGroup = Number(raw.replace(/[.,]/g, ""));
            return group === null && decimal ? [asGroup, Number(raw.replace(",", "."))] : [asGroup];
        }
        return decimal ? [Number(raw.replace(",", "."))] : [];
    });
};
// Chữ chỉ gồm một số → giá trị đọc theo đúng cách numbersIn đọc gợi ý ("1.000" tiếng Việt là 1000, không phải 1; review 12/12).
const numberValues = (s: string, language: string) => (/^-?\d+(?:[.,]\d+)*$/u.test(s.trim()) ? numbersIn(s.trim(), language) : []);
const compactMath = (s: string) => s.normalize("NFC").replace(/\$/g, "").replace(/\\(?:times|cdot)/giu, "×").replace(/(\d)\s*[xX*]\s*(?=\d)/gu, "$1×").replace(/[−–]/gu, "-").replace(/(\d)\s*[:÷]\s*(?=\d)/gu, "$1÷").replace(/\s+/gu, "");
const namedItem = (hint: string, item: string, language: string) => {
    const values = numberValues(item, language);
    if (values.length) return numbersIn(hint, language).some((n) => values.some((x) => Math.abs(n - x) < 1e-9));
    const math = compactMath(item);
    if (/^[+-]?\d+(?:[.,]\d+)?(?:[+\-×÷:/]\d+(?:[.,]\d+)?)+$/u.test(math)) {
        // "2,5×2" không khớp trong "12,5×2" hay "2,5×2,5".
        return new RegExp(`(?<!\\d)(?<!\\d[.,])${escapeRe(math)}(?![.,]?\\d)`, "u").test(compactMath(hint));
    }
    return has(hint, item, language);
};

/**
 * Gợi ý có nhắc tới đáp án `target` không. Đáp án là số → so giá trị (± tolerance) với mọi số trong gợi ý; là chữ → so cả từ.
 * Bỏ qua khi chính đề bài đã có số/chữ đó (nhắc lại đề không phải lộ đáp án), và chữ 1 ký tự (quá dễ trùng nhầm).
 */
// Số có trong đề vẫn là lộ khi gợi ý chốt nó làm kết quả trong khoảng 3 từ ("kết quả là 10", "= 10"; BE L5).
// Không tính "là"/"is" trần: "Số câu trong bài là 10" là nhắc lại đề (review 12/12).
// Bốn tiếng mới (28/12): so phần chữ ngay trước số ("La réponse est donc 5", "La respuesta correcta es 5", "答案应该是5").
const CONCLUDE_NEW = /(?:^|[^\p{L}])(?:(?:réponse|résultat|total|somme)(?:[\s,]+\p{L}+){0,2}[\s,]+(?:est|c'est|donne)(?:\s+\p{L}+)?|ça fait|cela (?:fait|donne)|égale?|(?:est )?égal à|il reste|(?:respuesta|resultado|total|suma)(?:\s+\p{L}+){0,2}\s+es|es igual a|quedan?|(?:jawaban|hasil|total|sisa)(?:nya)?(?:\s+\p{L}+){0,2}\s+(?:adalah|yaitu)|(?:hasil|jawaban|total|sisa)nya|sama dengan|tersisa)$|(?:^|[.!?:]\s*)c'est$|(?:等于|结果(?:应该|就)?是|答案(?:应该|就)?是|得到|一共[是有]?|总共[是有]?|就是|剩下?|还剩下?)$/iu;
const CONCLUDE = /(?:^|[^\p{L}])(?:=|bằng|kết quả(?: là)?|đáp số(?: là)?|đáp án(?: là)?|sẽ được|sẽ là|được tất cả|tổng cộng|tất cả là|còn lại|equals?|the answer is|answer is|will be|will get|total|altogether)(?![\p{L}])/iu;
function concluded(hint: string, n: number, tolerance: number, language: string): boolean {
    for (const m of hint.matchAll(numberRun(language))) {
        if (!numbersIn(m[0], language).some((x) => Math.abs(x - n) <= Math.max(tolerance, 1e-9))) continue;
        const before = hint.slice(0, m.index).split(/\s+/).slice(-4).join(" ");
        const after = hint.slice(m.index + m[0].length).split(/\s+/).slice(0, 4).join(" ");
        if (CONCLUDE.test(before) || (newLanguage(language) && CONCLUDE_NEW.test(straight(hint.slice(0, m.index)).trimEnd())) || /^\s*(?:\S+\s+)?(?:là|=|is)\s*(?:đáp số|kết quả|đáp án|the answer|the result)/iu.test(after)) return true;
    }
    return false;
}

/** Câu chốt tiếng Trung: "答案是cat", "选苹果吧", "应该填“大”". Sau đáp án phải hết chữ số, chữ Latin; đáp án một chữ thì phải hết cụm ("填大一点" không phải). */
const statesZh = (hint: string, t: string) => new RegExp(`(?:答案(?:应该|就)?是|选择?|填)\\s*["“「『]?\\s*${escapeRe(straight(t))}${t.length > 1 ? EDGE_R : '(?=\\s*(?:["”」』，。！？,.!?吧哦呢]|$))'}`, "iu").test(straight(hint));

function mentions(hint: string, target: string | number, visible: string, caseSensitive = false, tolerance = 0, language = ""): boolean {
    const values = typeof target === "number" ? [target] : numberValues(target, language);
    if (values.length) {
        return values.some((n) => {
            const near = (s: string) => numbersIn(s, language).some((x) => Math.abs(x - n) <= Math.max(tolerance, 1e-9));
            return near(hint) && (!near(visible) || concluded(hint, n, tolerance, language));
        });
    }
    const t = String(target).trim();
    // Tiếng Trung: một chữ đã là một từ ("大"), và đề có sẵn lựa chọn thì câu chốt vẫn là lộ.
    if (newLanguage(language) === "zh" && statesZh(hint, t)) return true;
    return t.length >= 2 && (hasWord(hint, t, caseSensitive, language) && !hasWord(visible, t, caseSensitive, language));
}

// Chữ chỉ tiếng Việt có (é, à… cũng có trong "café", tiếng Pháp).
// So trên NFD: đ, dấu trăng, móc (ơ ư), nặng, hỏi gần như chỉ tiếng Việt có (bản NFC liệt kê từng chữ bỏ sót "ố", "ớ"; review 12/12).
const VI_ONLY = /đ|Đ|\u0306|\u031B|\u0323|\u0309/u;
/** Gợi ý ngôn ngữ khác mà viết tiếng Việt (eval 12/12: bài nối từ en↔vi, language "en" ra gợi ý tiếng Việt); chữ trong ngoặc là trích nội dung bài. */
export function vietnameseProblem(hint: string, language: string): string | null {
    if (primaryLang(language) === "vi") return null;
    // "Regarde l'ordre… «đỏ»": dấu nháy đơn của tiếng Pháp không phải ngoặc.
    const own = newLanguage(language) ? withoutQuotes(hint) : hint.replace(/(['"‘“])[^'"‘’“”]*['"’”]/gu, " ");
    return VI_ONLY.test(own.normalize("NFD")) ? `the hint is in Vietnamese; write it in ${languageName(language)}, quoting words of the exercise only when needed` : null;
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

// Có nhắc tới chữ `s` (cả cụm, không phân biệt hoa/thường; 1 ký tự thì bỏ: quá dễ trùng nhầm).
const has = (hint: string, s: string, language: string) => s.trim().length >= 2 && hasWord(hint, s.trim(), false, language);
// "con mèo" → "mèo", "the cat" → "cat": gợi ý hay bỏ từ chỉ loại/mạo từ (review 12/12).
const bareNoun = (s: string) => s.trim().replace(/^(?:con|cái|quả|chiếc|cây|bông|tấm|the|a|an)\s+/iu, "");
const sentences = (s: string) => s.split(/(?<=[.!?;])\s+|\n+/u);
const ORDINAL = /(?:bước|vị trí|thứ tự|ô|việc)\s*(?:số\s*|thứ\s*)?\d+|thứ\s+(?:\d+|hai|ba|tư|năm|sáu|bảy|tám|chín|mười)(?![\p{L}])|\b(?:step|position|place|number)\s+\d+|\b(?:second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|\d+(?:st|nd|rd|th))\b/iu;
const SEQUENCE = /(?<![\p{L}])(?:trước|sau|rồi|tiếp theo|tiếp đến|kế tiếp|lên trên|xuống dưới|phía trên|phía dưới|bên trên|bên dưới|then|before|after|next|followed|above|below|on top of|underneath)(?![\p{L}])/iu;
const FIRST_LAST = /(?<![\p{L}])(?:đầu tiên|trước tiên|cuối cùng|sau cùng|đầu câu|cuối câu|đứng đầu|đứng cuối|trên cùng|dưới cùng|first|last|finally|beginning|start|end|(?:at|to) the (?:top|bottom)|(?:above|below) (?:everything|all|the (?:others|rest)))(?![\p{L}])/iu;
// "Đặt nó ở vị trí 1", "Try putting it first" (review 12/12: chỉ vị trí bằng đại từ, không nêu tên mục).
const PLACE_IT = /(?<![\p{L}])(?:đặt|để|xếp|đưa|chuyển|put|place|move|putting|placing|moving)\s+(?:nó|bước (?:này|đó)|việc (?:này|đó)|từ (?:này|đó)|it|this|that)(?![\p{L}])[^.?!]{0,30}?(?:đầu|cuối|lên trước|xuống sau|trên cùng|dưới cùng|first|last|beginning|start|end|front|top|bottom)(?![\p{L}])/iu;
// "Hai bước đầu bị đổi chỗ cho nhau" = nói luôn cách sửa (eval 12/12).
// Vị trí nói qua đại từ: "It belongs at the top", "Bước này nên đứng đầu" (review 12/12).
const IT_GOES = /(?<![\p{L}])(?:nó|bước (?:này|đó)|việc (?:này|đó)|từ (?:này|đó)|it|this (?:one|step|item|word)|that (?:one|step|item|word))\s+(?:(?:phải|nên|cần)\s+(?:đứng|xếp|ở)|goes|belongs|should (?:go|be|come)|must (?:go|be|come)|comes)\s+(?:(?:ở|at|in|to)\s+)?(?:the\s+(?:very\s+)?)?(?:đầu|cuối|trên cùng|dưới cùng|first|last|top|bottom|beginning|end|start|front)(?![\p{L}])/iu;
const SWAPPED = /(?<![\p{L}])(?:đổi chỗ|hoán đổi|đảo chỗ|đảo ngược|swapp?(?:ed)?|switched|the wrong way round)(?![\p{L}])/iu;
const TFNG_VERDICT = /\b(?:true|false|not[\s_-]*given)\b|(?<![\p{L}])(?:bài(?: đọc)?|đoạn văn|tác giả)\s+(?:có|không|chưa)\s+(?:hề\s+)?(?:nói|nhắc|đề cập|viết)|không có thông tin|không được (?:nhắc|nói|đề cập)|(?:câu|ý) (?:này|đó) (?:đúng|sai)(?![\p{L}])/iu;
const words = (s: string) => s.normalize("NFC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
/** Gợi ý chép ≥ 7 từ liền nhau của bài đọc mà câu hỏi không có sẵn (BE: không trích câu chứa đáp án). */
function quotesPassage(hint: string, passage: string, visible: string): boolean {
    const h = words(hint);
    const p = ` ${words(passage).join(" ")} `;
    const seen = ` ${words(visible).join(" ")} `;
    for (let i = 0; i + 7 <= h.length; i++) {
        const run = ` ${h.slice(i, i + 7).join(" ")} `;
        if (p.includes(run) && !seen.includes(run)) return true;
    }
    return false;
}
/**
 * Đề chép sẵn lựa chọn đúng ("Trong câu "Mẹ nấu cơm", từ nào chỉ hoạt động?", đề liệt kê các câu lựa chọn): `mentions`/`describes` coi đó là nhắc lại đề nên không bắt.
 * Chữ riêng của lựa chọn đúng (không có ở lựa chọn khác, ở phần đề ngoài các lựa chọn; bỏ chữ số) mà gợi ý viết ngoài đoạn chép lại đề ≥ 3 từ liền nhau = lộ
 * (prod 26/12: "cơm là vật được nấu ra", "Câu nào kể bạn Mai có tính nết gì?", "(to, nhỏ, nhanh...)" cho "Con voi rất to lớn.").
 */
// Gợi ý nào cũng dùng: gọi em/bạn, từ chỉ loại ("con", "quả"), hư từ, lời dặn ("xem", "làm gì", "từ chỉ", "read", "look"). Chỉ lựa chọn đúng có chúng ("Em đọc sách.") thì vẫn không tính là chữ riêng, kẻo gợi ý nào cũng bị chặn.
// "to" chỉ là hư từ trong gợi ý tiếng Anh: tiếng Việt là "to lớn".
const COMMON_WORDS = new Set("em bạn con cái quả chiếc cây bông tấm là và có của đang đã sẽ được không này đó thì với cho các những một nhé ai gì nào làm chỉ xem you your it is are am the an of and or in on at this that my do does be what which who read look see find".split(" "));
// "Em đọc lại/kỹ/to/từng câu" là lời dặn, không phải nêu đáp án "đọc" (đáp án hay gặp nhất của câu từ chỉ hoạt động: 12/70 câu đêm 25/12).
const READ_NEXT = new Set(["lại", "kỹ", "kĩ", "thầm", "to", "từng", "các", "câu", "đề", "bài"]);
function namesCopiedOption(hint: string, visible: string, right: Option, others: Option[], language: string): boolean {
    const question = visible.normalize("NFC").replace(/\*\*/g, "");
    // Bỏ dấu câu, emoji hai đầu ("📖 đọc sách", "Con voi rất to lớn 🐘").
    const bare = (o: Option) => o.text.normalize("NFC").replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
    if (!has(question, bare(right), language)) return false;
    // Bỏ chỗ khớp CUỐI của từng lựa chọn: "Trong câu "Ông câu cá"" thì chữ "câu" của đề vẫn ở lại phần đề.
    const stem = [right, ...others].reduce((q, o) => {
        const m = bare(o) ? [...q.matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(bare(o))}(?![\\p{L}\\p{N}])`, "giu"))].at(-1) : undefined;
        return m ? `${q.slice(0, m.index)} ${q.slice(m.index + m[0].length)}` : q;
    }, question);
    const seen = new Set([stem, ...others.map((o) => o.text)].flatMap((t) => [...tokens(t)]));
    const english = primaryLang(language) === "en";
    const only = [...tokens(right.text)].filter((w) => !seen.has(w) && !/^\d/u.test(w));
    const common = (w: string) => COMMON_WORDS.has(w) || (english && w === "to");
    // Chữ chung mà gợi ý đặt trong ngoặc ('Từ "làm" chỉ hoạt động.', "The verb is 'read'.") là nêu đáp án.
    const quoted = (w: string) => new RegExp(`["'“‘]\\s*${escapeRe(w)}\\s*["'”’]`, "iu").test(hint.normalize("NFC"));
    if (only.some((w) => common(w) && quoted(w))) return true;
    const own = only.filter((w) => !common(w));
    if (!own.length) return false;
    const h = words(hint);
    const q = ` ${words(question).join(" ")} `;
    const r = ` ${words(right.text).join(" ")} `;
    const copied = h.map(() => false);
    // Đoạn chép lại đề nằm trọn trong lựa chọn đúng (trích nguyên câu "Bạn Mai rất chăm chỉ") không được tha.
    for (let i = 0; i + 3 <= h.length; i++) {
        const run = ` ${h.slice(i, i + 3).join(" ")} `;
        if (q.includes(run) && !r.includes(run)) copied.fill(true, i, i + 3);
    }
    return h.some((w, i) => !copied[i] && own.includes(w) && !(w === "đọc" && READ_NEXT.has(h[i + 1] ?? "")));
}
function optionLeak(hint: string, opts: Option[], visible: string, language: string, chosen: string[] = []): string | null {
    const right = opts.filter((o) => o.correct && !chosen.includes(o.id));
    if (right.some((o) => mentions(hint, o.text, visible, hasTwin(o, opts), 0, language))) return "the hint names the correct option; remove it and guide the student without naming it";
    const others = [visible, ...opts.filter((o) => !o.correct).map((o) => o.text)];
    if (quotesOption(hint, right, others, language)) return "the hint quotes part of the correct reply; never quote any part of it";
    return right.some((o) => describes(hint, o.text, others))
        ? "the hint describes the correct option in other words; say only why the student's choice does not fit, without describing the right one"
        : null;
}

/** Tên trên khối/thành phần cho opcode hay "Button.Click"; null khi bảng chưa có (gợi ý nói theo đề). */
export function displayName(name: string, type: ProjectType): { vi: string; en: string } | null {
    if (type !== "APP_BUILDER") return BLOCK_NAMES[name] ?? null;
    const [comp, event] = name.split(".");
    const c = APP_NAMES[comp ?? ""];
    if (!event) return c ?? null;
    const e = APP_NAMES[event];
    return c && e ? { vi: `khối "${e.vi}" của ${c.vi}`, en: `the "${c.en}.${event}" event block` } : null;
}

/** Bài dự án: id khối thô và kể nhiều khối còn thiếu một lúc. */
// Một vế câu bảo kéo/thả KHỐI tới sân khấu; "kéo khối vào vùng lập trình để mèo hiện lên sân khấu", "kéo nhân vật ra sân khấu" là đúng (review 16/12).
const STAGE_DROP = [/(?<!\p{L})(?:kéo|thả|drag|drop)(?!\p{L})/iu, /(?<!\p{L})(?:khối|block|nó|it)(?!\p{L})/iu, /(?<!\p{L})(?:ra|lên|vào|sang|tới|to|onto|into)\s+(?:the\s+)?(?:sân\s+khấu|stage)(?!\p{L})/iu];
const CODE_AREA = /vùng\s+lập\s+trình|code\s+area/iu;

function projectLeak(hint: string, p: PreparedHint): string | null {
    if (!("project" in p.answer)) return null;
    const { checks, used } = p.answer.project;
    const vi = primaryLang(p.input.language) === "vi";
    const ids = [...checks.map((c) => c.name), ...used];
    const raw = /\b(?:motion|looks|sound|event|control|sensing|operator|data|pen)_[a-z_]+\b/u.exec(hint)?.[0]
        ?? ids.find((id) => /^[a-z]+$/.test(id) && id in BLOCK_NAMES && (vi || JR_IDS.test(id) ? hasWord(hint, id, false, p.input.language) : new RegExp(`['"\`‘“]${id}['"\`’”]`, "u").test(hint)));
    if (raw) return `the hint writes the block id "${raw}"; call the block by the words on it instead`;
    // Bậc 3 hay bảo "kéo khối … ra sân khấu" (live 16/12: 3/28): khối thả vào vùng lập trình, sân khấu chỉ hiện nhân vật.
    if (p.view.type !== "APP_BUILDER" && hint.split(/[,;.!?\n]|(?<!\p{L})(?:để|rồi|sau đó|so|then)(?!\p{L})/iu).some((c) => STAGE_DROP.every((re) => re.test(c)) && !CODE_AREA.test(c))) {
        return vi ? 'blocks go into the code area ("vùng lập trình"), never onto the stage ("sân khấu"), which only shows the characters'
            : "blocks go into the code area, never onto the stage, which only shows the characters";
    }
    if (p.input.hint_level < 3) {
        const missing = checks.filter((c) => !c.ok && /^(?:BLOCK|EVENT|component|event)$/.test(c.kind));
        const named = missing.filter((c) => {
            const n = displayName(c.name, p.view.type as ProjectType);
            // "di chuyển … bước": mọi mảnh quanh "…" đều có trong gợi ý.
            const low = hint.toLowerCase();
            return [n?.vi, n?.en, LEGACY_BLOCK_LABELS[c.name]?.vi, LEGACY_BLOCK_LABELS[c.name]?.en, c.name].some((x) => x && x.length >= 3 && x.toLowerCase().split("…").map((y) => y.trim()).filter(Boolean).every((y) => low.includes(y)));
        });
        if (named.length >= 2) return "the hint names several missing blocks at once; talk about only one thing the project still needs";
    }
    return null;
}

const COMPARE_ALT = COMPARE_WORDS_ALL.filter((w) => /\p{L}/u.test(w)).sort((a, b) => b.length - a.length).map((w) => w.replace(/ /g, "\\s+")).join("|");
/**
 * Câu hỏi để em tự so sánh ("Nhóm nào ít hơn?", "ít hơn hay nhiều hơn", "which is less than") không lộ đáp án: bỏ khỏi gợi ý trước khi kiểm (prod 22/12: 2/15 lượt 422).
 * Câu khẳng định dùng chữ cùng nhóm ("Vì 3 nhỏ hơn 5, em chọn từ nào?") vẫn là lộ, kể cả chữ server nhận thêm; hỏng 2 lần thì ra câu mẫu (#81), không 422.
 */
// "nào" cách chữ so sánh ≤ 3 chữ ("con vật nào có số lượng ít hơn"; chữ số chặn chuỗi nên "nào … 3 nhỏ hơn 5" vẫn là lộ); "A hay B" cho một số chen giữa ("nhỏ hơn 5 hay lớn hơn 5"). Dấu câu chặn: "Từ nào? Vì 3 nhỏ hơn 5" vẫn là lộ.
const COMPARE_QUESTION = new RegExp(String.raw`(?<!\p{L})(?:nào(?:\s+\p{L}+){0,3}?|which(?:\s+\p{L}+){0,2}?\s+(?:is|are|has|have))\s+(?:${COMPARE_ALT})(?!\p{L})|(?<!\p{L})(?:${COMPARE_ALT})(?:\s+\p{N}+)?\s+(?:hay|or)\s+(?:${COMPARE_ALT})(?!\p{L})`, "giu");

/** Lộ kiểu "khẳng định" ở bốn tiếng mới: chỉ xét câu không phải câu hỏi, bỏ câu bảo em tự tìm, tự nghĩ, tự so ("Cherche la première étape."). */
const LOOK_FOR = /^\s*(?:(?:请|再|你|先)*(?:想一?想|找|看看|比一?比|比较|读)|(?:alors |maintenant )?(?:cherche|trouve|pense|réfléchis|demande-toi|compare|regarde|relis)(?!\p{L})|(?:ahora )?(?:busca|encuentra|piensa|compara|mira|revisa|lee)(?!\p{L})|(?:coba |sekarang )*(?:cari|temukan|pikirkan|bandingkan|lihat|periksa|perhatikan|baca)(?!\p{L}))/iu;
// Nói về câu trả lời của em ("你的答案不对", "Ta réponse est fausse") không phải phán câu của bài; "ta réponse doit être Faux" thì là lộ.
const OWN_ANSWER = /(?:你的?(?:答案|选择|回答)(?![^，。]*(?:应该|要))|(?<!\p{L})(?:(?:ta réponse|ton choix)(?![^,;.!?]*(?:doit|devrait))|tu (?:respuesta|elección|opción)(?![^,;.!?]*(?:debe|debería))|(?:jawaban|pilihan)mu(?![^,;.!?]*(?:harus|seharusnya))))(?:(?!因为|(?<!\p{L})(?:car|parce|puisque|porque|karena|sebab)(?!\p{L}))[^，。,;.!?！？])*/giu;
const NEW_VERDICT = /正确|错误|不对|是[错对]的|(?:没有?|未)(?:提到|提及|提过|说|写|讲)|没有(?:这|任何|相关|关于)[^，。]{0,8}(?:信息|内容)|(?<!\p{L})(?:vrai|fausse?|faux|non mentionné|n'est pas (?:dans le texte|mentionnée?|correcte?|exacte?|vraie?)|phrase est (?:juste|correcte|exacte)|(?:texte|passage|auteur) (?:ne |n')[^.!?]*(?:parle|dit|mentionne|donne|précise|évoque)|verdader[oa]|fals[oa]|(?:no|nunca) (?:se )?(?:menciona|aparece|dice|habla|cuenta)|(?:frase|oración|afirmación) (?:no )?es (?:in)?correcta|(?<!yang )(?:benar|salah)|tidak (?:disebut(?:kan)?|dijelaskan|ada di teks)|(?:teks|bacaan|penulis) (?:tidak|tak|belum|juga tidak)(?: pernah)? (?:menyebut|mengatakan|membahas|menjelaskan|menulis|menceritakan|bercerita|berbicara|bicara|memberi|bilang|ada)\p{L}*|pernyataan (?:itu|ini) (?:tidak )?(?:tepat|keliru))(?!\p{L})/iu;
// "Tu dois mouiller tes mains d'abord": nói luôn việc nào làm trước (đo 28/12).
const NEW_POSITION = /要先|先(?:让|把|放)|最后一步(?:是|才)|交换|互换|对调|反了|颠倒|应该(?:放|排)?在[^，。]{0,8}(?:前|后)|第\s*[一二三四五六七八九十\d]+\s*[步个位]|(?:放在|排在|移到)(?:最前|最后|开头|末尾|前面|后面)|(?<!\p{L})(?:(?:tu dois|il faut)[^,;:]*d'abord|d'abord,? (?:tu|il faut)|il faut [^,;:]*avant (?:de|d'|que)|(?:place|mets)[^,;:]*(?:avant|après)|échang\p{L}*|invers(?:er?|ez?|ée?s?)|doit (?:être|aller|venir) (?:avant|après)|(?:première|deuxième|troisième|quatrième|dernière) (?:étape|place|position)|au début|à la fin|(?:debes|tienes que|hay que)[^,;:]*(?:primero|antes de)|primero (?:debes|tienes|hay)|(?:coloca|pon)[^,;:]*(?:antes|después) de|intercambi\p{L}*|debe (?:ir|estar) (?:antes|después)|(?:primer|segundo|tercer|cuarto|último) (?:paso|lugar)|(?:primera|segunda|tercera|última) posición|al principio|al final|(?:kamu )?harus[^,;:]*(?:dulu|terlebih dahulu)|(?:letakkan|taruh|tempatkan)[^,;:]*(?:sebelum|setelah|sesudah)|tukar(?:kan)?|tertukar|harus (?:di|ada di)?\s?(?:sebelum|setelah|depan|belakang)|(?:langkah|urutan|posisi) (?:pertama|kedua|ketiga|keempat|terakhir)|di awal|di akhir)(?!\p{L})/iu;
// Như FIRST_LAST, SEQUENCE: chỉ lộ khi cùng câu nêu tên mục.
const FIRST_LAST_NEW = /[先首]|第一|最[前后]|开始|开头|末尾|(?<!\p{L})(?:premi(?:er|ère)s?|derni(?:er|ère)s?|d'abord|commen(?:ce|cer|çons)|début|fin|primer[oa]?s?|últim[oa]s?|empieza|comienza|principio|final|pertama|terakhir|dulu|mulai|awal|akhir)(?!\p{L})/iu;
const SEQUENCE_NEW = /[先前后]|然后|接着|(?<!\p{L})(?:avant|après|puis|ensuite|suivie?|suivante?|au-dessus|en dessous|antes|después|luego|seguid[oa]|siguiente|encima|debajo|detrás|delante|sebelum|setelah|sesudah|lalu|kemudian|berikutnya|di atas|di bawah)(?!\p{L})/iu;
/** "Ba từ đầu đều nhấn âm hai": không nêu tên lựa chọn nào mà vẫn loại hết, còn đúng một. */
const NEW_ELIMINATED = /(?:前[两三四]个|其(?:他|余))[^，。]{0,6}都(?!再?(?:读|看|听|念|试|想|比|说|数|写))|(?<!(?<!\p{L})(?:lis|lire|prononce|prononcer|dis|dire|écoute|écouter|compare|comparer|leer|lee|di|decir|escucha|escuchar|comparar|compara|pronuncia|baca|membaca|ucapkan|dengarkan|bandingkan)(?:\s+\p{L}+){0,2}\s+)(?<!\p{L})(?:les (?:deux|trois) (?:premiers|premières|autres)|(?:los|las) (?:dos|tres|otros|otras) (?:primer[oa]s|tres|dos)|(?:dua|tiga) (?:kata|pilihan) (?:pertama|lainnya))(?!\p{L})/iu;
/** Phần đầu đáp án trong ngoặc ('la réponse qui dit "My name is..."') cũng là nêu đáp án. */
const quotesOption = (hint: string, right: Option[], others: string[], language: string) => newLanguage(language) !== null
    && [...hint.matchAll(/["“«「]\s*([^"”»」\n]+?)\s*(?:\.{3}|…)?\s*["”»」]/gu)].map((m) => words(m[1]!).join(" ")).some((q) => q.includes(" ")
        && right.some((o) => ` ${words(o.text).join(" ")} `.includes(` ${q} `)) && !others.some((t) => ` ${words(t).join(" ")} `.includes(` ${q} `)));
/** Các câu khẳng định của gợi ý; rỗng với vi, en (hai tiếng đó có luật riêng). */
const claims = (hint: string, language: string) => (newLanguage(language) ? straight(hint).match(/[^.!?。！？\n]+[.!?。！？]?/gu) ?? [] : []).filter((x) => !/[?？]\s*$/u.test(x));
/** Vế câu là câu hỏi hay để ngỏ ("第一步应该做什么，…", "décide si c'est vrai ou faux"). */
const ASKS = /[¿?？]|什么|哪|几|吗|是否|怎么|对还是错|(?:正确|对)还是|(?<!\p{L})(?:quel(?:le)?s?|lequel|laquelle|qu'est-ce|où|comment|si|vrai ou faux|cuál(?:es)?|qué|dónde|cómo|verdader[oa] o fals[oa]|apa|apakah|mana|bagaimana|benar atau salah)(?!\p{L})/iu;
/**
 * Xét từng vế: "Relis bien : le texte ne parle pas d'un café" có vế đầu bảo đọc lại mà vế sau vẫn phán (review 29/12); "先放“…”，再想下一步是什么？" cũng vậy.
 * Dấu phẩy giữa hai chữ số không tách ("2,5").
 */
// Phán câu Đúng/Sai: "Le texte ne dit pas si/où il y a un café" có chữ hỏi mà vẫn là phán, chỉ tha câu hỏi thật, câu để ngỏ hai khả năng và vế "nếu".
const OPEN = /[¿?？]|是否|对还是错|(?:正确|对)还是|(?<!\p{L})(?:vrai ou faux|verdader[oa] o fals[oa]|benar atau salah)(?!\p{L})|^\s*(?:如果|要是|(?:si|jika|kalau)(?!\p{L}))/iu;
const statements = (hint: string, language: string, skip: RegExp) => (newLanguage(language) ? straight(hint).match(/[^.!?。！？\n]+[.!?。！？]?/gu) ?? [] : [])
    .flatMap((x) => x.split(/[，：；;:](?!\s*还是)|,(?!\d|\s*(?:ou|o|atau)\s)/u)).filter((x) => !LOOK_FOR.test(x) && !skip.test(withoutQuotes(x)));
const asserts = (hint: string, language: string, re: RegExp, skip = ASKS) => statements(hint, language, skip).some((x) => re.test(withoutQuotes(x)));
/** `fixedText`: câu mẫu soạn sẵn, không phụ thuộc đáp án, nên không xét chữ riêng của lựa chọn đúng (đáp án "chậm" trùng chữ "thật chậm" của câu mẫu). */
export function findLeak(hint: string, v: View, g: Grade, language = "", p?: PreparedHint, fixedText = false): string | null {
    switch (v.type) {
        case "MCQ": {
            const visible = `${v.title}\n${v.question}`;
            const named = v.options.find((o) => g.missedOptions.includes(o.id) && mentions(hint, o.text, visible, hasTwin(o, v.options), 0, language));
            if (named) return "the hint names the correct option; remove it and guide the student without naming it";
            const rest = v.options.filter((o) => !g.missedOptions.includes(o.id));
            // Kể tên mọi lựa chọn sai thì còn đúng một lựa chọn ("forget, decide, begin đều nhấn âm hai, từ nào nhấn âm đầu?", prod 27/12: 9/26 câu trọng âm, phát âm).
            if (g.missedOptions.length === 1 && rest.length >= 2 && rest.every((o) => /\p{L}{3}/u.test(o.text) && hasWord(hint, o.text.trim(), hasTwin(o, v.options), language))) {
                return "the hint names every option except the correct one, which gives the answer away; name only the student's choice and give a way to test each option";
            }
            if (!fixedText && asserts(hint, language, NEW_ELIMINATED)) return "the hint rules out every option except the correct one; talk only about the student's choice and how to test an option";
            if (!fixedText && v.options.some((o) => g.missedOptions.includes(o.id) && namesCopiedOption(hint, visible, o, rest, language))) {
                return "the hint writes a word that only the correct option has; quote only the question and the student's choice, and say why that choice does not fit";
            }
            return v.options.some((o) => g.missedOptions.includes(o.id) && describes(hint, o.text, [visible, ...rest.map((x) => x.text)]))
                ? "the hint describes the correct option in other words; say only why the student's choice does not fit, without describing the right one"
                : null;
        }
        case "FILL_BLANK": {
            // Khung từ cho sẵn (`withWordBox`) có mọi đáp án: chữ trong đó không phải "đề đã nói ra", nêu tên một từ vẫn là lộ.
            const visible = `${v.title}\n${withoutWordBox(v.sentence).replace(/\{\{\d+\}\}/g, " ")}`;
            for (const n of g.wrongBlanks) {
                const b = v.blanks[n - 1];
                const asked = b && compareGroup(b.answers) ? hint.normalize("NFC").replace(COMPARE_QUESTION, " ") : hint;
                const given = b?.answers.find((ans) => mentions(asked, ans, visible, b.caseSensitive, 0, language));
                if (given) return `the hint writes the answer of blank ${n}; remove that word and point at the slip without writing the word`;
                if (b && namesMissingLetter(hint, v.sentence, n, b.answers[0] ?? "", p && "blanks" in p.answer ? p.answer.blanks[n - 1] : "")) return `the hint names a missing letter of blank ${n}; help the student recall the word from its meaning, without naming any missing letter`;
                // Ô âm đầu "{{1}}ợ" đáp án "ch": viết cả chữ "chợ" là lộ âm đầu (live 21/12: "Em thử đọc to từ "chợ"").
                const [, head = "", tail = ""] = v.sentence.match(new RegExp(String.raw`(\p{L}*)\{\{${n}\}\}(\p{L}*)`, "u")) ?? [];
                if ((head || tail) && b?.answers.some((ans) => mentions(hint, head + ans + tail, visible, false, 0, language))) {
                    return `the hint writes the whole word of blank ${n}, which shows the missing letters; describe what the word means without writing it`;
                }
            }
            return null;
        }
        case "NUMERIC":
            return mentions(hint, v.answer, `${v.title}\n${v.question}`, false, v.tolerance, language)
                ? "the hint states the final result; stop one step before it and let the student finish"
                : null;
        case "APP_BUILDER":
        case "BLOCK_STAGE":
        case "BLOCK_JR":
            return p ? projectLeak(hint, p) : null;
        case "MATCH":
            // Cả hai vế ĐÚNG của một cặp em nối sai nằm cùng gợi ý = ghép sẵn đáp án.
            return v.pairs.some((pair) => g.wrong.includes(pair.id) && namedItem(hint, pair.left, language) && ([pair.right, bareNoun(pair.right)].some((r) => namedItem(hint, r, language)) || describes(hint, pair.right, [v.title, ...v.pairs.filter((x) => x.id !== pair.id).map((x) => x.right)])))
                ? "the hint puts an item together with its correct match; name at most the item on the left and let the student find its match"
                : null;
        case "ORDER": {
            if (SWAPPED.test(hint)) return "the hint says which items are swapped, which tells how to fix the order; say only that an item is not in the right place";
            // Vị trí và đầu/cuối xét cả gợi ý: câu sau hay nói bằng đại từ ("Try putting it at the beginning", eval 12/12).
            if (ORDINAL.test(hint) || PLACE_IT.test(hint) || IT_GOES.test(hint) || (!fixedText && asserts(hint, language, NEW_POSITION))) return "the hint says at which position an item goes; say only that an item is in the wrong place";
            const named = v.items.filter((it) => namedItem(hint, it.text, language));
            if (!named.length) return null;
            for (const x of fixedText ? [] : claims(hint, language)) {
                const inX = v.items.filter((it) => namedItem(x, it.text, language));
                const rest = withoutQuotes(x);
                if (v.items.length > 2 && FIRST_LAST_NEW.test(rest) && (inX.includes(v.items[0]!) || inX.includes(v.items.at(-1)!))) return "the hint says which item is first or last; ask the student to find it instead";
                if (SEQUENCE_NEW.test(rest) && v.items.some((it, i) => i > 0 && inX.includes(it) && inX.includes(v.items[i - 1]!))) return "the hint says which step comes right before or after another; let the student work out the order";
            }
            if (ORDINAL.test(hint)) return "the hint says at which position an item goes; say only that an item is in the wrong place";
            if (v.items.length > 2 && FIRST_LAST.test(hint) && (named.includes(v.items[0]!) || named.includes(v.items.at(-1)!))) {
                return "the hint says which item is first or last; ask the student to find it instead";
            }
            for (const s of sentences(hint)) {
                const inS = v.items.filter((it) => namedItem(s, it.text, language));
                if (SEQUENCE.test(s) && v.items.some((it, i) => i > 0 && inS.includes(it) && inS.includes(v.items[i - 1]!))) {
                    return "the hint says which step comes right before or after another; let the student work out the order";
                }
            }
            return null;
        }
        case "PASSAGE": {
            const q = v.questions.find((x) => x.id === g.focus);
            if (!q) return null;
            const visible = `${v.title}\n${q.prompt}\n${q.options.map((o) => o.text).join("\n")}`;
            if (q.kind === "FILL" && q.answers.some((ans) => mentions(hint, ans, q.prompt, q.caseSensitive, 0, language))) {
                return "the hint writes the missing word; point to the part of the passage without writing the word";
            }
            if (q.kind === "MCQ") {
                const selected = p && "answers" in p.answer ? p.answer.answers[q.id] : undefined;
                const chosen = selected && "optionIds" in selected ? selected.optionIds : [];
                const leak = optionLeak(hint, q.options, q.prompt, language, chosen);
                if (leak) return leak;
            }
            // Câu hỏi dẫn dắt "Em tìm xem bài có nhắc tới … không?" là đúng kiểu gợi ý cần (review 12/12); khẳng định mới là lộ.
            const statements = sentences(hint.normalize("NFC")).filter((x) => !/(?:\?|(?<![\p{L}])(?:không|chưa)\s*(?:nhé|nha|nhỉ)?\s*[.!]?)\s*$/iu.test(x.trim()) || /\b(?:true|false|not[\s_-]*given)\b/iu.test(x));
            if (q.kind === "TFNG" && (statements.some((x) => TFNG_VERDICT.test(x)) || (!fixedText && asserts(hint.replace(OWN_ANSWER, " "), language, NEW_VERDICT, OPEN)))) {
                return "the hint gives the verdict (true, false, not given, or whether the passage says it); only send the student to look for that idea in the passage";
            }
            return quotesPassage(hint, v.passage, visible) ? "the hint copies a long piece of the passage; point to where to look in your own words" : null;
        }
        case "DIALOGUE": {
            const i = v.turns.findIndex((t) => t.id === g.focus);
            const t = v.turns[i];
            if (!t) return null;
            return optionLeak(hint, t.options, `${v.title}\n${v.turns.slice(0, i).map((x) => x.text).join("\n")}`, language);
        }
    }
}

/** Kiểu sai gần đúng của ô n. Điền từ của ô khác ("mother" vào ô "father", hay gặp ở bài có khung từ) là đổi chỗ, không phải sai chính tả. */
function blankMissAt(blanks: { answers: string[]; caseSensitive: boolean }[], given: string, n: number): NearMiss | null {
    const b = blanks[n - 1];
    const miss = b ? blankNearMiss(given, b.answers, b.caseSensitive) : null;
    return miss === "spelling" && blanks.some((x) => x !== b && x.answers.some((t) => norm(t, false) === norm(given, false))) ? null : miss;
}

/** Kiểu sai gần đúng khi học sinh chỉ sai đúng 1 chỗ (1 ô hoặc đáp số); MCQ không có. */
/** `allBlanks`: nhiều ô cùng sai một kiểu vẫn tính (câu mẫu dự phòng; bài chính tả 2 ô gõ không dấu trước đây ra 422, eval 09/12). */
function nearMissOf(p: PreparedHint, allBlanks = false): NearMiss | null {
    const { view: v, answer: a, grade: g } = p;
    if (v.type === "NUMERIC" && "value" in a) return numericNearMiss(a.value, v.answer);
    if (v.type === "PASSAGE" && "answers" in a) {
        const q = v.questions.find((x) => x.id === g.focus);
        const given = q && a.answers[q.id];
        return q?.kind === "FILL" && given && "text" in given ? blankNearMiss(given.text, q.answers, q.caseSensitive) : null;
    }
    if (v.type !== "FILL_BLANK" || !("blanks" in a) || (g.wrongBlanks.length !== 1 && !allBlanks)) return null;
    const kinds = new Set(g.wrongBlanks.map((n) => blankMissAt(v.blanks, a.blanks[n - 1] ?? "", n)));
    return kinds.size === 1 ? ([...kinds][0] ?? null) : null;
}

// Tên dấu thanh/dấu chữ, hoặc 1 chữ cái đặt trong ngoặc ('u', "a").
const NAMED_MARK = /dấu\s+(sắc|huyền|hỏi|ngã|nặng|mũ|móc|trăng)|['"‘’“”]\p{L}['"‘’“”]/iu;
// Đuôi từ tiếng Anh nêu thẳng: "add 's'", "thêm đuôi -es". Bậc 3 thì được, gần tới đáp án.
const NAMED_ENDING = /(?<![\p{L}\p{N}])(?:['"‘’“”]-?(?:e?s|e?d|ing|e?r|e?st|ly)['"‘’“”]|-(?:e?s|e?d|ing|er|est|ly)(?!\p{L}))/giu;

/**
 * Sai gần đúng về dấu/chính tả: gợi ý không được nói cụ thể dấu nào, chữ nào. Test thật 2026-11-29: đáp án "lục lạp",
 * học sinh gõ "luc lap" → 2/6 lượt model viết "thêm dấu sắc ở chữ đầu", "có chữ 'u' và 'a'": vừa hé đáp án vừa sai.
 */
export function slipProblem(hint: string, p: PreparedHint): string | null {
    const { view: v, answer: a, grade: g } = p;
    if (p.input.hint_level < 3 && v.type === "FILL_BLANK" && "blanks" in a) {
        const formed = g.wrongBlanks.filter((n) => wrongForm(norm(a.blanks[n - 1] ?? "", false), v.blanks[n - 1]!.answers.map((x) => norm(x, false))));
        const words = formed.flatMap((n) => [a.blanks[n - 1] ?? "", ...v.blanks[n - 1]!.answers]).flatMap((x) => norm(x, false).split(" "));
        // "ran không thêm -ed" hay đuôi đề đã in sẵn ("-ed endings") thì không phải lộ đáp án.
        const named = [...hint.toLowerCase().matchAll(NAMED_ENDING)].map((m) => m[0].replace(/[^a-z]/g, "")).filter((e) => !`${v.title} ${v.sentence}`.toLowerCase().includes(`-${e}`));
        if (named.some((e) => words.some((w) => w.endsWith(e)))) {
            return "the hint says which ending to add, which gives the answer away; ask who or when the sentence is about and what that changes in the word, without naming the ending";
        }
    }
    const miss = nearMissOf(p);
    return (miss === "diacritics" || miss === "spelling") && NAMED_MARK.test(hint)
        ? "the hint names exact tone marks or letters; only ask the student to check the marks or spelling, without saying which"
        : null;
}

const GAP_WORDS = ["", "one|một", "two|hai", "three|ba", "four|bốn|tư", "five|năm", "six|sáu", "seven|bảy", "eight|tám", "nine|chín", "ten|mười"];
const toNumber = (t: string) => (/^\s*-?\d+(?:[.,]\d+)?\s*$/.test(t) ? Number(t.trim().replace(",", ".")) : null);
/**
 * Gợi ý nói đáp án em chọn lệch đáp án đúng bao nhiêu (prod 21/12: "You chose 6, but that is one less than the correct answer") = lộ đáp án.
 * Chỉ xét đúng khoảng lệch (≤ 10) giữa số em chọn/gõ và đáp án; khoảng lệch là số đề cho hay cụm có sẵn trong đề thì thôi.
 */
export function gapLeak(hint: string, p: PreparedHint): string | null {
    const { view: v, answer: a } = p;
    const pairs: [number | null, number | null][] = [];
    if (v.type === "NUMERIC" && "value" in a) pairs.push([a.value, v.answer]);
    if (v.type === "MCQ" && "selected" in a) {
        const right = v.options.filter((o) => o.correct);
        if (right.length === 1) for (const o of v.options) if (a.selected.includes(o.id) && !o.correct) pairs.push([toNumber(o.text), toNumber(right[0]!.text)]);
    }
    if (v.type === "FILL_BLANK" && "blanks" in a) for (const n of p.grade.wrongBlanks) pairs.push([toNumber(a.blanks[n - 1] ?? ""), toNumber(v.blanks[n - 1]?.answers[0] ?? "")]);
    const visible = (v.type === "FILL_BLANK" ? v.sentence : v.type === "MCQ" || v.type === "NUMERIC" ? v.question : "").normalize("NFC").toLowerCase();
    const text = hint.normalize("NFC").toLowerCase();
    for (const [mine, right] of pairs) {
        const gap = mine === null || right === null ? 0 : Math.abs(mine - right);
        // Khoảng lệch trùng số đề cho ("nhiều hơn Lan 2 quả") thì cụm đó có thể chỉ là nhắc lại đề.
        if (!Number.isInteger(gap) || gap < 1 || gap > 10 || new RegExp(String.raw`(?<![\d.,])${gap}(?![\d]|[.,]\d)`).test(visible)) continue;
        const n = `(?:${gap}|${GAP_WORDS[gap]})`;
        // Tiếng Anh: "N more/less" phải đi với than/from/of hay hết vế ("one more look", "one more step" là câu thường; review 21/12).
        // Tiếng Việt: phải nói so với đáp án ("hơn đáp án (đúng) 1") hoặc em là chủ ngữ ("em thừa 2"): "nhiều hơn một viên", "con kém ba", "kém năm phút" là câu thường.
        const re = new RegExp(String.raw`(?<![\p{L}\d])(?:off by ${n}|${n} (?:less|more|fewer|lower|higher|smaller|bigger|too many|too few|too high|too low|too big|too small|away|short)(?=\s+(?:than|from|of)(?!\p{L})|\s*(?:[.,!?;:)]|$))|(?:(?:em|bạn)\s+(?:(?:đang|bị|còn|đã)\s+)?(?:thừa|thiếu|lệch|dư)|(?:thừa|thiếu|lệch|hơn|kém|dư)\s+(?:đáp án|kết quả|số đúng)(?:\s+đúng)?)\s+${n})(?![\p{L}\d])(?!\s*(?:time|try|chút|ít|xíu|tí|lần|bước|chữ|ý|phần|điều)(?!\p{L}))`, "u");
        if (newLanguage(p.input.language) && new RegExp(String.raw`(?:多|(?<!至)少|差)了?\s*${gap}(?!\d)|(?<![\p{L}\d])(?:(?:il te manque|il y a|tu as) ${gap} (?:de trop|de moins|de plus)|il te manque ${gap}|te (?:sobran?|faltan?) ${gap}|(?:kelebihan|kekurangan|lebih|kurang) ${gap})(?!\d)`, "u").test(text)) return "the hint says how far the student's answer is from the correct one; never state that difference";
        const m = text.match(re);
        if (m && !visible.includes(m[0])) return "the hint says how far the student's answer is from the right one, which gives the answer away; only ask the student to count or work it out again";
    }
    return null;
}

// "vi-VN" → "vi" (schema nhận mã tới 10 ký tự).
const primaryLang = (code: string) => code.toLowerCase().split(/[-_]/)[0] ?? "";

// Câu mẫu theo loại bài (BE 10/12): model hỏng 2 lần thì học sinh vẫn có gợi ý an toàn thay vì lỗi 422.
// FILL_BLANK (22/12): bài so sánh "lớn hơn/bé hơn" model hay nói thẳng đáp án cả 2 lượt → câu chung, không nhắc hình (bài có thể không có hình).
// Câu mẫu cũng qua findLeak: đáp án có thể chính là chữ trong câu mẫu ("câu", "đọc", "read").
const TYPE_TEMPLATES: Record<string, Partial<Record<View["type"] | "unreadable", string>>> = {
    vi: {
        APP_BUILDER: "Em đọc lại đề bài và thử thêm khối còn thiếu nhé.",
        BLOCK_STAGE: "Em đọc lại đề bài và thử thêm khối còn thiếu nhé.",
        BLOCK_JR: "Em đọc lại đề bài và thử thêm khối còn thiếu nhé.",
        MATCH: "Em xem lại từng cặp đã nối, cặp nào chưa hợp nhau thì thử nối lại nhé.",
        ORDER: "Em nghĩ xem việc nào phải làm trước tiên, rồi xếp lại từng bước nhé.",
        PASSAGE: "Em đọc lại đoạn trong bài nói về ý của câu hỏi này rồi so thật kỹ nhé.",
        DIALOGUE: "Em đọc lại câu bạn vừa nói và chọn câu trả lời đúng điều bạn ấy hỏi nhé.",
        FILL_BLANK: "Em đọc lại cả câu, xem các chữ và số quanh chỗ trống rồi thử lại nhé.",
        MCQ: "Em đọc lại câu hỏi thật chậm, rồi xét từng lựa chọn xem có đúng điều câu hỏi hỏi không nhé.",
        unreadable: "Em mở lại dự án của mình, bấm Lưu rồi bấm Gợi ý lần nữa nhé.",
    },
    en: {
        APP_BUILDER: "Read the task again and try adding the missing block.",
        BLOCK_STAGE: "Read the task again and try adding the missing block.",
        BLOCK_JR: "Read the task again and try adding the missing block.",
        MATCH: "Look at each pair you made again; if two do not go together, try another match.",
        ORDER: "Think about what has to happen first, then put the steps in order one by one.",
        PASSAGE: "Read the part of the passage about this question again and compare carefully.",
        DIALOGUE: "Read what your partner just said again and pick the reply that answers it.",
        FILL_BLANK: "Read the whole sentence again, look at the words and numbers around the blank, then try again.",
        MCQ: "Read the question again slowly, then check each option against what the question asks.",
        unreadable: "Open your project again, save it, then tap Hint again.",
    },
    zh: {
        APP_BUILDER: "再读一遍题目，试着加上还缺的那个积木吧。",
        BLOCK_STAGE: "再读一遍题目，试着加上还缺的那个积木吧。",
        BLOCK_JR: "再读一遍题目，试着加上还缺的那个积木吧。",
        MATCH: "再看看你连好的每一对，哪一对不合适就换一个试试。",
        ORDER: "想一想哪件事要最先做，然后一步一步重新排好。",
        PASSAGE: "再读一遍文章里和这个问题有关的部分，仔细比一比。",
        DIALOGUE: "再读一遍对方刚说的话，选出能回答它的那一句。",
        FILL_BLANK: "再读一遍整个句子，看看空前后的字和数，然后再试一次。",
        MCQ: "慢慢再读一遍问题，然后逐个看看每个选项是不是符合问题的要求。",
        unreadable: "重新打开你的作品，保存好，然后再点一次提示。",
    },
    fr: {
        APP_BUILDER: "Relis la consigne et essaie d'ajouter le bloc qui manque.",
        BLOCK_STAGE: "Relis la consigne et essaie d'ajouter le bloc qui manque.",
        BLOCK_JR: "Relis la consigne et essaie d'ajouter le bloc qui manque.",
        MATCH: "Regarde encore chaque paire que tu as faite ; si deux éléments ne vont pas ensemble, essaie une autre paire.",
        ORDER: "Demande-toi ce qu'il faut faire avant tout le reste, puis remets les étapes dans l'ordre une par une.",
        PASSAGE: "Relis la partie du texte qui parle de cette question et compare bien.",
        DIALOGUE: "Relis ce que ton partenaire vient de dire et choisis la phrase qui lui répond.",
        FILL_BLANK: "Relis toute la phrase, regarde les mots et les nombres autour du trou, puis essaie encore.",
        MCQ: "Relis lentement la question, puis compare chaque choix à ce qu'elle demande.",
        unreadable: "Ouvre à nouveau ton projet, enregistre-le, puis demande encore un indice.",
    },
    es: {
        APP_BUILDER: "Lee otra vez la tarea y prueba a añadir el bloque que falta.",
        BLOCK_STAGE: "Lee otra vez la tarea y prueba a añadir el bloque que falta.",
        BLOCK_JR: "Lee otra vez la tarea y prueba a añadir el bloque que falta.",
        MATCH: "Mira otra vez cada pareja que hiciste; si dos no van juntas, prueba con otra.",
        ORDER: "Piensa qué hay que hacer antes que todo lo demás y luego ordena los pasos uno por uno.",
        PASSAGE: "Lee otra vez la parte del texto que habla de esta pregunta y compara con cuidado.",
        DIALOGUE: "Lee otra vez lo que tu compañero acaba de decir y elige la frase que le responde.",
        FILL_BLANK: "Lee otra vez toda la frase, mira las palabras y los números que rodean el hueco e inténtalo de nuevo.",
        MCQ: "Lee otra vez la pregunta despacio y comprueba cada opción con lo que se pide.",
        unreadable: "Abre otra vez tu proyecto, guárdalo y pide otra pista.",
    },
    id: {
        APP_BUILDER: "Baca lagi tugasnya, lalu coba tambahkan blok yang masih kurang.",
        BLOCK_STAGE: "Baca lagi tugasnya, lalu coba tambahkan blok yang masih kurang.",
        BLOCK_JR: "Baca lagi tugasnya, lalu coba tambahkan blok yang masih kurang.",
        MATCH: "Lihat lagi setiap pasangan yang kamu buat; kalau ada yang tidak cocok, coba pasangan lain.",
        ORDER: "Pikirkan apa yang harus dilakukan paling awal, lalu urutkan lagi langkahnya satu per satu.",
        PASSAGE: "Baca lagi bagian teks yang membahas pertanyaan ini, lalu bandingkan dengan teliti.",
        DIALOGUE: "Baca lagi apa yang baru saja dikatakan temanmu, lalu pilih kalimat yang menjawabnya.",
        FILL_BLANK: "Baca lagi seluruh kalimat, lihat kata dan angka di sekitar bagian kosong, lalu coba lagi.",
        MCQ: "Baca lagi pertanyaannya pelan-pelan, lalu periksa setiap pilihan dengan apa yang ditanyakan.",
        unreadable: "Buka lagi proyekmu, simpan, lalu minta petunjuk sekali lagi.",
    },
};

// Chưa làm bài: không nói "cặp em đã nối", "so lại".
const EARLY_TEMPLATES: Record<string, Partial<Record<View["type"], string>>> = {
    vi: {
        MATCH: "Em đọc hết hai cột trước, rồi bắt đầu từ cặp em thấy chắc nhất nhé.",
        ORDER: "Em nghĩ xem việc nào phải làm trước tiên, rồi xếp từng bước nhé.",
        PASSAGE: "Em tìm đoạn trong bài nói về ý của câu hỏi này rồi đọc thật kỹ nhé.",
        DIALOGUE: "Em đọc lại câu bạn vừa nói rồi chọn câu trả lời đúng điều bạn ấy hỏi nhé.",
        FILL_BLANK: "Em đọc lại cả câu, xem các chữ và số quanh chỗ trống rồi nghĩ xem cần điền gì nhé.",
    },
    en: {
        MATCH: "Read both columns first, then start with the pair you are most sure about.",
        ORDER: "Think about what has to happen first, then put the steps in order one by one.",
        PASSAGE: "Find the part of the passage about this question and read it carefully.",
        DIALOGUE: "Read what your partner just said and pick the reply that answers it.",
        FILL_BLANK: "Read the whole sentence, look at the words and numbers around the blank, then think about what goes in it.",
    },
    zh: {
        MATCH: "先把两列都读完，再从你最有把握的那一对开始。",
        ORDER: "想一想哪件事要最先做，然后一步一步排好。",
        PASSAGE: "找到文章里和这个问题有关的部分，仔细读一读。",
        DIALOGUE: "读一读对方刚说的话，选出能回答它的那一句。",
        FILL_BLANK: "读完整个句子，看看空前后的字和数，再想想该填什么。",
    },
    fr: {
        MATCH: "Lis d'abord les deux colonnes, puis commence par la paire qui te semble la plus facile.",
        ORDER: "Demande-toi ce qu'il faut faire avant tout le reste, puis mets les étapes dans l'ordre une par une.",
        PASSAGE: "Trouve la partie du texte qui parle de cette question et lis-la avec attention.",
        DIALOGUE: "Lis ce que ton partenaire vient de dire et choisis la phrase qui lui répond.",
        FILL_BLANK: "Lis toute la phrase, regarde les mots et les nombres autour du trou, puis réfléchis à ce qu'il faut y mettre.",
    },
    es: {
        MATCH: "Lee antes las dos columnas y empieza por la pareja que veas más clara.",
        ORDER: "Piensa qué hay que hacer antes que todo lo demás y luego ordena los pasos uno por uno.",
        PASSAGE: "Busca la parte del texto que habla de esta pregunta y léela con cuidado.",
        DIALOGUE: "Lee lo que tu compañero acaba de decir y elige la frase que le responde.",
        FILL_BLANK: "Lee toda la frase, mira las palabras y los números que rodean el hueco y piensa qué va ahí.",
    },
    id: {
        MATCH: "Baca dulu kedua kolom, lalu mulai dari pasangan yang paling kamu yakini.",
        ORDER: "Pikirkan apa yang harus dilakukan paling awal, lalu urutkan langkahnya satu per satu.",
        PASSAGE: "Cari bagian teks yang membahas pertanyaan ini, lalu baca dengan teliti.",
        DIALOGUE: "Baca apa yang baru saja dikatakan temanmu, lalu pilih kalimat yang menjawabnya.",
        FILL_BLANK: "Baca seluruh kalimat, lihat kata dan angka di sekitar bagian kosong, lalu pikirkan apa isinya.",
    },
};

// Câu trọng âm, phát âm: "đọc lại câu hỏi, xét từng lựa chọn" không giúp được gì (prod 27/12: 4/7 gợi ý bậc 3 câu trọng âm ra câu đó).
const STRESS_QUESTION = /trọng âm|syllable|(?<!\p{L})stress (?:pattern|position)|(?:main|primary|word) stress/iu;
// "phát âm thanh" là khối của Scratch.
const SOUND_QUESTION = /phát âm(?!\s+thanh)|pron(?:ou|u)nc|(?<!\p{L})(?:vowel|consonant|ending) sounds?(?!\p{L})|(?<!\p{L})words? sounds? (?:different|like|the same)(?!\p{L})|(?<!\p{L})word has a different sound|(?<!\p{L})sounds? is different|\/\S{1,4}\/ sounds?|silent letters?/iu;
const LISTEN_TEMPLATES: Record<string, [string, string]> = {
    vi: ["Em đọc chậm từng từ, mỗi âm tiết vỗ tay một cái, ghi lại cái vỗ nào em đọc mạnh nhất rồi mới chọn nhé.", "Em đọc to từng từ thật chậm, chỉ nghe phần đề hỏi, rồi so các từ với nhau nhé."],
    en: ["Say each word slowly and clap once for each beat. Write down which clap is the loudest in each word, then choose.", "Say each word aloud slowly, listen only to the part the question asks about, then compare the words."],
    zh: ["慢慢读每个单词，每个音节拍一下手，记下哪一下读得最重，然后再选。", "把每个单词慢慢大声读出来，只听题目问的那个部分，然后互相比一比。"],
    fr: ["Dis chaque mot lentement et tape une fois dans tes mains par syllabe. Note la syllabe la plus forte de chaque mot, puis choisis.", "Dis chaque mot lentement à voix haute, écoute seulement la partie demandée, puis compare les mots."],
    es: ["Di cada palabra despacio y da una palmada por sílaba. Anota qué palmada suena más fuerte en cada palabra y luego elige.", "Di cada palabra despacio en voz alta, escucha solo la parte que se pregunta y compara las palabras."],
    id: ["Ucapkan setiap kata pelan-pelan dan tepuk tangan sekali untuk tiap suku kata. Catat tepukan yang paling keras di setiap kata, lalu pilih.", "Ucapkan setiap kata pelan-pelan dengan suara keras, dengarkan hanya bagian yang ditanyakan, lalu bandingkan kata-katanya."],
};

/** Câu mẫu an toàn theo loại bài, dùng khi model 2 lần đều hỏng. */
export function templateHint(p: PreparedHint): string | null {
    const lang = primaryLang(p.input.language);
    // Ngôn ngữ chưa có câu mẫu: câu mẫu tiếng Anh cho loại mới, hơn là lỗi 422 (review 12/12).
    const early = "unanswered" in p.answer ? (EARLY_TEMPLATES[lang] ?? EARLY_TEMPLATES.en)?.[p.view.type] : undefined;
    const asks = p.view.type === "MCQ" ? p.view.question.normalize("NFC").replace(/\*/g, "") : "";
    const listen = STRESS_QUESTION.test(asks) ? 0 : SOUND_QUESTION.test(asks) ? 1 : null;
    // Lựa chọn đúng có thể chính là chữ trong câu mẫu ("go, to, so, no": "đọc to") → dùng câu chung.
    const line = listen === null ? null : (LISTEN_TEMPLATES[lang] ?? LISTEN_TEMPLATES.en)![listen]!;
    if (line && !findLeak(line, p.view, p.grade, p.input.language, p, true)) return line;
    return early ?? (TYPE_TEMPLATES[lang] ?? TYPE_TEMPLATES.en)?.[p.view.type] ?? null;
}

const NEAR_MISS_HINTS: Record<"vi" | "en", Record<NearMiss, { L1: string; L2: string; F3: string; P3: string; N3: string }>> = {
    vi: {
        diacritics: { L1: "Em gần đúng rồi! Chữ em điền{where} còn thiếu hoặc sai dấu, em kiểm tra lại các dấu nhé.", L2: "Các chữ cái em viết{where} đã đúng, chỉ có dấu là chưa đúng. Em xem lại dấu của từng chữ nhé.", F3: "Em xem từng chữ em điền{where}, chữ nào còn thiếu dấu hoặc sai dấu thì sửa lại cho đúng nhé.", P3: "Em tìm từ đó trong bài đọc rồi so dấu của từng chữ với chữ em điền nhé.", N3: "" },
        spelling: { L1: "Em gần đúng rồi! Có một vài chữ cái{where} chưa đúng, em kiểm tra lại chính tả nhé.", L2: "Từ em viết{where} gần giống đáp án, chỉ sai một hoặc hai chữ cái. Em đọc thật chậm từng chữ cái nhé.", F3: "Em đánh vần chậm từ em viết{where}, so từng chữ cái với cách viết em đã học, chữ nào khác thì sửa lại nhé.", P3: "Em tìm từ đó trong bài đọc rồi so từng chữ cái với từ em viết, chữ nào khác thì sửa lại nhé.", N3: "" },
        capitalization: { L1: "Em gần đúng rồi! Em kiểm tra lại chữ hoa, chữ thường{where} nhé.", L2: "Các chữ cái em viết{where} đã đúng, chỉ khác ở chữ hoa và chữ thường. Em xem chữ nào cần viết hoa nhé.", F3: "Em nhớ lại khi nào phải viết hoa, rồi sửa chữ hoa, chữ thường trong từ em viết{where} nhé.", P3: "Em tìm từ đó trong bài đọc rồi so chữ hoa, chữ thường với từ em viết nhé.", N3: "" },
        place_value: { L1: "Em gần đúng rồi! Các chữ số đã đúng, em kiểm tra lại số chữ số 0 hoặc vị trí dấu phẩy nhé.", L2: "Các chữ số của em đã đúng, nhưng kết quả thừa hoặc thiếu chữ số 0, hoặc đặt dấu phẩy chưa đúng chỗ. Em ước lượng xem kết quả khoảng bao nhiêu nhé.", F3: "", P3: "", N3: "Em làm lại phép tính từng bước, viết từng chữ số vào đúng hàng (đơn vị, chục, trăm…), rồi đếm lại số chữ số 0 nhé." },
        digit_order: { L1: "Em gần đúng rồi! Các chữ số đã đúng nhưng thứ tự chưa đúng, em kiểm tra lại nhé.", L2: "Kết quả của em có đủ các chữ số nhưng đặt chưa đúng thứ tự. Em xem lại chữ số nào ở hàng đơn vị, chữ số nào ở hàng chục nhé.", F3: "", P3: "", N3: "Em làm lại phép tính từng bước và viết từng chữ số vào đúng hàng của nó, bắt đầu từ hàng đơn vị nhé." },
        sign: { L1: "Em gần đúng rồi! Em kiểm tra lại kết quả mang dấu âm hay dương nhé.", L2: "Phần số của em đã đúng, chỉ có dấu âm hay dương là chưa đúng. Em xem lại kết quả lớn hơn hay nhỏ hơn 0 nhé.", F3: "", P3: "", N3: "Em làm lại phép tính từng bước, chú ý dấu của từng số, rồi xem kết quả lớn hơn hay nhỏ hơn 0 nhé." },
    },
    en: {
        diacritics: { L1: "You're very close! Some accent marks{where} are missing or wrong; check them again.", L2: "The letters{where} are right; only the accent marks are not. Look at the mark on each letter.", F3: "Go through your word{where} letter by letter and fix any letter whose accent mark is missing or wrong.", P3: "Find that word in the passage and compare its accent marks with your answer, letter by letter.", N3: "" },
        spelling: { L1: "You're very close! A letter or two{where} is off, so check your spelling.", L2: "Your word{where} is almost right: only one or two letters are wrong. Read it slowly, letter by letter.", F3: "Spell your word{where} out slowly and compare each letter with the spelling you learned; fix the one that is different.", P3: "Find that word in the passage and compare it with your answer letter by letter; fix the one that is different.", N3: "" },
        capitalization: { L1: "You're very close! Check the capital letters{where}.", L2: "The letters{where} are right; only capital and small letters differ. Which letter needs a capital?", F3: "Think about when a word needs a capital letter, then fix the capitals in your word{where}.", P3: "Find that word in the passage and compare its capital letters with your answer.", N3: "" },
        place_value: { L1: "You're very close! The digits are right; check the zeros or where the decimal point goes.", L2: "Your digits are right, but there is an extra or missing zero, or the decimal point is in the wrong place. Estimate about how big the answer should be.", F3: "", P3: "", N3: "Work through the calculation again step by step, writing each digit in its place (ones, tens, hundreds...), then count the zeros." },
        digit_order: { L1: "You're very close! The digits are right but in the wrong order.", L2: "Your answer has all the right digits, but not in the right order. Check which digit is in the ones place and which is in the tens place.", F3: "", P3: "", N3: "Work through the calculation again and write each digit in its place, starting from the ones." },
        sign: { L1: "You're very close! Check whether the answer should be positive or negative.", L2: "The number part is right; only the sign is wrong. Check whether the result should be above or below zero.", F3: "", P3: "", N3: "Work through the calculation again step by step, watching the sign of each number, then decide whether the result is above or below zero." },
    },
};

/** Gợi ý sai gần đúng do server viết để model không tiết lộ đáp án. */
export function nearMissHint(p: PreparedHint): string | null {
    const lang = primaryLang(p.input.language);
    if (lang !== "vi" && lang !== "en") return null;
    const miss = nearMissOf(p, true);
    if (!miss) return null;
    const { view: v, grade: g, input } = p;
    let where = "";
    if (v.type === "FILL_BLANK" && v.blanks.length > 1) {
        const ns = g.wrongBlanks;
        const list = ns.length > 1 ? `${ns.slice(0, -1).join(", ")} ${lang === "vi" ? "và" : "and"} ${ns.at(-1)}` : `${ns[0]}`;
        where = lang === "vi" ? ` ở chỗ trống số ${list}` : ` in blank${ns.length > 1 ? "s" : ""} ${list}`;
    }
    const hint = NEAR_MISS_HINTS[lang][miss];
    const key = input.hint_level < 3 ? `L${input.hint_level}` as "L1" | "L2" : v.type === "NUMERIC" ? "N3" : v.type === "PASSAGE" ? "P3" : "F3";
    const selected = hint[key];
    return selected ? selected.replace("{where}", where) : null;
}

/** Câu của `oneWrongHint` ở bốn tiếng mới: mục ORDER sai chỗ, cặp MATCH sai, mục MATCH chưa nối. */
const ONE_WRONG_NEW: Record<NewLanguage, [string, string, string]> = {
    zh: ['"{x}"还不在正确的位置。想一想，它应该放在哪里？', '"{x}"连得还不对。再读一读"{x}"，找出更适合它的那一项。', '你还没有连"{x}"。读一读它，找出适合它的那一项。'],
    fr: ['"{x}" n\'est pas encore à la bonne place. Réfléchis à la place qui lui convient.', '"{x}" n\'est pas encore bien relié. Relis "{x}", puis cherche ce qui lui va mieux.', 'Tu n\'as pas encore relié "{x}". Relis bien, puis cherche ce qui lui va.'],
    es: ['"{x}" todavía no está en el lugar correcto. Piensa dónde debería ir.', 'La pareja de "{x}" todavía no es correcta. Lee otra vez "{x}" y busca lo que le va mejor.', 'Todavía no has unido "{x}". Lee otra vez y busca su pareja.'],
    id: ['"{x}" belum di tempat yang tepat. Coba pikirkan di mana seharusnya.', 'Pasangan untuk "{x}" belum tepat. Baca lagi "{x}", lalu cari yang lebih cocok.', '"{x}" belum punya pasangan. Baca lagi, lalu cari yang cocok.'],
};
/** Gợi ý ORDER/MATCH bậc 2 chỉ nêu một phần sai, không tiết lộ chỗ đúng. */
export function oneWrongHint(p: PreparedHint): string | null {
    const lang = primaryLang(p.input.language);
    const other = newLanguage(lang);
    if ((lang !== "vi" && lang !== "en" && !other) || p.input.hint_level !== 2) return null;
    const id = p.grade.wrong[0];
    if (!id) return null;
    const say = (which: 0 | 1 | 2, item: string) => ONE_WRONG_NEW[other!][which].replaceAll("{x}", () => item);
    if (p.view.type === "ORDER") {
        const item = p.view.items.find((x) => x.id === id)?.text;
        if (item && other) return say(0, item);
        return item ? (lang === "vi" ? `"${item}" chưa đúng chỗ. Em nghĩ xem nó nên đứng ở đâu nhé.` : `"${item}" is not in the right place yet. Think about where it should go.`) : null;
    }
    if (p.view.type !== "MATCH" || !("pairs" in p.answer)) return null;
    const pair = p.view.pairs.find((x) => x.id === id);
    if (!pair) return null;
    const matched = p.answer.pairs[pair.id] !== undefined;
    if (other) return say(matched ? 1 : 2, pair.left);
    if (lang === "vi") return matched
        ? `Cặp của "${pair.left}" chưa khớp. Em đọc lại "${pair.left}" rồi tìm mục hợp với nó hơn nhé.`
        : `Em chưa nối "${pair.left}". Em đọc lại "${pair.left}" rồi tìm mục hợp với nó nhé.`;
    return matched
        ? `The match for "${pair.left}" is not right yet. Read "${pair.left}" again and find the item that fits it better.`
        : `"${pair.left}" is not matched yet. Read it again and find the item that fits it.`;
}

/** Dự án moov-app không đọc được: server tự nói em mở lại rồi lưu (không gọi model, không nói dự án trống). */
export function unreadableHint(p: PreparedHint): string | null {
    if (!("project" in p.answer) || !p.answer.project.unreadable) return null;
    const lang = primaryLang(p.input.language);
    return (TYPE_TEMPLATES[lang] ?? TYPE_TEMPLATES.en)!.unreadable!;
}

// ---- Chuẩn bị, cache, gọi model ----

export interface PreparedHint {
    input: HintRequestT;
    view: View;
    answer: Answer;
    grade: Grade;
    key: string;
}

/** Chữ học sinh đọc trong bài: bỏ id, loại, mã ảnh (lựa chọn id "a" không phải chữ "a"). */
const activityStrings = (v: unknown, key = ""): string[] =>
    typeof v === "string" ? (/^(?:id|type|lang|.*Id)$/.test(key) ? [] : [v])
    : Array.isArray(v) ? v.flatMap((x) => activityStrings(x, key))
    : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => activityStrings(x, k)) : [];
// Không có từ trùng chữ tiếng Việt gõ không dấu (a/an/the/to/in/at/it/do/can/that/than: à, ăn, thể, tô, in, ắt, ít, đỏ, cần, thật, than).
const EN_WORDS = /(?<![\p{L}])(?:is|are|how|many|what|which|who|of|and|look|there|we|you|your|fill|choose|match|left|right|take|away|number|numbers|count|missing|write|this|with|for|from|has|have|each|first|next|after|before|more|less|same|picture|pick|find|read|draw|circle|colour|color|like|make|sentence|words?|put|order|says?|gives?|see)(?![\p{L}])/giu;
/**
 * Chữ tiếng Việt (kể cả gõ không dấu) không bao giờ có hình dạng này: f/j/w/z, cụm phụ âm đầu kiểu Anh, tận cùng bằng s/d/l/r/b/v/k/x hay g không sau n.
 * Từ 2 chữ cái ("kg", đơn vị) không tính. Bài nối/xếp từ ngắn ("Cat says meow", "I like red apples") không đủ 3 từ trong EN_WORDS (prod 21/12: 3/5 gợi ý khoá tiếng Anh ra tiếng Việt).
 */
const EN_SHAPE = /^(?:\p{L}*[fjwz]\p{L}*|(?:bl|br|cl|cr|dr|fl|fr|gl|gr|pl|pr|sc|sk|sl|sm|sn|sp|st|sw|tw|wh|wr|sh)\p{L}*|\p{L}*[sdlrbvkx]|\p{L}*[^n]g)$/iu;
/** Bài viết hẳn bằng tiếng Anh: không chữ có dấu tiếng Việt và có ≥ 3 từ tiếng Anh (trong EN_WORDS hoặc có hình dạng không thể là chữ Việt). */
export function englishActivity(activity: HintRequestT["activity"]): boolean {
    const texts = [activity.title ?? "", ...activityStrings(activity.content)];
    const words = texts.join(" ").match(/\p{L}+/gu) ?? [];
    return viShare(texts) === 0 && words.filter((w) => new RegExp(EN_WORDS.source, "iu").test(w) || (w.length >= 3 && EN_SHAPE.test(w))).length >= 3;
}

/** Kiểm input + chấm bài trước khi gọi LLM (khỏi tốn tiền cho request sai hoặc bài đã đúng). */
export function prepareHint(input: HintRequestT): PreparedHint | { error: ApiError } {
    // moov-app gửi language "vi" cố định (HintService.java): bài viết hẳn tiếng Anh thì gợi ý tiếng Anh (user chốt 18/12: cả bài theo ngôn ngữ khoá).
    if (primaryLang(input.language) === "vi" && englishActivity(input.activity)) input = { ...input, language: "en" };
    if (!(HINT_TYPES as readonly string[]).includes(input.activity.type)) {
        return { error: { code: "HINT_TYPE_NOT_SUPPORTED", message: `Chưa có gợi ý cho loại ${input.activity.type}. Hiện có: ${HINT_TYPES.join(", ")}.` } };
    }
    // Trần content 32.000 ký tự theo hợp đồng V1; PASSAGE (bài đọc dài + 15 câu con) 60.000.
    const cap = input.activity.type === "PASSAGE" ? 60_000 : 32_000;
    if (JSON.stringify(input.activity.content).length > cap) return { error: { code: "INVALID_REQUEST", message: `activity.content vượt ${cap.toLocaleString("vi-VN")} ký tự.` } };
    let view: View;
    let answer: Answer;
    try {
        view = readView(input.activity);
        // student_answer rỗng = em chưa làm bài, xin gợi ý trước. Bài dự án thì không: gợi ý nói chỗ còn thiếu nên cần dự án em đã nộp.
        const early = view.type !== "APP_BUILDER" && view.type !== "BLOCK_STAGE" && view.type !== "BLOCK_JR";
        answer = early && Object.keys(input.student_answer).length === 0 ? { unanswered: true } : readAnswer(view, input.student_answer);
    } catch (e) {
        return { error: { code: "INVALID_REQUEST", message: (e as Error).message } };
    }
    const grade = gradeAnswer(view, answer, input.focus_question_id);
    if (isCorrect(grade)) return { error: { code: "ANSWER_IS_CORRECT", message: "Bài làm này đã đúng, không cần gợi ý." } };
    // Bài làm chuẩn hoá vào key: "Vàng " và "vàng" là cùng một lỗi sai → cùng gợi ý.
    const normAnswer = "blanks" in answer && view.type === "FILL_BLANK" ? answer.blanks.map((s, i) => norm(s, view.blanks[i]?.caseSensitive ?? false)) : answer;
    // Có cả previous_hints: bậc 2 viết sau một bậc 1 khác thì là gợi ý khác (BE L3); có focus: PASSAGE hỏi câu khác.
    const key = JSON.stringify([view, normAnswer, input.hint_level, input.language, input.learner_age ?? null, input.level ?? null, input.previous_hints ?? [], grade.focus]);
    return { input, view, answer, grade, key };
}

// Nhiều học sinh sai giống nhau ở cùng một câu → trúng cache, không gọi AI.
// shortcut: cache trong RAM, mất khi restart và không chia sẻ giữa nhiều instance; chạy nhiều instance thì chuyển sang bảng DB.
const CACHE_MAX = 5_000;
const cache = new Map<string, { hint: string; model: string }>();

export const cachedHint = (p: PreparedHint) => cache.get(p.key);

const PROJECT_FOCUS: Record<string, string> = {
    BLOCK: "missing_block", EVENT: "missing_start_block", event: "missing_event_block", component: "missing_component",
    SPRITE: "name_character", SPRITES: "more_characters", PAGES: "more_pages", MIN_BLOCKS: "more_blocks", blocks: "more_blocks",
};

/** Dữ liệu gửi model cho các loại đợt 2; null với MCQ/FILL_BLANK/NUMERIC. Chưa làm bài thì `buildHintMessages` ghi đè `student_answer`, `wrong` thành null. */
function extraTask(p: PreparedHint): Record<string, unknown> | null {
    const { view: v, answer: a, grade: g } = p;
    const lang = primaryLang(p.input.language) === "vi" ? "vi" : "en";
    switch (v.type) {
        case "APP_BUILDER":
        case "BLOCK_STAGE":
        case "BLOCK_JR": {
            if (!("project" in a)) return null;
            const check = a.project.checks[Number(g.focus)];
            const kind = PROJECT_FOCUS[check?.kind ?? ""] ?? "other";
            // Tên khối theo chữ in trên khối; không gửi số (không nói em còn thiếu mấy khối) và không gửi opcode.
            const name = check && !/^(?:MIN_BLOCKS|blocks|SPRITES|PAGES)$/.test(check.kind) ? (displayName(check.name, v.type)?.[lang] ?? (check.kind === "SPRITE" ? check.name : null)) : null;
            return {
                question: scrub(v.task),
                focus: { need: kind, name, group: name && check && /^(?:BLOCK|EVENT)$/.test(check.kind) ? blockGroup(check.name, v.type)?.[lang] ?? null : null },
                student_used: a.project.used.map((u) => displayName(u, v.type)?.[lang]).filter(Boolean),
            };
        }
        case "MATCH": {
            const chosen = "pairs" in a ? a.pairs : {};
            const right = (id: string | undefined) => v.pairs.find((x) => x.id === id)?.right ?? null;
            return {
                question: scrub(v.title),
                pairs: v.pairs.map((x) => ({ left: x.left, right: x.right })),
                student_answer: v.pairs.map((x) => ({ left: x.left, matched_with: right(chosen[x.id]) })),
                wrong: v.pairs.filter((x) => g.wrong.includes(x.id)).map((x) => x.left),
            };
        }
        case "ORDER": {
            const label = (id: string) => v.items.find((x) => x.id === id)?.text;
            return {
                question: scrub(v.title),
                answer_key: v.items.map((x) => x.text),
                student_answer: "itemIds" in a ? a.itemIds.map(label) : [],
                wrong: { misplaced: v.items.filter((x) => g.wrong.includes(x.id)).map((x) => x.text) },
            };
        }
        case "PASSAGE": {
            const q = v.questions.find((x) => x.id === g.focus);
            if (!q) return null;
            const given = "answers" in a ? a.answers[q.id] : undefined;
            const student = !given ? null : "optionIds" in given ? given.optionIds.map((id) => q.options.find((o) => o.id === id)?.text) : "value" in given ? given.value : scrub(given.text);
            return {
                passage: scrub(v.passage),
                question: { kind: q.kind, prompt: scrub(q.prompt), ...(q.kind === "MCQ" ? { options: q.options.map((o) => ({ text: o.text, correct: o.correct })) } : {}) },
                answer_key: q.kind === "MCQ" ? q.options.filter((o) => o.correct).map((o) => o.text) : q.kind === "TFNG" ? q.answer : q.answers,
                student_answer: student,
                wrong: { near_miss: q.kind === "FILL" && given && "text" in given ? blankNearMiss(given.text, q.answers, q.caseSensitive) : null },
            };
        }
        case "DIALOGUE": {
            const i = v.turns.findIndex((t) => t.id === g.focus);
            const t = v.turns[i];
            if (!t) return null;
            const picked = "choices" in a ? a.choices[t.id] : undefined;
            const said = (x: Turn) => (x.student ? (x.options.find((o) => o.correct)?.text ?? "") : x.text);
            return {
                question: scrub(v.title),
                partner_name: v.partnerName,
                conversation: v.turns.slice(0, i).map((x) => ({ speaker: x.student ? "STUDENT" : "PARTNER", text: scrub(said(x)) })),
                options: t.options.map((o) => ({ text: o.text, correct: o.correct })),
                answer_key: t.options.filter((o) => o.correct).map((o) => o.text),
                student_answer: t.options.find((o) => o.id === picked)?.text ?? null,
            };
        }
        default:
            return null;
    }
}

export function buildHintMessages(p: PreparedHint): LlmMessage[] {
    const { view: v, answer: a, grade: g, input } = p;
    const optionText = (id: string) => (v.type === "MCQ" ? v.options.find((o) => o.id === id)?.text : undefined);
    const task =
        extraTask(p) ??
        (v.type === "MCQ"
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
                    wrong: g.wrongBlanks.map((n) => ({ blank: n, near_miss: blankMissAt(v.blanks, "blanks" in a ? (a.blanks[n - 1] ?? "") : "", n) })),
                }
              : v.type === "NUMERIC" && {
                    question: scrub(v.question || v.title),
                    answer_key: { answer: v.answer, tolerance: v.tolerance, unit: v.unit },
                    student_answer: { value: "value" in a ? a.value : null, unit: v.unit },
                    wrong: { value: true, near_miss: "value" in a && v.type === "NUMERIC" ? numericNearMiss(a.value, v.answer) : null },
                });
    const unanswered = "unanswered" in a;
    const data = {
        language: input.language,
        ...(unanswered ? { attempted: false } : {}),
        learner_age: input.learner_age ?? null,
        level: input.level ?? null,
        activity_type: v.type,
        ...task,
        ...(unanswered ? { student_answer: null, wrong: null } : {}),
        ...(v.media.length ? { unseen_media: v.media } : {}),
        explanation: scrub(v.explanation),
        hint_level: input.hint_level,
        previous_hints: (input.previous_hints ?? []).map((h) => scrub(h)),
    };
    return [
        { role: "system", content: HINT_PROMPT },
        {
            role: "user",
            content: `<data type="hint_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nWrite the level ${input.hint_level} hint in ${languageName(input.language)}.${languageNote(input.language, "learner")}${"project" in a ? blockNote(input.language) : ""} Return only the JSON object.`,
        },
    ];
}

// Câu có hình model không xem được: gợi ý không được nói "mình không nhìn thấy hình" (user 09/12: nói cho khéo, dẫn học sinh tự nhìn hình).
const BLIND = /(?:mình|tôi|cô|thầy|AI)\s+(?:không|chưa|ko)\s+(?:thể\s+)?(?:nhìn\s+)?(?:thấy|xem|nghe)(?:\s+được)?\s+(?:hình|ảnh|bức|tranh|biểu đồ|đồ thị|đoạn|âm thanh)|(?:^|[.!?]\s*)(?:không|chưa)\s+(?:có|thấy|xem được)\s+(?:hình|ảnh)|\b(?:I|we)\s+(?:can(?:no|['’])t|cannot|can\s+not|could(?:n['’]t|\s+not)|don['’]t|do\s+not)\s+(?:see|view|hear|look\s+at|access)\s+(?:the\s+|this\s+|that\s+|your\s+|any\s+)?(?:picture|image|photo|chart|graph|diagram|drawing|figure|audio|recording|sound)s?\b|\bwithout\s+seeing\s+(?:the\s+)?(?:picture|image|photo|chart|graph|diagram|drawing|figure)/iu;
const BLIND_NEW = /看不到|看不见|无法看到|听不到|(?<!\p{L})(?:je ne (?:peux pas |vois pas|entends pas)|no puedo (?:ver|oír|escuchar)|aku tidak (?:bisa|dapat) (?:melihat|mendengar)|saya tidak (?:bisa|dapat) (?:melihat|mendengar))(?!\p{L})/iu;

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

// {n}: danh sách ô, mỗi ô viết theo mẫu thứ ba, nối bằng mẫu thứ tư ("le trou 1 et le trou 2").
const TONE_LESSON_NEW: Record<NewLanguage, [string, string, string, string]> = {
    zh: ["再检查一下{n}的声调符号。", '看看{n}：照着括号里的字母写，再想一想要用 "dấu hỏi" 还是 "dấu ngã"。', "第#个空", "和"],
    fr: ["Vérifie encore la marque de ton dans {n}.", 'Regarde {n} : recopie les lettres entre parenthèses, puis choisis "dấu hỏi" ou "dấu ngã".', "le trou #", " et "],
    es: ["Revisa otra vez la marca de tono en {n}.", 'Mira {n}: copia las letras del paréntesis y elige "dấu hỏi" o "dấu ngã".', "el hueco #", " y "],
    id: ["Periksa lagi tanda nada di {n}.", 'Lihat {n}: salin huruf di dalam kurung, lalu pilih "dấu hỏi" atau "dấu ngã".', "bagian kosong #", " dan "],
};
/**
 * Bài luyện dấu (tiếng Việt): server tự viết gợi ý theo vị trí ô, không gọi model. Model nhỏ hay giải nghĩa sai từ trong ngoặc
 * ("võng" → "cái giường nhỏ", prod 10/12) dù đã cấm và chặn từng kiểu; với bài chỉ chọn dấu, gợi ý đúng chỉ là "ô nào, hỏi hay ngã".
 */
export function toneLessonHint(p: PreparedHint): string | null {
    const { view: v, answer: a, grade: g } = p;
    const lang = primaryLang(p.input.language);
    if (v.type !== "FILL_BLANK" || !("blanks" in a) || !g.wrongBlanks.length || !toneLesson(v)) return null;
    const other = newLanguage(lang);
    // Để model viết thì nó tả giọng lên xuống ("un sonido que sube o baja", đo 28/12), đúng thứ đã cấm ở tiếng Việt.
    if (other) {
        const [first, more, blank, and] = TONE_LESSON_NEW[other];
        const blanks = g.wrongBlanks.map((n) => blank.replace("#", String(n)));
        const list = blanks.length > 1 ? `${blanks.slice(0, -1).join(other === "zh" ? "、" : ", ")}${and}${blanks.at(-1)}` : blanks[0]!;
        return (p.input.hint_level === 1 ? first : more).replace("{n}", list);
    }
    if (lang !== "vi" && lang !== "en") return null;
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

// Em chưa làm bài mà gợi ý nói em làm sai hay "em đã nối/chọn/xếp" là bịa (eval 22/12: MATCH bậc 2 "Cặp của 'cat' chưa khớp").
const CLAIMS_ATTEMPT = /(?<![\p{L}])(?:chưa khớp|sai rồi|em (?:đã|vừa) (?:nối|chọn|xếp|điền|viết|trả lời)|đã (?:nối|chọn|xếp|điền) (?:đúng|chính xác)|kiểm tra lại (?:cặp|câu trả lời))(?![\p{L}])|\b(?:your (?:answer|choice|match|order)\b[^.!?]{0,30}\b(?:is|was|isn't)|you (?:have )?(?:matched|chose|picked|answered))\b/iu;
const CLAIMS_ATTEMPT_NEW = /你的(?:答案|选择)[^。！？]{0,10}(?:不对|错|正确)|你(?:选|填|连|排)(?:了|错)|(?<!\p{L})(?:(?:ta réponse|ton choix)[^.!?,;]{0,30}(?:n'est|est|ne)|tu as (?:choisi|relié|écrit|mis|placé|répondu)|tu (?:respuesta|elección)[^.!?]{0,30}(?:es|no|está)|(?:elegiste|escribiste|uniste|pusiste|respondiste)|(?:jawaban|pilihan)mu[^.!?,;]{0,30}(?:belum|salah|kurang|tidak|hampir)|kamu (?:memilih|menulis|menghubungkan|menaruh))(?!\p{L})/iu;
export const claimsAttempt = (hint: string, language = "") => CLAIMS_ATTEMPT.test(hint.normalize("NFC")) || (newLanguage(language) !== null && CLAIMS_ATTEMPT_NEW.test(straight(hint).normalize("NFC")));

const EARLY_LABELS: Record<string, [string, string]> = {
    vi: ["Câu 1: ", "Lượt trả lời đầu tiên: "],
    en: ["Question 1: ", "Your first reply: "],
    zh: ["第1题：", "你的第一句回答："],
    fr: ["Question 1 : ", "Ta première réponse : "],
    es: ["Pregunta 1: ", "Tu primera respuesta: "],
    id: ["Pertanyaan 1: ", "Jawaban pertamamu: "],
};
/** Chưa làm thì server không biết em đang ở câu nào: bài đọc, hội thoại nhiều câu được gợi ý câu đầu, nói rõ để em khỏi áp vào câu khác. */
function earlyLabel(p: PreparedHint): string {
    const v = p.view;
    if (!("unanswered" in p.answer)) return "";
    const many = v.type === "PASSAGE" ? v.questions.length > 1 : v.type === "DIALOGUE" && v.turns.filter((t) => t.student).length > 1;
    if (!many) return "";
    const lang = primaryLang(p.input.language);
    return (EARLY_LABELS[lang] ?? EARLY_LABELS.en!)[v.type === "PASSAGE" ? 0 : 1];
}

/** Gọi model, thử lại 1 lần kèm lý do nếu gợi ý lộ đáp án / sai luật; vẫn sai → câu mẫu theo loại (loại chưa có câu mẫu → 422). Lỗi gọi LLM ném thẳng ra (route trả 502). */
export async function generateHint(p: PreparedHint, signal?: AbortSignal) {
    const usage = { promptTokens: 0, completionTokens: 0 };
    const own = "unanswered" in p.answer ? null : (toneLessonHint(p) ?? unreadableHint(p) ?? nearMissHint(p) ?? oneWrongHint(p));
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
            const script = scriptProblem(hint, p.input.language) ?? vietnameseProblem(hint, p.input.language); // Qwen hay chen chữ Trung vào gợi ý tiếng Việt.
            if (script) throw new Error(script);
            const lang = newLanguage(p.input.language);
            const spoken = lang && (wrongLanguage(hint, lang) ?? wrongAddress(hint, lang, "learner"));
            if (spoken) throw new Error(spoken);
            if ("unanswered" in p.answer && claimsAttempt(hint, p.input.language)) throw new Error("the student has not answered yet; never say anything is wrong or talk about what the student did");
            if (BLIND.test(hint) || (lang && BLIND_NEW.test(hint))) throw new Error("the hint says you cannot see the picture or recording; never mention that, guide the student to look at (or listen to) the right part of it again");
            if (tonedAnswer(p.view) && describesToneSound(hint)) throw new Error("the hint describes how a tone mark sounds (voice, pitch or reading aloud); such tips are often wrong, so never describe the sound of a mark: quote the words around the blank and ask the student to check its mark");
            if (tonedAnswer(p.view) && assertsMark(hint)) throw new Error("the hint says which mark (dấu hỏi or dấu ngã) or which letter a blank needs, which gives the answer away; ask whether each blank needs dấu hỏi or dấu ngã and let the student choose");
            // Kiểm cả chữ gốc (đọc được phân số LaTeX) lẫn chữ học sinh thấy ("$\\frac{1}{2}$" hiện ra là "1/2", trùng lựa chọn đúng).
            const plainHint = displayPlain(hint);
            // Đề cũng đổi: nhắc lại "$\\frac{1}{2}$" của đề không phải lộ đáp số 2.
            const plainView = "question" in p.view ? { ...p.view, question: displayPlain(p.view.question) } : p.view;
            const leak = findLeak(hint, p.view, p.grade, p.input.language, p) ?? findLeak(plainHint, plainView, p.grade, p.input.language, p) ?? slipProblem(hint, p) ?? gapLeak(hint, p);
            if (leak) throw new Error(leak);
            // moov-app hiện gợi ý là chữ thường: "$8 \times 5$" ra nguyên dấu $ (prod 18/12) → "8 × 5".
            const shown = earlyLabel(p) + plainHint;
            remember(p.key, { hint: shown, model: result.model });
            return { hint: shown, model: result.model, usage };
        } catch (error) {
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    logger.warn({ type: p.view.type, level: p.input.hint_level, reason: lastError, usage, output: lastOutput.slice(0, 300) }, "hint invalid after retry");
    // Model hỏng 2 lần: câu mẫu theo loại bài (nếu loại đó có) thay vì báo lỗi; bài gần đúng vi/en đã được server viết từ đầu.
    const template = templateHint(p);
    const fallback = template && !findLeak(template, p.view, p.grade, p.input.language, p, true) && earlyLabel(p) + template;
    if (fallback) {
        remember(p.key, { hint: fallback, model: "template" });
        return { hint: fallback, model: "template", usage };
    }
    throw Object.assign(new AiActionError(422, { error: HINT_INVALID }, `hint invalid: ${lastError}`), { usage });
}

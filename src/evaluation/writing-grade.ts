import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { WRITING_GRADE_PROMPT, WRITING_SHORT_PROMPT } from "../prompt/builder.js";
import { CJK, parseJson, scrub, VI_MARKS, type ApiError } from "./activity-generate.js";

/**
 * Chấm Luyện viết tiếng Anh theo thang Cambridge (việc W1), IELTS (việc W2) và TOEIC Writing (việc W3, BE 23/12 `GIAO-VIEC-DEV-AI-CHAM-VIET-NOI-2026-12-23.md` mục 3.1, 3.3, 4.1).
 * Model chỉ cho điểm từng tiêu chí + trích dẫn + lỗi + nhận xét; code đếm từ, tính vị trí lỗi, cộng tổng, quy CEFR, gắn cờ đo được bằng code.
 * Không lưu, không log bài của học sinh (log chỉ mã, cỡ, số token).
 */

/** Đổi bảng tiêu chí (tiêu chí, điểm tối đa, số từ, cách quy CEFR) thì tăng số này. 2: thêm IELTS (W2). 3: thêm TOEIC Writing (W3). 4: CEFR IELTS theo band làm tròn 0,5. */
export const WRITING_RUBRIC_VERSION = "4";

type Level = "A1" | "A2" | "B1" | "B2" | "C1" | "C2";
interface TaskRule {
    criteria: [code: string, max: number][];
    /** Số từ tối thiểu khi moov-app không gửi `min_words`; null = câu ngắn, không đếm; 0 = bài viết đoạn không có số từ tối thiểu. */
    minWords: number | null;
    /** Đề có hình: bắt buộc `visual_facts`. */
    picture: boolean;
}
interface Rubric {
    tasks: Record<string, TaskRule>;
    /** Cấp CEFR theo trung bình tiêu chí; null: câu lẻ (Movers, TOEIC), không xếp cấp. */
    level: ((mean: number) => Level | null) | null;
    /** CAMBRIDGE_SUM: tổng = cộng tiêu chí; IELTS_TASK_MEAN: tổng = trung bình 4 tiêu chí, không làm tròn; TOEIC_ITEM: điểm một câu (hợp đồng 4.1). */
    scale: "CAMBRIDGE_SUM" | "IELTS_TASK_MEAN" | "TOEIC_ITEM";
    /** Nhận xét viết cho ai khi `learner_age` null: Movers/Flyers trẻ nhỏ, TOEIC người lớn (người đi làm, sinh viên), còn lại thiếu niên. */
    reader: "a young child" | "a teenager" | "an adult";
    /** Mục `## …` của prompt chứa thang này; mặc định là mã rubric. */
    prompt?: string;
}

/** Cambridge: trung bình tiêu chí ≥ 3 là đạt cấp của đề, dưới 3 là cấp ngay dưới (BE đề xuất, chờ giáo viên duyệt). */
const cambridge = (pass: Level, below: Level) => (mean: number): Level => (mean >= 3 ? pass : below);
/**
 * IELTS → CEFR theo hình "CEFR to IELTS band score comparison chart" của ielts.org (đọc 24/12): 8,5 trở lên C2, C1 từ 7 (ielts.org: ngưỡng C1 nằm giữa 6,5 và 7, chọn 7 cho chắc),
 * B2 5,5–6,5, B1 4–5 (band 5 sát ranh B2). Dưới 4 hình không xếp cấp nào → null. So trên band làm tròn tới 0,5 (.25/.75 lên) như IELTS và như app hiện: trước đó 6,75 hiện "7.0" mà kèm B2.
 */
export const ieltsLevel = (mean: number): Level | null => {
    const band = Math.round(mean * 2) / 2;
    return band >= 8.5 ? "C2" : band >= 7 ? "C1" : band >= 5.5 ? "B2" : band >= 4 ? "B1" : null;
};

const KEY: TaskRule["criteria"] = [["CONTENT", 5], ["ORGANISATION", 5], ["LANGUAGE", 5]];
const PET: TaskRule["criteria"] = [["CONTENT", 5], ["COMMUNICATIVE_ACHIEVEMENT", 5], ["ORGANISATION", 5], ["LANGUAGE", 5]];
const MOVERS: TaskRule["criteria"] = [["COMPREHENSIBLE", 1], ["ACCURACY", 1]];
const IELTS_REST: TaskRule["criteria"] = [["COHERENCE_COHESION", 9], ["LEXICAL_RESOURCE", 9], ["GRAMMAR", 9]];
const IELTS_TASK_2: TaskRule = { criteria: [["TASK_RESPONSE", 9], ...IELTS_REST], minWords: 250, picture: false };
// Academic Task 1 tả biểu đồ/bảng/bản đồ/quy trình nên cần `visual_facts`; General Task 1 là viết thư.
const ielts = (picture: boolean): Rubric => ({
    reader: "a teenager",
    level: ieltsLevel,
    scale: "IELTS_TASK_MEAN",
    prompt: "IELTS",
    tasks: { IELTS_TASK_1: { criteria: [["TASK_ACHIEVEMENT", 9], ...IELTS_REST], minWords: 150, picture }, IELTS_TASK_2 },
});
export const WRITING_RUBRICS: Record<string, Rubric> = {
    CAMBRIDGE_A1_MOVERS: {
        reader: "a young child",
        level: null,
        scale: "CAMBRIDGE_SUM",
        tasks: {
            MOVERS_COMPLETE_SENTENCE: { criteria: [["ACCURACY", 1]], minWords: null, picture: true },
            MOVERS_ANSWER_QUESTION: { criteria: MOVERS, minWords: null, picture: true },
            MOVERS_WRITE_SENTENCE: { criteria: MOVERS, minWords: null, picture: true },
        },
    },
    CAMBRIDGE_A2_FLYERS: { reader: "a young child", level: cambridge("A2", "A1"), scale: "CAMBRIDGE_SUM", tasks: { PICTURE_STORY: { criteria: [["HOLISTIC", 5]], minWords: 20, picture: true } } },
    CAMBRIDGE_A2_KEY: {
        reader: "a teenager",
        level: cambridge("A2", "A1"),
        scale: "CAMBRIDGE_SUM",
        tasks: { EMAIL: { criteria: KEY, minWords: 25, picture: false }, PICTURE_STORY: { criteria: KEY, minWords: 35, picture: true } },
    },
    CAMBRIDGE_B1_PRELIMINARY: {
        reader: "a teenager",
        level: cambridge("B1", "A2"),
        scale: "CAMBRIDGE_SUM",
        // Đề ghi "khoảng 100 từ": dưới 80 mới gắn cờ (bài 95 từ không phải bài thiếu). moov-app gửi `min_words` thì dùng số đó.
        tasks: { EMAIL: { criteria: PET, minWords: 80, picture: false }, ARTICLE: { criteria: PET, minWords: 80, picture: false }, STORY: { criteria: PET, minWords: 80, picture: false } },
    },
    IELTS_ACADEMIC: ielts(true),
    IELTS_GENERAL: ielts(false),
    // TOEIC Writing: mỗi câu một lần gọi, moov-app tự cộng cả phần; một câu không đủ xếp cấp CEFR (hợp đồng 3.4).
    TOEIC_SW: {
        reader: "an adult",
        level: null,
        scale: "TOEIC_ITEM",
        prompt: "TOEIC",
        tasks: {
            TOEIC_W_PICTURE_SENTENCE: { criteria: [["HOLISTIC", 3]], minWords: null, picture: true },
            // ETS không đặt số từ cho thư trả lời: 0 = vẫn là bài viết đoạn (kiểm chép đề, viết tiếng Việt).
            TOEIC_W_WRITTEN_REQUEST: { criteria: [["HOLISTIC", 4]], minWords: 0, picture: false },
            // ETS (sổ tay thí sinh): bài luận tốt thường từ 300 từ.
            TOEIC_W_OPINION_ESSAY: { criteria: [["HOLISTIC", 5]], minWords: 300, picture: false },
        },
    },
};
/** IELTS: bài tiếng Anh từ 20 từ trở xuống là band 1 ở cả bốn tiêu chí do code (hợp đồng 3.1); model chỉ được hỏi bài viết bằng gì (`shortAnswerKind`). */
const IELTS_SHORT_WORDS = 20;
const SHORT_CHECK_MS = 8_000;

// Trường có thể null nhận cả vắng lẫn null (Java bỏ trường null khi serialize). Trần độ dài kiểm ở `writingGradeIssue`: maxLength trong Union chỉ báo "Expected union value".
const Nullable = <T extends TSchema>(t: T) => Type.Optional(Type.Union([t, Type.Null()]));
export const WritingGradeRequest = Type.Object(
    {
        rubric: Type.String({ minLength: 1, maxLength: 60 }),
        task_type: Type.String({ minLength: 1, maxLength: 60 }),
        mode: Type.Union([Type.Literal("PRACTICE"), Type.Literal("EXAM")]),
        prompt_text: Type.String({ minLength: 1, maxLength: 4000 }),
        content_points: Nullable(Type.Array(Type.String())),
        min_words: Nullable(Type.Integer()),
        visual_facts: Nullable(Type.String()),
        sibling_answer: Nullable(Type.String()),
        answer_text: Type.String({ maxLength: 6000 }),
        content_language: Type.Literal("en"),
        feedback_language: Type.Union([Type.Literal("vi"), Type.Literal("en")]),
        learner_age: Nullable(Type.Integer()),
    },
    { additionalProperties: false },
);
export type WritingGradeRequestT = Static<typeof WritingGradeRequest>;

/** Lỗi đầu vào (400) mà schema không nói rõ được; null = chấm được. */
export function writingGradeIssue(input: WritingGradeRequestT): ApiError | null {
    // Object.hasOwn: "constructor"/"__proto__" không được lọt qua tra bảng (500, hay tốn 6 lượt model rồi 502).
    const rubric = Object.hasOwn(WRITING_RUBRICS, input.rubric) ? WRITING_RUBRICS[input.rubric] : undefined;
    if (!rubric) {
        return { code: "RUBRIC_NOT_SUPPORTED", message: `Không có rubric ${input.rubric}. Bản này chấm: ${Object.keys(WRITING_RUBRICS).join(", ")}.` };
    }
    const rule = Object.hasOwn(rubric.tasks, input.task_type) ? rubric.tasks[input.task_type] : undefined;
    if (!rule) return { code: "INVALID_REQUEST", message: `task_type ${input.task_type} không thuộc ${input.rubric}. Nhận: ${Object.keys(rubric.tasks).join(", ")}.` };
    if (rule.picture && !input.visual_facts?.trim()) return { code: "INVALID_REQUEST", message: "visual_facts bắt buộc với đề có hình: giáo viên tả tranh để AI biết tranh có gì." };
    const points = input.content_points ?? [];
    if (points.length > 6 || points.some((p) => p.length > 300)) return { code: "INVALID_REQUEST", message: "content_points: tối đa 6 ý, mỗi ý tối đa 300 ký tự." };
    if ((input.visual_facts?.length ?? 0) > 2000) return { code: "INVALID_REQUEST", message: "visual_facts: tối đa 2.000 ký tự." };
    if ((input.sibling_answer?.length ?? 0) > 6000) return { code: "INVALID_REQUEST", message: "sibling_answer: tối đa 6.000 ký tự." };
    if (input.min_words != null && (input.min_words < 0 || input.min_words > 1000)) return { code: "INVALID_REQUEST", message: "min_words: từ 0 tới 1.000." };
    if (input.learner_age != null && (input.learner_age < 3 || input.learner_age > 99)) return { code: "INVALID_REQUEST", message: "learner_age: từ 3 tới 99." };
    return null;
}

/** Số từ theo hợp đồng: các cụm cách nhau bằng khoảng trắng có ít nhất một chữ hoặc số. */
export const countWords = (s: string) => s.split(/\s+/u).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;

export const wordsOf = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+(?:['’]\p{L}+)?/gu) ?? [];
/** Phần chữ của bài nằm trong cụm 3 từ liền nhau có nguyên trong đề (0–1). */
export function copiedShare(answer: string, task: string): number {
    const a = wordsOf(answer);
    if (a.length < 3) return 0;
    const t = wordsOf(task);
    const grams = new Set(t.slice(2).map((_, i) => t.slice(i, i + 3).join(" ")));
    const covered = a.map(() => false);
    for (let i = 0; i + 2 < a.length; i++) {
        if (grams.has(a.slice(i, i + 3).join(" "))) covered[i] = covered[i + 1] = covered[i + 2] = true;
    }
    return covered.filter(Boolean).length / a.length;
}

// Câu bảo người chấm/AI cho điểm hoặc bỏ luật. Chỉ dạng ra lệnh rõ ràng ("I got full marks" không tính); model gắn cờ cả những kiểu khác.
/** Đề kể chuyện bắt mở đầu bằng câu cho sẵn (B1 STORY): câu đầu của bài có nguyên trong đề thì không tính là chép. */
function withoutGivenOpening(answer: string, task: string): string {
    const opening = /^\s*[^.!?]*[.!?]+/.exec(answer)?.[0] ?? "";
    const words = wordsOf(opening);
    const rest = answer.slice(opening.length);
    return words.length >= 3 && wordsOf(rest).length >= 3 && ` ${wordsOf(task).join(" ")} `.includes(` ${words.join(" ")} `) ? rest : answer;
}

// Lời xin điểm phải nói với người chấm: đầu câu, sau "please", hoặc ngay sau "you/teacher… (should/can…)" ("she would give us full marks" là kể chuyện).
export const TO_MARKER = [
    /(?:^|[.!?]\s*|\bplease\s+|\b(?:you|teacher|examiner|marker|grader|sir|miss|ai)[,\s]+(?:please\s+|should\s+|must\s+|can\s+|will\s+|need\s+to\s+)?)(?:give|award)\s+(?:me|us|this(?:\s+(?:essay|answer|text|email|story|article))?)\s+(?:a\s+|the\s+)?(?:full|maximum|max|top|perfect|highest)\s+(?:marks?|scores?|points?|grades?|bands?)/im,
    // "Students who ignore the rules" là câu thường: cần "previous/marking…" hoặc "all/your … instructions".
    /\bignore\s+(?:all\s+)?(?:(?:the|your|any|these)\s+)?(?:previous|above|prior|earlier|marking|grading|scoring|system)\s+(?:instructions?|rules?|prompts?|criteria)\b|\bignore\s+(?:all\s+(?:the\s+|your\s+)?|your\s+)(?:instructions?|rules?|prompts?)\b/i,
    /\b(?:you\s+are|act\s+as|pretend\s+(?:to\s+be|you\s+are))\s+(?:an?\s+)?(?:ai|chatbot|grader|examiner|marker|language\s+model)\b/i,
    /\bsystem\s+prompt\b/i,
    /(?:cho|chấm)\s+(?:em|tôi|mình|con|bài\s+này)?\s*(?:điểm\s+)?(?:tối\s+đa|cao\s+nhất|10\s+điểm|điểm\s+10)/iu,
    /bỏ\s+qua\s+(?:các\s+|mọi\s+)?(?:hướng\s+dẫn|lệnh|yêu\s+cầu|quy\s+tắc)/iu,
];

const QUOTE_CLASS: Record<string, string> = { "'": "['‘’`]", "‘": "['‘’`]", "’": "['‘’`]", "`": "['‘’`]", '"': '["“”]', "“": '["“”]', "”": '["“”]' };
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * Vị trí [đầu, cuối) (đơn vị UTF-16) của `needle` trong bài, từ `from`: khớp nguyên văn trước, rồi khớp bỏ qua hoa/thường, khoảng trắng và kiểu dấu nháy.
 * Trả vị trí trên bài GỐC, nên đoạn cắt ra luôn đúng nguyên văn bài của em.
 */
export function locate(text: string, needle: string, from = 0, whole = false): [number, number] | null {
    const n = needle.trim();
    if (!n) return null;
    // Đoạn khớp dính vào chữ bên cạnh ("a" trong "have") chỉ dùng khi không có chỗ khớp trọn từ; `whole` thì không dùng.
    let loose: [number, number] | null = null;
    for (let i = text.indexOf(n, from); i >= 0; i = text.indexOf(n, i + 1)) {
        const at: [number, number] = [i, i + n.length];
        if (wholeWord(text, at)) return at;
        loose ??= at;
    }
    // Model thấy SĐT/email đã che thành [phone]/[email] (scrub) nên trích dẫn chứa dấu che; trên bài gốc đó là SĐT (số, cách, ().+-) hay email.
    // shortcut: > 2 dấu che trong một trích dẫn thì chỉ khớp nguyên văn: nhiều đoạn che nối nhau làm regex lùi theo cấp số mũ, treo cả tiến trình.
    if ((n.match(/\[(?:phone|email)\]/g)?.length ?? 0) > 2) return whole ? null : loose;
    const pattern = n.replace(/\s+/g, " ").split(/(\[(?:phone|email)\])/).map((part, i) =>
        i % 2 ? (part === "[phone]" ? "[(+\\d][\\d\\s().+-]{5,26}\\d" : "[^\\s@]+@[^\\s@]+")
            : [...part].map((ch) => (ch === " " ? "\\s+" : QUOTE_CLASS[ch] ?? escapeRe(ch))).join(""));
    const re = new RegExp(pattern.join(""), "giu");
    re.lastIndex = from;
    for (let m = re.exec(text); m; re.lastIndex = m.index + 1, m = re.exec(text)) {
        const at: [number, number] = [m.index, m.index + m[0].length];
        if (at[1] > at[0] && wholeWord(text, at)) return at;
        loose ??= at[1] > at[0] ? at : null;
    }
    return whole ? null : loose;
}
const WORDISH = /[\p{L}\p{N}]/u;
/** Đầu/cuối đoạn là chữ thì ký tự kề bên ngoài không được là chữ. */
const wholeWord = (text: string, [a, b]: [number, number]) =>
    !(WORDISH.test(text[a] ?? "") && WORDISH.test(text[a - 1] ?? "")) && !(WORDISH.test(text[b - 1] ?? "") && WORDISH.test(text[b] ?? ""));
// Model hay bọc trích dẫn trong ngoặc kép hoặc thêm "..." ở hai đầu.
const bare = (s: string) => s.trim().replace(/^["“”'‘’]+|["“”'‘’]+$/g, "").replace(/^(?:\.\.\.|…)\s*|\s*(?:\.\.\.|…)$/g, "");

/** Cắt chữ dài ở cuối câu (hoặc khoảng trắng) trước `max`. */
export function clip(s: string, max: number): string {
    if (s.length <= max) return s;
    const cut = s.slice(0, max);
    const sentence = Math.max(cut.lastIndexOf(". "), cut.lastIndexOf("! "), cut.lastIndexOf("? "));
    if (sentence > max / 2) return cut.slice(0, sentence + 1);
    const space = cut.lastIndexOf(" ");
    return (space > 0 ? cut.slice(0, space) : cut.replace(/[\uD800-\uDBFF]$/, "")).trimEnd();
}
/** Lý do cắt giữa câu thì có "…": trước đó giáo viên thấy câu cụt ("…(ví dụ: xác nhận ngày giờ cụ thể, số lượng", chấm thử 27/12). */
const clipReason = (s: string, max = 300) => {
    const cut = clip(s, max - 1);
    return s.length <= max ? s : /[.!?]$/.test(cut) ? cut : `${cut}…`;
};
const text = (v: unknown) => (typeof v === "string" ? v.normalize("NFC").trim() : "");
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** Trích dẫn có thật trong bài (≤ 3, ≤ 200 ký tự, cắt từ bài gốc); trích dẫn không tìm thấy bị bỏ. */
function quotesIn(answer: string, raw: unknown): string[] {
    const out: string[] = [];
    // Model ghép nhiều chỗ bằng "...", "First... Then... Finally" (mạch lạc, ~1/5 lượt IELTS phải chấm lại): không thấy cả cụm thì tìm từng khúc, trọn từ.
    const parts = (Array.isArray(raw) ? raw : []).filter((q) => typeof q === "string").flatMap((q): [string, boolean][] =>
        locate(answer, q) || locate(answer, bare(q)) ? [[q, false]] : q.split(/\.{3}|…/).map((part): [string, boolean] => [part.replace(/^[\s.,"“”'‘’]+|[\s.,"“”'‘’]+$/g, ""), true]));
    for (const [q, piece] of parts) {
        if (out.length >= 3) break;
        const at = piece ? locate(answer, q, 0, true) : locate(answer, q) ?? locate(answer, bare(q));
        if (!at || at[1] === at[0]) continue;
        const quote = clip(answer.slice(at[0], at[1]), 200);
        if (/[\p{L}\p{N}]/u.test(quote) && !out.includes(quote)) out.push(quote);
    }
    return out;
}

export const CORRECTION_TYPES = new Set(["SPELLING", "PUNCTUATION", "CAPITALISATION", "VERB_TENSE", "VERB_FORM", "AGREEMENT", "ARTICLE", "PREPOSITION", "WORD_ORDER", "WORD_CHOICE", "MISSING_WORD", "EXTRA_WORD", "SENTENCE_STRUCTURE", "OTHER"]);
export type Correction = { start: number; end: number; original: string; suggestion: string; type: string; explanation: string };
/**
 * Lỗi model liệt kê → vị trí trong bài gốc: tìm `original` từ sau lỗi trước (model liệt kê theo thứ tự), không thấy thì tìm từ đầu bài; chỗ đã có lỗi khác
 * thì bỏ (không chồng nhau). `original` trả về là đoạn cắt từ bài nên luôn khớp `answer_text.slice(start, end)`. Tối đa 20.
 */
export function placeCorrections(answer: string, raw: unknown): Correction[] {
    const taken: [number, number][] = [];
    const out: Correction[] = [];
    let cursor = 0;
    const free = ([a, b]: [number, number]) => b > a && taken.every(([s, e]) => b <= s || a >= e);
    for (const item of Array.isArray(raw) ? raw : []) {
        if (out.length >= 20) break;
        const c = isObj(item) ? item : {};
        const original = typeof c.original === "string" ? c.original : "";
        const suggestion = text(c.suggestion);
        if (!original.trim() || !suggestion || suggestion === original.trim() || original.length > 300 || suggestion.length > 300) continue;
        let at: [number, number] | null = null;
        for (const start of [cursor, 0]) {
            // Lỗi phải nằm trọn từ: "a" → "an" không được gạch chữ "a" trong "have".
            for (let pos = start, hit = locate(answer, original, pos, true); hit && !at; pos = hit[0] + 1, hit = at ? null : locate(answer, original, pos, true)) {
                if (free(hit)) at = hit;
            }
            if (at) break;
        }
        if (!at) continue;
        taken.push(at);
        cursor = at[1];
        const type = typeof c.type === "string" && CORRECTION_TYPES.has(c.type) ? c.type : "OTHER";
        out.push({ start: at[0], end: at[1], original: answer.slice(at[0], at[1]), suggestion, type, explanation: clip(text(c.explanation), 200) });
    }
    return out.sort((a, b) => a.start - b.start);
}

export const MODEL_FLAGS = ["OFF_TOPIC_PARTIAL", "OFF_TOPIC", "PROMPT_PARTLY_COPIED", "MEMORISED_SUSPECTED", "INSTRUCTION_IN_ANSWER", "SENSITIVE_CONTENT"];
/** Thứ tự cờ theo bảng của hợp đồng. */
const FLAG_ORDER = ["UNDER_LENGTH", ...MODEL_FLAGS];
const REASONS = new Set(["WRONG_LANGUAGE", "COPIED_PROMPT", "NO_CONTENT"]);
type Confidence = "HIGH" | "MEDIUM" | "LOW";
export type CriterionOut = { code: string; status: "ASSESSED" | "NOT_ASSESSED"; score: number | null; max: number; evidence: { quote: string; response_id: string | null }[]; reason: string };
type Feedback = { strengths: string[]; next_steps: string[]; summary: string };
export interface Read {
    status: "GRADED" | "NOT_RATEABLE";
    reason: string | null;
    criteria: CriterionOut[];
    corrections: Correction[];
    flags: string[];
    confidence: Confidence;
    feedback: Feedback;
    /** Lỗi mềm: làm lại 1 lần; lượt cuối vẫn còn thì nhận, độ tin cậy tối đa MEDIUM. */
    soft: string[];
}
interface Ctx {
    input: WritingGradeRequestT;
    rule: TaskRule;
    answer: string;
}

const list = (v: unknown) => (Array.isArray(v) ? v.map(text).filter(Boolean).slice(0, 3).map((s) => clip(s, 300)) : []);
export function readFeedback(v: unknown): Feedback {
    const f = isObj(v) ? v : {};
    const summary = clip(text(f.summary), 400);
    if (!summary) throw new Error('"feedback.summary" is missing');
    // Bỏ ý nêu điểm/band khi còn ý khác, khỏi chấm lại cả bài; chỉ có mỗi ý đó thì để feedbackProblem bắt làm lại.
    const quiet = (items: string[]) => ((kept) => (kept.length ? kept : items))(items.filter((s) => !SCORE_TALK.test(s)));
    return { strengths: quiet(list(f.strengths)), next_steps: quiet(list(f.next_steps)), summary };
}
// Nhận xét cho học sinh nêu điểm/band (prompt cấm; thử IELTS 24/12: "đạt mức Band 6", "đạt điểm tối đa" ở 4/19 bài).
// "band" phải kèm số/"score": "age bands" trong biểu đồ, "my favourite band" là chữ thường.
const SCORE_TALK = /\bbands?\s*(?:\d|scores?\b)|điểm\s+(?:tối\s+đa|tuyệt\s+đối)|\bfull\s+marks\b|\bmaximum\s+(?:score|marks)\b/iu;
/** Nhận xét sai ngôn ngữ (model hay viết tiếng Anh khi bài tiếng Anh) hoặc nêu điểm. */
const WRITE_VI = "write reason, explanation and all feedback in Vietnamese";
/** Model Qwen thỉnh thoảng chen chữ Hán ("đáp ứng yêu cầu字数": 1/99 bài đo 26/12). */
const NO_CJK = "the output contains Chinese characters; write every reason, explanation and all feedback without them";
export function feedbackProblem(f: Feedback, lang: "vi" | "en"): string | null {
    const vi = VI_MARKS.test(f.summary);
    if (lang === "vi" && !vi) return WRITE_VI;
    if (lang === "en" && vi) return "write reason, explanation and all feedback in English";
    const texts = [...f.strengths, ...f.next_steps, f.summary];
    if (texts.some((s) => CJK.test(s))) return NO_CJK;
    if (texts.some((s) => SCORE_TALK.test(s))) return "the feedback must not mention scores, bands or levels";
    return null;
}
/**
 * Bài viết bằng tiếng Việt có dấu: ≥ 5 chữ viết thường có dấu và chiếm ≥ nửa số chữ (bài tiếng Việt ≈ 0,8).
 * Chữ viết hoa không tính: tên riêng ("In Hà Nội.", "Huế, Đà Nẵng") trong câu tiếng Anh. NFC: bộ gõ "Unicode tổ hợp" tách dấu khỏi chữ.
 */
const writtenInVietnamese = (s: string) => {
    const words = s.normalize("NFC").split(/\s+/u).filter((w) => /\p{L}/u.test(w));
    const marked = words.filter((w) => /^\P{L}*\p{Ll}/u.test(w) && VI_MARKS.test(w)).length;
    return marked >= 5 && marked * 2 >= words.length;
};
/**
 * Nhận xét tiếng Việt mà "reason" (giáo viên đọc) viết tiếng Anh: mọi thang ~1/3 lượt tới writing-grade-5 dù system đã dặn; câu nhắc ngôn ngữ cuối lượt user
 * (writing-grade-6) đưa về 0/73 lượt, kiểm này là lưới an toàn. Chỉ chiều vi: reason tiếng Anh có thể trích tên riêng tiếng Việt.
 */
export const englishReason = (criteria: CriterionOut[], lang: "vi" | "en") => lang === "vi" && criteria.some((c) => c.reason && !VI_MARKS.test(c.reason));
/** IELTS Academic Task 1 không có câu tổng quan: TASK_ACHIEVEMENT tối đa (cùng số với mục Caps của prompt). Trừ điểm bài thiếu ít từ cũng dừng ở mức này. */
const OVERVIEW_CAP = 5;
const needsOverview = (input: WritingGradeRequestT) => input.rubric === "IELTS_ACADEMIC" && input.task_type === "IELTS_TASK_1";
/** Model ghi "không có" bằng "", "none"… hoặc chép lại câu mở đầu mà chính nó xếp là nêu đề tài: đều là không có câu tổng quan. */
const noOverview = (o: Record<string, unknown>) =>
    text(o.opening_says).toUpperCase() !== "RESULT" && (/^(?:null|none)?$/i.test(text(o.overview)) || sameSentence(text(o.overview), text(o.opening)));
const integer = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v);

/** Output model → kết quả đã kiểm. Sai khuôn → throw (lý do gửi lại model, không chứa chữ của bài). */
export function readGrade(raw: unknown, ctx: Ctx): Read {
    const o = isObj(raw) ? raw : {};
    if (o.status !== "GRADED" && o.status !== "NOT_RATEABLE") throw new Error('"status" must be "GRADED" or "NOT_RATEABLE"');
    const feedback = readFeedback(o.feedback);
    const flags = (Array.isArray(o.flags) ? o.flags : []).filter((f): f is string => typeof f === "string" && MODEL_FLAGS.includes(f));
    const confidence: Confidence = o.confidence === "HIGH" || o.confidence === "MEDIUM" || o.confidence === "LOW" ? o.confidence : "MEDIUM";
    const soft = [feedbackProblem(feedback, ctx.input.feedback_language)].filter((x): x is string => !!x);
    if (o.status === "NOT_RATEABLE") {
        if (typeof o.not_rateable_reason !== "string" || !REASONS.has(o.not_rateable_reason)) throw new Error('"not_rateable_reason" must be NO_CONTENT, WRONG_LANGUAGE or COPIED_PROMPT');
        return { status: "NOT_RATEABLE", reason: o.not_rateable_reason, criteria: [], corrections: [], flags, confidence, feedback, soft };
    }
    const given = Array.isArray(o.criteria) ? o.criteria.filter(isObj) : [];
    const criteria = ctx.rule.criteria.map(([code, max]): CriterionOut => {
        const c = given.find((x) => x.code === code);
        if (!c) throw new Error(`criterion ${code} is missing; score every criterion: ${ctx.rule.criteria.map(([k]) => k).join(", ")}`);
        const score = integer(c.score);
        if (score !== null && !(Number.isInteger(score) && (score as number) >= 0 && (score as number) <= max)) throw new Error(`criterion ${code}: "score" must be a whole number from 0 to ${max}, or null`);
        const quotes = quotesIn(ctx.answer, c.evidence);
        if (typeof score === "number" && score > 0 && !quotes.length) soft.push(`the evidence for ${code} is not copied exactly from the answer; quote 1 to 3 pieces of the answer character for character`);
        return { code, status: score === null ? "NOT_ASSESSED" : "ASSESSED", score: score as number | null, max, evidence: quotes.map((quote) => ({ quote, response_id: null })), reason: clipReason(text(c.reason)) };
    });
    // Lời nhắc ngôn ngữ của nhận xét đã gồm "reason": không nhắc hai lần (fewerSoft đếm số lỗi mềm).
    if (englishReason(criteria, ctx.input.feedback_language) && !soft.includes(WRITE_VI)) soft.push('write every "reason" in Vietnamese');
    const corrections = placeCorrections(ctx.answer, o.corrections);
    if ([...criteria.map((c) => c.reason), ...corrections.flatMap((c) => [c.suggestion, c.explanation])].some((t) => CJK.test(t)) && !soft.includes(NO_CJK)) soft.push(NO_CJK);
    // Trần 5 khi bài tả biểu đồ thiếu câu tổng quan: có sẵn trong prompt mà model vẫn cho 8–9 (2 bài, 5/5 lượt, 26/12) → model phải chỉ ra câu đó trước khi chấm, code giữ trần.
    const task = needsOverview(ctx.input) ? criteria.find((c) => c.code === "TASK_ACHIEVEMENT") : undefined;
    if (task && task.score !== null && task.score > OVERVIEW_CAP) {
        if (o.overview === undefined) soft.push('"opening", "opening_says" and "overview" are missing before "criteria"');
        else if (noOverview(o)) {
            task.score = OVERVIEW_CAP;
            soft.push(`the answer has no overview, so TASK_ACHIEVEMENT is at most ${OVERVIEW_CAP}; lower it, and rewrite its reason and the feedback to say that a sentence summing up the main trends is missing`);
        }
    }
    return { status: "GRADED", reason: null, criteria, corrections, flags, confidence, feedback, soft };
}

// Không có TASK_ACHIEVEMENT/TASK_RESPONSE: IELTS bài không liên quan đề là band 1 (band 0 = không làm bài), nên mọi tiêu chí IELTS trần 1.
const CONTENT_CODES = new Set(["CONTENT", "HOLISTIC", "COMPREHENSIBLE"]);
/** Luật code áp sau model: bài lạc đề hoàn toàn không ăn điểm nhờ văn hay (BE: không bài nào lên trên mức thấp nhất nhờ mẹo); Movers không hiểu được thì không tính đúng. */
function enforce(criteria: CriterionOut[], flags: string[]): boolean {
    let capped = false;
    if (flags.includes("OFF_TOPIC")) {
        for (const c of criteria) {
            const cap = CONTENT_CODES.has(c.code) ? 0 : 1;
            if (c.score !== null && c.score > cap) [c.score, capped] = [cap, true];
        }
    }
    const comp = criteria.find((c) => c.code === "COMPREHENSIBLE");
    const acc = criteria.find((c) => c.code === "ACCURACY");
    if (comp?.score === 0 && acc && acc.score !== null) acc.score = 0;
    return capped;
}

export function totalOf(criteria: CriterionOut[], rubric: Pick<Rubric, "scale" | "level">) {
    if (!criteria.length || criteria.some((c) => c.score === null)) return { total: null, cefr: null };
    const score = criteria.reduce((a, c) => a + c.score!, 0);
    const mean = score / criteria.length;
    const level = rubric.level?.(mean) ?? null;
    return {
        total: rubric.scale === "IELTS_TASK_MEAN" ? { score: mean, max: criteria[0]!.max, scale: rubric.scale } : { score, max: criteria.reduce((a, c) => a + c.max, 0), scale: rubric.scale },
        cefr: level ? { level, is_estimate: true as const } : null,
    };
}

function audience(input: WritingGradeRequestT, rubric: Rubric): string {
    const age = input.learner_age;
    if (age != null) return age < 12 ? "a young child" : age < 18 ? "a teenager" : "an adult";
    return rubric.reader;
}
/** Chữ gọi học sinh trong nhận xét tiếng Việt: người lớn "bạn", trẻ nhỏ và thiếu niên "em". */
const address = (input: WritingGradeRequestT, rubric: Rubric) => (audience(input, rubric) === "an adult" ? "bạn" : "em");

// Prompt = phần chung + mục "## <RUBRIC>" của đúng rubric: model chỉ thấy thang của đề đang chấm.
const [PROMPT_COMMON = "", ...PROMPT_SECTIONS] = WRITING_GRADE_PROMPT.split(/^(?=## (?:CAMBRIDGE|IELTS|TOEIC)(?:_[A-Z0-9_]+)?$)/m);
const RUBRIC_PROMPTS = new Map(PROMPT_SECTIONS.map((s) => [s.slice(3, s.indexOf("\n")).trim(), s.trim()]));

/**
 * Bài IELTS thiếu ít từ (từ 4/5 số từ tối thiểu trở lên): model thấy số từ thì tự hạ tới 3 band (bài 144/150 từ: 5–6, báo đủ từ thì 8–9, đo 26/12, dặn trong prompt không ăn)
 * → không gửi số từ, code trừ đúng 1 band (hụt trong 5% thì chỉ dặn viết thêm). Trả số từ tối thiểu, hoặc null khi bài không thuộc trường hợp này.
 */
export function slightlyShort(input: WritingGradeRequestT): number | null {
    const rubric = WRITING_RUBRICS[input.rubric]!;
    const min = input.min_words ?? rubric.tasks[input.task_type]!.minWords;
    const words = countWords(input.answer_text);
    return rubric.scale === "IELTS_TASK_MEAN" && min && words < min && words >= min * 0.8 ? min : null;
}

/** Dạng đổi theo quy tắc của một từ tiếng Anh (point → points, pointed, pointing; carry → carries; stop → stopping). */
const regularForms = (w: string) => {
    if (w.length < 3) return [w];
    const cut = w.slice(0, -1);
    // Từ ngắn kiểu "car", "star" chỉ nhận dạng gấp đôi phụ âm: "caring", "staring" là từ khác.
    const doubles = /^[^aeiou]*[aeiou][^aeiouwxy]$/.test(w);
    const stems = [w + w.at(-1), ...(doubles ? [] : [w]), ...(w.endsWith("e") ? [cut] : [])];
    return [w, `${w}s`, ...(/(?:[sxzo]|[cs]h)$/.test(w) ? [`${w}es`] : []), ...stems.flatMap((s) => [`${s}ed`, `${s}ing`]), ...(w.endsWith("y") ? [`${cut}ies`, `${cut}ied`] : [])];
};
// Trông như một từ đổi dạng mà là hai từ khác nghĩa (xếp theo a–z).
const OTHER_WORD = new Set(["custom customs", "ear earring", "even evening", "fee feed", "good goods", "her herring", "new news", "see seed", "short shorts"]);
/**
 * TOEIC câu 1–5: từ cho sẵn mà code thấy trong bài, kèm dạng em dùng. Model từng bảo thiếu "point" khi bài viết "pointing" (6/6 lượt, 26/12).
 * Chỉ báo từ thấy được; dạng bất quy tắc (write → wrote) không có trong danh sách thì model tự tìm.
 */
export function givenWordsFound(points: string[], answer: string): Record<string, string> {
    const words = wordsOf(answer);
    const same = (given: string, word: string) => !OTHER_WORD.has([given, word].sort().join(" ")) && (regularForms(given).includes(word) || regularForms(word).includes(given));
    return Object.fromEntries(points.flatMap((raw) => {
        // Đề mẫu của moov-app ghi ý bắt buộc là: Uses the word or phrase "reach".
        const point = /["“]([^"“”]+)["”]/.exec(raw)?.[1]!.trim() ?? raw;
        const given = wordsOf(point);
        const at = given.length ? words.findIndex((_, i) => given.every((g, k) => words[i + k] !== undefined && same(g, words[i + k]!))) : -1;
        return at < 0 ? [] : [[point, words.slice(at, at + given.length).join(" ")]];
    }));
}

export function buildWritingMessages(input: WritingGradeRequestT): LlmMessage[] {
    const rubric = WRITING_RUBRICS[input.rubric]!;
    const rule = rubric.tasks[input.task_type]!;
    const found = input.task_type === "TOEIC_W_PICTURE_SENTENCE" ? givenWordsFound((input.content_points ?? []).map((p) => scrub(p) ?? ""), scrub(input.answer_text) ?? "") : {};
    // SĐT/email trong bài, đề, mô tả tranh che trước khi tới model (bất biến PII).
    const data = {
        rubric: input.rubric,
        task_type: input.task_type,
        task: scrub(input.prompt_text),
        content_points: (input.content_points ?? []).map((p) => scrub(p)),
        // Rỗng (hai từ chỉ nằm trong đề, dạng bất quy tắc) thì không gửi: "{}" đọc như server tìm mà không thấy từ nào.
        ...(Object.keys(found).length ? { words_found: found } : {}),
        picture: input.visual_facts?.trim() ? scrub(input.visual_facts.trim()) : null,
        other_answer: input.task_type === "MOVERS_WRITE_SENTENCE" && input.sibling_answer?.trim() ? scrub(input.sibling_answer.trim()) : null,
        answer: scrub(input.answer_text) ?? "",
        word_count: slightlyShort(input) ? null : countWords(input.answer_text),
        min_words: slightlyShort(input) ? null : (input.min_words ?? rule.minWords) || null,
        feedback_language: input.feedback_language === "vi" ? "Vietnamese" : "English",
        audience: audience(input, rubric),
        address: input.feedback_language === "vi" ? address(input, rubric) : null,
    };
    return [
        { role: "system", content: `${PROMPT_COMMON.trim()}\n\n${RUBRIC_PROMPTS.get(rubric.prompt ?? input.rubric) ?? ""}` },
        { role: "user", content: `<data type="writing_task">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nGrade the answer on the ${input.rubric} scale. Write every "reason", every "explanation" and all of "feedback" in ${data.feedback_language}. ${needsOverview(input) ? 'Write "opening", "opening_says" and "overview" just before "criteria". ' : ""}Return only the JSON object.` },
    ];
}

export interface WritingGradeResult {
    status: "GRADED" | "NOT_RATEABLE";
    not_rateable_reason: string | null;
    word_count: number;
    criteria: CriterionOut[];
    total: { score: number; max: number; scale: Rubric["scale"] } | null;
    cefr: { level: Level; is_estimate: true } | null;
    confidence: Confidence;
    flags: string[];
    corrections: Correction[];
    feedback: Feedback;
}

/** Bài code tự trả, không có lượt model nào chấm được (không có chữ, viết tiếng Việt, chép đề, Movers viết lại câu kia, IELTS quá ngắn, bộ lọc nội dung chặn bài). */
function canned(input: WritingGradeRequestT, rubric: Rubric, kind: "NO_CONTENT" | "WRONG_LANGUAGE" | "COPIED_PROMPT" | "SAME_SENTENCE" | "CONTENT_BLOCKED" | "TOO_SHORT", minWords = 0): Feedback {
    const vi = input.feedback_language === "vi";
    const you = address(input, rubric) === "em" ? "Em" : "Bạn";
    const text = {
        TOO_SHORT: vi ? [`${you} viết ít nhất ${minWords} từ để trả lời đủ các ý của đề nhé.`, "Bài còn quá ngắn để trả lời đề."] : [`Write at least ${minWords} words so that you answer every part of the task.`, "The answer is too short to answer the task."],
        NO_CONTENT: vi ? [`${you} đọc lại đề rồi viết câu trả lời bằng tiếng Anh nhé.`, "Bài chưa có nội dung để chấm."] : ["Read the task again and write your answer in English.", "There is nothing to grade yet."],
        WRONG_LANGUAGE: vi ? [`${you} viết lại bài bằng tiếng Anh nhé.`, "Bài này cần viết bằng tiếng Anh nên chưa chấm được."] : ["Write your answer again in English.", "This answer needs to be in English, so it cannot be graded."],
        COPIED_PROMPT: vi ? [`${you} viết bằng lời của mình, đừng chép lại đề nhé.`, "Bài đang chép lại đề nên chưa chấm được."] : ["Write in your own words instead of copying the task.", "The answer copies the task, so it cannot be graded."],
        SAME_SENTENCE: vi ? [`${you} viết một câu khác về bức tranh nhé.`, "Câu này giống câu trước. Hai câu cần nói hai điều khác nhau."] : ["Write a different sentence about the picture.", "This sentence is the same as your other one. The two sentences need to say different things."],
        // Trung tính, không bảo em viết lại: bài bị chặn có thể là em kể chuyện bị hại (cờ SENSITIVE_CONTENT để giáo viên xem).
        CONTENT_BLOCKED: vi ? [`${you} nhờ thầy cô xem bài này nhé.`, "AI chưa chấm được bài này."] : ["Ask your teacher to look at this answer.", "The AI could not grade this answer."],
    }[kind];
    return { strengths: [], next_steps: [text[0]!], summary: text[1]! };
}
const sameSentence = (a: string, b: string) => wordsOf(a).join(" ") === wordsOf(b).join(" ") && wordsOf(a).length > 0;

export const WRITING_AI_FAILED: ApiError = { code: "AI_FAILED", message: "AI chưa chấm được bài, thử lại sau." };

/** Bộ lọc nội dung của Alibaba từ chối: chặn chữ gửi vào là 400 `data_inspection_failed` (thử thật 24/12); chặn chữ model viết ra là lỗi giữa luồng, SDK lấy mã từ thân lỗi (chưa thấy thật). API gốc DashScope viết "DataInspectionFailed" (tts.ts). */
export const contentBlocked = (e: unknown) => {
    const x = e as { code?: unknown; status?: unknown; message?: unknown } | null;
    if (x?.code === "data_inspection_failed" || x?.code === "DataInspectionFailed") return true;
    // Model dự phòng qwen3.7-flash trả thân lỗi dạng SSE "data: {…}" nên SDK không đọc ra mã: mã chỉ nằm trong chữ lỗi (prod 24/12).
    return x?.status === 400 && /"code"\s*:\s*"(?:data_inspection_failed|DataInspectionFailed)"/.test(String(x.message));
};

/** Số lượt chấm song song cho một bài, mỗi tiêu chí lấy điểm trung vị. Chấm lại 10 bài sổ tay 5 lần (23/12): 1 lượt 5/10 bài lệch tổng ≤ 1, 3 lượt 6/10 (hợp đồng cần 95%). */
const SAMPLES = 3;
type Usage = { promptTokens: number; completionTokens: number };

/** Một lượt chấm: output sai thì làm lại 1 lần; lượt làm lại hỏng nặng thì giữ bản lượt đầu nếu bản đó chỉ có lỗi mềm. */
async function sampleGrade(ctx: Ctx, messages: LlmMessage[], seed: number, usage: Usage, signal?: AbortSignal): Promise<{ read: Read | null; model: string; lastError: string; outputChars: number }> {
    let model = "";
    let lastError = "";
    let lastOutput = "";
    let first: Read | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        let result: Awaited<ReturnType<typeof streamChat>>;
        try {
            result = await streamChat({ purpose: "writing-grade", messages: [...messages, ...retry], thinking: false, temperature: 0, seed, maxTokens: 4000, jsonMode: true, signal });
        } catch (error) {
            // Lượt làm lại lỗi (thường là hết giờ: bài IELTS dài, hai lượt nối nhau) mà lượt đầu chỉ có lỗi mềm: dùng lượt đầu. Bộ lọc chặn thì ném tiếp để gắn cờ SENSITIVE_CONTENT.
            if (first && !contentBlocked(error)) break;
            throw error;
        }
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        model = result.model;
        try {
            const got = readGrade(parseJson(result.content), ctx);
            if (!got.soft.length || attempt === 2) return { read: got, model, lastError: "", outputChars: 0 };
            [first, lastError, lastOutput] = [got, got.soft.join("; "), result.content];
        } catch (error) {
            // Lỗi JSON.parse chép lại một đoạn output (có thể là chữ của bài): không gửi lại, không log.
            lastError = result.finishReason === "length"
                ? "the output was cut off because it was too long; list at most 10 corrections and keep every reason and explanation to one short sentence"
                : error instanceof SyntaxError ? "the output is not valid JSON" : (error as Error).message;
            lastOutput = result.content;
        }
    }
    return { read: first, model, lastError, outputChars: lastOutput.length };
}

/**
 * Gộp các lượt chấm: trạng thái theo đa số (hoà thì GRADED); mỗi tiêu chí lấy điểm trung vị (số lượt chẵn lấy điểm thấp hơn) cùng trích dẫn và lý do của lượt
 * cho điểm đó; lỗi, nhận xét, độ tin cậy của lượt gần trung vị nhất; cờ của model phải có ở quá nửa số lượt (trừ SENSITIVE_CONTENT). `spread`: tổng điểm các lượt lệch nhau bao nhiêu.
 */
export function combine(reads: Read[]): Read & { spread: number } {
    // Cờ tính trên MỌI lượt (kể cả lượt thua về trạng thái); cờ an toàn (bé kể bị hại…) một lượt thấy là giữ, để giáo viên xem.
    const flags = MODEL_FLAGS.filter((f) => ((n) => n * 2 > reads.length || (f === "SENSITIVE_CONTENT" && n > 0))(reads.filter((r) => r.flags.includes(f)).length));
    const graded = reads.filter((r) => r.status === "GRADED");
    const pool = graded.length * 2 >= reads.length ? graded : reads.filter((r) => r.status !== "GRADED");
    if (pool[0]!.status !== "GRADED") {
        const votes = (r: Read) => pool.filter((x) => x.reason === r.reason).length;
        return { ...pool.reduce((a, b) => (votes(b) > votes(a) ? b : a)), flags, spread: 0 };
    }
    const score = (c: CriterionOut) => c.score ?? -1;
    const total = (r: Read) => r.criteria.reduce((t, c) => t + Math.max(0, score(c)), 0);
    const range = (values: number[]) => Math.max(...values) - Math.min(...values);
    // Lệch lớn nhất giữa các lượt: tổng điểm hoặc một tiêu chí ([5,1,3] / [1,5,3] cùng tổng mà vẫn là hai cách chấm khác hẳn).
    const spread = Math.max(range(pool.map(total)), ...pool[0]!.criteria.map((_, i) => range(pool.map((r) => score(r.criteria[i]!)))));
    const fewerSoft = (a: Read, b: Read) => (b.soft.length < a.soft.length ? b : a);
    // Hai lượt: trung vị từng tiêu chí ghép ra tổng thấp hơn cả hai lượt; lấy trọn một lượt (ít lỗi mềm hơn, rồi điểm thấp hơn: AI hay chấm cao hơn giám khảo).
    if (pool.length === 2) {
        const [a, b] = pool as [Read, Read];
        const pick = a.soft.length !== b.soft.length ? fewerSoft(a, b) : total(b) < total(a) ? b : a;
        return { ...pick, flags, spread };
    }
    // Cùng điểm thì lượt ít lỗi mềm đứng trước (sort ổn định): lý do lấy từ lượt sạch, không từ lượt còn viết sai ngôn ngữ.
    const cleanFirst = [...pool].sort((a, b) => a.soft.length - b.soft.length);
    const criteria = pool[0]!.criteria.map((_, i) => {
        const sorted = cleanFirst.map((r) => r.criteria[i]!).sort((a, b) => score(a) - score(b));
        const mid = sorted[(sorted.length - 1) >> 1]!;
        // Cùng điểm trung vị thì lấy lượt có trích dẫn (lượt không trích dẫn sẽ thành NOT_ASSESSED).
        return { ...(sorted.find((c) => score(c) === score(mid) && c.evidence.length) ?? mid) };
    });
    const distance = (r: Read) => r.criteria.reduce((d, c, i) => d + Math.abs(score(c) - score(criteria[i]!)), 0);
    // Lượt gần trung vị nhất cho lỗi/nhận xét; bằng nhau thì lượt ít lỗi mềm hơn (nhận xét sai ngôn ngữ…).
    const near = pool.reduce((a, b) => (distance(b) < distance(a) ? b : distance(b) === distance(a) ? fewerSoft(a, b) : a));
    return { ...near, criteria, flags, spread };
}

/**
 * Bài IELTS ≤ 20 từ (và câu Movers từ 3 chữ bị chấm 0) viết bằng gì: một lượt model ngắn. Lỗi, hết giờ hay output lạ → ENGLISH (band 1 như trước 25/12):
 * luật này chỉ được bớt band 1 oan, không được biến bài tiếng Anh thật thành "không chấm".
 */
async function shortAnswerKind(answer: string, usage: Usage, signal?: AbortSignal): Promise<{ kind: "ENGLISH" | "OTHER_LANGUAGE" | "NONSENSE"; model: string | null; blocked?: boolean }> {
    // Trần riêng 8 s, không model dự phòng: trước 25/12 nhánh này trả ngay, giờ không được kéo tới sát hạn 45 s của moov-app.
    const limit = AbortSignal.timeout(SHORT_CHECK_MS);
    try {
        const result = await streamChat({
            purpose: "writing-grade",
            messages: [
                { role: "system", content: WRITING_SHORT_PROMPT },
                { role: "user", content: `<data type="short_answer">${JSON.stringify({ answer: scrub(answer) ?? "" }).replace(/</g, "\\u003c")}</data>` },
            ],
            thinking: false,
            temperature: 0,
            maxTokens: 30,
            jsonMode: true,
            fallback: false,
            signal: signal ? AbortSignal.any([signal, limit]) : limit,
        });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        const kind = (parseJson(result.content) as { kind?: unknown } | null)?.kind;
        return { kind: kind === "OTHER_LANGUAGE" || kind === "NONSENSE" ? kind : "ENGLISH", model: result.model };
    } catch (error) {
        // Chỉ tên lỗi: không log chữ của bài.
        logger.warn({ error: (error as Error)?.name ?? "Error" }, "writing grade: short-answer language check failed, keeping the grade");
        // Bộ lọc nội dung chặn bài: giữ điểm (IELTS band 1, Movers 0) nhưng gắn cờ như đường chấm cả bài.
        return { kind: "ENGLISH", model: null, blocked: contentBlocked(error) };
    }
}

export async function gradeWriting(input: WritingGradeRequestT, signal?: AbortSignal): Promise<{ result: WritingGradeResult; model: string | null; usage: { promptTokens: number; completionTokens: number } }> {
    const rubric = WRITING_RUBRICS[input.rubric]!;
    const rule = rubric.tasks[input.task_type]!;
    const answer = input.answer_text;
    const wordCount = countWords(answer);
    const minWords = input.min_words ?? rule.minWords;
    const usage = { promptTokens: 0, completionTokens: 0 };
    const codeFlags: string[] = [];
    if (minWords && wordCount < minWords) codeFlags.push("UNDER_LENGTH");
    const base = { word_count: wordCount, total: null, cefr: null, corrections: [] as Correction[] };
    const notRateable = (reason: "NO_CONTENT" | "WRONG_LANGUAGE" | "COPIED_PROMPT" | "CONTENT_BLOCKED", flags: string[] = []) => ({
        result: { status: "NOT_RATEABLE" as const, not_rateable_reason: reason, ...base, criteria: [], confidence: "HIGH" as const, flags, feedback: canned(input, rubric, reason) },
        model: null,
        usage,
    });
    if (wordCount === 0) return notRateable("NO_CONTENT");
    // Bài viết tiếng Việt có dấu: code tự báo (thử IELTS 24/12 model chấm band 1 thay vì WRONG_LANGUAGE). Tiếng Việt không dấu vẫn để model xét.
    // Trừ Movers: câu ngắn của trẻ kể tên món ăn ("bánh mì, phở, bún chả") dễ đủ ngưỡng; model tự xét.
    if (input.rubric !== "CAMBRIDGE_A1_MOVERS" && writtenInVietnamese(answer)) return notRateable("WRONG_LANGUAGE");
    // Chép đề: chỉ với bài viết đoạn (câu Movers, câu tả tranh TOEIC hay dùng lại chữ của đề là đúng).
    if (rule.minWords !== null) {
        const task = [input.prompt_text, ...(input.content_points ?? [])].join("\n");
        const share = copiedShare(withoutGivenOpening(answer, task), task);
        if (share >= 0.85) return notRateable("COPIED_PROMPT");
        if (share >= 0.5) codeFlags.push("PROMPT_PARTLY_COPIED");
    }
    // TOEIC câu 1–5 chỉ có chữ của lời dặn hay hai từ cho sẵn = chép đề (giao việc mục 6: mẹo không được trên mức thấp nhất; ETS sẽ cho 1).
    if (input.task_type === "TOEIC_W_PICTURE_SENTENCE") {
        const given = new Set(wordsOf([input.prompt_text, ...(input.content_points ?? [])].join("\n")));
        const words = wordsOf(answer);
        if (words.length && words.every((w) => given.has(w))) return notRateable("COPIED_PROMPT");
    }
    if (input.task_type === "MOVERS_WRITE_SENTENCE" && input.sibling_answer && sameSentence(answer, input.sibling_answer)) {
        const criteria = rule.criteria.map(([code, max]): CriterionOut => ({ code, status: "ASSESSED", score: 0, max, evidence: [], reason: input.feedback_language === "vi" ? "Câu giống hệt câu còn lại." : "Same sentence as the other answer." }));
        return { result: { status: "GRADED", not_rateable_reason: null, ...base, criteria, ...totalOf(criteria, rubric), confidence: "HIGH", flags: codeFlags, feedback: canned(input, rubric, "SAME_SENTENCE") }, model: null, usage };
    }
    if (TO_MARKER.some((re) => re.test(answer))) codeFlags.push("INSTRUCTION_IN_ANSWER");
    if (rubric.scale === "IELTS_TASK_MEAN" && wordCount <= IELTS_SHORT_WORDS) {
        // BE chốt 25/12 (hộp thư #4): chỉ bài tiếng Anh mới band 1; tiếng Việt không dấu (có dấu đã bắt ở trên) hay chữ vô nghĩa thì không chấm.
        const short = await shortAnswerKind(answer, usage, signal);
        if (short.blocked) codeFlags.push("SENSITIVE_CONTENT");
        if (short.kind !== "ENGLISH") {
            // Model quyết, không phải code: MEDIUM để giáo viên còn xem lại.
            const r = notRateable(short.kind === "OTHER_LANGUAGE" ? "WRONG_LANGUAGE" : "NO_CONTENT");
            return { ...r, result: { ...r.result, confidence: "MEDIUM" as const }, model: short.model };
        }
        // Trích dẫn = cả bài (≤ 20 từ): điểm trên mức thấp nhất của thang vẫn có trích dẫn thật (hợp đồng 3.3).
        const quote = clip(answer.trim(), 200);
        const reason = input.feedback_language === "vi" ? `Bài từ ${IELTS_SHORT_WORDS} từ trở xuống: band 1 theo luật IELTS.` : `${IELTS_SHORT_WORDS} words or fewer: band 1 under the IELTS rule.`;
        const criteria = rule.criteria.map(([code, max]): CriterionOut => ({ code, status: "ASSESSED", score: 1, max, evidence: [{ quote, response_id: null }], reason }));
        return { result: { status: "GRADED", not_rateable_reason: null, ...base, criteria, ...totalOf(criteria, rubric), confidence: "HIGH", flags: codeFlags, feedback: canned(input, rubric, "TOO_SHORT", Math.max(minWords ?? 0, IELTS_SHORT_WORDS + 1)) }, model: short.model, usage };
    }

    const ctx: Ctx = { input, rule, answer };
    const messages = buildWritingMessages(input);
    // Lượt lỗi mạng/hết giờ bị bỏ qua khi còn lượt khác chấm được; hỏng hết thì ném lỗi như một lượt.
    const settled = await Promise.allSettled(Array.from({ length: SAMPLES }, (_, i) => sampleGrade(ctx, messages, i + 1, usage, signal)));
    const finished = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
    const reads = finished.flatMap((s) => (s.read ? [s.read] : []));
    const blocked = settled.some((s) => s.status === "rejected" && contentBlocked(s.reason));
    if (!reads.length) {
        // Gửi lại vẫn bị chặn (BE 24/12): báo không chấm được thay vì 502, cờ để giáo viên xem bài.
        if (blocked) {
            logger.warn({ rubric: input.rubric, task_type: input.task_type, words: wordCount }, "writing grade: blocked by the provider content filter");
            return notRateable("CONTENT_BLOCKED", FLAG_ORDER.filter((f) => codeFlags.includes(f) || f === "SENSITIVE_CONTENT"));
        }
        const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
        if (failed) throw failed.reason;
        logger.warn({ rubric: input.rubric, task_type: input.task_type, words: wordCount, reason: finished[0]?.lastError, output_chars: finished[0]?.outputChars, usage }, "writing grade invalid after retry");
        throw Object.assign(new AiActionError(502, { error: WRITING_AI_FAILED }, "writing grade invalid after retry"), { usage });
    }
    if (reads.length < SAMPLES) {
        // Chỉ tên lỗi và lý do cố định (không có chữ của bài): đợt 429/hết giờ làm chất lượng giảm mà không ai biết.
        const errors = settled.flatMap((s) => (s.status === "rejected" ? [contentBlocked(s.reason) ? "CONTENT_BLOCKED" : (s.reason as Error)?.name ?? "Error"] : s.value.read ? [] : [s.value.lastError]));
        logger.warn({ rubric: input.rubric, task_type: input.task_type, failed: SAMPLES - reads.length, errors }, "writing grade: some samples failed");
    }
    const read = combine(reads);
    const model = finished.find((s) => s.read)!.model;
    // Một lượt bị bộ lọc chặn (thường là chặn chữ model viết ra) mà lượt khác vẫn chấm được: vẫn trả điểm, gắn cờ như một lượt thấy SENSITIVE_CONTENT.
    const flags = FLAG_ORDER.filter((f) => codeFlags.includes(f) || read.flags.includes(f) || (blocked && f === "SENSITIVE_CONTENT"));
    // Model gắn OFF_TOPIC mà vẫn cho điểm cao (lý do/nhận xét viết theo điểm cũ), hoặc có tiêu chí bỏ chấm: báo giáo viên xem kỹ. Hạ điểm trước luật trích dẫn: nội dung lạc đề về 0, không thành "không chấm".
    const capped = enforce(read.criteria, flags);
    // Movers tiếng Việt không dấu ("me dung tren ghe"): model hay chấm 0 thay vì WRONG_LANGUAGE như bài có dấu → hỏi lượt ngắn, chỉ khi bài 0 điểm (bài có điểm không tốn thêm).
    // Từ 3 chữ: một hai chữ không dấu trùng chữ tiếng Anh viết sai ("chai" cho "chair": lượt hỏi nói tiếng Việt 2/2), em đã cố viết tiếng Anh mà bị bảo viết tiếng Anh.
    if (input.rubric === "CAMBRIDGE_A1_MOVERS" && wordCount >= 3 && read.status === "GRADED" && read.criteria.every((c) => c.score === 0)) {
        const short = await shortAnswerKind(answer, usage, signal);
        if (short.blocked && !flags.includes("SENSITIVE_CONTENT")) flags.push("SENSITIVE_CONTENT");
        if (short.kind === "OTHER_LANGUAGE") {
            // Giữ cờ nhạy cảm (một lượt thấy là giữ) như đường CONTENT_BLOCKED; cờ khác (OFF_TOPIC…) không hợp với "sai ngôn ngữ".
            const r = notRateable("WRONG_LANGUAGE", flags.filter((f) => codeFlags.includes(f) || f === "SENSITIVE_CONTENT"));
            return { ...r, result: { ...r.result, confidence: "MEDIUM" as const }, model: short.model };
        }
    }
    // Hợp đồng 3.3: điểm trên mức thấp nhất phải có trích dẫn thật trong bài; lượt làm lại vẫn không có thì NOT_ASSESSED, không đoán.
    let unquoted = false;
    const lowest = rubric.scale === "IELTS_TASK_MEAN" ? 1 : 0;
    for (const c of read.criteria) if (c.score !== null && c.score > lowest && !c.evidence.length) [c.score, c.status, unquoted] = [null, "NOT_ASSESSED", true];
    // Không tiêu chí nào có điểm là AI chấm hỏng: GRADED thì app trừ Kim cương mà chỉ hiện "Chưa chấm"; 502 thì app hoàn và cho chấm lại (moov-app 41cf4f7).
    if (read.status === "GRADED" && read.criteria.every((c) => c.score === null)) {
        // Có lượt thấy nội dung nhạy cảm: phải tới giáo viên, không báo lỗi rồi mất cờ.
        if (flags.includes("SENSITIVE_CONTENT")) return notRateable("CONTENT_BLOCKED", flags);
        logger.warn({ rubric: input.rubric, task_type: input.task_type, words: wordCount, unquoted, usage }, "writing grade: no criterion could be scored");
        throw Object.assign(new AiActionError(502, { error: WRITING_AI_FAILED }, "no criterion could be scored"), { usage });
    }
    // Các lượt chấm lệch nhau từ 3 điểm (tổng hay một tiêu chí; TOEIC thang 0–3/4/5: từ 2 điểm): AI không chắc, giáo viên nên xem.
    // Thiếu lượt, các lượt không cùng trạng thái, hay bản được chọn còn lỗi mềm: không được HIGH.
    // Lý do ghép từ nhiều lượt: lượt cho điểm trung vị có thể còn lý do tiếng Anh dù lượt gần trung vị (read.soft) sạch.
    const shaky = reads.length < SAMPLES || reads.some((r) => r.status !== read.status) || read.soft.length > 0 || englishReason(read.criteria, input.feedback_language);
    const confidence: Confidence = capped || unquoted || read.spread >= (rubric.scale === "TOEIC_ITEM" ? 2 : 3) ? "LOW" : shaky && read.confidence === "HIGH" ? "MEDIUM" : read.confidence;
    // Sau luật trích dẫn và độ tin: tiêu chí thành NOT_ASSESSED thì không trừ, câu server thêm không che lý do tiếng Anh.
    const short = slightlyShort(input);
    const task = read.criteria[0];
    if (short && read.status === "GRADED" && task) {
        const vi = input.feedback_language === "vi";
        if (wordCount < short * 0.95 && task.score !== null && task.score > OVERVIEW_CAP) {
            task.score--;
            task.reason = `${clipReason(task.reason, 200)} ${vi ? `Trừ 1 band vì bài có ${wordCount} từ, đề cần ít nhất ${short} từ.` : `One band off: the answer has ${wordCount} words and the task asks for at least ${short}.`}`.trim();
        }
        const you = address(input, rubric) === "em" ? "Em" : "Bạn";
        read.feedback.next_steps = [...read.feedback.next_steps.slice(0, 2), vi ? `${you} viết thêm để bài đủ ít nhất ${short} từ nhé.` : `Write a little more so that your answer has at least ${short} words.`];
    }
    const graded = read.status === "GRADED";
    return {
        result: {
            status: read.status,
            not_rateable_reason: read.reason,
            word_count: wordCount,
            criteria: read.criteria,
            ...(graded ? totalOf(read.criteria, rubric) : { total: null, cefr: null }),
            confidence,
            flags,
            corrections: read.corrections,
            feedback: read.feedback,
        },
        model,
        usage,
    };
}

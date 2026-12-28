import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { SPEAKING_GRADE_PROMPT } from "../prompt/builder.js";
import { parseJson, scrub, type ApiError } from "./activity-generate.js";
import { post, PRONUN_MAX_AUDIO_BYTES, PRONUN_PHONE_CAPS, PRONUN_WINDOW_WORDS, scorePronunciation, type PronunciationScoreT } from "./pronunciation-score.js";
import {
    clip,
    combine,
    contentBlocked,
    countWords,
    englishReason,
    feedbackProblem,
    ieltsLevel,
    locate,
    MODEL_FLAGS,
    placeCorrections,
    readFeedback,
    TO_MARKER,
    totalOf,
    WRITING_AI_FAILED,
    type Correction,
    type CriterionOut,
    type Read,
    wordsOf,
} from "./writing-grade.js";

/**
 * Chấm nói tự do (hợp đồng BE 23/12 mục 3.2, 3.3, 4.3): Cambridge (N2), IELTS Part 1–3 và TOEIC câu 1–11 (N3, một câu mỗi lần gọi); một câu luyện hoặc cả bài thi nhiều phần.
 * TOEIC câu 1–2 (đọc to đoạn văn) không gọi model: xem `gradeReadAloud`.
 * Máy chấm tự chạy (`config.pronun`, POST /speech: Whisper nghe chữ đúng như em nói + wav2vec2/GOP chấm âm, không API key ngoài) trả bản chữ,
 * mốc thời gian, số đo lời nói, điểm âm từng từ và từ máy nghe không chắc. Model chỉ chấm tiêu chí ngôn ngữ trên bản chữ; PRONUNCIATION do code
 * quy từ điểm âm (TOEIC không có tiêu chí này: model thấy điểm âm máy ước trong HOLISTIC); INTERACTION/INTERACTIVE_COMMUNICATION/GLOBAL_ACHIEVEMENT luôn NOT_ASSESSED
 * (ghi âm một chiều) nên Cambridge total/cefr luôn null; IELTS/TOEIC tính total như chấm viết khi mọi tiêu chí chấm được.
 * Không lưu, không log giọng nói hay bản chữ (log chỉ mã, cỡ, số token).
 */

/** Đổi bảng tiêu chí (tiêu chí, điểm tối đa, cách quy phát âm) thì tăng số này. */
export const SPEAKING_RUBRIC_VERSION = "4";
export const SPEAKING_MAX_FILES = 12;
export const SPEAKING_MAX_BYTES = 20_000_000;
const MAX_TOTAL_MS = 600_500; // hợp đồng 4.3: tổng tối đa 10 phút (máy chấm cũng chặn từng file 10 phút)
/** Phần hạn chừa cho lượt model sau khi máy chấm nghe xong (3 lượt song song, mỗi lượt làm lại tối đa 1 lần). */
const LLM_RESERVE_MS = 35_000;
/** Giây âm thanh máy chấm chấm âm cho cả bài (chia đều các phần, mỗi phần ≤ 45 giây): bài dài chỉ chấm âm một phần, rải đều.
 * Máy chấm ước ~0,7 giây CPU mỗi giây chấm âm: 45 giây + nghe chữ 12 phần trên card vẫn dưới phần hạn của máy chấm (100 − 35 giây). */
const PRON_BUDGET_S = 45;
/** Ngân sách chấm âm nhỏ nhất của một phần: máy chấm không lấy đoạn dài hơn ngân sách, mà đoạn chấm âm của lời nói liền thường 4–6 giây. */
const PRON_MIN_PART_S = 9;
/** Giây giữ lại cho mỗi phần chưa gửi (giải mã + nghe chữ trên card): phần trước không được ăn hết hạn của các phần sau. */
const ASR_RESERVE_S = 3;
/** Phát âm cần ít nhất ngần này từ nghe rõ có điểm âm, ít hơn thì NOT_ASSESSED. */
const PRON_MIN_WORDS = 5;
/**
 * Điểm âm 0–100 của máy chấm → thang 0–5. shortcut: ngưỡng tự đặt theo số đo giọng Google (đọc đúng ~79, đọc sai âm ~71, trước `window_words`); có bài giáo viên chấm thì chỉnh lại.
 * 28/12 bật `window_words`: giọng Google đọc đúng 82–85 ở mọi tốc độ; 100 bài speechocean762 có điểm giám khảo, cùng ngưỡng này khớp mức giám khảo 33% → 52% (lệch ≤ 1 mức 82% → 91%) nên giữ ngưỡng.
 */
const PRON_BANDS: [number, number][] = [[80, 5], [70, 4], [60, 3], [45, 2]];
const UNSURE_CONFIDENCE = 0.4;
/** Phần từ máy nghe không chắc từ mức này: cờ LOW_ASR_CONFIDENCE. */
const LOW_ASR_SHARE = 0.25;
/** Phần lời nói máy nghe ra thứ tiếng khác từ mức này: WRONG_LANGUAGE. */
const FOREIGN_SHARE = 0.5;

type Who = "a young child" | "a teenager" | "an adult";
interface SpeakingRubric {
    criteria: [code: string, max: number][];
    reader: Who;
    /** task_type nhận được (hợp đồng 4.3). */
    tasks: string[];
    /** Mục `## …` của prompt chứa thang này; mặc định là mã rubric. */
    prompt?: string;
    /** Điểm âm 0–100 → thang PRONUNCIATION (bậc từ cao xuống, dưới bậc cuối là 1). */
    pron: [number, number][];
    /** Có thì mọi tiêu chí chấm được → `total` như chấm viết (hợp đồng 3.3); Cambridge luôn có tiêu chí ghi âm một chiều NOT_ASSESSED nên không có. */
    scale?: "IELTS_TASK_MEAN" | "TOEIC_ITEM";
    /** Gửi model nhịp nói (IELTS, TOEIC chấm cả độ trôi chảy); Cambridge giữ dữ liệu như N2. */
    delivery?: boolean;
}
const CAMBRIDGE_TASKS = ["ANSWER_QUESTION", "DESCRIBE_PICTURE", "TELL_STORY", "DISCUSSION"];
const YLE = (first: string): SpeakingRubric => ({ reader: "a young child", tasks: CAMBRIDGE_TASKS, pron: PRON_BANDS, criteria: [[first, 5], ["PRONUNCIATION", 5], ["INTERACTION", 5]] });
const KEY: [string, number][] = [["GRAMMAR_VOCABULARY", 5], ["PRONUNCIATION", 5], ["INTERACTIVE_COMMUNICATION", 5], ["GLOBAL_ACHIEVEMENT", 5]];
/** shortcut: điểm âm → band IELTS tự đặt cùng mốc với PRON_BANDS (giọng Google đọc đúng ~79 → 7, sai âm ~71 → 6; từ `window_words` 28/12 đọc đúng 82–84 → 8, 85 → 9; 100 bài speechocean762: máy thấp hơn band suy từ điểm giám khảo 1,06 → 0,14 band, khớp 17% → 28%); máy chưa chấm trọng âm/ngữ điệu; có bài giám khảo chấm thì chỉnh lại. */
const IELTS_PRON: [number, number][] = [[85, 9], [80, 8], [75, 7], [70, 6], [65, 5], [58, 4], [50, 3], [40, 2]];
const IELTS: SpeakingRubric = {
    reader: "a teenager",
    tasks: ["IELTS_PART_1", "IELTS_PART_2", "IELTS_PART_3"],
    prompt: "IELTS",
    pron: IELTS_PRON,
    scale: "IELTS_TASK_MEAN",
    delivery: true,
    criteria: [["FLUENCY_COHERENCE", 9], ["LEXICAL_RESOURCE", 9], ["GRAMMAR", 9], ["PRONUNCIATION", 9]],
};
/** TOEIC Speaking: một câu mỗi lần gọi, một tiêu chí HOLISTIC (câu 11 thang 0–5, còn lại 0–3); câu 3–11 máy chấm âm chỉ là dữ liệu gửi model (độ dễ nghe nằm trong điểm chung). */
const TOEIC_MAX: Record<string, number> = { TOEIC_S_READ_ALOUD: 3, TOEIC_S_DESCRIBE_PICTURE: 3, TOEIC_S_RESPOND: 3, TOEIC_S_RESPOND_WITH_INFO: 3, TOEIC_S_OPINION: 5 };
export const SPEAKING_RUBRICS: Record<string, SpeakingRubric> = {
    CAMBRIDGE_PRE_A1_STARTERS: YLE("VOCABULARY"),
    CAMBRIDGE_A1_MOVERS: YLE("VOCABULARY_GRAMMAR"),
    CAMBRIDGE_A2_FLYERS: YLE("VOCABULARY_GRAMMAR"),
    CAMBRIDGE_A2_KEY: { reader: "a teenager", tasks: CAMBRIDGE_TASKS, pron: PRON_BANDS, criteria: KEY },
    CAMBRIDGE_B1_PRELIMINARY: { reader: "a teenager", tasks: CAMBRIDGE_TASKS, pron: PRON_BANDS, criteria: [KEY[0]!, ["DISCOURSE_MANAGEMENT", 5], ...KEY.slice(1)] },
    IELTS_ACADEMIC: IELTS,
    IELTS_GENERAL: IELTS,
    TOEIC_SW: { reader: "an adult", tasks: Object.keys(TOEIC_MAX), pron: PRON_BANDS, scale: "TOEIC_ITEM", delivery: true, criteria: [["HOLISTIC", 3]] },
};
/** Tiêu chí của lượt này: TOEIC theo câu (một câu mỗi lần gọi), còn lại theo rubric. */
const criteriaOf = (input: SpeakingGradeRequestT): [string, number][] =>
    input.rubric === "TOEIC_SW" ? [["HOLISTIC", TOEIC_MAX[input.responses[0]!.task_type]!]] : SPEAKING_RUBRICS[input.rubric]!.criteria;
const PICTURE_TASKS = new Set(["DESCRIBE_PICTURE", "TOEIC_S_DESCRIBE_PICTURE"]);
/** Tiêu chí không đo được qua ghi âm một chiều (hợp đồng 3.2): lý do theo ngôn ngữ nhận xét. */
const ONE_WAY: Record<string, { vi: string; en: string }> = {
    INTERACTION: { vi: "Ghi âm một chiều, không có người đối thoại.", en: "One-way recording with no conversation partner." },
    INTERACTIVE_COMMUNICATION: { vi: "Ghi âm một chiều, không có người đối thoại.", en: "One-way recording with no conversation partner." },
    GLOBAL_ACHIEVEMENT: { vi: "Cần giám khảo đánh giá cả buổi thi.", en: "Needs an examiner to judge the whole test." },
};

const Nullable = <T extends TSchema>(t: T) => Type.Optional(Type.Union([t, Type.Null()]));
export const SpeakingGradeRequest = Type.Object(
    {
        rubric: Type.String({ minLength: 1, maxLength: 60 }),
        mode: Type.Union([Type.Literal("PRACTICE"), Type.Literal("EXAM")]),
        content_language: Type.Literal("en"),
        feedback_language: Type.Union([Type.Literal("vi"), Type.Literal("en")]),
        learner_age: Nullable(Type.Integer()),
        responses: Type.Array(
            Type.Object(
                {
                    id: Type.String({ minLength: 1, maxLength: 60 }),
                    task_type: Type.String({ minLength: 1, maxLength: 60 }),
                    prompt_text: Type.String({ minLength: 1, maxLength: 2000 }),
                    visual_facts: Nullable(Type.String()),
                    audio_field: Type.String({ minLength: 1, maxLength: 100 }),
                },
                { additionalProperties: false },
            ),
            { minItems: 1, maxItems: SPEAKING_MAX_FILES },
        ),
    },
    { additionalProperties: false },
);
export type SpeakingGradeRequestT = Static<typeof SpeakingGradeRequest>;
type ResponseIn = SpeakingGradeRequestT["responses"][number];

/** Lỗi đầu vào (400) mà schema không nói rõ được; null = chấm được. */
export function speakingGradeIssue(input: SpeakingGradeRequestT): ApiError | null {
    if (!Object.hasOwn(SPEAKING_RUBRICS, input.rubric)) return { code: "RUBRIC_NOT_SUPPORTED", message: `Không có rubric ${input.rubric}. Bản này chấm: ${Object.keys(SPEAKING_RUBRICS).join(", ")}.` };
    const { tasks } = SPEAKING_RUBRICS[input.rubric]!;
    if (input.rubric === "TOEIC_SW" && input.responses.length !== 1) return { code: "INVALID_REQUEST", message: "TOEIC_SW: mỗi lần gọi chỉ gửi một câu (responses có đúng 1 phần)." };
    for (const r of input.responses) {
        if (!tasks.includes(r.task_type)) return { code: "INVALID_REQUEST", message: `responses ${r.id}: task_type ${r.task_type} không thuộc ${input.rubric}. Nhận: ${tasks.join(", ")}.` };
        if (PICTURE_TASKS.has(r.task_type) && !r.visual_facts?.trim()) return { code: "INVALID_REQUEST", message: `responses ${r.id}: visual_facts bắt buộc với ${r.task_type} (giáo viên tả tranh để AI biết tranh có gì).` };
        if ((r.visual_facts?.length ?? 0) > 2000) return { code: "INVALID_REQUEST", message: `responses ${r.id}: visual_facts tối đa 2.000 ký tự.` };
    }
    if (new Set(input.responses.map((r) => r.id)).size < input.responses.length) return { code: "INVALID_REQUEST", message: "responses: id không được trùng." };
    if (new Set(input.responses.map((r) => r.audio_field)).size < input.responses.length) return { code: "INVALID_REQUEST", message: "responses: audio_field không được trùng." };
    if (input.learner_age != null && (input.learner_age < 3 || input.learner_age > 99)) return { code: "INVALID_REQUEST", message: "learner_age: từ 3 tới 99." };
    return null;
}

const Pct = Type.Number({ minimum: 0, maximum: 100 });
const Ms = Type.Integer({ minimum: 0 });
const Str = Type.String({ maxLength: 200 });
/** Kết quả POST /speech của máy chấm: chỉ các trường dùng tới (Clean bỏ phần còn lại: điểm từng âm, mẹo, dạng nghe được…). */
const Speech = Type.Object({
    words: Type.Array(
        // chữ dài (Whisper ghi tiếng ồn của bé thành "ahhhh…" liền) không làm hỏng cả bài: nhận tới 1.000 rồi cắt 100 ở `listen`
        Type.Object({ text: Type.String({ minLength: 1, maxLength: 1000 }), start_ms: Ms, end_ms: Ms, confidence: Type.Number({ minimum: 0, maximum: 1 }), pron: Type.Union([Pct, Type.Null()]), unsure: Type.Boolean() }),
        { minItems: 1, maxItems: 5000 },
    ),
    duration_ms: Ms,
    speech_ms: Ms,
    words_per_minute: Ms,
    first_word_delay_ms: Ms,
    long_pause_count: Ms,
    pronunciation: Type.Union([Type.Object({ score: Pct, words_graded: Ms, seconds_graded: Type.Number({ minimum: 0 }) }), Type.Null()]),
    language: Type.Object({ top: Type.String({ maxLength: 20 }), non_en_share: Type.Number({ minimum: 0, maximum: 1 }) }),
    meta: Type.Object({ asr: Str, engine: Str, engine_version: Str }),
});
type SpeechT = Static<typeof Speech>;

/** Mã lỗi máy chấm chuyển nguyên (kèm phần nào); NO_SPEECH của một phần không làm hỏng cả bài: phần đó NOT_RATEABLE. */
const PASS: Record<number, string[]> = { 400: ["INVALID_REQUEST"], 422: ["AUDIO_UNREADABLE"], 429: ["BUSY"] };
const fail = (status: number, code: string, message: string) => new AiActionError(status, { error: { code, message } }, code);
const NO_SPEECH = "Máy không nghe ra lời nói, hãy nói to, rõ và gần micro hơn.";

async function listen(r: ResponseIn, audio: Buffer, budgetS: number, deadlineS: number, signal: AbortSignal): Promise<SpeechT | null> {
    const up = await post("/speech", { audio_b64: audio.toString("base64"), phone_caps: PRONUN_PHONE_CAPS, window_words: PRONUN_WINDOW_WORDS, pron_budget_s: budgetS, deadline_s: deadlineS }, signal);
    if (up.status === 200) {
        if (Value.Check(Speech, up.body)) {
            const got = Value.Clean(Speech, up.body) as SpeechT;
            return { ...got, words: got.words.map((w) => ({ ...w, text: clip(w.text, 100) })) };
        }
        logger.error({ path: [...Value.Errors(Speech, up.body)][0]?.path }, "pronun speech result off contract");
        throw new Error("pronun speech result off contract");
    }
    const code = typeof up.body?.error?.code === "string" ? up.body.error.code : "";
    logger.warn({ status: up.status, code }, "pronun speech refused");
    if (up.status === 422 && code === "NO_SPEECH") return null;
    if (PASS[up.status]?.includes(code)) {
        const msg = typeof up.body?.error?.message === "string" && up.body.error.message ? clip(up.body.error.message, 160) : "Không chấm được bản ghi.";
        throw fail(up.status, code, code === "BUSY" ? msg : `Phần ${r.id}: ${msg}`);
    }
    throw new Error(`pronun upstream ${up.status}`);
}

type Reason = "NO_CONTENT" | "WRONG_LANGUAGE" | "COPIED_PROMPT";
interface Heard {
    input: ResponseIn;
    speech: SpeechT | null;
    /** Chữ bản ghi = các từ nối bằng dấu cách (vị trí lỗi tính trên chữ này). */
    text: string;
    /** [đầu, cuối) của từ máy nghe không chắc trong `text`. */
    unsure: [number, number][];
    /** `text` với từ không chắc thay bằng dấu cách (cùng độ dài, cùng vị trí): trích dẫn và lỗi tìm trên chữ này nên không khớp vào chỗ máy nghe không chắc. */
    clear: string;
    /** Bản chữ gửi model: mỗi đoạn từ không chắc thay bằng một dấu [unclear] (model không khen/bắt lỗi được chữ nó không thấy; SĐT nghe không chắc cũng không tới model). */
    marked: string;
    reason: Reason | null;
}
const UNCLEAR = "[unclear]";

/** Ngân sách chấm âm từng phần: ≤ 5 phần chia đều (≤ 45 giây/phần); nhiều hơn thì dồn PRON_MIN_PART_S cho 5 phần rải đều, các phần khác 0 (chia 3–4 giây/phần thì không đoạn nào vừa). */
export function pronBudgets(n: number): number[] {
    const each = Math.min(45, Math.floor(PRON_BUDGET_S / n));
    if (each >= PRON_MIN_PART_S) return Array<number>(n).fill(each);
    const k = Math.floor(PRON_BUDGET_S / PRON_MIN_PART_S);
    const picked = new Set(Array.from({ length: k }, (_, j) => Math.floor(((j + 0.5) * n) / k)));
    return Array.from({ length: n }, (_, i) => (picked.has(i) ? PRON_MIN_PART_S : 0));
}

/**
 * Em chỉ đọc lại câu hỏi: lời nói là một khúc nguyên văn của đề VÀ có trọn một câu hỏi (≥ 5 từ). Đáp đúng nhiều khi toàn chữ của đề ("…to the beach or to the mountains?" →
 * "To the beach.", lịch TOEIC câu 8–10), nên code chỉ báo khi chắc chắn; đọc sai vài chữ hay đọc phần khác của đề thì model xét.
 */
function readsQuestion(text: string, task: string): boolean {
    const flat = (s: string) => ` ${wordsOf(s).join(" ")} `;
    return flat(task).includes(flat(text)) && (task.match(/[^.?!\n]+\?/g) ?? []).some((q) => wordsOf(q).length >= 5 && flat(text).includes(flat(q)));
}

function heardOf(input: ResponseIn, speech: SpeechT | null): Heard {
    if (!speech) return { input, speech, text: "", unsure: [], clear: "", marked: "", reason: "NO_CONTENT" };
    let at = 0;
    const unsure: [number, number][] = [];
    for (const w of speech.words) {
        if (w.unsure) unsure.push([at, at + w.text.length]);
        at += w.text.length + 1;
    }
    const text = speech.words.map((w) => w.text).join(" ");
    const clear = speech.words.map((w) => (w.unsure ? " ".repeat(w.text.length) : w.text)).join(" ");
    const marked = speech.words.map((w) => (w.unsure ? UNCLEAR : w.text)).filter((t, i, all) => t !== UNCLEAR || all[i - 1] !== UNCLEAR).join(" ");
    // Máy nghe không chắc mọi từ: không có gì để chấm (model chỉ thấy "[unclear]") → NO_CONTENT do code.
    const reason = speech.language.non_en_share >= FOREIGN_SHARE ? "WRONG_LANGUAGE"
        : speech.words.every((w) => w.unsure) ? "NO_CONTENT"
        : readsQuestion(text, input.prompt_text) ? "COPIED_PROMPT" : null;
    return { input, speech, text, unsure, clear, marked, reason };
}

const audience = (input: SpeakingGradeRequestT): Who => {
    const age = input.learner_age;
    return age == null ? SPEAKING_RUBRICS[input.rubric]!.reader : age < 12 ? "a young child" : age < 18 ? "a teenager" : "an adult";
};
const address = (input: SpeakingGradeRequestT) => (audience(input) === "an adult" ? "bạn" : "em");
const bareWord = (s: string) => s.replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "");

/** Từ có điểm âm thấp nhất (< 60), không trùng, dùng cho lý do PRONUNCIATION và gợi ý luyện trong nhận xét. */
function hardWords(graded: Heard[], n: number): string[] {
    const all = graded.flatMap((h) => h.speech!.words.filter((w) => w.pron !== null && w.pron < 60)).sort((a, b) => a.pron! - b.pron!);
    return [...new Set(all.map((w) => bareWord(w.text).toLowerCase()).filter(Boolean))].slice(0, n);
}

/** Điểm âm máy ước cả bài: trung bình theo số giây được chấm; null khi ít hơn PRON_MIN_WORDS từ nghe rõ có điểm âm. */
function pronEstimate(graded: Heard[]): { pct: number; words: number; parts: Heard[] } | null {
    const parts = graded.filter((h) => h.speech?.pronunciation && h.speech.pronunciation.words_graded > 0);
    const words = parts.reduce((n, h) => n + h.speech!.pronunciation!.words_graded, 0);
    const secs = parts.reduce((n, h) => n + h.speech!.pronunciation!.seconds_graded, 0);
    if (words < PRON_MIN_WORDS || secs <= 0) return null;
    return { pct: Math.round(parts.reduce((n, h) => n + h.speech!.pronunciation!.score * h.speech!.pronunciation!.seconds_graded, 0) / secs), words, parts };
}

/** PRONUNCIATION do code: điểm âm máy ước → thang của rubric (`bands`); trích dẫn = cụm 5 từ quanh từ yếu nhất (điểm ≤ 60% thang) hay tốt nhất. */
function pronunciationCriterion(graded: Heard[], lang: "vi" | "en", bands: [number, number][], max: number): CriterionOut {
    const est = pronEstimate(graded);
    if (!est) {
        return { code: "PRONUNCIATION", status: "NOT_ASSESSED", score: null, max, evidence: [], reason: lang === "vi" ? "Máy chưa nghe đủ từ rõ để chấm phát âm." : "Too few clearly heard words to judge pronunciation." };
    }
    const { pct, words, parts } = est;
    const score = bands.find(([min]) => pct >= min)?.[1] ?? 1;
    // Từ đứng làm bằng chứng: điểm thấp thì từ yếu nhất, điểm cao thì từ tốt nhất (cụm từ là chuỗi con của bản chữ vì bản chữ = các từ nối bằng dấu cách).
    let [h, i, best] = [parts[0]!, -1, 0];
    for (const part of parts) {
        for (const [j, w] of part.speech!.words.entries()) {
            if (w.pron !== null && (i < 0 || (score <= max * 0.6 ? w.pron < best : w.pron > best))) [h, i, best] = [part, j, w.pron];
        }
    }
    const quote = clip(h.speech!.words.slice(Math.max(0, i - 2), i + 3).map((w) => w.text).join(" "), 200);
    const hard = hardWords(parts, 3).map((w) => `"${w}"`).join(", ");
    const reason = lang === "vi"
        ? `Máy chấm âm ước ${pct}/100 trên ${words} từ nghe rõ.${hard ? ` Từ khó nghe nhất: ${hard}.` : ""}`
        : `Machine estimate ${pct}/100 over ${words} clearly heard words.${hard ? ` Hardest words: ${hard}.` : ""}`;
    return { code: "PRONUNCIATION", status: "ASSESSED", score, max, evidence: [{ quote, response_id: h.input.id }], reason: clip(reason, 300) };
}

const REASONS = new Set(["WRONG_LANGUAGE", "COPIED_PROMPT", "NO_CONTENT"]);
// Bản chữ do máy nghe viết: chính tả, dấu câu, viết hoa là của máy, không phải lỗi em nói.
const WRITTEN_ONLY = new Set(["SPELLING", "PUNCTUATION", "CAPITALISATION"]);
type SpokenCorrection = Correction & { response_id: string };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const integer = (v: unknown) => (typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v);
const unquote = (s: string) => s.trim().replace(/^["“”'‘’]+|["“”'‘’]+$/g, "").replace(/^(?:\.\.\.|…)\s*|\s*(?:\.\.\.|…)$/g, "");

interface Ctx {
    lang: "vi" | "en";
    /** Tiêu chí model chấm (không gồm PRONUNCIATION và tiêu chí ghi âm một chiều). */
    codes: [string, number][];
    graded: Heard[];
}

/** Bản chữ của phần có id này; id lạ/thiếu mà chỉ có một phần thì lấy phần đó. */
const partOf = (ctx: Ctx, id: unknown) => ctx.graded.find((h) => h.input.id === id) ?? (ctx.graded.length === 1 ? ctx.graded[0] : undefined);

const FILLERS = new Set(["um", "umm", "er", "erm", "uh", "uhm", "ah", "eh", "hmm", "mm"]);
const spokenWord = (s: string) => s.toLowerCase().replace(/[‘’]/g, "'").replace(/[^\p{L}\p{N}']/gu, "").replace(/^'+|'+$/g, "");

/**
 * Trích dẫn model đã bỏ tiếng ậm ừ/từ lặp ("the girl is running" cho "Um, the, the girl is, er, running") → vị trí trên bản chữ gốc:
 * khớp theo từ, bỏ qua tiếng đệm và từ lặp liền nhau, không vắt qua từ máy nghe không chắc. Trẻ nói ngập ngừng là chuyện thường;
 * không khớp thì tiêu chí bị NOT_ASSESSED dù bài nói được.
 */
function looseLocate(h: Heard, quote: string): [number, number] | null {
    const want = quote.split(/\s+/).map(spokenWord).filter((w) => w && !FILLERS.has(w));
    if (!want.length) return null;
    const toks: { w: string; start: number; end: number }[] = [];
    let at = 0;
    for (const word of h.speech?.words ?? []) {
        const w = word.unsure ? "\u0000" : spokenWord(word.text);
        if (w && !FILLERS.has(w)) toks.push({ w, start: at, end: at + word.text.length });
        at += word.text.length + 1;
    }
    for (let i = 0; i < toks.length; i++) {
        // máy nghe lặp một từ hàng nghìn lần: chỉ thử từ đầu của đoạn lặp (khớp được từ giữa đoạn thì khớp được từ đầu), kẻo O(n²) treo tiến trình
        if (i > 0 && toks[i]!.w === toks[i - 1]!.w) continue;
        let [k, j] = [0, i];
        while (j < toks.length && k < want.length) {
            if (toks[j]!.w === want[k]) [k, j] = [k + 1, j + 1];
            else if (k > 0 && toks[j]!.w === want[k - 1]) j++;
            else break;
        }
        if (k === want.length) return [toks[i]!.start, toks[j - 1]!.end];
    }
    return null;
}

/** Trích dẫn có thật trong bản chữ (≤ 3, ≤ 200 ký tự, cắt từ bản chữ gốc); model ghi `{response_id, quote}` hoặc chuỗi trơn. */
function quotesIn(ctx: Ctx, raw: unknown): { quote: string; response_id: string }[] {
    const out: { quote: string; response_id: string }[] = [];
    for (const q of Array.isArray(raw) ? raw : []) {
        if (out.length >= 3) break;
        const given = typeof q === "string" ? q : isObj(q) && typeof q.quote === "string" ? q.quote : "";
        // Model thấy từ không chắc là "[unclear]" nên hay chép cả dấu đó: lấy đoạn dài nhất giữa các dấu (prod 26/12: câu ngắn mất điểm cả 3/3 lượt vì không còn trích dẫn nào).
        const quote = given.split(UNCLEAR).map((x) => x.trim()).reduce((a, b) => (b.length > a.length ? b : a));
        if (!/[\p{L}\p{N}]/u.test(quote)) continue; // "[unclear]." chỉ còn dấu câu: không phải bằng chứng
        const hint = isObj(q) ? q.response_id : undefined;
        // id sai: tìm ở mọi phần, phần nào có trước thì lấy.
        for (const h of [partOf(ctx, hint), ...ctx.graded].filter((x): x is Heard => !!x)) {
            // tìm trên `clear` (từ không chắc đã xoá, cùng độ dài): cụm lặp lại không khớp nhầm vào bản nằm ở chỗ máy nghe không chắc
            // `locate` cho khoảng trắng co giãn nên cụm hai bên một từ đã xoá vẫn khớp vắt qua nó: bỏ chỗ đó, tìm tiếp chỗ sau
            const ok = (x: [number, number] | null) => (x && x[1] > x[0] && !h.unsure.some(([a, b]) => x[0] < b && a < x[1]) ? x : null);
            const at = ok(locate(h.clear, quote)) ?? ok(locate(h.clear, unquote(quote))) ?? looseLocate(h, unquote(quote));
            if (!at) continue;
            const piece = clip(h.text.slice(at[0], at[1]), 200);
            if (!out.some((o) => o.quote === piece && o.response_id === h.input.id)) out.push({ quote: piece, response_id: h.input.id });
            break;
        }
    }
    return out;
}

const HOMOPHONES = new Map(
    ["there their they're", "to too two", "your you're", "its it's", "know no", "hear here", "right write", "by buy bye", "for four", "one won",
        "where wear", "whose who's", "sea see", "son sun", "eight ate", "new knew", "would wood", "which witch", "week weak", "meet meat", "our hour",
        "passed past", "whole hole", "weather whether", "piece peace", "blue blew", "threw through", "pair pear"]
        .flatMap((g, i) => g.split(" ").map((w) => [w, i] as const)),
);
/**
 * Lỗi đọc lên nghe y hệt: "homophone" = đổi từ đồng âm ("there dog" → "their dog"), "same" = chỉ hoa/thường/dấu câu/'s; lỗi thật → null.
 * Chữ do máy nghe chọn, em nói đúng âm (model vẫn bắt dù prompt cấm).
 */
function soundChange(original: unknown, suggestion: unknown): "same" | "homophone" | null {
    if (typeof original !== "string" || typeof suggestion !== "string") return null;
    const [x, y] = [original, suggestion].map((s) => s.split(/\s+/).map(spokenWord).filter(Boolean));
    // "dogs name" → "dog's name" cũng chỉ khác ở chữ viết ("we're"/"were" thì đọc khác nên không bỏ mọi dấu nháy)
    const plain = (w: string) => w.replace(/'s$/, "s");
    const swapped = (w: string, i: number) => w !== y![i] && HOMOPHONES.has(w) && HOMOPHONES.get(w) === HOMOPHONES.get(y![i]!);
    if (x!.length !== y!.length || !x!.every((w, i) => plain(w) === plain(y![i]!) || swapped(w, i))) return null;
    return x!.some(swapped) ? "homophone" : "same";
}
// Không chứa bản chữ (lỗi mềm cuối cùng vào log). Đo 26/12: model sửa "there dog" ở 6/6 lượt và trừ 1 điểm vì nó; nhắc lại thì 6/6 bỏ lỗi, 5/6 trả điểm và thôi nhắc trong nhận xét.
const HOMOPHONE_FIX = 'the transcript is written by a speech recogniser, so words that sound the same (such as "there" and "their") are not the speaker\'s mistake: remove any correction of homophones, do not mention them in the feedback or reasons, and do not lower a score for them';

/** Lỗi từng phần: vị trí trên bản chữ của phần đó; bỏ loại chỉ có ở chữ viết và lỗi chạm từ máy nghe không chắc (hợp đồng 4.3). */
function spokenCorrections(ctx: Ctx, raw: unknown): SpokenCorrection[] {
    const items = (Array.isArray(raw) ? raw : []).filter(isObj);
    return ctx.graded.flatMap((h) => {
        // bỏ loại chỉ có ở chữ viết TRƯỚC khi xếp chỗ: kẻo chiếm chỗ (chặn lỗi ngữ pháp chồng lên) và tính vào trần 20 lỗi
        const mine = items.filter((c) => partOf(ctx, c.response_id) === h && !WRITTEN_ONLY.has(String(c.type)) && !String(c.suggestion).includes(UNCLEAR) && !soundChange(c.original, c.suggestion));
        // xếp chỗ trên `clear` như trích dẫn, rồi lấy lại chữ gốc; lỗi vẫn chạm từ không chắc (khớp vắt qua chỗ đã xoá) thì bỏ
        return placeCorrections(h.clear, mine)
            .map((c) => ({ ...c, original: h.text.slice(c.start, c.end) }))
            .filter((c) => !h.unsure.some(([a, b]) => c.start < b && a < c.end))
            .map((c) => ({ ...c, response_id: h.input.id }));
    });
}

/** Output model → kết quả đã kiểm. Sai khuôn → throw (lý do gửi lại model, không chứa bản chữ). */
export function readSpeaking(raw: unknown, ctx: Ctx): Read {
    const o = isObj(raw) ? raw : {};
    if (o.status !== "GRADED" && o.status !== "NOT_RATEABLE") throw new Error('"status" must be "GRADED" or "NOT_RATEABLE"');
    const feedback = readFeedback(o.feedback);
    const flags = (Array.isArray(o.flags) ? o.flags : []).filter((f): f is string => typeof f === "string" && MODEL_FLAGS.includes(f));
    const confidence = o.confidence === "HIGH" || o.confidence === "MEDIUM" || o.confidence === "LOW" ? o.confidence : "MEDIUM";
    const soft = [feedbackProblem(feedback, ctx.lang)].filter((x): x is string => !!x);
    if (o.status === "NOT_RATEABLE") {
        if (typeof o.not_rateable_reason !== "string" || !REASONS.has(o.not_rateable_reason)) throw new Error('"not_rateable_reason" must be NO_CONTENT, WRONG_LANGUAGE or COPIED_PROMPT');
        return { status: "NOT_RATEABLE", reason: o.not_rateable_reason, criteria: [], corrections: [], flags, confidence, feedback, soft };
    }
    const given = Array.isArray(o.criteria) ? o.criteria.filter(isObj) : [];
    const criteria = ctx.codes.map(([code, max]): CriterionOut => {
        const c = given.find((x) => x.code === code);
        if (!c) throw new Error(`criterion ${code} is missing; score every criterion: ${ctx.codes.map(([k]) => k).join(", ")}`);
        const score = integer(c.score);
        if (score !== null && !(Number.isInteger(score) && (score as number) >= 0 && (score as number) <= max)) throw new Error(`criterion ${code}: "score" must be a whole number from 0 to ${max}, or null`);
        const evidence = quotesIn(ctx, c.evidence);
        if (typeof score === "number" && score > 0 && !evidence.length) soft.push(`the evidence for ${code} is not copied exactly from a transcript; give 1 to 3 {"response_id", "quote"} with the quote copied character for character`);
        return { code, status: score === null ? "NOT_ASSESSED" : "ASSESSED", score: score as number | null, max, evidence, reason: clip(typeof c.reason === "string" ? c.reason.normalize("NFC").trim() : "", 300) };
    });
    if (englishReason(criteria, ctx.lang) && !soft.length) soft.push('write every "reason" in Vietnamese');
    if ((Array.isArray(o.corrections) ? o.corrections : []).some((c) => isObj(c) && soundChange(c.original, c.suggestion) === "homophone")) soft.push(HOMOPHONE_FIX);
    return { status: "GRADED", reason: null, criteria, corrections: spokenCorrections(ctx, o.corrections), flags, confidence, feedback, soft };
}

/** Mục thang chấm trong prompt (sau phần chung): `## CAMBRIDGE_…`, `## IELTS`, `## TOEIC_SW`. */
export const SCALE_SECTION = /^(?=## (?:CAMBRIDGE_|IELTS$|TOEIC_))/m;

/** Nhịp nói đo từ chữ đầu tới chữ cuối: im lặng đầu/cuối bản ghi (TOEIC ghi đủ 30/60 giây) không kéo tụt tốc độ. */
function delivery(s: SpeechT) {
    const ms = s.words.length ? Math.max(0, s.words.at(-1)!.end_ms - s.words[0]!.start_ms) : 0;
    return { speaking_seconds: Math.round(ms / 1000), words_per_minute: ms > 0 ? Math.round((s.words.length / ms) * 60_000) : 0, long_pauses: s.long_pause_count };
}

export function buildSpeakingMessages(input: SpeakingGradeRequestT, graded: Heard[], codes: string[]): LlmMessage[] {
    const lang = input.feedback_language === "vi" ? "Vietnamese" : "English";
    const rubric = SPEAKING_RUBRICS[input.rubric]!;
    // SĐT/email trong bản chữ, đề, mô tả tranh che trước khi tới model (bất biến PII); trích dẫn [phone]/[email] vẫn khớp nhờ `locate`.
    const data = {
        rubric: input.rubric,
        mode: input.mode,
        criteria: codes,
        responses: graded.map((h) => ({
            id: h.input.id,
            task_type: h.input.task_type,
            task: scrub(h.input.prompt_text) ?? "",
            picture: h.input.visual_facts?.trim() ? scrub(h.input.visual_facts.trim()) : null,
            transcript: scrub(h.marked) ?? "",
            seconds: Math.round(h.speech!.duration_ms / 1000),
            // nhịp nói máy đo (IELTS, TOEIC chấm cả độ trôi chảy); bản chữ không cho thấy chỗ ngừng
            ...(rubric.delivery ? delivery(h.speech!) : {}),
        })),
        hard_words: hardWords(graded, 5),
        // rubric không có tiêu chí PRONUNCIATION riêng (TOEIC): độ dễ nghe nằm trong điểm chung nên model cần điểm âm máy ước
        ...(rubric.criteria.some(([c]) => c === "PRONUNCIATION") ? {} : { pronunciation_estimate: pronEstimate(graded)?.pct ?? null }),
        feedback_language: lang,
        audience: audience(input),
        address: input.feedback_language === "vi" ? address(input) : null,
    };
    const heading = new RegExp(`^## ${rubric.prompt ?? input.rubric}$`, "m");
    const [common = "", ...sections] = SPEAKING_GRADE_PROMPT.split(SCALE_SECTION);
    return [
        { role: "system", content: `${common.trim()}\n\n${sections.find((s) => heading.test(s))?.trim() ?? ""}` },
        { role: "user", content: `<data type="speaking_task">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nGrade the spoken answers on the ${input.rubric} scale. Write every "reason", every "explanation" and all of "feedback" in ${lang}. Return only the JSON object.` },
    ];
}

type Usage = { promptTokens: number; completionTokens: number };
const SAMPLES = 3;

/** Một lượt chấm (như chấm viết): output sai thì làm lại 1 lần; lượt làm lại hỏng nặng thì giữ bản lượt đầu nếu nó chỉ có lỗi mềm. */
async function sampleSpeaking(ctx: Ctx, messages: LlmMessage[], seed: number, usage: Usage, signal: AbortSignal): Promise<{ read: Read | null; model: string; lastError: string }> {
    let [model, lastError, lastOutput] = ["", "", ""];
    let first: Read | null = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        let result: Awaited<ReturnType<typeof streamChat>>;
        try {
            result = await streamChat({ purpose: "speaking-grade", messages: [...messages, ...retry], thinking: false, temperature: 0, seed, maxTokens: 4000, jsonMode: true, signal });
        } catch (error) {
            if (first && !contentBlocked(error)) break;
            throw error;
        }
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        model = result.model;
        try {
            const got = readSpeaking(parseJson(result.content), ctx);
            if (!got.soft.length || attempt === 2) return { read: got, model, lastError: "" };
            [first, lastError, lastOutput] = [got, got.soft.join("; "), result.content];
        } catch (error) {
            // Lỗi JSON.parse chép lại một đoạn output (có thể là bản chữ của em): không gửi lại, không log.
            lastError = result.finishReason === "length"
                ? "the output was cut off because it was too long; list at most 5 corrections per answer and keep every reason and explanation to one short sentence"
                : error instanceof SyntaxError ? "the output is not valid JSON" : (error as Error).message;
            lastOutput = result.content;
        }
    }
    return { read: first, model, lastError };
}

type Feedback = Read["feedback"];
function canned(input: SpeakingGradeRequestT, kind: Reason | "CONTENT_BLOCKED"): Feedback {
    const vi = input.feedback_language === "vi";
    const you = address(input) === "em" ? "Em" : "Bạn";
    const t = {
        NO_CONTENT: vi ? [`${you} nói câu trả lời bằng tiếng Anh, to và rõ nhé.`, "Máy chưa nghe được câu trả lời để chấm."] : ["Say your answer in English, loudly and clearly.", "There is no answer to grade yet."],
        WRONG_LANGUAGE: vi ? [`${you} trả lời lại bằng tiếng Anh nhé.`, "Bài nói cần dùng tiếng Anh nên chưa chấm được."] : ["Answer again in English.", "The answer needs to be in English, so it cannot be graded."],
        COPIED_PROMPT: vi ? [`${you} trả lời bằng lời của mình, đừng đọc lại câu hỏi nhé.`, "Bài nói đang đọc lại đề nên chưa chấm được."] : ["Answer in your own words instead of reading the question.", "The answer repeats the task, so it cannot be graded."],
        // Trung tính, không bảo em nói lại: bài bị chặn có thể là em kể chuyện bị hại (cờ SENSITIVE_CONTENT để giáo viên nghe).
        CONTENT_BLOCKED: vi ? [`${you} nhờ thầy cô nghe bài này nhé.`, "AI chưa chấm được bài này."] : ["Ask your teacher to listen to this answer.", "The AI could not grade this answer."],
    }[kind];
    return { strengths: [], next_steps: [t[0]!], summary: t[1]! };
}

const FLAG_ORDER = [...MODEL_FLAGS, "LOW_ASR_CONFIDENCE"];
type Confidence = Read["confidence"];
export interface SpokenResponse {
    id: string;
    status: "GRADED" | "NOT_RATEABLE";
    not_rateable_reason: string | null;
    transcript: { text: string; words: { text: string; start_ms: number; end_ms: number; confidence: number }[] };
    /** null: máy không nghe ra lời nói ở phần này. */
    speech_metrics: { duration_ms: number; speech_ms: number; words_per_minute: number; first_word_delay_ms: number; long_pause_count: number } | null;
    corrections: Correction[];
}
export interface SpeakingGradeResult {
    status: "GRADED" | "NOT_RATEABLE";
    not_rateable_reason: string | null;
    word_count: number;
    criteria: CriterionOut[];
    total: ReturnType<typeof totalOf>["total"];
    cefr: ReturnType<typeof totalOf>["cefr"];
    confidence: Confidence;
    flags: string[];
    responses: SpokenResponse[];
    feedback: Feedback;
}

function spoken(h: Heard, status: SpokenResponse["status"], reason: string | null, corrections: Correction[]): SpokenResponse {
    const s = h.speech;
    return {
        id: h.input.id,
        status,
        not_rateable_reason: reason,
        transcript: { text: h.text, words: (s?.words ?? []).map((w) => ({ text: w.text, start_ms: w.start_ms, end_ms: w.end_ms, confidence: w.unsure ? Math.min(w.confidence, UNSURE_CONFIDENCE) : w.confidence })) },
        speech_metrics: s ? { duration_ms: s.duration_ms, speech_ms: s.speech_ms, words_per_minute: s.words_per_minute, first_word_delay_ms: s.first_word_delay_ms, long_pause_count: s.long_pause_count } : null,
        corrections,
    };
}

type Graded = { result: SpeakingGradeResult; model: string | null; usage: Usage; engine: string | null };

/**
 * TOEIC câu 1–2: điểm 0–100 của máy chấm đọc to → HOLISTIC 0–3 (ETS: phát âm + ngữ điệu/trọng âm). Điểm máy chấm không bao giờ cao hơn phần đọc đủ (từ sót tính 0),
 * nên đọc dưới nửa bài tự rơi xuống 1.
 * shortcut: mốc tự đặt theo số đo 26/12 (giọng Google đọc đúng 77–79, bỏ một câu 62, đọc 3/7 câu 35; người học đọc kém 38–54) và máy chưa chấm ngữ điệu; có bài giáo viên chấm thì chỉnh lại.
 */
const READ_BANDS: [number, number][] = [[72, 3], [55, 2]];
/** Máy chấm không khớp được đoạn văn mà từ mức này số từ dài máy nghe rõ là chữ của đoạn: em đọc đúng bài (thiếu nhiều hay rất khó nghe, 1 điểm), không phải nói/đọc bài khác (0). */
const READ_OVERLAP = 0.5;
/** Máy nghe chữ nghe rõ từ chừng này từ thì xét bản chữ thay vì tin lời "không nghe rõ" của máy chấm (đường bài dài báo NO_SPEECH cả khi em nói rõ mà khớp đoạn văn quá ít). */
const MIN_CLEAR_WORDS = 5;
/**
 * Hạn lượt nghe chữ (đi trước chấm âm): Whisper trên card đồ hoạ ~1 giây cho 45 giây, chờ lượt máy chấm ≤ 20 giây; card hỏng chạy CPU ~2 giây mỗi giây bản ghi (45 giây vẫn
 * qua bài ~20 giây). Chấm âm còn ≥ 50 giây, bài 60 giây tệ nhất ~33 giây.
 */
const SPEECH_DEADLINE_S = 45;
/** Bản ghi đọc to dài nhất máy chấm nhận (+ 0,5 giây lệch khung đầu/cuối của bộ giải mã). */
const READ_MAX_MS = 60_500;

/**
 * Phần lớn từ dài (≥ 4 chữ cái, không tính "the", "and"… bài nào cũng có) máy nghe rõ là chữ của đoạn văn: em đọc đúng bài, kể cả mới đọc một phần
 * (tính trên lời em nói, không trên đoạn văn: đọc nửa bài vẫn là đọc đúng bài).
 */
function readsPassage(passage: string, h: Heard): boolean {
    const want = longWords(passage.split(/\s+/));
    const said = clearLong(h);
    const hit = said.filter((w) => want.has(w));
    return new Set(hit).size >= 3 && hit.length >= READ_OVERLAP * said.length;
}
/** Phần từ dài (khác nhau) của đoạn văn có trong lời em nói rõ: từ một nửa trở lên = đọc gần đủ bài, chỉ khó nghe (khác đọc một phần). */
function passageCovered(passage: string, h: Heard): number {
    const want = longWords(passage.split(/\s+/));
    const said = new Set(clearLong(h));
    return want.size ? [...want].filter((w) => said.has(w)).length / want.size : 0;
}
const longWords = (ws: string[]) => new Set(ws.map(spokenWord).filter((w) => w.length >= 4));
const clearLong = (h: Heard) => h.speech!.words.filter((w) => !w.unsure).map((w) => spokenWord(w.text)).filter((w) => w.length >= 4);

/** Trích dẫn (hợp đồng 3.3): cụm 5 từ của bản chữ quanh từ máy chấm thấp nhất (điểm < 3) hay cao nhất; không tìm thấy trong bản chữ thì từ rõ đầu tiên. */
function readEvidence(h: Heard, scored: PronunciationScoreT["words"], weakest: boolean): CriterionOut["evidence"] {
    const ws = h.speech!.words;
    const order = scored.filter((w) => w.error_type !== "OMISSION").sort((a, b) => (weakest ? a.score - b.score : b.score - a.score));
    let i = -1;
    for (const g of order) {
        const want = spokenWord(g.text);
        if (want && (i = ws.findIndex((w) => !w.unsure && spokenWord(w.text) === want)) >= 0) break;
    }
    if (i < 0) i = Math.max(0, ws.findIndex((w) => !w.unsure));
    return [{ quote: clip(ws.slice(Math.max(0, i - 2), i + 3).map((w) => w.text).join(" "), 200), response_id: h.input.id }];
}

const readOnScreen = (input: SpeakingGradeRequestT) =>
    input.feedback_language === "vi" ? `${address(input) === "em" ? "Em" : "Bạn"} đọc to, rõ đoạn văn tiếng Anh trên màn hình nhé.` : "Read the English passage on the screen aloud and clearly.";

/** Nhận xét do code (không gọi model): không nêu điểm; người lớn "bạn", trẻ "em" như các câu khác; câu nào cũng khớp đúng chỗ sót/từ khó máy chấm thấy. */
function readAloudFeedback(input: SpeakingGradeRequestT, band: number, read: PronunciationScoreT | null, hard: string[], partial: boolean): Feedback {
    const vi = input.feedback_language === "vi";
    const you = address(input) === "em" ? "Em" : "Bạn";
    if (!read) {
        // máy chấm không khớp được: đọc một phần (bảo đọc hết) hay đọc gần đủ mà rất khó nghe (bảo đọc chậm, rõ)
        if (!band) return { strengths: [], next_steps: [readOnScreen(input)], summary: vi ? "Máy chưa nghe ra đoạn văn của đề trong bản ghi." : "The machine could not find the passage in the recording." };
        return partial
            ? { strengths: [], next_steps: [vi ? `${you} đọc hết đoạn văn, chậm và rõ từng từ nhé.` : "Read the whole passage slowly and say each word clearly."], summary: vi ? "Máy chỉ nghe ra một phần đoạn văn trong bản ghi." : "The machine could only make out part of the passage in the recording." }
            : { strengths: [], next_steps: [vi ? `${you} đọc chậm, rõ từng từ của đoạn văn nhé.` : "Read the passage slowly and say each word clearly."], summary: vi ? "Máy khó nghe ra đoạn văn trong bản ghi." : "The passage is hard to make out in the recording." };
    }
    const words = read.words;
    const omitted = words.some((w) => w.error_type === "OMISSION");
    // điểm máy chấm tính từ độ đúng âm và độ trôi chảy: câu tóm tắt chỉ nêu điều máy thấy (từ khó, chỗ sót, ngắt quãng), cùng điều kiện với phần khen nên không nói ngược nhau
    const choppy = read.fluency < 75;
    const gaps = [
        hard.length > 0 && (vi ? "vài từ chưa rõ" : "a few unclear words"),
        omitted && (read.completeness < 75 ? (vi ? "nhiều đoạn chưa đọc" : "large parts not read") : vi ? "vài chỗ bị bỏ sót" : "some parts left out"),
        choppy && (vi ? "nhiều chỗ ngắt quãng" : "many breaks"),
    ].filter((x): x is string => !!x);
    const list = gaps.join(vi ? " và " : " and ");
    const summary = [
        "",
        gaps.length ? (vi ? `Bài đọc còn nhiều chỗ cần luyện: ${list}.` : `The reading needs more practice: ${list}.`) : vi ? "Bài đọc còn nhiều chỗ cần luyện thêm." : "The reading needs more practice.",
        gaps.length ? (vi ? `${you} đọc được ${read.completeness < 75 ? "hơn nửa" : "phần lớn"} đoạn văn, còn ${list}.` : `You read ${read.completeness < 75 ? "over half" : "most"} of the passage, with ${list}.`)
            : vi ? `${you} đọc đủ đoạn văn, cần đọc rõ và tự nhiên hơn nữa.` : "You read the whole passage; aim to sound clearer and more natural.",
        omitted ? (vi ? `${you} đọc rõ ràng, còn sót một số chỗ.` : "You read clearly, with some parts left out.") : vi ? `${you} đọc rõ ràng và đủ cả đoạn văn.` : "You read the whole passage clearly.",
    ][band]!;
    const strengths = [
        !omitted && (vi ? "Đọc đủ cả đoạn, không bỏ sót câu nào." : "You read the whole passage without leaving anything out."),
        read.accuracy >= 80 && (vi ? "Phần lớn các từ đọc rõ, đúng âm." : "Most words are pronounced clearly."),
        !choppy && (vi ? "Đọc liền mạch, ít ngắt quãng." : "You read smoothly with few breaks."),
    ].filter((x): x is string => !!x);
    // câu sót = từ 3 từ bỏ liền nhau (máy chấm bỏ cả câu nó không nghe ra); trích tối đa 5 từ đầu của chỗ sót
    const run = words.findIndex((_, i) => i + 3 <= words.length && words.slice(i, i + 3).every((x) => x.error_type === "OMISSION"));
    const stop = words.findIndex((x, j) => j > run && x.error_type !== "OMISSION");
    const start = run >= 0 ? words.slice(run, Math.min(run + 5, stop < 0 ? words.length : stop)).map((w) => w.text).join(" ") : "";
    const quoted = hard.map((w) => `“${w}”`).join(", ");
    const steps = [
        start ? (vi ? `Đọc theo từng câu để không bỏ sót, ví dụ đoạn “${start}…”.` : `Follow the text sentence by sentence so nothing is skipped, for example “${start}…”.`)
            : omitted && (vi ? "Đọc đủ từng từ, kể cả các từ ngắn." : "Say every word, including the short ones."),
        hard.length > 0 && (vi ? `Luyện lại cách đọc các từ ${quoted}.` : `Practise saying ${quoted}.`),
        choppy && (vi ? "Đọc theo cụm từ, chỉ ngừng ở dấu chấm, dấu phẩy." : "Read in phrases and pause only at full stops and commas."),
        vi ? "Luyện ngữ điệu: hạ giọng cuối câu kể, lên giọng ở câu hỏi có/không, nhấn vào từ mang ý chính." : "Practise intonation: fall at the end of statements, rise on yes/no questions, and stress the key words.",
    ].filter((x): x is string => !!x);
    return { strengths, next_steps: steps.slice(0, 2), summary };
}

/**
 * TOEIC câu 1–2 (đọc to đoạn văn trong `prompt_text`), không gọi model: `/speech` (ngân sách chấm âm 0: chỉ nghe chữ) cho bản chữ có mốc thời gian (hợp đồng 4.3) và thứ tiếng,
 * rồi máy chấm đọc to (`/score`, đường bài dài: tự cắt câu, bắt câu sót) chấm âm trên đoạn văn. Nghe chữ đi trước vì rẻ (card đồ hoạ, vài giây): nó báo bận hay im lặng thì
 * khỏi giữ lượt bài đọc dài của máy chấm (CPU, tới ~25 giây).
 */
async function gradeReadAloud(input: SpeakingGradeRequestT, audio: Map<string, Buffer>, endAt: number, signal: AbortSignal): Promise<Graded> {
    const r = input.responses[0]!;
    const buf = audio.get(r.audio_field)!;
    // route nhận file tới 20 MB, máy chấm đọc to chỉ 2 MB (file lớn hơn nó cắt kết nối giữa chừng → 502 khó hiểu)
    if (buf.length > PRONUN_MAX_AUDIO_BYTES) throw fail(400, "INVALID_REQUEST", "Bản ghi đọc to lớn hơn 2 MB.");
    const lang = input.feedback_language;
    const usage = { promptTokens: 0, completionTokens: 0 };
    const speech = await listen(r, buf, 0, Math.min(SPEECH_DEADLINE_S, Math.max(5, Math.floor((endAt - Date.now()) / 1000) - 2)), signal);
    if (!speech) throw fail(422, "NO_SPEECH", NO_SPEECH);
    // bản ghi quá dài thì máy chấm đọc to cũng từ chối: báo ngay, khỏi giữ lượt bài đọc dài
    if (speech.duration_ms > READ_MAX_MS) throw fail(400, "INVALID_REQUEST", "Bản ghi đọc to dài hơn 60 giây.");
    const h = heardOf(r, speech);
    const clear = speech.words.filter((w) => !w.unsure && !FILLERS.has(spokenWord(w.text))).length;
    const covered = passageCovered(r.prompt_text, h);
    // Đoạn văn máy chưa đọc được (chữ số, từ lạ, > 1.000 ký tự/150 từ) → 400 TEXT_NOT_SUPPORTED; bận, file hỏng, bản ghi gần như không có lời: chuyển nguyên lỗi máy chấm.
    const read = await scorePronunciation(r.prompt_text, buf, signal, endAt - Date.now()).catch((e: unknown) => {
        const code = e instanceof AiActionError ? (e.body as { error?: { code?: string } }).error?.code : undefined;
        // máy chấm không khớp được đoạn văn (prod 26/12: nói bài khác rõ ràng cũng ra NO_SPEECH "không nghe rõ tiếng đọc"): đọc bài khác hay đọc một phần, xét bản chữ.
        // Đọc gần đủ bài (máy nghe chữ nghe ra từ nửa đoạn văn) mà máy chấm vẫn không nghe ra thì thường do micro nhỏ: giữ 422 "đọc to hơn" để em ghi lại.
        if (code === "OFF_SCRIPT" || (code === "NO_SPEECH" && clear >= MIN_CLEAR_WORDS && covered < READ_OVERLAP)) return null;
        throw e;
    });
    const engine = `${speech.meta.asr}+${(read ?? speech).meta.engine}/${(read ?? speech).meta.engine_version}`;
    const wordCount = countWords(h.text);
    const flags = speech.words.length >= 4 && speech.words.filter((w) => w.unsure).length >= LOW_ASR_SHARE * speech.words.length ? ["LOW_ASR_CONFIDENCE"] : [];
    // Máy chấm âm đã khớp được đoạn văn thì em đã đọc nó: không xét thứ tiếng máy nghe đoán hay bản chữ không chắc. Đọc đúng đề thì bản chữ chính là đề: bỏ "đọc lại câu hỏi".
    if (!read && (h.reason === "WRONG_LANGUAGE" || h.reason === "NO_CONTENT")) {
        const reason = h.reason;
        const result: SpeakingGradeResult = {
            status: "NOT_RATEABLE", not_rateable_reason: reason, word_count: wordCount, criteria: [], total: null, cefr: null,
            // NO_CONTENT ở đây = máy nghe ra tiếng mà không chắc từ nào (im lặng đã là 422): như đường chính, giáo viên nên nghe lại
            confidence: reason === "WRONG_LANGUAGE" ? "MEDIUM" : "LOW",
            flags: reason === "NO_CONTENT" ? ["LOW_ASR_CONFIDENCE"] : [],
            responses: [spoken(h, "NOT_RATEABLE", reason, [])],
            feedback: { ...canned(input, reason), next_steps: [readOnScreen(input)] },
        };
        return { result, model: null, usage, engine };
    }
    const close = !read && readsPassage(r.prompt_text, h);
    const score = read ? (READ_BANDS.find(([min]) => read.score >= min)?.[1] ?? 1) : close ? 1 : 0;
    const hard = read ? [...new Set(read.words.filter((w) => w.error_type === "MISPRONUNCIATION").sort((a, b) => a.score - b.score).map((w) => bareWord(w.text).toLowerCase()).filter(Boolean))].slice(0, 3) : [];
    const omitted = read?.words.filter((w) => w.error_type === "OMISSION").length ?? 0;
    const quoted = hard.map((w) => `"${w}"`).join(", ");
    const reason = read
        ? lang === "vi"
            ? `Máy chấm âm ước ${read.score}/100, đọc đủ ${read.completeness}% đoạn văn${omitted ? ` (sót ${omitted} từ)` : ""}.${quoted ? ` Từ khó nghe nhất: ${quoted}.` : ""} Máy chưa chấm ngữ điệu và trọng âm câu.`
            : `Machine estimate ${read.score}/100, ${read.completeness}% of the passage read${omitted ? ` (${omitted} words left out)` : ""}.${quoted ? ` Hardest words: ${quoted}.` : ""} Intonation and sentence stress are not machine-scored yet.`
        : close
            ? lang === "vi" ? "Máy chấm không khớp được đoạn văn dù bản chữ phần lớn là chữ của đề: đọc thiếu nhiều hoặc rất khó nghe." : "The scorer could not match the passage, although most of the transcript comes from it: much was left out or hard to understand."
            : lang === "vi" ? "Máy không nghe ra đoạn văn của đề trong bản ghi." : "The machine could not find the passage in the recording.";
    const criteria: CriterionOut[] = [{ code: "HOLISTIC", status: "ASSESSED", score, max: TOEIC_MAX[r.task_type]!, evidence: score > 0 ? readEvidence(h, read?.words ?? [], score < 3) : [], reason: clip(reason, 300) }];
    const result: SpeakingGradeResult = {
        status: "GRADED",
        not_rateable_reason: null,
        word_count: wordCount,
        criteria,
        ...totalOf(criteria, { scale: "TOEIC_ITEM", level: null }),
        // Máy chấm âm ổn định nhưng chưa chấm ngữ điệu (nửa tiêu chí của ETS) → MEDIUM. Máy không khớp được đoạn văn (đoạn ngắn thiếu nhiều từ cũng bị báo vậy) hay bản chữ
        // nhiều chỗ không chắc → LOW, giáo viên nên nghe lại.
        confidence: !read || flags.length ? "LOW" : "MEDIUM",
        flags: score === 0 ? ["OFF_TOPIC", ...flags] : flags,
        responses: [spoken(h, "GRADED", null, [])],
        feedback: readAloudFeedback(input, score, read, hard, covered < READ_OVERLAP),
    };
    return { result, model: null, usage, engine };
}

export async function gradeSpeaking(
    input: SpeakingGradeRequestT,
    audio: Map<string, Buffer>,
    endAt: number,
    signal: AbortSignal,
): Promise<Graded> {
    // TOEIC_SW chỉ nhận một câu mỗi lần gọi (speakingGradeIssue)
    if (input.responses[0]!.task_type === "TOEIC_S_READ_ALOUD") return gradeReadAloud(input, audio, endAt, signal);
    const rubric = SPEAKING_RUBRICS[input.rubric]!;
    const lang = input.feedback_language;
    const usage = { promptTokens: 0, completionTokens: 0 };
    // Máy chấm chỉ một lượt nói tự do mỗi lúc: gửi từng phần một (gửi song song chỉ làm các phần sau chờ rồi báo bận).
    const n = input.responses.length;
    const budgets = pronBudgets(n);
    const heard: Heard[] = [];
    let totalMs = 0;
    for (const [i, r] of input.responses.entries()) {
        // Hạn phần này = phần hạn máy chấm còn lại trừ phần giữ cho các phần sau; hết hạn thì chỉ xin bản chữ (không chấm âm), máy chấm nhận hạn ≥ 5 giây.
        const leftS = (endAt - LLM_RESERVE_MS - Date.now()) / 1000 - ASR_RESERVE_S * (n - 1 - i);
        const speech = await listen(r, audio.get(r.audio_field)!, leftS >= 5 ? budgets[i]! : 0, Math.min(95, Math.max(5, Math.floor(leftS))), signal);
        totalMs += speech?.duration_ms ?? 0;
        if (totalMs > MAX_TOTAL_MS) throw fail(400, "INVALID_REQUEST", "Tổng các bản ghi dài hơn 10 phút.");
        heard.push(heardOf(r, speech));
    }
    const engine = heard.find((h) => h.speech)?.speech!.meta;
    const engineName = engine ? `${engine.asr}+${engine.engine}/${engine.engine_version}` : null;
    if (heard.every((h) => !h.speech)) throw fail(422, "NO_SPEECH", NO_SPEECH);
    const wordCount = heard.reduce((sum, h) => sum + countWords(h.text), 0);
    const graded = heard.filter((h) => !h.reason);
    const responses = (status: "GRADED" | "NOT_RATEABLE", reason: string | null, corrections: SpokenCorrection[] = []) =>
        heard.map((h) => (h.reason ? spoken(h, "NOT_RATEABLE", h.reason, []) : spoken(h, status, reason, corrections.filter((c) => c.response_id === h.input.id).map(({ response_id: _, ...c }) => c))));
    const notRateable = (reason: Reason | "CONTENT_BLOCKED", confidence: Confidence, flags: string[] = []) => ({
        result: { status: "NOT_RATEABLE" as const, not_rateable_reason: reason, word_count: wordCount, criteria: [], total: null, cefr: null, confidence, flags, responses: responses("NOT_RATEABLE", reason), feedback: canned(input, reason) },
        model: null,
        usage,
        engine: engineName,
    });
    if (!graded.length) {
        // Thứ tiếng do máy nghe đoán (không chắc bằng code đếm chữ): MEDIUM để giáo viên còn nghe lại.
        const reason = heard.some((h) => h.reason === "WRONG_LANGUAGE") ? "WRONG_LANGUAGE" : heard.some((h) => h.reason === "COPIED_PROMPT") ? "COPIED_PROMPT" : "NO_CONTENT";
        // có phần nghe ra tiếng mà máy không chắc từ nào: máy có thể sai, giáo viên nên nghe lại
        const unclear = reason === "NO_CONTENT" && heard.some((h) => h.speech);
        return notRateable(reason, reason === "WRONG_LANGUAGE" ? "MEDIUM" : unclear ? "LOW" : "HIGH", unclear ? ["LOW_ASR_CONFIDENCE"] : []);
    }

    const codeFlags: string[] = [];
    if (graded.some((h) => TO_MARKER.some((re) => re.test(h.text)))) codeFlags.push("INSTRUCTION_IN_ANSWER");
    const words = graded.flatMap((h) => h.speech!.words);
    if (words.length >= 4 && words.filter((w) => w.unsure).length >= LOW_ASR_SHARE * words.length) codeFlags.push("LOW_ASR_CONFIDENCE");
    const all = criteriaOf(input);
    const codes = all.filter(([c]) => c !== "PRONUNCIATION" && !ONE_WAY[c]);
    const ctx: Ctx = { lang, codes, graded };
    const messages = buildSpeakingMessages(input, graded, codes.map(([c]) => c));
    const settled = await Promise.allSettled(Array.from({ length: SAMPLES }, (_, i) => sampleSpeaking(ctx, messages, i + 1, usage, signal)));
    const finished = settled.flatMap((s) => (s.status === "fulfilled" ? [s.value] : []));
    const reads = finished.flatMap((s) => (s.read ? [s.read] : []));
    const blocked = settled.some((s) => s.status === "rejected" && contentBlocked(s.reason));
    if (!reads.length) {
        if (blocked) {
            logger.warn({ rubric: input.rubric, parts: heard.length, words: wordCount }, "speaking grade: blocked by the provider content filter");
            return notRateable("CONTENT_BLOCKED", "HIGH", FLAG_ORDER.filter((f) => codeFlags.includes(f) || f === "SENSITIVE_CONTENT"));
        }
        const failed = settled.find((s): s is PromiseRejectedResult => s.status === "rejected");
        if (failed) throw failed.reason;
        logger.warn({ rubric: input.rubric, parts: heard.length, words: wordCount, reason: finished[0]?.lastError, usage }, "speaking grade invalid after retry");
        throw Object.assign(new AiActionError(502, { error: WRITING_AI_FAILED }, "speaking grade invalid after retry"), { usage });
    }
    if (reads.length < SAMPLES) {
        const errors = settled.flatMap((s) => (s.status === "rejected" ? [contentBlocked(s.reason) ? "CONTENT_BLOCKED" : (s.reason as Error)?.name ?? "Error"] : s.value.read ? [] : [s.value.lastError]));
        logger.warn({ rubric: input.rubric, failed: SAMPLES - reads.length, errors }, "speaking grade: some samples failed");
    }
    const read = combine(reads);
    const model = finished.find((s) => s.read)!.model;
    const flags = FLAG_ORDER.filter((f) => codeFlags.includes(f) || read.flags.includes(f) || (blocked && f === "SENSITIVE_CONTENT"));
    if (read.status !== "GRADED") {
        // Model thấy cả bài không chấm được (chỉ tiếng ồn/chữ vô nghĩa, đọc lại đề…): giữ nhận xét của model, các phần đã nghe cùng lý do.
        return { result: { ...notRateable(read.reason as Reason, read.confidence, flags).result, feedback: read.feedback }, model, usage, engine: engineName };
    }
    // Bài lạc đề hoàn toàn không ăn điểm ngôn ngữ nhờ bài học thuộc (như chấm viết); phát âm không phụ thuộc đề nên giữ. HOLISTIC (TOEIC) lạc đề là 0, như chấm viết.
    let capped = false;
    if (flags.includes("OFF_TOPIC"))
        for (const c of read.criteria) {
            const cap = c.code === "HOLISTIC" ? 0 : 1;
            if (c.score !== null && c.score > cap) [c.score, capped] = [cap, true];
        }
    // Hợp đồng 3.3: điểm trên mức thấp nhất phải có trích dẫn thật; lượt làm lại vẫn không có thì NOT_ASSESSED.
    let unquoted = false;
    const lowest = rubric.scale === "IELTS_TASK_MEAN" ? 1 : 0; // mức thấp nhất của IELTS là band 1
    for (const c of read.criteria) if (c.score !== null && c.score > lowest && !c.evidence.length) [c.score, c.status, unquoted] = [null, "NOT_ASSESSED", true];
    const byCode = new Map(read.criteria.map((c) => [c.code, c]));
    const criteria = all.map(([code, max]): CriterionOut =>
        code === "PRONUNCIATION" ? pronunciationCriterion(graded, lang, rubric.pron, max) : ONE_WAY[code] ? { code, status: "NOT_ASSESSED", score: null, max, evidence: [], reason: ONE_WAY[code][lang] } : byCode.get(code)!);
    // Không tiêu chí nào có điểm (TOEIC chỉ có HOLISTIC mà model không trích được; Cambridge câu ngắn chưa chấm âm): AI chấm hỏng, không phải em
    // không nói → 502 như model hỏng sau lượt làm lại (moov-app hoàn lượt, em bấm chấm lại được), đừng trả GRADED rỗng (app trừ lượt mà chỉ hiện "Chưa chấm").
    if (criteria.every((c) => c.score === null)) {
        logger.warn({ rubric: input.rubric, task: input.responses[0]!.task_type, parts: heard.length, words: wordCount, unquoted, capped, flags, usage }, "speaking grade: no assessed criterion");
        // có cờ nội dung nhạy cảm: giữ cờ cho giáo viên (502 làm mất cờ), như chấm viết
        if (flags.includes("SENSITIVE_CONTENT")) return { ...notRateable("CONTENT_BLOCKED", "HIGH", flags), model };
        throw Object.assign(new AiActionError(502, { error: WRITING_AI_FAILED }, "speaking grade has no assessed criterion"), { usage });
    }
    const shaky = reads.length < SAMPLES || reads.some((r) => r.status !== read.status) || read.soft.length > 0 || englishReason(read.criteria, lang);
    // thang TOEIC hẹp (0–3, 0–5): các lượt lệch nhau 2 điểm đã là hai cách chấm khác hẳn (như chấm viết)
    const low = capped || unquoted || read.spread >= (rubric.scale === "TOEIC_ITEM" ? 2 : 3) || flags.includes("LOW_ASR_CONFIDENCE");
    const confidence: Confidence = low ? "LOW" : shaky && read.confidence === "HIGH" ? "MEDIUM" : read.confidence;
    return {
        result: {
            status: "GRADED",
            not_rateable_reason: null,
            word_count: wordCount,
            criteria,
            // Hợp đồng 3.3: còn tiêu chí NOT_ASSESSED (Cambridge luôn có, ghi âm một chiều) → total/cefr null; IELTS/TOEIC tính như chấm viết.
            ...(rubric.scale ? totalOf(criteria, { scale: rubric.scale, level: rubric.scale === "IELTS_TASK_MEAN" ? ieltsLevel : null }) : { total: null, cefr: null }),
            confidence,
            flags,
            responses: responses("GRADED", null, read.corrections as SpokenCorrection[]),
            feedback: read.feedback,
        },
        model,
        usage,
        engine: engineName,
    };
}

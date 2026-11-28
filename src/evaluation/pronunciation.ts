import { createHash } from "node:crypto";
import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { config } from "../config.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { PRONUNCIATION_FEEDBACK_PROMPT } from "../prompt/builder.js";
import { obj, parseJson, scrub, str, type ApiError } from "./activity-generate.js";

/**
 * pronunciation — tính năng 3: người học (mọi độ tuổi) đọc to 1 câu có sẵn. Máy chấm nói của Alibaba (智能科教内容生成平台
 * → 口语评测) cho điểm; Qwen chỉ viết lời nhận xét (Qwen tự chấm thì điểm không ổn định).
 *
 * Tài liệu Alibaba không có API "server gửi file, nhận điểm": app gọi thẳng Alibaba bằng SDK của họ. ai-service giữ AppSecret,
 * cấp vé (warrant) cho app, rồi nhận kết quả app gửi về để viết nhận xét. Dưới 12 tuổi app dùng coreType `en.sent_kid.score`,
 * còn lại `en.sent.score` (cùng dạng kết quả). App phải đặt `rank: 100` để điểm theo thang 0–100.
 */

const Nullable = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));

// ---- Vé (warrant) cho SDK của app ----

export const PronunciationWarrantRequest = Type.Object(
    {
        // Alibaba bắt user_id lúc xin vé trùng userId app truyền vào SDK lúc chấm.
        user_id: Type.String({ minLength: 1, maxLength: 64 }),
        // IP công khai của máy người học (Alibaba bắt buộc); BE lấy từ request của app.
        user_client_ip: Type.String({ minLength: 3, maxLength: 45 }),
    },
    { additionalProperties: false },
);
export type PronunciationWarrantRequestT = Static<typeof PronunciationWarrantRequest>;

/** Vé dùng được 2 giờ (mặc định của Alibaba), dùng lại nhiều lượt chấm trong thời gian đó. */
const WARRANT_SECONDS = 7200;
export const PRONUNCIATION_NOT_CONFIGURED: ApiError = {
    code: "PRONUNCIATION_NOT_CONFIGURED",
    message: "Chưa cài key chấm phát âm (ORAL_EVAL_APP_KEY, ORAL_EVAL_APP_SECRET).",
};

/** request_sign theo tài liệu "Server-side Authorization": md5 các tham số (kể cả app_secret) xếp theo tên, nối `k=v` bằng `&`. */
export function warrantSign(params: Record<string, string>): string {
    const query = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join("&");
    return createHash("md5").update(query).digest("hex");
}

/** Xin vé từ Alibaba. AppSecret chỉ dùng để ký, không bao giờ gửi đi hay trả về. Alibaba từ chối → ném lỗi (route trả 502). */
export async function requestWarrant(input: PronunciationWarrantRequestT, signal?: AbortSignal) {
    const { appKey, appSecret, authUrl } = config.oralEval;
    if (!appKey || !appSecret) throw new AiActionError(503, { error: PRONUNCIATION_NOT_CONFIGURED }, "oral eval key missing");
    const timestamp = String(Math.floor(Date.now() / 1000));
    const params = { appid: appKey, timestamp, user_id: input.user_id, user_client_ip: input.user_client_ip };
    const body = new URLSearchParams({ ...params, request_sign: warrantSign({ ...params, app_secret: appSecret }), warrant_available: String(WARRANT_SECONDS) });
    const res = await fetch(authUrl, { method: "POST", body, signal });
    const json = (await res.json().catch(() => null)) as { code?: number; msg?: string; message?: string; data?: { warrant_id?: string; expire_at?: number } } | null;
    const warrant = json?.data?.warrant_id;
    if (!res.ok || json?.code !== 0 || !warrant) {
        throw new Error(`oral eval auth failed: HTTP ${res.status}, code ${json?.code ?? "?"} ${json?.msg ?? json?.message ?? ""}`.trim());
    }
    return { application_id: appKey, user_id: input.user_id, warrant_id: warrant, expire_at: json.data?.expire_at ?? Number(timestamp) + WARRANT_SECONDS };
}

// ---- Nhận xét từ kết quả chấm ----

export const PronunciationFeedbackRequest = Type.Object(
    {
        ref_text: Type.String({ minLength: 1, maxLength: 1000 }),
        // Nguyên object `result` trong kết quả Alibaba trả cho app (overall, fluency, integrity, details[]…).
        result: Type.Record(Type.String(), Type.Unknown()),
        language: Type.Union([Type.Literal("vi"), Type.Literal("en")]),
        learner_age: Nullable(Type.Integer({ minimum: 2, maximum: 99 })),
    },
    { additionalProperties: false },
);
export type PronunciationFeedbackRequestT = Static<typeof PronunciationFeedbackRequest>;

export const FEEDBACK_MAX_CHARS = 300;
// shortcut: ngưỡng tự đặt khi chưa có giọng thật; chỉnh lại khi có điểm giáo viên chấm cùng bản ghi.
export const WEAK_SCORE = 60;
const MAX_FOCUS = 3;

interface Word {
    word: string;
    score: number;
    omitted: boolean;
    sounds: { sound: string; score: number }[];
}
export interface Reading {
    overall: number;
    accuracy: number | null;
    fluency: number | null;
    integrity: number | null;
    words: Word[];
}
export interface Focus {
    word: string;
    issue: "not_read" | "unclear";
    sounds: string[];
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const trimPunct = (s: string) => s.trim().replace(/^[^\p{L}\p{N}']+|[^\p{L}\p{N}']+$/gu, "");

/** Đọc các trường cần dùng trong kết quả Alibaba (tài liệu "Sentences" / "Sentences for children"). */
export function readResult(r: Record<string, unknown>): Reading {
    const overall = num(r.overall);
    if (overall === null) throw new Error("result.overall must be a number");
    const details = r.details === undefined ? [] : r.details;
    if (!Array.isArray(details)) throw new Error("result.details must be an array");
    const words = details.flatMap((x, i) => {
        const d = obj(x, `result.details[${i}]`);
        if (typeof d.char !== "string") throw new Error(`result.details[${i}].char must be a string`);
        const word = trimPunct(d.char);
        // dp_type 2 = đọc lặp lại: đã tính vào độ trôi chảy, không phải từ cần sửa.
        if (!word || d.dp_type === 2) return [];
        const sounds = (Array.isArray(d.phone) ? d.phone : []).flatMap((p) => {
            const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
            const score = num(o.score);
            return typeof o.char === "string" && o.char.trim() && score !== null ? [{ sound: o.char.trim(), score }] : [];
        });
        return [{ word, score: num(d.score) ?? 0, omitted: d.dp_type === 1, sounds }];
    });
    const fluency = r.fluency && typeof r.fluency === "object" ? num((r.fluency as Record<string, unknown>).overall) : num(r.fluency);
    return { overall, accuracy: num(r.accuracy) ?? num(r.pron), fluency, integrity: num(r.integrity), words };
}

/** Tối đa 3 từ cần sửa: từ bỏ sót trước, rồi từ dưới ngưỡng điểm thấp nhất trước; mỗi từ kèm tối đa 2 âm yếu nhất. */
export function pickFocus(words: Word[]): Focus[] {
    const weak = words.filter((w) => !w.omitted && w.score < WEAK_SCORE).sort((a, b) => a.score - b.score);
    const seen = new Set<string>();
    return [...words.filter((w) => w.omitted), ...weak]
        .filter((w) => !seen.has(w.word.toLowerCase()) && seen.add(w.word.toLowerCase()))
        .slice(0, MAX_FOCUS)
        .map((w) => ({
            word: w.word,
            issue: w.omitted ? "not_read" : "unclear",
            sounds: w.omitted ? [] : w.sounds.filter((s) => s.score < WEAK_SCORE).sort((a, b) => a.score - b.score).slice(0, 2).map((s) => s.sound),
        }));
}

/** Không nghe được gì: không có từ nào, bỏ sót cả câu, hoặc độ đầy đủ 0 (đọc câu khác hẳn). */
const notHeard = (r: Reading) => r.words.length === 0 || r.words.every((w) => w.omitted) || r.integrity === 0;

export interface PreparedFeedback {
    input: PronunciationFeedbackRequestT;
    reading: Reading;
    focus: Focus[];
    child: boolean;
    heard: boolean;
    key: string;
}

export function preparePronunciation(input: PronunciationFeedbackRequestT): PreparedFeedback | { error: ApiError } {
    if (JSON.stringify(input.result).length > 300_000) return { error: { code: "INVALID_REQUEST", message: "result vượt 300.000 ký tự." } };
    let reading: Reading;
    try {
        reading = readResult(input.result);
    } catch (e) {
        return { error: { code: "INVALID_REQUEST", message: (e as Error).message } };
    }
    const focus = pickFocus(reading.words);
    const child = input.learner_age != null && input.learner_age < 12;
    // Nhiều người đọc cùng câu, yếu cùng từ, cùng mức điểm → cùng nhận xét.
    const band = (n: number | null) => (n === null ? null : Math.floor(n / 20));
    const ref = input.ref_text.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
    const key = JSON.stringify([ref, input.language, child, focus, band(reading.overall), band(reading.fluency), band(reading.integrity)]);
    return { input, reading, focus, child, heard: !notHeard(reading), key };
}

// ---- Câu mẫu: khi không nghe thấy gì (không gọi AI) và khi model 2 lần viết sai luật ----

const TEMPLATES = {
    vi: {
        notHeard: (you: string) => `Chưa nghe rõ ${you} đọc. ${cap(you)} thử đọc lại to và rõ hơn nhé!`,
        notRead: (you: string, w: string) => `${cap(you)} nhớ đọc cả từ "${w}" nhé.`,
        unclear: (you: string, w: string) => `${cap(you)} thử đọc lại từ "${w}" chậm và rõ hơn nhé.`,
        good: (you: string) => `${cap(you)} đọc tốt lắm, cứ tiếp tục như vậy nhé!`,
    },
    en: {
        notHeard: () => "I couldn't hear you clearly. Try reading it again, a little louder.",
        notRead: (_: string, w: string) => `Remember to read the word "${w}" too.`,
        unclear: (_: string, w: string) => `Try reading "${w}" again, slowly and clearly.`,
        good: () => "Great reading, keep it up!",
    },
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function templateFeedback(p: PreparedFeedback): string {
    const t = TEMPLATES[p.input.language];
    const you = p.child ? "em" : "bạn";
    const first = p.focus[0];
    if (!p.heard) return t.notHeard(you);
    if (!first) return t.good(you);
    return first.issue === "not_read" ? t.notRead(you, first.word) : t.unclear(you, first.word);
}

// ---- Gọi model, kiểm lời nhận xét ----

// shortcut: cache trong RAM, mất khi restart và không chia sẻ giữa nhiều instance; chạy nhiều instance thì chuyển sang bảng DB.
const CACHE_MAX = 5_000;
const cache = new Map<string, { feedback: string; model: string }>();
const remember = (key: string, value: { feedback: string; model: string }) => {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(key, value);
};
export const cachedFeedback = (p: PreparedFeedback) => cache.get(p.key);

export function buildFeedbackMessages(p: PreparedFeedback): LlmMessage[] {
    const r = p.reading;
    const data = {
        language: p.input.language,
        learner_age: p.input.learner_age ?? null,
        ref_text: scrub(p.input.ref_text),
        overall: r.overall,
        accuracy: r.accuracy,
        fluency: r.fluency,
        completeness: r.integrity,
        focus: p.focus,
    };
    return [
        { role: "system", content: PRONUNCIATION_FEEDBACK_PROMPT },
        {
            role: "user",
            content: `<data type="pronunciation_result">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nWrite the feedback. Return only the JSON object.`,
        },
    ];
}

const VI_MARKS = /[ăâđêôơưàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/i;
const IPA = /[θðʃʒŋæɪʊəɜɔɑɒʌˈˌː]/;
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const hasWord = (text: string, word: string) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRe(word)}(?![\\p{L}\\p{N}])`, "iu").test(text);

/** Lý do lời nhận xét bị từ chối (gửi lại model ở lượt thử lại), hoặc null nếu dùng được. */
export function feedbackProblem(feedback: string, p: PreparedFeedback): string | null {
    if (p.focus.length && !p.focus.some((f) => hasWord(feedback, f.word))) return "name at least one of the focus words, in quotes";
    if (/\d/.test(feedback) && !/\d/.test(p.input.ref_text)) return "do not mention scores or any numbers";
    if (IPA.test(feedback) || /\/[^/\s]{1,4}\//.test(feedback)) return "describe sounds in plain words, without phonetic symbols";
    if (p.input.language === "vi" && !VI_MARKS.test(feedback)) return "write in Vietnamese";
    if (p.input.language === "en" && VI_MARKS.test(feedback)) return "write in English only";
    return null;
}

/**
 * Không nghe thấy gì → câu mẫu, không gọi AI. Còn lại gọi model, thử lại 1 lần kèm lý do; vẫn sai → câu mẫu (người học luôn
 * nhận được nhận xét). Lỗi gọi LLM ném thẳng ra (route trả 502).
 */
export async function generateFeedback(p: PreparedFeedback, signal?: AbortSignal) {
    const usage = { promptTokens: 0, completionTokens: 0 };
    if (!p.heard) return { feedback: templateFeedback(p), model: "template", usage };
    const messages = buildFeedbackMessages(p);
    let lastError = "";
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "user", content: `A previous feedback was rejected: ${lastError}. Write a new one and return only the JSON object.` },
        ];
        const result = await streamChat({ purpose: "pronunciation", messages: [...messages, ...retry], thinking: false, temperature: 0.5, maxTokens: 300, jsonMode: true, signal });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const feedback = str(obj(parseJson(result.content), "output").feedback, "feedback", FEEDBACK_MAX_CHARS);
            const problem = feedbackProblem(feedback, p);
            if (problem) throw new Error(problem);
            remember(p.key, { feedback, model: result.model });
            return { feedback, model: result.model, usage };
        } catch (error) {
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    logger.warn({ reason: lastError, usage, output: lastOutput.slice(0, 300) }, "pronunciation feedback invalid after retry");
    const feedback = templateFeedback(p);
    remember(p.key, { feedback, model: "template" });
    return { feedback, model: "template", usage };
}

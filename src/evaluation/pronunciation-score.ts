import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { AiActionError } from "../billing/charged.js";
import { config } from "../config.js";
import { logger } from "../logger.js";

/**
 * Chấm đọc to một câu (hợp đồng BE 23/12 mục 4.2): ai-service chuyển bản ghi sang máy chấm tự chạy (`config.pronun`, dịch vụ
 * pronun-svc trên máy GPU công ty: wav2vec2 + GOP, không gọi API ngoài) rồi kiểm khuôn kết quả trước khi trả moov-app.
 * Không lưu, không log câu hay giọng nói: chỉ log mã HTTP/mã lỗi của máy chấm.
 */

export const PRONUN_MAX_AUDIO_BYTES = 2_000_000;
export const PRONUN_MAX_TEXT = 1000;
/**
 * Bài đọc dài (đoạn TOEIC câu 1–2, tới 60 giây / 1.000 ký tự / 150 từ; BE đồng ý 26/12, hộp thư #12): máy chấm tự cắt câu, chấm từng
 * câu rồi gộp, cùng khuôn kết quả. Chấm lâu hơn câu ngắn (~0,4 giây mỗi giây bản ghi) nên dùng hạn `PRONUN_LONG_DEADLINE_MS`.
 * Câu ngắn (≤ 200 ký tự, ≤ 60 từ) giữ hạn 12 giây như cũ.
 */
export const isLongReading = (text: string) => [...text].length > 200 || (text.match(/\p{L}+(?:['’]\p{L}+)*/gu) ?? []).length > 60;
/**
 * Chấm chặt âm (máy chấm `phone_caps`, cài 25/12): âm máy nghe rõ ra âm khác (đối thủ hơn cách đọc chuẩn ≥ 3 / ≥ 5 đơn vị
 * log) mà là lỗi quen của người Việt (θ→t, v→b, ʃ→s, mất âm cuối…) bị kẹp điểm xuống 70 ("tạm") / 55 ("chưa tốt").
 * Mô hình âm học theo chuyên gia speechocean762 dễ tính với các lỗi này. Đo 25/12 (giọng Google đọc sai có chủ đích, 66 âm):
 * âm sai dưới 60 điểm 18% → 52%, dưới 80 điểm 42% → 74%; câu đọc đúng báo nhầm 0,3%. User chốt bật 25/12.
 */
export const PRONUN_PHONE_CAPS = [[-3, 70], [-5, 55]];
/**
 * Điểm câu chấm theo cụm ≤ 10 từ (máy chấm `window_words`, cài 27/12): công thức điểm câu của máy chấm học trên câu ≤ 10 từ
 * (speechocean762) nên câu dài đọc đúng bị trừ oan (giọng Google đọc đúng: 5 từ 86–89, 12 từ 81–83, 24 từ 68–72, 35 từ 62–63),
 * nói tự do nói nhanh thì đoạn dài ra và tụt điểm (cùng bài 160 → 216 từ/phút: 75 → 64). Điểm từng từ/âm không đổi. Bỏ trường = cách chấm cũ.
 * Máy chấm chỉ nhận số nguyên 6–40 (ngoài khoảng đó mọi lượt 400). Câu đúng 10 từ đọc được chấm cả câu, 11 từ chia hai cụm: bậc nhảy ~2–4 điểm.
 */
export const PRONUN_WINDOW_WORDS = 10;

const Score = Type.Number({ minimum: 0, maximum: 100 });
const Str = Type.String({ maxLength: 200 });

/** Trần: 150 từ (bài đọc dài; câu ngắn ≤ 60), 20 âm mỗi từ, 10 mẹo, mỗi chuỗi 200 ký tự. moov-app phải nhận tới 150 từ. */
export const PronunciationScore = Type.Object({
    score: Score,
    accuracy: Score,
    fluency: Score,
    completeness: Score,
    words: Type.Array(
        Type.Object({
            text: Str,
            score: Score,
            error_type: Type.Union([Type.Literal("NONE"), Type.Literal("OMISSION"), Type.Literal("MISPRONUNCIATION")]),
            phonemes: Type.Array(Type.Object({ ipa: Str, score: Score }), { maxItems: 20 }),
        }),
        { minItems: 1, maxItems: 150 },
    ),
    extra_words: Type.Array(Str, { maxItems: 150 }),
    tips: Type.Array(Type.Object({ word: Str, ipa: Str, text: Str }), { maxItems: 10 }),
    meta: Type.Object({ engine: Str, engine_version: Str }),
});
export type PronunciationScoreT = Static<typeof PronunciationScore>;

/** Kiểm câu lúc giáo viên soạn: chữ ≤ 2.000 ký tự (dài hơn 1.000 thì trả "không chấm được" ngay, không gọi máy chấm). */
export const PronunciationCheckRequest = Type.Object({ text: Type.String({ maxLength: 2000 }), language: Type.Optional(Type.String({ maxLength: 10 })) });
export type PronunciationCheckRequestT = Static<typeof PronunciationCheckRequest>;

/** Kết quả kiểm câu lúc giáo viên soạn (máy chấm POST /check): câu chấm được không, từ nào không chấm được. */
export const PronunciationTextCheck = Type.Object({
    supported: Type.Boolean(),
    message: Type.Union([Str, Type.Null()]),
    unsupported_words: Type.Array(Type.String({ maxLength: 50 }), { maxItems: 20 }),
});
export type PronunciationTextCheckT = Static<typeof PronunciationTextCheck>;

/**
 * Mã lỗi máy chấm được chuyển nguyên cho moov-app (kèm câu báo của máy chấm); mọi lỗi khác → 502 AI_FAILED.
 * TEXT_NOT_SUPPORTED (câu có chữ số, từ máy chưa biết đọc, quá dài; BE đề xuất 25/12): kèm `unsupported_words` để app báo giáo viên.
 */
const PASS: Record<number, string[]> = { 400: ["INVALID_REQUEST", "TEXT_NOT_SUPPORTED"], 422: ["AUDIO_UNREADABLE", "NO_SPEECH", "OFF_SCRIPT"], 429: ["BUSY"] };

const fail = (status: number, code: string, message: string, extra: object = {}) => new AiActionError(status, { error: { code, message, ...extra } }, code);

/** Câu chưa chấm được (giáo viên phải sửa câu, không phải em ghi lại): cùng khuôn với lỗi máy chấm trả. */
export const textNotSupported = (message: string, words: string[] = []) => ({ error: { code: "TEXT_NOT_SUPPORTED", message, unsupported_words: words } });

/** Chuỗi cắt theo đơn vị UTF-16 như maxLength của TypeBox (máy chấm cắt theo ký tự: emoji tính 2), không để sót nửa cặp surrogate. */
const clip = (s: string, n: number) => s.slice(0, n).replace(/[\uD800-\uDBFF]$/, "");
/** Từ máy chấm không chấm được: chỉ chuỗi, ≤ 50 ký tự, ≤ 20 từ; thiếu → []. */
const wordList = (w: unknown) => (Array.isArray(w) ? w.filter((x): x is string => typeof x === "string").map((x) => clip(x, 50)).slice(0, 20) : []);

export type Upstream = { status: number; body: { error?: { code?: unknown; message?: unknown; unsupported_words?: unknown } } | null };

export async function post(path: string, payload: object, signal: AbortSignal): Promise<Upstream> {
    let res: Response;
    try {
        res = await fetch(`${config.pronun.url.replace(/\/+$/, "")}${path}`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-pronun-key": config.pronun.key },
            body: JSON.stringify(payload),
            signal,
        });
    } catch (e) {
        // runFree chỉ log tên lỗi ("TypeError"): ghi thêm mã lỗi mạng (ECONNREFUSED, ETIMEDOUT…) để biết máy chấm tắt hay mạng chặn.
        const cause = (e as { cause?: { code?: string; message?: string } }).cause;
        if (!signal.aborted) logger.error({ cause: cause?.code ?? cause?.message }, "pronun unreachable");
        throw e;
    }
    const body = (await res.json().catch((e: unknown) => {
        if (signal.aborted) throw e; // hết giờ giữa lúc đọc body: đừng ghi nhầm thành "kết quả sai khuôn"
        return null;
    })) as Upstream["body"];
    return { status: res.status, body };
}

/** 200 đúng khuôn → bỏ trường thừa; lỗi có trong PASS → chuyển nguyên; còn lại ném lỗi (runFree → 502 AI_FAILED). */
function unwrap<T extends TSchema>(schema: T, { status, body }: Upstream): Static<T> {
    if (status === 200) {
        if (Value.Check(schema, body)) return Value.Clean(schema, body) as Static<T>;
        const first = [...Value.Errors(schema, body)][0];
        logger.error({ path: first?.path }, "pronun result off contract");
        throw new Error("pronun result off contract");
    }
    const code = typeof body?.error?.code === "string" ? body.error.code : "";
    logger.warn({ status, code }, "pronun refused");
    if (PASS[status]?.includes(code)) {
        const message = typeof body?.error?.message === "string" && body.error.message ? clip(body.error.message, 200) : "Không chấm được bản ghi.";
        const extra = code === "TEXT_NOT_SUPPORTED" ? { unsupported_words: wordList(body?.error?.unsupported_words) } : {};
        throw fail(status, code, message, extra);
    }
    throw new Error(`pronun upstream ${status}`);
}

/** deadlineMs: thời gian ai-service còn chờ; máy chấm nhận `deadline_s` (5–95) để thôi giữ lượt khi chấm xong cũng không còn ai nhận. */
export async function scorePronunciation(text: string, audio: Buffer, signal: AbortSignal, deadlineMs: number): Promise<PronunciationScoreT> {
    // chừa 1–2 giây cho đường truyền (máy chấm tính hạn từ lúc nhận request): máy chấm báo bận kịp trước khi ai-service thôi chờ
    const deadline_s = Math.min(95, Math.max(5, Math.floor(deadlineMs / 1000) - 1));
    return unwrap(PronunciationScore, await post("/score", { text, audio_b64: audio.toString("base64"), phone_caps: PRONUN_PHONE_CAPS, window_words: PRONUN_WINDOW_WORDS, deadline_s }, signal));
}

export async function checkPronunciationText(text: string, signal: AbortSignal): Promise<PronunciationTextCheckT> {
    const up = await post("/check", { text }, signal);
    const b = up.body as Record<string, unknown> | null;
    if (up.status === 200 && b) {
        // cắt như đường lỗi, kẻo một từ có emoji vượt trần → 502 thay vì báo giáo viên câu chưa chấm được
        if (Array.isArray(b.unsupported_words)) b.unsupported_words = wordList(b.unsupported_words);
        if (typeof b.message === "string") b.message = clip(b.message, 200);
    }
    return unwrap(PronunciationTextCheck, up);
}

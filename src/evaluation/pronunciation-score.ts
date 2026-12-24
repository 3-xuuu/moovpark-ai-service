import { Type, type Static } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { AiActionError } from "../billing/charged.js";
import { config } from "../config.js";
import { logger } from "../logger.js";

/**
 * Chấm đọc to một câu (hợp đồng BE 23/12 mục 4.2): ai-service chuyển bản ghi sang máy chấm tự chạy (`config.pronun`, dịch vụ
 * pronun-svc trên máy GPU công ty: wav2vec2 + GOP, không gọi API ngoài) rồi kiểm khuôn kết quả trước khi trả moov-app.
 * Không lưu, không log câu hay giọng nói: chỉ log mã HTTP/mã lỗi của máy chấm.
 */

export const PRONUN_MAX_AUDIO_BYTES = 1_000_000;
export const PRONUN_MAX_TEXT = 200;

const Score = Type.Number({ minimum: 0, maximum: 100 });
const Str = Type.String({ maxLength: 200 });

/** Trần moov-app: 60 từ, 20 âm mỗi từ, 10 mẹo, mỗi chuỗi 200 ký tự. */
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
        { minItems: 1, maxItems: 60 },
    ),
    extra_words: Type.Array(Str, { maxItems: 60 }),
    tips: Type.Array(Type.Object({ word: Str, ipa: Str, text: Str }), { maxItems: 10 }),
    meta: Type.Object({ engine: Str, engine_version: Str }),
});
export type PronunciationScoreT = Static<typeof PronunciationScore>;

/**
 * Mã lỗi máy chấm được chuyển nguyên cho moov-app (kèm câu báo của máy chấm); mọi lỗi khác → 502 AI_FAILED.
 * OFF_SCRIPT (đọc câu khác / sót quá nhiều từ) chưa có trong hợp đồng 4.2, đã đề xuất ở hộp thư issue #7: cùng 422 "học sinh làm lại" như NO_SPEECH.
 */
const PASS: Record<number, string[]> = { 400: ["INVALID_REQUEST"], 422: ["AUDIO_UNREADABLE", "NO_SPEECH", "OFF_SCRIPT"], 429: ["BUSY"] };

const fail = (status: number, code: string, message: string) => new AiActionError(status, { error: { code, message } }, code);

export async function scorePronunciation(text: string, audio: Buffer, signal: AbortSignal): Promise<PronunciationScoreT> {
    let res: Response;
    try {
        res = await fetch(`${config.pronun.url.replace(/\/+$/, "")}/score`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-pronun-key": config.pronun.key },
            body: JSON.stringify({ text, audio_b64: audio.toString("base64") }),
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
    })) as { error?: { code?: unknown; message?: unknown } } | null;
    if (res.status === 200) {
        // Bỏ trường thừa để moov-app chỉ thấy đúng khuôn hợp đồng.
        if (Value.Check(PronunciationScore, body)) return Value.Clean(PronunciationScore, body) as PronunciationScoreT;
        const first = [...Value.Errors(PronunciationScore, body)][0];
        logger.error({ path: first?.path }, "pronun result off contract");
        throw new Error("pronun result off contract");
    }
    const code = typeof body?.error?.code === "string" ? body.error.code : "";
    logger.warn({ status: res.status, code }, "pronun refused");
    if (PASS[res.status]?.includes(code)) {
        const message = typeof body?.error?.message === "string" && body.error.message ? body.error.message.slice(0, 200) : "Không chấm được bản ghi.";
        throw fail(res.status, code, message);
    }
    throw new Error(`pronun upstream ${res.status}`);
}


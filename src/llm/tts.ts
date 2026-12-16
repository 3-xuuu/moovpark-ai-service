import { config } from "../config.js";
import { logger } from "../logger.js";
import { AiActionError } from "../billing/charged.js";

/**
 * Đọc to (TTS) qua Google Cloud Text-to-Speech, giọng Chirp 3 HD (user chốt 16/12/2026). Không phải chat nên không qua gateway.ts,
 * nhưng log chi phí cùng kiểu. Google trả byte audio (base64) ngay trong JSON, không có link phải tải.
 */
export type SpeakInput = { text: string; voice: string; language: string; rate: number };
export type SpeakResult = { audio: Buffer; contentType: string; model: string; characters: number; costUsd: number };

/** moov-app nhận tối đa 5 MiB (BE 12/12 mục 8.1). */
export const AUDIO_MAX_BYTES = 5 * 1024 * 1024;
const ENDPOINT = "https://texttospeech.googleapis.com/v1/text:synthesize";
const MODEL = "chirp3-hd";
// Giá Chirp 3 HD: 30 USD / 1 triệu ký tự sau 1 triệu ký tự miễn phí mỗi tháng (tính chung cả tài khoản thanh toán với GuidePass).
const USD_PER_CHAR = 30 / 1e6;
/** Mã ngôn ngữ Google của từng ngôn ngữ moov-app (`stage_ai.languages`). */
export const GOOGLE_LANGS: Record<string, string> = { vi: "vi-VN", en: "en-US", ja: "ja-JP", ko: "ko-KR", zh: "cmn-CN" };

// Chirp 3 HD từ chối câu quá dài ("sentences that are too long", câu tiếng Trung > ~65 chữ) và cắt im tiếng mọi câu đọc quá 30 giây
// (GuidePass đo trên prod 15/12/2026, tốc độ 0.95) → câu dài hơn trần byte được ngắt ở dấu phẩy thành nhiều câu ngắn, vẫn một lượt gọi.
// Đọc chậm thì câu kéo dài hơn → trần nhân theo tốc độ (review 16/12: câu 400 byte đọc tốc độ 0.5 quá 30 giây).
const SENTENCE_BYTES: Record<string, number> = { zh: 150, ja: 270, ko: 360 };
const DEFAULT_SENTENCE_BYTES = 400;
const SENTENCE = /.+?(?:[.!?]+(?=\s|$)|[。！？]+|$)\s*/gu;
// "1,000" và "7:30" không phải chỗ ngắt vế; dấu Latin liền chữ ("你好!小猫", gõ bằng bàn phím Latin) vẫn là chỗ ngắt.
const CLAUSE = /.+?(?:[,;:]+(?=\s)\s*|[,;:!?]+(?=[^\s\d,;:!?])|[，、；：…]+|$)/gu;
const size = (s: string) => Buffer.byteLength(s);

/** Cắt cứng phần dài hơn `limit` byte, ưu tiên chỗ dấu cách. */
function cut(text: string, limit: number): string[] {
    const out: string[] = [];
    while (size(text) > limit) {
        let bytes = 0;
        let end = 0;
        for (const ch of text) {
            bytes += size(ch);
            if (bytes > limit) break;
            end += ch.length;
        }
        const space = text.lastIndexOf(" ", end - 1);
        if (space > 0) end = space + 1;
        out.push(text.slice(0, end));
        text = text.slice(end);
    }
    return text ? [...out, text] : out;
}

/** Nối các mảnh liền nhau thành chuỗi không quá `limit` byte. */
function pack(pieces: string[], limit: number): string[] {
    const out: string[] = [];
    let current = "";
    for (const piece of pieces) {
        if (current && size(current + piece) > limit) {
            out.push(current);
            current = "";
        }
        current += piece;
    }
    return current ? [...out, current] : out;
}

/** Câu dài hơn trần của ngôn ngữ → ngắt ở dấu phẩy (không có thì ở dấu cách) thành nhiều câu, mỗi câu kết bằng dấu chấm. */
export function fitSentences(text: string, language: string, rate = 1): string {
    const limit = Math.floor((SENTENCE_BYTES[language] ?? DEFAULT_SENTENCE_BYTES) * Math.min(1, rate));
    const cjk = language === "zh" || language === "ja";
    const close = (part: string) => {
        const p = part.trimEnd();
        if (/[.!?。！？]$/u.test(p)) return p + (cjk ? "" : " ");
        return p.replace(/[,;:，、；：…]+$/u, "") + (cjk ? "。" : ". ");
    };
    return (text.match(SENTENCE) ?? [])
        .map((sentence) => {
            if (size(sentence) <= limit) return sentence;
            const parts = pack((sentence.match(CLAUSE) ?? []).flatMap((clause) => cut(clause, limit)), limit);
            const last = parts.length - 1;
            return parts.map((part, i) => (i === last ? part : close(part))).join("");
        })
        .join("");
}

const isMp3 = (b: Buffer) => b.length > 3 && (b.toString("latin1", 0, 3) === "ID3" || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0));
const unavailable = (detail: string, status = 502) =>
    new AiActionError(status, { error: { code: "TTS_UNAVAILABLE", message: "Máy đọc tạm thời không phản hồi, thử lại sau." } }, detail);

// LLM_MODE=mock: một khung MP3 im lặng (MPEG-1 Layer III 128 kbps 44,1 kHz) để test không gọi mạng.
const MOCK_MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(413)]);

export async function speak(input: SpeakInput, signal?: AbortSignal): Promise<SpeakResult> {
    if (config.llmMode === "mock") {
        // "[tts-fail]" trong chữ → máy đọc từ chối (để test nhánh lỗi).
        if (input.text.includes("[tts-fail]")) throw new AiActionError(422, { error: { code: "TTS_FAILED", message: "Máy đọc không đọc được đoạn chữ này." } }, "tts mock failure");
        // "[tts-net]" → mạng lỗi giữa chừng.
        if (input.text.includes("[tts-net]")) return failed(new TypeError("fetch failed"));
        return { audio: MOCK_MP3, contentType: "audio/mpeg", model: "mock", characters: input.text.length, costUsd: 0 };
    }
    return speakLive(input, signal).catch(failed);
}

// Mạng lỗi, quá hạn (fetch ném TypeError/DOMException) → đúng dạng lỗi hợp đồng `{ error: { code, message } }`, moov-app thử lại sau (review 12/12).
function failed(error: unknown): never {
    if (error instanceof AiActionError) throw error;
    // runFree trả body AiActionError mà không ghi log → lỗi mạng tới Google phải tự ghi ở đây (review 13/12).
    logger.warn({ purpose: "tts", err: `${(error as Error).name}: ${(error as Error).message}` }, "tts unreachable");
    throw unavailable(`tts ${(error as Error).name}: ${(error as Error).message}`);
}

async function speakLive(input: SpeakInput, signal?: AbortSignal): Promise<SpeakResult> {
    if (!config.tts.apiKey) {
        logger.error({ purpose: "tts" }, "GOOGLE_TTS_API_KEY not set");
        throw unavailable("tts no api key", 503);
    }
    const languageCode = GOOGLE_LANGS[input.language]!;
    const voice = `${languageCode}-Chirp3-HD-${input.voice}`;
    const text = fitSentences(input.text, input.language, input.rate);
    const t0 = Date.now();
    // Key đi trong header, không nằm trong URL (URL hay bị ghi vào log).
    const res = await fetch(ENDPOINT, {
        method: "POST",
        headers: { "X-Goog-Api-Key": config.tts.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ input: { text }, voice: { languageCode, name: voice }, audioConfig: { audioEncoding: "MP3", speakingRate: input.rate } }),
        signal,
    });
    const body = (await res.json().catch(() => ({}))) as { audioContent?: string; error?: { status?: string; message?: string; details?: { reason?: string }[] } };
    if (!res.ok) {
        // Key sai/bị xoá/hết hạn: Google trả 400 (reason API_KEY_INVALID) chứ không phải 401 → lỗi cấu hình server, không phải lỗi chữ (review 16/12).
        const badKey = body.error?.details?.some((d) => d.reason === "API_KEY_INVALID") || /api key/iu.test(body.error?.message ?? "");
        logger[badKey ? "error" : "warn"]({ purpose: "tts", status: res.status, code: body.error?.status, message: body.error?.message?.slice(0, 200), voice, chars: text.length }, "tts failed");
        // 400 = chữ/tham số không đọc được: thử lại cũng vô ích. 401/403 = key sai, API chưa bật, hết hạn mức/thanh toán (lỗi cấu hình server).
        // Còn lại (429, 5xx) moov-app tự thử lại sau.
        if (res.status === 400 && !badKey) throw new AiActionError(422, { error: { code: "TTS_FAILED", message: "Máy đọc không đọc được đoạn chữ này." } }, `tts 400 ${body.error?.status}`);
        throw unavailable(`tts ${res.status} ${body.error?.status}`, res.status === 429 ? 503 : 502);
    }
    const audio = Buffer.from(body.audioContent ?? "", "base64");
    if (!isMp3(audio) || audio.length > AUDIO_MAX_BYTES) throw unavailable(`tts bad audio ${audio.length}B`);
    const costUsd = text.length * USD_PER_CHAR;
    // Không log chữ: chữ em gõ khi chạy dự án có thể là thông tin riêng.
    logger.info({ purpose: "tts", model: MODEL, voice, chars: text.length, cost: costUsd, bytes: audio.length, ms: Date.now() - t0 }, "tts");
    return { audio, contentType: "audio/mpeg", model: MODEL, characters: text.length, costUsd };
}

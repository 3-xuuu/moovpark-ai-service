import { config } from "../config.js";
import { logger } from "../logger.js";
import { AiActionError } from "../billing/charged.js";
import { sql } from "../db/client.js";

/**
 * Đọc to (TTS) qua Google Cloud Text-to-Speech, giọng Chirp 3 HD (user chốt 16/12/2026). Không phải chat nên không qua gateway.ts,
 * nhưng log chi phí cùng kiểu. Google trả byte audio (base64) ngay trong JSON, không có link phải tải.
 * Dự phòng Alibaba (BE 16/12 mục 1): Google chạm trần ký tự tháng, lỗi, hoặc server chưa có key → đọc bằng giọng Alibaba `longanlingxin_v3.1`.
 */
export type SpeakInput = { text: string; voice: string; language: string; rate: number };
/** `fallback`: đọc bằng Alibaba (không cache, lượt sau thử Google lại). */
export type SpeakResult = { audio: Buffer; contentType: string; model: string; characters: number; costUsd: number; fallback?: boolean };

/** moov-app nhận tối đa 5 MiB (BE 12/12 mục 8.1). */
export const AUDIO_MAX_BYTES = 5 * 1024 * 1024;
const ENDPOINT = "https://texttospeech.googleapis.com/v1/text:synthesize";
const MODEL = "chirp3-hd";
// Giá Chirp 3 HD: 30 USD / 1 triệu ký tự sau 1 triệu ký tự miễn phí mỗi tháng (tính chung cả tài khoản thanh toán với GuidePass).
const USD_PER_CHAR = 30 / 1e6;
/** Ngôn ngữ Chirp 3 HD chưa có (danh sách Google 22/12): đọc bằng giọng Wavenet của Google. */
export const WAVENET_LANGS: ReadonlySet<string> = new Set(["ms"]);
// shortcut: giọng dự phòng Alibaba (giọng Trung) chưa kiểm với ngôn ngữ thêm cho tra từ (th/id/ms/fr/es) → Google lỗi thì báo lỗi, app đọc bằng giọng máy; kiểm rồi thì thêm vào đây.
const ALIBABA_LANGS: ReadonlySet<string> = new Set(["vi", "en", "ja", "ko", "zh"]);
/** Mã ngôn ngữ Google của từng ngôn ngữ moov-app (`stage_ai.languages`) và tra từ. */
export const GOOGLE_LANGS: Record<string, string> = { vi: "vi-VN", en: "en-US", ja: "ja-JP", ko: "ko-KR", zh: "cmn-CN", th: "th-TH", id: "id-ID", ms: "ms-MY", fr: "fr-FR", es: "es-ES" };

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
function cut(text: string, limit: number, language = "en"): string[] {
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
        // Tiếng Thái không có dấu cách giữa các từ: ngắt ở ranh giới từ (không cắt giữa từ hay tách dấu khỏi chữ).
        else end = wordBoundary(text, end, language) || end;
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
            const parts = pack((sentence.match(CLAUSE) ?? []).flatMap((clause) => cut(clause, limit, language)), limit);
            const last = parts.length - 1;
            return parts.map((part, i) => (i === last ? part : close(part))).join("");
        })
        .join("");
}

const isMp3 = (b: Buffer) => b.length > 3 && (b.toString("latin1", 0, 3) === "ID3" || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0));
const unavailable = (detail: string, status = 502) =>
    new AiActionError(status, { error: { code: "TTS_UNAVAILABLE", message: "Máy đọc tạm thời không phản hồi, thử lại sau." } }, detail);

// Kỳ tính tiền của Google theo giờ Thái Bình Dương: đếm theo tháng đó để trần khớp hoá đơn.
const monthKey = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit" }).format(new Date());
let capLogged = "";
// DB treo (postgres.js chờ kết nối 30 giây > hạn 25 giây) thì thôi Google, đọc bằng Alibaba (review 16/12).
const RESERVE_TIMEOUT_MS = 1500;

/**
 * Giữ chỗ `chars` ký tự trong trần tháng (một câu lệnh, nhiều yêu cầu cùng lúc cũng không vượt trần). Trả tháng đã giữ để trả lại đúng tháng,
 * `null` = không dùng Google (chạm trần, DB lỗi hoặc treo). Câu lệnh treo mà ghi muộn thì chỉ đếm thừa, không vượt trần.
 */
async function reserve(chars: number): Promise<string | null> {
    const cap = config.tts.monthlyChars;
    const month = monthKey();
    if (chars > cap) return null;
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((resolve) => (timer = setTimeout(resolve, RESERVE_TIMEOUT_MS, "timeout")));
    try {
        const rows = await Promise.race([
            sql`
                INSERT INTO tts_google_monthly (month, chars) VALUES (${month}, ${chars})
                ON CONFLICT (month) DO UPDATE SET chars = tts_google_monthly.chars + EXCLUDED.chars
                WHERE tts_google_monthly.chars + EXCLUDED.chars <= ${cap}
                RETURNING chars`,
            timeout,
        ]);
        if (rows === "timeout") throw new Error(`no answer in ${RESERVE_TIMEOUT_MS}ms`);
        if (rows.length) return month;
        if (capLogged !== month) logger.warn({ purpose: "tts", month, cap }, "google tts monthly cap reached, using alibaba");
        capLogged = month;
        return null;
    } catch (error) {
        logger.error({ purpose: "tts", err: String(error) }, "tts usage db failed, using alibaba");
        return null;
    } finally {
        clearTimeout(timer);
    }
}

/** Google trả mã lỗi HTTP thì không tính tiền: trả lại chỗ đã giữ, đúng tháng đã giữ. */
async function release(month: string, chars: number): Promise<void> {
    await sql`UPDATE tts_google_monthly SET chars = GREATEST(chars - ${chars}, 0) WHERE month = ${month}`.catch((error) =>
        logger.warn({ purpose: "tts", err: String(error) }, "tts usage refund failed"),
    );
}

// LLM_MODE=mock: một khung MP3 im lặng (MPEG-1 Layer III 128 kbps 44,1 kHz) để test không gọi mạng.
const MOCK_MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(413)]);

/** `fallback: false`: chỉ đọc bằng Google (bài nghe nhiều giọng: Alibaba chỉ có một giọng, khác định dạng mp3), Google không đọc được thì báo lỗi. */
export async function speak(input: SpeakInput, signal?: AbortSignal, options: { fallback?: boolean } = {}): Promise<SpeakResult> {
    if (config.llmMode === "mock") {
        // "[tts-fail]" trong chữ → máy đọc từ chối (để test nhánh lỗi).
        if (input.text.includes("[tts-fail]")) throw new AiActionError(422, { error: { code: "TTS_FAILED", message: "Máy đọc không đọc được đoạn chữ này." } }, "tts mock failure");
        // "[tts-net]" → mạng lỗi giữa chừng.
        if (input.text.includes("[tts-net]")) return failed(new TypeError("fetch failed"));
        return { audio: MOCK_MP3, contentType: "audio/mpeg", model: "mock", characters: input.text.length, costUsd: 0 };
    }
    return speakLive(input, signal, options.fallback !== false).catch(failed);
}

// Mạng lỗi, quá hạn (fetch ném TypeError/DOMException) → đúng dạng lỗi hợp đồng `{ error: { code, message } }`, moov-app thử lại sau (review 12/12).
function failed(error: unknown): never {
    if (error instanceof AiActionError) throw error;
    // runFree trả body AiActionError mà không ghi log → lỗi mạng tới Google phải tự ghi ở đây (review 13/12).
    logger.warn({ purpose: "tts", err: `${(error as Error).name}: ${(error as Error).message}` }, "tts unreachable");
    throw unavailable(`tts ${(error as Error).name}: ${(error as Error).message}`);
}

async function speakLive(input: SpeakInput, signal: AbortSignal | undefined, fallback: boolean): Promise<SpeakResult> {
    const text = fitSentences(input.text, input.language, input.rate);
    if (!config.tts.apiKey) logger.error({ purpose: "tts" }, "GOOGLE_TTS_API_KEY not set, using alibaba");
    else {
        const month = await reserve(text.length);
        if (month) {
            try {
                return await speakGoogle(input, text, signal);
            } catch (error) {
                // Chỉ trả lại khi Google trả mã lỗi HTTP. Hết hạn, đứt mạng sau khi gửi, file hỏng: Google có thể đã tính tiền → giữ nguyên (đếm thừa an toàn hơn vượt trần).
                if (rejected.has(error as object)) await release(month, text.length);
                // Hết hạn chờ (moov-app đã bỏ) hay chỉ đọc Google thì thôi, không gọi tiếp Alibaba.
                if (signal?.aborted || !fallback) throw error;
                logger.warn({ purpose: "tts", err: (error as Error).message }, "google tts failed, using alibaba");
            }
        }
    }
    // Chưa có key, chạm trần tháng, DB lỗi: chỉ đọc Google thì 503, moov-app thử lại sau.
    if (!fallback) throw unavailable("tts google unavailable, fallback disabled", 503);
    if (!ALIBABA_LANGS.has(input.language)) throw unavailable(`tts google failed, no fallback for ${input.language}`);
    return speakAlibaba(input, signal);
}

/** Ranh giới từ cuối cùng trước vị trí `end` (0 nếu không có). */
function wordBoundary(text: string, end: number, language: string): number {
    let best = 0;
    for (const { index } of new Intl.Segmenter(language, { granularity: "word" }).segment(text)) {
        if (index > end) break;
        if (index > 0) best = index;
    }
    return best;
}

/** Lỗi do Google trả mã HTTP lỗi (Google không tính tiền lượt đó). */
const rejected = new WeakSet<object>();

async function speakGoogle(input: SpeakInput, text: string, signal?: AbortSignal): Promise<SpeakResult> {
    const languageCode = GOOGLE_LANGS[input.language]!;
    // Tiếng Mã Lai: giọng Wavenet ("ms-MY-Wavenet-A"); giá Wavenet rẻ hơn Chirp nhưng vẫn tính theo giá Chirp (trần tháng chung, ước dư).
    const voice = WAVENET_LANGS.has(input.language) ? `${languageCode}-${input.voice}` : `${languageCode}-Chirp3-HD-${input.voice}`;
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
        const error = res.status === 400 && !badKey
            ? new AiActionError(422, { error: { code: "TTS_FAILED", message: "Máy đọc không đọc được đoạn chữ này." } }, `tts 400 ${body.error?.status}`)
            : unavailable(`tts ${res.status} ${body.error?.status}`, res.status === 429 ? 503 : 502);
        rejected.add(error);
        throw error;
    }
    const audio = Buffer.from(body.audioContent ?? "", "base64");
    if (!isMp3(audio) || audio.length > AUDIO_MAX_BYTES) throw unavailable(`tts bad audio ${audio.length}B`);
    const costUsd = text.length * USD_PER_CHAR;
    // Không log chữ: chữ em gõ khi chạy dự án có thể là thông tin riêng.
    logger.info({ purpose: "tts", model: MODEL, voice, chars: text.length, cost: costUsd, bytes: audio.length, ms: Date.now() - t0 }, "tts");
    return { audio, contentType: "audio/mpeg", model: MODEL, characters: text.length, costUsd };
}

// Dự phòng Alibaba: model và giọng cũ (cùng key DashScope với LLM). Giá theo token, chỉ để log chi phí.
const ALIBABA_URL = "https://dashscope-intl.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer";
const ALIBABA_MODEL = "qwen-audio-3.1-tts-flash";
const ALIBABA_VOICE = "longanlingxin_v3.1";
const ALIBABA_USD_PER_M = { in: 0.23, out: 1.87 };
// Chỉ gợi ý ngôn ngữ khi khác zh/en (tài liệu DashScope: không cần cho hai thứ tiếng này).
const HINTED = new Set(["vi", "ja", "ko"]);

const downloadFailed = (why: string) => new AiActionError(502, { error: { code: "TTS_UNAVAILABLE", message: "Không tải được file đọc to." } }, `tts download ${why}`);
/**
 * Tải file DashScope trả về: chỉ từ kho file Alibaba (*.aliyuncs.com, tài liệu trả link http:// nên đổi sang https cùng tên miền), không theo
 * chuyển hướng, đọc dần và dừng khi vượt 5 MiB (review 12/12: link lạ = SSRF, file lớn đọc hết vào RAM).
 */
export async function download(link: string, signal?: AbortSignal): Promise<Buffer> {
    let url: URL;
    try {
        url = new URL(link);
    } catch {
        throw downloadFailed("bad url");
    }
    if (!/^https?:$/.test(url.protocol) || !url.hostname.toLowerCase().endsWith(".aliyuncs.com")) throw downloadFailed(`host ${url.hostname}`);
    url.protocol = "https:";
    const file = await fetch(url, { signal, redirect: "error" });
    if (!file.ok || !file.body) throw downloadFailed(String(file.status));
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of file.body) {
        size += chunk.length;
        if (size > AUDIO_MAX_BYTES) throw downloadFailed(`over ${AUDIO_MAX_BYTES}B`);
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

async function speakAlibaba(input: SpeakInput, signal?: AbortSignal): Promise<SpeakResult> {
    const t0 = Date.now();
    const res = await fetch(ALIBABA_URL, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.llm.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
            model: ALIBABA_MODEL,
            input: { text: input.text, voice: ALIBABA_VOICE, format: "mp3", sample_rate: 22050, rate: input.rate, ...(HINTED.has(input.language) ? { language_hints: [input.language] } : {}) },
        }),
        signal,
    });
    const body = (await res.json().catch(() => ({}))) as {
        code?: string;
        message?: string;
        output?: { audio?: { url?: string; data?: string } };
        usage?: { input_tokens?: number; output_tokens?: number; characters?: number };
    };
    if (!res.ok) {
        logger.warn({ purpose: "tts", model: ALIBABA_MODEL, status: res.status, code: body.code, message: body.message?.slice(0, 200), chars: input.text.length }, "tts failed");
        // 400 vì chữ/tham số thì thử lại cũng vô ích. 400 khác (vd Arrearage = tài khoản nợ tiền) là lỗi server; còn lại (429, 5xx) moov-app tự thử lại sau.
        if (res.status === 400 && (body.code === "InvalidParameter" || body.code === "DataInspectionFailed")) throw new AiActionError(422, { error: { code: "TTS_FAILED", message: "Máy đọc không đọc được đoạn chữ này." } }, `tts 400 ${body.code}`);
        throw unavailable(`tts ${res.status} ${body.code}`, res.status === 429 ? 503 : 502);
    }
    const audioInfo = body.output?.audio;
    let audio: Buffer;
    if (audioInfo?.data) audio = Buffer.from(audioInfo.data, "base64");
    else if (audioInfo?.url) audio = await download(audioInfo.url, signal);
    else throw unavailable("tts no audio");
    if (!isMp3(audio) || audio.length > AUDIO_MAX_BYTES) throw unavailable(`tts bad audio ${audio.length}B`);
    const costUsd = ((body.usage?.input_tokens ?? 0) * ALIBABA_USD_PER_M.in + (body.usage?.output_tokens ?? 0) * ALIBABA_USD_PER_M.out) / 1e6;
    const characters = body.usage?.characters ?? input.text.length;
    logger.info({ purpose: "tts", model: ALIBABA_MODEL, voice: ALIBABA_VOICE, language: input.language, chars: characters, cost: costUsd, bytes: audio.length, ms: Date.now() - t0 }, "tts");
    return { audio, contentType: "audio/mpeg", model: ALIBABA_MODEL, characters, costUsd, fallback: true };
}

import { config } from "../config.js";
import { logger } from "../logger.js";
import { AiActionError } from "../billing/charged.js";

/**
 * Đọc to (TTS) qua DashScope SpeechSynthesizer (qwen-audio-3.1-tts-flash). Không phải chat nên không qua gateway.ts, nhưng log
 * usage/chi phí cùng kiểu dòng "llm" của gateway. API trả link file (hết hạn sau 24 giờ) → tải về ngay, trả byte cho moov-app.
 */
export type SpeakInput = { text: string; voice: string; language: string; rate: number };
export type SpeakResult = { audio: Buffer; contentType: string; model: string; usage: { inputTokens: number; outputTokens: number; characters: number }; costUsd: number };

/** moov-app nhận tối đa 5 MiB (BE 12/12 mục 8.1). */
export const AUDIO_MAX_BYTES = 5 * 1024 * 1024;
// Chỉ gợi ý ngôn ngữ khi khác zh/en (tài liệu DashScope: không cần cho hai thứ tiếng này).
const HINTED = new Set(["vi", "ja", "ko"]);

const isMp3 = (b: Buffer) => b.length > 3 && (b.toString("latin1", 0, 3) === "ID3" || (b[0] === 0xff && (b[1]! & 0xe0) === 0xe0));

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

// LLM_MODE=mock: một khung MP3 im lặng (MPEG-1 Layer III 128 kbps 44,1 kHz) để test không gọi mạng.
const MOCK_MP3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(413)]);

export async function speak(input: SpeakInput, signal?: AbortSignal): Promise<SpeakResult> {
    if (config.llmMode === "mock") {
        // "[tts-fail]" trong chữ → DashScope từ chối (để test nhánh lỗi).
        if (input.text.includes("[tts-fail]")) throw new AiActionError(422, { error: { code: "TTS_FAILED", message: "Máy đọc không đọc được đoạn chữ này." } }, "tts mock failure");
        // "[tts-net]" → mạng lỗi giữa chừng.
        if (input.text.includes("[tts-net]")) return failed(new TypeError("fetch failed"));
        return { audio: MOCK_MP3, contentType: "audio/mpeg", model: "mock", usage: { inputTokens: 0, outputTokens: 0, characters: input.text.length }, costUsd: 0 };
    }
    return speakLive(input, signal).catch(failed);
}

// Mạng lỗi, quá hạn, link file chuyển hướng (fetch ném TypeError/DOMException) → đúng dạng lỗi hợp đồng `{ error: { code, message } }`, moov-app thử lại sau (review 12/12).
function failed(error: unknown): never {
    if (error instanceof AiActionError) throw error;
    // runFree trả body AiActionError mà không ghi log → lỗi mạng tới DashScope phải tự ghi ở đây (review 13/12).
    logger.warn({ purpose: "tts", err: `${(error as Error).name}: ${(error as Error).message}` }, "tts unreachable");
    throw new AiActionError(502, { error: { code: "TTS_UNAVAILABLE", message: "Máy đọc tạm thời không phản hồi, thử lại sau." } }, `tts ${(error as Error).name}: ${(error as Error).message}`);
}

async function speakLive(input: SpeakInput, signal?: AbortSignal): Promise<SpeakResult> {
    const model = config.tts.model;
    const t0 = Date.now();
    const res = await fetch(`${config.tts.baseUrl}/services/audio/tts/SpeechSynthesizer`, {
        method: "POST",
        headers: { Authorization: `Bearer ${config.llm.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
            model,
            input: { text: input.text, voice: input.voice, format: "mp3", sample_rate: 22050, rate: input.rate, ...(HINTED.has(input.language) ? { language_hints: [input.language] } : {}) },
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
        logger.warn({ purpose: "tts", status: res.status, code: body.code, message: body.message?.slice(0, 200), chars: input.text.length }, "tts failed");
        // 400 của DashScope = chữ/tham số không đọc được: thử lại cũng vô ích. Còn lại (429, 5xx) moov-app tự thử lại sau.
        if (res.status === 400) throw new AiActionError(422, { error: { code: "TTS_FAILED", message: "Máy đọc không đọc được đoạn chữ này." } }, `tts 400 ${body.code}`);
        throw new AiActionError(res.status === 429 ? 503 : 502, { error: { code: "TTS_UNAVAILABLE", message: "Máy đọc tạm thời không phản hồi, thử lại sau." } }, `tts ${res.status} ${body.code}`);
    }
    const audioInfo = body.output?.audio;
    let audio: Buffer;
    if (audioInfo?.data) audio = Buffer.from(audioInfo.data, "base64");
    else if (audioInfo?.url) audio = await download(audioInfo.url, signal);
    else throw new AiActionError(502, { error: { code: "TTS_UNAVAILABLE", message: "Máy đọc không trả file." } }, "tts no audio");
    if (!isMp3(audio) || audio.length > AUDIO_MAX_BYTES) {
        throw new AiActionError(502, { error: { code: "TTS_UNAVAILABLE", message: "File đọc to không hợp lệ." } }, `tts bad audio ${audio.length}B`);
    }
    const usage = { inputTokens: body.usage?.input_tokens ?? 0, outputTokens: body.usage?.output_tokens ?? 0, characters: body.usage?.characters ?? input.text.length };
    const costUsd = (usage.inputTokens * config.tts.inPerM + usage.outputTokens * config.tts.outPerM) / 1e6;
    // Không log chữ: chữ em gõ khi chạy dự án có thể là thông tin riêng.
    logger.info({ purpose: "tts", model, voice: input.voice, language: input.language, chars: input.text.length, in: usage.inputTokens, out: usage.outputTokens, cost: costUsd, bytes: audio.length, ms: Date.now() - t0 }, "tts");
    return { audio, contentType: "audio/mpeg", model, usage, costUsd };
}

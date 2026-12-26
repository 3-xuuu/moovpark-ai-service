import { stripEmoji } from "./activity-generate.js";
import { Type, type Static } from "@sinclair/typebox";
import { AUDIO_MAX_BYTES, speak, WAVENET_LANGS, type SpeakResult } from "../llm/tts.js";
import { joinMp3 } from "../llm/mp3.js";
import { AiActionError } from "../billing/charged.js";

/** Bài nghe (BE issue #14): tổng chữ mọi dòng (sau khi bỏ emoji), ~1,5–2 phút đọc. Google nhận tối đa 5000 byte một lượt: 1500 chữ có dấu ≤ 4500 byte. */
export const LINES_MAX_CHARS = 1500;

/**
 * POST /api/moov-app/tts — đọc to (BE 12/12 mục 8.1): hướng dẫn/câu hỏi khoá Scratch Jr (moov-app dựng một lần lúc xuất bản rồi
 * lưu) và extension `text2speech` của Sân khấu Khối (từng câu ngắn lúc em chạy dự án). moov-app chỉ gửi chữ thuần và mã ngôn ngữ.
 */
const Voice = Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()]));
export const TtsRequest = Type.Object(
    {
        // Gửi `text` (một đoạn, một giọng) hoặc `lines` (bài nghe: nhiều dòng, mỗi dòng một giọng, trả một file mp3).
        text: Type.Optional(Type.String({ minLength: 1, maxLength: 1000 })),
        // Dòng nhận đúng khuôn `content.script` của bài LISTENING (id, speaker bỏ qua) để moov-app gửi thẳng. Một dòng được dài bằng cả lời băng: giáo viên viết độc thoại trong một ô.
        lines: Type.Optional(Type.Array(Type.Object({ text: Type.String({ minLength: 1, maxLength: LINES_MAX_CHARS }), voice: Voice, id: Type.Optional(Type.String({ maxLength: 40 })), speaker: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])) }, { additionalProperties: false }), { minItems: 1, maxItems: 20 })),
        // Im lặng giữa hai dòng (chỉ dùng với `lines`).
        pause_ms: Type.Optional(Type.Integer({ minimum: 0, maximum: 3000 })),
        language: Type.String({ minLength: 1, maxLength: 16 }),
        voice: Voice,
        speed: Type.Optional(Type.Union([Type.Number({ minimum: 0.5, maximum: 1.5 }), Type.Null()])),
    },
    { additionalProperties: false },
);
export type TtsRequestT = Static<typeof TtsRequest>;

/** Theo setting `stage_ai.languages` của moov-app + đủ 10 ngôn ngữ đích của tra từ (nút Nghe trong popup, 22/12). */
export const TTS_LANGS = ["vi", "en", "ja", "ko", "zh", "th", "id", "ms", "fr", "es"] as const;
/** 30 giọng Chirp 3 HD của Google, giọng nào cũng đọc được mọi ngôn ngữ trên trừ tiếng Mã Lai (Chirp 3 HD chưa có ms-MY, dùng Wavenet). */
export const TTS_VOICES = [
    "Achernar", "Achird", "Algenib", "Algieba", "Alnilam", "Aoede", "Autonoe", "Callirrhoe", "Charon", "Despina",
    "Enceladus", "Erinome", "Fenrir", "Gacrux", "Iapetus", "Kore", "Laomedeia", "Leda", "Orus", "Pulcherrima",
    "Puck", "Rasalgethi", "Sadachbia", "Sadaltager", "Schedar", "Sulafat", "Umbriel", "Vindemiatrix", "Zephyr", "Zubenelgenubi",
];
/** Giọng nam/nữ theo ngôn ngữ (BE 16/12: vi Sadaltager/Sulafat, en Iapetus/Aoede; ja/ko/zh theo giọng sếp chọn cho GuidePass). Mặc định = nữ. */
export const GENDER_VOICES: Record<string, { male: string; female: string }> = {
    vi: { male: "Sadaltager", female: "Sulafat" },
    en: { male: "Iapetus", female: "Aoede" },
    ja: { male: "Alnilam", female: "Kore" },
    ko: { male: "Charon", female: "Sulafat" },
    zh: { male: "Sadaltager", female: "Erinome" },
    th: { male: "Iapetus", female: "Aoede" },
    id: { male: "Iapetus", female: "Aoede" },
    fr: { male: "Iapetus", female: "Aoede" },
    es: { male: "Iapetus", female: "Aoede" },
    ms: { male: "Wavenet-B", female: "Wavenet-A" },
};

// Tên giọng Alibaba trước 16/12/2026: moov-app lỡ lưu theo khoá thì đọc bằng giọng mặc định thay vì 400 (review 16/12).
const OLD_VOICES = new Set(["qwen-audio-3.1-tts-flash-may_vi", "longanhuan_v3.1", "longanlingxin_v3.1", "longanfengyue_v3.1", "xunanchuan_v3.1"]);
// Trẻ nhỏ nghe chậm hơn một chút; moov-app gửi 0.9.
const DEFAULT_SPEED = 0.9;

export type PreparedTts = { text: string; language: string; voice: string; rate: number };

/** Lỗi đầu vào theo hợp đồng (400). "vi-VN" tính là "vi". */
export function prepareTts(input: Omit<TtsRequestT, "text" | "lines"> & { text: string }): PreparedTts | { error: { code: string; message: string } } {
    // Emoji trang trí và icon đếm ("🍎🍎🍎") không đọc thành lời: bỏ trước khi đọc.
    const text = stripEmoji(input.text).replace(/\s+/gu, " ").trim();
    if (!text) return { error: { code: "INVALID_REQUEST", message: "text không được để trống." } };
    const language = input.language.toLowerCase().split(/[-_]/u)[0]!;
    if (!(TTS_LANGS as readonly string[]).includes(language)) return { error: { code: "LANGUAGE_NOT_SUPPORTED", message: `Chưa đọc được ngôn ngữ "${input.language}" (có: ${TTS_LANGS.join(", ")}).` } };
    let asked = (OLD_VOICES.has(input.voice?.trim() ?? "") ? "" : input.voice?.trim() ?? "").toLowerCase();
    // Chirp 3 HD chưa có tiếng Mã Lai: chỉ chọn nam/nữ, tên giọng Chirp gửi tới thì dùng giọng nữ.
    if (WAVENET_LANGS.has(language)) {
        // Tên đầy đủ "ms-MY-Wavenet-B" cũng nhận (moov-app lưu tên đầy đủ); A, C nữ, B, D nam.
        const named = /^ms-my-wavenet-([a-d])$/u.exec(asked)?.[1];
        const voice = named ? `Wavenet-${named.toUpperCase()}` : GENDER_VOICES[language]![asked === "male" ? "male" : "female"];
        return { text, language, voice, rate: input.speed ?? DEFAULT_SPEED };
    }
    // Tên đầy đủ của Google mà moov-app lưu ("vi-VN-Chirp3-HD-Despina", BE 22/12 lần 5 mục 3): vùng phải khớp ngôn ngữ đọc.
    const full = /^([a-z]{2,3})-[a-z]{2,4}-chirp3-hd-([a-z]+)$/u.exec(asked);
    // Google ghi tiếng Trung phổ thông là "cmn-CN-…".
    if (full && (full[1] === "cmn" ? "zh" : full[1]) !== language) return { error: { code: "VOICE_NOT_FOUND", message: `Giọng "${input.voice}" là giọng tiếng "${full[1]}", không đọc ngôn ngữ "${input.language}".` } };
    // Tên đầy đủ chỉ mang tên giọng thật ("…-Chirp3-HD-male" không phải giọng Google).
    if (full) asked = TTS_VOICES.some((v) => v.toLowerCase() === full[2]) ? full[2]! : input.voice!;
    // "male"/"female" → giọng nam/nữ của ngôn ngữ; tên giọng không phân biệt hoa thường ("aoede" = "Aoede").
    const voice = !asked ? GENDER_VOICES[language]!.female
        : asked === "male" || asked === "female" ? GENDER_VOICES[language]![asked]
        : TTS_VOICES.find((v) => v.toLowerCase() === asked);
    if (!voice) return { error: { code: "VOICE_NOT_FOUND", message: `Không có giọng "${input.voice}" (có: male, female, ${TTS_VOICES.join(", ")}).` } };
    return { text, language, voice, rate: input.speed ?? DEFAULT_SPEED };
}

// Cùng câu đọc lại nhiều lần (em chạy lại dự án, nhiều em cùng khoá) → cache theo (chữ, ngôn ngữ, giọng, tốc độ).
// shortcut: cache trong RAM, giới hạn theo tổng byte, mất khi restart và không chia sẻ giữa nhiều instance; chạy nhiều instance thì chuyển sang object storage.
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const cache = new Map<string, SpeakResult>();
const pending = new Map<string, Promise<SpeakResult>>();
let cacheBytes = 0;
const keyOf = (p: PreparedTts) => JSON.stringify([p.voice, p.rate, p.language, p.text]);

export async function synthesize(p: PreparedTts, signal?: AbortSignal, options: { fallback?: boolean } = {}): Promise<SpeakResult & { cached: boolean }> {
    const key = keyOf(p);
    // Lượt chung tách theo chế độ: lượt chỉ-Google lỗi không được kéo yêu cầu `text` (có dự phòng) lỗi theo, và ngược lại.
    const pendingKey = options.fallback === false ? `${key}|google` : key;
    const hit = cache.get(key);
    if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return { ...hit, cached: true };
    }
    // Nhiều em cùng bấm đọc một câu lúc chưa có cache: chờ chung một lượt gọi máy đọc (review 12/12: gọi hai lần thì trả tiền hai lần và
    // cộng byte hai lần cho một mục cache). shortcut: lượt chung dùng signal của yêu cầu đầu, yêu cầu đó bị huỷ thì các em chờ cùng nhận lỗi và bấm lại.
    let job = pending.get(pendingKey);
    if (!job) {
        job = speak(p, signal, options).then((result) => {
            // Bản dự phòng Alibaba không cache: lượt sau thử lại Google.
            if (result.fallback) return result;
            // Lượt `text` và lượt `lines` cùng dòng chạy song song (khác lượt chung) thì mục cache bị ghi hai lần: trừ byte bản cũ.
            const old = cache.get(key);
            if (old) cacheBytes -= old.audio.length;
            cache.set(key, result);
            cacheBytes += result.audio.length;
            for (const [k, v] of cache) {
                if (cacheBytes <= CACHE_MAX_BYTES) break;
                cache.delete(k);
                cacheBytes -= v.audio.length;
            }
            return result;
        }).finally(() => pending.delete(pendingKey));
        pending.set(pendingKey, job);
    }
    return { ...(await job), cached: false };
}

const DEFAULT_PAUSE_MS = 700;
export type PreparedLines = { lines: PreparedTts[]; pauseMs: number };

/** Mỗi dòng kiểm như một yêu cầu `text` (giọng dòng → giọng chung → giọng nữ mặc định); lỗi nêu số thứ tự dòng. */
export function prepareLines(input: TtsRequestT & { lines: NonNullable<TtsRequestT["lines"]> }): PreparedLines | { error: { code: string; message: string } } {
    const lines: PreparedTts[] = [];
    for (const [i, line] of input.lines.entries()) {
        const p = prepareTts({ text: line.text, language: input.language, voice: line.voice ?? input.voice, speed: input.speed });
        if ("error" in p) return { error: { code: p.error.code, message: `lines[${i}]: ${p.error.message}` } };
        lines.push(p);
    }
    const chars = lines.reduce((n, l) => n + l.text.length, 0);
    if (chars > LINES_MAX_CHARS) return { error: { code: "INVALID_REQUEST", message: `Các dòng dài ${chars} ký tự, tối đa ${LINES_MAX_CHARS}.` } };
    return { lines, pauseMs: input.pause_ms ?? DEFAULT_PAUSE_MS };
}

/**
 * Đọc từng dòng (cache theo dòng như `text`: lưu lại bài sửa một dòng thì chỉ đọc lại dòng đó) rồi ghép một file.
 * Chỉ đọc bằng Google, không dự phòng Alibaba: Alibaba chỉ có một giọng (hai người nói thành một giọng) và khác định dạng mp3, đọc dự phòng rồi bỏ
 * thì tốn tiền vô ích. Google lỗi → 502/503 `TTS_UNAVAILABLE` (moov-app thử lại sau), Google từ chối chữ → 422; các dòng đã đọc nằm trong cache.
 */
export async function synthesizeLines(p: PreparedLines, signal?: AbortSignal): Promise<SpeakResult & { cached: boolean }> {
    const results: (SpeakResult & { cached: boolean })[] = [];
    // Từng nhóm 4 dòng: 20 lượt cùng lúc thì câu giữ chỗ trần tháng trong DB dễ quá 1,5 giây → dòng đó đọc bằng Alibaba, cả bài 503.
    for (let i = 0; i < p.lines.length; i += 4) {
        // Quá hạn giữa chừng: không gọi nhóm sau (mỗi lượt giữ chỗ ký tự trong trần tháng). Lỗi đúng khuôn hợp đồng, không ném DOMException thô.
        if (signal?.aborted) throw new AiActionError(502, { error: { code: "TTS_UNAVAILABLE", message: "Máy đọc tạm thời không phản hồi, thử lại sau." } }, "tts lines aborted");
        results.push(...(await Promise.all(p.lines.slice(i, i + 4).map((line) => synthesize(line, signal, { fallback: false })))));
    }
    // Phòng hờ: `fallback: false` không bao giờ trả bản Alibaba (lượt chung tách khoá, cache không giữ bản dự phòng); đổi luật đó thì không ghép lẫn giọng.
    if (results.some((r) => r.fallback)) throw new AiActionError(503, { error: { code: "TTS_UNAVAILABLE", message: "Máy đọc tạm thời không phản hồi, thử lại sau." } }, "tts lines: a line came from the fallback voice");
    let audio: Buffer;
    try {
        audio = joinMp3(results.map((r) => r.audio), p.pauseMs);
    } catch (error) {
        throw new AiActionError(503, { error: { code: "TTS_UNAVAILABLE", message: "Máy đọc tạm thời không phản hồi, thử lại sau." } }, `tts lines: ${(error as Error).message}`);
    }
    if (audio.length > AUDIO_MAX_BYTES) throw new AiActionError(502, { error: { code: "TTS_UNAVAILABLE", message: "File đọc to quá lớn." } }, `tts lines ${audio.length}B`);
    return {
        audio,
        contentType: "audio/mpeg",
        model: [...new Set(results.map((r) => r.model))].join(","),
        characters: results.reduce((n, r) => n + r.characters, 0),
        costUsd: results.reduce((n, r) => n + r.costUsd, 0),
        cached: results.every((r) => r.cached),
    };
}

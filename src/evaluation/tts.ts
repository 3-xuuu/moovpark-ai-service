import { stripEmoji } from "./activity-generate.js";
import { Type, type Static } from "@sinclair/typebox";
import { speak, WAVENET_LANGS, type SpeakResult } from "../llm/tts.js";

/**
 * POST /api/moov-app/tts — đọc to (BE 12/12 mục 8.1): hướng dẫn/câu hỏi khoá Scratch Jr (moov-app dựng một lần lúc xuất bản rồi
 * lưu) và extension `text2speech` của Sân khấu Khối (từng câu ngắn lúc em chạy dự án). moov-app chỉ gửi chữ thuần và mã ngôn ngữ.
 */
export const TtsRequest = Type.Object(
    {
        text: Type.String({ minLength: 1, maxLength: 1000 }),
        language: Type.String({ minLength: 1, maxLength: 16 }),
        voice: Type.Optional(Type.Union([Type.String({ maxLength: 100 }), Type.Null()])),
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
export function prepareTts(input: TtsRequestT): PreparedTts | { error: { code: string; message: string } } {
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

export async function synthesize(p: PreparedTts, signal?: AbortSignal): Promise<SpeakResult & { cached: boolean }> {
    const key = keyOf(p);
    const hit = cache.get(key);
    if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return { ...hit, cached: true };
    }
    // Nhiều em cùng bấm đọc một câu lúc chưa có cache: chờ chung một lượt gọi máy đọc (review 12/12: gọi hai lần thì trả tiền hai lần và
    // cộng byte hai lần cho một mục cache). shortcut: lượt chung dùng signal của yêu cầu đầu, yêu cầu đó bị huỷ thì các em chờ cùng nhận lỗi và bấm lại.
    let job = pending.get(key);
    if (!job) {
        job = speak(p, signal).then((result) => {
            // Bản dự phòng Alibaba không cache: lượt sau thử lại Google.
            if (result.fallback) return result;
            cache.set(key, result);
            cacheBytes += result.audio.length;
            for (const [k, v] of cache) {
                if (cacheBytes <= CACHE_MAX_BYTES) break;
                cache.delete(k);
                cacheBytes -= v.audio.length;
            }
            return result;
        }).finally(() => pending.delete(key));
        pending.set(key, job);
    }
    return { ...(await job), cached: false };
}

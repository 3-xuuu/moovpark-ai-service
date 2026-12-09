import { Type, type Static } from "@sinclair/typebox";
import { CONTENT_TRANSLATE_PROMPT } from "../prompt/builder.js";
import { AiActionError } from "../billing/charged.js";
import { translatePending, TranslationCache, type EngineOptions } from "../translation/engine.js";
import { TRANSLATION_INVALID } from "./translate.js";

/**
 * content-translate — dịch nội dung website/app của tenant moovOS (giới thiệu, sự kiện, FAQ, blog, bài học Academy...) sang 1 trong 8 ngôn ngữ.
 * BE gửi mỗi ô kèm `key` của nó (entity:id:field) và `format` (chữ thường hoặc HTML); server trả bản dịch theo đúng `key`, không bao giờ đổi `key`.
 * Miễn phí với tenant (không trừ credit); vẫn ghi usage/cost qua gateway. Dùng purpose `content-translate` (model MoovPark, không phải model Moov App).
 */

export const CONTENT_LANGS = ["en", "vi", "zh", "th", "id", "ms", "fr", "es"] as const;
export type ContentLang = (typeof CONTENT_LANGS)[number];
const LANGUAGE: Record<ContentLang, string> = {
    en: "English",
    vi: "Vietnamese",
    zh: "Simplified Chinese",
    th: "Thai",
    id: "Indonesian",
    ms: "Malay",
    fr: "French",
    es: "Spanish",
};

const Lang = Type.Union(CONTENT_LANGS.map((l) => Type.Literal(l)));

export const ContentTranslateRequest = Type.Object(
    {
        source_language: Lang,
        target_language: Lang,
        texts: Type.Array(
            Type.Object(
                {
                    key: Type.String({ minLength: 1, maxLength: 128 }),
                    text: Type.String({ minLength: 1, maxLength: 20_000 }),
                    // Mặc định "text". "html" = đoạn HTML (blog, bài học Academy): giữ nguyên thẻ, chỉ dịch chữ.
                    format: Type.Optional(Type.Union([Type.Literal("text"), Type.Literal("html")])),
                },
                { additionalProperties: false },
            ),
            { minItems: 1, maxItems: 100 },
        ),
    },
    { additionalProperties: false },
);
export type ContentTranslateRequestT = Static<typeof ContentTranslateRequest>;
type Format = "text" | "html";

/** Tổng chữ gửi trong một lượt: quá thì BE gửi nhầm (BE tự chia nhỏ trước khi gọi). */
export const CONTENT_TOTAL_MAX_CHARS = 60_000;

/** Lỗi đầu vào theo hợp đồng (400), null nếu hợp lệ. */
export function validateContentInput(input: ContentTranslateRequestT): { code: string; message: string } | null {
    if (input.source_language === input.target_language) return { code: "INVALID_REQUEST", message: "source_language và target_language phải khác nhau." };
    const keys = new Set<string>();
    let total = 0;
    for (const t of input.texts) {
        if (keys.has(t.key)) return { code: "INVALID_REQUEST", message: `key "${t.key}" bị lặp.` };
        keys.add(t.key);
        total += t.text.length;
        if (!t.text.trim()) return { code: "INVALID_REQUEST", message: `texts[${t.key}].text không được để trống.` };
    }
    if (total > CONTENT_TOTAL_MAX_CHARS) return { code: "INVALID_REQUEST", message: `Tổng chữ vượt ${CONTENT_TOTAL_MAX_CHARS} ký tự.` };
    return null;
}

// Một lượt gọi model: chừng này ô/ký tự để đầu ra (tiếng Thái, Trung tốn token) không chạm trần maxTokens. Ô dài hơn CHUNK_MAX được cắt trước.
const BATCH_ITEMS = 20;
const BATCH_CHARS = 6_000;
export const CHUNK_MAX = 4_000;
const CONCURRENCY = 3;
const MAX_TOKENS = 8_000;

// shortcut: cache trong RAM theo (nguồn, đích, format, mảnh chữ); mất khi restart, không chia sẻ giữa nhiều instance.
const cache = new TranslationCache(5_000);
const cacheKey = (src: string, tgt: string, format: Format, text: string) => `${src}\u0000${tgt}\u0000${format}\u0000${text}`;

const JOIN: Record<Format, string> = { text: "\n\n", html: "\n" };
// HTML chỉ cắt SAU thẻ đóng khối, nên nối lại bằng xuống dòng không đổi cách hiển thị.
const HTML_BLOCK_END = /(?<=<\/(?:p|li|h[1-6]|div|ul|ol|table|tr|blockquote|section|article|figure)>)/i;
const SENTENCE_END = /(?<=[.!?。！？])\s+/;

/** Gom các đơn vị liền nhau thành mảnh ≤ `limit` ký tự (một đơn vị dài hơn `limit` vẫn đứng riêng một mảnh). */
function pack(units: string[], joiner: string, limit: number): string[] {
    const out: string[] = [];
    let cur = "";
    for (const unit of units) {
        if (cur && cur.length + joiner.length + unit.length > limit) {
            out.push(cur);
            cur = "";
        }
        cur = cur ? cur + joiner + unit : unit;
    }
    if (cur) out.push(cur);
    return out;
}

/**
 * Cắt ô dài (> CHUNK_MAX) theo ranh giới khối để mỗi lượt dịch đủ ngắn và model không cắt cụt: chữ thường theo đoạn rồi câu, HTML theo thẻ đóng khối.
 * Một khối HTML đơn lẻ dài hơn mức này không cắt (cắt giữa thẻ làm hỏng HTML); nó đi một mình và bị bỏ vào `skipped` nếu model không dịch nổi.
 * Các mảnh nối lại bằng `JOIN[format]`.
 */
export function splitContent(text: string, format: Format): string[] {
    if (text.length <= CHUNK_MAX) return [text];
    if (format === "html") {
        // Đơn vị tách bằng lookbehind giữ nguyên ký tự của nó, nên gói bằng chuỗi rỗng để mảnh là lát cắt nguyên vẹn của HTML gốc.
        return pack(text.split(HTML_BLOCK_END).filter((u) => u.trim()), "", CHUNK_MAX);
    }
    const paragraphs = text.split(/\n{2,}/).filter((u) => u.trim());
    const units = paragraphs.flatMap((p) => (p.length > CHUNK_MAX ? pack(p.split(SENTENCE_END), " ", CHUNK_MAX) : [p]));
    return pack(units, JOIN.text, CHUNK_MAX);
}

const tagsOf = (s: string) =>
    (s.match(/<\/?[a-zA-Z][a-zA-Z0-9-]*/g) ?? [])
        .map((t) => t.toLowerCase())
        .sort()
        .join(",");
const placeholdersOf = (s: string) => (s.match(/\{[^{}]{1,64}\}/g) ?? []).sort().join("\u0000");

/** Kiểm riêng của dịch nội dung: giữ nguyên `{placeholder}` (BE từ chối bản đổi token khi duyệt) và, với HTML, đúng số lượng từng loại thẻ. */
export function contentProblem(format: Format) {
    return (source: string, translated: string): string | null => {
        if (placeholdersOf(source) !== placeholdersOf(translated)) return "must keep every {placeholder} exactly as written";
        if (format === "html" && tagsOf(source) !== tagsOf(translated)) return "must keep every HTML tag exactly as written, same tags and same count";
        return null;
    };
}

/**
 * Dịch mọi ô của request. Ô (hoặc mảnh) đã có trong cache không gọi AI; chữ giống nhau chỉ dịch một lần.
 * Bản trả CHỈ gồm ô đã dịch đủ mọi mảnh, theo thứ tự request; ô không dịch được (hỏng 2 lần) vắng mặt và nằm trong `skipped`.
 * Ném 422 `TRANSLATION_INVALID` chỉ khi không ô nào dịch được.
 */
export async function translateContent(input: ContentTranslateRequestT, signal?: AbortSignal) {
    const src = input.source_language;
    const tgt = input.target_language;
    const keyOf = (format: Format, text: string) => cacheKey(src, tgt, format, text);

    const plan = input.texts.map((t) => {
        const format: Format = t.format ?? "text";
        return { key: t.key, format, chunks: splitContent(t.text, format) };
    });

    // Mảnh cần dịch theo format, bỏ trùng và bỏ mảnh đã có trong cache.
    const pendingBy: Record<Format, Map<string, number>> = { text: new Map(), html: new Map() };
    for (const item of plan) {
        for (const chunk of item.chunks) {
            if (cache.get(keyOf(item.format, chunk))) continue;
            // Trần bản dịch: tiếng Pháp/Tây Ban Nha dài hơn chữ gốc ~30%, Thái/Việt có thể dài hơn nữa; x3 chỉ để chặn output chạy lố.
            pendingBy[item.format].set(chunk, Math.ceil(chunk.length * 3) + 200);
        }
    }

    const usage = { promptTokens: 0, completionTokens: 0 };
    let model = "cache";
    let lastError = "";
    let calls = 0;
    // Hai format tuần tự (prompt nói `format` áp cho cả lượt); trong mỗi format chạy tối đa CONCURRENCY lượt song song.
    for (const format of ["text", "html"] as const) {
        const pending = [...pendingBy[format]].map(([text, max]) => ({ text, max }));
        if (pending.length === 0) continue;
        const opts: EngineOptions = {
            purpose: "content-translate",
            prompt: CONTENT_TRANSLATE_PROMPT,
            sourceName: LANGUAGE[src],
            targetName: LANGUAGE[tgt],
            extra: { format },
            batchItems: BATCH_ITEMS,
            batchChars: BATCH_CHARS,
            maxTokens: MAX_TOKENS,
            concurrency: CONCURRENCY,
            validate: contentProblem(format),
        };
        const done = await translatePending(opts, pending, cache, (text) => keyOf(format, text), signal);
        usage.promptTokens += done.usage.promptTokens;
        usage.completionTokens += done.usage.completionTokens;
        model = done.model;
        calls += done.calls;
        if (done.lastError) lastError = done.lastError;
    }

    const translations: { key: string; text: string }[] = [];
    const skipped: string[] = [];
    for (const item of plan) {
        const parts = item.chunks.map((chunk) => cache.get(keyOf(item.format, chunk))?.text);
        // Thiếu một mảnh = cả ô coi như chưa dịch: BE không bao giờ nhận bản dịch nửa vời.
        if (parts.some((p) => p === undefined)) skipped.push(item.key);
        else translations.push({ key: item.key, text: parts.join(JOIN[item.format]) });
    }
    if (translations.length === 0) {
        throw Object.assign(new AiActionError(422, { error: TRANSLATION_INVALID }, `translation invalid: ${lastError}`), { usage });
    }
    return { translations, skipped, model, usage, calls };
}

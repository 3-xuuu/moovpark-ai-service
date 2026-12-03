import { Type, type Static } from "@sinclair/typebox";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { TRANSLATE_TEXTS_PROMPT } from "../prompt/builder.js";
import { AiActionError } from "../billing/charged.js";
import { parseJson, scrub } from "./activity-generate.js";
import { TRANSLATION_INVALID } from "./translate.js";

/**
 * translate-texts — dịch chữ RỜI của một khóa (tên khóa, mô tả, tên chương, tên bài học) khi giáo viên thêm ngôn ngữ cho khóa ở Moov App Studio. Miễn phí như mọi tính năng AI của Moov App.
 * BE gửi mỗi ô chữ kèm `key` của nó (id chương, id bài học...) và trần độ dài; server trả bản dịch theo đúng `key`, không bao giờ đổi `key`.
 */
export const TranslateTextsRequest = Type.Object(
    {
        target_language: Type.Union([Type.Literal("vi"), Type.Literal("en")]),
        texts: Type.Array(
            Type.Object(
                {
                    key: Type.String({ minLength: 1, maxLength: 64 }),
                    text: Type.String({ minLength: 1, maxLength: 2000 }),
                    // Trần độ dài của bản dịch (BE: tên 200, mô tả 2000). Mặc định 200 như tên.
                    max: Type.Optional(Type.Integer({ minimum: 1, maximum: 2000 })),
                },
                { additionalProperties: false },
            ),
            { minItems: 1, maxItems: 200 },
        ),
    },
    { additionalProperties: false },
);
export type TranslateTextsRequestT = Static<typeof TranslateTextsRequest>;

/** Tổng chữ gửi trong một lượt: khóa đúng hợp đồng (tên + mô tả + vài trăm tên bài) không bao giờ vượt, quá thì chắc chắn gửi nhầm. */
export const TEXTS_TOTAL_MAX_CHARS = 30_000;
const DEFAULT_MAX = 200;
const LANGUAGE = { vi: "Vietnamese", en: "English" } as const;

/** Lỗi đầu vào theo hợp đồng (400), null nếu hợp lệ. */
export function validateTextsInput(input: TranslateTextsRequestT): { code: string; message: string } | null {
    const keys = new Set<string>();
    let total = 0;
    for (const t of input.texts) {
        if (keys.has(t.key)) return { code: "INVALID_REQUEST", message: `key "${t.key}" bị lặp.` };
        keys.add(t.key);
        total += t.text.length;
        if (!t.text.trim()) return { code: "INVALID_REQUEST", message: `texts[${t.key}].text không được để trống.` };
    }
    if (total > TEXTS_TOTAL_MAX_CHARS) return { code: "INVALID_REQUEST", message: `Tổng chữ vượt ${TEXTS_TOTAL_MAX_CHARS} ký tự.` };
    return null;
}

// Cache từng ô chữ theo (ngôn ngữ đích, chữ gốc): "Unit 1", "Lesson 2" lặp ở rất nhiều khóa nên trúng cache thường xuyên.
// shortcut: cache trong RAM, mất khi restart và không chia sẻ giữa nhiều instance (như translate.ts).
const CACHE_MAX = 20_000;
const cache = new Map<string, { text: string; model: string }>();
const cacheKey = (target: string, text: string) => `${target}\u0000${text}`;

// Một lượt gọi model: tối đa chừng này ô và ký tự, để đầu ra không chạm trần token và một ô hỏng chỉ làm lại lượt của nó.
const BATCH_ITEMS = 40;
const BATCH_CHARS = 6_000;

/** Kiểm bản dịch của một lượt: đủ số, không rỗng, trong trần độ dài của ô (ô trùng chữ lấy trần nhỏ nhất), giữ `[phone]`/`[email]`. */
export function checkTranslations(sources: { text: string; max: number }[], translations: unknown): string[] {
    if (!Array.isArray(translations) || translations.length !== sources.length) {
        throw new Error(`"translations" must have exactly ${sources.length} strings, one per input text, in the same order`);
    }
    return sources.map((source, i) => {
        const t = translations[i];
        if (typeof t !== "string" || !t.trim()) throw new Error(`translations[${i}] must be a non-empty string`);
        const s = t.trim();
        if (s.length > source.max) throw new Error(`translations[${i}] exceeds ${source.max} characters; shorten it`);
        for (const mark of ["[phone]", "[email]"]) {
            if (source.text.includes(mark) !== s.includes(mark)) throw new Error(`translations[${i}] must keep ${mark} exactly as written`);
        }
        return s;
    });
}

async function translateBatch(target: "vi" | "en", batch: { text: string; max: number }[], signal?: AbortSignal) {
    const data = {
        source_language: LANGUAGE[target === "vi" ? "en" : "vi"],
        target_language: LANGUAGE[target],
        texts: batch.map((b) => scrub(b.text)),
    };
    const messages: LlmMessage[] = [
        { role: "system", content: TRANSLATE_TEXTS_PROMPT },
        { role: "user", content: `<data type="translate_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>` },
    ];
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        // Thử lại kèm chính output sai + lý do, như translate.ts.
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        const result = await streamChat({ purpose: "translate", messages: [...messages, ...retry], thinking: false, temperature: 0.2, maxTokens: 4000, jsonMode: true, signal });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const translations = checkTranslations(batch, (parseJson(result.content) as { translations?: unknown }).translations);
            return { translations, model: result.model, usage };
        } catch (error) {
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    throw Object.assign(new AiActionError(422, { error: TRANSLATION_INVALID }, `translation invalid: ${lastError}`), { usage });
}

/**
 * Dịch mọi ô chữ của request. Ô đã có trong cache không gọi AI; chữ giống nhau trong cùng request chỉ dịch một lần. `calls` là số lần gọi model (0 là cả request lấy từ cache).
 * Bản trả luôn đủ `key` của request, theo đúng thứ tự.
 */
export async function translateTexts(input: TranslateTextsRequestT, signal?: AbortSignal) {
    const target = input.target_language;
    // Chữ cần dịch, bỏ trùng; trần nhỏ nhất của các ô cùng chữ.
    const todo = new Map<string, number>();
    for (const t of input.texts) {
        if (cache.has(cacheKey(target, t.text))) continue;
        const max = t.max ?? DEFAULT_MAX;
        todo.set(t.text, Math.min(todo.get(t.text) ?? max, max));
    }
    const pending = [...todo].map(([text, max]) => ({ text, max }));
    const batches: { text: string; max: number }[][] = [];
    let current: { text: string; max: number }[] = [];
    let chars = 0;
    for (const item of pending) {
        if (current.length > 0 && (current.length >= BATCH_ITEMS || chars + item.text.length > BATCH_CHARS)) {
            batches.push(current);
            current = [];
            chars = 0;
        }
        current.push(item);
        chars += item.text.length;
    }
    if (current.length > 0) batches.push(current);

    const usage = { promptTokens: 0, completionTokens: 0 };
    let model = "cache";
    for (const batch of batches) {
        const done = await translateBatch(target, batch, signal);
        usage.promptTokens += done.usage.promptTokens;
        usage.completionTokens += done.usage.completionTokens;
        model = done.model;
        batch.forEach((item, i) => {
            if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
            cache.set(cacheKey(target, item.text), { text: done.translations[i] as string, model: done.model });
        });
    }
    const translations = input.texts.map((t) => {
        const hit = cache.get(cacheKey(target, t.text));
        // Ô vừa dịch đã được kiểm trần của chính nó; ô lấy từ cache (dịch cho request khác có trần cao hơn) kiểm lại ở đây, quá trần thì dịch lại ở lượt sau.
        return { key: t.key, text: hit?.text ?? t.text };
    });
    const tooLong = input.texts.find((t, i) => (translations[i]?.text.length ?? 0) > (t.max ?? DEFAULT_MAX));
    if (tooLong) {
        // Cache cũ dịch dài hơn trần của request này: bỏ ô đó khỏi cache rồi dịch lại một lần.
        cache.delete(cacheKey(target, tooLong.text));
        return translateTexts(input, signal);
    }
    return { translations, model, usage, calls: batches.length };
}

import { createHash } from "node:crypto";
import { Type, type Static } from "@sinclair/typebox";
import { TRANSLATE_TEXTS_PROMPT } from "../prompt/builder.js";
import { AiActionError } from "../billing/charged.js";
import { checkTranslation, translatePending, TranslationCache, type EngineOptions } from "../translation/engine.js";
import { Glossary, glossaryFor, glossaryMisses } from "../translation/glossary.js";
import { languageIssue, TRANSLATION_INVALID } from "./translate.js";

/**
 * translate-texts — dịch chữ RỜI của một khóa (tên khóa, mô tả, tên chương, tên bài học) khi giáo viên thêm ngôn ngữ cho khóa ở Moov App Studio. Miễn phí như mọi tính năng AI của Moov App.
 * BE gửi mỗi ô chữ kèm `key` của nó (id chương, id bài học...) và trần độ dài; server trả bản dịch theo đúng `key`, không bao giờ đổi `key`.
 */
export const TranslateTextsRequest = Type.Object(
    {
        // ja/ko: khối "dịch" của Sân khấu Khối và Translator của Xưởng App (BE 12/12 mục 8.4); dịch khoá dùng vi, en, zh, fr, es, id.
        target_language: Type.Union(["vi", "en", "ja", "ko", "zh", "fr", "es", "id"].map((l) => Type.Literal(l))),
        // Tiếng của chữ gốc (issue 22). Thiếu thì model tự nhận ra như trước (chữ em gõ trong dự án là tiếng gì cũng được).
        source_language: Type.Optional(Type.Union([Type.Literal("vi"), Type.Literal("en")])),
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
        // T12: chữ khoá phải dùng đúng (tên in trên khối, chữ trong ảnh) ở ngôn ngữ đích.
        glossary: Glossary,
    },
    { additionalProperties: false },
);
export type TranslateTextsRequestT = Static<typeof TranslateTextsRequest>;

/** Tổng chữ gửi trong một lượt: khóa đúng hợp đồng (tên + mô tả + vài trăm tên bài) không bao giờ vượt, quá thì chắc chắn gửi nhầm. */
export const TEXTS_TOTAL_MAX_CHARS = 30_000;
const DEFAULT_MAX = 200;
const UNTRANSLATABLE = "[untranslatable]";
// Model có khi ghi dấu này khác chữ hoa/thường hay thêm dấu câu ("[Untranslatable].") → vẫn là "không dịch được", không phải bản dịch (review 12/12).
const isUntranslatable = (s: string) => /^[\s\p{P}]*untranslatable[\s\p{P}]*$/iu.test(s);
const LANGUAGE: Record<string, string> = { vi: "Vietnamese", en: "English", ja: "Japanese", ko: "Korean", zh: "Simplified Chinese", fr: "French", es: "Spanish", id: "Indonesian" };

/** Lỗi đầu vào theo hợp đồng (400), null nếu hợp lệ. */
export function validateTextsInput(input: TranslateTextsRequestT): { code: string; message: string } | null {
    const pair = languageIssue(input, false);
    if (pair) return pair;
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
const cache = new TranslationCache(20_000);
// Có glossary thì khoá cache gồm cả các mục có trong chữ đó: bản dịch không theo glossary không được dùng lại cho request có glossary.
const cacheKey = (target: string, text: string, glossary?: TranslateTextsRequestT["glossary"]) => {
    const hits = glossaryFor(glossary, [text]);
    return `${target}\u0000${text}${hits.length ? `\u0000${createHash("sha1").update(JSON.stringify(hits)).digest("hex")}` : ""}`;
};

// Một lượt gọi model: tối đa chừng này ô và ký tự, để đầu ra không chạm trần token và một ô hỏng chỉ làm lại lượt của nó.
const BATCH_ITEMS = 40;
const BATCH_CHARS = 6_000;

/** Kiểm bản dịch của một lượt: đủ số, không rỗng, trong trần độ dài của ô (ô trùng chữ lấy trần nhỏ nhất), giữ `[phone]`/`[email]`. Lỗi ở BẤT KỲ ô nào là ném lỗi (dùng cho lượt có một ô). */
export function checkTranslations(sources: { text: string; max: number }[], translations: unknown): string[] {
    if (!Array.isArray(translations) || translations.length !== sources.length) {
        throw new Error(`"translations" must have exactly ${sources.length} strings, one per input text, in the same order`);
    }
    return sources.map((source, i) => {
        const r = checkTranslation({ scrubbed: source.text, values: [] }, source.max, translations[i]);
        if ("error" in r) throw new Error(`translations[${i}] ${r.error}`);
        return r.ok;
    });
}

/**
 * Dịch mọi ô chữ của request. Ô đã có trong cache không gọi AI; chữ giống nhau trong cùng request chỉ dịch một lần. `calls` là số lần gọi model (0 là cả request lấy từ cache).
 * Bản trả CHỈ gồm ô đã dịch được, theo thứ tự của request; ô không dịch được (hỏng 2 lần) vắng mặt và nằm trong `skipped`, để BE điền các ô còn lại.
 */
export async function translateTexts(input: TranslateTextsRequestT, signal?: AbortSignal) {
    const target = input.target_language;
    // Có tiếng gốc thì khoá cache riêng: "chat" tiếng Anh và "chat" không rõ tiếng dịch khác nhau.
    const pair = input.source_language ? `${input.source_language}>${target}` : target;
    const maxOf = (t: { max?: number }) => t.max ?? DEFAULT_MAX;
    const fresh = (text: string, max: number) => {
        const hit = cache.get(cacheKey(pair, text, input.glossary));
        // Ô lấy từ cache được dịch cho request khác có thể trần cao hơn: dài quá trần của request này thì coi như chưa có và dịch lại.
        // Dấu "không dịch được" dài 16 ký tự, không phải bản dịch nên không xét trần (review 12/12: max 10 thành 422).
        return hit && (isUntranslatable(hit.text) || hit.text.length <= max) ? hit : undefined;
    };
    // Chữ cần dịch, bỏ trùng; trần nhỏ nhất của các ô cùng chữ.
    const todo = new Map<string, number>();
    for (const t of input.texts) {
        if (fresh(t.text, maxOf(t))) continue;
        todo.set(t.text, Math.min(todo.get(t.text) ?? maxOf(t), maxOf(t)));
    }
    // Trần gửi máy dịch đủ chỗ cho dấu "không dịch được"; trần thật của bản dịch kiểm ở `validate` (hỏng thì vẫn được dịch lại cho ngắn).
    const pending = [...todo].map(([text, max]) => ({ text, max: Math.max(max, UNTRANSLATABLE.length) }));
    const opts: EngineOptions = {
        purpose: "translate",
        prompt: TRANSLATE_TEXTS_PROMPT,
        // Chữ em gõ trong dự án có thể là bất kỳ ngôn ngữ nào: model tự nhận ra, chỉ gợi ý ngôn ngữ hay gặp.
        sourceName: input.source_language ? LANGUAGE[input.source_language]! : `${target === "vi" ? "English" : target === "en" ? "Vietnamese" : "Vietnamese, English"} or another language (detect it from each text)`,
        targetName: LANGUAGE[target]!,
        glossary: input.glossary,
        batchItems: BATCH_ITEMS,
        batchChars: BATCH_CHARS,
        maxTokens: 4000,
        validate: (text, translated) => {
            const max = todo.get(text) ?? DEFAULT_MAX;
            return !isUntranslatable(translated) && translated.length > max ? `exceeds ${max} characters; shorten it` : null;
        },
    };
    const { model, usage, lastError, calls } = await translatePending(opts, pending, cache, (text) => cacheKey(pair, text, input.glossary), signal);
    const translations: { key: string; text: string }[] = [];
    const skipped: string[] = [];
    for (const t of input.texts) {
        const hit = fresh(t.text, maxOf(t));
        // Chữ vô nghĩa model đánh dấu không dịch được: vào skipped để moov-app báo "không dịch được" (BE 12/12 mục 8.4); vẫn cache dấu này.
        if (hit && !isUntranslatable(hit.text)) translations.push({ key: t.key, text: hit.text });
        else skipped.push(t.key);
    }
    // Không ô nào dịch được (model hỏng, không phải một ô khó): lỗi 422 như các tính năng dịch khác. Ô vô nghĩa không phải model hỏng.
    if (translations.length === 0 && !input.texts.some((t) => isUntranslatable(fresh(t.text, maxOf(t))?.text ?? ""))) {
        throw Object.assign(new AiActionError(422, { error: TRANSLATION_INVALID }, `translation invalid: ${lastError}`), { usage });
    }
    // Ô vẫn thiếu thuật ngữ sau lượt làm lại (kể cả ô lấy từ cache) → BE gắn cờ cần kiểm tra.
    const sourceOf = new Map(input.texts.map((t) => [t.key, t.text]));
    const glossaryMissed = translations.filter((t) => glossaryMisses(input.glossary, sourceOf.get(t.key)!, t.text).length).length;
    return { translations, skipped, model, usage, calls, glossaryMissed };
}

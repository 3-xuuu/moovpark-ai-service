import { Type, type Static } from "@sinclair/typebox";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { TRANSLATE_TEXTS_PROMPT } from "../prompt/builder.js";
import { AiActionError } from "../billing/charged.js";
import { parseJson } from "./activity-generate.js";
import { maskPii } from "../chat/pii.js";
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

type Item = { text: string; max: number };
/** Ô sau khi che PII: model chỉ thấy `scrubbed`; `values` là SĐT/email thật theo thứ tự xuất hiện, để khôi phục vào bản dịch. */
type Masked = { scrubbed: string; values: { mark: "[phone]" | "[email]"; value: string }[] };

/** Che SĐT/email như `scrub` (bất biến PII), nhưng nhớ giá trị thật: bản dịch giữ dấu che thì khôi phục lại, không lưu "[phone]" vào tên bài. */
export function maskItem(text: string): Masked {
    const { masked, added } = maskPii(text);
    const values: Masked["values"] = [];
    const scrubbed = masked.replace(/<(PHONE|EMAIL)_\d+>/g, (ref: string, kind: string) => {
        const mark = kind === "PHONE" ? "[phone]" : "[email]";
        values.push({ mark, value: added.get(ref) ?? ref });
        return mark;
    });
    return { scrubbed, values };
}

const count = (s: string, mark: string) => s.split(mark).length - 1;

/** Thay từng dấu che trong bản dịch bằng giá trị thật, theo thứ tự (cùng thứ tự trong chữ gốc). */
function restore(translated: string, values: Masked["values"]): string {
    const queue = { "[phone]": values.filter((v) => v.mark === "[phone]").map((v) => v.value), "[email]": values.filter((v) => v.mark === "[email]").map((v) => v.value) };
    return translated.replace(/\[(phone|email)\]/g, (mark) => queue[mark as "[phone]" | "[email]"].shift() ?? mark);
}

/** Lý do một bản dịch không dùng được, hoặc null nếu dùng được (kèm bản đã khôi phục SĐT/email). */
export function checkTranslation(source: Masked, max: number, t: unknown): { ok: string } | { error: string } {
    if (typeof t !== "string" || !t.trim()) return { error: "must be a non-empty string" };
    const s = t.trim();
    // Model nhìn thấy chữ đã che, nên đối chiếu dấu che với CHỮ ĐÃ CHE (không phải chữ gốc): phải giữ nguyên số lượng.
    for (const mark of ["[phone]", "[email]"]) {
        if (count(source.scrubbed, mark) !== count(s, mark)) return { error: `must keep ${mark} exactly as written` };
    }
    const restored = restore(s, source.values);
    if (restored.length > max) return { error: `exceeds ${max} characters; shorten it` };
    return { ok: restored };
}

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
 * Dịch một lượt, lỗi theo TỪNG ô: lượt đầu cả lô; ô nào hỏng (rỗng, quá trần, mất dấu che) thì dịch lại RIÊNG các ô đó một lần kèm lý do. Ô vẫn hỏng thì trả null (BE để trống cho giáo viên
 * tự nhập), không làm hỏng các ô đã dịch được. `error` là lý do ô hỏng cuối cùng; `translateTexts` chỉ báo 422 khi CẢ request không có ô nào dịch được.
 */
async function translateBatch(target: "vi" | "en", batch: Item[], signal?: AbortSignal) {
    const masked = batch.map((b) => maskItem(b.text));
    const usage = { promptTokens: 0, completionTokens: 0 };
    const results: (string | null)[] = batch.map(() => null);
    let todo = batch.map((_, i) => i);
    let model = "";
    let lastError = "";
    let reasons: Map<number, string> | null = null;
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2 && todo.length > 0; attempt++) {
        const data = {
            source_language: LANGUAGE[target === "vi" ? "en" : "vi"],
            target_language: LANGUAGE[target],
            texts: todo.map((i) => (masked[i] as Masked).scrubbed),
        };
        const messages: LlmMessage[] = [
            { role: "system", content: TRANSLATE_TEXTS_PROMPT },
            { role: "user", content: `<data type="translate_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>` },
        ];
        // Thử lại kèm chính output sai + lý do của từng ô, như translate.ts.
        if (attempt > 1 && reasons) {
            const why = todo.map((_, n) => `translations[${n}] ${reasons?.get(n) ?? "is invalid"}`).join("; ");
            messages.push({ role: "assistant", content: lastOutput }, { role: "user", content: `That output is invalid: ${why}. Fix this problem and return the full corrected JSON object only.` });
        }
        const result = await streamChat({ purpose: "translate", messages, thinking: false, temperature: 0.2, maxTokens: 4000, jsonMode: true, signal });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        model = result.model;
        lastOutput = result.content;
        reasons = new Map();
        let translations: unknown;
        try {
            translations = (parseJson(result.content) as { translations?: unknown }).translations;
        } catch (error) {
            lastError = (error as Error).message;
            todo.forEach((_, n) => reasons?.set(n, `JSON could not be parsed: ${lastError}`));
            continue;
        }
        if (!Array.isArray(translations) || translations.length !== todo.length) {
            lastError = `"translations" must have exactly ${todo.length} strings, one per input text, in the same order`;
            todo.forEach((_, n) => reasons?.set(n, lastError));
            continue;
        }
        const failed: number[] = [];
        todo.forEach((i, n) => {
            const r = checkTranslation(masked[i] as Masked, (batch[i] as Item).max, translations[n]);
            if ("ok" in r) results[i] = r.ok;
            else {
                lastError = `translations[${n}] ${r.error}`;
                reasons?.set(failed.length, r.error);
                failed.push(i);
            }
        });
        todo = failed;
    }
    return { results, model, usage, error: lastError };
}

/**
 * Dịch mọi ô chữ của request. Ô đã có trong cache không gọi AI; chữ giống nhau trong cùng request chỉ dịch một lần. `calls` là số lần gọi model (0 là cả request lấy từ cache).
 * Bản trả CHỈ gồm ô đã dịch được, theo thứ tự của request; ô không dịch được (hỏng 2 lần) vắng mặt và nằm trong `skipped`, để BE điền các ô còn lại.
 */
export async function translateTexts(input: TranslateTextsRequestT, signal?: AbortSignal) {
    const target = input.target_language;
    const maxOf = (t: { max?: number }) => t.max ?? DEFAULT_MAX;
    const fresh = (text: string, max: number) => {
        const hit = cache.get(cacheKey(target, text));
        // Ô lấy từ cache được dịch cho request khác có thể trần cao hơn: dài quá trần của request này thì coi như chưa có và dịch lại.
        return hit && hit.text.length <= max ? hit : undefined;
    };
    // Chữ cần dịch, bỏ trùng; trần nhỏ nhất của các ô cùng chữ.
    const todo = new Map<string, number>();
    for (const t of input.texts) {
        if (fresh(t.text, maxOf(t))) continue;
        todo.set(t.text, Math.min(todo.get(t.text) ?? maxOf(t), maxOf(t)));
    }
    const pending = [...todo].map(([text, max]) => ({ text, max }));
    const batches: Item[][] = [];
    let current: Item[] = [];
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
    let lastError = "";
    for (const batch of batches) {
        const done = await translateBatch(target, batch, signal);
        usage.promptTokens += done.usage.promptTokens;
        usage.completionTokens += done.usage.completionTokens;
        model = done.model;
        if (done.error) lastError = done.error;
        batch.forEach((item, i) => {
            const text = done.results[i];
            if (text === null || text === undefined) return;
            if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
            cache.set(cacheKey(target, item.text), { text, model: done.model });
        });
    }
    const translations: { key: string; text: string }[] = [];
    const skipped: string[] = [];
    for (const t of input.texts) {
        const hit = fresh(t.text, maxOf(t));
        if (hit) translations.push({ key: t.key, text: hit.text });
        else skipped.push(t.key);
    }
    // Không ô nào dịch được (model hỏng, không phải một ô khó): lỗi 422 như các tính năng dịch khác.
    if (translations.length === 0) {
        throw Object.assign(new AiActionError(422, { error: TRANSLATION_INVALID }, `translation invalid: ${lastError}`), { usage });
    }
    return { translations, skipped, model, usage, calls: batches.length };
}

import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { parseJson } from "../evaluation/activity-generate.js";
import { maskPii } from "../chat/pii.js";
import { glossaryFor, glossaryProblem, type GlossaryEntry } from "./glossary.js";

/**
 * Engine dịch batch dùng chung cho mọi tính năng dịch chữ (Moov App translate-texts, moovOS content-translate).
 *
 * Mỗi tính năng tự chọn purpose (quyết định model + giá), prompt, tên ngôn ngữ, cỡ lượt và cache; engine lo phần giống nhau:
 * - che SĐT/email trước khi gửi model, khôi phục vào bản dịch;
 * - gom lượt theo số ô và số ký tự, chạy song song tối đa `concurrency` lượt;
 * - lỗi theo TỪNG ô: ô hỏng được dịch lại riêng một lần kèm lý do, vẫn hỏng thì bỏ (caller đưa vào `skipped`).
 */

export type EngineItem = { text: string; max: number };
/** Ô sau khi che PII: model chỉ thấy `scrubbed`; `values` là SĐT/email thật theo thứ tự xuất hiện, để khôi phục vào bản dịch. */
export type Masked = { scrubbed: string; values: { mark: "[phone]" | "[email]"; value: string }[] };

export type EngineOptions = {
    /** purpose của `streamChat`: quyết định model (gateway.defaultModel) và nhánh mock. */
    purpose: "translate" | "content-translate";
    /** System prompt của tính năng. */
    prompt: string;
    /** Tên ngôn ngữ đầy đủ gửi model (vd "Vietnamese"), không phải mã. */
    sourceName: string;
    targetName: string;
    /** Trường thêm vào JSON gửi model (vd `format`). */
    extra?: Record<string, unknown>;
    batchItems: number;
    batchChars: number;
    maxTokens: number;
    /** Số lượt gọi model chạy song song. Mặc định 1 (tuần tự). */
    concurrency?: number;
    /** Kiểm thêm riêng của tính năng trên chữ gốc + bản dịch đã khôi phục SĐT/email. Trả lý do nếu bản dịch không dùng được. */
    validate?: (source: string, translated: string) => string | null;
    /** Thuật ngữ phải dùng (T12). Luật mềm: thiếu thì dịch lại ô đó một lần, vẫn thiếu thì nhận (caller đếm bằng `glossaryMisses`). */
    glossary?: GlossaryEntry[];
};

export type EngineUsage = { promptTokens: number; completionTokens: number };

/** Cache FIFO trong RAM theo khóa do caller dựng. shortcut: mất khi restart, không chia sẻ giữa nhiều instance. */
export class TranslationCache {
    private readonly map = new Map<string, { text: string; model: string }>();
    constructor(private readonly maxEntries: number) {}
    get(key: string) {
        return this.map.get(key);
    }
    set(key: string, value: { text: string; model: string }) {
        if (!this.map.has(key) && this.map.size >= this.maxEntries) this.map.delete(this.map.keys().next().value as string);
        this.map.set(key, value);
    }
}

/** Che SĐT/email như `scrub` (bất biến PII), nhưng nhớ giá trị thật: bản dịch giữ dấu che thì khôi phục lại, không lưu "[phone]" vào nội dung. */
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

/** Lý do một bản dịch không dùng được, hoặc bản đã khôi phục SĐT/email nếu dùng được. */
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

/**
 * Dịch một lượt, lỗi theo TỪNG ô: lượt đầu cả lô; ô nào hỏng (rỗng, quá trần, mất dấu che, không qua `validate`) thì dịch lại RIÊNG các ô đó một lần kèm lý do.
 * Ô vẫn hỏng thì trả null. `error` là lý do ô hỏng cuối cùng.
 */
async function translateBatch(opts: EngineOptions, batch: EngineItem[], signal?: AbortSignal) {
    const masked = batch.map((b) => maskItem(b.text));
    const usage: EngineUsage = { promptTokens: 0, completionTokens: 0 };
    const results: (string | null)[] = batch.map(() => null);
    // Bản lượt đầu chỉ thiếu thuật ngữ glossary: lượt làm lại hỏng (thường vì tên khối dài hơn vượt `max`) thì vẫn dùng bản này.
    const fallback: (string | null)[] = batch.map(() => null);
    let todo = batch.map((_, i) => i);
    let model = "";
    let lastError = "";
    let reasons: Map<number, string> | null = null;
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2 && todo.length > 0; attempt++) {
        const data = {
            source_language: opts.sourceName,
            target_language: opts.targetName,
            ...opts.extra,
            ...glossaryData(opts.glossary, todo.map((i) => (batch[i] as EngineItem).text)),
            texts: todo.map((i) => (masked[i] as Masked).scrubbed),
        };
        const messages: LlmMessage[] = [
            { role: "system", content: opts.prompt },
            { role: "user", content: `<data type="translate_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>` },
        ];
        // Thử lại kèm chính output sai + lý do của từng ô.
        if (attempt > 1 && reasons) {
            const why = todo.map((_, n) => `translations[${n}] ${reasons?.get(n) ?? "is invalid"}`).join("; ");
            messages.push({ role: "assistant", content: lastOutput }, { role: "user", content: `That output is invalid: ${why}. Fix this problem and return the full corrected JSON object only.` });
        }
        const result = await streamChat({ purpose: opts.purpose, messages, thinking: false, temperature: 0.2, maxTokens: opts.maxTokens, jsonMode: true, signal });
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
            const item = batch[i] as EngineItem;
            const r = checkTranslation(masked[i] as Masked, item.max, translations[n]);
            const hard = "error" in r ? r.error : (opts.validate?.(item.text, r.ok) ?? null);
            const problem = hard ?? (attempt === 1 && "ok" in r ? glossaryProblem(opts.glossary, item.text, r.ok) : null);
            if (hard === null && "ok" in r) fallback[i] = r.ok;
            if (problem === null && "ok" in r) results[i] = r.ok;
            else {
                lastError = `translations[${n}] ${problem}`;
                reasons?.set(failed.length, problem ?? "is invalid");
                failed.push(i);
            }
        });
        todo = failed;
    }
    return { results: results.map((r, i) => r ?? fallback[i] ?? null), model, usage, error: lastError };
}

/** Trường `glossary` gửi model: chỉ mục có trong chữ của lượt (không có thì không gửi trường này). */
export const glossaryData = (glossary: GlossaryEntry[] | undefined, texts: string[]) => {
    const hits = glossaryFor(glossary, texts);
    // Glossary do BE gửi (tên khối, chữ ảnh) nhưng vẫn che SĐT/email như mọi chữ tới model (bất biến PII).
    return hits.length ? { glossary: hits.map((g) => [maskItem(g.source).scrubbed, maskItem(g.target).scrubbed]) } : {};
};

/** Gom ô thành lượt: tối đa `batchItems` ô và `batchChars` ký tự (một ô dài hơn trần vẫn đi một mình). */
function toBatches(items: EngineItem[], batchItems: number, batchChars: number): EngineItem[][] {
    const batches: EngineItem[][] = [];
    let current: EngineItem[] = [];
    let chars = 0;
    for (const item of items) {
        if (current.length > 0 && (current.length >= batchItems || chars + item.text.length > batchChars)) {
            batches.push(current);
            current = [];
            chars = 0;
        }
        current.push(item);
        chars += item.text.length;
    }
    if (current.length > 0) batches.push(current);
    return batches;
}

/**
 * Dịch các chữ chưa có trong cache (caller đã bỏ trùng, mỗi chữ một trần `max`) và ghi kết quả vào cache theo `cacheKeyOf(text)`.
 * Caller đọc bản dịch từ cache sau khi hàm xong. `calls` là số lượt gọi model, `lastError` là lý do ô hỏng gần nhất (rỗng nếu không có).
 */
export async function translatePending(opts: EngineOptions, pending: EngineItem[], cache: TranslationCache, cacheKeyOf: (text: string) => string, signal?: AbortSignal) {
    const batches = toBatches(pending, opts.batchItems, opts.batchChars);
    const usage: EngineUsage = { promptTokens: 0, completionTokens: 0 };
    let model = "cache";
    let lastError = "";
    let next = 0;
    // Mỗi worker lấy lượt kế tiếp cho tới khi hết: `next++` chạy đồng bộ nên hai worker không bao giờ lấy trùng một lượt.
    const worker = async () => {
        while (next < batches.length) {
            const batch = batches[next++] as EngineItem[];
            const done = await translateBatch(opts, batch, signal);
            usage.promptTokens += done.usage.promptTokens;
            usage.completionTokens += done.usage.completionTokens;
            model = done.model;
            if (done.error) lastError = done.error;
            batch.forEach((item, i) => {
                const text = done.results[i];
                if (text === null || text === undefined) return;
                cache.set(cacheKeyOf(item.text), { text, model: done.model });
            });
        }
    };
    const workers = Math.max(1, Math.min(opts.concurrency ?? 1, batches.length));
    await Promise.all(Array.from({ length: workers }, () => worker()));
    return { model, usage, lastError, calls: batches.length };
}

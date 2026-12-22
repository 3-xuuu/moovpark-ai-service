import { Type, type Static } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { LOOKUP_PROMPT } from "../prompt/builder.js";
import { BLOCK_LABELS, STAGE_LABEL_IDS } from "../blocks/index.js";
import { checkTranslation, maskItem, TranslationCache } from "../translation/engine.js";
import { glossaryFor, quotedTerms, type GlossaryEntry } from "../translation/glossary.js";
import { languageName, parseJson, scrub, type ApiError } from "./activity-generate.js";

/**
 * Tra từ / dịch khi học sinh bôi đen chữ ở trang học (hợp đồng `TRA-TU-BOI-DEN-GUI-BE-2026-12-22.md`). moov-app phân loại 1 từ ("word") hay nhiều từ ("text");
 * từ không có trong từ điển thì trả luôn bản dịch (kind "text") để app khỏi gọi lần hai. Mọi chữ trả về là text thuần; trường không chắc để null, không bịa.
 */
export const LOOKUP_TARGETS = ["vi", "en", "zh", "ja", "ko", "th", "id", "ms", "fr", "es"] as const;

export const LookupRequest = Type.Object(
    {
        text: Type.String({ minLength: 1, maxLength: 2000 }),
        mode: Type.Union([Type.Literal("word"), Type.Literal("text")]),
        target_language: Type.Union(LOOKUP_TARGETS.map((l) => Type.Literal(l))),
        // Java bỏ trường null khi serialize, có khi lại gửi null: nhận cả hai. Trần độ dài kiểm ở lookupIssue (maxLength trong Union chỉ báo "Expected union value").
        context: Type.Optional(Type.Union([Type.String(), Type.Null()])),
        // Chữ em chọn đã là ngôn ngữ đích (popup mặc định Tiếng Việt, em bôi chữ Việt) → dịch sang ngôn ngữ này thay vì trả same_language, vẫn 1 lượt.
        fallback_language: Type.Optional(Type.Union([...LOOKUP_TARGETS.map((l) => Type.Literal(l)), Type.Null()])),
    },
    { additionalProperties: false },
);
export type LookupRequestT = Static<typeof LookupRequest>;

export const LOOKUP_INVALID: ApiError = { code: "LOOKUP_INVALID", message: "AI chưa tra được chữ này, em thử lại nhé." };

const POS = new Set(["noun", "verb", "adjective", "adverb", "pronoun", "preposition", "conjunction", "interjection", "determiner", "numeral", "particle", "classifier", "phrase"]);
const PHONETIC = new Set(["ipa", "pinyin", "kana", "romaji", "romanization"]);

export type LookupWord = {
    headword: string;
    phonetic: string | null;
    phonetic_system: string | null;
    senses: { part_of_speech: string | null; meanings: string[] }[];
    examples: { text: string; translation: string }[];
};
export type LookupResult = { kind: "word" | "text" | "same_language"; source_language: string; text: string; word: LookupWord | null; translation: string | null };

/** Lỗi 400 nếu có, null nếu hợp lệ. */
export function lookupIssue(input: LookupRequestT): ApiError | null {
    const text = input.text.normalize("NFC").trim();
    // Chỉ số, dấu câu, emoji: app không được gửi (mục 5.2), BE kiểm lại; tới đây là gửi nhầm.
    if (!/\p{L}/u.test(text)) return { code: "INVALID_REQUEST", message: "text phải có ít nhất một chữ cái." };
    // Hợp đồng 500; nhận tới 1000 rồi tự cắt quanh từ (contextAround) để app cắt lệch vài ký tự không thành lỗi cho em.
    if ((input.context?.length ?? 0) > 1000) return { code: "INVALID_REQUEST", message: "context dài quá 1000 ký tự." };
    return null;
}

/** Ngữ cảnh ≤ 500 ký tự: dài hơn thì lấy khúc quanh từ được chọn (không thấy từ thì lấy đầu). */
export function contextAround(context: string | null | undefined, text: string): string {
    const c = (context ?? "").normalize("NFC").trim();
    if (c.length <= 500) return c;
    const at = Math.max(0, c.indexOf(text));
    const start = Math.max(0, Math.min(at - 230, c.length - 500));
    return c.slice(start, start + 500);
}

const SPACED_WORD = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{M}'’-]{2,}$/u;
const segmenter = new Intl.Segmenter("und", { granularity: "word" });

/**
 * Em kéo chuột hụt vài chữ cái ("beauti" trong "beautiful"): trả chữ trọn trong ngữ cảnh.
 * Chỉ chữ viết cách nhau bằng dấu cách (Latin, Kirin, Hy Lạp); chỉ nới khi ngữ cảnh không có đúng chữ đó và chỉ một chữ chứa nó.
 * Em cố ý chọn nửa từ ghép ("bow" trong "rainbow") cũng bị nới: chấp nhận, kéo hụt hay gặp hơn nhiều.
 */
export function wholeWord(text: string, context: string | null | undefined): string {
    if (!context || !SPACED_WORD.test(text)) return text;
    const t = text.toLocaleLowerCase();
    const words = new Map<string, string>();
    // Dò trên ngữ cảnh ĐÃ che PII: segmenter nối chữ qua dấu "." nên email chưa che sẽ ra mảnh "an.nguyen" gửi model (review 22/12).
    for (const s of segmenter.segment(scrub(context.normalize("NFC")) ?? "")) {
        if (!s.isWordLike) continue;
        const w = s.segment.toLocaleLowerCase();
        // "l'école", "John's" là một mảnh: em chọn đúng "école"/"John" thì giữ nguyên.
        if (w === t || w.split(/['’]/).includes(t)) return text;
        // Mảnh có số, "." hay "@" (đường link, tên miền, mã) không phải một từ để tra.
        if (w.includes(t) && !/[\p{N}.@]/u.test(w)) words.set(w, s.segment);
    }
    return words.size === 1 ? [...words.values()][0]! : text;
}

// Tên khối Scratch 3 + ScratchJr in trên trình soạn moov-app (chỉ vi/en). Chỉ lấy tên có ≥ 2 từ cố định: tên 1 từ ("Show", "Kết thúc")
// trùng từ thường, em tra "show" thì cần nghĩa từ điển chứ không phải tên khối.
const SLOT_MARK = /(?:\s*(?:…|\.\.\.)\s*)+/u;
// Cờ g: "… mod …" chỉ có MỘT từ cố định (không có g thì chỉ thay ô đầu, đếm thành 2 từ — review 22/12).
const multiWord = (label: string) => label.replace(new RegExp(SLOT_MARK.source, "gu"), " ").trim().split(/\s+/).length >= 2;
const pairsOf = (ids: string[]) => ids.map((id) => BLOCK_LABELS[id]).filter((l): l is { vi: string; en: string } => !!l?.vi && !!l.en && multiWord(l.vi) && multiWord(l.en));
const byTarget = (pairs: { vi: string; en: string }[]): Record<"vi" | "en", GlossaryEntry[]> => ({
    en: pairs.map((l) => ({ source: l.vi, target: l.en })),
    vi: pairs.map((l) => ({ source: l.en, target: l.vi })),
});
/** Glossary theo ngôn ngữ ĐÍCH (đích "en" = cặp vi → en). Mọi tên khối (Stage + ScratchJr): chỉ gửi model khi chữ đang nói về khối (blockTerms). */
const BLOCK_GLOSSARY = byTarget(pairsOf(Object.keys(BLOCK_LABELS)));
// Trả thẳng không gọi model: chỉ tên khối Stage (Scratch 3). Tên ScratchJr là cụm thường ngày ("Go home" = "Về chỗ cũ", "Send a message" = "Gửi thư"):
// em bôi "go home" trong bài tiếng Anh thì cần nghĩa thường, không phải tên khối (review 22/12).
const STAGE_GLOSSARY = byTarget(pairsOf(STAGE_LABEL_IDS));
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Em bôi đúng MỘT tên khối ("when green flag clicked", "Di chuyển 10 bước"): trả tên khối của moov-app ở ngôn ngữ kia, không gọi model.
 * Ô điền phải là số hoặc "…" (ô có chữ như "Nói xin chào trong 2 giây" cần dịch chữ đó → để model dịch kèm glossary).
 */
export function blockLabelLookup(text: string, target: string): { source_language: "vi" | "en"; translation: string } | null {
    if (target !== "vi" && target !== "en") return null;
    // Bỏ ngoặc bao quanh và dấu câu cuối mà em kéo dính theo.
    // Bỏ ngoặc và dấu câu cuối em kéo dính theo, theo mọi thứ tự ("“Move 10 steps”." lẫn "“Move 10 steps.”").
    let bare = text.normalize("NFC").trim();
    for (let prev = ""; prev !== bare;) {
        prev = bare;
        bare = bare.replace(/^["“”'‘’«»\s]+|["“”'‘’«»\s]+$/gu, "").replace(/[.!:;,]+$/u, "");
    }
    for (const g of glossaryFor(STAGE_GLOSSARY[target], [bare])) {
        const parts = g.source.normalize("NFC").trim().split(SLOT_MARK);
        const re = new RegExp(`^${parts.map((p) => escapeRe(p).replace(/\s+/g, "\\s+")).join("\\s*(.{1,40}?)\\s*")}$`, "iu");
        const m = re.exec(bare);
        const out = g.target.normalize("NFC").trim().split(SLOT_MARK);
        if (!m || out.length !== parts.length) continue;
        const values = m.slice(1);
        // Ô điền phải là số ("10", "-1.5") hoặc "…"; ô có chữ cần dịch → để model.
        if (values.some((v) => !/^(?:[\p{N}.,\s-]*\p{N}[\p{N}.,\s-]*|…|\.\.\.)$/u.test(v))) continue;
        // Phần sau ô bắt đầu bằng dấu câu ("Touching …?") thì không chèn dấu cách trước nó.
        const translation = out.map((p, i) => (i === 0 ? p : ` ${values[i - 1]!.trim()}${/^[\p{L}\p{N}]/u.test(p) ? " " : ""}${p}`)).join("").replace(/\s+/g, " ").trim();
        return { source_language: target === "en" ? "vi" : "en", translation };
    }
    return null;
}

// Cache theo (chế độ, ngôn ngữ đích, chữ, ngữ cảnh): cùng một từ trong cùng bài nhiều em tra.
// shortcut: cache trong RAM (mất khi restart, không chia sẻ giữa instance), như translate-texts; đủ vì moov-app còn cache phía trình duyệt.
const cache = new TranslationCache(5_000);
const CACHE_MAX_CHARS = 300;

const TAG = /<\/?[a-z][^>]*>/i;
const str = (v: unknown, max: number) => (typeof v === "string" && v.trim() && v.trim().length <= max ? v.normalize("NFC").trim() : null);

/** Đọc mục "word" của model; sai khuôn thì ném lỗi (làm lại). Phần phụ hỏng (phiên âm, ví dụ) thì bỏ phần đó, không bắt làm lại. */
function readWord(raw: unknown): LookupWord {
    const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
    const headword = str(o?.headword, 100);
    if (!o || !headword) throw new Error('"word" must be an object with a non-empty "headword"');
    if (!Array.isArray(o.senses) || o.senses.length === 0) throw new Error('"word.senses" must list 1 to 4 groups');
    const senses = o.senses.slice(0, 4).map((s) => {
        const g = s && typeof s === "object" ? s as Record<string, unknown> : {};
        const meanings = Array.isArray(g.meanings) ? g.meanings.map((m) => str(m, 150)).filter((m): m is string => m !== null).slice(0, 4) : [];
        const pos = typeof g.part_of_speech === "string" ? g.part_of_speech.trim().toLowerCase() : null;
        return { part_of_speech: pos && POS.has(pos) ? pos : null, meanings };
    }).filter((g) => g.meanings.length > 0);
    // Nhóm hỏng thì bỏ nhóm đó; chỉ làm lại khi không còn nhóm nào.
    if (senses.length === 0) throw new Error('"word.senses" must have groups with 1 to 4 short meanings each');
    // Phiên âm thiếu hệ ghi hoặc hệ lạ: bỏ hẳn (hợp đồng: không chắc thì null).
    const phonetic = str(o.phonetic, 100);
    const sys = typeof o.phonetic_system === "string" ? o.phonetic_system.trim().toLowerCase() : "";
    const system = PHONETIC.has(sys) ? sys : null;
    const examples = (Array.isArray(o.examples) ? o.examples : []).flatMap((e) => {
        const x = e && typeof e === "object" ? e as Record<string, unknown> : {};
        const text = str(x.text, 300);
        const translation = str(x.translation, 300);
        return text && translation ? [{ text, translation }] : [];
    }).slice(0, 2);
    return { headword, phonetic: phonetic && system ? phonetic : null, phonetic_system: phonetic && system ? system : null, senses, examples };
}

/** Kiểm output của model theo hợp đồng; trả kết quả (đã khôi phục SĐT/email) hoặc ném lỗi để làm lại. */
export function readLookup(raw: unknown, input: LookupRequestT, text: string, masked: ReturnType<typeof maskItem>): LookupResult {
    const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    // "zh-CN", "pt_BR" → mã chính; so với target 2 chữ.
    const lang = typeof o.source_language === "string" ? o.source_language.trim().toLowerCase().split(/[-_]/)[0]! : "";
    if (!/^(?:[a-z]{2,3}|und)$/.test(lang)) throw new Error('"source_language" must be an ISO 639-1 code like "en", or "und"');
    const target = input.target_language;
    // Ngôn ngữ nguồn trùng đích: luôn same_language, dù model ghi gì.
    if (lang === target) return { kind: "same_language", source_language: lang, text, word: null, translation: null };
    if (o.kind === "same_language") throw new Error(`"kind" is "same_language" but source_language "${lang}" is not the target "${target}"`);
    // Chữ vô nghĩa: không có gì để dịch, trả nguyên chữ (không tin model viết gì thêm).
    if (lang === "und") return { kind: "text", source_language: "und", text, word: null, translation: text };
    if (o.kind === "word") {
        if (input.mode !== "word") throw new Error('mode is "text": return kind "text" with the whole translation');
        const word = readWord(o.word);
        // Chữ chọn có SĐT/email đã che: model chỉ thấy "[email]" → hiện lại đúng chữ em chọn.
        if (masked.values.length) word.headword = text;
        const all = [word.headword, word.phonetic ?? "", ...word.senses.flatMap((s) => s.meanings), ...word.examples.flatMap((e) => [e.text, e.translation])];
        if (all.some((s) => TAG.test(s))) throw new Error("write plain text, no HTML tags");
        return { kind: "word", source_language: lang, text, word, translation: null };
    }
    if (o.kind !== "text") throw new Error('"kind" must be "word", "text" or "same_language"');
    // Bản dịch có thể dài hơn gốc (Việt dài hơn Trung/Nhật nhiều lần) nhưng không vô tận.
    const checked = checkTranslation(masked, Math.max(600, text.length * 6), o.translation);
    if ("error" in checked) throw new Error(`"translation" ${checked.error}`);
    if (TAG.test(checked.ok) && !TAG.test(text)) throw new Error("write plain text, no HTML tags");
    // Giữ ngắt đoạn: gốc nhiều đoạn mà bản dịch dồn thành một khối là dịch thiếu/ghép sai.
    const paragraphs = (s: string) => s.split(/\n\s*\n/).filter((p) => p.trim()).length;
    const lines = (s: string) => s.split("\n").filter((p) => p.trim()).length;
    // Đoạn cách bằng 1 dòng xuống (không dòng trống) cũng giữ đúng ngắt đoạn: số dòng khớp là được.
    if (paragraphs(text) > 1 && paragraphs(checked.ok) !== paragraphs(text) && lines(checked.ok) !== lines(text)) throw new Error(`keep the ${paragraphs(text)} paragraphs separated by blank lines exactly as in the text`);
    return { kind: "text", source_language: lang, text, word: null, translation: checked.ok };
}

/** Cặp [tên khối nguồn, tên khối đích] có trong chữ; không có thì undefined (JSON bỏ trường, prompt như cũ). */
function blockTerms(target: string, text: string): [string, string][] | undefined {
    if (target !== "vi" && target !== "en") return undefined;
    // Chỉ khi chữ đang nói về khối: có chữ "khối"/"block", hoặc tên khối nằm trong ngoặc. Câu thường ("I go home", "lặp lại 3 lần từ này") dịch tự nhiên.
    const hits = /khối|block/iu.test(text) ? glossaryFor(BLOCK_GLOSSARY[target], [text]) : quotedTerms(BLOCK_GLOSSARY[target], text);
    return hits.length ? hits.map((g) => [g.source, g.target]) : undefined;
}

export function buildLookupMessages(input: LookupRequestT, masked: string): LlmMessage[] {
    const data = {
        text: masked,
        mode: input.mode,
        target_language: languageName(input.target_language),
        target_code: input.target_language,
        // Ngữ cảnh chỉ giúp chọn nghĩa của MỘT từ; với đoạn văn thì bỏ.
        context: input.mode === "word" ? scrub(contextAround(input.context, input.text.normalize("NFC").trim()) || null) : null,
        // Tên khối Scratch có trong chữ (chỉ đích vi/en): model dịch đúng tên in trên khối của moov-app.
        glossary: blockTerms(input.target_language, masked),
    };
    return [
        { role: "system", content: LOOKUP_PROMPT },
        { role: "user", content: `<data type="lookup_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nWrite in ${data.target_language}. Return only the JSON object.` },
    ];
}

/** Tra/dịch; chữ đã là ngôn ngữ đích mà có `fallback_language` thì tra lại sang ngôn ngữ đó. `target_language` = ngôn ngữ thật của kết quả. */
export async function lookup(request: LookupRequestT, signal?: AbortSignal) {
    const first = await lookupOnce(request, signal);
    const fallback = request.fallback_language;
    if (first.kind !== "same_language" || !fallback || fallback === request.target_language) return { ...first, target_language: request.target_language };
    try {
        const second = await lookupOnce({ ...request, target_language: fallback }, signal);
        const usage = { promptTokens: first.usage.promptTokens + second.usage.promptTokens, completionTokens: first.usage.completionTokens + second.usage.completionTokens };
        return { ...second, usage, cached: first.cached && second.cached, target_language: fallback };
    } catch (error) {
        // Lượt dịch sang ngôn ngữ dự phòng hỏng hay hết hạn 12 giây: vẫn trả same_language như khi không có fallback (lượt đầu đã đúng).
        // BE ngắt kết nối thì thôi.
        if (signal?.aborted && (signal.reason as Error | undefined)?.name !== "TimeoutError") throw error;
        const lost = (error as { usage?: { promptTokens: number; completionTokens: number } }).usage;
        const usage = lost ? { promptTokens: first.usage.promptTokens + lost.promptTokens, completionTokens: first.usage.completionTokens + lost.completionTokens } : first.usage;
        logger.warn({ err: (error as Error).message }, "lookup fallback failed, same_language returned");
        return { ...first, usage, target_language: request.target_language };
    }
}

/** Tra/dịch một ngôn ngữ đích: tối đa 2 lượt model. Log chỉ giữ cỡ chữ, không giữ chữ em chọn. */
async function lookupOnce(request: LookupRequestT, signal?: AbortSignal) {
    const selected = request.text.normalize("NFC").trim();
    const input = request.mode === "word" ? { ...request, text: wholeWord(selected, request.context) } : request;
    const text = input.text.normalize("NFC").trim();
    const key = [input.mode, input.target_language, text, input.mode === "word" ? contextAround(input.context, text) : ""].join("\u0000");
    const label = blockLabelLookup(text, input.target_language);
    if (label) return { kind: "text" as const, ...label, text, word: null, translation: label.translation, model: "block-labels", usage: { promptTokens: 0, completionTokens: 0 }, cached: false };
    const hit = cache.get(key);
    if (hit) return { ...(JSON.parse(hit.text) as LookupResult), model: hit.model, usage: { promptTokens: 0, completionTokens: 0 }, cached: true };
    const masked = maskItem(text);
    const messages = buildLookupMessages(input, masked.scrubbed);
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        const maxTokens = input.mode === "word" ? 900 : Math.min(6000, 400 + text.length * 3);
        const result = await streamChat({ purpose: "lookup", messages: [...messages, ...retry], thinking: false, temperature: 0.2, maxTokens, jsonMode: true, signal });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const out = readLookup(parseJson(result.content), input, text, masked);
            // Đoạn dài hiếm khi được tra lại mà mỗi mục tới ~30 KB: chỉ cache chữ ngắn để RAM không phình (review 22/12).
            if (text.length <= CACHE_MAX_CHARS) cache.set(key, { text: JSON.stringify(out), model: result.model });
            return { ...out, model: result.model, usage, cached: false };
        } catch (error) {
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    logger.warn({ mode: input.mode, target: input.target_language, chars: text.length, output_chars: lastOutput.length, err: lastError.slice(0, 200), usage }, "lookup invalid after retry");
    throw Object.assign(new AiActionError(422, { error: LOOKUP_INVALID }, `lookup invalid: ${lastError}`), { usage });
}

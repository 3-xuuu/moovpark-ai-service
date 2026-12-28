import { createHash } from "node:crypto";
import { Type, type Static } from "@sinclair/typebox";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { TRANSLATE_PROMPT } from "../prompt/builder.js";
import { AiActionError } from "../billing/charged.js";
import { acceptsUnmarked, isTypedFormOf, LISTENING_MAX_CHARS, parseJson, scrub, SUPPORTED_TYPES, withoutWordBox, withTypedForms, withWordBox } from "./activity-generate.js";
import { blockList, blockNamePairs, blocksOf, namesSprite, withoutBlockList } from "./block-projects.js";
import { dropStaleGaps } from "./letter-gaps.js";
import { glossaryData } from "../translation/engine.js";
import { Glossary, glossaryFor, glossaryMisses, glossaryProblem } from "../translation/glossary.js";

/**
 * translate — bấm 1 nút dịch cả bài tập AI đã sinh (Việt ↔ Anh). Miễn phí như mọi tính năng AI của Moov App.
 *
 * Model chỉ dịch một MẢNG chữ; server tự lấy chữ ra khỏi activity rồi gắn bản dịch vào đúng chỗ trên bản sao.
 * Nhờ vậy ID, đáp án đúng/sai, điểm, mediaId và mọi trường BE lưu thêm giữ nguyên, model không thể làm hỏng cấu trúc.
 */
export const TranslateRequest = Type.Object(
    {
        // Nhận cả trường BE lưu thêm (id, thời gian…): server chỉ đụng vào chữ, phần còn lại trả nguyên.
        activity: Type.Object(
            {
                // Đề nói tự do luôn bằng tiếng Anh; dịch một nửa (câu hỏi, không có cues/info) thì hỏng đề.
                type: Type.Union(SUPPORTED_TYPES.filter((t) => t !== "TALK").map((t) => Type.Literal(t))),
                title: Type.String({ minLength: 1, maxLength: 200 }),
                content: Type.Record(Type.String(), Type.Unknown()),
            },
            { additionalProperties: true },
        ),
        target_language: Type.Union([Type.Literal("vi"), Type.Literal("en")]),
        // T12: chữ khoá phải dùng đúng (tên in trên khối, chữ trong ảnh) ở ngôn ngữ đích.
        glossary: Glossary,
    },
    { additionalProperties: false },
);
export type TranslateRequestT = Static<typeof TranslateRequest>;
type ActivityIn = TranslateRequestT["activity"];
type Language = TranslateRequestT["target_language"];
const sourceOf = (target: Language): Language => (target === "vi" ? "en" : "vi");

export const TRANSLATION_INVALID = { code: "TRANSLATION_INVALID", message: "Chưa dịch được bài tập này. Vui lòng thử lại." };

const LANGUAGE = { vi: "Vietnamese", en: "English" } as const;

/** Một ô chữ cần dịch: giá trị gốc, trần độ dài theo hợp đồng V1, và cách ghi bản dịch vào bản sao. */
interface Slot {
    value: string;
    max: number;
    group?: string;
    set: (s: string) => void;
}

/**
 * Lấy mọi ô chữ cần dịch theo từng loại bài (đường dẫn trong hợp đồng V1, trang 4–6). Bỏ luôn khỏi `a` (luôn là bản sao) các cách gõ
 * server tự thêm cho đáp án ô điền ("luc lap" của "lục lạp", "2.5" của "2,5"): dịch chúng ra trùng bản dịch đáp án gốc, applyTranslations sinh lại.
 */
function slotsOf(a: ActivityIn, source: Language): Slot[] {
    const out: Slot[] = [];
    const add = (obj: unknown, key: string | number, max: number, group?: string) => {
        const holder = obj as Record<string | number, unknown> | null;
        const v = holder?.[key];
        if (typeof v === "string" && v.trim()) out.push({ value: v, max, group, set: (s) => void (holder![key] = s) });
    };
    const each = (list: unknown, fn: (x: Record<string, unknown>) => void) => {
        if (Array.isArray(list)) for (const x of list) if (x && typeof x === "object") fn(x as Record<string, unknown>);
    };
    const answersOf = (holder: Record<string, unknown>, group: string) => {
        const all = holder.answers;
        if (!Array.isArray(all)) return;
        const answers = all.filter((x, i) => !all.slice(0, i).some((k) => isTypedFormOf(String(x), String(k), source)));
        holder.answers = answers;
        // Các đáp án của 1 ô vốn khác nhau thì bản dịch cũng phải khác: "Hà Nội"/"HN" dịch thành "Hanoi"/"Hanoi" làm
        // học sinh gõ "HN" bị chấm sai (test kiểu người thật 2026-11-26).
        const distinct = new Set(answers.map((x) => String(x).trim().toLowerCase())).size === answers.length;
        answers.forEach((_, i) => add(answers, i, 100, distinct ? group : undefined));
    };
    const c = a.content;
    add(a, "title", 200);
    if (a.type === "MCQ") {
        each(c.prompt, (p) => p.type === "TEXT" && add(p, "markdown", 4000));
        each(c.options, (o) => add(o, "text", 300, "options"));
    } else if (a.type === "FILL_BLANK") {
        // Khung từ là các đáp án: không dịch riêng, applyTranslations dựng lại từ đáp án đã dịch.
        if (typeof c.text === "string") c.text = withoutWordBox(c.text);
        add(c, "text", 1000);
        let n = 0;
        each(c.blanks, (b) => answersOf(b, `answer of blank ${++n}`));
    } else if (a.type === "MATCH") {
        each(c.pairs, (p) => {
            add(p, "left", 300, "left");
            add(p, "right", 300, "right");
        });
    } else if (a.type === "ORDER") {
        each(c.items, (i) => add(i, "text", 300, "items"));
    } else if (a.type === "FLASHCARD") {
        // phonetic và example là chữ của ngôn ngữ đang học (Sổ tay từ vựng): giữ nguyên.
        each(c.cards, (k) => {
            add(k, "front", 300);
            add(k, "back", 300);
        });
    } else if (a.type === "CONTENT" || a.type === "PASSAGE" || a.type === "LISTENING") {
        each(c.blocks, (b) => b.type === "TEXT" && add(b, "markdown", 4000));
        // LISTENING: tên người nói giữ nguyên như partnerName; lời băng dịch rồi thì file nghe cũ sai → bỏ audioMediaId, moov-app đọc lại.
        each(c.script, (l) => add(l, "text", 500));
        if (a.type === "LISTENING") c.audioMediaId = null;
        let n = 0;
        each(c.questions, (q) => {
            n++;
            add(q, "prompt", 500);
            each(q.options, (o) => add(o, "text", 300, `options of question ${n}`));
            answersOf(q, `answer of question ${n}`);
        });
    } else if (a.type === "DIALOGUE") {
        // partnerName là tên riêng: giữ nguyên.
        let n = 0;
        each(c.turns, (t) => {
            n++;
            add(t, "text", 300);
            each(t.options, (o) => add(o, "text", 300, `replies of turn ${n}`));
        });
    } else if (a.type === "BLOCK_STAGE" || a.type === "BLOCK_JR") {
        // Dòng tên khối do server viết theo rubric: không dịch, applyTranslations viết lại bằng ngôn ngữ đích.
        each(c.prompt, (p) => {
            if (p.type === "TEXT" && typeof p.markdown === "string") p.markdown = withoutBlockList(p.markdown);
            add(p, "markdown", 4000);
        });
    } else {
        // NUMERIC, WRITING, SPEAKING. SPEAKING chỉ dịch lời dặn: câu đọc to là bài luyện nói, máy chấm phát âm chấm đúng câu đó.
        each(c.prompt, (p) => p.type === "TEXT" && add(p, "markdown", 4000));
        add(c, "unit", 20);
    }
    add(c, "explanation", 1000);
    return out;
}

// Ô trống của FILL_BLANK ({{n}}) và câu điền của PASSAGE (___): bản dịch phải giữ đủ, ở mọi ô chữ.
const placeholders = (s: string) => [...s.matchAll(/\{\{\d+\}\}|_{3,}/g)].map((m) => (m[0].startsWith("_") ? "___" : m[0])).sort().join(",");

/** Gắn bản dịch vào bản sao của activity. Sai luật → throw kèm lý do (gửi lại cho model ở lượt thử lại). */
export function applyTranslations(activity: ActivityIn, translations: unknown, target: Language): ActivityIn {
    const copy = structuredClone(activity);
    const slots = slotsOf(copy, sourceOf(target));
    if (!Array.isArray(translations) || translations.length !== slots.length) {
        throw new Error(`"translations" must have exactly ${slots.length} strings, one per input text, in the same order`);
    }
    const seen = new Map<string, Set<string>>();
    slots.forEach((slot, i) => {
        const t = translations[i];
        if (typeof t !== "string" || !t.trim()) throw new Error(`translations[${i}] must be a non-empty string`);
        const s = t.trim();
        if (s.length > slot.max) throw new Error(`translations[${i}] exceeds ${slot.max} characters; shorten it`);
        if (placeholders(s) !== placeholders(slot.value)) {
            throw new Error(`translations[${i}] must keep every {{n}} placeholder and ___ blank of the original exactly once`);
        }
        if (slot.group) {
            // Hai lựa chọn/cặp/mục khác nhau mà dịch ra trùng chữ → bài hỏng (vd "big", "large" cùng thành "to").
            // ORDER và lựa chọn trắc nghiệm phân biệt hoa/thường như app.
            const key = slot.group === "items" || slot.group.startsWith("options") ? s : s.toLowerCase();
            const group = seen.get(slot.group) ?? new Set<string>();
            if (group.has(key)) throw new Error(`translations[${i}] duplicates another ${slot.group} entry; keep them distinct`);
            seen.set(slot.group, group.add(key));
        }
        slot.set(s);
    });
    if (activity.type === "BLOCK_STAGE" || activity.type === "BLOCK_JR") {
        const before = (activity.content.prompt as { type?: unknown; markdown?: unknown }[] | undefined)?.at(-1);
        const after = (copy.content.prompt as { type?: unknown; markdown?: unknown }[] | undefined)?.at(-1);
        if (typeof before?.markdown === "string" && typeof after?.markdown === "string" && withoutBlockList(before.markdown) !== before.markdown) {
            after.markdown = `${after.markdown.trimEnd()}\n\n${blockList(blocksOf(activity.type, activity.content), target, sourceOf(target))}`;
        }
    }
    if (activity.type === "BLOCK_STAGE") {
        const prompt = (content: Record<string, unknown>) => (Array.isArray(content.prompt) ? content.prompt : [])
            .filter((block): block is { type: "TEXT"; markdown: string } => !!block && typeof block === "object" && (block as { type?: unknown }).type === "TEXT" && typeof (block as { markdown?: unknown }).markdown === "string")
            .map((block) => block.markdown.normalize("NFC").toLowerCase()).join("\n");
        const sprites = (activity.content.rubric as { requiredSprites?: unknown } | undefined)?.requiredSprites;
        const originalPrompt = prompt(activity.content);
        const translatedPrompt = prompt(copy.content);
        if (Array.isArray(sprites)) for (const name of sprites) {
            if (typeof name !== "string") continue;
            const normalized = name.normalize("NFC").toLowerCase();
            // Giữ cả tên lẫn câu dặn đặt tên: còn tên mà mất câu dặn thì học sinh không biết phải đặt (review 12/12).
            if ((originalPrompt.includes(normalized) && !translatedPrompt.includes(normalized)) || (namesSprite(originalPrompt, name) && !namesSprite(translatedPrompt, name))) {
                throw new Error(`keep the sprite name "${name}" exactly as written and in quotes, in a sentence that tells the learner to give a sprite that name`);
            }
        }
    }
    // Cách gõ của ngôn ngữ đích cho đáp án ô điền ("2.5" ↔ "2,5", bản không dấu khi dịch sang tiếng Việt), như lúc sinh bài.
    // Bài chính tả dịch đi rồi dịch về vẫn là bài chính tả: kiểm lại theo tiêu đề và chữ của bài (review 09/12).
    const c = copy.content;
    const fills = [...(Array.isArray(c.blanks) ? c.blanks : []), ...(Array.isArray(c.questions) ? c.questions : [])].filter((x) => Array.isArray((x as { answers?: unknown } | null)?.answers)) as { answers: string[] }[];
    const script = Array.isArray(c.script) ? c.script.map((l) => (l as { text?: unknown } | null)?.text) : [];
    // Lời băng dịch ra dài hơn (tiếng Việt dài hơn tiếng Anh) mà quá trần POST /tts `lines` thì bài không bao giờ có file nghe.
    const chars = script.reduce((n: number, t) => n + (typeof t === "string" ? t.length : 0), 0);
    if (copy.type === "LISTENING" && chars > LISTENING_MAX_CHARS) throw new Error(`the translated script lines total ${chars} characters, more than ${LISTENING_MAX_CHARS}; shorten them`);
    const words = [c.text, ...(Array.isArray(c.blocks) ? c.blocks : []).map((b) => (b as { markdown?: unknown } | null)?.markdown), ...script].filter((t) => typeof t === "string").join("\n");
    const unmarked = acceptsUnmarked({ content_language: target, topic: copy.title }, words, fills.map((x) => x.answers));
    for (const x of fills) if (x.answers.length) x.answers = withTypedForms(x.answers, target, undefined, unmarked);
    if (activity.type === "FILL_BLANK" && typeof c.text === "string") c.text = dropStaleGaps(c.text, fills, activity.content as { text: string; blanks: { answers: string[] }[] });
    if (activity.type === "FILL_BLANK" && typeof activity.content.text === "string" && withoutWordBox(activity.content.text) !== activity.content.text) copy.content = withWordBox(c, target) ?? c;
    return copy;
}

// Nhiều học sinh bấm dịch cùng một bài → cache theo (ngôn ngữ đích, loại bài, các ô chữ); trúng thì không gọi AI.
// shortcut: cache trong RAM, mất khi restart và không chia sẻ giữa nhiều instance; chạy nhiều instance thì chuyển sang bảng DB.
const CACHE_MAX = 5_000;
const cache = new Map<string, { translations: string[]; model: string; glossaryMissed: number }>();
const keyOf = (input: TranslateRequestT) => {
    const texts = slotsOf(structuredClone(input.activity), sourceOf(input.target_language)).map((s) => s.value);
    // Mục glossary có trong bài nằm trong khoá: bản dịch không theo glossary không được dùng lại cho request có glossary.
    const hits = glossaryFor(input.glossary, texts);
    return JSON.stringify([input.target_language, input.activity.type, texts, hits.length ? createHash("sha1").update(JSON.stringify(hits)).digest("hex") : ""]);
};

export function cachedTranslation(input: TranslateRequestT) {
    const hit = cache.get(keyOf(input));
    return hit && { activity: applyTranslations(input.activity, hit.translations, input.target_language), model: hit.model, glossaryMissed: hit.glossaryMissed };
}

export async function translateActivity(input: TranslateRequestT, signal?: AbortSignal) {
    const texts = slotsOf(structuredClone(input.activity), sourceOf(input.target_language)).map((s) => s.value);
    const data = {
        source_language: LANGUAGE[input.target_language === "vi" ? "en" : "vi"],
        target_language: LANGUAGE[input.target_language],
        activity_type: input.activity.type,
        // Lời giải gọi khối bằng tên in trên khối ở ngôn ngữ đích (bat-tr 12/12: "khối glide", "repeat forever" thay vì "forever").
        ...(input.activity.type === "BLOCK_STAGE" || input.activity.type === "BLOCK_JR" ? { block_names: blockNamePairs(blocksOf(input.activity.type, input.activity.content), input.target_language) } : {}),
        ...glossaryData(input.glossary, texts),
        texts: texts.map((t) => scrub(t)),
    };
    const messages: LlmMessage[] = [
        { role: "system", content: TRANSLATE_PROMPT },
        { role: "user", content: `<data type="translate_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>` },
    ];
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    let lastOutput = "";
    // Bài lượt đầu chỉ thiếu thuật ngữ glossary: lượt làm lại hỏng thì trả bài này (không để luật mềm biến bài đúng thành 422).
    let firstTry: { activity: ActivityIn; list: string[]; model: string } | null = null;
    const done = (activity: ActivityIn, list: string[], model: string) => {
        const glossaryMissed = texts.filter((t, i) => glossaryMisses(input.glossary, t, list[i]!).length).length;
        if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
        cache.set(keyOf(input), { translations: list, model, glossaryMissed });
        return { activity, model, usage, glossaryMissed };
    };
    for (let attempt = 1; attempt <= 2; attempt++) {
        // Thử lại kèm chính output sai + lý do, giống sinh bài: model sửa đúng chỗ hỏng.
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        const result = await streamChat({ purpose: "translate", messages: [...messages, ...retry], thinking: false, temperature: 0.2, maxTokens: 4000, jsonMode: true, signal });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            const translations = (parseJson(result.content) as { translations?: unknown }).translations;
            const activity = applyTranslations(input.activity, translations, input.target_language);
            const list = (translations as string[]).map((t) => t.trim());
            // Glossary là luật mềm: lượt đầu thiếu thuật ngữ thì làm lại; lượt cuối vẫn thiếu thì nhận bài, đếm vào glossary_missed.
            const missing = texts.flatMap((t, i) => {
                const problem = glossaryProblem(input.glossary, t, list[i]!);
                return problem ? [`translations[${i}] ${problem}`] : [];
            });
            if (attempt === 1 && missing.length) {
                firstTry = { activity, list, model: result.model };
                throw new Error(missing.join("; "));
            }
            return done(activity, list, result.model);
        } catch (error) {
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    if (firstTry) return done(firstTry.activity, firstTry.list, firstTry.model);
    throw Object.assign(new AiActionError(422, { error: TRANSLATION_INVALID }, `translation invalid: ${lastError}`), { usage });
}

import { createHash } from "node:crypto";
import { Type, type Static } from "@sinclair/typebox";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { TRANSLATE_PROMPT } from "../prompt/builder.js";
import { AiActionError } from "../billing/charged.js";
import { acceptsUnmarked, isTypedFormOf, LISTENING_MAX_CHARS, noMarks, parseJson, scrub, SUPPORTED_TYPES, typedForms, withoutWordBox, withTypedForms, withWordBox } from "./activity-generate.js";
import { blockList, blockNamePairs, blocksOf, namesSprite, withoutBlockList } from "./block-projects.js";
import { dropStaleGaps, gapped } from "./letter-gaps.js";
import { glossaryData } from "../translation/engine.js";
import { Glossary, glossaryFor, glossaryMisses, glossaryProblem, quotedTerms } from "../translation/glossary.js";
import { ADDRESS, blockNote, newLanguage, REPLY_LANGUAGE_NAME, ReplyLanguageSchema, withoutQuotes, wrongAddress, wrongLanguage, type NewLanguage, type ReplyLanguage } from "./reply-language.js";

/**
 * translate — bấm 1 nút dịch cả bài tập AI đã sinh (Việt ↔ Anh, hoặc sang zh, fr, es, id). Miễn phí như mọi tính năng AI của Moov App.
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
        target_language: ReplyLanguageSchema,
        // Tiếng của bài gốc (issue 22). Thiếu: đích vi thì gốc en, đích en thì gốc vi; đích khác bắt buộc gửi (`languageIssue`).
        source_language: Type.Optional(Type.Union([Type.Literal("vi"), Type.Literal("en")])),
        // T12: chữ khoá phải dùng đúng (tên in trên khối, chữ trong ảnh) ở ngôn ngữ đích.
        glossary: Glossary,
    },
    { additionalProperties: false },
);
export type TranslateRequestT = Static<typeof TranslateRequest>;
type ActivityIn = TranslateRequestT["activity"];
type Source = "vi" | "en";
const sourceOf = (input: Pick<TranslateRequestT, "target_language" | "source_language">): Source => input.source_language ?? (input.target_language === "vi" ? "en" : "vi");

/** Lỗi 400 về cặp ngôn ngữ, null nếu dùng được. */
export function languageIssue(input: { target_language: string; source_language?: string }, sourceRequired: boolean): { code: string; message: string } | null {
    if (input.source_language === input.target_language) return { code: "INVALID_REQUEST", message: "source_language và target_language phải khác nhau." };
    if (sourceRequired && !input.source_language && newLanguage(input.target_language)) return { code: "INVALID_REQUEST", message: `Dịch sang "${input.target_language}" phải gửi source_language ("vi" hoặc "en").` };
    return null;
}

export const TRANSLATION_INVALID = { code: "TRANSLATION_INVALID", message: "Chưa dịch được bài tập này. Vui lòng thử lại." };

/** Một ô chữ cần dịch: giá trị gốc, trần độ dài theo hợp đồng V1, và cách ghi bản dịch vào bản sao. */
interface Slot {
    value: string;
    max: number;
    group?: string;
    set: (s: string) => void;
}

// Động từ, tính từ, đại từ đổi hẳn chữ cái đầu khi chia: be → is, go → went, eat → ate, good → better, bad → worse, I → me, we → us.
const IRREGULAR = /^(?:be|go|eat|good|well|bad|i|we)$/i;
/** Ô luyện dạng từ tiếng Anh: "{{1}} (play)" đáp án "plays". "(kg)" đáp án "50", "(màu sắc)" đáp án "xanh", "(one word)" thì không. */
function drillsForm(line: string, base: string, answer: string): boolean {
    if (!/^[a-z'’]+(?:[ /]+[a-z'’]+){0,2}$/i.test(base) || /\b(?:words?|letters?|numbers?|colou?rs?)\b/i.test(base) || !/^[a-z'’ ]*[a-z][a-z'’ ]*$/i.test(answer)) return false;
    // Tên riêng có dấu ("Hương {{1}} (go) to school") vẫn là câu tiếng Anh; quá nửa số chữ có dấu thì là câu tiếng Việt.
    const words = line.match(/\p{L}+/gu) ?? [];
    if (words.filter((w) => noMarks(w) !== w).length * 2 >= words.length) return false;
    // Đáp án y như từ trong ngoặc: chỉ là bài chia từ khi đứng sau trợ động từ ("didn't {{1}} (walk)", "Did you {{1}} (see)") hay là động từ không đổi dạng.
    if (base === answer) return /\b(?:do|does|did|will|can|must|should|would|could|don['’]?t|doesn['’]?t|didn['’]?t|won['’]?t|can['’]?t)\b[^.?!]{0,80}\{\{/i.test(line) || /^(?:put|hit|read|cut|cost|let|shut|hurt|set)$/i.test(base);
    return base.split(/[ /]+/).some((b) => IRREGULAR.test(b) || answer.split(" ").some((w) => w[0]?.toLowerCase() === b[0]!.toLowerCase()));
}
/**
 * Bài mà câu chứa ô chính là chữ đang học, dịch thì hỏng: điền chữ cái ("{{1}}ợ", "d{{1}}nt{{2}}st"), điền dấu ("{{1}} (rưa)" đáp án "rửa"),
 * viết cả từ ("{{1}} (u n c l _)" đáp án "uncle", `printGaps`),
 * chia từ tiếng Anh ("{{1}} (play)" đáp án "plays"; dặn model không đủ, đo 29/12 vẫn dịch 3/4 tiếng). "{{1}}cm", "H{{1}}O", "2x{{1}}" đáp án số thì dịch như thường.
 */
export function spellsWord(c: Record<string, unknown>): boolean {
    if (typeof c.text !== "string" || !Array.isArray(c.blanks)) return false;
    const text = c.text;
    return (c.blanks as ({ answers?: unknown[] } | null)[]).some((b, i) => {
        const answer = String(b?.answers?.[0] ?? "").trim();
        const line = text.split("\n").find((l) => l.includes(`{{${i + 1}}}`)) ?? "";
        // Vài chữ cái viết thường, hay viết hoa cả; "quanh{{1}}" (gõ thiếu cách) đáp án "Mặt Trời" không phải chữ cái còn thiếu.
        if (new RegExp(`\\p{L}\\{\\{${i + 1}\\}\\}|\\{\\{${i + 1}\\}\\}\\p{L}`, "u").test(line) && /\p{L}/u.test(answer) && /^(?:\p{Lu}{1,3}|[\p{Ll}\p{M}'’-]{1,6})$/u.test(answer)) return true;
        // "{{1}}ường" đáp án "Tr" đầu câu; "Na{{1}}" đáp án "Cl" là ký hiệu hoá học.
        if (new RegExp(`(?<!\\p{L})\\{\\{${i + 1}\\}\\}\\p{Ll}`, "u").test(line) && /^\p{Lu}\p{Ll}{1,2}$/u.test(answer)) return true;
        const base = new RegExp(`\\{\\{${i + 1}\\}\\}\\s*\\(([^)]+)\\)`, "u").exec(line)?.[1]?.trim();
        return !!base && ((base !== answer && noMarks(base.toLowerCase()) === noMarks(answer.toLowerCase())) || (base.includes("_") && base.toLowerCase() === gapped(answer).toLowerCase()) || drillsForm(line, base, answer));
    });
}

/**
 * Lấy mọi ô chữ cần dịch theo từng loại bài (đường dẫn trong hợp đồng V1, trang 4–6). Bỏ luôn khỏi `a` (luôn là bản sao) các cách gõ
 * server tự thêm cho đáp án ô điền ("luc lap" của "lục lạp", "2.5" của "2,5"): dịch chúng ra trùng bản dịch đáp án gốc, applyTranslations sinh lại.
 */
function slotsOf(a: ActivityIn, source: Source, target: ReplyLanguage): Slot[] {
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
        if (newLanguage(target) && spellsWord(c)) {
            // Chỉ dịch lời dặn ở các dòng trước ô đầu tiên; từ dòng có ô trở đi giữ nguyên.
            const text = c.text as string;
            const at = text.lastIndexOf("\n", text.indexOf("{{"));
            const head = at > 0 ? text.slice(0, at) : "";
            if (head.trim()) out.push({ value: head, max: 1000 - (text.length - at), set: (s) => void (c.text = s + text.slice(at)) });
        } else {
            add(c, "text", 1000);
            let n = 0;
            each(c.blanks, (b) => answersOf(b, `answer of blank ${++n}`));
        }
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
            // Có phiên âm là từ đang học: bốn tiếng mới không gửi model (đo 29/12: "parrot" thành "perroquet").
            if (!newLanguage(target) || typeof k.phonetic !== "string" || !k.phonetic.trim()) add(k, "front", 300);
            add(k, "back", 300);
        });
    } else if (a.type === "CONTENT" || a.type === "PASSAGE" || a.type === "LISTENING") {
        each(c.blocks, (b) => b.type === "TEXT" && add(b, "markdown", 4000));
        // LISTENING: tên người nói giữ nguyên như partnerName.
        each(c.script, (l) => add(l, "text", 500));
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
export function applyTranslations(activity: ActivityIn, translations: unknown, target: ReplyLanguage, source: Source = sourceOf({ target_language: target })): ActivityIn {
    const copy = structuredClone(activity);
    const slots = slotsOf(copy, source, target);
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
            after.markdown = `${after.markdown.trimEnd()}\n\n${blockList(blocksOf(activity.type, activity.content), target, source)}`;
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
            if ((originalPrompt.includes(normalized) && !translatedPrompt.includes(normalized)) || (!newLanguage(target) && namesSprite(originalPrompt, name) && !namesSprite(translatedPrompt, name))) {
                throw new Error(`keep the sprite name "${name}" exactly as written and in quotes, in a sentence that tells the learner to give a sprite that name`);
            }
        }
    }
    // Lời băng đã dịch thì file nghe cũ sai → bỏ audioMediaId, moov-app đọc lại. Bài nghe tiếng Anh giữ nguyên lời băng thì giữ file.
    if (activity.type === "LISTENING" && (!newLanguage(target) || JSON.stringify(copy.content.script) !== JSON.stringify(activity.content.script))) copy.content.audioMediaId = null;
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
    const before = [...(Array.isArray(activity.content.blanks) ? activity.content.blanks : []), ...(Array.isArray(activity.content.questions) ? activity.content.questions : [])].filter((x) => Array.isArray((x as { answers?: unknown } | null)?.answers)) as { answers: unknown[] }[];
    fills.forEach((x, i) => {
        if (!x.answers.length) return;
        x.answers = withTypedForms(x.answers, target, undefined, unmarked);
        // "1,000" dịch thành "1 000": bản viết liền "1000" của bài gốc vẫn phải được chấm đúng.
        const digits = newLanguage(target) ? before[i]!.answers.flatMap((a) => [String(a), ...typedForms(String(a), source)]).filter((a) => /^-?\d{4,}(?:\s*\p{L}[\p{L}²³]*)?$/u.test(a) && !x.answers.includes(a)) : [];
        if (digits.length) x.answers = [...new Set([...x.answers, ...digits])].slice(0, 10);
    });
    if (activity.type === "FILL_BLANK" && typeof c.text === "string") c.text = dropStaleGaps(c.text, fills, activity.content as { text: string; blanks: { answers: string[] }[] });
    if (activity.type === "FILL_BLANK" && typeof activity.content.text === "string" && withoutWordBox(activity.content.text) !== activity.content.text) copy.content = withWordBox(c, target) ?? c;
    return copy;
}

// Nhiều học sinh bấm dịch cùng một bài → cache theo (ngôn ngữ đích, loại bài, các ô chữ); trúng thì không gọi AI.
// shortcut: cache trong RAM, mất khi restart và không chia sẻ giữa nhiều instance; chạy nhiều instance thì chuyển sang bảng DB.
const CACHE_MAX = 5_000;
const cache = new Map<string, { translations: string[]; model: string; glossaryMissed: number }>();
const keyOf = (input: TranslateRequestT) => {
    const texts = slotsOf(structuredClone(input.activity), sourceOf(input), input.target_language).map((s) => s.value);
    // Mục glossary có trong bài nằm trong khoá: bản dịch không theo glossary không được dùng lại cho request có glossary.
    const hits = glossaryFor(input.glossary, texts);
    return JSON.stringify([sourceOf(input), input.target_language, input.activity.type, texts, hits.length ? createHash("sha1").update(JSON.stringify(hits)).digest("hex") : ""]);
};

export function cachedTranslation(input: TranslateRequestT) {
    const hit = cache.get(keyOf(input));
    return hit && { activity: applyTranslations(input.activity, hit.translations, input.target_language, sourceOf(input)), model: hit.model, glossaryMissed: hit.glossaryMissed };
}

/**
 * Ô điền có câu đã dịch mà đáp án chữ vẫn y nguyên bản gốc ("J'ai {{1}} chats" đáp án "two", đo 29/12: 4/8 lượt). Tên riêng, số, ký hiệu ngắn thì giống nhau là đúng;
 * câu còn chữ gốc quanh ô ("Tom {{1}} (play) football") là bài dạy ngoại ngữ, cũng đúng.
 */
function halfTranslated(before: ActivityIn, after: ActivityIn): string[] {
    const blanks = (a: ActivityIn) => {
        const c = a.content as { text?: unknown; blanks?: { answers?: unknown[] }[]; questions?: { kind?: unknown; prompt?: unknown; answers?: unknown[] }[] };
        const lines = typeof c.text === "string" ? c.text.split(/\n|(?<=[.!?。！？])\s*/u) : [];
        return [
            ...(Array.isArray(c.blanks) ? c.blanks : []).map((b, i) => ({ line: lines.find((l) => l.includes(`{{${i + 1}}}`)) ?? "", answer: String(b?.answers?.[0] ?? "") })),
            ...(Array.isArray(c.questions) ? c.questions : []).filter((q) => q?.kind === "FILL").map((q) => ({ line: String(q.prompt ?? ""), answer: String(q.answers?.[0] ?? "") })),
        ];
    };
    const now = blanks(after);
    const words = (l: string) => l.replace(/\{\{\d+\}\}/gu, " ").match(/\p{L}{2,}/gu) ?? [];
    return blanks(before).flatMap(({ line, answer }, i) => {
        const kept = words(line).filter((w) => now[i]?.line.includes(w)).length;
        return now[i] && answer === now[i].answer && /^\p{Ll}{2,}(?:\s\p{Ll}+)*$/u.test(answer) && (answer.length > 2 || noMarks(answer) !== answer) && words(line).length > 1 && kept * 2 < words(line).length
            ? [`the sentence of blank ${i + 1} is translated but its answer is still the original word; translate the answer too, or keep both the sentence and the answer in the original language (a word spelled the same in both languages is fine)`] : [];
    });
}

// Chữ của ngôn ngữ em đang học không phải tiếng đích: phải dặn riêng (issue 22). Câu dịch mà đáp án để nguyên ("J'ai {{1}} chats", đáp án "two") là bài hỏng.
const LEARNED = [
    "Always translate the title, the instructions, the meanings and the explanation.",
    "When the activity teaches English, or teaches Vietnamese spelling or words, the words, sentences, reading text, questions, options, blank answers and dialogue lines the student is learning from stay exactly as written.",
    "A sentence with a blank and the answers of that blank are always in the same language: translate both, or keep both.",
].join(" ");
const NUMBERS: Record<NewLanguage, string> = {
    zh: 'Chinese writes decimals with a point and no thousands separator: "2,5" in a Vietnamese text becomes "2.5", and "1.000" becomes "1000", also in answers and formulas.',
    fr: 'French writes decimals with a comma and thousands with a space: "2.5" becomes "2,5", and one thousand is "1 000", also in answers and formulas. The English past simple tense is "le prétérit" in French.',
    es: 'Spanish writes decimals with a comma and thousands with a point: "2.5" becomes "2,5", and twelve thousand is "12.000", also in answers and formulas.',
    id: 'Indonesian writes decimals with a comma and thousands with a point: "2.5" becomes "2,5", and one thousand is "1.000", also in answers and formulas.',
};
/** Bài gọi tên khối không có ngoặc: "khối Liên tục", "khối **Di chuyển 10 bước**", "a forever block". */
function namesBlock(text: string, name: string): boolean {
    const fixed = (name.split("…").map((x) => x.trim()).find((x) => x.length > 1) ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return !!fixed && new RegExp(`(?<!\\p{L})(?:khối|blocks?)\\s+\\*{0,2}${fixed}(?!\\p{L})|(?<!\\p{L})${fixed}\\*{0,2}\\s+blocks?(?!\\p{L})`, "iu").test(text.normalize("NFC"));
}

export async function translateActivity(input: TranslateRequestT, signal?: AbortSignal) {
    const source = sourceOf(input);
    const other = newLanguage(input.target_language);
    const texts = slotsOf(structuredClone(input.activity), source, input.target_language).map((s) => s.value);
    const isBlocks = input.activity.type === "BLOCK_STAGE" || input.activity.type === "BLOCK_JR";
    const allNames = isBlocks ? blockNamePairs(blocksOf(input.activity.type as "BLOCK_STAGE" | "BLOCK_JR", input.activity.content), input.target_language, source) : [];
    const isSpelling = input.activity.type === "FILL_BLANK" && spellsWord(input.activity.content);
    // Bốn tiếng mới: chỉ gửi tên khối bài gọi đích danh; gửi hết thì model chen tên khối vào câu thường ("se moverá Forever", đo 29/12).
    const names = other ? allNames.filter(([from, to]) => texts.some((t) => namesBlock(t, from) || quotedTerms([{ source: from, target: to }], t).length)) : allNames;
    const data = {
        source_language: REPLY_LANGUAGE_NAME[source],
        target_language: REPLY_LANGUAGE_NAME[input.target_language],
        activity_type: input.activity.type,
        // Lời giải gọi khối bằng tên in trên khối ở ngôn ngữ đích (bat-tr 12/12: "khối glide", "repeat forever" thay vì "forever").
        ...(names.length || (isBlocks && !other) ? { block_names: names } : {}),
        ...glossaryData(input.glossary, texts),
        texts: texts.map((t) => scrub(t)),
    };
    const messages: LlmMessage[] = [
        { role: "system", content: TRANSLATE_PROMPT },
        { role: "user", content: `<data type="translate_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>${other ? `\n${ADDRESS.learner[other]} ${LEARNED}${/^(?:CODE_|BLOCK_|APP_)/.test(input.activity.type) ? "" : ` ${NUMBERS[other]}`}${isSpelling ? ` The activity practises spelling or word forms; its sentences with blanks are not in "texts". Keep every quoted word, and the Vietnamese names "dấu hỏi", "dấu ngã", "dấu sắc", "dấu huyền", "dấu nặng", exactly as written.` : ""}${names.length ? blockNote(other) : ""}` : ""}` },
    ];
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    let lastOutput = "";
    // Bài lượt đầu chỉ thiếu thuật ngữ glossary: lượt làm lại hỏng thì trả bài này (không để luật mềm biến bài đúng thành 422).
    let firstTry: { activity: ActivityIn; list: string[]; model: string } | null = null;
    const done = (activity: ActivityIn, list: string[], model: string) => {
        const glossaryMissed = texts.filter((t, i) => glossaryMisses(input.glossary, t, list[i]!).length).length;
        if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
        // Hỏng cả hai lượt thì không lưu: bấm dịch lại phải được bản mới.
        if (!other || !halfTranslated(input.activity, activity).length) cache.set(keyOf(input), { translations: list, model, glossaryMissed });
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
            const activity = applyTranslations(input.activity, translations, input.target_language, source);
            const list = (translations as string[]).map((t) => t.trim());
            // Glossary là luật mềm: lượt đầu thiếu thuật ngữ thì làm lại; lượt cuối vẫn thiếu thì nhận bài, đếm vào glossary_missed.
            const missing = texts.flatMap((t, i) => {
                const problem = glossaryProblem(input.glossary, t, list[i]!);
                return problem ? [`translations[${i}] ${problem}`] : [];
            });
            // Lời giải là chỗ văn xuôi dài nhất: sai tiếng hay sai xưng hô thì cũng làm lại một lần.
            const why = input.activity.content.explanation;
            // "7 × 8 = 56", "My cat is very small." trong ngoặc: không có chữ để xét.
            const said = other && typeof why === "string" && (withoutQuotes(why).match(/\p{L}{2,}/gu) ?? []).length > 3 ? list.at(-1)!.replace(/dấu (?:hỏi|ngã|sắc|huyền|nặng)/giu, "") : "";
            const spoken = other && said && (wrongLanguage(said, other) ?? wrongAddress(said, other, "learner"));
            if (other) missing.push(...halfTranslated(input.activity, activity));
            if (spoken) missing.push(`translations[${list.length - 1}]: ${spoken}`);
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

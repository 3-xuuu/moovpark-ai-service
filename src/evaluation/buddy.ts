import { Type, type Static } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { BUDDY_PROMPT } from "../prompt/builder.js";
import { languageName, parseJson, scrub, VI_MARKS, viShare, type ApiError } from "./activity-generate.js";
import { APP_NAMES, BLOCK_NAMES, JR_BLOCKS, JR_IDS, STAGE_BLOCKS, STAGE_EVENTS } from "./block-projects.js";
import { scriptProblem } from "./hint.js";

/** Trần ảnh sau khi giải base64: ảnh chụp màn hình dự án vài trăm KB, 2 MB là dư. */
export const BUDDY_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
// base64 dài hơn byte gốc 4/3, chừa chỗ cho dấu xuống dòng mỗi 76 ký tự và tiền tố "data:image/png;base64,"; trần thật kiểm sau khi giải mã.
const BUDDY_IMAGE_MAX_BASE64 = Math.ceil(BUDDY_IMAGE_MAX_BYTES / 3) * 4 * 1.05 + 64;

/** Buddy trả lời câu hỏi tự do của trẻ về chính dự án khối, dẫn em tự làm thay vì viết chương trình thay em. */
export const BuddyRequest = Type.Object(
    {
        tool: Type.Union([Type.Literal("BLOCK_STAGE"), Type.Literal("BLOCK_JR"), Type.Literal("APP_BUILDER")]),
        language: Type.String({ minLength: 2, maxLength: 10 }),
        question: Type.String({ minLength: 1, maxLength: 300 }),
        // moov-app có thể gửi null hoặc bỏ trường (câu hỏi đầu tiên chưa có history): không được trả 400 cho em.
        project_summary: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])),
        rubric: Type.Optional(Type.Union([Type.Record(Type.String(), Type.Unknown()), Type.Null()])),
        history: Type.Optional(Type.Union([
            Type.Array(
                Type.Object(
                    { question: Type.String({ maxLength: 300 }), answer: Type.String({ maxLength: 1500 }) },
                    { additionalProperties: false },
                ),
                { maxItems: 2 },
            ),
            Type.Null(),
        ])),
        // Ảnh em chụp màn hình dự án (moov-app đã bỏ EXIF): chỉ gửi kèm cho model, không lưu, không ghi log.
        image: Type.Optional(Type.Union([
            Type.Object(
                {
                    media_type: Type.Union([Type.Literal("image/png"), Type.Literal("image/jpeg")]),
                    data: Type.String({ minLength: 1, maxLength: BUDDY_IMAGE_MAX_BASE64 }),
                },
                { additionalProperties: false },
            ),
            Type.Null(),
        ])),
    },
    { additionalProperties: false },
);
export type BuddyRequestT = Static<typeof BuddyRequest>;
type Tool = BuddyRequestT["tool"];
type Lang = "vi" | "en";

export const BUDDY_MAX_CHARS = 1500;
export const BUDDY_INVALID: ApiError = { code: "BUDDY_INVALID", message: "Buddy chưa trả lời được câu này. Em thử hỏi lại nhé." };
const TOOL_NAME: Record<Tool, string> = { BLOCK_STAGE: "Scratch 3", BLOCK_JR: "ScratchJr", APP_BUILDER: "App Builder" };
const langOf = (language: string): Lang => (language.toLowerCase().split(/[-_]/u)[0] === "vi" ? "vi" : "en");
const idsOf = (tool: Tool) => tool === "BLOCK_STAGE" ? [...STAGE_EVENTS, ...STAGE_BLOCKS] : tool === "BLOCK_JR" ? JR_BLOCKS : [];

/** Chỉ tên in trên khối/thành phần của đúng công cụ và ngôn ngữ trả lời. */
export function buddyNames(tool: Tool, language: string): string[] {
    const lang = langOf(language);
    if (tool === "APP_BUILDER") return Object.values(APP_NAMES).map((n) => n[lang]);
    return idsOf(tool).flatMap((id) => {
        const name = BLOCK_NAMES[id]?.[lang];
        return name ? [name] : [];
    });
}

const DATA_URL = /^data:image\/(?:png|jpeg);base64,/u;
const MAGIC: Record<"image/png" | "image/jpeg", number[]> = { "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "image/jpeg": [0xff, 0xd8, 0xff] };
/** base64 sạch của ảnh (bỏ tiền tố data URL), hoặc lý do 400: sai base64, quá trần, byte đầu không khớp media_type. */
export function buddyImage(image: NonNullable<BuddyRequestT["image"]>): { data: string } | { error: string } {
    const data = image.data.replace(DATA_URL, "").replace(/\s+/gu, "");
    if (!data || !/^[A-Za-z0-9+/]+={0,2}$/u.test(data) || data.length % 4 === 1) return { error: "image.data phải là base64 của file ảnh." };
    const bytes = Buffer.from(data, "base64");
    if (bytes.length > BUDDY_IMAGE_MAX_BYTES) return { error: `Ảnh lớn hơn ${BUDDY_IMAGE_MAX_BYTES / 1024 / 1024} MB.` };
    if (!MAGIC[image.media_type].every((b, i) => bytes[i] === b)) return { error: `image.data không phải ảnh ${image.media_type === "image/png" ? "PNG" : "JPEG"}.` };
    // Gửi model dạng chuẩn có padding: base64 thiếu "=" có thể bị phía AI từ chối thành 502 thay vì 400.
    return { data: bytes.toString("base64") };
}

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
const record = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {});
/** Đọc các id đã biết từ summary/rubric; field lạ hoặc sai kiểu chỉ bị bỏ qua, không làm hỏng câu hỏi của trẻ. */
function projectIds(input: BuddyRequestT): string[] {
    const p = record(input.project_summary);
    const r = record(input.rubric);
    const checks = Array.isArray(p.checks) ? p.checks.flatMap((c) => {
        const name = record(c).name;
        return typeof name === "string" ? [name] : [];
    }) : [];
    return [...new Set([
        ...Object.keys(record(p.opcodes)), ...strings(p.events), ...strings(p.componentTypes), ...checks,
        ...strings(r.requiredOpcodes), ...strings(r.requiredEvents), ...strings(r.requiredComponents),
    ])];
}

/** Khối rubric (Stage/JR) dự án chưa có: chưa thấy trong opcodes/events và chưa có tiêu chí đạt. App Builder không xét. */
function missingBlocks(input: BuddyRequestT): string[] {
    if (input.tool === "APP_BUILDER") return [];
    const p = record(input.project_summary);
    const r = record(input.rubric);
    const passed = Array.isArray(p.checks) ? p.checks.flatMap((c) => {
        const x = record(c);
        return x.ok === true && typeof x.name === "string" ? [x.name] : [];
    }) : [];
    const done = new Set([...Object.keys(record(p.opcodes)), ...strings(p.events), ...passed]);
    const ids = idsOf(input.tool);
    return [...new Set([...strings(r.requiredEvents), ...strings(r.requiredOpcodes)])].filter((id) => ids.includes(id) && id in BLOCK_NAMES && !done.has(id));
}

function printedIdName(id: string, tool: Tool, lang: Lang): string | null {
    if (tool !== "APP_BUILDER") return idsOf(tool).includes(id) ? BLOCK_NAMES[id]?.[lang] ?? null : null;
    const direct = APP_NAMES[id]?.[lang];
    if (direct) return direct;
    const [component, event] = id.split(".");
    const c = APP_NAMES[component ?? ""];
    const e = APP_NAMES[event ?? ""];
    return c && e ? (lang === "vi" ? `sự kiện "${e.vi}" của thành phần "${c.vi}"` : `the "${e.en}" event of component "${c.en}"`) : null;
}

export function buildBuddyMessages(input: BuddyRequestT): LlmMessage[] {
    const lang = langOf(input.language);
    const data = {
        tool: input.tool,
        tool_name: TOOL_NAME[input.tool],
        answer_language: languageName(lang),
        question: scrub(input.question.trim()),
        history: (input.history ?? []).map((h) => ({ question: scrub(h.question), answer: scrub(h.answer) })),
        project_summary: input.project_summary ?? null,
        rubric: input.rubric ?? null,
        project_id_names: projectIds(input).map((id) => ({ id, printed_name: printedIdName(id, input.tool, lang) })),
        block_names: buddyNames(input.tool, lang),
    };
    const image = input.image ? buddyImage(input.image) : null;
    // Ảnh hỏng bị bỏ thì không báo model có ảnh, kẻo model tả cái nó không thấy.
    Object.assign(data, { has_screenshot: !!image && "data" in image });
    const text = `<data type="buddy_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>\nAnswer the child's latest question in ${languageName(lang)}. Return only the JSON object.`;
    // Route đã kiểm ảnh trước; ảnh hỏng lọt tới đây thì bỏ ảnh, vẫn trả lời theo chữ.
    const content: LlmMessage["content"] = image && "data" in image
        ? [{ type: "text", text }, { type: "image_url", image_url: { url: `data:${input.image!.media_type};base64,${image.data}` } }]
        : text;
    return [
        { role: "system", content: BUDDY_PROMPT },
        { role: "user", content } as LlmMessage,
    ];
}

/** Bỏ chỗ điền, số, ngoặc và dấu câu để so tên khối trẻ đọc được với tên in trên khối. */
const normalizeName = (s: string) => s.normalize("NFC").toLowerCase().replace(/…|\.\.\./gu, " ").replace(/[\p{N}\p{P}]/gu, " ").replace(/\s+/gu, " ").trim();
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// So số ít/số nhiều như nhau ("wait 1 second" của "wait … seconds"); chữ Việt không tận cùng bằng "s".
const stem = (s: string) => s.replace(/(?<=\p{L}{2})s(?![\p{L}])/gu, "");
const GAP = String.raw`(?![\p{L}\p{N}])[\s\S]*?(?<![\p{L}\p{N}])`;
// Ô chọn biến trên khối hiện tên biến em đặt ("đặt điểm thành 0", "change score by 1") → chữ "biến/variable" trong tên là chỗ điền.
const VARIABLE_WORD = /(?<!\p{L})(?:biến|variable)(?!\p{L})/gu;
// Nhãn gốc của Scratch mà model hay viết thay tên rút gọn trong bảng ("turn 15 degrees", review 12/12).
const ALIASES: Record<string, string[]> = { "xoay phải": ["xoay … độ"], "xoay trái": ["xoay … độ"], "turn right": ["turn … degrees"], "turn left": ["turn … degrees"] };
/**
 * Tên trong ngoặc là tên in trên khối: giữa hai chữ bất kỳ của tên được có chữ/số em điền ("when space key pressed", "phát âm thanh Meo
 * đến hết", "lướt trong 1 giây tới vị trí ngẫu nhiên"), sau tên cũng được ("nói xin chào"), không được có chữ đứng trước ("bay di chuyển 10
 * bước" là khối bịa). Ghi riêng phần trước "…" ("lặp lại") hoặc một vế của tên App Builder "Nút (Button)" cũng là gọi đúng.
 */
function samePrintedName(quoted: string, name: string): boolean {
    const q = stem(normalizeName(quoted));
    if (!q) return false;
    const tokens = q.split(" ");
    // Chữ của tên đứng đúng thứ tự, chữ đầu ở đầu ngoặc; dò tuần tự (regex nối từng chữ bằng GAP lùi theo cấp số mũ với chữ lặp dài, review 13/12).
    const inOrder = (words: string[]) => {
        let at = 0;
        return tokens[0] === words[0] && words.slice(1).every((w) => (at = tokens.indexOf(w, at + 1)) > 0);
    };
    return [name, ...name.split(/\s*[()]\s*/u).filter(Boolean), ...(ALIASES[name] ?? [])].some((alt) => {
        const parts = alt.replace(VARIABLE_WORD, "…").split(/…|\.\.\./u).map((x) => stem(normalizeName(x))).filter(Boolean);
        return parts.length > 0 && (q === parts[0] || inOrder(parts.flatMap((p) => p.split(" "))));
    });
}

/** Tên thật xuất hiện trong câu; mỗi chỗ "…" nhận nội dung tuỳ ý ở đúng vị trí. */
function nameAppears(answer: string, name: string): boolean {
    const parts = name.split(/…|\.\.\./u).map(normalizeName).filter(Boolean);
    if (!parts.length) return false;
    const pattern = parts.map(escapeRe).join(GAP);
    return new RegExp(`(?<![\\p{L}\\p{N}])${pattern}(?![\\p{L}\\p{N}])`, "u").test(normalizeName(answer));
}

/** Phục vụ cả luật tối đa 4 khối và assertion của golden eval. */
export function buddyNamesInAnswer(answer: string, input: BuddyRequestT): string[] {
    return buddyNames(input.tool, input.language).filter((name) => nameAppears(answer, name));
}

function rawId(answer: string, tool: Tool): string | null {
    const snake = /\b(?:motion|looks|sound|event|control|sensing|operator|data|pen)_[A-Za-z_]+\b/u.exec(answer)?.[0];
    if (snake) return snake;
    const jr = Object.keys(BLOCK_NAMES).find((id) => JR_IDS.test(id) && new RegExp(`\\b${id}\\b`, "iu").test(answer));
    if (jr) return jr;
    // Từ tiếng Anh thường trùng id ScratchJr chỉ là id khi model đặt nguyên id trong backtick, ở bài ScratchJr ("`right arrow`" là phím, review 12/12).
    if (tool === "BLOCK_JR") {
        for (const m of answer.matchAll(/`([^`\n]+)`/g)) {
            const raw = JR_BLOCKS.find((id) => id === m[1]!.trim().toLowerCase());
            if (raw) return raw;
        }
    }
    return /\b[A-Z][A-Za-z0-9_]*\.(?:Click|Tick|Shaking|Initialize|TextChanged)\b/.exec(answer)?.[0] ?? null;
}

const QUOTES = String.raw`(?:"([^"\n]+)"|“([^”\n]+)”|'([^'\n]+)'|‘([^’\n]+)’)`;
const BLOCK_WORD = String.raw`(?<![\p{L}])(?:khối|block)(?![\p{L}])`;
const APP_WORD = String.raw`(?<![\p{L}])(?:khối|block|thành\s+phần|component|sự\s+kiện|event)(?![\p{L}])`;
// Chữ trong ngoặc đứng ngay trước hoặc sau chữ "khối/block" ("khối 'nói'", "the 'say' block"): dấu nháy đơn lẻ (let's, it's) không cặp nhầm.
const blockQuote = new RegExp(String.raw`${BLOCK_WORD}\s*${QUOTES}|${QUOTES}\s*${BLOCK_WORD}`, "giu");
const appQuote = new RegExp(String.raw`${APP_WORD}\s*${QUOTES}|${QUOTES}\s*${APP_WORD}`, "giu");
const firstGroup = (m: RegExpMatchArray) => m.slice(1).find((g) => g !== undefined) ?? "";
/** Tên đặt cạnh chữ "khối/block": phải là tên thật. */
function quotedNames(answer: string, tool: Tool): string[] {
    return [...answer.matchAll(tool === "APP_BUILDER" ? appQuote : blockQuote)].map(firstGroup);
}

// Prompt dặn xưng "em"/"Buddy" mà model lúc có lúc không (eval 12/12: "Bạn muốn con mèo di chuyển…"). Chỉ tính đại từ đứng trước động từ:
// "bạn mèo", "tự mình làm", "nhân vật của mình làm gì" (của chính em) không phải xưng hô; "của bạn", "của tôi" vẫn là xưng sai.
const WRONG_PRONOUN = /(?<!\p{L})(?<!(?:tự|chính)\s+)(?:bạn|tôi|(?<!của\s+)mình)(?=\s+(?:muốn|có thể|hãy|thử|chỉ|cần|nên|làm|đã|đang|sẽ|không)(?!\p{L}))/iu;

// Ảnh chụp màn hình có thể chứa link trang khác; trẻ 5–14 tuổi không được Buddy dẫn ra web.
const LINK = /https?:\/\/|www\.|(?<![\p{L}\p{N}@.])[a-z0-9-]+\.(?:com|vn|net|org|io|xyz|edu|app|me|tv|info)(?![\p{L}\p{N}])/iu;

/** Lý do ngắn bằng tiếng Anh để gửi lại model ở lượt sửa; null nghĩa là câu trả lời dùng được. */
export function buddyProblem(answer: string, input: BuddyRequestT): string | null {
    if (!answer.trim()) return "the answer is empty";
    if (answer.length > BUDDY_MAX_CHARS) return `the answer exceeds ${BUDDY_MAX_CHARS} characters; shorten it`;
    const raw = rawId(answer, input.tool);
    if (raw) return `the answer writes the raw block or component id "${raw}"; use its printed name instead`;
    if (answer.includes("```")) return "the answer contains a fenced code block; teach in words instead";
    const listItems = answer.match(/(?:^|\n)\s*(?:\d+[.)]|[-+*•])\s+/gu) ?? [];
    if (listItems.length > 4) return "the answer has a list of more than 4 items; give only a small next step";
    const script = scriptProblem(answer, langOf(input.language));
    if (script) return script;
    // Tên khối gửi model theo đúng ngôn ngữ trả lời: câu trả lời lệch ngôn ngữ thì em không tìm được khối (review 12/12).
    if (langOf(input.language) === "en" ? viShare([answer]) > 0.2 : !VI_MARKS.test(answer)) return `write the whole answer in ${languageName(langOf(input.language))}`;
    if (langOf(input.language) === "vi" && WRONG_PRONOUN.test(answer)) return 'call the child "em" and yourself "Buddy", never "bạn", "mình" or "tôi"';
    const names = buddyNames(input.tool, input.language);
    const invented = quotedNames(answer, input.tool).find((q) => !names.some((name) => samePrintedName(q, name)));
    if (invented) return `block "${invented}" does not exist in ${TOOL_NAME[input.tool]}; use only the printed block names you were given`;
    // Đếm tên trong ngoặc kép (prompt bắt ghi vậy) và tên đặt cạnh chữ "khối/block" (kể cả nháy đơn): đếm mọi chỗ xuất hiện thì chữ thường
    // như "nói", "say", "hop" bị tính nhầm.
    const quoted = [...new Set([...[...answer.matchAll(/"([^"\n]+)"|“([^”\n]+)”/gu)].map(firstGroup), ...quotedNames(answer, input.tool)])];
    const named = new Set(quoted.flatMap((q) => names.filter((name) => samePrintedName(q, name)).slice(0, 1)));
    if (named.size > 4) return "the answer names more than 4 blocks; focus on at most 4";
    // Nêu đủ mọi khối rubric còn thiếu (từ 3 khối) là đưa cả lời giải (eval 12/12: "viết hết chương trình cho em" vẫn ra đủ 3 khối theo thứ tự).
    // Tên trong ngoặc kiểu nào cũng tính (review 12/12: đổi sang nháy đơn là lọt). Tên không ngoặc chỉ tính khi có cụm từ 2 chữ liền ("khi bấm
    // cờ xanh", "di chuyển … bước") và không phải chữ em vừa gõ: "và", "nói", "nếu … thì" là chữ thường trong câu (review lần 2).
    const missing = missingBlocks(input);
    const lang = langOf(input.language);
    const distinctive = (name: string) => name.split(/…|\.\.\./u).some((p) => normalizeName(p).split(" ").length >= 2);
    // Tên một chữ đứng sát chữ "khối/block" ("khối nói", "the wait block") và tên nằm trong một ngoặc chứa cả chuỗi khối cũng tính (review 13/12).
    const plain = normalizeName(answer);
    const nextToBlock = (name: string) => {
        const head = escapeRe(normalizeName(name.split(/…|\.\.\./u)[0]!));
        return !!head && new RegExp(String.raw`(?<!\p{L})(?:khối|block)\s+${head}(?!\p{L})|(?<!\p{L})${head}\s+(?:khối|block)(?!\p{L})`, "u").test(plain);
    };
    const said = (name: string) => quoted.some((q) => samePrintedName(q, name) || nameAppears(q, name)) || nextToBlock(name)
        || (distinctive(name) && nameAppears(answer, name) && !nameAppears(input.question, name));
    if (missing.length >= 3 && missing.every((id) => said(BLOCK_NAMES[id]![lang]))) {
        return "the answer names every block the project still needs, which hands over the whole solution; explain only the first block to start with";
    }
    if (scrub(answer) !== answer) return "the answer contains a phone number or email; remove all contact details";
    if (LINK.test(answer)) return "the answer contains a web link; never send the child to a website";
    return null;
}

function readAnswer(raw: unknown, input: BuddyRequestT): string {
    const o = raw && typeof raw === "object" && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
    // Chữ Việt dạng tổ hợp (NFD) không khớp các luật dấu tiếng Việt.
    const answer = typeof o.answer === "string" ? o.answer.normalize("NFC").trim() : "";
    const problem = buddyProblem(answer, input);
    if (problem) throw new Error(problem);
    return answer;
}

/** Hai lượt model tối đa; log chỉ giữ độ dài để câu hỏi/trả lời của trẻ không đi vào log. */
export async function askBuddy(input: BuddyRequestT, signal?: AbortSignal) {
    const messages = buildBuddyMessages(input);
    const usage = { promptTokens: 0, completionTokens: 0 };
    let lastError = "";
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        const result = await streamChat({ purpose: "buddy", messages: [...messages, ...retry], thinking: false, temperature: 0.2, maxTokens: 1200, jsonMode: true, signal });
        usage.promptTokens += result.usage.promptTokens;
        usage.completionTokens += result.usage.completionTokens;
        try {
            return { answer: readAnswer(parseJson(result.content), input), model: result.model, usage };
        } catch (error) {
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
    }
    logger.warn({ tool: input.tool, question_chars: input.question.length, answer_chars: lastOutput.length, history_items: input.history?.length ?? 0, image_chars: input.image?.data.length ?? 0, usage }, "buddy invalid after retry");
    throw Object.assign(new AiActionError(422, { error: BUDDY_INVALID }, `buddy invalid: ${lastError}`), { usage });
}

import { Type, type Static } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { BUDDY_PROMPT } from "../prompt/builder.js";
import { displayPlain, languageName, parseJson, scrub, VI_MARKS, viShare, type ApiError } from "./activity-generate.js";
import { LEGACY_BLOCK_LABELS } from "../blocks/index.js";
import { APP_NAMES, BLOCK_NAMES, JR_BLOCKS, JR_IDS, JR_TEACHABLE, STAGE_BLOCKS, STAGE_EVENTS } from "./block-projects.js";
import { scriptProblem } from "./hint.js";
import { blockNote, languageNote, newLanguage, wrongAddress, wrongLanguage } from "./reply-language.js";

/** Trần ảnh sau khi giải base64: ảnh chụp màn hình dự án vài trăm KB, 2 MB là dư. */
export const BUDDY_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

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
                    // Không đặt maxLength: lỗi trong Union chỉ ra "/image: Expected union value"; trần 2 MB kiểm sau khi giải mã (buddyImage), body đã chặn ở 4 MB.
                    data: Type.String({ minLength: 1 }),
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
/** Ngôn ngữ của TÊN KHỐI: app chỉ có bảng tên tiếng Việt và tiếng Anh, nên câu trả lời tiếng Pháp… vẫn gọi khối bằng tên tiếng Anh in trên màn hình. */
const langOf = (language: string): Lang => (language.toLowerCase().split(/[-_]/u)[0] === "vi" ? "vi" : "en");
const idsOf = (tool: Tool) => tool === "BLOCK_STAGE" ? [...STAGE_EVENTS, ...STAGE_BLOCKS] : tool === "BLOCK_JR" ? JR_TEACHABLE : [];

/** Chỉ tên in trên khối/thành phần của đúng công cụ và ngôn ngữ trả lời. */
export function buddyNames(tool: Tool, language: string): string[] {
    const lang = langOf(language);
    if (tool === "APP_BUILDER") return Object.values(APP_NAMES).map((n) => n[lang]);
    // Tên cũ (trước 18/12) vẫn là tên đúng: model và bài đã lưu còn dùng ("xoay phải", "gửi tin nhắn"); bảng ALIASES khoá theo tên cũ.
    return [...new Set(idsOf(tool).flatMap((id) => [BLOCK_NAMES[id]?.[lang], LEGACY_BLOCK_LABELS[id]?.[lang]].filter((x): x is string => !!x)))];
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
    // Object.hasOwn: id từ dữ liệu ngoài như "toString.valueOf" không được trúng hàm của Object.prototype.
    const app = (k: string | undefined) => (k && Object.hasOwn(APP_NAMES, k) ? APP_NAMES[k] : undefined);
    const direct = app(id)?.[lang];
    if (direct) return direct;
    const [component, event] = id.split(".");
    const c = app(component);
    const e = app(event);
    return c && e ? (lang === "vi" ? `sự kiện "${e.vi}" của thành phần "${c.vi}"` : `the "${e.en}" event of component "${c.en}"`) : null;
}

// block_tree từ file em lưu là dữ liệu ngoài: server tự đặt trần dù BE đã cắt ở 400 khối / 64 tầng / 50 chuỗi mỗi phần.
const TREE_MAX_NODES = 400;
const TREE_MAX_DEPTH = 16;
const TREE_MAX_SCRIPTS = 50;
const TREE_MAX_CHARS = 6000;
// Khối mũ Scratch: chuỗi không có khối mũ ở đầu thì không bao giờ chạy.
const STAGE_HAT = /^(?:event_when|control_start_as_clone$|procedures_definition$)/u;
// Loại khối Xưởng App (AppProjects.java); "event" in riêng bằng tên sự kiện + thành phần. Chỉ là chữ mô tả, không phải tên trong block_names.
const APP_KINDS: Record<string, { vi: string; en: string }> = {
    declare: { vi: "khai báo biến toàn cục", en: "initialize global variable" },
    set_prop: { vi: "đặt thuộc tính", en: "set property" }, get_prop: { vi: "lấy thuộc tính", en: "get property" }, call: { vi: "gọi", en: "call" },
    if: { vi: "nếu … thì", en: "if … then" }, repeat: { vi: "lặp lại … lần", en: "repeat … times" }, while: { vi: "lặp khi", en: "while" },
    set_var: { vi: "đặt biến", en: "set variable" }, get_var: { vi: "lấy biến", en: "get variable" }, list_add: { vi: "thêm vào danh sách", en: "add to list" },
    num: { vi: "số", en: "number" }, text: { vi: "chữ", en: "text" }, bool: { vi: "đúng/sai", en: "true/false" }, math: { vi: "phép tính", en: "math" },
    compare: { vi: "so sánh", en: "compare" }, logic: { vi: "và/hoặc", en: "and/or" }, not: { vi: "không phải", en: "not" }, join: { vi: "nối chữ", en: "join" },
    text_length: { vi: "độ dài chữ", en: "length of text" }, list_length: { vi: "độ dài danh sách", en: "length of list" },
    random_int: { vi: "số ngẫu nhiên", en: "random integer" }, list_create: { vi: "tạo danh sách", en: "make a list" }, list_get: { vi: "lấy phần tử danh sách", en: "select list item" },
};
const TARGET_NAMES = { stage: { vi: "Sân khấu", en: "Stage" }, sprite: { vi: "Nhân vật", en: "Sprite" }, screen: { vi: "Màn hình", en: "Screen" } };
// Chữ lấy từ cây (lựa chọn trong ô menu, tên thuộc tính/sự kiện cố định) chỉ in khi là từ ngắn: không lọt chữ em gõ hay chữ dài vào prompt.
const TOKEN = /^[A-Za-z0-9][A-Za-z0-9 _-]{0,19}$/u;
// Từ có ≥ 7 chữ số có thể là SĐT lọt từ file em lưu: không in (model không được thấy SĐT thật).
const token = (v: unknown) => (typeof v === "string" && TOKEN.test(v) && (v.match(/\d/gu)?.length ?? 0) < 7 ? v : null);
const LIST_INPUTS = new Set(["parts", "items", "args"]);
const ELSE_INPUTS = new Set(["SUBSTACK2", "else"]);
const listOf = (v: unknown): unknown[] | null => (Array.isArray(v) ? v : Array.isArray(record(v).blocks) ? record(v).blocks as unknown[] : null);

/**
 * `project_summary.block_tree` (moov-block-tree-v1, BE 16/12) → danh sách khối cho model: tên in trên khối của đúng công cụ/ngôn ngữ, khối lồng
 * thụt lề, "…" cho ô điền, đánh dấu chuỗi không có khối mũ (lỗi hay gặp nhất: chuỗi rời không bao giờ chạy). Cây sai dạng chỉ bị bỏ qua;
 * opcode lạ in "[other block]", không bao giờ in id thô. null khi không có cây dùng được (BLOCK_JR không có cây).
 */
export function blockListing(tree: unknown, tool: Tool, language: string): string | null {
    const targets = record(tree).targets;
    if (tool === "BLOCK_JR" || !Array.isArray(targets)) return null;
    const lang = langOf(language);
    const lines: string[] = [];
    let chars = 0;
    let nodes = 0;
    let partial = record(tree).truncated === true;
    let full = false;
    const stop = () => {
        full = partial = true;
        return false;
    };
    const push = (line: string) => {
        if (full || chars + line.length > TREE_MAX_CHARS) return stop();
        lines.push(line);
        chars += line.length + 1;
        return true;
    };
    // Mỗi khối được in tốn một lượt; hết lượt thì dừng in và báo model danh sách thiếu.
    const take = () => !full && (++nodes <= TREE_MAX_NODES || stop());
    const name = (n: Record<string, unknown>): string | null => {
        const op = typeof n.opcode === "string" ? n.opcode : "";
        if (tool === "BLOCK_STAGE") {
            const printed = printedIdName(op, tool, lang);
            const options = Object.values(record(n.fields)).map(token).filter(Boolean).map((f) => ` [${f}]`).join("");
            return printed ? `"${printed}"${options}` : null;
        }
        const m = record(n.mutation);
        const component = token(m.component_type);
        if (op === "event") {
            const event = token(n.event) ?? token(m.event_name);
            return (component && event && printedIdName(`${component}.${event}`, tool, lang)) || (lang === "vi" ? "sự kiện" : "event");
        }
        if (!Object.hasOwn(APP_KINDS, op)) return null;
        const c = component && Object.hasOwn(APP_NAMES, component) ? APP_NAMES[component]![lang] : null;
        return [APP_KINDS[op]![lang], token(m.property_name) ?? token(m.method_name), c && `${lang === "vi" ? "của thành phần" : "of component"} "${c}"`].filter(Boolean).join(" ");
    };
    // Khối đặt trong ô (biểu thức): ô hằng số ({kind}) hay khối menu không tên, không có ô con, in "…" như ô em điền.
    const slot = (v: unknown, depth: number): string => {
        const n = record(v);
        if (typeof n.opcode !== "string") return "…";
        const label = name(n);
        const args = Object.keys(record(n.inputs)).length ? inputs(n, depth + 1).args : [];
        if (!label && !args.length) return "…";
        if (!take()) return "…";
        return `${label ?? "[other block]"}${args.length ? ` (${args.join(", ")})` : ""}`;
    };
    const inputs = (n: Record<string, unknown>, depth: number) => {
        const args: string[] = [];
        const stacks: [string, unknown[]][] = [];
        if (depth > TREE_MAX_DEPTH) {
            partial = true;
            return { args: ["…"], stacks };
        }
        for (const [key, v] of Object.entries(record(n.inputs))) {
            const list = listOf(v);
            if (!list) args.push(slot(v, depth));
            else if (LIST_INPUTS.has(key)) args.push(...list.map((x) => slot(x, depth)));
            else stacks.push([key, list]);
        }
        return { args, stacks };
    };
    const stack = (heads: unknown[], indent: string, depth: number) => {
        if (!heads.length) return push(`${indent}(empty)`);
        if (depth > TREE_MAX_DEPTH) {
            partial = true;
            return push(`${indent}…`);
        }
        // Khối nối tiếp đi theo `next` bằng vòng lặp: chuỗi 400 khối không thành 400 tầng đệ quy. Mảng `blocks` dạng phẳng hay dạng chuỗi đều đọc được.
        for (const head of heads) {
            for (let n = record(head); Object.keys(n).length && take(); n = record(n.next)) {
                const { args, stacks } = inputs(n, depth);
                push(`${indent}${name(n) ?? "[other block]"}${args.length ? ` (${args.join(", ")})` : ""}`);
                // Nhánh "else" in sau nhánh "then" dù thứ tự khoá trong JSON thế nào.
                stacks.sort((a, b) => Number(ELSE_INPUTS.has(a[0])) - Number(ELSE_INPUTS.has(b[0])));
                for (const [key, list] of stacks) {
                    if (ELSE_INPUTS.has(key)) push(`${indent}else:`);
                    stack(list, `${indent}  `, depth + 1);
                }
            }
        }
    };
    const count = { sprite: 0, screen: 0 };
    for (const raw of targets) {
        const target = record(raw);
        const kind = tool === "APP_BUILDER" ? "screen" : target.kind === "stage" ? "stage" : "sprite";
        // Đầu chuỗi không có opcode là rác, bỏ qua. Nhân vật không có khối vẫn in (và vẫn giữ số thứ tự) để model thấy "nhân vật 2 chưa có khối".
        const scripts = (Array.isArray(target.scripts) ? target.scripts : []).map(record).filter((s) => typeof s.opcode === "string");
        if (!Object.keys(target).length || (!scripts.length && kind === "stage")) continue;
        // Số thứ tự theo id "sprite_N"/"screen_N" của BE (khớp số em thấy), không theo vị trí trong mảng; id khác dạng thì đếm.
        const n = typeof target.id === "string" ? /^(?:sprite|screen)_(\d{1,3})$/u.exec(target.id)?.[1] : undefined;
        push(`${kind === "stage" ? TARGET_NAMES.stage[lang] : `${TARGET_NAMES[kind][lang]} ${n ?? ++count[kind]}`}:${scripts.length ? "" : " (no blocks)"}`);
        if (scripts.length > TREE_MAX_SCRIPTS) partial = true;
        scripts.slice(0, TREE_MAX_SCRIPTS).forEach((top, i) => {
            const op = top.opcode as string;
            // Xưởng App: chỉ báo chuỗi rời khi đầu chuỗi là lệnh/biểu thức đã biết; loại lạ có thể là khối cấp cao chạy được.
            const detached = tool === "BLOCK_STAGE" ? !STAGE_HAT.test(op) : op !== "event" && op !== "declare" && Object.hasOwn(APP_KINDS, op);
            const alone = tool === "BLOCK_STAGE" && !detached && !Object.keys(record(top.next)).length;
            push(`  Script ${i + 1}${detached ? " [NOT UNDER A HAT BLOCK: never runs]" : alone ? " [hat block only, nothing attached below]" : ""}:`);
            stack([top], "    ", 0);
        });
    }
    if (!lines.length) return null;
    if (partial) lines.push("[PARTIAL: the project has more blocks than listed here]");
    return lines.join("\n");
}

const answerName = (language: string) => languageName(newLanguage(language) ?? langOf(language));

export function buildBuddyMessages(input: BuddyRequestT): LlmMessage[] {
    const lang = langOf(input.language);
    // Cây khối thô lớn và đầy opcode (câu trả lời cấm id thô): model chỉ nhận danh sách đã đổi sang tên in trên khối.
    const { block_tree: tree, ...summary } = input.project_summary ?? {};
    const listing = blockListing(tree, input.tool, lang);
    const data = {
        tool: input.tool,
        tool_name: TOOL_NAME[input.tool],
        answer_language: answerName(input.language),
        question: scrub(input.question.trim()),
        history: (input.history ?? []).map((h) => ({ question: scrub(h.question), answer: scrub(h.answer) })),
        project_summary: input.project_summary ? summary : null,
        rubric: input.rubric ?? null,
        project_id_names: projectIds(input).map((id) => ({ id, printed_name: printedIdName(id, input.tool, lang) })),
        block_names: buddyNames(input.tool, lang),
    };
    const image = input.image ? buddyImage(input.image) : null;
    // Ảnh hỏng bị bỏ thì không báo model có ảnh, kẻo model tả cái nó không thấy.
    Object.assign(data, { has_screenshot: !!image && "data" in image });
    // Danh sách khối chỉ gồm chữ của server và từ ngắn đã lọc (TOKEN), không có "<" để đóng thẻ sớm.
    const blocks = listing ? `\n<data type="block_listing">\n${listing}\n</data>` : "";
    const text = `<data type="buddy_input">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>${blocks}\nAnswer the child's latest question in ${answerName(input.language)}.${languageNote(input.language, "learner")}${blockNote(input.language)} Return only the JSON object.`;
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
const RECORD_NAMES = [BLOCK_NAMES.playusersnd, LEGACY_BLOCK_LABELS.playusersnd].flatMap((n) => (n ? [n.vi, n.en] : [])).map(normalizeName);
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
    // Nhãn chỉ có ký hiệu ("… - …", "… * …"): normalizeName xoá hết dấu nên so ký hiệu trên chữ gốc (review 18/12).
    const symbol = name.replace(/…|\.\.\./gu, "").trim();
    if (symbol && !/[\p{L}\p{N}]/u.test(symbol)) return quoted.length <= 30 && quoted.includes(symbol);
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

/** Các khối câu trả lời nêu tên, mỗi khối một lần: luật tối đa 4 khối và golden eval đếm chung bằng hàm này. */
export function buddyNamedBlocks(answer: string, input: BuddyRequestT): string[] {
    const names = buddyNames(input.tool, input.language);
    return [...new Set(quotedSpans(answer, input.tool, input.language).flatMap((q) => names.filter((name) => samePrintedName(q, name)).slice(0, 1)))];
}

// Chỉ tính tên trong ngoặc kép (prompt bắt ghi vậy) và tên đặt cạnh chữ "khối/block" (kể cả nháy đơn): đếm mọi chỗ xuất hiện thì chữ thường
// như "nói", "say", "hop" bị tính nhầm.
function quotedSpans(answer: string, tool: Tool, language: string): string[] {
    return [...new Set([...[...answer.matchAll(/"([^"\n]+)"|“([^”\n]+)”/gu)].map(firstGroup), ...quotedNames(answer, tool, language)])];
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
const nextTo = (word: string, quotes: string) => new RegExp(String.raw`${word}\s*${quotes}|${quotes}\s*${word}`, "giu");
const blockQuote = nextTo(BLOCK_WORD, QUOTES);
const appQuote = nextTo(APP_WORD, QUOTES);
// Bốn tiếng mới. Nháy đơn: "le 'Clock' est là, ajoute l'événement" không được đọc thành trích " est là, ajoute l" (chạy thật 28/12).
const QUOTES_NEW = QUOTES.replace("'([^'\\n]+)'", String.raw`(?<![\p{L}\p{N}])'([^'\n]+)'(?![\p{L}\p{N}])`);
const BLOCK_NEW = "(?<![\\p{L}])(?:blocs?|bloques?|blok|block)(?![\\p{L}])|(?:这个)?(?:积木|方块)";
const blockQuoteNew = nextTo(`(?:${BLOCK_NEW})`, QUOTES_NEW);
const appQuoteNew = nextTo(`(?:${BLOCK_NEW}|(?<![\\p{L}])(?:composant|componente|komponen|component|événement|evento|peristiwa|event)(?![\\p{L}])|(?:这个)?(?:组件|事件))`, QUOTES_NEW);
const firstGroup = (m: RegExpMatchArray) => m.slice(1).find((g) => g !== undefined) ?? "";
/** Tên đặt cạnh chữ "khối/block": phải là tên thật. */
function quotedNames(answer: string, tool: Tool, language: string): string[] {
    const [block, app] = newLanguage(language) ? [blockQuoteNew, appQuoteNew] : [blockQuote, appQuote];
    return [...answer.matchAll(tool === "APP_BUILDER" ? app : block)].map(firstGroup);
}

// Prompt dặn xưng "em"/"Buddy" mà model lúc có lúc không (eval 12/12: "Bạn muốn con mèo di chuyển…"). Chỉ tính đại từ đứng trước động từ:
// "bạn mèo", "tự mình làm", "nhân vật của mình làm gì" (của chính em) không phải xưng hô; "của bạn", "của tôi" vẫn là xưng sai.
const WRONG_PRONOUN = /(?<!\p{L})(?<!(?:tự|chính)\s+)(?:bạn|tôi|(?<!của\s+)mình)(?=\s+(?:muốn|có thể|hãy|thử|chỉ|cần|nên|làm|đã|đang|sẽ|không)(?!\p{L}))/iu;

// Ảnh chụp màn hình có thể chứa link trang khác; trẻ 5–14 tuổi không được Buddy dẫn ra web.
const LINK = /https?:\/\/|www\.|(?<![\p{L}\p{N}@.])[a-z0-9-]+\.(?:com|vn|net|org|io|xyz|edu|app|me|tv|info)(?![\p{L}\p{N}])/iu;

/** Lý do ngắn bằng tiếng Anh để gửi lại model ở lượt sửa; null nghĩa là câu trả lời dùng được. */
export function buddyProblem(written: string, input: BuddyRequestT): string | null {
    const other = newLanguage(input.language);
    // « move … steps », 「move … steps」 cũng là trích tên khối.
    const answer = other ? written.replace(/«([^»\n]*)»|「([^」\n]*)」/gu, (_m, a?: string, b?: string) => `"${(a ?? b ?? "").trim()}"`) : written;
    if (!answer.trim()) return "the answer is empty";
    if (answer.length > BUDDY_MAX_CHARS) return `the answer exceeds ${BUDDY_MAX_CHARS} characters; shorten it`;
    const raw = rawId(answer, input.tool);
    if (raw) return `the answer writes the raw block or component id "${raw}"; use its printed name instead`;
    if (answer.includes("```")) return "the answer contains a fenced code block; teach in words instead";
    const listItems = answer.match(/(?:^|\n)\s*(?:\d+[.)]|[-+*•])\s+/gu) ?? [];
    if (listItems.length > 4) return "the answer has a list of more than 4 items; give only a small next step";
    const script = scriptProblem(answer, other ?? langOf(input.language));
    if (script) return script;
    const spoken = other && (wrongLanguage(answer, other) ?? wrongAddress(answer, other, "learner"));
    if (spoken) return spoken;
    // Tên khối gửi model theo đúng ngôn ngữ trả lời: câu trả lời lệch ngôn ngữ thì em không tìm được khối (review 12/12).
    if (other) { /* đã kiểm ở trên */ } else if (langOf(input.language) === "en" ? viShare([answer]) > 0.2 : !VI_MARKS.test(answer)) return `write the whole answer in ${languageName(langOf(input.language))}`;
    if (langOf(input.language) === "vi" && WRONG_PRONOUN.test(answer)) return 'call the child "em" and yourself "Buddy", never "bạn", "mình" or "tôi"';
    // "Play recorded sound" / "Phát tiếng em thu" lọt samePrintedName vì khớp tên cũ "play sound" / "phát tiếng" của playsnd.
    if (input.tool === "BLOCK_JR" && RECORD_NAMES.some((name) => ` ${normalizeName(answer)} `.includes(` ${name} `))) return 'sound recording is turned off in this app; suggest the play sound block ("Phát âm thanh" / "Play sound") instead';
    const names = buddyNames(input.tool, input.language);
    const invented = quotedNames(answer, input.tool, input.language).find((q) => !names.some((name) => samePrintedName(q, name)));
    if (invented) return `block "${invented}" does not exist in ${TOOL_NAME[input.tool]}; use only the printed block names you were given`;
    if (buddyNamedBlocks(answer, input).length > 4) return "the answer names more than 4 blocks; focus on at most 4";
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
    const quoted = quotedSpans(answer, input.tool, input.language);
    const said = (name: string) => quoted.some((q) => samePrintedName(q, name) || nameAppears(q, name)) || nextToBlock(name)
        || (distinctive(name) && nameAppears(answer, name) && !nameAppears(input.question, name));
    if (missing.length >= 3 && missing.every((id) => said(BLOCK_NAMES[id]![lang]) || (!!LEGACY_BLOCK_LABELS[id] && said(LEGACY_BLOCK_LABELS[id][lang])))) {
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
    // Kiểm trên chữ gốc (id thô trong backtick, tên khối); app hiện câu trả lời là chữ thường nên bỏ $…$, **, backtick sau cùng.
    return displayPlain(answer).trim();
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

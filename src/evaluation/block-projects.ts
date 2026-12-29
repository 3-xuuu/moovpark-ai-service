/**
 * Bài dự án khối (moov-app 10/12/2026, AI_SERVICE_YEU_CAU_SINH_BAI_VA_HINT.md mục 2): BLOCK_STAGE (Sân khấu Khối, Scratch 3 /
 * TurboWarp) và BLOCK_JR (Sân khấu Bé, ScratchJr). Học sinh tự dựng dự án; moov-app chấm bằng rubric đọc từ file em lưu.
 * AI chỉ viết đề + rubric. moov-app chỉ kiểm DẠNG chữ của opcode (ActivityCodec.checkStage/checkJr), opcode không có thật thì bài
 * không bao giờ đạt → ở đây chỉ nhận opcode trong danh sách cho phép.
 */

import { BLOCK_LABELS, JR_BLOCKS, LEGACY_BLOCK_LABELS, STAGE_BLOCKS, STAGE_EVENTS, courseBlockMentions } from "../blocks/index.js";
export { JR_BLOCKS, STAGE_BLOCKS, STAGE_EVENTS } from "../blocks/index.js";
// Sân khấu Bé của moov-app tắt thu âm (tools/jr-build moov-jr-shim.js): bài mới, gợi ý và Buddy không dùng khối "phát tiếng em thu".
// Đường chỉ đọc tên (dòng tên khối giáo viên chọn, dịch bài cũ) vẫn dùng JR_BLOCKS để bài đã có không hỏng.
export const JR_TEACHABLE = JR_BLOCKS.filter((id) => id !== "playusersnd");
// Live 20/12: chủ đề giáo viên ghi "thu âm" thì model vẫn chép "Thu âm giọng nói của em" vào đề dù rubric chỉ có "Phát âm thanh".
export const JR_OFF_FEATURE = /(?<![\p{L}])(?:thu(?:\s+lại)?\s+(?:âm|giọng|tiếng)|ghi(?:\s+lại)?\s+(?:âm|giọng)|ghi\s+lại\s+tiếng|tiếng\s+em\s+(?:thu|ghi)|camera|máy\s+ảnh|chụp\s+(?:ảnh|hình)|micro(?:phone)?(?!:)|record(?:ings?|ers?)|record(?:s|ed)?\s+(?:(?:your|my|a|the|his|her)\s+)?(?:own\s+)?(?:voice|sound|song)|take\s+a\s+(?:photo|picture))(?![\p{L}])/iu;

// Nhóm khối em bấm để tìm khối. Scratch 3 (TurboWarp): tên nhóm chuẩn, giáo trình công ty cũng gọi "phần Hiển thị"; ScratchJr: nút màu không có chữ.
// Model tự đặt tên nhóm thì bịa ("nhóm Văn bản" cho khối "nói", prod 16/12).
const STAGE_GROUPS: Record<string, { vi: string; en: string }> = {
    motion: { vi: "Chuyển động", en: "Motion" }, looks: { vi: "Hiển thị", en: "Looks" }, sound: { vi: "Âm thanh", en: "Sound" },
    event: { vi: "Sự kiện", en: "Events" }, control: { vi: "Điều khiển", en: "Control" }, sensing: { vi: "Cảm biến", en: "Sensing" },
    operator: { vi: "Các phép toán", en: "Operators" }, data: { vi: "Các biến số", en: "Variables" }, pen: { vi: "Bút vẽ", en: "Pen" },
};
const JR_GROUPS: [string[], { vi: string; en: string }][] = [
    [["onflag", "onclick", "ontouch", "onmessage", "message"], { vi: "nhóm khối màu vàng", en: "the yellow blocks" }],
    [["forward", "back", "up", "down", "right", "left", "home", "hop"], { vi: "nhóm khối màu xanh dương", en: "the blue blocks" }],
    [["say", "grow", "shrink", "same", "hide", "show"], { vi: "nhóm khối màu tím", en: "the purple blocks" }],
    [["playsnd", "playusersnd"], { vi: "nhóm khối màu xanh lá", en: "the green blocks" }],
    [["wait", "stopmine", "setspeed", "repeat"], { vi: "nhóm khối màu cam", en: "the orange blocks" }],
    [["endstack", "forever", "gotopage"], { vi: "nhóm khối màu đỏ", en: "the red blocks" }],
];
/** Nhóm chứa khối trên bảng khối của đúng công cụ; null khi không rõ (App Builder, opcode lạ). */
export function blockGroup(id: string, type: string): { vi: string; en: string } | null {
    if (type === "BLOCK_STAGE") return [...STAGE_EVENTS, ...STAGE_BLOCKS].includes(id) ? STAGE_GROUPS[id.split("_")[0]!] ?? null : null;
    if (type === "BLOCK_JR") return JR_GROUPS.find(([ids]) => ids.includes(id))?.[1] ?? null;
    return null;
}

/** Tên hiển thị của khối cho gợi ý (không in opcode thô cho trẻ). Khối vắng thì gợi ý nói theo đề. */
export const BLOCK_NAMES = BLOCK_LABELS;

/** Tên thành phần và sự kiện Xưởng App (App Inventor) cho gợi ý; tên gốc giữ trong ngoặc vì màn hình Xưởng App hiện tên đó. */
export const APP_NAMES: Record<string, { vi: string; en: string }> = {
    Button: { vi: "Nút (Button)", en: "Button" },
    Label: { vi: "Nhãn chữ (Label)", en: "Label" },
    Image: { vi: "Hình ảnh (Image)", en: "Image" },
    TextBox: { vi: "Ô nhập chữ (TextBox)", en: "TextBox" },
    HorizontalArrangement: { vi: "Khung xếp ngang (HorizontalArrangement)", en: "HorizontalArrangement" },
    VerticalArrangement: { vi: "Khung xếp dọc (VerticalArrangement)", en: "VerticalArrangement" },
    Sound: { vi: "Âm thanh (Sound)", en: "Sound" },
    Timer: { vi: "Đồng hồ hẹn giờ (Timer)", en: "Timer" },
    ShakeSensor: { vi: "Cảm biến lắc (ShakeSensor)", en: "ShakeSensor" },
    Screen: { vi: "Màn hình (Screen)", en: "Screen" },
    Click: { vi: "khi bấm", en: "when clicked" },
    Tick: { vi: "khi đồng hồ điểm", en: "when the timer ticks" },
    Shaking: { vi: "khi lắc máy", en: "when the phone is shaken" },
    Initialize: { vi: "khi mở màn hình", en: "when the screen opens" },
    TextChanged: { vi: "khi chữ thay đổi", en: "when the text changes" },
};

/** Trần minBlocks theo tuổi (gợi ý của moov-app): trẻ nhỏ làm dự án nhỏ. */
export const maxBlocksForAge = (age: number | null | undefined) => (age != null && age <= 7 ? 8 : age != null && age <= 12 ? 25 : 60);

type Raw = Record<string, unknown>;
const asObj = (v: unknown, field: string): Raw => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${field} must be an object`);
    return v as Raw;
};
function names(v: unknown, field: string, max: number, allowed: readonly string[], hint: string): string[] {
    if (v == null) return [];
    if (!Array.isArray(v) || v.length > max) throw new Error(`${field} must be a list of at most ${max} items`);
    const out = v.map((x) => {
        if (typeof x !== "string" || !allowed.includes(x)) throw new Error(`${field}: ${JSON.stringify(x)} is not allowed; ${hint}`);
        return x;
    });
    if (new Set(out).size !== out.length) throw new Error(`${field} has the same block twice`);
    return out;
}
function requiredOpcodes(v: unknown, allowed: readonly string[], hint: string): string[] {
    if (v == null) return [];
    if (!Array.isArray(v) || v.length > 20) throw new Error("rubric.requiredOpcodes must be a list of at most 20 items");
    const out = [...new Set(v.filter((x): x is string => typeof x === "string" && allowed.includes(x)))];
    if (!out.length && v.length) {
        const invalid = v.find((x) => typeof x !== "string" || !allowed.includes(x));
        throw new Error(`rubric.requiredOpcodes: ${JSON.stringify(invalid)} is not allowed; ${hint}`);
    }
    return out;
}
const int = (v: unknown, field: string, min: number, max: number) => {
    if (!Number.isInteger(v) || (v as number) < min || (v as number) > max) throw new Error(`${field} must be an integer ${min}-${max}`);
    return v as number;
};
/** minBlocks phản ánh đúng số khối bắt buộc, không lấy con số ước lượng của model. */
function minBlocks(required: number, age: number | null | undefined): number {
    const cap = maxBlocksForAge(age);
    // Nói rõ là đếm khối bắt buộc: "minBlocks is 11" khi model ghi minBlocks 8 thì model sửa minBlocks mãi không qua (dựng thử 23/12).
    if (required > cap) throw new Error(`the rubric requires ${required} different blocks, too many for learners aged ${age ?? "unknown"}: require at most ${cap} blocks in total (only the key blocks, or a smaller task)`);
    return required;
}
const lower = (s: string) => s.normalize("NFC").toLowerCase();
const FLAG = /cờ|flag/u;
const KEY = /phím|bàn phím|\bkey/u;
// Bấm vào nhân vật: bỏ cụm bấm cờ xanh trước; "chạm vào" ở Scratch 3 là hai nhân vật chạm nhau, không tính.
const FLAG_CLICK = /(?:bấm|nhấp|nhấn)(?:\s+chuột)?(?:\s+(?:vào|lên))?\s+(?:lá\s+)?cờ(?:\s+xanh)?|(?:lá\s+)?cờ(?:\s+xanh)?\s+được\s+(?:bấm|nhấp|nhấn)|\b(?:click|clicks|clicked|clicking|tap|taps|tapped|tapping)\s+(?:on\s+)?(?:the\s+)?green\s+flag|\bgreen\s+flag\s+(?:is\s+|was\s+)?(?:clicked|tapped)/gu;
const CLICK = /(?:bấm|nhấp|nhấn)(?:\s+chuột)?\s+(?:vào|lên)|được\s+(?:bấm|nhấp|nhấn)|\b(?:click|clicks|clicked|clicking|tap|taps|tapped|tapping)\b/u;
/** Khối mũ chỉ bắt buộc khi đề nói tới việc kích hoạt nó (prod 12/12: đề "khi Mèo chạm vào Bóng" mà rubric đòi "khi bấm vào nhân vật này"). */
const EVENT_WORDS: Record<string, [(t: string) => boolean, string]> = {
    event_whenflagclicked: [(t) => FLAG.test(t), "says to click the green flag"],
    event_whenkeypressed: [(t) => KEY.test(t), "mentions pressing a key"],
    event_whenthisspriteclicked: [(t) => CLICK.test(t.replace(FLAG_CLICK, " ")), "says to click the sprite"],
    event_whenbroadcastreceived: [(t) => /tin nhắn|thông điệp|tín hiệu|nhận\s+(?:được\s+)?tin(?!\p{L})|message|broadcast/u.test(t), "mentions a message"],
    event_whenbackdropswitchesto: [(t) => /phông|(?<!\p{L})(?:nền|cảnh)(?!\p{L})|backdrop|background|scene/u.test(t), "mentions the backdrop"],
    event_whentouchingobject: [(t) => /chạm|touch|đụng|va vào/u.test(t), "mentions touching"],
    control_start_as_clone: [(t) => /bản sao|nhân bản|clone/u.test(t), "mentions clones"],
};
// Chữ dặn đặt tên: "tên", "gọi/đặt … là" ngay trước tên, name/rename/call.
const NAMING = /(?<!\p{L})tên(?!\p{L})|(?<!\p{L})(?:gọi|đặt)(?!\p{L})[^.!?\n]{0,40}(?<!\p{L})là\s*$|\b(?:re)?named?\b|\bcall(?:ed|s)?\b/u;
/**
 * Đề có dặn đặt tên nhân vật là `name` không: tên trong ngoặc và trước nó, cùng câu, có chữ dặn đặt tên (tránh nhầm tên
 * thư viện thành yêu cầu). Dùng cả khi kiểm bản dịch.
 */
export function namesSprite(task: string, name: string): boolean {
    const t = lower(task);
    const quoted = new RegExp(`["“'‘*]${lower(name.trim()).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}["”'’*]`, "gu");
    // Tên khác trong ngoặc bỏ trước khi tìm đầu câu: dấu chấm của "Mr. Dog" không phải hết câu. Không bỏ '…' thẳng: dễ lẫn với "let's".
    return [...t.matchAll(quoted)].some((m) => NAMING.test(t.slice(0, m.index).replace(/["“][^"”\n]*["”]|‘[^’\n]*’|\*[^*\n]*\*/gu, " ").split(/[.!?\n]/u).at(-1)!));
}

/** Rubric Sân khấu Khối. `task` để kiểm tên nhân vật và sự kiện có trong đề. */
export function checkStageRubric(raw: unknown, task: string, age: number | null | undefined) {
    const r = asObj(raw, "rubric");
    const t = lower(task);
    const sprites = r.requiredSprites ?? [];
    if (!Array.isArray(sprites) || sprites.length > 10) throw new Error("rubric.requiredSprites must be a list of at most 10 names");
    const seen = new Set<string>();
    for (const s of sprites) {
        if (typeof s !== "string" || !s.trim() || s.length > 100) throw new Error("rubric.requiredSprites: each name is non-empty text up to 100 characters");
        if (seen.has(lower(s.trim()))) throw new Error(`rubric.requiredSprites has ${s} twice`);
        seen.add(lower(s.trim()));
        if (!namesSprite(task, s)) throw new Error(`rubric.requiredSprites: the task never tells the learner to name a sprite "${s}"; use [] or say it in the task, for example: đặt tên nhân vật là "${s}"`);
    }
    // Khối mũ model để nhầm trong requiredOpcodes (hay gặp với "khi tôi bắt đầu là một bản sao": trước 16/12 nó là khối thường) chỉ chuyển sang
    // requiredEvents khi đề nói việc kích hoạt nó; không thì bỏ như opcode lạ (review 12/12: chuyển hết thì bắt khối đề không nhắc).
    const stageEvents = new Set<string>(STAGE_EVENTS);
    const misplaced = Array.isArray(r.requiredOpcodes) ? r.requiredOpcodes.filter((x): x is string => typeof x === "string" && stageEvents.has(x) && EVENT_WORDS[x]![0](t)) : [];
    const events = [...new Set([...names(r.requiredEvents, "rubric.requiredEvents", 10, STAGE_EVENTS, `use only ${STAGE_EVENTS.join(", ")}`), ...misplaced])];
    const opcodes = requiredOpcodes(r.requiredOpcodes, STAGE_BLOCKS,
        `requiredOpcodes takes blocks from this list only (hat blocks such as event_whenflagclicked go in requiredEvents): ${STAGE_BLOCKS.join(", ")}`);
    if (!events.length) throw new Error("rubric.requiredEvents needs at least one event that starts the script, such as event_whenflagclicked");
    if (!opcodes.length) throw new Error("rubric.requiredOpcodes needs at least one block the learner must use");
    for (const e of events) {
        const [said, what] = EVENT_WORDS[e]!;
        if (!said(t)) throw new Error(`rubric requires ${e} but the task never ${what}; say it in the task or use another event`);
    }
    // moov-app Stage.Rubric chỉ nhận event_when… trong requiredEvents (khối mũ bản sao → 400); ActivityScorer chấm hai danh sách như nhau nên chuyển sang requiredOpcodes.
    const isEvent = (e: string) => e.startsWith("event_when");
    const blocks = [...opcodes, ...events.filter((e) => !isEvent(e))];
    if (blocks.length > 20) throw new Error("rubric.requiredOpcodes must list at most 20 blocks, control_start_as_clone included");
    return {
        requiredSprites: sprites.map((s) => (s as string).trim()),
        requiredOpcodes: blocks,
        requiredEvents: events.filter(isEvent),
        minBlocks: minBlocks(opcodes.length + events.length, age),
    };
}

/** Rubric Sân khấu Bé (ScratchJr): sự kiện là opcode onflag/onclick/… nằm trong requiredOpcodes. */
export function checkJrRubric(raw: unknown, task: string, age: number | null | undefined) {
    const r = asObj(raw, "rubric");
    // Khối thu âm bị tắt: đổi sang "Phát âm thanh" (âm có sẵn) để bài vẫn đòi một khối âm thanh như đề muốn.
    if (Array.isArray(r.requiredOpcodes)) r.requiredOpcodes = [...new Set(r.requiredOpcodes.map((id) => (id === "playusersnd" ? "playsnd" : id)))];
    const opcodes = requiredOpcodes(r.requiredOpcodes, JR_TEACHABLE, `use only these ScratchJr blocks (sound recording is turned off, so there is no playusersnd): ${JR_TEACHABLE.join(", ")}`);
    if (!opcodes.length) throw new Error("rubric.requiredOpcodes needs at least one block the learner must use");
    if (opcodes.includes("onflag") && !FLAG.test(lower(task))) throw new Error("rubric requires onflag but the task never says to tap the green flag; say it in the task or use another start block");
    // Eval 12/12: "mèo chạy sang phải" ra khối right — trong ScratchJr right/left là XOAY, đi sang phải là forward.
    // Bỏ các cụm xoay/nhìn ("nhìn sang phải", "turn the cat to the right") trước khi tìm cụm đi sang một bên.
    // "mũi tên cong sang trái" / "curved arrow pointing left" tả hình nút xoay, không phải đi (dựng khoá ScratchJr 18/12).
    // Giữa động từ xoay và hướng cho tối đa 3 chữ ("xoay nhân vật sang phải", "turn your sprite to the right") nhưng không qua "rồi/và/đi…"; "theo hướng" là đi.
    // Bỏ dấu in đậm/nghiêng ("**xoay mặt** sang trái") và tên khối nêu để so sánh ("khác với khối đi sang trái"): không phải đề bảo đi (dựng khoá 23/12).
    const directions = lower(task).replace(/[*_`]+/g, "").replace(/(?:khối|block)\s+(?:\p{L}+\s+){1,2}?(?:sang|về)\s+(?:phía\s+)?(?:bên\s+)?(?:phải|trái)/giu, " ").replace(/(?:quay|xoay|rẽ|nhìn|cong|(?<!theo\s)hướng)(?:\s+(?!(?:rồi|và|đi|chạy|thì|sang|về)(?!\p{L}))\p{L}+){0,3}?\s+(?:sang|về)\s+(?:phía\s+)?(?:bên\s+)?(?:phải|trái)|\b(?:turn|turns|turning|rotate|rotates|face|faces|facing|look|looks|looking|curved|curving|pointing)\s+(?:(?!(?:and|then|to|towards?)\b)\p{L}+\s+){0,3}?(?:to(?:wards?)?\s+(?:the\s+)?)?(?:right|left)\b/giu, " ");
    const goes = "\\b(?:move|moves|moving|go|goes|walk|walks|run|runs)";
    for (const [turn, move, side] of [
        ["right", "forward", new RegExp(`(?:sang|về) (?:phía |hướng )?(?:bên )?phải|to the right|${goes} right\\b`, "u")],
        ["left", "back", new RegExp(`(?:sang|về) (?:phía |hướng )?(?:bên )?trái|to the left|${goes} left\\b`, "u")],
    ] as const) {
        if (opcodes.includes(turn) && !opcodes.includes(move) && side.test(directions)) throw new Error(`the task moves the character ${turn} but "${turn}" only turns it around; use "${move}" to move ${turn}`);
    }
    return {
        minSprites: int(r.minSprites ?? 1, "rubric.minSprites", 0, 8),
        minPages: int(r.minPages ?? 1, "rubric.minPages", 0, 8),
        requiredOpcodes: opcodes,
        minBlocks: minBlocks(opcodes.length, age),
    };
}

/** Tên khối thô (motion_movesteps, 'onclick') trong chữ học sinh/giáo viên đọc — phải gọi bằng tên trên khối. */
export function rawBlockName(texts: string[], opcodes: readonly string[]): string | null {
    for (const t of texts) {
        const snake = /\b(?:motion|looks|sound|event|control|sensing|operator|data|pen)_[A-Za-z_]+\b/u.exec(t);
        if (snake) return snake[0];
        // Id không phải từ thường (onflag, playsnd…) viết trần cũng là id; "say", "hop" chỉ tính khi đặt trong ngoặc (review 12/12).
        const raw = opcodes.find((o) => (JR_IDS.test(o) && new RegExp(`\\b${o}\\b`, "iu").test(t)) || new RegExp(`['"\`‘“(]${o}['"\`’”)]`, "u").test(t));
        if (raw) return raw;
    }
    return null;
}
/** Id ScratchJr không phải từ tiếng Anh thường. */
export const JR_IDS = /^(?:onflag|onclick|ontouch|onmessage|playsnd|playusersnd|setspeed|stopmine|gotopage|endstack)$/;

/** Khối rubric đòi, theo thứ tự rubric: khối mũ trước. */
export const rubricBlocks = (rubric: unknown): string[] => {
    const r = (rubric ?? {}) as { requiredEvents?: unknown; requiredOpcodes?: unknown };
    return [r.requiredEvents, r.requiredOpcodes].flatMap((list) => (Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []));
};
// Tên khối ở bốn tiếng mới vẫn là tên tiếng Anh in trên màn hình; chỉ câu dẫn đổi tiếng.
const BLOCK_LIST_LEAD: Record<string, string> = { vi: "Em cần dùng các khối: ", en: "Use these blocks: ", zh: "请使用这些积木：", fr: "Utilise ces blocs : ", es: "Usa estos bloques: ", id: "Gunakan blok-blok ini: " };
const BLOCK_LIST = new RegExp(`\\n*(?:${Object.values(BLOCK_LIST_LEAD).join("|")})[^\\n]*$`, "u");
/**
 * Dòng cuối đề, server viết: đúng tên in trên các khối rubric đòi. Model hay đòi khối mà đề không bắt buộc (~1/5 bài, 12/12)
 * → học sinh làm cách khác bị chấm sai; user chốt 12/12: rubric đòi khối nào thì đề nói khối đó.
 */
export function blockList(ids: readonly string[], lang: string, original?: "vi" | "en"): string {
    const code = lang.toLowerCase().split(/[-_]/u)[0]!;
    const vi = code === "vi";
    const label = (id: string) => {
        const name = BLOCK_NAMES[id]?.[vi ? "vi" : "en"] ?? id;
        // Bản dịch ghi kèm tên ở ngôn ngữ gốc (BE 12/12 mục 8.3): em xem giao diện công cụ tiếng nào cũng tìm được khối.
        const before = original ? BLOCK_NAMES[id]?.[original] : undefined;
        return before && before !== name ? `"${name}" ("${before}")` : `"${name}"`;
    };
    const names = [...new Set(ids.map(label))].join(", ");
    return `${BLOCK_LIST_LEAD[code] ?? BLOCK_LIST_LEAD.en}${names}${code === "zh" ? "。" : "."}`;
}
/** Tên in trên các khối `ids` ở hai ngôn ngữ, [nguồn, đích], gửi kèm lượt dịch bài khối. Đích ngoài tiếng Việt là tên tiếng Anh. */
export function blockNamePairs(ids: readonly string[], target: string, source: "vi" | "en" = target === "vi" ? "en" : "vi"): [string, string][] {
    return [...new Set(ids)].flatMap((id): [string, string][] => {
        const n = BLOCK_NAMES[id];
        return n ? [[n[source], target === "vi" ? n.vi : n.en]] : [];
    });
}
/** Tên in trên từng khối, gửi kèm prompt bài khối: model tự đặt tên ("lặp mãi mãi") lệch dòng tên khối cuối đề (đo 12/12). */
export function blockNamesPrompt(type: string, lang: string): string {
    const ids = type === "BLOCK_STAGE" ? [...STAGE_EVENTS, ...STAGE_BLOCKS] : type === "BLOCK_JR" ? JR_TEACHABLE : [];
    const language = lang.toLowerCase().split(/[-_]/u)[0] === "vi" ? "vi" : "en";
    return ids.length ? `\n\nThe name of each block, as printed on it: ${ids.map((id) => `${id} "${BLOCK_NAMES[id]![language]}"`).join(", ")}.` : "";
}
/** Đề bỏ dòng tên khối (để dịch rồi viết lại dòng đó bằng ngôn ngữ đích). */
export const withoutBlockList = (markdown: string) => markdown.replace(BLOCK_LIST, "");
/**
 * Khối của bài, để viết lại dòng tên khối khi dịch: lấy theo rubric; moov-app dịch bài khối chỉ gửi `prompt` và `explanation`
 * (không rubric, BE 12/12 mục 8.3) → đọc lại tên trong dòng tên khối, đổi về id theo đúng công cụ; tên lạ giữ nguyên chữ.
 */
export function blocksOf(type: "BLOCK_STAGE" | "BLOCK_JR", content: Record<string, unknown>): string[] {
    const fromRubric = rubricBlocks(content.rubric);
    if (fromRubric.length) return fromRubric;
    const last = (Array.isArray(content.prompt) ? content.prompt : []).at(-1) as { markdown?: unknown } | undefined;
    const line = typeof last?.markdown === "string" ? BLOCK_LIST.exec(last.markdown)?.[0] ?? "" : "";
    const ids: readonly string[] = type === "BLOCK_STAGE" ? [...STAGE_EVENTS, ...STAGE_BLOCKS] : JR_BLOCKS;
    return [...line.matchAll(/"([^"]+)"/gu)].map(([, name]) => {
        // Bài đã lưu có thể còn tên khối cũ ("nói", "bắt đầu khi bấm cờ xanh") → so cả tên cũ, bỏ dấu câu cuối.
        const key = (x: string) => x.normalize("NFC").toLowerCase().replace(/[.!?:]+$/u, "").trim();
        const n = key(name!);
        return ids.find((id) => [BLOCK_NAMES[id]?.vi, BLOCK_NAMES[id]?.en, LEGACY_BLOCK_LABELS[id]?.vi, LEGACY_BLOCK_LABELS[id]?.en].some((x) => x !== undefined && key(x) === n)) ?? name!;
    });
}

/** Đổi opcode thành đúng tên in trên khối trước khi học sinh đọc đề/lời giải. */
export function nameBlocks(text: string, lang: string, type?: "BLOCK_STAGE" | "BLOCK_JR"): string {
    const language = lang.toLowerCase().split(/[-_]/u)[0] === "vi" ? "vi" : "en";
    const allowed: readonly string[] = type === "BLOCK_STAGE" ? [...STAGE_EVENTS, ...STAGE_BLOCKS] : type === "BLOCK_JR" ? JR_BLOCKS : Object.keys(BLOCK_NAMES);
    const ids = allowed.filter((id) => id in BLOCK_NAMES).sort((a, b) => b.length - a.length);
    if (!ids.length) return text;
    const alternatives = ids.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const quoted = new RegExp("(['\"`])(" + alternatives + ")\\1|([‘“])(" + alternatives + ")([’”])|\\((" + alternatives + ")\\)", "giu");
    const name = (id: string) => { const key = ids.find((k) => k.toLowerCase() === id.toLowerCase()); return key ? BLOCK_NAMES[key]![language] : undefined; };
    let result = text.replace(quoted, (_match, quote: string | undefined, quotedId: string | undefined, open: string | undefined, curlyId: string | undefined, close: string | undefined, parenId: string | undefined) => {
        if (quotedId) return `${quote}${name(quotedId) ?? quotedId}${quote}`;
        if (curlyId) return `${open}${name(curlyId) ?? curlyId}${close}`;
        return `(${name(parenId ?? "") ?? parenId})`;
    });
    result = result.replace(/\b(?:motion|looks|sound|event|control|sensing|operator|data|pen)_[A-Za-z_]+\b/gu, (id) => {
        const block = name(id);
        return block ? `"${block}"` : id;
    });
    const jr = ids.filter((id) => JR_IDS.test(id)).map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    return jr ? result.replace(new RegExp(`\\b(?:${jr})\\b`, "giu"), (id) => `"${name(id) ?? id}"`) : result;
}

// Tên in trên khối Scratch 3 (vi + en) thành mẫu khớp TRỌN một đoạn chữ, "…" là ô em điền; tên dài thử trước để "nói … trong … giây" không bị đếm thêm là "nói …".
/**
 * Các lần nhắc khối Scratch 3 trong chữ, mỗi lần là danh sách khối có thể (tên dài trước): mã thô ở bất cứ đâu; tên in trên khối chỉ khi nằm
 * trong ngoặc kép hoặc là cả đoạn chữ ngắn (một lựa chọn như "nói"). Tên trần giữa câu không tính: "Nếu em bấm cờ xanh thì mèo sẽ đi" là câu
 * thường. Gọi tắt "nghĩ" có thể là "nghĩ …" hay "nghĩ … trong … giây": người gọi coi là đã dạy khi một trong các khối đó đã dạy.
 */
export function blockMentions(text: string): string[][] {
    return courseBlockMentions(text, [...STAGE_EVENTS, ...STAGE_BLOCKS], BLOCK_LABELS);
}

/** Mọi opcode có thể được nhắc trong chữ (gộp các khả năng của blockMentions). */
export const opcodesInText = (text: string): string[] => [...new Set(blockMentions(text).flat())];

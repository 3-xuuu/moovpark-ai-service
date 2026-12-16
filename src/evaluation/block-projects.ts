/**
 * Bài dự án khối (moov-app 10/12/2026, AI_SERVICE_YEU_CAU_SINH_BAI_VA_HINT.md mục 2): BLOCK_STAGE (Sân khấu Khối, Scratch 3 /
 * TurboWarp) và BLOCK_JR (Sân khấu Bé, ScratchJr). Học sinh tự dựng dự án; moov-app chấm bằng rubric đọc từ file em lưu.
 * AI chỉ viết đề + rubric. moov-app chỉ kiểm DẠNG chữ của opcode (ActivityCodec.checkStage/checkJr), opcode không có thật thì bài
 * không bao giờ đạt → ở đây chỉ nhận opcode trong danh sách cho phép.
 */

// control_start_as_clone là khối mũ (BE 16/12 mục 3.3: web moov-app xếp nó vào danh sách sự kiện).
export const STAGE_EVENTS = ["event_whenflagclicked", "event_whenkeypressed", "event_whenthisspriteclicked", "event_whenbroadcastreceived", "event_whenbackdropswitchesto", "event_whentouchingobject", "control_start_as_clone"];
// Chỉ extension pen (và music) được phép trong dự án (Sb3Inspector); khối music không đưa vào rubric cho gọn.
export const STAGE_BLOCKS = [
    "event_broadcast", "event_broadcastandwait",
    "motion_movesteps", "motion_turnright", "motion_turnleft", "motion_goto", "motion_gotoxy", "motion_glideto", "motion_glidesecstoxy", "motion_pointindirection",
    "motion_pointtowards", "motion_changexby", "motion_setx", "motion_changeyby", "motion_sety", "motion_ifonedgebounce", "motion_setrotationstyle",
    "motion_xposition", "motion_yposition",
    "looks_say", "looks_sayforsecs", "looks_think", "looks_thinkforsecs", "looks_switchcostumeto", "looks_nextcostume", "looks_switchbackdropto", "looks_nextbackdrop",
    "looks_changesizeby", "looks_setsizeto", "looks_changeeffectby", "looks_seteffectto", "looks_show", "looks_hide",
    "sound_play", "sound_playuntildone", "sound_stopallsounds", "sound_changevolumeby", "sound_setvolumeto",
    "control_wait", "control_repeat", "control_forever", "control_if", "control_if_else", "control_wait_until", "control_repeat_until", "control_stop",
    "control_create_clone_of", "control_delete_this_clone",
    "sensing_touchingobject", "sensing_touchingcolor", "sensing_askandwait", "sensing_keypressed", "sensing_mousedown", "sensing_answer", "sensing_timer", "sensing_mousex", "sensing_mousey",
    "operator_add", "operator_subtract", "operator_multiply", "operator_divide", "operator_random", "operator_gt", "operator_lt", "operator_equals",
    "operator_and", "operator_or", "operator_not", "operator_join",
    "data_setvariableto", "data_changevariableby", "data_showvariable", "data_hidevariable",
    "pen_clear", "pen_penDown", "pen_penUp", "pen_setPenColorToColor", "pen_changePenSizeBy", "pen_setPenSizeTo", "pen_stamp",
];
// JrInspector.OPCODES trừ 4 khối caret* (điểm chèn nội bộ của trình soạn).
export const JR_BLOCKS = ["onflag", "onmessage", "onclick", "ontouch", "message", "repeat", "forward", "back", "up", "down", "right", "left", "home", "hop", "wait",
    "setspeed", "stopmine", "say", "show", "hide", "grow", "shrink", "same", "playsnd", "playusersnd", "endstack", "forever", "gotopage"];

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
export const BLOCK_NAMES: Record<string, { vi: string; en: string }> = {
    event_whenflagclicked: { vi: "khi bấm cờ xanh", en: "when green flag clicked" },
    event_whenkeypressed: { vi: "khi bấm phím", en: "when key pressed" },
    event_whenthisspriteclicked: { vi: "khi bấm vào nhân vật này", en: "when this sprite clicked" },
    event_whenbroadcastreceived: { vi: "khi nhận tin nhắn", en: "when I receive" },
    event_whenbackdropswitchesto: { vi: "khi phông nền chuyển thành", en: "when backdrop switches to" },
    event_whentouchingobject: { vi: "khi chạm vào", en: "when touching" },
    event_broadcast: { vi: "phát tin nhắn", en: "broadcast" },
    event_broadcastandwait: { vi: "phát tin nhắn và đợi", en: "broadcast and wait" },
    motion_movesteps: { vi: "di chuyển … bước", en: "move … steps" },
    motion_turnright: { vi: "xoay phải", en: "turn right" },
    motion_turnleft: { vi: "xoay trái", en: "turn left" },
    motion_goto: { vi: "đi tới", en: "go to" },
    motion_gotoxy: { vi: "đi tới x, y", en: "go to x, y" },
    motion_glideto: { vi: "lướt tới", en: "glide to" },
    motion_glidesecstoxy: { vi: "lướt trong … giây tới x, y", en: "glide … secs to x, y" },
    motion_pointindirection: { vi: "đặt hướng bằng", en: "point in direction" },
    motion_pointtowards: { vi: "hướng về phía đối tượng", en: "point towards" },
    motion_changexby: { vi: "thay đổi x một lượng", en: "change x by" },
    motion_setx: { vi: "đặt x bằng", en: "set x to" },
    motion_changeyby: { vi: "thay đổi y một lượng", en: "change y by" },
    motion_sety: { vi: "đặt y bằng", en: "set y to" },
    motion_ifonedgebounce: { vi: "bật lại nếu chạm cạnh", en: "if on edge, bounce" },
    motion_setrotationstyle: { vi: "đặt kiểu xoay", en: "set rotation style" },
    motion_xposition: { vi: "tọa độ x", en: "x position" },
    motion_yposition: { vi: "tọa độ y", en: "y position" },
    looks_say: { vi: "nói", en: "say" },
    looks_sayforsecs: { vi: "nói … trong … giây", en: "say … for … seconds" },
    looks_think: { vi: "nghĩ", en: "think" },
    looks_thinkforsecs: { vi: "nghĩ … trong … giây", en: "think … for … seconds" },
    looks_switchcostumeto: { vi: "chuyển sang trang phục", en: "switch costume to" },
    looks_nextcostume: { vi: "trang phục kế tiếp", en: "next costume" },
    looks_switchbackdropto: { vi: "đổi phông nền thành", en: "switch backdrop to" },
    looks_nextbackdrop: { vi: "phông nền tiếp theo", en: "next backdrop" },
    looks_changesizeby: { vi: "đổi kích thước một lượng", en: "change size by" },
    looks_setsizeto: { vi: "đặt kích thước", en: "set size to" },
    looks_changeeffectby: { vi: "thay đổi hiệu ứng", en: "change effect by" },
    looks_seteffectto: { vi: "đặt hiệu ứng", en: "set effect to" },
    looks_show: { vi: "hiện", en: "show" },
    looks_hide: { vi: "ẩn", en: "hide" },
    sound_play: { vi: "bắt đầu âm thanh", en: "start sound" },
    sound_playuntildone: { vi: "phát âm thanh đến hết", en: "play sound until done" },
    sound_stopallsounds: { vi: "ngừng mọi âm thanh", en: "stop all sounds" },
    sound_changevolumeby: { vi: "thay đổi âm lượng", en: "change volume by" },
    sound_setvolumeto: { vi: "đặt âm lượng", en: "set volume to" },
    control_wait: { vi: "đợi … giây", en: "wait … seconds" },
    control_repeat: { vi: "lặp lại … lần", en: "repeat" },
    control_forever: { vi: "liên tục", en: "forever" },
    control_if: { vi: "nếu … thì", en: "if … then" },
    control_if_else: { vi: "nếu … thì … nếu không thì", en: "if … then … else" },
    control_wait_until: { vi: "đợi đến khi", en: "wait until" },
    control_repeat_until: { vi: "lặp lại cho đến khi", en: "repeat until" },
    control_stop: { vi: "dừng", en: "stop" },
    control_start_as_clone: { vi: "khi tôi bắt đầu là một bản sao", en: "when I start as a clone" },
    control_create_clone_of: { vi: "tạo bản sao của", en: "create clone of" },
    control_delete_this_clone: { vi: "xóa bản sao này", en: "delete this clone" },
    sensing_touchingobject: { vi: "đang chạm", en: "touching" },
    sensing_touchingcolor: { vi: "đang chạm màu", en: "touching color" },
    sensing_askandwait: { vi: "hỏi và đợi", en: "ask and wait" },
    sensing_keypressed: { vi: "phím … được bấm", en: "key … pressed" },
    sensing_mousedown: { vi: "chuột được nhấn", en: "mouse down" },
    sensing_answer: { vi: "trả lời", en: "answer" },
    sensing_timer: { vi: "đồng hồ bấm giờ", en: "timer" },
    sensing_mousex: { vi: "tọa độ x con trỏ chuột", en: "mouse x" },
    sensing_mousey: { vi: "tọa độ y con trỏ chuột", en: "mouse y" },
    operator_add: { vi: "phép cộng", en: "add" },
    operator_subtract: { vi: "phép trừ", en: "subtract" },
    operator_multiply: { vi: "phép nhân", en: "multiply" },
    operator_divide: { vi: "phép chia", en: "divide" },
    operator_random: { vi: "lấy ngẫu nhiên", en: "pick random" },
    operator_gt: { vi: "lớn hơn", en: "greater than" },
    operator_lt: { vi: "nhỏ hơn", en: "less than" },
    operator_equals: { vi: "bằng", en: "equals" },
    operator_and: { vi: "và", en: "and" },
    operator_or: { vi: "hoặc", en: "or" },
    operator_not: { vi: "không phải", en: "not" },
    operator_join: { vi: "kết hợp", en: "join" },
    data_setvariableto: { vi: "đặt biến thành", en: "set variable to" },
    data_changevariableby: { vi: "thay đổi biến một lượng", en: "change variable by" },
    data_showvariable: { vi: "hiện biến", en: "show variable" },
    data_hidevariable: { vi: "ẩn biến", en: "hide variable" },
    pen_clear: { vi: "xóa tất cả", en: "erase all" },
    pen_penDown: { vi: "đặt bút", en: "pen down" },
    pen_penUp: { vi: "nhấc bút", en: "pen up" },
    pen_setPenColorToColor: { vi: "chọn bút màu", en: "set pen color to" },
    pen_changePenSizeBy: { vi: "thay đổi độ dày của nét bút", en: "change pen size by" },
    pen_setPenSizeTo: { vi: "đặt kích thước bút vẽ bằng", en: "set pen size to" },
    pen_stamp: { vi: "in hình", en: "stamp" },
    onflag: { vi: "bắt đầu khi bấm cờ xanh", en: "start on green flag" },
    onmessage: { vi: "bắt đầu khi nhận tin nhắn", en: "start on message" },
    onclick: { vi: "bắt đầu khi chạm vào nhân vật", en: "start on tap" },
    ontouch: { vi: "bắt đầu khi va chạm", en: "start on bump" },
    message: { vi: "gửi tin nhắn", en: "send message" },
    repeat: { vi: "lặp lại", en: "repeat" },
    forward: { vi: "đi sang phải", en: "move right" },
    back: { vi: "đi sang trái", en: "move left" },
    up: { vi: "đi lên", en: "move up" },
    down: { vi: "đi xuống", en: "move down" },
    right: { vi: "xoay phải", en: "turn right" },
    left: { vi: "xoay trái", en: "turn left" },
    home: { vi: "về chỗ cũ", en: "go home" },
    hop: { vi: "nhảy lên", en: "hop" },
    wait: { vi: "đợi", en: "wait" },
    setspeed: { vi: "đặt tốc độ", en: "set speed" },
    stopmine: { vi: "dừng", en: "stop" },
    say: { vi: "nói", en: "say" },
    show: { vi: "hiện", en: "show" },
    hide: { vi: "ẩn", en: "hide" },
    grow: { vi: "phóng to", en: "grow" },
    shrink: { vi: "thu nhỏ", en: "shrink" },
    same: { vi: "về cỡ ban đầu", en: "reset size" },
    playsnd: { vi: "phát tiếng", en: "play sound" },
    playusersnd: { vi: "phát tiếng em ghi âm", en: "play recorded sound" },
    endstack: { vi: "kết thúc", en: "end" },
    forever: { vi: "lặp mãi mãi", en: "repeat forever" },
    gotopage: { vi: "chuyển trang", en: "go to page" },
};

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
    if (required > cap) throw new Error(`rubric.minBlocks is ${required}, too many for learners aged ${age ?? "unknown"}: keep the project at most ${cap} blocks (fewer required blocks or a smaller task)`);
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
    const misplaced = Array.isArray(r.requiredOpcodes) ? r.requiredOpcodes.filter((x): x is string => typeof x === "string" && STAGE_EVENTS.includes(x) && EVENT_WORDS[x]![0](t)) : [];
    const events = [...new Set([...names(r.requiredEvents, "rubric.requiredEvents", 10, STAGE_EVENTS, `use only ${STAGE_EVENTS.join(", ")}`), ...misplaced])];
    const opcodes = requiredOpcodes(r.requiredOpcodes, STAGE_BLOCKS,
        `requiredOpcodes takes blocks from this list only (hat blocks such as event_whenflagclicked go in requiredEvents): ${STAGE_BLOCKS.join(", ")}`);
    if (!events.length) throw new Error("rubric.requiredEvents needs at least one event that starts the script, such as event_whenflagclicked");
    if (!opcodes.length) throw new Error("rubric.requiredOpcodes needs at least one block the learner must use");
    for (const e of events) {
        const [said, what] = EVENT_WORDS[e]!;
        if (!said(t)) throw new Error(`rubric requires ${e} but the task never ${what}; say it in the task or use another event`);
    }
    return {
        requiredSprites: sprites.map((s) => (s as string).trim()),
        requiredOpcodes: opcodes,
        requiredEvents: events,
        minBlocks: minBlocks(opcodes.length + events.length, age),
    };
}

/** Rubric Sân khấu Bé (ScratchJr): sự kiện là opcode onflag/onclick/… nằm trong requiredOpcodes. */
export function checkJrRubric(raw: unknown, task: string, age: number | null | undefined) {
    const r = asObj(raw, "rubric");
    const opcodes = requiredOpcodes(r.requiredOpcodes, JR_BLOCKS, `use only ScratchJr blocks: ${JR_BLOCKS.join(", ")}`);
    if (!opcodes.length) throw new Error("rubric.requiredOpcodes needs at least one block the learner must use");
    if (opcodes.includes("onflag") && !FLAG.test(lower(task))) throw new Error("rubric requires onflag but the task never says to tap the green flag; say it in the task or use another start block");
    // Eval 12/12: "mèo chạy sang phải" ra khối right — trong ScratchJr right/left là XOAY, đi sang phải là forward.
    // Bỏ các cụm xoay/nhìn ("nhìn sang phải", "turn the cat to the right") trước khi tìm cụm đi sang một bên.
    // Giữa động từ xoay và hướng cho tối đa 3 chữ ("xoay nhân vật sang phải", "turn your sprite to the right") nhưng không qua "rồi/và/đi…"; "theo hướng" là đi.
    const directions = lower(task).replace(/(?:quay|xoay|rẽ|nhìn|(?<!theo\s)hướng)(?:\s+(?!(?:rồi|và|đi|chạy|thì|sang|về)(?!\p{L}))\p{L}+){0,3}?\s+(?:sang|về)\s+(?:phía\s+)?(?:bên\s+)?(?:phải|trái)|\b(?:turn|turns|turning|rotate|rotates|face|faces|facing|look|looks|looking)\s+(?:(?!(?:and|then|to|towards?)\b)\p{L}+\s+){0,3}?(?:to(?:wards?)?\s+(?:the\s+)?)?(?:right|left)\b/giu, " ");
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
const BLOCK_LIST = /\n*(?:Em cần dùng các khối|Use these blocks): [^\n]*$/u;
/**
 * Dòng cuối đề, server viết: đúng tên in trên các khối rubric đòi. Model hay đòi khối mà đề không bắt buộc (~1/5 bài, 12/12)
 * → học sinh làm cách khác bị chấm sai; user chốt 12/12: rubric đòi khối nào thì đề nói khối đó.
 */
export function blockList(ids: readonly string[], lang: string, original?: "vi" | "en"): string {
    const vi = lang.toLowerCase().split(/[-_]/u)[0] === "vi";
    const label = (id: string) => {
        const name = BLOCK_NAMES[id]?.[vi ? "vi" : "en"] ?? id;
        // Bản dịch ghi kèm tên ở ngôn ngữ gốc (BE 12/12 mục 8.3): em xem giao diện công cụ tiếng nào cũng tìm được khối.
        const before = original ? BLOCK_NAMES[id]?.[original] : undefined;
        return before && before !== name ? `"${name}" ("${before}")` : `"${name}"`;
    };
    const names = [...new Set(ids.map(label))].join(", ");
    return vi ? `Em cần dùng các khối: ${names}.` : `Use these blocks: ${names}.`;
}
/**
 * API `blocks/line` (BE 16/12 mục 3.2): moov-app viết lại dòng tên khối khi giáo viên lưu/sửa rubric. Id không thuộc công cụ (giáo viên gõ tay,
 * khối music…) không có tên in trên khối → bỏ khỏi dòng, trả trong `unknown_ids`. Không khối nào thì dòng rỗng.
 */
export function rubricLine(type: "BLOCK_STAGE" | "BLOCK_JR", ids: readonly string[], lang: string): { line: string; unknown_ids: string[] } {
    const allowed: readonly string[] = type === "BLOCK_STAGE" ? [...STAGE_EVENTS, ...STAGE_BLOCKS] : JR_BLOCKS;
    const known = ids.filter((id) => allowed.includes(id));
    return { line: known.length ? blockList(known, lang) : "", unknown_ids: [...new Set(ids.filter((id) => !allowed.includes(id)))] };
}
/** Tên in trên các khối `ids` ở hai ngôn ngữ, [nguồn, đích], gửi kèm lượt dịch bài khối. */
export function blockNamePairs(ids: readonly string[], target: string): [string, string][] {
    return [...new Set(ids)].flatMap((id): [string, string][] => {
        const n = BLOCK_NAMES[id];
        return n ? [target === "vi" ? [n.en, n.vi] : [n.vi, n.en]] : [];
    });
}
/** Tên in trên từng khối, gửi kèm prompt bài khối: model tự đặt tên ("lặp mãi mãi") lệch dòng tên khối cuối đề (đo 12/12). */
export function blockNamesPrompt(type: string, lang: string): string {
    const ids = type === "BLOCK_STAGE" ? [...STAGE_EVENTS, ...STAGE_BLOCKS] : type === "BLOCK_JR" ? JR_BLOCKS : [];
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
        const n = name!.normalize("NFC").toLowerCase();
        return ids.find((id) => [BLOCK_NAMES[id]?.vi, BLOCK_NAMES[id]?.en].some((x) => x?.toLowerCase() === n)) ?? name!;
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
const STAGE_NAME_PATTERNS = [...STAGE_EVENTS, ...STAGE_BLOCKS].flatMap((id) => [BLOCK_NAMES[id]?.vi, BLOCK_NAMES[id]?.en].filter((x): x is string => !!x).map((label) => {
    const parts = label.normalize("NFC").toLowerCase().split(/…|\.\.\./u).map((part) => part.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return { id, length: label.length, re: new RegExp(`^${parts.join("\\s*.{0,40}?\\s*")}$`, "u") };
})).sort((a, b) => b.length - a.length);
const STAGE_RAW_IDS = new RegExp(`(?<![\\w])(?:${[...STAGE_EVENTS, ...STAGE_BLOCKS].join("|")})(?![\\w])`, "gu");

// Phần đầu tên trước ô điền ("nghĩ" của "nghĩ … trong … giây"): model hay gọi tắt khối bằng chữ này.
const STAGE_NAME_HEADS = [...STAGE_EVENTS, ...STAGE_BLOCKS].flatMap((id) => [BLOCK_NAMES[id]?.vi, BLOCK_NAMES[id]?.en].filter((x): x is string => !!x && /…|\.\.\./u.test(x))
    .map((label) => ({ id, head: label.normalize("NFC").toLowerCase().split(/…|\.\.\./u)[0]!.trim() })).filter((x) => x.head));

/**
 * Các lần nhắc khối Scratch 3 trong chữ, mỗi lần là danh sách khối có thể (tên dài trước): mã thô ở bất cứ đâu; tên in trên khối chỉ khi nằm
 * trong ngoặc kép hoặc là cả đoạn chữ ngắn (một lựa chọn như "nói"). Tên trần giữa câu không tính: "Nếu em bấm cờ xanh thì mèo sẽ đi" là câu
 * thường. Gọi tắt "nghĩ" có thể là "nghĩ …" hay "nghĩ … trong … giây": người gọi coi là đã dạy khi một trong các khối đó đã dạy.
 */
export function blockMentions(text: string): string[][] {
    const t = text.normalize("NFC").toLowerCase();
    const mentions: string[][] = (t.match(STAGE_RAW_IDS) ?? []).map((id) => [id]);
    // Mỗi kiểu ngoặc tách riêng: "nghĩ 'Thắng rồi!' trong 2 giây" là một tên, không bị nháy đơn bên trong cắt đôi.
    const segments = [/"([^"\n]{1,80})"/gu, /“([^”\n]{1,80})”/gu, /'([^'\n]{1,80})'/gu, /‘([^’\n]{1,80})’/gu].flatMap((re) => [...t.matchAll(re)].map((m) => m[1]!.trim()));
    const whole = t.trim().replace(/^["“'‘]|["”'’]$/gu, "").replace(/[.!?:]+$/u, "").trim();
    if (whole.length <= 40) segments.push(whole);
    for (const segment of segments) {
        const ids = [...new Set([...STAGE_NAME_PATTERNS.filter((p) => p.re.test(segment)).map((p) => p.id), ...STAGE_NAME_HEADS.filter((h) => h.head === segment).map((h) => h.id)])];
        if (ids.length) mentions.push(ids);
    }
    return mentions;
}

/** Mọi opcode có thể được nhắc trong chữ (gộp các khả năng của blockMentions). */
export const opcodesInText = (text: string): string[] => [...new Set(blockMentions(text).flat())];

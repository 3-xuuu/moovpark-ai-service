import snapshot from "./moov-app-blocks.json" with { type: "json" };
import { STAGE_EVENTS } from "./events.js";
import { LEGACY_BLOCK_LABELS } from "./legacy-labels.js";

export type BlockLanguage = "vi" | "en";
export type BlockLabels = Record<string, { vi: string; en: string }>;
const stageEn: Record<string, string> = snapshot.locales.en.stage;
const stageVi: Record<string, string> = snapshot.locales.vi.stage;
const jrEn: Record<string, string> = snapshot.locales.en.scratchjr;
const jrVi: Record<string, string> = snapshot.locales.vi.scratchjr;

export const BLOCK_LABELS: BlockLabels = Object.fromEntries([
    ...Object.keys(stageEn).map((id) => [id, { vi: stageVi[id]!, en: stageEn[id]! }]),
    ...snapshot.scratchjr_opcodes.map((id) => [id, { vi: jrVi[id]!, en: jrEn[id]! }]),
]);
export { LEGACY_BLOCK_LABELS };
export { APP_ALL_IDS, APP_BLOCK_TYPES, APP_CODE_IDS, APP_COMPONENT_TYPES, APP_CONCEPT_IDS, APP_CONTAINERS, APP_EVENT_IDS, APP_HIDDEN, APP_LABELS, APP_METHOD_IDS, APP_SENSORS, APP_SPRITES } from "./app.js";
import { APP_ALL_IDS, APP_COMPONENT_TYPES, APP_LABELS } from "./app.js";
export const STAGE_LABEL_IDS = Object.keys(stageEn);

export { STAGE_EVENTS };

// Không cho nhóm nhạc vào rubric; phần còn lại giữ đúng subset rubric cũ, không tự mở rộng các nhóm chưa được chọn.
const EXCLUDED_STAGE_IDS = new Set([
    "argument_reporter_string_number", "procedures_call", "procedures_definition", // Khối tự tạo và tham số không thuộc rubric cũ.
    "event_whenstageclicked", // Giữ danh sách mũ theo lựa chọn ngữ nghĩa STAGE_EVENTS.
    "looks_cleargraphiceffects", "looks_gotofrontback", // Hiệu ứng/lớp hiển thị không thuộc subset rubric cũ.
    "operator_mod", "operator_round", // Giữ nguyên subset phép toán rubric cũ.
    "pen_changePenColorParamBy", // Giữ nguyên subset bút vẽ rubric cũ.
    "sensing_coloristouchingcolor", "sensing_resettimer", // Giữ nguyên subset cảm biến rubric cũ.
]);
export const STAGE_BLOCKS = STAGE_LABEL_IDS.filter((id) =>
    !STAGE_EVENTS.includes(id as (typeof STAGE_EVENTS)[number]) && !id.startsWith("music_") && !EXCLUDED_STAGE_IDS.has(id),
);
export const JR_BLOCKS = snapshot.scratchjr_opcodes;
export const ALLOWED_STAGE_EXTENSIONS = snapshot.allowed_stage_extensions;

export function blockLabel(id: string, locale: string): string {
    const labels = BLOCK_LABELS[id];
    return labels?.[locale === "vi" ? "vi" : "en"] ?? labels?.en ?? id;
}

for (const id of [...STAGE_EVENTS, ...STAGE_BLOCKS, ...JR_BLOCKS]) {
    if (!BLOCK_LABELS[id]?.vi || !BLOCK_LABELS[id]?.en) throw new Error(`Missing generated block label: ${id}`);
}

/** Chỉ dò mã thô hoặc tên khối được trích dẫn/toàn bộ đoạn để câu thường không thành lượt nhắc khối. */
const JOINERS = new Set(["và", "and", "hoặc", "or"]);
// Đầu nhãn là danh từ thường ("Màu … đang chạm màu …?"): biến tên "Màu" không phải gọi tắt khối đó (dựng thử 23/12).
const NOUN_HEADS = new Set(["màu", "color"]);
/**
 * `shortNames: false`: không tính gọi tắt bằng phần đầu nhãn (đáp án bài điền là mảnh chữ trong câu, "Màu" không phải khối "Màu … đang chạm màu …?").
 * `anyOf`: người gọi coi mỗi nhóm là "một trong các khối" (check.ts) → nới thêm: gọi tắt "Thay đổi" gồm mọi nhãn bắt đầu như vậy, tên cắt "…" ('Đi tới điểm x…').
 * audit.ts coi nhóm là "tất cả các khối" nên không bật.
 */
export function courseBlockMentions(text: string, ids: readonly string[], labels: BlockLabels = BLOCK_LABELS, { shortNames = true, anyOf = false } = {}): string[][] {
    // Dấu ?/./! cuối nhãn ("Đang chạm vào …?") là tuỳ chọn vì đoạn chữ trọn đã bị cắt dấu câu cuối.
    const norm = (value: string) => value.normalize("NFC").toLowerCase();
    const bare = (label: string) => norm(label).replace(/[.!?:]+$/u, "").trim();
    // Chữ trong nhãn phải đứng thành từ: "và" của "… và …" không khớp bên trong "vào" (dựng thử 18/12).
    const literal = (part: string) => `${/^[\p{L}\p{N}]/u.test(part) ? "(?<![\\p{L}\\p{N}])" : ""}${part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${/[\p{L}\p{N}]$/u.test(part) ? "(?![\\p{L}\\p{N}])" : ""}`;
    // Tên cũ vẫn nhận: bài đã lưu trên Studio viết theo tên cũ.
    const names = (id: string) => [labels[id]?.vi, labels[id]?.en, LEGACY_BLOCK_LABELS[id]?.vi, LEGACY_BLOCK_LABELS[id]?.en].filter((x): x is string => !!x);
    const patterns = ids.flatMap((id) => [...new Set(names(id).map(bare))].map((normalized) => {
        const parts = normalized.split(/…|\.\.\./u).map((part) => part.trim());
        const stripped = normalized.replace(/…|\.\.\./gu, "").replace(/\s+/gu, " ").trim();
        // Nhãn chỉ có dấu ("… / …", "… < …"): ô điền nhiều chữ phải cách dấu một khoảng trắng ("đồng hồ bấm giờ > 5"), dính liền thì chỉ một chữ ("x/y");
        // không thì 'Thay đổi x/y' thành phép chia (dựng thử 23/12).
        const symbolic = !/[\p{L}\p{N}]/u.test(stripped);
        const slot = (i: number) => (!symbolic ? "\\s*.{0,40}?\\s*" : i % 2 ? "(?:\\S{0,40}|.{0,40}\\s)" : "(?:\\S{0,40}|\\s.{0,40})");
        const re = new RegExp(`^${parts.map(literal).reduce((all, part, i) => `${all}${slot(i)}${part}`)}[.!?:]*$`, "u");
        return { id, label: normalized.replace(/\.\.\./gu, "…"), length: normalized.length, edgeSlot: /^(?:…|\.\.\.)|(?:…|\.\.\.)$/u.test(normalized), stripped, re };
    })).sort((a, b) => b.length - a.length);
    const rawIdentifiers = ids.filter((id) => id.includes("_"));
    const rawIds = rawIdentifiers.length ? new RegExp(`(?<![\\w])(?:${rawIdentifiers.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\w])`, "gu") : null;
    const heads = ids.flatMap((id) => names(id).filter((x) => /…|\.\.\./u.test(x))
        .map((label) => ({ id, head: norm(label).split(/…|\.\.\./u)[0]!.trim() })).filter((x) => x.head && !NOUN_HEADS.has(x.head)));
    const normalized = norm(text);
    const mentions: string[][] = (rawIds ? normalized.match(rawIds) ?? [] : []).map((id) => [id]);
    const quoted = [/"([^"\n]{1,80})"/gu, /“([^”\n]{1,80})”/gu, /'([^'\n]{1,80})'/gu, /‘([^’\n]{1,80})’/gu]
        .flatMap((re) => [...normalized.matchAll(re)].map((m) => ({ text: m[1]!.trim(), quoted: true, inner: false })));
    const whole = normalized.trim().replace(/^["“'‘]|["”'’]$/gu, "").replace(/[.!?:]+$/u, "").trim();
    // Cả đoạn ngắn xét cả khi có ngoặc bên trong ('Nói "Xin chào" trong 2 giây' là khối "Nói … trong … giây", review 18/12).
    // Nhưng "…" nằm trong ngoặc của cả đoạn ("Khối 'Hỏi ... và đợi' làm gì?") không mở khoá nhãn chỉ có chỗ điền ở mép như "… và …".
    const segments = [...quoted, ...(whole.length <= 40 ? [{ text: whole, quoted: false, inner: /["“”'‘’]/u.test(whole) }] : [])];
    for (const { text: segment, quoted: isQuoted, inner } of segments) {
        const rawId = ids.find((id) => !id.includes("_") && norm(id) === segment);
        if (rawId) {
            mentions.push([rawId]);
            continue;
        }
        const matched = patterns.filter((pattern) => (!pattern.edgeSlot || isQuoted || (!inner && /…|\.\.\./u.test(segment)) || segment === pattern.stripped) && pattern.re.test(segment));
        const longest = Math.max(0, ...matched.map((pattern) => pattern.length));
        // "A và B" nối hai tên khối (lựa chọn "Khi bấm vào cờ xanh và Di chuyển … bước") là hai khối, không phải khối "… và …" (dựng thử 23/12).
        // Hai vế đều là khối đúng/sai ("Chuột được nhấn? và phím space được bấm?") thì vẫn là khối "… và …" thật.
        const joiner = anyOf ? matched.find((pattern) => pattern.length === longest && JOINERS.has(pattern.stripped))?.stripped : undefined;
        // Chỉ gọi lại khi tách được thật ("…và…" không có khoảng trắng thì không tách): gọi lại trên chính đoạn đó là đệ quy vô hạn (dựng thử 23/12 tràn ngăn xếp).
        const split = joiner ? segment.split(new RegExp(`\\s+${joiner}\\s+`, "u")) : [];
        const sides = split.length > 1 ? split.map((side) => courseBlockMentions(side, ids, labels, { shortNames, anyOf })) : [];
        const boolean = (id: string) => id.startsWith("operator_") || /\?$/u.test(labels[id]?.en ?? "");
        if (sides.length > 1 && sides.every((side) => side.length) && sides.flat(2).some((id) => !boolean(id))) {
            mentions.push(...sides.flat());
            continue;
        }
        // Gọi tắt bằng phần đầu nhãn ("Thay đổi") là mọi khối bắt đầu bằng phần đó: "Thay đổi biến …", "Thay đổi x …", "Thay đổi … của bút …".
        // Đáp án bài điền (shortNames false) vẫn tính phần đầu nhãn khi chính nó là một nhãn: "Nói" là "Nói …" hoặc "Nói … trong … giây".
        const useHeads = shortNames || matched.length > 0;
        const short = anyOf && useHeads && heads.some((head) => head.head === segment);
        // Tên viết tắt kết thúc bằng "…" ('Đi tới điểm x…') là mọi khối có nhãn bắt đầu bằng phần trước "…" (dựng thử 23/12 bắt nhầm thành "Đi tới …").
        // Ít nhất 2 chữ: lời thoại 'Mèo nói "Đợi…"' không phải tên khối.
        const cut = anyOf ? segment.replace(/\.\.\./gu, "…").match(/^(\S+\s.*?)\s*…$/u)?.[1] : undefined;
        const found = [...new Set([...matched.filter((pattern) => pattern.length === longest).map((pattern) => pattern.id),
            ...(useHeads ? heads.filter((head) => head.head === segment || (short && head.head.startsWith(`${segment} `))).map((head) => head.id) : []),
            ...(cut ? patterns.filter((pattern) => pattern.label.startsWith(cut)).map((pattern) => pattern.id) : [])])];
        if (found.length) mentions.push(found);
    }
    return mentions;
}

export const courseOpcodesInText = (text: string, ids: readonly string[], labels: BlockLabels = BLOCK_LABELS): string[] =>
    [...new Set(courseBlockMentions(text, ids, labels).flat())];

// "Biến …" không có trên khối lấy biến (chỉ có ô chọn tên) và bắt nhầm "biến mất", "biến đổi" (review 18/12).
const APP_MATCH_LABELS: BlockLabels = Object.fromEntries(Object.entries(APP_LABELS).filter(([id]) => id !== "ws_get_var"));
const APP_TYPE_ALT = [...APP_COMPONENT_TYPES, "Screen"].sort((a, b) => b.length - a.length).join("|");
const APP_RAW = new RegExp(`(?<![\\p{L}\\p{N}_])(\\()?(${APP_TYPE_ALT})(\\d*)(?:[ .]([A-Z][A-Za-z]*))?(\\))?(?![\\p{L}\\p{N}_])`, "gu");

/** Khối App: tên thành phần viết như trên màn hình (Button1, Notifier1.ShowAlert, "Khi Button1 Click") hoặc "(Button)"; nhãn dịch dò như khối Scratch. */
export function appConceptMentions(text: string, ids: readonly string[] = APP_ALL_IDS): string[][] {
    const mentions: string[][] = [];
    for (const [, open, type, digits, member, close] of text.matchAll(APP_RAW)) {
        if (member && ids.includes(`${type}.${member}`)) mentions.push([`${type}.${member}`]);
        // Chữ hoa trần ("Ball rolls", "Label the picture") là tiếng Anh thường: chỉ tính khi có số thứ tự, .Thành_viên hoặc ngoặc "(Button)".
        else if (ids.includes(type!) && (digits || (member && text.includes(`${type}${digits}.${member}`)) || (open && close))) mentions.push([type!]);
    }
    mentions.push(...courseBlockMentions(text, ids, APP_MATCH_LABELS));
    return mentions.filter((group, index) => mentions.findIndex((other) => other.join("|") === group.join("|")) === index);
}

export const appConceptsInText = (text: string, ids: readonly string[] = APP_ALL_IDS) => [...new Set(appConceptMentions(text, ids).flat())];

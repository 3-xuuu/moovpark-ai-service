import type { ParentContext } from "./be-client.js";
import type { PiiMap } from "../chat/pii.js";

/**
 * parent-block — khối ĐỘNG cho phụ huynh ĐÃ ĐĂNG NHẬP (family-web), plan §14 câu 8.
 *
 * Đi trong user message cuối (không đụng system prompt → cache tĩnh giữ nguyên). Tên PH/con
 * KHÔNG đưa thẳng cho LLM (plan §5.4): gán ref `<NAME_n>` / `<CHILD_n>` vào piiMap của chat
 * (lưu vault, tái dùng qua các lượt) → LLM chỉ thấy ref, chiều ra de-mask thành tên thật.
 * Tên con khách gõ trong tin nhắn cũng được thay bằng ref (maskKnownNames) để model nối được
 * "Bin" ↔ `<CHILD_1>`.
 */

const clean = (s: unknown) => String(s ?? "").replace(/<\/?data[^>]*>/gi, "").replace(/\s+/g, " ").trim();

/** yyyy-MM-dd + n ngày (UTC thuần, chỉ cộng ngày — không đụng timezone). today hỏng → trả nguyên. */
function addDays(iso: string, n: number): string {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
    const d = new Date(`${iso}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}

function refFor(piiMap: PiiMap, added: PiiMap, prefix: "NAME" | "CHILD" | "PHONE", value: string): string {
    // PHONE: so theo chữ số (khách có thể đã gõ số này ở lượt trước → dùng lại ref cũ).
    const norm = prefix === "PHONE" ? value.replace(/\D/g, "") : value.trim().toLowerCase();
    let max = 0;
    for (const [ref, v] of piiMap) {
        const m = new RegExp(`^<${prefix}_(\\d+)>$`).exec(ref);
        if (!m) continue;
        if ((prefix === "PHONE" ? v.replace(/\D/g, "") : v.trim().toLowerCase()) === norm) return ref;
        max = Math.max(max, Number(m[1]));
    }
    const ref = `<${prefix}_${max + 1}>`;
    piiMap.set(ref, value.trim());
    added.set(ref, value.trim());
    return ref;
}

export interface ParentBlock {
    text: string;
    /** <PHONE_n> của SĐT hồ sơ (null nếu PH không có số). */
    phoneRef: string | null;
    /** Ref mới cần lưu vault. */
    added: PiiMap;
    /** tên thật → ref, để mask tên trong tin nhắn khách. */
    names: Map<string, string>;
}

export function buildParentBlock(ctx: ParentContext, piiMap: PiiMap): ParentBlock {
    const added: PiiMap = new Map();
    const names = new Map<string, string>();
    const childRef = new Map<number, string>();

    const parentRef = ctx.parentName && clean(ctx.parentName) ? refFor(piiMap, added, "NAME", clean(ctx.parentName)) : null;
    if (parentRef && ctx.parentName) names.set(clean(ctx.parentName), parentRef);
    // SĐT hồ sơ → <PHONE_n>: model gọi create_lead với ref này khi PH xin đăng ký/học thử, KHÔNG hỏi lại số.
    const phoneDigits = (ctx.parentPhone ?? "").replace(/\D/g, "");
    const phoneRef = phoneDigits.length >= 8 ? refFor(piiMap, added, "PHONE", ctx.parentPhone!.trim()) : null;

    const kids = (ctx.children ?? []).map((c) => {
        const name = clean(c.name) || `child ${c.studentId}`;
        const ref = refFor(piiMap, added, "CHILD", name);
        childRef.set(c.studentId, ref);
        names.set(name, ref);
        const bits = [c.age !== null && c.age !== undefined ? `${c.age} y/o` : null, c.status ? clean(c.status) : null].filter(Boolean);
        const cls = (c.classes ?? []).map(clean).filter(Boolean);
        return `- ${ref}${bits.length ? ` (${bits.join(", ")})` : ""}${cls.length ? ` — classes: ${cls.join("; ")}` : " — no active class"}`;
    });

    const sessions = (ctx.sessions ?? []).map((s) => {
        const who = (s.studentIds ?? []).map((id) => childRef.get(id)).filter(Boolean).join(", ");
        const time = [s.start, s.end].filter(Boolean).join("-");
        return `- ${s.date}${time ? ` ${time}` : ""} ${clean(s.className)}${s.teacherName ? ` (teacher ${clean(s.teacherName)})` : ""}${who ? ` — ${who}` : ""}${s.status ? ` — ${clean(s.status)}` : ""}`;
    });

    // Cửa sổ lịch nêu ĐÍCH DANH ngày cuối: "for the next 7 days" chưa đủ — PH hỏi "tuần sau/tháng sau"
    // model thấy list rỗng → "không có buổi nào" (sai). Rule 11 bắt model nói chỉ xem được tới windowEnd.
    const windowEnd = addDays(ctx.today, 7);
    if (ctx.childDataConsent === false) {
        // Chưa đồng ý: BE đã không gửi dữ liệu trẻ. Nói rõ lý do, không để model hiểu thành "tài khoản chưa có con".
        const text = [
            `Logged-in parent${parentRef ? `: ${parentRef}` : ""}${phoneRef ? `, phone on file: ${phoneRef} — NEVER ask for their phone number, you already have it` : ""}. today: ${ctx.today}`,
            "children and schedule: NOT AVAILABLE — this parent has not consented to AI processing of their children's data.",
            "Do not guess or invent anything about their children or classes. Tell the parent you cannot see their children's information until they give consent to the center, and offer general help instead.",
        ];
        return { text: `<data type="parent">\n${text.join("\n")}\n</data>`, added, names, phoneRef };
    }
    const lines = [
        `Logged-in parent${parentRef ? `: ${parentRef}` : ""}${phoneRef ? `, phone on file: ${phoneRef} — NEVER ask for their phone number, you already have it` : ""}. today: ${ctx.today}`,
        `children (${kids.length}):`,
        ...(kids.length ? kids : ["- (no children linked to this account)"]),
        `sessions of their children — window ${ctx.today} to ${windowEnd} ONLY (${sessions.length}); dates after ${windowEnd} are NOT visible here:`,
        ...(sessions.length ? sessions : ["- (none in this window)"]),
    ];
    return { text: `<data type="parent">\n${lines.join("\n")}\n</data>`, added, names, phoneRef };
}

/** Đứng trước tên gọi = chắc chắn đang gọi người ("bé mai", "con Nam", "chị Lan"). */
const PERSON_MARKERS = new Set(["bé", "be", "con", "cháu", "chau", "anh", "chị", "chi", "cô", "chú", "chu", "em"]);
/** Trước từ viết hoa mà tạo thành địa danh/thời gian ("miền Nam", "quận Bình Thạnh", "ngày Mai"). */
const PLACE_TIME_PRECEDERS = new Set([
    "miền", "mien", "phía", "phia", "hướng", "huong", "ngày", "ngay", "sáng", "sang", "chiều", "chieu", "tối", "toi",
    "hôm", "hom", "quận", "quan", "huyện", "huyen", "phường", "phuong", "đường", "duong", "tỉnh", "tinh", "thành", "thanh",
    "phố", "pho", "khu", "làng", "lang", "xã", "xa", "hồ", "ho", "núi", "nui", "sông", "song", "cầu", "cau", "chợ", "cho",
]);
/** Tên riêng cũng là từ thông dụng khi viết thường ("ngày mai", "an toàn", "anh muốn hỏi", "miền nam"). */
const COMMON_WORD_NAMES = new Set([
    "mai", "nam", "an", "anh", "minh", "hoa", "long", "bình", "binh", "hải", "hai", "sơn", "son", "thu", "xuân", "xuan",
    "đông", "dong", "tâm", "tam", "phúc", "phuc", "vui", "na", "hà", "ha", "hồng", "hong", "lan", "trang", "ngọc", "ngoc",
    "vy", "vi", "mi", "my", "hạnh", "hanh", "thảo", "thao", "trung", "quang", "tiến", "tien", "tài", "tai", "lộc", "loc",
]);

/**
 * Thay tên PH/con (đã biết từ BE) trong text khách gõ bằng ref. Tên đầy đủ: không phân biệt hoa thường.
 * Tên gọi (từ cuối) đứng một mình dễ trùng từ thường — "Ngày mai con có học không?" với bé tên Mai
 * từng thành "Ngày <CHILD_1> con…", "miền Nam" với bé tên Nam thành "miền <CHILD_2>" (review
 * 2026-09-25 P1-7). Tên gọi chỉ bị thay khi:
 *  - có "bé/con/cháu/anh/chị…" đứng ngay trước; hoặc
 *  - viết HOA và từ trước không tạo địa danh/thời gian ("miền", "ngày", "quận"…); hoặc
 *  - viết thường và KHÔNG phải từ thông dụng ("bin" → thay, "mai" → giữ).
 * Còn mơ hồ: "Mai con có học không?" (viết hoa đầu câu) vẫn bị coi là tên bé — người đọc cũng không
 * phân biệt được, và có ngữ cảnh ref thì model vẫn trả lời theo lịch của bé.
 */
export function maskKnownNames(text: string, names: Map<string, string>): string {
    let out = text;
    const pairs: [string, string, boolean][] = [];
    for (const [full, ref] of names) {
        pairs.push([full, ref, true]);
        const last = full.split(" ").pop() ?? "";
        if (last.length >= 2 && last !== full) pairs.push([last, ref, false]);
    }
    // Tên dài trước để "Nguyễn Văn Bin" không bị "Bin" ăn trước.
    pairs.sort((a, b) => b[0].length - a[0].length);
    for (const [name, ref, isFull] of pairs) {
        const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        out = out.replace(new RegExp(`(^|[^\\p{L}\\p{N}_])(${esc})(?![\\p{L}\\p{N}_])`, "giu"), (m: string, pre: string, word: string, offset: number, src: string) => {
            if (isFull) return `${pre}${ref}`;
            const prev = (/(\p{L}+)[^\p{L}]*$/u.exec(src.slice(0, offset + pre.length))?.[1] ?? "").toLowerCase();
            if (PERSON_MARKERS.has(prev)) return `${pre}${ref}`;
            const capitalized = word[0] !== word[0]!.toLowerCase();
            if (capitalized) return PLACE_TIME_PRECEDERS.has(prev) ? m : `${pre}${ref}`;
            return COMMON_WORD_NAMES.has(word.toLowerCase()) ? m : `${pre}${ref}`;
        });
    }
    return out;
}

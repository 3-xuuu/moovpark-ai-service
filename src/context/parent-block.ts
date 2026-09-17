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
    const lines = [
        `Logged-in parent${parentRef ? `: ${parentRef}` : ""}${phoneRef ? `, phone on file: ${phoneRef} — NEVER ask for their phone number, you already have it` : ""}. today: ${ctx.today}`,
        `children (${kids.length}):`,
        ...(kids.length ? kids : ["- (no children linked to this account)"]),
        `sessions of their children — window ${ctx.today} to ${windowEnd} ONLY (${sessions.length}); dates after ${windowEnd} are NOT visible here:`,
        ...(sessions.length ? sessions : ["- (none in this window)"]),
    ];
    return { text: `<data type="parent">\n${lines.join("\n")}\n</data>`, added, names, phoneRef };
}

/**
 * Thay tên PH/con (đã biết từ BE) trong text khách gõ bằng ref. So khớp cả tên đầy đủ lẫn
 * từ cuối (tên gọi tiếng Việt), không phân biệt hoa thường, chỉ khi ≥ 2 ký tự và đứng độc lập.
 */
export function maskKnownNames(text: string, names: Map<string, string>): string {
    let out = text;
    const pairs: [string, string][] = [];
    for (const [full, ref] of names) {
        pairs.push([full, ref]);
        const last = full.split(" ").pop() ?? "";
        if (last.length >= 2 && last !== full) pairs.push([last, ref]);
    }
    // Tên dài trước để "Nguyễn Văn Bin" không bị "Bin" ăn trước.
    pairs.sort((a, b) => b[0].length - a[0].length);
    for (const [name, ref] of pairs) {
        const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        out = out.replace(new RegExp(`(^|[^\\p{L}\\p{N}_])${esc}(?![\\p{L}\\p{N}_])`, "giu"), (_m, pre: string) => `${pre}${ref}`);
    }
    return out;
}

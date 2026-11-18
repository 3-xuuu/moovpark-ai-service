/**
 * grounding — kiểm tra SỐ LIỆU trong câu trả lời có nguồn hay không (plan §16.5/§16.6 "hallucination
 * rate"). Deterministic, không gọi LLM.
 *
 * WHY: rule 1 (không bịa giá/giờ/ngày/số chỗ) hiện chỉ trông vào model tuân thủ — Qwen Flash đã bỏ
 * rule nhiều lần (CHANGELOG). Số liệu là thứ dễ kiểm nhất: một con số trong reply mà không xuất hiện
 * ở tenant block / tool result / tin khách / history / state → nghi bịa. Bước 1 chỉ ĐO (log + meta +
 * usage_daily.ungrounded) để biết tần suất thật, chưa chặn/regenerate.
 *
 * Mỗi token số được đưa về 1 KHOÁ canonical rồi khớp CHÍNH XÁC với tập khoá của nguồn:
 *   - ngày  "2026-09-25" / "25/09/2026" → "20260925" (+ "0925" và "2026" để reply "25/9", "năm 2026" khớp)
 *   - ngày không năm "25/9"             → "0925"
 *   - giờ   "16:30" / "16:30:00"        → "1630"; khoảng "16:30-17:30" → 2 giờ
 *   - số thường "2.400.000" / "2,400,000" → "2400000" (bỏ dấu phân cách)
 * Không dùng substring: "240.000" nằm trong "2400000" nhưng là số sai. Bỏ số < 3 chữ số (tuổi, thứ,
 * số buổi… quá phổ biến) và ref PII (`<PHONE_1>`). s
 */

const NUM_TOKEN = /\d+(?:[.,:/\-\s]\d+)*/g;
const YMD = /^(\d{4})-(\d{1,2})-(\d{1,2})$/;
const DMY = /^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/;
const DM = /^(\d{1,2})\/(\d{1,2})$/;
const TIME = /^(\d{1,2}):(\d{2})(?::\d{2})?$/;
const pad = (s: string) => s.padStart(2, "0");

/** Khoá canonical của 1 token (đã tách khỏi khoảng trắng). Trả [] nếu quá ngắn để kết luận. */
export function keysOf(tok: string): string[] {
    let m: RegExpExecArray | null;
    if ((m = YMD.exec(tok))) return [`${m[1]}${pad(m[2]!)}${pad(m[3]!)}`, `${pad(m[2]!)}${pad(m[3]!)}`, m[1]!];
    if ((m = DMY.exec(tok))) return [`${m[3]}${pad(m[2]!)}${pad(m[1]!)}`, `${pad(m[2]!)}${pad(m[1]!)}`, m[3]!];
    if ((m = DM.exec(tok))) return [`${pad(m[2]!)}${pad(m[1]!)}`];
    if ((m = TIME.exec(tok))) return [`${pad(m[1]!)}${m[2]}`];
    // Khoảng giờ "16:30-17:30" / "16:30 - 17:30" (đã tách space ở ngoài nên chỉ còn dạng dính).
    if (/^\d{1,2}:\d{2}(?::\d{2})?-\d{1,2}:\d{2}/.test(tok)) return tok.split("-").flatMap(keysOf);
    const d = tok.replace(/\D/g, "");
    return d.length >= 3 ? [d] : [];
}

/**
 * Tách token thô thành các token con: SĐT viết cách ("0912 345 678") giữ nguyên 1 cụm; còn lại tách
 * theo khoảng trắng ("2026-09-25 17:00" → ngày + giờ; "12 buổi 2400000" bị regex gộp → tách).
 */
function subTokens(raw: string): string[] {
    const t = raw.trim();
    // Khoảng giờ "16:30-17:30" → 2 giờ riêng (reply phải có nguồn cho CẢ hai).
    if (/^\d{1,2}:\d{2}(?::\d{2})?-\d{1,2}:\d{2}/.test(t)) return t.split("-");
    if (!/\s/.test(t)) return [t];
    if (!/[:/\-.,]/.test(t) && t.replace(/\D/g, "").length >= 9) return [t.replace(/\s+/g, "")];
    return t.split(/\s+/);
}

export function numberIndex(sources: string[]): Set<string> {
    const idx = new Set<string>();
    for (const s of sources) {
        if (!s) continue;
        for (const m of s.match(NUM_TOKEN) ?? []) for (const t of subTokens(m)) for (const k of keysOf(t)) idx.add(k);
    }
    return idx;
}

/**
 * Trả các token số trong `reply` không có nguồn (giữ nguyên dạng model viết để log đọc được).
 * `sources` = tenant block + tool results + user message + history + state + giá trị PII (số thật).
 */
export function findUngroundedNumbers(reply: string, sources: string[]): string[] {
    if (!reply) return [];
    const idx = numberIndex(sources);
    const out: string[] = [];
    const seen = new Set<string>();
    const text = reply.replace(/<(?:PHONE|EMAIL|ADDRESS|NAME|CHILD)_\d+>/g, " ");
    for (const m of text.match(NUM_TOKEN) ?? []) {
        for (const t of subTokens(m)) {
            const keys = keysOf(t);
            if (!keys.length) continue;
            // Khoá đầu là khoá "đầy đủ" nhất (ngày+năm / giờ / số); khoá phụ chỉ để làm NGUỒN, không để khớp.
            const primary = keys[0]!;
            if (seen.has(primary)) continue;
            seen.add(primary);
            if (!idx.has(primary)) out.push(t);
        }
    }
    return out;
}

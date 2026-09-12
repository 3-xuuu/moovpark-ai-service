/**
 * META block (plan §5.7) — model kết thúc reply bằng sentinel + JSON 1 dòng:
 *   ...câu trả lời...\n<<<META>>>\n{"lead_state":{...},"suggest":[...],"answered":true,"source":"..."}
 *
 * MetaStreamFilter: nhận token stream, giữ tail buffer để (1) bắt sentinel trước khi lọt
 * ra client, (2) không cắt đôi ref PII `<PHONE_1>` khi de-mask. Phần trước sentinel = visible.
 */
export const META_SENTINEL = "<<<META>>>";

/** Đủ dài hơn sentinel và ref PII dài nhất (`<EMAIL_12>`). */
const KEEP = 12;

export interface MetaBlock {
    lead_state?: Record<string, unknown>;
    suggest?: string[];
    answered?: boolean;
    source?: string;
}

export class MetaStreamFilter {
    private buf = "";
    private metaBuf = "";
    private inMeta = false;
    private visibleAcc = "";

    constructor(private readonly transform: (s: string) => string = (s) => s) {}

    /** Nạp token → trả phần text AN TOÀN để đẩy xuống client (đã transform/de-mask). */
    feed(token: string): string {
        if (this.inMeta) {
            this.metaBuf += token;
            return "";
        }
        this.buf += token;
        const idx = this.buf.indexOf(META_SENTINEL);
        if (idx >= 0) {
            this.inMeta = true;
            const before = this.buf.slice(0, idx);
            this.metaBuf = this.buf.slice(idx + META_SENTINEL.length);
            this.buf = "";
            return this.emit(before.replace(/\s+$/, ""));
        }
        if (this.buf.length <= KEEP) return "";
        let cut = this.buf.length - KEEP;
        // Không cắt giữa `<...>` (ref PII / mở đầu sentinel) → lùi về `<` gần nhất chưa đóng.
        const lt = this.buf.lastIndexOf("<", cut - 1);
        if (lt >= 0) {
            const gt = this.buf.indexOf(">", lt);
            if (gt === -1 || gt >= cut) cut = lt;
        }
        if (cut <= 0) return "";
        const out = this.buf.slice(0, cut);
        this.buf = this.buf.slice(cut);
        return this.emit(out);
    }

    /**
     * Kết thúc stream → xả buffer còn lại (`tail` = chunk cuối phải gửi client), parse META.
     */
    finish(): { visible: string; tail: string; meta: MetaBlock | null; metaRaw: string } {
        let tail = "";
        if (!this.inMeta && this.buf) {
            tail = this.emit(this.buf);
            this.buf = "";
        }
        return { visible: this.visibleAcc, tail, meta: parseMeta(this.metaBuf), metaRaw: this.metaBuf.trim() };
    }

    private emit(s: string): string {
        const t = this.transform(s);
        this.visibleAcc += t;
        return t;
    }
}

/** Parse JSON META; hỏng → null (giữ state cũ, không vỡ lượt). */
export function parseMeta(raw: string): MetaBlock | null {
    const s = raw.trim();
    if (!s) return null;
    // Model đôi khi bọc ```json … ``` → bóc.
    const inner = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
    const start = inner.indexOf("{");
    const end = inner.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
        const obj = JSON.parse(inner.slice(start, end + 1)) as MetaBlock;
        if (obj.suggest && !Array.isArray(obj.suggest)) delete obj.suggest;
        if (obj.suggest) obj.suggest = obj.suggest.filter((x) => typeof x === "string").slice(0, 3);
        return obj;
    } catch {
        return null;
    }
}

/** Tách visible/META từ 1 chuỗi hoàn chỉnh (không stream) — dùng cho eval/test. */
export function splitMeta(full: string): { visible: string; meta: MetaBlock | null } {
    const idx = full.indexOf(META_SENTINEL);
    if (idx < 0) return { visible: full.trim(), meta: null };
    return {
        visible: full.slice(0, idx).replace(/\s+$/, ""),
        meta: parseMeta(full.slice(idx + META_SENTINEL.length)),
    };
}

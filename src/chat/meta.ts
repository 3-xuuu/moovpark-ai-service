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

/**
 * Model đôi khi ECHO lại scaffolding của user message (`<state …/>`, `<reminder>`, `<data type="parent">`)
 * vào câu trả lời (thấy 2026-09-15 với Qwen Flash). Gặp mở tag này = từ đó về sau không phải
 * text cho khách → cắt visible tại đó, vẫn dò META ở phần sau.
 */
const SCAFFOLD_RE = /<(?:state\b|server_hint\b|reminder>|data type="parent">)/;

export interface MetaBlock {
    lead_state?: Record<string, unknown>;
    /** Three concise lines for staff; generated with META so auto lead never stores a raw transcript. */
    lead_summary?: string;
    suggest?: string[];
    answered?: boolean;
    source?: string;
    /** Server gắn thêm (grounding.ts): số liệu trong reply không có nguồn. Không phải model trả. */
    ungrounded_numbers?: string[];
}

export class MetaStreamFilter {
    private buf = "";
    private metaBuf = "";
    private inMeta = false;
    private visibleAcc = "";
    private dropping = false;
    private dropBuf = "";
    /** Đã cắt scaffolding bị echo (log để theo dõi tần suất). */
    droppedScaffold = false;

    constructor(private readonly transform: (s: string) => string = (s) => s) {}

    /** Nạp token → trả phần text AN TOÀN để đẩy xuống client (đã transform/de-mask). */
    feed(token: string): string {
        if (this.inMeta) {
            this.metaBuf += token;
            return "";
        }
        if (this.dropping) {
            this.drop(token);
            return "";
        }
        this.buf += token;
        const sIdx = this.buf.search(SCAFFOLD_RE);
        if (sIdx >= 0) {
            this.dropping = true;
            this.droppedScaffold = true;
            const before = this.buf.slice(0, sIdx);
            const rest = this.buf.slice(sIdx);
            this.buf = "";
            this.drop(rest); // phần sau tag có thể đã chứa sentinel (chunk lớn)
            return this.emit(before.replace(/\s+$/, ""));
        }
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
        if (!this.inMeta && !this.dropping && this.buf) {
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

    /** Đang bỏ scaffolding bị echo: nuốt text, chỉ còn dò sentinel META. */
    private drop(token: string): void {
        this.dropBuf += token;
        const i = this.dropBuf.indexOf(META_SENTINEL);
        if (i >= 0) {
            this.inMeta = true;
            this.metaBuf = this.dropBuf.slice(i + META_SENTINEL.length);
            this.dropBuf = "";
        }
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
        if (typeof obj.lead_summary !== "string") delete obj.lead_summary;
        else obj.lead_summary = obj.lead_summary.trim().slice(0, 1200);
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

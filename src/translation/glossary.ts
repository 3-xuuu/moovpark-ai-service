import { Type, type Static } from "@sinclair/typebox";

/**
 * Glossary dịch khoá (T12): cặp "chữ ngôn ngữ nguồn → chữ ngôn ngữ đích" mà khoá phải dùng đúng từng chữ, để bài dịch khớp tên in trên khối
 * và chữ trong ảnh (`strings.<lang>.json`). "…" trong một mục = ô học sinh/giáo viên điền ("di chuyển … bước" → "move … steps").
 * Model nhận mọi mục có trong chữ; code chỉ KIỂM mục đặt trong ngoặc ("Khi bấm vào cờ xanh") — tên khối giữa câu thường được chia theo
 * ngữ pháp ("the cat turns right 15 degrees"), ép đúng từng chữ thì câu sai. Luật mềm: thiếu thì nhờ model làm lại một lần, vẫn thiếu
 * thì nhận bản dịch và đếm vào `glossary_missed`.
 */
export const Glossary = Type.Optional(
    Type.Array(
        Type.Object({ source: Type.String({ minLength: 1, maxLength: 100 }), target: Type.String({ minLength: 1, maxLength: 100 }) }, { additionalProperties: false }),
        { maxItems: 500 },
    ),
);
export type GlossaryEntry = NonNullable<Static<typeof Glossary>>[number];

// Mỗi lượt gửi model tối đa chừng này mục (chỉ mục có trong chữ của lượt), để prompt không phình theo cả glossary 500 mục.
const MAX_SENT = 60;
// Tên khối thật có tối đa 3 ô điền; nhiều hơn (dòng chấm "Tên em là: ………") thì regex lùi theo cấp số mũ → bỏ mục.
const MAX_SLOTS = 3;
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// Cả chuỗi "…"/"..." liền nhau là MỘT ô điền.
const SLOT = /(?:\s*(?:…|\.\.\.)\s*)+/u;
const QUOTE = "\"“”'‘’«»";
const partsOf = (term: string) => term.normalize("NFC").trim().split(SLOT);
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const patterns = new Map<string, RegExp>();
/** Chữ của một mục → regex không phân biệt hoa thường, khoảng trắng co giãn, ô điền khớp chữ em gõ; `quoted`: mục phải nằm trong ngoặc. */
function pattern(term: string, quoted = false): RegExp {
    const key = `${quoted ? "q" : "w"}${term}`;
    let re = patterns.get(key);
    if (!re) {
        // Trong ngoặc thì ô điền không được chạy qua dấu ngoặc ("di chuyển" rồi "bước" không phải "di chuyển … bước").
        const slot = quoted ? `\\s*[^${QUOTE}\\s][^${QUOTE}\\n]{0,40}?\\s*` : "\\s*\\S.{0,40}?\\s*";
        const parts = partsOf(term);
        const body = parts.map((part) => escape(part).replace(/\s+/g, "\\s+")).join(slot);
        const q = `[${QUOTE}]`;
        // Ranh giới từ chỉ với chữ có khoảng cách giữa các từ: tiếng Trung/Nhật/Hàn viết liền ("点击小猫" có "猫").
        const pre = CJK.test([...parts[0]!][0] ?? "") ? "" : "(?<![\\p{L}\\p{N}])";
        const post = CJK.test([...parts[parts.length - 1]!].at(-1) ?? "") ? "" : "(?![\\p{L}\\p{N}])";
        re = new RegExp(quoted ? `${q}\\s*${body}\\s*${q}` : `${pre}${body}${post}`, "iu");
        if (patterns.size > 5_000) patterns.clear();
        patterns.set(key, re);
    }
    return re;
}

/**
 * Mục bỏ qua: rỗng sau khi cắt khoảng trắng, quá MAX_SLOTS ô điền, hoặc có ô điền mà phần chữ cố định quá ngắn ("… và …", "… + …":
 * khớp gần như mọi câu, gửi model chỉ thêm nhiễu).
 */
function usable(g: GlossaryEntry): boolean {
    for (const term of [g.source, g.target]) {
        const parts = partsOf(term);
        if (!parts.join("").trim() || parts.length - 1 > MAX_SLOTS) return false;
        if (parts.length > 1 && parts.join("").replace(/[^\p{L}]/gu, "").length < 3) return false;
    }
    return true;
}
/** Từ dài nhất trong phần chữ cố định (chữ thường): lọc nhanh bằng `includes` trước khi chạy regex của 500 mục. */
const anchorOf = (term: string) => partsOf(term).join(" ").toLowerCase().split(/\s+/).reduce((a, b) => (b.length > a.length ? b : a), "");

// Một request gọi glossaryFor nhiều lần trên cùng chữ (khoá cache, kiểm, đếm): nhớ theo chính mảng glossary của request đó.
// `entries`: mục dùng được (bỏ trùng không phân biệt hoa thường: "Mèo"→"Cat" và "mèo"→"Kitty" cùng gửi thì "Mèo" luôn thiếu một) kèm từ lọc nhanh,
// tính một lần cho cả request thay vì mỗi chữ.
const memo = new WeakMap<GlossaryEntry[], { entries: { g: GlossaryEntry; anchor: string }[]; byText: Map<string, GlossaryEntry[]> }>();
function prepared(glossary: GlossaryEntry[]) {
    let m = memo.get(glossary);
    if (!m) {
        const seen = new Set<string>();
        const entries = glossary.flatMap((g) => {
            const key = g.source.normalize("NFC").trim().toLowerCase();
            if (seen.has(key) || !usable(g)) return [];
            seen.add(key);
            return [{ g, anchor: anchorOf(g.source) }];
        });
        memo.set(glossary, (m = { entries, byText: new Map() }));
    }
    return m;
}

/** Mục glossary xuất hiện trong (các) chữ gốc, bỏ trùng, tối đa MAX_SENT mục; mục dài trước để "di chuyển … bước" thắng "di chuyển". */
export function glossaryFor(glossary: GlossaryEntry[] | undefined, texts: string[]): GlossaryEntry[] {
    if (!glossary?.length) return [];
    const joined = texts.join("\n").normalize("NFC");
    const { entries, byText } = prepared(glossary);
    const known = byText.get(joined);
    if (known) return known;
    const low = joined.toLowerCase();
    const out = entries
        .filter(({ g, anchor }) => low.includes(anchor) && pattern(g.source).test(joined))
        .map(({ g }) => g)
        .sort((a, b) => b.source.length - a.source.length)
        .slice(0, MAX_SENT);
    // Glossary dựng sẵn (tên khối của lookup) sống mãi: không chặn thì mỗi chữ tra một mục, RAM phình tới khi restart (review 22/12).
    if (byText.size > 1_000) byText.clear();
    byText.set(joined, out);
    return out;
}

/** Mục glossary nằm trong ngoặc ở chữ ("Kéo khối \"Khi bấm vào cờ xanh\""): chữ đang gọi đúng tên thuật ngữ, không phải câu thường. */
export function quotedTerms(glossary: GlossaryEntry[] | undefined, text: string): GlossaryEntry[] {
    const src = text.normalize("NFC");
    return glossaryFor(glossary, [src]).filter((g) => pattern(g.source, true).test(src));
}

/**
 * Thuật ngữ bản dịch đã bỏ qua: mục đặt trong ngoặc ở chữ gốc mà chữ đích không có trong bản dịch. Bỏ qua mục nằm trong mục dài hơn
 * đã dịch đúng ("di chuyển" trong "di chuyển … bước").
 */
export function glossaryMisses(glossary: GlossaryEntry[] | undefined, source: string, translated: string): GlossaryEntry[] {
    const src = source.normalize("NFC");
    const hits = quotedTerms(glossary, src);
    const out = translated.normalize("NFC");
    return hits.filter((g) => !pattern(g.target).test(out) && !hits.some((h) => h !== g && h.source.length > g.source.length && pattern(g.source).test(h.source) && pattern(h.target).test(out)));
}

/** Lý do gửi lại model, null khi đủ thuật ngữ. */
export function glossaryProblem(glossary: GlossaryEntry[] | undefined, source: string, translated: string): string | null {
    const misses = glossaryMisses(glossary, source, translated);
    return misses.length ? `must use the glossary wording ${misses.map((g) => `"${g.target}" for "${g.source}"`).join(", ")}` : null;
}

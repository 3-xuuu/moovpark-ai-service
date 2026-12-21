/**
 * T7: gắn ảnh của tài liệu giáo viên (BE gửi `available_media`, ảnh lấy từ `sources/extract?images=1`) vào bài sinh ra.
 * Model chỉ thấy nhãn ngắn m1, m2… kèm mô tả (không thấy mediaId thật nên không chép sai/bịa được); server đổi nhãn → mediaId.
 * Chỗ gắn theo hợp đồng moov-app: khối IMAGE trong `blocks`/`prompt`, `imageMediaId` của thẻ FLASHCARD, `leftImageMediaId` của cặp MATCH.
 */

export interface MediaItem {
    mediaId: string;
    kind: string;
    description?: string | null;
    source_ref?: string | null;
}
export interface MediaLabel {
    label: string;
    mediaId: string;
    description: string | null;
    sourceRef: string | null;
}

// Đủ cho một bài; danh sách dài hơn chỉ tốn token (BE nên gửi ảnh thuộc đoạn tài liệu của bài học).
const MAX_LABELS = 40;
// Loại bài có chỗ đặt ảnh theo hợp đồng (khối IMAGE hoặc trường ảnh riêng).
const BLOCK_FIELDS: Record<string, { field: string; max: number }> = {
    CONTENT: { field: "blocks", max: 30 },
    PASSAGE: { field: "blocks", max: 30 },
    MCQ: { field: "prompt", max: 10 },
    NUMERIC: { field: "prompt", max: 10 },
    WRITING: { field: "prompt", max: 10 },
};
export const MEDIA_TYPES = new Set([...Object.keys(BLOCK_FIELDS), "FLASHCARD", "MATCH"]);

/** Ảnh dùng được (kind IMAGE, có mô tả hoặc vị trí trong tài liệu), đánh nhãn m1…mN theo thứ tự BE gửi. */
export function mediaLabels(media: MediaItem[] | undefined | null): MediaLabel[] {
    const seen = new Set<string>();
    return (media ?? [])
        .filter((m) => m.kind.toUpperCase() === "IMAGE" && (m.description?.trim() || m.source_ref?.trim()) && !seen.has(m.mediaId) && seen.add(m.mediaId))
        .slice(0, MAX_LABELS)
        .map((m, i) => ({ label: `m${i + 1}`, mediaId: m.mediaId, description: m.description?.trim() || null, sourceRef: m.source_ref?.trim() || null }));
}

// Dấu ảnh `sources/extract` để trong chữ ("[ẢNH img-3]").
const SOURCE_MARK = /\[ẢNH (img-\d+)\]/gu;
/** Dấu ảnh trong tài liệu → "[IMAGE mN]" nếu ảnh đó có trong danh sách (model biết ảnh nằm cạnh đoạn nào), không thì xoá. */
export function sourceWithImages(text: string | null, labels: MediaLabel[]): string | null {
    if (!text) return text;
    const byRef = new Map(labels.filter((l) => l.sourceRef).map((l) => [l.sourceRef!, l.label]));
    return text.replace(SOURCE_MARK, (_m, ref: string) => (byRef.has(ref) ? `[IMAGE ${byRef.get(ref)}]` : "")).replace(/\n{3,}/g, "\n\n");
}

/** Dữ liệu ảnh gửi model + câu dặn cách gắn (đặt ở lượt user: phần system giữ tĩnh để cache). */
export function imagesForModel(type: string, labels: MediaLabel[]): { data: { id: string; shows: string | null }[]; rule: string } | null {
    if (!labels.length || !MEDIA_TYPES.has(type)) return null;
    const where =
        type === "FLASHCARD" ? `"image": "m1" on each card whose word a listed picture clearly shows`
        : type === "MATCH" ? `"left_image": "m1" on each pair whose left side a listed picture clearly shows (the picture must not show the right side's words)`
        : type === "CONTENT" || type === "PASSAGE" ? `lines of their own "[IMAGE m1]" in the blocks, right after the text each picture illustrates`
        : `one line of its own "[IMAGE m1]" in the question when the question is about something a listed picture shows (for example ask what the picture shows; the picture must not have the answer written on it)`;
    return {
        data: labels.map((l) => ({ id: l.label, shows: l.description })),
        rule:
            `available_images lists pictures from the teacher's material ("[IMAGE mN]" in source_text marks where each one sits). ` +
            `Learners understand better with them: attach every listed picture that clearly shows what the learner reads at that point (the exact thing, step or screen), as ${where}. ` +
            `Skip decorations, logos, photos of people and pictures that only loosely fit. Use only listed ids, each at most once. ` +
            `With a picture attached the text may say to look at it; never refer to a picture you did not attach.`,
    };
}

type Block = { type: string; markdown?: string; mediaId?: string; alt?: string | null };
const MARK = /\[\s*(?:IMAGE|ẢNH)\s+([\p{L}\p{N}-]{1,12})\s*\]/giu;

/** Tách dấu "[IMAGE mN]" của ảnh có trong danh sách (chưa dùng) thành khối IMAGE đúng chỗ; dấu nhãn lạ/dùng lần hai chỉ bị xoá, không cắt khối. */
function splitBlocks(blocks: Block[], byLabel: Map<string, MediaLabel>, used: Set<string>): Block[] {
    const out: Block[] = [];
    const flush = (s: string) => {
        const t = s.replace(/\n{3,}/g, "\n\n").trim();
        if (t) out.push({ type: "TEXT", markdown: t });
    };
    for (const b of blocks) {
        if (b.type !== "TEXT" || typeof b.markdown !== "string") { out.push(b); continue; }
        let acc = "";
        let last = 0;
        for (const m of b.markdown.matchAll(MARK)) {
            acc += b.markdown.slice(last, m.index);
            last = m.index! + m[0].length;
            const hit = byLabel.get(m[1]!.toLowerCase());
            if (!hit || used.has(hit.label)) continue;
            used.add(hit.label);
            flush(acc);
            acc = "";
            out.push({ type: "IMAGE", mediaId: hit.mediaId, alt: hit.description?.slice(0, 200) ?? null });
        }
        flush(acc + b.markdown.slice(last));
    }
    return out;
}

const imageId = (v: unknown, byLabel: Map<string, MediaLabel>, used: Set<string>): string | null => {
    const hit = typeof v === "string" ? byLabel.get(v.trim().toLowerCase()) : undefined;
    if (!hit || used.has(hit.label)) return null;
    used.add(hit.label);
    return hit.mediaId;
};

/**
 * Gắn ảnh vào `content` đã dựng (gọi sau mọi bước xử lý chữ). `raw` = output model (để đọc "image"/"left_image").
 * Luôn xoá dấu "[IMAGE …]" còn sót (kể cả khi không có ảnh nào) để học sinh không thấy. Trả số ảnh đã gắn.
 */
export function attachMedia(type: string, raw: Record<string, unknown>, content: Record<string, unknown>, labels: MediaLabel[]): number {
    const byLabel = new Map(labels.map((l) => [l.label, l]));
    const used = new Set<string>();
    const spec = BLOCK_FIELDS[type];
    if (spec && Array.isArray(content[spec.field])) {
        const before = content[spec.field] as Block[];
        let after = splitBlocks(before, byLabel, used);
        // Quá số khối hợp đồng cho phép, hoặc chỉ còn ảnh không chữ: bỏ ảnh, giữ chữ (không để BE từ chối cả bài).
        if (after.length > spec.max || !after.some((b) => b.type === "TEXT")) { used.clear(); after = splitBlocks(before, new Map(), used); }
        if (after.length) content[spec.field] = after;
    }
    if (typeof content.explanation === "string") content.explanation = content.explanation.replace(MARK, "").replace(/[ \t]{2,}/g, " ").trim();
    if (type === "FLASHCARD" && Array.isArray(raw.cards)) {
        (content.cards as { imageMediaId: string | null }[]).forEach((c, i) => { c.imageMediaId = imageId((raw.cards as { image?: unknown }[])[i]?.image, byLabel, used); });
    }
    if (type === "MATCH" && Array.isArray(raw.pairs)) {
        (content.pairs as { leftImageMediaId: string | null }[]).forEach((p, i) => { p.leftImageMediaId = imageId((raw.pairs as { left_image?: unknown }[])[i]?.left_image, byLabel, used); });
    }
    return used.size;
}

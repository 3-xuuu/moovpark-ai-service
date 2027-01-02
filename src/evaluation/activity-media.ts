/**
 * T7: gắn ảnh của tài liệu giáo viên (BE gửi `available_media`, ảnh lấy từ `sources/extract?images=1`) vào bài sinh ra.
 * Model chỉ thấy nhãn ngắn m1, m2… kèm mô tả (không thấy mediaId thật nên không chép sai/bịa được); server đổi nhãn → mediaId.
 * Chỗ gắn theo hợp đồng moov-app: khối IMAGE trong `blocks`/`prompt`, `imageMediaId` của thẻ FLASHCARD, `leftImageMediaId` của cặp MATCH;
 * issue 25 (30/12): ảnh chung đầu `prompt` cho các dạng ở `PROMPT_IMAGE`, `imageMediaId` của lựa chọn MCQ, mục ORDER, câu hỏi con và lựa chọn của PASSAGE/LISTENING.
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
// Một ảnh chung cho cả bài: model ghi "image": "mN" ở gốc JSON, server đặt khối IMAGE đầu `content.prompt` (moov-app có ô này cho các dạng dưới, issue 25).
const PROMPT_IMAGE = new Set(["FILL_BLANK", "ORDER", "DIALOGUE", "LISTENING", "SPEAKING", "TALK", "CODE_GRID", "CODE_TEXT", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR"]);
export const MEDIA_TYPES = new Set([...Object.keys(BLOCK_FIELDS), ...PROMPT_IMAGE, "FLASHCARD", "MATCH"]);
// Trần khối của `prompt` ở moov-app (mọi dạng trong PROMPT_IMAGE).
const PROMPT_MAX = 10;
// moov-app lưu mediaId kiểu UUID: mã khác làm BE từ chối cả bài.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REF = /^img-\d+$/;

/**
 * Ảnh dùng được (kind IMAGE, mediaId UUID, có mô tả hoặc vị trí trong tài liệu), đánh nhãn m1…mN. Ảnh có dấu `[ẢNH img-k]` trong
 * `sourceText` (đoạn của bài học) xếp trước theo thứ tự trong chữ, rồi tới ảnh còn lại theo thứ tự BE gửi: BE gửi cả file thì bài
 * vẫn có ảnh của chính đoạn mình trong 40 nhãn. Mọi chỗ gọi phải truyền cùng `sourceText` để nhãn khớp nhau.
 */
export function mediaLabels(media: MediaItem[] | undefined | null, sourceText?: string | null): MediaLabel[] {
    const seen = new Set<string>();
    const usable = (media ?? []).flatMap((m) => {
        const ref = m.source_ref?.trim() && REF.test(m.source_ref.trim()) ? m.source_ref.trim() : null;
        const description = m.description?.trim() || null;
        if (m.kind.toUpperCase() !== "IMAGE" || !UUID.test(m.mediaId) || !(description || ref) || seen.has(m.mediaId)) return [];
        seen.add(m.mediaId);
        return [{ mediaId: m.mediaId, description, sourceRef: ref }];
    });
    const at = (ref: string | null) => (ref && sourceText ? sourceText.indexOf(`[ẢNH ${ref}]`) : -1);
    const inText = usable.filter((m) => at(m.sourceRef) >= 0).sort((a, b) => at(a.sourceRef) - at(b.sourceRef));
    return [...inText, ...usable.filter((m) => at(m.sourceRef) < 0)].slice(0, MAX_LABELS).map((m, i) => ({ label: `m${i + 1}`, ...m }));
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
    const top = `"image": "m1" at the top level of the JSON (one picture shown above the whole activity) when the activity is about something that picture shows`;
    const option = `"image": "m2" on an option the picture shows, written as {"text": "…", "correct": false, "image": "m2"}`;
    const questions = `"image": "m2" on a question about something a picture shows, or on an option the picture shows ({"text": "…", "correct": false, "image": "m3"})`;
    const where =
        type === "FLASHCARD" ? `"image": "m1" on each card whose word a listed picture clearly shows`
        : type === "MATCH" ? `"left_image": "m1" on each pair whose left side a listed picture clearly shows (the picture must not show the right side's words)`
        : type === "CONTENT" ? `lines of their own "[IMAGE m1]" in the blocks, right after the text each picture illustrates`
        : type === "PASSAGE" ? `lines of their own "[IMAGE m1]" in the passage, right after the text each picture illustrates, and ${questions}`
        : type === "ORDER" ? `${top}, or "image": "m2" on an item the picture shows, written as {"text": "…", "image": "m2"}`
        : type === "LISTENING" ? `${top}, or ${questions}`
        : PROMPT_IMAGE.has(type) ? top
        : `one line of its own "[IMAGE m1]" in the question when the question is about something a listed picture shows (for example ask what the picture shows; the picture must not have the answer written on it)${type === "MCQ" ? `, or ${option}` : ""}`;
    return {
        data: labels.map((l) => ({ id: l.label, shows: l.description })),
        rule:
            `available_images lists pictures from the teacher's material ("[IMAGE mN]" in source_text marks where each one sits). ` +
            `Learners understand better with them: attach every listed picture that clearly shows what the learner reads at that point (the exact thing, step or screen), as ${where}. ` +
            // Live 30/12: thẻ từ "Things and animals" lấy từ trong chữ (horse, duck) dù tài liệu có ảnh robot, cá sấu, ếch: ảnh nằm ở trang khác chữ nên model bỏ qua.
            `The pictures are part of the material even when the text never names them: when the topic fits, choose the words, things and questions the pictures show (a card, pair, option or question for each fitting picture) so they can be attached. ` +
            `Skip decorations, logos, photos of people and pictures that only loosely fit. Use only listed ids, each at most once, and put picture marks nowhere else. ` +
            `With a picture attached the text may say to look at it; never refer to a picture you did not attach.`,
    };
}

type Block = { type: string; markdown?: string; mediaId?: string; alt?: string | null };
// Dấu ảnh model viết: "[IMAGE m1]", cả biến thể "![IMAGE m1]", "[IMAGE: m1]".
const MARK = /!?\[\s*(?:IMAGE|ẢNH)\s*:?\s*([\p{L}\p{N}-]{1,12})\s*\]/giu;
// Mọi thứ trông như dấu ảnh (kể cả "[IMAGE m3, m4]"): không bao giờ được tới tay học sinh.
const ANY_MARK = /!?\[\s*(?:IMAGE|ẢNH)\b[^\]\n]{0,40}\]/iu;
/** Chữ có dấu ảnh (mọi biến thể model viết); dấu hỏng thì `mediaProblem` báo riêng. */
export const hasMediaMark = (s: string) => ANY_MARK.test(s);
const ANY_MARK_ALL = new RegExp(ANY_MARK.source, "giu");
// Ô không phải chữ hiển thị (mã nguồn, đáp án máy chấm, id): không đụng tới.
const NOT_TEXT = new Set(["mediaId", "imageMediaId", "leftImageMediaId", "starterMediaId", "id", "type", "code", "solution", "starterCode", "sampleSolution", "tests", "input", "expected", "design", "rubric", "solutionBlocks"]);

/** Xoá dấu ảnh khỏi một chuỗi; chuỗi không có dấu giữ nguyên từng ký tự (không gộp khoảng trắng, giữ thụt lề code). */
export function stripMarks(s: string): string {
    return ANY_MARK.test(s) ? s.replace(ANY_MARK_ALL, "").replace(/[ \t]{2,}/g, " ").replace(/\n{3,}/g, "\n\n").trim() : s;
}

/** Các chuỗi chữ hiển thị trong `content`, trừ ô `skip`. */
function texts(v: unknown, skip: Set<string>, out: string[] = []): string[] {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) for (const x of v) texts(x, skip, out);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!skip.has(k) && !NOT_TEXT.has(k)) texts(x, skip, out);
    return out;
}

/** Tách dấu "[IMAGE mN]" của ảnh có trong danh sách (chưa dùng) thành khối IMAGE đúng chỗ; dấu nhãn lạ/dùng lần hai chỉ bị xoá, không cắt khối. */
function splitBlocks(blocks: Block[], byLabel: Map<string, MediaLabel>, used: Set<string>): Block[] {
    const out: Block[] = [];
    const flush = (s: string) => {
        const t = stripMarks(s.replace(/\n{3,}/g, "\n\n").trim());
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

/**
 * Lỗi mềm (model làm lại một lần) khi dấu ảnh sẽ không thành ảnh: chữ quanh nó có thể đang bảo học sinh "nhìn hình" mà không có hình.
 * Gọi trước khi gắn ảnh, trên `content` đã dựng (dấu còn nguyên trong chữ).
 */
export function mediaProblem(type: string, content: Record<string, unknown>, labels: MediaLabel[]): string | null {
    const spec = BLOCK_FIELDS[type];
    const field = spec?.field;
    const place = !spec ? null : field === "prompt" ? "the question" : type === "PASSAGE" ? "the passage" : "the blocks";
    // Lời giải hiện sau khi làm bài, hình đã ở đề: dấu ở đó chỉ cần xoá.
    const stray = texts(content, new Set([field ?? "", "explanation"])).map((s) => ANY_MARK.exec(s)?.[0]).find(Boolean);
    if (stray) {
        if (place) return `a picture mark appears outside ${place} (found "${stray}"): put "[IMAGE mN]" lines only in ${place}, never in options, answers or other fields`;
        if (MEDIA_TYPES.has(type)) return `do not write picture marks in the text (found "${stray}"): give a picture only in the ${type === "MATCH" ? `"left_image"` : `"image"`} field`;
        return `this activity has no place for pictures: remove "${stray}" and do not refer to a picture`;
    }
    if (!spec || !Array.isArray(content[field!])) return null;
    const byLabel = new Map(labels.map((l) => [l.label, l]));
    const used = new Set<string>();
    for (const b of content[field!] as Block[]) {
        for (const m of typeof b.markdown === "string" ? b.markdown.matchAll(ANY_MARK_ALL) : []) {
            const label = new RegExp(MARK.source, "iu").exec(m[0])?.[1]?.toLowerCase();
            if (!label) return `write each picture on a line of its own as "[IMAGE mN]" with one listed id (found "${m[0]}")`;
            if (!byLabel.has(label)) return labels.length ? `picture "${m[0]}" is not in available_images: use only listed ids` : `there are no pictures for this activity: remove "${m[0]}" and do not refer to a picture`;
            if (used.has(label)) return `picture ${label} is attached twice: attach each picture at most once`;
            used.add(label);
        }
    }
    const after = splitBlocks(content[field!] as Block[], byLabel, new Set());
    if (after.length > spec.max) return `with its pictures ${place} has ${after.length} blocks, more than ${spec.max}: attach fewer pictures or join short paragraphs`;
    if (!after.some((b) => b.type === "TEXT")) return `${place} has only pictures: write its text too`;
    return null;
}

const pick = (v: unknown, byLabel: Map<string, MediaLabel>, used: Set<string>): MediaLabel | null => {
    // Model hay chép nguyên dạng trong source_text: "[IMAGE m1]", "IMAGE m1".
    const label = typeof v === "string" ? /(?<![\p{L}\p{N}])m\d+(?![\p{L}\p{N}])/iu.exec(v)?.[0].toLowerCase() : undefined;
    const hit = label ? byLabel.get(label) : undefined;
    if (!hit || used.has(hit.label)) return null;
    used.add(hit.label);
    return hit;
};
const imageId = (v: unknown, byLabel: Map<string, MediaLabel>, used: Set<string>): string | null => pick(v, byLabel, used)?.mediaId ?? null;
const rawList = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v : []).map((x) => (x && typeof x === "object" ? (x as Record<string, unknown>) : { text: x }));
const key = (v: unknown) => (typeof v === "string" ? v.normalize("NFC").trim().toLowerCase() : "");
/** Ảnh từng mục: tìm mục đã dựng theo chữ (server xáo lựa chọn, gộp mảnh ORDER, bỏ câu con nên không theo vị trí); mục đổi chữ thì mất ảnh. */
function itemImages(items: unknown, raw: unknown, textField: string, byLabel: Map<string, MediaLabel>, used: Set<string>): void {
    if (!Array.isArray(items)) return;
    for (const r of rawList(raw)) {
        if (r.image === undefined || r.image === null) continue;
        const item = (items as Record<string, unknown>[]).find((x) => !x.imageMediaId && key(x[textField]) && key(x[textField]) === key(r[textField]));
        const id = item ? imageId(r.image, byLabel, used) : null;
        if (id) item!.imageMediaId = id;
    }
}

/**
 * Gắn ảnh vào `content` đã dựng (gọi sau mọi bước xử lý chữ). `raw` = output model (để đọc "image"/"left_image").
 * Luôn xoá dấu "[IMAGE …]" còn sót ở mọi ô chữ (kể cả khi không có ảnh nào) để học sinh không thấy. Trả số ảnh đã gắn.
 */
export function attachMedia(type: string, raw: Record<string, unknown>, content: Record<string, unknown>, labels: MediaLabel[]): number {
    const byLabel = new Map(labels.map((l) => [l.label, l]));
    const used = new Set<string>();
    const spec = BLOCK_FIELDS[type];
    if (spec && Array.isArray(content[spec.field])) {
        const before = content[spec.field] as Block[];
        let after = splitBlocks(before, byLabel, used);
        // Quá số khối hợp đồng cho phép: bỏ ảnh từ cuối (nối lại hai đoạn chữ hai bên) tới khi vừa, không để BE từ chối cả bài.
        while (after.length > spec.max && after.some((b) => b.type === "IMAGE")) {
            const i = after.map((b) => b.type).lastIndexOf("IMAGE");
            used.delete(labels.find((l) => l.mediaId === after[i]!.mediaId)!.label);
            const [prev, next] = [after[i - 1], after[i + 1]];
            if (prev?.type === "TEXT" && next?.type === "TEXT") after.splice(i - 1, 3, { type: "TEXT", markdown: `${prev.markdown}\n\n${next.markdown}` });
            else after.splice(i, 1);
        }
        // Chỉ còn ảnh không chữ: bỏ ảnh. Không còn gì (đề chỉ là một dấu ảnh) thì bài không dùng được.
        if (!after.some((b) => b.type === "TEXT")) {
            used.clear();
            after = after.filter((b) => b.type !== "IMAGE");
        }
        if (!after.length) throw new Error(`${spec.field} holds only a picture mark: write the text of the ${spec.field === "prompt" ? "question" : "content"}`);
        content[spec.field] = after;
    }
    if (type === "FLASHCARD" && Array.isArray(raw.cards)) {
        (content.cards as { imageMediaId: string | null }[]).forEach((c, i) => { c.imageMediaId = imageId((raw.cards as { image?: unknown }[])[i]?.image, byLabel, used); });
    }
    if (type === "MATCH" && Array.isArray(raw.pairs)) {
        (content.pairs as { leftImageMediaId: string | null }[]).forEach((p, i) => { p.leftImageMediaId = imageId((raw.pairs as { left_image?: unknown }[])[i]?.left_image, byLabel, used); });
    }
    if (PROMPT_IMAGE.has(type)) {
        const prompt = Array.isArray(content.prompt) ? (content.prompt as Block[]) : [];
        const hit = prompt.length < PROMPT_MAX ? pick(raw.image, byLabel, used) : null;
        if (hit) content.prompt = [{ type: "IMAGE", mediaId: hit.mediaId, alt: hit.description?.slice(0, 200) ?? null }, ...prompt];
    }
    if (type === "MCQ") itemImages(content.options, raw.options, "text", byLabel, used);
    if (type === "ORDER") itemImages(content.items, raw.items, "text", byLabel, used);
    if ((type === "PASSAGE" || type === "LISTENING") && Array.isArray(content.questions)) {
        itemImages(content.questions, raw.questions, "prompt", byLabel, used);
        const rq = rawList(raw.questions);
        for (const q of content.questions as Record<string, unknown>[]) itemImages(q.options, rq.find((r) => key(r.prompt) === key(q.prompt))?.options, "text", byLabel, used);
    }
    scrubMarks(content);
    return used.size;
}

/** Xoá dấu ảnh sót ở mọi ô chữ (lựa chọn, thẻ, cặp, câu con, lời giải…), bỏ qua ô mã/id. */
function scrubMarks(v: unknown): void {
    const entries: [string | number, unknown][] = Array.isArray(v) ? v.map((x, i) => [i, x]) : v && typeof v === "object" ? Object.entries(v) : [];
    for (const [k, x] of entries) {
        if (typeof k === "string" && NOT_TEXT.has(k)) continue;
        if (typeof x === "string") (v as Record<string | number, unknown>)[k] = stripMarks(x);
        else scrubMarks(x);
    }
}

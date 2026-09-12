/**
 * chunk — cắt text theo KÝ TỰ ~1.500, overlap 200, ưu tiên ranh giới đoạn/câu (plan §6.2).
 * Không đếm token: tokenizer Qwen ≠ tiktoken, đếm ký tự đủ ổn định.
 *
 * Contextual chunking: mỗi chunk nhớ heading gần nhất (dòng markdown `#…` hoặc dòng ngắn
 * viết HOA / kết thúc ':') → khi embed nối "{title} › {heading}\n{chunk}" để tăng recall.
 */

export interface Chunk {
    seq: number;
    heading: string | null;
    content: string;
}

export const CHUNK_SIZE = 1500;
export const CHUNK_OVERLAP = 200;

function isHeading(line: string): boolean {
    const l = line.trim();
    if (!l || l.length > 80) return false;
    if (/^#{1,6}\s+\S/.test(l)) return true;
    if (/^\d+(\.\d+)*[.)]?\s+\S/.test(l) && l.length < 60) return true; // "1. Học phí", "2.1 Lớp"
    if (l.endsWith(":") && l.length < 50) return true;
    if (l === l.toUpperCase() && /[A-ZÀ-Ỹ]/.test(l) && l.split(/\s+/).length <= 8) return true;
    return false;
}

function cleanHeading(line: string): string {
    return line.trim().replace(/^#{1,6}\s+/, "").replace(/:$/, "").trim();
}

/** Tách text thành đoạn, mỗi đoạn kèm heading hiện hành. */
function paragraphs(text: string): { heading: string | null; text: string }[] {
    const out: { heading: string | null; text: string }[] = [];
    let heading: string | null = null;
    for (const raw of text.split(/\n{2,}/)) {
        const block = raw.trim();
        if (!block) continue;
        const lines = block.split("\n");
        if (lines.length === 1 && isHeading(lines[0]!)) {
            heading = cleanHeading(lines[0]!);
            continue;
        }
        // Đoạn bắt đầu bằng heading rồi nội dung theo sau.
        if (lines.length > 1 && isHeading(lines[0]!)) {
            heading = cleanHeading(lines[0]!);
            out.push({ heading, text: lines.slice(1).join("\n").trim() });
            continue;
        }
        out.push({ heading, text: block });
    }
    return out;
}

/** Cắt 1 đoạn quá dài ở ranh giới câu, overlap. */
function splitLong(text: string, size: number, overlap: number): string[] {
    const parts: string[] = [];
    let start = 0;
    while (start < text.length) {
        let end = Math.min(text.length, start + size);
        if (end < text.length) {
            // lùi về dấu kết câu / xuống dòng gần nhất trong 30% cuối.
            const window = text.slice(start + Math.floor(size * 0.7), end);
            const m = window.search(/[.!?。\n][^.!?。\n]*$/);
            if (m >= 0) end = start + Math.floor(size * 0.7) + m + 1;
        }
        parts.push(text.slice(start, end).trim());
        if (end >= text.length) break;
        start = Math.max(end - overlap, start + 1);
    }
    return parts.filter(Boolean);
}

export function chunkText(text: string, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP): Chunk[] {
    const out: Chunk[] = [];
    let buf = "";
    let bufHeading: string | null = null;
    const flush = () => {
        if (buf.trim()) out.push({ seq: out.length, heading: bufHeading, content: buf.trim() });
        buf = "";
    };
    for (const p of paragraphs(text)) {
        // Đổi heading → chốt chunk hiện tại để chunk không lẫn 2 mục.
        if (buf && p.heading !== bufHeading) flush();
        bufHeading = p.heading;
        if (p.text.length > size) {
            flush();
            for (const piece of splitLong(p.text, size, overlap)) out.push({ seq: out.length, heading: p.heading, content: piece });
            continue;
        }
        if (buf.length + p.text.length + 2 > size) {
            flush();
            // overlap: giữ đuôi chunk trước làm đầu chunk sau.
            const prev = out[out.length - 1];
            if (prev && overlap > 0) buf = prev.content.slice(-overlap) + "\n";
            bufHeading = p.heading;
        }
        buf += (buf ? "\n\n" : "") + p.text;
    }
    flush();
    return out;
}

/** Text đưa vào embed: kèm ngữ cảnh (plan §6.2). */
export function embedText(title: string, c: Chunk): string {
    return `${title}${c.heading ? ` › ${c.heading}` : ""}\n${c.content}`;
}

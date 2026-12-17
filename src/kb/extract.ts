import { inflateRawSync } from "node:zlib";
import mammoth from "mammoth";
import { extractText as pdfText, getDocumentProxy } from "unpdf";

/**
 * extract — bytes → text thuần theo mime/đuôi file (plan §6.2).
 * PDF: unpdf (pdf.js mới, text layer). PDF scan (không có text) → trả rỗng → FAILED "no text"
 * (OCR bằng Qwen vision để Phase sau). DOCX: mammoth (giữ heading dạng markdown '#').
 * Bỏ pdf-parse 2026-11-25: pdf.js 2017 bên trong ném "bad XRef entry" với PDF Chrome/LibreOffice
 * xuất (5/6 file tiếng Việt thử), unpdf đọc đúng cả 5.
 * PPTX/XLSX (2026-11-30): Studio cho chọn .pptx/.xlsx/.html nhưng trước đây đều bị 400 → đọc XML trong file zip.
 */

export type Kind = "pdf" | "image" | "docx" | "pptx" | "xlsx" | "html" | "text";
export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp";

export function detectKind(fileName: string | undefined, mime: string | undefined, bytes?: Buffer): Kind | null {
    const ext = (fileName ?? "").toLowerCase().split(".").pop() ?? "";
    // Nội dung thật thắng tên file: giáo viên hay đổi đuôi (file Word đặt tên .doc hay .pdf → trước đây báo "file hỏng").
    if (bytes?.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
    if (!["txt", "md", "markdown", "csv", "html", "htm"].includes(ext) && imageMediaType(bytes ?? Buffer.alloc(0))) return "image";
    if (bytes?.subarray(0, 2).toString("latin1") === "PK") {
        if (bytes.includes("word/document.xml")) return "docx";
        if (bytes.includes("ppt/slides/")) return "pptx";
        if (bytes.includes("xl/worksheets/")) return "xlsx";
    }
    const m = (mime ?? "").toLowerCase();
    if (ext === "pdf" || m === "application/pdf") return "pdf";
    if (ext === "docx" || m.includes("wordprocessingml")) return "docx";
    if (ext === "pptx" || m.includes("presentationml")) return "pptx";
    if (ext === "xlsx" || m.includes("spreadsheetml")) return "xlsx";
    if (["html", "htm"].includes(ext) || m === "text/html" || /^\s*<(!doctype html|html)/i.test(bytes?.subarray(0, 200).toString("latin1") ?? "")) return "html";
    if (["txt", "md", "markdown", "csv"].includes(ext) || m.startsWith("text/")) return "text";
    return null;
}

export function imageMediaType(bytes: Buffer): ImageMediaType | null {
    if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
    if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
    return null;
}

export async function extractPdf(buf: Buffer): Promise<{ text: string; pages: number }> {
    // Uint8Array mới = bản sao: pdf.js có thể chiếm (detach) buffer nó nhận. verbosity 0 → không in cảnh báo pdf.js ra log.
    // shortcut: pdf.js chạy trên main thread, PDF rất nặng chặn event loop (cả WS chat) vài giây; nhiều file lớn thì chuyển sang worker_threads.
    const pdf = await getDocumentProxy(new Uint8Array(buf), { verbosity: 0 });
    try {
        const result = await pdfText(pdf, { mergePages: true });
        return { text: normalize(result.text as string), pages: result.totalPages };
    } finally {
        // pdf.js 5+ bỏ PDFDocumentProxy.destroy(); huỷ loadingTask là giải phóng tài liệu.
        await pdf.loadingTask.destroy();
    }
}

export async function extractText(buf: Buffer, kind: Kind): Promise<string> {
    switch (kind) {
        case "pdf":
            return (await extractPdf(buf)).text;
        case "image":
            throw new Error("images must be processed by OCR");
        case "docx": {
            // convertToHtml rồi hạ về text giữ heading dạng "# …" → chunker bắt được ngữ cảnh.
            const r = await mammoth.convertToHtml({ buffer: buf });
            return normalize(htmlToText(r.value));
        }
        case "pptx":
            return normalize(pptxText(buf));
        case "xlsx":
            return normalize(xlsxText(buf));
        case "html":
            return normalize(htmlToText(decodeText(buf).replace(/<(script|style|head|svg|noscript)\b[\s\S]*?<\/\1>/gi, "").replace(/<!--[\s\S]*?-->/g, "")));
        case "text":
            return normalize(decodeText(buf));
    }
}

// ---- File Office (.pptx/.xlsx) = zip chứa XML ----

/**
 * Đọc các file trong zip mà `want` chọn. Tự viết (~20 dòng) để khỏi thêm thư viện.
 * shortcut: không hỗ trợ zip64 (file > 4GB) và zip mã hoá; Office không dùng cho file bài giảng thường.
 */
function unzip(buf: Buffer, want: (name: string) => boolean): Map<string, Buffer> {
    let e = buf.length - 22;
    while (e >= Math.max(0, buf.length - 65_557) && buf.readUInt32LE(e) !== 0x06054b50) e--;
    if (e < 0 || buf.readUInt32LE(e) !== 0x06054b50) throw new Error("not a zip file");
    const out = new Map<string, Buffer>();
    let p = buf.readUInt32LE(e + 16);
    for (let i = buf.readUInt16LE(e + 10); i > 0; i--) {
        if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error("bad zip directory");
        const method = buf.readUInt16LE(p + 10);
        const size = buf.readUInt32LE(p + 20);
        const nameLen = buf.readUInt16LE(p + 28);
        const name = buf.toString("utf8", p + 46, p + 46 + nameLen);
        if (want(name)) {
            const local = buf.readUInt32LE(p + 42);
            const data = buf.subarray(local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)).subarray(0, size);
            // Trần 50MB mỗi file XML: chặn zip bomb.
            out.set(name, method === 0 ? data : inflateRawSync(data, { maxOutputLength: 50 * 1024 * 1024 }));
        }
        p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    }
    return out;
}

const xmlDecode = (s: string) =>
    s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(parseInt(n, 16)))
        .replace(/&amp;/g, "&");
/** Chữ trong các thẻ `<tag>` (a:t của PowerPoint, t của Excel), nối lại. */
const runs = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, "g"))].map((m) => xmlDecode(m[1] ?? "")).join("");
const byNumber = (files: Map<string, Buffer>, re: RegExp) =>
    [...files.entries()].map(([name, data]) => ({ n: Number(re.exec(name)?.[1] ?? 0), xml: data.toString("utf8") })).sort((a, b) => a.n - b.n);

/** PowerPoint: mỗi slide "## Slide n" + từng đoạn; kèm ghi chú của giáo viên (notes) nếu có. */
function pptxText(buf: Buffer): string {
    const files = unzip(buf, (n) => /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/.test(n));
    const para = (xml: string) => xml.split(/<\/a:p>/).map((p) => runs(p, "a:t").trim()).filter(Boolean);
    const notes = new Map(byNumber(new Map([...files].filter(([n]) => n.includes("notesSlide"))), /notesSlide(\d+)/).map((x) => [x.n, x.xml]));
    return byNumber(new Map([...files].filter(([n]) => n.startsWith("ppt/slides/"))), /slide(\d+)\.xml/)
        .map(({ n, xml }) => {
            // Notes có ô số trang ("3"): bỏ dòng chỉ có số.
            const note = para(notes.get(n) ?? "").filter((l) => !/^\d+$/.test(l));
            const lines = [...para(xml), ...(note.length ? ["Ghi chú: " + note.join(" ")] : [])];
            // Slide chỉ có hình: bỏ, không để lại tiêu đề trống (test thật: deck toàn hình ra "## Slide 1…5", AI bịa bài từ đó).
            return lines.length ? [`## Slide ${n}`, ...lines].join("\n") : "";
        })
        .filter(Boolean)
        .join("\n\n");
}

/** Excel: mỗi sheet "## Sheet n", mỗi hàng các ô nối bằng " | ". */
function xlsxText(buf: Buffer): string {
    const files = unzip(buf, (n) => n === "xl/sharedStrings.xml" || /^xl\/worksheets\/sheet\d+\.xml$/.test(n));
    const shared = (files.get("xl/sharedStrings.xml")?.toString("utf8") ?? "").split(/<\/si>/).slice(0, -1).map((si) => runs(si, "t"));
    return byNumber(new Map([...files].filter(([n]) => n.startsWith("xl/worksheets/"))), /sheet(\d+)\.xml/)
        .map(({ n, xml }) => {
            const rows = [...xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)].map((r) =>
                [...(r[1] ?? "").matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)]
                    .map((c) => {
                        const attrs = c[1] ?? "";
                        const body = c[2] ?? "";
                        if (/t="s"/.test(attrs)) return shared[Number(/<v>(\d+)<\/v>/.exec(body)?.[1])] ?? "";
                        if (/t="inlineStr"/.test(attrs)) return runs(body, "t");
                        return xmlDecode(/<v>([^<]*)<\/v>/.exec(body)?.[1] ?? "");
                    })
                    .map((v) => v.trim())
                    .filter(Boolean)
                    .join(" | "),
            ).filter(Boolean);
            return rows.length ? [`## Sheet ${n}`, ...rows].join("\n") : "";
        })
        .filter(Boolean)
        .join("\n\n");
}

/** HTML (mammoth) → text: heading → "# ", li → "- ", p/br → xuống dòng, bỏ tag còn lại. */
export function htmlToText(html: string): string {
    return html
        .replace(/<h([1-6])[^>]*>/gi, (_m, n: string) => "\n\n" + "#".repeat(Number(n)) + " ")
        .replace(/<\/h[1-6]>/gi, "\n\n")
        .replace(/<li[^>]*>/gi, "\n- ")
        .replace(/<\/(p|div|tr|table|ul|ol)>/gi, "\n\n")
        .replace(/<br\s*\/?>/gi, "\n")
        .replace(/<\/t[dh]>/gi, " | ")
        .replace(/<[^>]+>/g, "")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'");
}

// Ký tự điều khiển (trừ \t \n) — hay lọt từ PDF text layer.
// eslint-disable-next-line no-control-regex -- cố ý khớp ký tự điều khiển
const CONTROL_CHARS = new RegExp("[\\x00-\\x08\\x0b\\x0c\\x0e-\\x1f]", "g");

/** Gọn whitespace, bỏ ký tự điều khiển, giữ xuống dòng đoạn. */
/**
 * .txt người dùng thật: Word/Notepad lưu "Unicode" = UTF-16 có BOM (đọc UTF-8 ra toàn "�"); file "ANSI" tiếng Việt cũ =
 * windows-1258 (không phải UTF-8 hợp lệ). Còn lại UTF-8, BOM được bỏ.
 */
function decodeText(buf: Buffer): string {
    if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder("utf-16le").decode(buf.subarray(2));
    if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder("utf-16be").decode(buf.subarray(2));
    // Ảnh, file chạy… đổi đuôi .txt: file chữ không có byte 0. Test thật 2026-11-30: ảnh PNG đặt tên .txt ra 3.000 ký tự rác,
    // AI còn tạo câu hỏi "tài liệu này là loại file gì?".
    if (buf.includes(0)) throw new Error("binary file, not text");
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(buf);
    } catch {
        return new TextDecoder("windows-1258").decode(buf);
    }
}

export function normalize(s: string): string {
    return s
        // File soạn trên Mac / PDF hay để dấu tiếng Việt tách rời (NFD): nhìn giống hệt nhưng so chuỗi với đáp án thì lệch.
        .normalize("NFC")
        .replace(/\r\n?/g, "\n")
        .replace(CONTROL_CHARS, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

export function truncateText(text: string, maxChars: number): { text: string; total_chars: number; truncated: boolean } {
    return { text: text.slice(0, maxChars), total_chars: text.length, truncated: text.length > maxChars };
}

import mammoth from "mammoth";
import { extractText as pdfText, getDocumentProxy } from "unpdf";

/**
 * extract — bytes → text thuần theo mime/đuôi file (plan §6.2).
 * PDF: unpdf (pdf.js mới, text layer). PDF scan (không có text) → trả rỗng → FAILED "no text"
 * (OCR bằng Qwen vision để Phase sau). DOCX: mammoth (giữ heading dạng markdown '#').
 * Bỏ pdf-parse 2026-11-25: pdf.js 2017 bên trong ném "bad XRef entry" với PDF Chrome/LibreOffice
 * xuất (5/6 file tiếng Việt thử), unpdf đọc đúng cả 5.
 */

export type Kind = "pdf" | "docx" | "text";

export function detectKind(fileName: string | undefined, mime: string | undefined): Kind | null {
    const ext = (fileName ?? "").toLowerCase().split(".").pop() ?? "";
    const m = (mime ?? "").toLowerCase();
    if (ext === "pdf" || m === "application/pdf") return "pdf";
    if (ext === "docx" || m.includes("wordprocessingml")) return "docx";
    if (["txt", "md", "markdown", "csv"].includes(ext) || m.startsWith("text/")) return "text";
    return null;
}

export async function extractText(buf: Buffer, kind: Kind): Promise<string> {
    switch (kind) {
        case "pdf": {
            // Uint8Array mới = bản sao: pdf.js có thể chiếm (detach) buffer nó nhận. verbosity 0 → không in cảnh báo pdf.js ra log.
            // shortcut: pdf.js chạy trên main thread, PDF rất nặng chặn event loop (cả WS chat) vài giây; nhiều file lớn thì chuyển sang worker_threads.
            const pdf = await getDocumentProxy(new Uint8Array(buf), { verbosity: 0 });
            try {
                return normalize((await pdfText(pdf, { mergePages: true })).text);
            } finally {
                // pdf.js 5+ bỏ PDFDocumentProxy.destroy(); huỷ loadingTask là giải phóng tài liệu.
                await pdf.loadingTask.destroy();
            }
        }
        case "docx": {
            // convertToHtml rồi hạ về text giữ heading dạng "# …" → chunker bắt được ngữ cảnh.
            const r = await mammoth.convertToHtml({ buffer: buf });
            return normalize(htmlToText(r.value));
        }
        case "text":
            return normalize(buf.toString("utf8"));
    }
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
export function normalize(s: string): string {
    return s
        .replace(/\r\n?/g, "\n")
        .replace(CONTROL_CHARS, "")
        .replace(/[ \t]+\n/g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

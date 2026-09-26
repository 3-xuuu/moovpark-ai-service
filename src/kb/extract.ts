import { createRequire } from "node:module";
import mammoth from "mammoth";

/**
 * extract — bytes → text thuần theo mime/đuôi file (plan §6.2).
 * PDF: pdf-parse (text layer). PDF scan (không có text) → trả rỗng → FAILED "no text"
 * (OCR bằng Qwen vision để Phase sau). DOCX: mammoth (giữ heading dạng markdown '#').
 */
const require = createRequire(import.meta.url);
// pdf-parse là CJS; import default qua require để tránh lỗi ESM interop.
const pdfParse = require("pdf-parse") as (buf: Buffer) => Promise<{ text: string; numpages: number }>;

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
            const r = await pdfParse(buf);
            return normalize(r.text);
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

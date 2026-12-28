import { spawn } from "node:child_process";
import { inflateRawSync } from "node:zlib";
import path from "node:path";
import { extractText as pdfText, getDocumentProxy } from "unpdf";

/**
 * extract — bytes → text thuần theo mime/đuôi file (plan §6.2).
 * PDF: unpdf (pdf.js mới, text layer). PDF scan (không có text) → trả rỗng → FAILED "no text"
 * (OCR bằng Qwen vision để Phase sau). DOCX: tự đọc XML (`docxText`, giữ heading dạng markdown '#').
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

/** Word/PowerPoint/Excel đời cũ (.doc/.ppt/.xls, OLE2): chưa đọc được, route báo rõ cách đổi sang .docx/.pptx/.xlsx. */
export function legacyOffice(fileName: string | undefined, bytes: Buffer): boolean {
    return bytes.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) || /\.(doc|ppt|xls)$/i.test(fileName ?? "");
}

export function imageMediaType(bytes: Buffer): ImageMediaType | null {
    if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
    if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
    if (bytes.length >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") return "image/webp";
    return null;
}

/** Nối trang như unpdf `mergePages: true` (chữ PDF giữ y như trước khi đọc theo từng trang). */
export const mergePdfPages = (pages: string[]) => normalize(pages.join("\n").replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n"));

export async function extractPdf(buf: Buffer): Promise<{ text: string; pages: number; pageTexts: string[] }> {
    // Uint8Array mới = bản sao: pdf.js có thể chiếm (detach) buffer nó nhận. verbosity 0 → không in cảnh báo pdf.js ra log.
    // shortcut: pdf.js chạy trên main thread, PDF rất nặng chặn event loop (cả WS chat) vài giây; nhiều file lớn thì chuyển sang worker_threads.
    const pdf = await getDocumentProxy(new Uint8Array(buf), { verbosity: 0 });
    try {
        // Theo từng trang (T6): PDF lẫn trang chữ và trang scan thì chỉ trang scan đi OCR.
        const result = await pdfText(pdf, { mergePages: false });
        const pageTexts = result.text as string[];
        return { text: mergePdfPages(pageTexts), pages: result.totalPages, pageTexts };
    } finally {
        // pdf.js 5+ bỏ PDFDocumentProxy.destroy(); huỷ loadingTask là giải phóng tài liệu.
        await pdf.loadingTask.destroy();
    }
}

/**
 * PDF lớn (trên 30 MB, tới 400 MB, issue 21 hộp thư 28/12) đọc thẳng từ đĩa bằng pdftotext (poppler, đã cài cho OCR): pdf.js nạp cả file vào RAM
 * mà container chỉ có 400 MB. pdftotext ngăn trang bằng "\f". Giữ tối đa `keepChars` ký tự, phần sau chỉ đếm (`totalChars`).
 */
export function extractPdfFile(file: string, keepChars: number, timeoutMs: number, signal?: AbortSignal): Promise<{ text: string; pages: number; totalChars: number }> {
    return new Promise((resolve, reject) => {
        const child = spawn("pdftotext", ["-q", "-enc", "UTF-8", file, "-"], { stdio: ["ignore", "pipe", "ignore"], timeout: timeoutMs, signal });
        let raw = "";
        let total = 0;
        let breaks = 0;
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk: string) => {
            total += chunk.length;
            breaks += chunk.split("\f").length - 1;
            if (raw.length < keepChars) raw += chunk.slice(0, keepChars - raw.length);
        });
        child.on("error", (e) => reject((e as NodeJS.ErrnoException).code === "ENOENT" ? new Error("pdftotext not installed", { cause: e }) : e));
        child.on("close", (code, sig) => {
            if (code !== 0) return reject(new Error(`pdftotext exited with ${sig ?? code}`));
            // Trang cuối cũng kết thúc bằng "\f"; file không có "\f" nào vẫn là 1 trang.
            const pages = raw.split("\f");
            if (pages.at(-1) === "") pages.pop();
            const text = mergePdfPages(pages);
            resolve({ text, pages: Math.max(1, breaks), totalChars: total > raw.length ? total : text.length });
        });
    });
}

export async function extractText(buf: Buffer, kind: Kind): Promise<string> {
    switch (kind) {
        case "pdf":
            return (await extractPdf(buf)).text;
        case "image":
            throw new Error("images must be processed by OCR");
        case "docx":
            return normalize(docxText(buf));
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

// ---- Ảnh nhúng trong file (T6) ----

/** Ảnh thô lấy từ file, chưa lọc. `n` = số thứ tự của dấu `[ẢNH #n]` tạm trong chữ; `page` = trang PDF/slide. */
export interface RawImage {
    n: number;
    data: Buffer;
    page?: number;
}
export const rawImageMark = (n: number) => `[ẢNH #${n}]`;
const RAW_MARK_IN_TEXT = /\[ẢNH #\d+\]/gu;

/** Word kèm ảnh: mỗi ảnh để lại dấu `[ẢNH #n]` đúng chỗ trong chữ (dòng riêng; trong bảng thì nằm trong ô). */
export function docxWithImages(buf: Buffer): { text: string; images: RawImage[] } {
    const images: RawImage[] = [];
    return { text: normalize(docxText(buf, images)), images };
}

/** PowerPoint kèm ảnh: dấu `[ẢNH #n]` sau chữ của slide; slide chỉ có hình giờ được giữ (có ảnh để gắn bài). */
export function pptxWithImages(buf: Buffer): { text: string; images: RawImage[] } {
    const images: RawImage[] = [];
    return { text: normalize(pptxText(buf, images)), images };
}

// ---- File Office (.pptx/.xlsx) = zip chứa XML ----

const MB = 1024 * 1024;
/**
 * Đọc các file trong zip mà `want` chọn. Tự viết (~20 dòng) để khỏi thêm thư viện.
 * Chặn zip bomb: trần mỗi file (`maxEntry`) và tổng sau giải nén (`maxTotal`). Mặc định vượt trần là lỗi (422); `lenient` (ảnh) thì bỏ
 * file đó / dừng lấy thêm, chữ vẫn đọc được.
 * shortcut: không hỗ trợ zip64 (file > 4GB) và zip mã hoá; Office không dùng cho file bài giảng thường.
 */
function unzip(buf: Buffer, want: (name: string) => boolean, { maxEntry = 30 * MB, maxTotal = 120 * MB, lenient = false } = {}): Map<string, Buffer> {
    let e = buf.length - 22;
    while (e >= Math.max(0, buf.length - 65_557) && buf.readUInt32LE(e) !== 0x06054b50) e--;
    if (e < 0 || buf.readUInt32LE(e) !== 0x06054b50) throw new Error("not a zip file");
    const out = new Map<string, Buffer>();
    let total = 0;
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
            let file: Buffer | null = null;
            try {
                if (method === 0 && data.length > maxEntry) throw new Error(`zip entry ${name} too large`);
                file = method === 0 ? data : inflateRawSync(data, { maxOutputLength: Math.max(1, Math.min(maxEntry, maxTotal - total)) });
            } catch (error) {
                if (!lenient) throw error;
            }
            if (file && total + file.length > maxTotal) {
                if (!lenient) throw new Error("zip content too large");
                file = null;
            }
            if (file) {
                total += file.length;
                out.set(name, file);
            } else out.set(name, Buffer.alloc(0)); // lenient: file vượt trần để rỗng, pickImages đếm too_large thay vì mất hẳn
        }
        p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    }
    return out;
}

/** rId → đường dẫn trong zip của các quan hệ ẢNH (bỏ link ngoài, OLE, video…); `base` = thư mục của file chứa rels ("word/", "ppt/slides/"). */
function imageRels(rels: string, base: string): Map<string, string> {
    const out = new Map<string, string>();
    for (const [, attrs] of rels.matchAll(/<Relationship\b([^>]*)>/g)) {
        const id = /\bId="([^"]+)"/.exec(attrs!)?.[1];
        const file = /\bTarget="([^"]+)"/.exec(attrs!)?.[1];
        if (id && file && /\bType="[^"]*\/image"/.test(attrs!) && !/TargetMode="External"/.test(attrs!)) out.set(id, file.startsWith("/") ? file.slice(1) : path.posix.normalize(base + file));
    }
    return out;
}
/** Ảnh được trỏ tới: lượt unzip riêng, trần 8 MB mỗi ảnh (trên trần OCR) và 60 MB tổng; ảnh vượt trần trả buffer rỗng để pickImages đếm too_large. */
const mediaFiles = (buf: Buffer, wanted: Set<string>) => (wanted.size ? unzip(buf, (n) => wanted.has(n), { maxEntry: 8 * MB, maxTotal: 60 * MB, lenient: true }) : new Map<string, Buffer>());

const xmlDecode = (s: string) =>
    s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
        .replace(/&#(\d+);/g, (_m, n: string) => String.fromCodePoint(Number(n)))
        .replace(/&#x([0-9a-f]+);/gi, (_m, n: string) => String.fromCodePoint(parseInt(n, 16)))
        .replace(/&amp;/g, "&");
/** Chữ trong các thẻ `<tag>` (a:t của PowerPoint, t của Excel), nối lại. */
const runs = (xml: string, tag: string) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, "g"))].map((m) => xmlDecode(m[1] ?? "")).join("");
const byNumber = (files: Map<string, Buffer>, re: RegExp) =>
    [...files.entries()].map(([name, data]) => ({ n: Number(re.exec(name)?.[1] ?? 0), xml: data.toString("utf8") })).sort((a, b) => a.n - b.n);

/** PowerPoint: mỗi slide "## Slide n" + từng đoạn; kèm ghi chú của giáo viên (notes) nếu có. Có `images` thì gom cả ảnh trong slide. */
function pptxText(buf: Buffer, images?: RawImage[]): string {
    const files = unzip(buf, (n) => /^ppt\/(slides\/slide|notesSlides\/notesSlide)\d+\.xml$/.test(n) || (images !== undefined && /^ppt\/slides\/_rels\/slide\d+\.xml\.rels$/.test(n)));
    // Ảnh của slide: <a:blip r:embed="rIdN"> → file rels → ../media/imageK.png.
    const relsOf = new Map([...files].filter(([n]) => n.endsWith(".rels")).map(([n, data]) => [n, imageRels(data.toString("utf8"), "ppt/slides/")]));
    const media = images ? mediaFiles(buf, new Set([...relsOf.values()].flatMap((m) => [...m.values()]))) : new Map<string, Buffer>();
    const slideImages = (n: number, xml: string) => {
        if (!images) return [];
        const target = relsOf.get(`ppt/slides/_rels/slide${n}.xml.rels`);
        return [...xml.matchAll(/<a:blip\b[^>]*?r:embed="([^"]+)"/g)].flatMap((m) => {
            const file = target?.get(m[1]!);
            const data = file ? media.get(file) : undefined;
            if (!data) return [];
            images.push({ n: images.length + 1, data, page: n });
            return [rawImageMark(images.length)];
        });
    };
    const para = (xml: string) => xml.split(/<\/a:p>/).map((p) => runs(p, "a:t").trim()).filter(Boolean);
    const notes = new Map(byNumber(new Map([...files].filter(([n]) => n.includes("notesSlide"))), /notesSlide(\d+)/).map((x) => [x.n, x.xml]));
    return byNumber(new Map([...files].filter(([n]) => /^ppt\/slides\/slide\d+\.xml$/.test(n))), /slide(\d+)\.xml/)
        .map(({ n, xml }) => {
            // Notes có ô số trang ("3"): bỏ dòng chỉ có số.
            const note = para(notes.get(n) ?? "").filter((l) => !/^\d+$/.test(l));
            const lines = [...para(xml), ...slideImages(n, xml), ...(note.length ? ["Ghi chú: " + note.join(" ")] : [])];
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

// Một lượt quét document.xml: chữ (w:t), mở/đóng đoạn/bảng/hàng/ô/mc:Choice, tab/xuống dòng, kiểu đoạn, đánh số, ảnh (a:blip, v:imagedata).
const DOCX_TOKEN = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<(\/?)(w:p|w:tbl|w:tr|w:tc|mc:Choice|w:moveFrom)(?=[\s/>])[^>]*?(\/?)>|<w:(tab|cr|noBreakHyphen)\s*\/>|<w:br\b[^>]*?()\/>|<w:pStyle\s+w:val="([^"]*)"|<w:numId\s+w:val="(\d+)"|<a:blip\b[^>]*?r:embed="([^"]+)"|<v:imagedata\b[^>]*?r:id="([^"]+)"/g;

/**
 * Word: tự đọc word/document.xml (trước dùng mammoth: dựng cây cho cả file, Word 18 MB nhiều bảng có XML 6,4 MB vượt trần heap ~256 MB
 * của container 400 MB → service sập, đo 21/12). Giữ cách trình bày cũ (mammoth → htmlToText): đoạn cách dòng trống, heading "# ",
 * đoạn có đánh số "- ", bảng mỗi hàng một dòng "ô | ô". Như mammoth: đọc mc:Fallback (bỏ mc:Choice cùng nội dung), không đọc chữ đã
 * xoá (w:delText), mã trường (w:instrText), header/footer, chú thích. Có `images` thì gom ảnh, để dấu `[ẢNH #n]` đúng chỗ.
 */
function docxText(buf: Buffer, images?: RawImage[]): string {
    const files = unzip(buf, (n) => n === "word/document.xml" || n === "word/styles.xml" || n === "word/_rels/document.xml.rels");
    const xml = files.get("word/document.xml")?.toString("utf8");
    if (xml === undefined) throw new Error("docx without word/document.xml");
    // Kiểu đoạn → cấp heading: id "Heading1" hoặc tên "heading 1" (Word tiếng Việt đặt id kiểu "u1"), "Heading" = cấp 1.
    const headingOf = new Map<string, number>();
    for (const m of (files.get("word/styles.xml")?.toString("utf8") ?? "").matchAll(/<w:style\b[^>]*?w:styleId="([^"]+)"[^>]*>([\s\S]*?)<\/w:style>/g)) {
        const name = /<w:name\s+w:val="([^"]*)"/.exec(m[2]!)?.[1] ?? "";
        const level = /^Heading([1-6])?$/.exec(m[1]!) ?? /^[Hh]eading(?: ([1-6]))?$/.exec(name);
        if (level) headingOf.set(m[1]!, Number(level[1] ?? 1));
    }
    // Ảnh: rId → word/_rels → word/media/…; lượt unzip thứ hai chỉ lấy ảnh được trỏ tới.
    const target = images ? imageRels(files.get("word/_rels/document.xml.rels")?.toString("utf8") ?? "", "word/") : new Map<string, string>();
    const media = images ? mediaFiles(buf, new Set(target.values())) : new Map<string, Buffer>();

    type Line = [text: string, group: "li" | "row" | null];
    const out: string[] = [];
    let lastGroup: Line[1] = null;
    const emit = (text: string, group: Line[1]) => {
        const s = text.trim();
        if (!s) return;
        out.push(out.length ? (group && group === lastGroup ? "\n" : "\n\n") : "", s);
        lastGroup = group;
    };
    // Đoạn lồng nhau (hộp chữ nằm trong đoạn) → ngăn xếp; bảng lồng nhau cũng vậy. Đoạn/hàng xong mà đang trong ô → vào ô.
    const paras: { text: string; style?: string; num?: string; after: Line[] }[] = [];
    const tables: { row: string[]; cell: string[] | null }[] = [];
    const intoCell = (text: string, cell: string[] | null | undefined) => {
        if (!cell) return false;
        const s = text.replace(/\s+/g, " ").trim();
        if (s) cell.push(s);
        return true;
    };
    let skip = 0;
    for (const m of xml.matchAll(DOCX_TOKEN)) {
        const [, text, close, tag, selfClose, simple, br, style, num, blip, imagedata] = m;
        // mc:Choice trùng nội dung mc:Fallback; w:moveFrom là chỗ cũ của đoạn đã chuyển đi (chữ có lại ở w:moveTo).
        if (tag === "mc:Choice" || tag === "w:moveFrom") {
            if (!selfClose) skip += close ? -1 : 1;
            continue;
        }
        if (skip > 0 || (tag && selfClose)) continue;
        const para = paras.at(-1);
        const table = tables.at(-1);
        if (text !== undefined) {
            if (para) para.text += xmlDecode(text);
        } else if (tag === "w:p") {
            if (!close) paras.push({ text: "", after: [] });
            else if (para) {
                paras.pop();
                const parent = paras.at(-1);
                const cell = parent ? null : table?.cell;
                const level = para.style ? headingOf.get(para.style) : undefined;
                const prefix = cell ? "" : level ? `${"#".repeat(level)} ` : para.num && para.num !== "0" ? "- " : "";
                // Heading/mục danh sách: dấu ảnh xuống dòng riêng sau chữ; không có chữ thì không để lại "#"/"-" trơ trọi. Trong ô bảng: bỏ "# "/"- " (giữa hàng "ô | ô" chỉ là nhiễu).
                const marks = prefix ? para.text.match(RAW_MARK_IN_TEXT) ?? [] : [];
                const words = prefix ? para.text.replace(RAW_MARK_IN_TEXT, " ").replace(/\s+/g, " ").trim() : para.text;
                const own: Line[] = [...(words.trim() ? [[prefix + words, prefix === "- " ? "li" : null] as Line] : []), ...marks.map((mark): Line => [mark, null])];
                // Như mammoth: chữ của đoạn ngoài trước, đoạn trong hộp chữ sau (tiêu đề trang hay nằm cạnh hộp chữ trong cùng một đoạn).
                if (parent) parent.after.push(...own, ...para.after);
                else for (const [line, group] of [...own, ...para.after]) if (!intoCell(line, cell)) emit(line, group);
            }
        } else if (tag === "w:tbl") {
            if (!close) tables.push({ row: [], cell: null });
            else {
                tables.pop();
                lastGroup = null;
            }
        } else if (tag === "w:tr" && table) {
            if (!close) table.row = [];
            else {
                const line = table.row.filter(Boolean).join(" | ");
                if (!intoCell(line, tables.at(-2)?.cell)) emit(line, "row");
            }
        } else if (tag === "w:tc" && table) {
            if (!close) table.cell = [];
            else if (table.cell) {
                table.row.push(table.cell.join(" "));
                table.cell = null;
            }
        } else if (simple || br !== undefined) {
            if (!para) continue;
            if (simple === "tab") para.text += "\t";
            else if (simple === "noBreakHyphen") para.text += "-";
            // Ngắt dòng/trang/cột đều xuống dòng (mammoth bỏ ngắt trang → dính chữ hai bên).
            else para.text += "\n";
        } else if (style !== undefined) {
            if (para) para.style ??= style;
        } else if (num !== undefined) {
            if (para) para.num ??= num;
        } else if (images) {
            const data = media.get(target.get((blip ?? imagedata)!) ?? "");
            if (!data) continue;
            images.push({ n: images.length + 1, data });
            const mark = rawImageMark(images.length);
            if (para) para.text += `\n${mark}\n`;
            else if (!intoCell(mark, table?.cell)) emit(mark, null);
        }
    }
    return out.join("");
}

/** HTML → text: heading → "# ", li → "- ", p/br → xuống dòng, bỏ tag còn lại. */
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

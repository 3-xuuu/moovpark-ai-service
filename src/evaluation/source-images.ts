import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "../config.js";
import { imageMediaType, type ImageMediaType, type RawImage } from "../kb/extract.js";
import { streamChat } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { SOURCE_IMAGE_PROMPT } from "../prompt/builder.js";
import { detectLang } from "../prompt/lang-detect.js";
import { withPageSlot } from "./ocr.js";

/**
 * Ảnh trong file nguồn (T6, `sources/extract?images=1`): lấy ảnh nhúng trong docx/pptx/PDF chữ, bỏ ảnh trang trí, đánh số
 * `img-1…` theo thứ tự xuất hiện, để dấu `[ẢNH img-k]` đúng chỗ trong chữ (bước sinh bài gắn ảnh vào bài theo `source_range`),
 * và nhờ model vision viết mô tả ngắn + cờ "ảnh có chữ" (dịch khoá sang ngôn ngữ khác thì ảnh có chữ phải làm lại).
 */

const execFileAsync = promisify(execFile);

export interface SourceImage {
    id: string;
    media_type: ImageMediaType;
    data: Buffer;
    width: number;
    height: number;
    page: number | null;
    offset: number;
    description: string | null;
    has_text: boolean | null;
}

export type SkipReason = "small" | "decoration" | "duplicate" | "format" | "too_large" | "over_limit";
export type Skipped = Record<SkipReason, number>;

export const imageMark = (id: string) => `[ẢNH ${id}]`;
const RAW_MARK = /\[ẢNH #(\d+)\]/gu;

/** Cỡ ảnh đọc từ phần đầu file (PNG IHDR, JPEG SOFn, WebP VP8/VP8L/VP8X); không đọc được → null. */
export function imageSize(buf: Buffer): { width: number; height: number } | null {
    const type = imageMediaType(buf);
    if (type === "image/png" && buf.length >= 24) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (type === "image/webp" && buf.length >= 30) {
        const chunk = buf.toString("ascii", 12, 16);
        if (chunk === "VP8X") return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
        if (chunk === "VP8L") {
            const bits = buf.readUInt32LE(21);
            return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
        }
        if (chunk === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
        return null;
    }
    if (type === "image/jpeg") {
        let p = 2;
        while (p + 9 < buf.length) {
            if (buf[p] !== 0xff) return null;
            const marker = buf[p + 1]!;
            // SOF0–SOF15 trừ DHT (C4), JPG (C8), DAC (CC): chiều cao rồi chiều rộng.
            if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return { width: buf.readUInt16BE(p + 7), height: buf.readUInt16BE(p + 5) };
            p += 2 + buf.readUInt16BE(p + 2);
        }
    }
    return null;
}

/**
 * Lọc ảnh thô và đổi dấu tạm `[ẢNH #n]` thành `[ẢNH img-k]` (ảnh bị bỏ thì xoá dấu). Bỏ: ảnh nhỏ/mảnh (gạch, icon đầu dòng, < 64 px),
 * ảnh dùng lại ≥ 3 lần (logo, nền slide), ảnh trùng (giữ lần đầu), định dạng web không hiện được (EMF/WMF/GIF/TIFF), ảnh > trần OCR,
 * quá số ảnh hoặc tổng dung lượng.
 */
export function pickImages(text: string, raw: RawImage[], limits = { maxImages: config.sourceImages.maxImages, maxTotalBytes: config.sourceImages.maxTotalBytes, maxImageBytes: config.ocr.maxImageBytes }) {
    const skipped: Skipped = { small: 0, decoration: 0, duplicate: 0, format: 0, too_large: 0, over_limit: 0 };
    // Đánh số theo thứ tự dấu trong chữ (ảnh trong hộp chữ được gom trước ảnh cùng đoạn nhưng nằm sau trong chữ); ảnh không có dấu xếp cuối.
    const at = new Map<number, number>();
    for (const m of text.matchAll(RAW_MARK)) if (!at.has(Number(m[1]))) at.set(Number(m[1]), m.index);
    const ordered = [...raw].sort((a, b) => (at.get(a.n) ?? Infinity) - (at.get(b.n) ?? Infinity));
    const hashOf = new Map(raw.map((img) => [img.n, createHash("sha1").update(img.data).digest("hex")]));
    const uses = new Map<string, number>();
    for (const h of hashOf.values()) uses.set(h, (uses.get(h) ?? 0) + 1);
    const seen = new Set<string>();
    const kept = new Map<number, Omit<SourceImage, "offset" | "description" | "has_text">>();
    let total = 0;
    for (const img of ordered) {
        const hash = hashOf.get(img.n)!;
        const mediaType = imageMediaType(img.data);
        const size = imageSize(img.data);
        let reason: SkipReason | null = null;
        if (!img.data.length) reason = "too_large"; // unzip bỏ ảnh vượt trần 8 MB / tổng 60 MB, để lại buffer rỗng
        else if (!mediaType || !size) reason = "format";
        else if (uses.get(hash)! >= 3) reason = "decoration";
        else if (seen.has(hash)) reason = "duplicate";
        else if (Math.min(size.width, size.height) < 64 || Math.max(size.width, size.height) / Math.min(size.width, size.height) > 8) reason = "small";
        else if (img.data.length > limits.maxImageBytes) reason = "too_large";
        else if (kept.size >= limits.maxImages || total + img.data.length > limits.maxTotalBytes) reason = "over_limit";
        if (reason) {
            skipped[reason]++;
            continue;
        }
        seen.add(hash);
        total += img.data.length;
        kept.set(img.n, { id: `img-${kept.size + 1}`, media_type: mediaType!, data: img.data, width: size!.width, height: size!.height, page: img.page ?? null });
    }
    // Ảnh bị bỏ thì dấu cũng đi: dấu đứng riêng một dòng (docx/pptx/PDF đều vậy) → xoá cả dòng.
    const out = text.replace(/^[ \t]*\[ẢNH #(\d+)\][ \t]*$\n?/gmu, (line, n: string) => {
        const img = kept.get(Number(n));
        return img ? `${imageMark(img.id)}\n` : "";
    }).replace(RAW_MARK, (_m, n: string) => {
        const img = kept.get(Number(n));
        return img ? imageMark(img.id) : "";
    }).replace(/\n{3,}/g, "\n\n")
        // Slide chỉ còn tiêu đề sau khi bỏ ảnh: bỏ luôn (tiêu đề trống làm AI bịa bài, xem pptxText).
        .split("\n\n").filter((block) => !/^## Slide \d+\s*$/u.test(block)).join("\n\n").trim();
    return { text: out, images: [...kept.values()], skipped };
}

/** Vị trí dấu ảnh trong chữ ĐÃ cắt trần; ảnh có dấu bị cắt mất thì bỏ (đếm vào over_limit). */
export function placeImages(text: string, images: Omit<SourceImage, "offset" | "description" | "has_text">[], skipped: Skipped): SourceImage[] {
    return images.flatMap((img) => {
        const offset = text.indexOf(imageMark(img.id));
        if (offset < 0) {
            skipped.over_limit++;
            return [];
        }
        return [{ ...img, offset, description: null, has_text: null }];
    });
}

/** Danh sách ảnh của PDF theo trang (`pdfimages -list`), chỉ ảnh thật (không mặt nạ). */
export function parsePdfImageList(list: string): { page: number; num: number; width: number; height: number }[] {
    return list.split("\n").flatMap((line) => {
        const cols = line.trim().split(/\s+/);
        // page num type width height …
        if (cols.length < 5 || !/^\d+$/.test(cols[0]!) || cols[2] !== "image") return [];
        return [{ page: Number(cols[0]), num: Number(cols[1]), width: Number(cols[3]), height: Number(cols[4]) }];
    });
}

const POPPLER_ENV = () => ({ PATH: process.env.PATH ?? "/usr/bin:/bin" });

/**
 * Trang nào có ảnh cỡ trang scan (cạnh ngắn ≥ 400 px; logo/icon nhỏ trên trang bìa không tính) để phân biệt trang scan với trang trắng.
 * Lỗi hay quá 30 giây → coi như không có (chỉ mất phần OCR trang scan, chữ vẫn trả).
 */
export async function pdfImagePages(buf: Buffer): Promise<Set<number>> {
    return withPdf(buf, async (input) => {
        const { stdout } = await execFileAsync("pdfimages", ["-list", input], { timeout: 30_000, env: POPPLER_ENV(), maxBuffer: 8 * 1024 * 1024 });
        return new Set(parsePdfImageList(stdout).filter((img) => Math.min(img.width, img.height) >= 400).map((img) => img.page));
    }).catch((error: unknown) => {
        logger.warn({ err: String(error).slice(0, 200) }, "pdfimages -list failed");
        return new Set<number>();
    });
}

/** Ảnh nhúng của các trang `pages` (PDF chữ), theo thứ tự trang. JPEG giữ nguyên, còn lại xuất PNG. */
export async function pdfImages(buf: Buffer, pages: Set<number>, signal: AbortSignal): Promise<RawImage[]> {
    if (!pages.size) return [];
    return withPdf(buf, async (input, dir) => {
        // pdfimages đánh số ảnh lại từ 0 ở trang -f: liệt kê và xuất phải cùng một dải trang thì số mới khớp.
        const range = ["-f", String(Math.min(...pages)), "-l", String(Math.max(...pages))];
        const { stdout } = await execFileAsync("pdfimages", ["-list", ...range, input], { signal, timeout: 30_000, env: POPPLER_ENV(), maxBuffer: 8 * 1024 * 1024 });
        const wanted = new Map(parsePdfImageList(stdout).filter((img) => pages.has(img.page)).map((img) => [img.num, img.page]));
        if (!wanted.size) return [];
        await execFileAsync("pdfimages", ["-png", "-j", "-p", ...range, input, path.join(dir, "img")], { signal, timeout: 120_000, env: POPPLER_ENV() });
        const files = (await readdir(dir)).flatMap((name) => {
            const m = /^img-(\d+)-(\d+)\.(png|jpg)$/.exec(name);
            return m && wanted.has(Number(m[2])) ? [{ name, num: Number(m[2]) }] : [];
        }).sort((a, b) => a.num - b.num);
        const out: RawImage[] = [];
        for (const f of files) out.push({ n: 0, data: await readFile(path.join(dir, f.name)), page: wanted.get(f.num)! });
        return out;
    }).catch((error: unknown) => {
        // Lỗi poppler/hết giờ: trả không ảnh, giữ phần chữ và các trang đã OCR (không 502 cả file).
        logger.warn({ err: String(error).slice(0, 200) }, "pdfimages extract failed");
        return [];
    });
}

async function withPdf<T>(buf: Buffer, run: (input: string, dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "srcimg-"));
    try {
        const input = path.join(dir, "in.pdf");
        await writeFile(input, buf);
        return await run(input, dir);
    } finally {
        await rm(dir, { recursive: true, force: true }).catch((error: unknown) => logger.warn({ err: String(error) }, "source image temp dir cleanup failed"));
    }
}

/** Câu trả lời model → {description, has_text}; sai dạng → null (ảnh vẫn trả, chỉ thiếu mô tả). */
export function parseDescription(raw: string): { description: string; has_text: boolean } | null {
    const body = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/u, "$1");
    try {
        const v = JSON.parse(body) as { description?: unknown; has_text?: unknown };
        if (typeof v.description !== "string" || !v.description.trim() || typeof v.has_text !== "boolean") return null;
        return { description: v.description.trim().replace(/\s+/g, " ").slice(0, 300), has_text: v.has_text };
    } catch {
        return null;
    }
}

/**
 * Mô tả từng ảnh: 2 lượt cùng lúc, mỗi lượt giữ 1 chỗ của bể 3 chỗ dùng chung với OCR (cùng giữ ảnh base64 trong RAM), nên luôn còn
 * chỗ cho ảnh/PDF scan giáo viên đang chờ. Hết hạn/lỗi 2 lần → description/has_text = null, không làm hỏng cả file. Mô tả viết bằng ngôn ngữ chính của tài liệu.
 */
/** Ngôn ngữ chính của tài liệu. Bỏ dấu "[ẢNH img-k]" trước khi đoán: chữ "Ả" là dấu hiệu tiếng Việt, tài liệu tiếng Anh từng ra mô tả tiếng Việt (T7 21/12). */
// Dấu server chèn ([ẢNH img-k], [TRANG N LỖI], [KHÔNG RÕ: …]) là chữ Việt: bỏ trước khi đoán, kẻo tài liệu tiếng Anh ra mô tả tiếng Việt.
export const docLang = (text: string) => detectLang(text.replace(/\[(?:ẢNH|TRANG|KHÔNG RÕ)[^\]\n]*\]/gu, "").slice(0, 5000), "vi");

export async function describeImages(images: SourceImage[], text: string, signal: AbortSignal) {
    const lang = docLang(text);
    const usage = { promptTokens: 0, completionTokens: 0 };
    let model = config.llm.visionModel;
    const describe = (img: SourceImage) => withPageSlot(async () => {
        for (let attempt = 0; attempt < 2 && !signal.aborted; attempt++) {
            try {
                const result = await streamChat({
                    purpose: "ocr",
                    messages: [
                        { role: "system", content: SOURCE_IMAGE_PROMPT },
                        {
                            role: "user",
                            content: [
                                { type: "text", text: `Describe this picture. Write the description in language "${lang}".` },
                                { type: "image_url", image_url: { url: `data:${img.media_type};base64,${img.data.toString("base64")}` } },
                            ],
                        },
                    ],
                    thinking: false,
                    temperature: 0,
                    maxTokens: 300,
                    signal,
                });
                usage.promptTokens += result.usage.promptTokens;
                usage.completionTokens += result.usage.completionTokens;
                model = result.model;
                const parsed = parseDescription(result.content);
                if (parsed) {
                    img.description = parsed.description;
                    img.has_text = parsed.has_text;
                    return;
                }
            } catch (error) {
                if (signal.aborted) return;
                if (attempt === 1) logger.warn({ image: img.id, err: String((error as Error).message ?? error).replace(/data:[^"'\s]+/g, "data:…").slice(0, 200) }, "source image description failed");
            }
        }
    });
    let next = 0;
    const worker = async () => {
        while (next < images.length && !signal.aborted) await describe(images[next++]!);
    };
    await Promise.all([worker(), worker()]);
    return { model, usage };
}

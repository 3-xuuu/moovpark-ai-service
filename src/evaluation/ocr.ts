import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { config } from "../config.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import type { Usage } from "../llm/cost.js";
import { logger } from "../logger.js";
import { normalize, truncateText, type ImageMediaType } from "../kb/extract.js";
import { OCR_PROMPT } from "../prompt/builder.js";

const execFileAsync = promisify(execFile);

export function isScannedPdf(text: string, pages: number): boolean {
    return text.length / Math.max(pages, 1) < 20;
}

/** Trang scan trong PDF có chữ (T6): gần như không có chữ (< 20 ký tự) mà có ảnh. Trang trắng (không chữ, không ảnh) không gọi OCR. */
export function scanPages(pageTexts: string[], imagePages: Set<number>): number[] {
    return pageTexts.flatMap((text, i) => (normalize(text).length < 20 && imagePages.has(i + 1) ? [i + 1] : []));
}

export function joinPages(pageTexts: string[], isPdf: boolean): string {
    if (!isPdf) return normalize(pageTexts[0] ?? "");
    return normalize(pageTexts.map((text, index) => `<!-- trang ${index + 1} -->\n${normalize(text)}`).join("\n\n"));
}

export function isEmptyOcrText(text: string): boolean {
    return text.replace(/\[TRANG TRỐNG\]|\[TRANG \d+ LỖI\]/gu, "").replaceAll(UNREADABLE_PAGE, "").replace(/<!--\s*trang\s+\d+\s*-->/giu, "").trim().length === 0;
}

/** Trang model tự chấm "không đọc được": thay cả trang bằng thẻ này (route báo ảnh quá mờ nếu mọi trang như vậy). */
export const UNREADABLE_PAGE = "[KHÔNG RÕ: ảnh quá mờ]";
// Sau mức độ rõ model hay ghi thêm lý do ("mờ một phần (góc phải)") → nhận cả dòng.
const LEGIBILITY = /^[*_\s]*ĐỘ RÕ[*_\s]*:[*_\s]*(rõ|mờ một phần|không đọc được)[^\n]*(?:\n|$)/imu;
const unfence = (text: string) => text.trim().replace(/^```[\w-]*\n([\s\S]*?)\n?```$/u, "$1").trim();

/**
 * Dọn chữ model trả cho 1 trang. Bỏ khung ``` bao ngoài (model hay bọc dù prompt cấm, thử thật 16/12) và dòng tự chấm
 * "ĐỘ RÕ" (prompt ocr-v3): ảnh mờ nặng thì model vẫn chép ra số bịa, nhưng tự chấm "không đọc được" thì đúng (eval 16/12).
 */
export function cleanPage(raw: string): string {
    const text = unfence(raw.normalize("NFC"));
    const m = LEGIBILITY.exec(text);
    // Chỉ nhận dòng tự chấm ở 2 dòng đầu (có khi model mở đầu 1 câu dẫn); "Độ rõ:" giữa trang là nội dung tài liệu.
    if (!m || text.slice(0, m.index).split("\n").filter((line) => line.trim()).length > 1) return text;
    if (m[1]!.toLowerCase() === "không đọc được") return UNREADABLE_PAGE;
    return unfence(text.slice(m.index + m[0].length));
}

/** Cả tiến trình chỉ đọc tối đa 3 trang cùng lúc: container AI service trần 400 MB, mỗi trang ~35 MB pdftoppm + ảnh base64 (review 17/12). */
let freeSlots = 3;
const slotQueue: (() => void)[] = [];
export async function withPageSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (freeSlots > 0) freeSlots--;
    else await new Promise<void>((resolve) => slotQueue.push(resolve));
    try {
        return await fn();
    } finally {
        // Trao chỗ thẳng cho người đang chờ: trả về bể thì người mới có thể chen vào trước khi người chờ kịp chạy (thành 4 trang).
        const waiter = slotQueue.shift();
        if (waiter) waiter();
        else freeSlots++;
    }
}

export function countUncertainMarks(text: string): number {
    return text.match(/\[KHÔNG RÕ/gu)?.length ?? 0;
}

type RenderPage = (page: number, signal: AbortSignal) => Promise<Buffer>;

/** Render từng trang khi worker cần, không giữ trước toàn bộ ảnh trong RAM. */
export async function renderPdfPages<T>(buf: Buffer, pages: number, signal: AbortSignal, run: (renderPage: RenderPage) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(path.join(os.tmpdir(), "ocr-"));
    try {
        if (signal.aborted) throw Object.assign(new Error("OCR aborted"), { name: "AbortError" });
        const input = path.join(dir, "in.pdf");
        await writeFile(input, buf);
        const renderPage: RenderPage = async (page, pageSignal) => {
            if (page < 1 || page > pages) throw new RangeError("PDF page is out of range");
            const output = path.join(dir, `out-${page}`);
            try {
                await execFileAsync("pdftoppm", ["-png", "-scale-to", "1800", "-f", String(page), "-l", String(page), "-singlefile", input, output], {
                    signal: pageSignal,
                    timeout: 30_000,
                    // PDF từ ngoài vào bộ đọc C++: không cho tiến trình con thấy key, mật khẩu DB trong env (như container code-runner).
                    env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
                });
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("pdftoppm not installed", { cause: error });
                throw error;
            }
            return readFile(`${output}.png`);
        };
        return await run(renderPage);
    } finally {
        // Xoá thư mục tạm lỗi thì chỉ ghi log, không biến kết quả đọc được thành lỗi.
        await rm(dir, { recursive: true, force: true }).catch((error: unknown) => logger.warn({ err: String(error) }, "OCR temp dir cleanup failed"));
    }
}

export interface OcrDocumentResult {
    text: string;
    pages: number;
    failed_pages: number;
    uncertain_marks: number;
    model: string;
    usage: Pick<Usage, "promptTokens" | "completionTokens">;
}

export function ocrResponse(result: OcrDocumentResult, maxChars: number) {
    const source = truncateText(result.text, maxChars);
    return {
        ...source,
        ocr: {
            pages: result.pages,
            uncertain_marks: result.uncertain_marks,
            failed_pages: result.failed_pages,
            truncated: source.truncated,
            model: result.model,
            prompt_tokens: result.usage.promptTokens,
            completion_tokens: result.usage.completionTokens,
        },
    };
}

export async function ocrImage(image: Buffer, mediaType: ImageMediaType, page: number, total: number, signal: AbortSignal) {
    const messages: LlmMessage[] = [
        { role: "system", content: OCR_PROMPT },
        {
            role: "user",
            content: [
                { type: "text", text: `Page ${page} of ${total}. Transcribe this page.` },
                { type: "image_url", image_url: { url: `data:${mediaType};base64,${image.toString("base64")}` } },
            ],
        },
    ];
    const result = await streamChat({ purpose: "ocr", messages, thinking: false, temperature: 0, maxTokens: 4000, signal });
    // Trang dài quá trần token thì báo để giáo viên soát, không lặng lẽ mất phần cuối.
    const cut = result.finishReason === "length" ? "\n[KHÔNG RÕ: trang quá dài, phần cuối bị cắt]" : "";
    return { text: cleanPage(result.content) + cut, usage: result.usage, model: result.model };
}

export async function ocrDocument(input: {
    buf: Buffer;
    mediaType?: ImageMediaType;
    pages: number;
    isPdf: boolean;
    signal: AbortSignal;
    budgetMs: number;
    /** Chỉ đọc các trang này (PDF lẫn trang chữ và trang scan); `pageTexts` trả theo đúng thứ tự danh sách. */
    only?: number[];
}): Promise<OcrDocumentResult & { pageTexts: string[] }> {
    const { buf, pages, isPdf, signal, budgetMs } = input;
    const budgetSignal = AbortSignal.timeout(budgetMs);
    const list = input.only ?? Array.from({ length: pages }, (_, i) => i + 1);
    const pageTexts = new Array<string>(list.length);
    const usage = { promptTokens: 0, completionTokens: 0 };
    let model = config.llm.visionModel;
    let next = 0;

    const withPages = async (renderPage: RenderPage) => {
        const processPage = async (page: number) => {
            const pageSignal = AbortSignal.any([signal, budgetSignal]);
            // Thử lại chỉ vì lượt gọi model lỗi thì dùng lại ảnh đã đổi, không chạy pdftoppm lần nữa.
            let image: Buffer | undefined;
            for (let attempt = 0; attempt < 2; attempt++) {
                if (signal.aborted) throw Object.assign(new Error("OCR aborted"), { name: "AbortError" });
                if (budgetSignal.aborted) return "[TRANG LỖI]";
                try {
                    image ??= isPdf ? await renderPage(page, pageSignal) : buf;
                    const result = await ocrImage(image, input.mediaType ?? "image/png", page, pages, pageSignal);
                    usage.promptTokens += result.usage.promptTokens;
                    usage.completionTokens += result.usage.completionTokens;
                    model = result.model;
                    return result.text;
                } catch (error) {
                    if (signal.aborted) throw error;
                    if (budgetSignal.aborted) return "[TRANG LỖI]";
                    if (attempt === 1) {
                        const message = String((error as Error).message ?? error).replace(/data:[^"'\s]+/g, "data:…").slice(0, 300);
                        logger.warn({ page, err: message }, "OCR page failed after retry");
                        return "[TRANG LỖI]";
                    }
                }
            }
            return "[TRANG LỖI]";
        };
        const worker = async () => {
            while (next < list.length) {
                const index = next++;
                const page = list[index]!;
                const text = await withPageSlot(() => processPage(page));
                pageTexts[index] = text === "[TRANG LỖI]" ? `[TRANG ${page} LỖI]` : text;
            }
        };
        const workers = await Promise.allSettled(Array.from({ length: Math.min(3, list.length) }, worker));
        const rejected = workers.find((result) => result.status === "rejected");
        if (rejected?.status === "rejected") throw rejected.reason;
    };

    if (isPdf) await renderPdfPages(buf, pages, signal, withPages);
    else await withPages(async () => buf);
    if (signal.aborted) throw Object.assign(new Error("OCR aborted"), { name: "AbortError" });

    const text = joinPages(pageTexts, isPdf);
    return {
        text,
        pageTexts,
        pages: list.length,
        failed_pages: pageTexts.filter((page) => /^\[TRANG \d+ LỖI\]$/u.test(page ?? "")).length,
        uncertain_marks: countUncertainMarks(text),
        model,
        usage,
    };
}

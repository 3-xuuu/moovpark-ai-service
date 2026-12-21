/**
 * Đo thật phần ảnh nguồn (T6): tách ảnh từ file docx/pptx/PDF chữ, lọc như route `sources/extract?images=1`, nhờ model vision mô tả
 * tối đa N ảnh, in mô tả + cờ có chữ + chữ quanh dấu ảnh (để người đọc so mô tả với đúng chỗ trong bài) và chi phí.
 *
 *   WT=<worktree> /home/fuong/MoovParkAI/lam-dem/run-live.sh evals/run-eval-source-images.ts <file> [N=8]
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { config } from "../src/config.js";
import { describeImages, pdfImages, pickImages, placeImages } from "../src/evaluation/source-images.js";
import { detectKind, docxWithImages, extractPdf, pptxWithImages, rawImageMark, type RawImage } from "../src/kb/extract.js";
import { joinPages } from "../src/evaluation/ocr.js";

const [file, n = "8"] = process.argv.slice(2);
if (!file) throw new Error("usage: run-eval-source-images.ts <file> [N]");
const buf = readFileSync(file);
const kind = detectKind(file, undefined, buf);
let text: string;
let raw: RawImage[];
const t0 = Date.now();
if (kind === "docx") ({ text, images: raw } = docxWithImages(buf));
else if (kind === "pptx") ({ text, images: raw } = pptxWithImages(buf));
else if (kind === "pdf") {
    const pdf = await extractPdf(buf);
    raw = await pdfImages(buf, new Set(pdf.pageTexts.map((_, i) => i + 1)), AbortSignal.timeout(120_000));
    raw.forEach((img, i) => (img.n = i + 1));
    text = joinPages(pdf.pageTexts.map((t, i) => [t, ...raw.filter((img) => img.page === i + 1).map((img) => rawImageMark(img.n))].join("\n\n")), true);
} else throw new Error(`file kind ${kind} has no embedded images`);
const picked = pickImages(text, raw);
const placed = placeImages(picked.text.slice(0, 100_000), picked.images, picked.skipped);
console.log({ kind, chars: picked.text.length, found: raw.length, kept: picked.images.length, skipped: picked.skipped, extractMs: Date.now() - t0 });
const sample = placed.slice(0, Number(n));
const t1 = Date.now();
const { usage, model } = await describeImages(sample, picked.text, AbortSignal.timeout(config.ocr.jobDeadlineMs));
for (const img of sample) {
    const around = picked.text.slice(Math.max(0, img.offset - 160), img.offset).replace(/\s+/g, " ").trim();
    console.log(`\n${img.id} ${img.width}×${img.height} page=${img.page ?? "-"} has_text=${img.has_text}\n  mô tả: ${img.description}\n  chữ trước: …${around.slice(-120)}`);
}
const vnd = ((usage.promptTokens * 0.15 + usage.completionTokens * 0.47) / 1e6) * 26_000;
console.log(`\n${model}: ${sample.length} ảnh, ${((Date.now() - t1) / 1000).toFixed(1)} s, ${usage.promptTokens}+${usage.completionTokens} token ≈ ${vnd.toFixed(1)}đ (${(vnd / Math.max(1, sample.length)).toFixed(1)}đ/ảnh)`);

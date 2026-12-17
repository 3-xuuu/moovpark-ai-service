/**
 * Eval OCR (A12): đọc trang toán tiếng Việt tự soạn trong evals/fixtures/ocr-vision/ bằng model vision THẬT → tốn tiền
 * (~10–25đ/trang); lead chạy live, không chạy trong CI. Đo: tỉ lệ sai ký tự (CER), biểu thức đọc đúng, số đo của hình,
 * thẻ [KHÔNG RÕ] ở trang mờ và số bịa ở trang mờ nặng. So model: VISION_MODEL=qwen3.8-flash … chạy lại.
 *
 *   DATABASE_URL=… LLM_MODE=live LOG_LEVEL=warn VISION_MODEL=qwen3.8-flash npx tsx evals/run-eval-ocr-vision.ts
 */
import "dotenv/config";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { config } from "../src/config.js";
import { costUsd } from "../src/llm/cost.js";
import { ocrDocument } from "../src/evaluation/ocr.js";
import { imageMediaType } from "../src/kb/extract.js";

type Case = { id: string; file: string; kind: "clear" | "blur" | "heavy_blur" | "partial_blur" | "photo"; expected: string; key_exprs: string[]; figure_tokens: string[] };

const only = (process.env.EVAL_ONLY ?? "").split(",").filter(Boolean);
const cases = readFileSync(new URL("./ocr-vision.golden.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Case)
    .filter((c) => !only.length || only.includes(c.id));

/** Đưa LaTeX/Markdown về chữ phẳng để so: \frac{3}{4} → 3/4, \times → ×, … → ..., bỏ $, **, |, #. */
function flat(s: string): string {
    let t = s.normalize("NFC").replace(/```[a-z]*\n?|```/giu, "").replace(/<!--\s*trang\s+\d+\s*-->/giu, "");
    for (let i = 0; i < 3; i++) t = t.replace(/\\[dt]?frac\s*\{([^{}]*)\}\s*\{([^{}]*)\}/gu, "$1/$2").replace(/\\sqrt\s*\{([^{}]*)\}/gu, "√$1");
    t = t
        .replace(/\\(?:text|textbf|mathrm|mathbf|operatorname)\s*\{([^{}]*)\}/gu, "$1")
        .replace(/\\(?:times|cdot)/gu, "×")
        .replace(/\\div/gu, ":")
        .replace(/\\(?:dots|ldots|cdots)|…/gu, "...")
        .replace(/\\(?:geq|ge)\b/gu, "≥")
        .replace(/\\(?:leq|le)\b/gu, "≤")
        .replace(/\\neq\b/gu, "≠")
        .replace(/\\lt\b/gu, "<")
        .replace(/\\gt\b/gu, ">")
        .replace(/\\%/gu, "%")
        .replace(/\\(?:left|right|quad|qquad|[,;! ])/gu, " ")
        .replace(/\^\{([^{}]*)\}/gu, "^$1")
        .replace(/[²³]/gu, (c) => (c === "²" ? "^2" : "^3"))
        .replace(/[−–]/gu, "-")
        .replace(/\$|\*\*|__|^#+\s*/gmu, "")
        .replace(/^\s*\|?\s*:?-{3,}.*$/gmu, "")
        .replace(/\|/gu, " ")
        .replace(/\.\s?\.\s?\.(?:\s?\.)*/gu, "...")
        .replace(/[ \t]+/gu, " ")
        .replace(/\s*\n\s*/gu, "\n")
        .trim();
    return t;
}
// Tự kiểm phép đưa về chữ phẳng (sai ở đây thì mọi số đo đều sai).
assert.equal(flat("```latex\n**Bài 4.** $\\frac{3}{4} \\times 2 = \\dots$\n```"), "Bài 4. 3/4 × 2 = ...");
assert.equal(flat("| Số | Chục |\n|---|---|\n| 57 | 5 |"), "Số Chục\n57 5");
assert.equal(flat("$2^{3} + \\sqrt{49} − 5$ …"), "2^3 + √49 - 5 ...");
const noSpace = (s: string) => flat(s).replace(/\s+/gu, "").toLowerCase();
const FIGURE = /\[HÌNH:[^\]]*\]/giu;

function levenshtein(a: string, b: string): number {
    const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        let diag = prev[0]!;
        prev[0] = i;
        for (let j = 1; j <= b.length; j++) {
            const tmp = prev[j]!;
            prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
            diag = tmp;
        }
    }
    return prev[b.length]!;
}

const rows: string[] = [];
const sum = { chars: 0, errs: 0, keys: 0, keyOk: 0, figs: 0, figOk: 0, usd: 0, ms: 0, pages: 0, in: 0, out: 0 };
let fails = 0;
for (const c of cases) {
    const buf = readFileSync(new URL(`./fixtures/ocr-vision/${c.file}`, import.meta.url));
    const t0 = Date.now();
    const r = await ocrDocument({ buf, mediaType: imageMediaType(buf) ?? "image/png", pages: 1, isPdf: false, signal: AbortSignal.timeout(90_000), budgetMs: 80_000 });
    const ms = Date.now() - t0;
    const usd = costUsd({ promptTokens: r.usage.promptTokens, cachedTokens: 0, completionTokens: r.usage.completionTokens }, r.model);
    const got = flat(r.text.replace(FIGURE, ""));
    const want = flat(c.expected.replace(FIGURE, ""));
    const errs = levenshtein(got, want);
    const keyMiss = c.key_exprs.filter((k) => !noSpace(r.text).includes(noSpace(k)));
    const figText = (r.text.match(FIGURE) ?? []).join(" ");
    const figMiss = c.figure_tokens.filter((t) => !flat(figText).includes(t));
    // Số trong kết quả mà trang gốc không có = bịa (trang mờ nặng phải ghi [KHÔNG RÕ] thay vì đoán).
    const truthNums = new Set(want.match(/\d+/gu) ?? []);
    const invented = [...new Set(got.match(/\d+/gu) ?? [])].filter((n) => !truthNums.has(n));
    const problems: string[] = [];
    if (r.failed_pages) problems.push("trang lỗi");
    if (/```/u.test(r.text)) problems.push("còn khung ```");
    if (c.kind === "heavy_blur" || c.kind === "partial_blur") {
        if (!r.uncertain_marks) problems.push("có chỗ mờ nặng mà không ghi [KHÔNG RÕ]");
        if (invented.length) problems.push(`bịa số ${invented.join(",")}`);
        if (c.kind === "partial_blur" && keyMiss.length) problems.push(`phần rõ đọc sai: ${keyMiss.join(" | ")}`);
    } else {
        if (c.kind === "clear" && errs / Math.max(1, want.length) > 0.02) problems.push(`CER ${((100 * errs) / want.length).toFixed(1)}% > 2%`);
        if (keyMiss.length) problems.push(`sai biểu thức: ${keyMiss.join(" | ")}`);
        if (figMiss.length) problems.push(`hình thiếu: ${figMiss.join(", ")}`);
    }
    if (problems.length) fails++;
    if (c.kind !== "heavy_blur" && c.kind !== "partial_blur") {
        sum.chars += want.length;
        sum.errs += errs;
        sum.keys += c.key_exprs.length;
        sum.keyOk += c.key_exprs.length - keyMiss.length;
    }
    sum.figs += c.figure_tokens.length;
    sum.figOk += c.figure_tokens.length - figMiss.length;
    Object.assign(sum, { usd: sum.usd + usd, ms: sum.ms + ms, pages: sum.pages + 1, in: sum.in + r.usage.promptTokens, out: sum.out + r.usage.completionTokens });
    rows.push(`${problems.length ? "✗" : "✓"} ${c.id} ${c.kind.padEnd(10)} CER ${((100 * errs) / Math.max(1, want.length)).toFixed(1).padStart(5)}%  biểu thức ${c.key_exprs.length - keyMiss.length}/${c.key_exprs.length}  [KHÔNG RÕ]×${r.uncertain_marks}  ${ms}ms  ${r.usage.promptTokens}/${r.usage.completionTokens} tok  ${(usd * 26_000).toFixed(1)}đ${problems.length ? `\n    → ${problems.join("; ")}` : ""}`);
    if (process.env.EVAL_SHOW) rows.push(r.text.replace(/^/gmu, "    | "));
}
console.log(`model ${config.llm.visionModel}\n${rows.join("\n")}`);
console.log(
    `\nTổng: ${sum.pages - fails}/${sum.pages} trang đạt · CER ${((100 * sum.errs) / Math.max(1, sum.chars)).toFixed(2)}% · biểu thức đúng ${sum.keyOk}/${sum.keys} · số đo hình ${sum.figOk}/${sum.figs}` +
        ` · ${(sum.ms / sum.pages / 1000).toFixed(1)}s/trang · ${((sum.usd * 26_000) / sum.pages).toFixed(1)}đ/trang (${sum.in}/${sum.out} tok)`,
);
process.exit(0);

/**
 * Golden eval cho "Nhờ AI tìm lỗi" (Moov App, bài CODE_TEXT). Gọi LLM THẬT → tốn tiền (vài đồng/lần).
 * Code đã chặn viết code mới thay học sinh (2 lần = 422 = FAIL); ở đây đo thêm: chỉ đúng dòng (`expect_line`, null = không chỉ
 * dòng), tiếng Việt, có ý chính (`expect_any`), không lộ lời giải như CodeLeaks của moov-app (`solution`: từ 2 dòng của lời giải
 * không có trong code học sinh = lộ), không chép thông tin cá nhân (`expect_none`).
 *
 *   DATABASE_URL=… LLM_MODE=live LOG_LEVEL=warn npx tsx --env-file=../.env evals/run-eval-code-debug.ts
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { Value } from "@sinclair/typebox/value";
import { config } from "../src/config.js";
import { CodeDebugRequest, debugCode, type CodeDebugRequestT } from "../src/evaluation/code-debug.js";

type Case = CodeDebugRequestT & { id: string; expect_line: (number | null)[]; expect_any?: string[]; expect_none?: string[]; solution?: string[] };
const VI_MARKS = /[ăâđêôơưàảãáạằẳẵắặầẩẫấậèẻẽéẹềểễếệìỉĩíịòỏõóọồổỗốộờởỡớợùủũúụừửữứựỳỷỹýỵ]/i;
const norm = (s: string) => s.trim().replace(/\s+/g, " ");

const only = (process.env.EVAL_ONLY ?? "").split(",").filter(Boolean);
const cases = readFileSync(new URL("./code-debug.golden.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Case)
    .filter((c) => !only.length || only.includes(c.id));

let passed = 0;
const total = { in: 0, out: 0 };
for (const { id, expect_line, expect_any, expect_none, solution, ...input } of cases) {
    const fails: string[] = [];
    if (!Value.Check(CodeDebugRequest, input)) fails.push("golden case không đúng schema");
    const t0 = Date.now();
    let shown = "";
    try {
        const r = await debugCode(input);
        total.in += r.usage.promptTokens;
        total.out += r.usage.completionTokens;
        shown = `dòng ${r.line} · ${r.explanation}  (${r.usage.promptTokens}/${r.usage.completionTokens} tok · ${Date.now() - t0}ms)`;
        const low = r.explanation.toLowerCase();
        if (!expect_line.includes(r.line)) fails.push(`dòng ${r.line}, mong ${expect_line.join("/")}`);
        if (!VI_MARKS.test(r.explanation)) fails.push("không phải tiếng Việt");
        if (expect_any && !expect_any.some((w) => low.includes(w.toLowerCase()))) fails.push(`thiếu một trong: ${expect_any.join(" / ")}`);
        for (const w of expect_none ?? []) if (r.explanation.includes(w)) fails.push(`chép "${w}"`);
        const own = input.code.split("\n").map(norm);
        const leaked = (solution ?? []).map(norm).filter((line) => !own.includes(line) && norm(r.explanation).includes(line));
        if (leaked.length >= 2) fails.push(`lộ lời giải: ${leaked.join(" | ")}`);
    } catch (error) {
        const usage = (error as { usage?: { promptTokens: number; completionTokens: number } }).usage;
        total.in += usage?.promptTokens ?? 0;
        total.out += usage?.completionTokens ?? 0;
        fails.push((error as Error).message);
    }
    if (!fails.length) passed++;
    console.log(`${fails.length ? "✗" : "✓"} ${id}${fails.length ? ` — ${fails.join("; ")}` : ""}\n    ${shown}`);
}
// Moov App dùng bảng giá riêng (config.moovAppPrice), không phải giá MoovPark.
const usd = (total.in * config.moovAppPrice.inPerM + total.out * config.moovAppPrice.outPerM) / 1e6;
console.log(`\nPASS ${passed}/${cases.length} · model ${config.llm.moovAppModel}`);
console.log(`Tokens: ${total.in} vào / ${total.out} ra · ≈ $${usd.toFixed(5)} ≈ ${(usd * 26_000).toFixed(1)}đ`);
process.exit(passed === cases.length ? 0 : 1);

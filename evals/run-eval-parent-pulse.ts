/**
 * Golden eval cho Parent Pulse (Moov App). Gọi LLM THẬT → tốn tiền; lead chạy live, không chạy trong test CI.
 *
 *   DATABASE_URL=… LLM_MODE=live LOG_LEVEL=warn npx tsx --env-file=../.env evals/run-eval-parent-pulse.ts
 *   EVAL_ONLY=vi-cert-scratch,en-checkpoint … để chạy vài ca.
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { Value } from "@sinclair/typebox/value";
import { config } from "../src/config.js";
import { parentPulseIssue, parentPulseProblem, ParentPulseRequest, writeParentPulse, type ParentPulseRequestT } from "../src/evaluation/parent-pulse.js";

type Case = ParentPulseRequestT & {
    id: string;
    /** Chữ không được có trong nhận xét (so không phân biệt hoa thường). */
    expect_none?: string[];
    /** next_steps phải nhắc ít nhất một tên trong danh sách (bài chưa đạt, phần thi thấp điểm). */
    next_step_any?: string[];
    /** Nhắc tối đa bấy nhiêu tên bài (30 bài thì không liệt kê hết). */
    max_named?: number;
};

// Thư không được coi gợi ý, làm lại, hỏi Buddy là điểm yếu hay chuyện đáng lo.
const WEAKNESS = { vi: ["phụ thuộc", "dựa dẫm", "quá nhiều", "còn yếu", "đáng lo", "lo lắng"], en: ["too many", "relies", "rely on", "dependent", "worr", "concern"] };
const fold = (s: string) => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/giu, "d").toLowerCase();
// Tên bài coi là được nhắc khi hai chữ đầu xuất hiện (model hay thêm dấu, sửa lỗi gõ, bỏ phần sau dấu hai chấm).
const mentions = (text: string, name: string) => {
    const words = (s: string) => fold(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ");
    const head = words(name).split(" ").slice(0, 2).join(" ");
    // Phần tên sau "Bài 14:" cũng tính ("Đặt tính rồi tính" là tên bài "Bài 14: Đặt tính rồi tính", live 16/12).
    const rest = name.includes(":") ? words(name.slice(name.indexOf(":") + 1)) : "";
    // Đệm dấu cách hai đầu: "bài 1" không khớp nhầm "bài 12".
    const all = ` ${words(text)} `;
    return (!!head && all.includes(` ${head} `)) || (rest.length >= 6 && all.includes(` ${rest} `));
};

const only = (process.env.EVAL_ONLY ?? "").split(",").filter(Boolean);
const cases = readFileSync(new URL("./parent-pulse.golden.jsonl", import.meta.url), "utf8")
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Case)
    .filter((c) => !only.length || only.includes(c.id));

let passed = 0;
const total = { in: 0, out: 0 };
for (const { id, expect_none, next_step_any, max_named, ...input } of cases) {
    const fails: string[] = [];
    if (!Value.Check(ParentPulseRequest, input) || parentPulseIssue(input)) fails.push("golden case không đúng schema");
    const t0 = Date.now();
    let shown = "";
    try {
        const r = await writeParentPulse(input);
        total.in += r.usage.promptTokens;
        total.out += r.usage.completionTokens;
        const out = { summary: r.summary, strengths: r.strengths, next_steps: r.next_steps };
        shown = `${JSON.stringify(out, null, 2)}\n    (${r.usage.promptTokens}/${r.usage.completionTokens} tok · ${Date.now() - t0}ms)`;
        const all = [r.summary, ...r.strengths, ...r.next_steps].join("\n");
        const low = all.toLowerCase();
        const problem = parentPulseProblem(out, input);
        if (problem) fails.push(`parentPulseProblem: ${problem}`);
        if (r.summary.length > 700) fails.push(`summary ${r.summary.length} ký tự > 700 (prompt dặn dưới 600)`);
        const names = [...(input.lessons ?? []).map((l) => l.title), ...(input.exam_sections ?? []).map((s) => s.name)];
        const named = names.filter((n) => mentions(all, n));
        if (names.length && !named.length) fails.push("không nhắc tên bài/phần thi thật nào");
        if (max_named != null && named.length > max_named) fails.push(`nhắc ${named.length} tên bài > ${max_named}`);
        if (next_step_any?.length && !next_step_any.some((n) => r.next_steps.some((s) => mentions(s, n)))) fails.push(`next_steps không nhắc bài cần luyện (một trong: ${next_step_any.join(", ")})`);
        if (input.language === "vi" && !low.includes("ba mẹ")) fails.push('không gọi phụ huynh là "Ba mẹ"');
        for (const w of WEAKNESS[input.language]) if (low.includes(w)) fails.push(`coi gợi ý/làm lại là điểm yếu: "${w}"`);
        for (const text of expect_none ?? []) if (low.includes(text.toLowerCase())) fails.push(`không được có: "${text}"`);
    } catch (error) {
        const usage = (error as { usage?: { promptTokens: number; completionTokens: number } }).usage;
        total.in += usage?.promptTokens ?? 0;
        total.out += usage?.completionTokens ?? 0;
        fails.push((error as Error).message);
    }
    if (!fails.length) passed++;
    console.log(`${fails.length ? "✗" : "✓"} ${id}${fails.length ? ` — ${fails.join("; ")}` : ""}\n    ${shown}`);
}

const usd = (total.in * config.moovAppPrice.inPerM + total.out * config.moovAppPrice.outPerM) / 1e6;
console.log(`\nPASS ${passed}/${cases.length} · model ${config.llm.moovAppModel}`);
console.log(`Tokens: ${total.in} vào / ${total.out} ra · ≈ $${usd.toFixed(5)} ≈ ${(usd * 26_000).toFixed(1)}đ`);
process.exit(passed === cases.length ? 0 : 1);

/**
 * Golden eval cho lượt kiểm câu trắc nghiệm (`disputedOptions`): mỗi câu ghi sẵn các lựa chọn đúng thật, lượt kiểm phải chấm y như vậy. Gọi LLM THẬT.
 * Nửa đầu bộ câu có nhiều lựa chọn đúng (phải bắt được), nửa sau (`ok-*`) chỉ một (không được báo nhầm), `sai-khoa-*` là câu model hay đánh dấu sai.
 *
 *   EVAL_REP=3 LLM_MODE=live LOG_LEVEL=warn npx tsx --env-file=../.env evals/run-eval-mcq-check.ts
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { config } from "../src/config.js";
import { disputedOptions } from "../src/evaluation/activity-generate.js";

type Case = { id: string; topic: string; age: number; question: string; options: string[]; right: string; /** Lựa chọn bài đánh dấu đúng (mặc định = right). Cần cho câu khoét chữ từ tài liệu: code xét theo đáp án đánh dấu. */ marked?: string; source?: string; subject?: string };
const only = (process.env.EVAL_ONLY ?? "").split(",").filter(Boolean);
const rep = Number(process.env.EVAL_REP ?? 1);
const cases = readFileSync(new URL("./mcq-check.golden.jsonl", import.meta.url), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Case).filter((c) => !only.length || only.some((o) => c.id.startsWith(o)));

const usage = { promptTokens: 0, completionTokens: 0 };
const queue = cases.flatMap((c) => Array.from({ length: rep }, () => c));
const misses = new Map<string, string[]>();
let runs = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
    for (let c; (c = queue.shift()); ) {
        const content = { prompt: [{ type: "TEXT", markdown: c.question }], options: c.options.map((text, i) => ({ id: "abcdefgh"[i]!, text, correct: (c.marked ?? c.right).includes("ABCDEFGH"[i]!) })) };
        const disputes = await disputedOptions(content, { subject: c.subject ?? null, topic: c.topic, objective: null, learner_age: c.age, source: c.source ? { kind: "TEXT", text: c.source } : null }, usage).catch((e: Error) => [{ id: "-", text: "LỖI", correct: true, why: e.message }]);
        runs++;
        // Lệch với đáp án đánh dấu = chấm ngược lại; so kết quả đó với đáp án chuẩn.
        const wrong = c.marked === undefined ? disputes : content.options.flatMap((o, i) => {
            const right = c.right.includes("ABCDEFGH"[i]!), dispute = disputes.find((d) => d.id === o.id);
            return (dispute ? !o.correct : o.correct) === right ? [] : [{ ...o, correct: right, why: dispute?.why ?? "không báo lệch" }];
        });
        if (wrong.length) misses.set(c.id, [...(misses.get(c.id) ?? []), wrong.map((o) => `${o.id} "${o.text}" ${o.correct ? "đúng mà chấm sai" : "sai mà chấm đúng"}: ${o.why}`).join(" | ")]);
    }
}));
for (const c of cases) console.log(`${misses.has(c.id) ? "✗" : "✓"} ${c.id}${misses.has(c.id) ? ` · lệch ${misses.get(c.id)!.length}/${rep}\n    ${misses.get(c.id)!.join("\n    ")}` : ""}`);
const vnd = ((usage.promptTokens * config.moovAppPrice.inPerM + usage.completionTokens * config.moovAppPrice.outPerM) / 1e6) * 26_000;
console.log(`\nPASS ${cases.length - misses.size}/${cases.length} · ${runs} lượt, lệch ${[...misses.values()].flat().length} · ${vnd.toFixed(0)}đ (${(vnd / Math.max(1, runs)).toFixed(1)}đ/lượt)`);

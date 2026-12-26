/**
 * Golden eval cho lượt kiểm "hỏi về truyện học sinh không thấy" (`unseenStory`): nửa đầu phải bắt được, nửa sau (`ok-*`) không được báo nhầm. Gọi LLM THẬT.
 * Câu tự viết, không chép giáo trình nào.
 *
 *   EVAL_REP=3 LLM_MODE=live LOG_LEVEL=warn npx tsx --env-file=../.env evals/run-eval-unseen-story.ts
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { config } from "../src/config.js";
import { unseenStory } from "../src/evaluation/activity-generate.js";

type Case = { id: string; type: string; title: string; verdict: "ok" | "story"; question?: string; options?: string[]; text?: string; answers?: string[]; blanks?: number[]; pairs?: [string, string][]; items?: string[] };
const rep = Number(process.env.EVAL_REP ?? 1);
const cases = readFileSync(new URL("./unseen-story.golden.jsonl", import.meta.url), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Case);
const content = (c: Case) => ({
    prompt: [{ type: "TEXT", markdown: c.question }],
    options: c.options?.map((o) => ({ text: o.replace("*", ""), correct: o.startsWith("*") })),
    text: c.text,
    blanks: c.answers?.map((a) => ({ answers: [a] })),
    pairs: c.pairs?.map(([left, right]) => ({ left, right })),
    items: c.items?.map((text) => ({ text })),
});

const usage = { promptTokens: 0, completionTokens: 0 };
const queue = cases.flatMap((c) => Array.from({ length: rep }, () => c));
const misses = new Map<string, string[]>();
let runs = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
    for (let c; (c = queue.shift()); ) {
        const { id, type, title } = c;
        const got = await unseenStory({ type, title, content: content(c) } as never, usage).then((r) => (r ? `story [${r.blanks}] ${r.missing}` : "ok"), (e: Error) => `LỖI ${e.message}`);
        runs++;
        const want = c.verdict === "ok" ? "ok" : `story [${c.blanks ?? []}]`;
        if (!got.startsWith(want)) misses.set(id, [...(misses.get(id) ?? []), `cần ${want}, ra ${got}`]);
    }
}));
for (const c of cases) console.log(`${misses.has(c.id) ? "✗" : "✓"} ${c.id}${misses.has(c.id) ? ` · lệch ${misses.get(c.id)!.length}/${rep}\n    ${misses.get(c.id)!.join("\n    ")}` : ""}`);
const vnd = ((usage.promptTokens * config.moovAppPrice.inPerM + usage.completionTokens * config.moovAppPrice.outPerM) / 1e6) * 26_000;
console.log(`\nPASS ${cases.length - misses.size}/${cases.length} · ${runs} lượt, lệch ${[...misses.values()].flat().length} · ${vnd.toFixed(0)}đ (${(vnd / Math.max(1, runs)).toFixed(1)}đ/lượt)`);

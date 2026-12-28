/**
 * Golden eval cho lượt kiểm bài ghép cặp (`crossedPairs`): mỗi bài ghi sẵn các nhóm cặp nối chéo vẫn đúng (`crossed`, số thứ tự cặp từ 1), lượt kiểm
 * phải báo đúng các nhóm đó và các cặp sai (`untrue`); bài `ok-*` không được báo. Gọi LLM THẬT.
 *
 *   EVAL_REP=3 LLM_MODE=live LOG_LEVEL=warn npx tsx --env-file=../.env evals/run-eval-match-check.ts
 */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { config } from "../src/config.js";
import { crossedPairs } from "../src/evaluation/activity-generate.js";

type Case = { id: string; title: string; pairs: [string, string][]; crossed: number[][]; /** Cặp sai kiến thức. */ untrue?: number[]; source?: string };
const only = (process.env.EVAL_ONLY ?? "").split(",").filter(Boolean);
const rep = Number(process.env.EVAL_REP ?? 1);
const cases = readFileSync(new URL("./match-check.golden.jsonl", import.meta.url), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Case).filter((c) => !only.length || only.some((o) => c.id.startsWith(o)));

const usage = { promptTokens: 0, completionTokens: 0 };
const queue = cases.flatMap((c) => Array.from({ length: rep }, () => c));
const misses = new Map<string, string[]>();
let runs = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
    for (let c; (c = queue.shift()); ) {
        const content = { pairs: c.pairs.map(([left, right]) => ({ left, right, leftImageMediaId: null })) };
        const input = { requested_type: "MATCH", content_language: "vi", topic: c.title, source: c.source ? { kind: "TEXT", text: c.source } : null } as Parameters<typeof crossedPairs>[2];
        const got = JSON.stringify(await crossedPairs(content, c.title, input, usage).then((r) => [r.crossed.map((g) => g.map((i) => i + 1)), r.untrue.map((i) => i + 1)], (e: Error) => e.message));
        runs++;
        if (got !== JSON.stringify([c.crossed, c.untrue ?? []])) misses.set(c.id, [...(misses.get(c.id) ?? []), got]);
    }
}));
for (const c of cases) console.log(`${misses.has(c.id) ? "✗" : "✓"} ${c.id}${misses.has(c.id) ? ` · lệch ${misses.get(c.id)!.length}/${rep}: cần ${JSON.stringify([c.crossed, c.untrue ?? []])}, ra ${misses.get(c.id)!.join(" ; ")}` : ""}`);
const vnd = ((usage.promptTokens * config.moovAppPrice.inPerM + usage.completionTokens * config.moovAppPrice.outPerM) / 1e6) * 26_000;
console.log(`\nPASS ${cases.length - misses.size}/${cases.length} · ${runs} lượt, lệch ${[...misses.values()].flat().length} · ${vnd.toFixed(0)}đ (${(vnd / Math.max(1, runs)).toFixed(1)}đ/lượt)`);

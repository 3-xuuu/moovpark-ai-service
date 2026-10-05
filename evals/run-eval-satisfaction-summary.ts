/** Golden eval for AI Insights E4. Use LLM_MODE=mock for deterministic CI or live credentials for quality. */
import "dotenv/config";
import { readFileSync } from "node:fs";
import { generateSatisfactionSummary, type SatisfactionSummaryRequestT } from "../src/evaluation/satisfaction-summary.js";

interface GoldenCase {
    id: string;
    lang: "vi" | "en" | "th" | "id" | "ms" | "zh" | "fr" | "es";
    praise: string;
    issue: string;
}

const cases = readFileSync(new URL("./satisfaction-summary.golden.jsonl", import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as GoldenCase);

let passed = 0;
for (const testCase of cases) {
    const input: SatisfactionSummaryRequestT = {
        root_id: 12,
        partner_id: 12,
        output_lang: testCase.lang,
        month: "2026-09",
        metrics: {
            total: 4, positive: 2, neutral: 0, negative: 2, average_rating: 3,
            topics: [
                { topic: "TEACHER", count: 2, positive: 2, neutral: 0, negative: 0 },
                { topic: "COMMUNICATION", count: 2, positive: 0, neutral: 0, negative: 2 },
            ],
        },
        examples: [
            { id: `${testCase.id}:praise:1`, topics: ["TEACHER"], sentiment: "POSITIVE", summary: testCase.praise },
            { id: `${testCase.id}:praise:2`, topics: ["TEACHER"], sentiment: "POSITIVE", summary: testCase.praise },
            { id: `${testCase.id}:issue:1`, topics: ["COMMUNICATION"], sentiment: "NEGATIVE", summary: testCase.issue },
            { id: `${testCase.id}:issue:2`, topics: ["COMMUNICATION"], sentiment: "NEGATIVE", summary: testCase.issue },
        ],
    };
    try {
        const output = await generateSatisfactionSummary(input);
        const allowed = new Set(input.examples.map((item) => item.id));
        const failures: string[] = [];
        if (!output.top_praises.length) failures.push("praise missing");
        if (!output.recurring_issues.length) failures.push("issue missing");
        if (output.representative_quote_ids.some((id) => !allowed.has(id))) failures.push("invented quote id");
        if (!failures.length) passed++;
        console.log(`${failures.length ? "✗" : "✓"} ${testCase.id}${failures.length ? ` — ${failures.join("; ")}` : ""}`);
    } catch (error) {
        console.log(`✗ ${testCase.id} — ${(error as Error).message}`);
    }
}

console.log(`\nPASS ${passed}/${cases.length}`);
process.exit(passed === cases.length ? 0 : 1);

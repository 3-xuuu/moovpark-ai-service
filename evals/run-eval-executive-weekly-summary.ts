/** Golden eval for AI Insights F4.2 executive weekly summary. */
import "dotenv/config";
import { readFileSync } from "node:fs";
import {
    generateExecutiveWeeklySummary,
    validateExecutiveWeeklySummary,
    type ExecutiveWeeklySummaryRequestT,
} from "../src/evaluation/executive-weekly-summary.js";

interface GoldenCase { id: string; lang: ExecutiveWeeklySummaryRequestT["output_lang"]; watch: string[] }

const cases = readFileSync(new URL("./executive-weekly-summary.golden.jsonl", import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as GoldenCase);

const codes = ["REVENUE", "RECEIVABLE_OVERDUE", "ENROLLMENT_NET", "CAPACITY", "SATISFACTION", "LEADS", "CHURN_RISK"];

let passed = 0;
for (const testCase of cases) {
    try {
        const input = {
            root_id: 1, partner_id: 1, output_lang: testCase.lang, week_start: "2026-09-28", week_end: "2026-10-04",
            metrics: codes.map((code) => ({
                code,
                direction: testCase.watch.includes(code) ? "DOWN" : "UP",
                status: testCase.watch.includes(code) ? "WATCH" : "NEUTRAL",
            })),
        } as ExecutiveWeeklySummaryRequestT;
        const output = await generateExecutiveWeeklySummary(input);
        const failures: string[] = [];
        const issue = validateExecutiveWeeklySummary(input, output);
        if (issue) failures.push(issue);
        const cited = new Set(output.bullets.flatMap((bullet) => bullet.metric_codes));
        // A summary that skips the metrics on WATCH paints the week too rosy for the owner.
        for (const code of testCase.watch) if (!cited.has(code)) failures.push(`watch metric ${code} not cited`);
        if (/\d{2,}/u.test(output.bullets.map((bullet) => bullet.text).join(" "))) failures.push("raw numbers in prose");
        if (!failures.length) passed++;
        console.log(`${failures.length ? "✗" : "✓"} ${testCase.id}${failures.length ? ` — ${failures.join("; ")}` : ""}`);
    } catch (error) {
        console.log(`✗ ${testCase.id} — ${(error as Error).message}`);
    }
}
console.log(`\nPASS ${passed}/${cases.length}`);
process.exit(passed === cases.length ? 0 : 1);

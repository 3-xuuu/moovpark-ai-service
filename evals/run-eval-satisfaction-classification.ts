/** Golden eval for AI Insights E2. Use LLM_MODE=mock for deterministic CI or live credentials for quality. */
import "dotenv/config";
import { readFileSync } from "node:fs";
import {
    classifySatisfaction,
    type SatisfactionClassificationRequestT,
    type SatisfactionTopicT,
} from "../src/evaluation/satisfaction-classification.js";

interface GoldenCase {
    id: string;
    lang: "vi" | "en" | "th" | "id" | "ms" | "zh" | "fr" | "es";
    topic: SatisfactionTopicT;
    rating: number;
    text: string;
}

const cases = readFileSync(new URL("./satisfaction-classification.golden.jsonl", import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as GoldenCase);

let passed = 0;
for (const testCase of cases) {
    const input: SatisfactionClassificationRequestT = {
        output_lang: testCase.lang,
        items: [{ id: testCase.id, source: "REVIEW", rating: testCase.rating, text: testCase.text }],
    };
    try {
        const output = await classifySatisfaction(input);
        const result = output.classifications[0];
        const failures: string[] = [];
        if (!result || result.id !== testCase.id) failures.push("id coverage changed");
        if (!result?.topics.includes(testCase.topic)) failures.push(`missing topic ${testCase.topic}`);
        if (testCase.rating <= 2 && result?.sentiment !== "NEGATIVE") failures.push("low rating not negative");
        if (!result?.summary) failures.push("summary missing");
        if (!failures.length) passed++;
        console.log(`${failures.length ? "✗" : "✓"} ${testCase.id}${failures.length ? ` — ${failures.join("; ")}` : ""}`);
    } catch (error) {
        console.log(`✗ ${testCase.id} — ${(error as Error).message}`);
    }
}
console.log(`\nPASS ${passed}/${cases.length}`);
process.exit(passed === cases.length ? 0 : 1);

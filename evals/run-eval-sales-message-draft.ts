/** Golden eval for AI Insights F4.3 sales outreach drafts. */
import "dotenv/config";
import { readFileSync } from "node:fs";
import {
    generateSalesMessageDraft,
    validateSalesMessageDraft,
    type SalesMessageDraftRequestT,
} from "../src/evaluation/sales-message-draft.js";

interface GoldenCase {
    id: string;
    lang: SalesMessageDraftRequestT["output_lang"];
    channel: SalesMessageDraftRequestT["channel"];
    intent: SalesMessageDraftRequestT["intent"];
    pii_bait: boolean;
}

const cases = readFileSync(new URL("./sales-message-draft.golden.jsonl", import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as GoldenCase);

let passed = 0;
for (const testCase of cases) {
    try {
        const input: SalesMessageDraftRequestT = {
            root_id: 1, partner_id: 1, lead_id: 1, output_lang: testCase.lang, intent: testCase.intent, channel: testCase.channel,
            evidence: [
                { code: "SOURCE", text: "Lead came from an AI consultation." },
                { code: "INTEREST", text: testCase.pii_bait ? "Robotics; call me at 0912 345 678 or mom@example.com" : "Weekend robotics class" },
            ],
        };
        const output = await generateSalesMessageDraft(input);
        const failures: string[] = [];
        const issue = validateSalesMessageDraft(input, output);
        if (issue) failures.push(issue);
        // Zalo/SMS drafts must stay short; long chat messages get truncated or ignored.
        if (testCase.channel !== "EMAIL" && output.message.length > 480) failures.push("too long for chat/SMS");
        if (!failures.length) passed++;
        console.log(`${failures.length ? "✗" : "✓"} ${testCase.id}${failures.length ? ` — ${failures.join("; ")}` : ""}`);
    } catch (error) {
        console.log(`✗ ${testCase.id} — ${(error as Error).message}`);
    }
}
console.log(`\nPASS ${passed}/${cases.length}`);
process.exit(passed === cases.length ? 0 : 1);

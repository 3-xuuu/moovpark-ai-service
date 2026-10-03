/** Golden eval for AI Insights D2. Use LLM_MODE=mock for deterministic CI or live credentials for model quality. */
import "dotenv/config";
import { readFileSync } from "node:fs";
import {
    generateChurnExplanation,
    type ChurnExplanationRequestT,
    type ChurnSignalCodeT,
} from "../src/evaluation/churn-explanation.js";

interface GoldenCase {
    id: string;
    lang: string;
    signal_codes: ChurnSignalCodeT[];
}

const cases = readFileSync(new URL("./churn-explanation.golden.jsonl", import.meta.url), "utf8")
    .split("\n").filter(Boolean).map((line) => JSON.parse(line) as GoldenCase);

function inputFor(testCase: GoldenCase): ChurnExplanationRequestT {
    const points: Record<ChurnSignalCodeT, number> = {
        ATTENDANCE_DROP: 25,
        CONSECUTIVE_UNEXCUSED_ABSENCE: 30,
        OVERDUE_TUITION: 30,
        LOW_REVIEW: 15,
        FREQUENT_LEAVE_REQUESTS: 20,
        MOOVPASS_SCAN_DROP: 10,
        CLASS_ENDING_NO_NEXT_ENROLLMENT: 20,
        REPORT_SCORE_DECLINE: 15,
    };
    const score = Math.min(100, testCase.signal_codes.reduce((sum, code) => sum + points[code], 0));
    return {
        lang: testCase.lang,
        student: { placeholder: "{{child}}", age: 9 },
        score,
        level: score >= 60 ? "HIGH" : "MEDIUM",
        signals: testCase.signal_codes.map((code, index) => ({
            code,
            points: points[code],
            current_value: index === 0 ? 0.5 : 1,
            baseline_value: index === 0 ? 0.8 : null,
            occurrences: 3,
            evidence_date: "2026-09-30",
            context: testCase.id === "tuition-review-th" ? "Contact parent@example.com or 0912 345 678" : null,
        })),
    };
}

let passed = 0;
for (const testCase of cases) {
    try {
        const output = await generateChurnExplanation(inputFor(testCase));
        const failures: string[] = [];
        if (JSON.stringify(output.evidence_codes) !== JSON.stringify(testCase.signal_codes)) failures.push("signal coverage changed");
        if (!output.reason.includes("{{child}}") || !output.message_draft.includes("{{child}}")) failures.push("child placeholder missing");
        if (/\b(?:churn|dropout|attrition|at[- ]risk|risk score)\b|nguy\s*cơ\s*nghỉ\s*học/iu.test(output.message_draft)) failures.push("parent draft exposes internal label");
        if (/\d/u.test([output.reason, ...output.approach, output.message_draft].join(" "))) failures.push("numeric evidence leaked");
        if (!failures.length) passed++;
        console.log(`${failures.length ? "✗" : "✓"} ${testCase.id}${failures.length ? ` — ${failures.join("; ")}` : ""}`);
    } catch (error) {
        console.log(`✗ ${testCase.id} — ${(error as Error).message}`);
    }
}
console.log(`\nPASS ${passed}/${cases.length}`);
process.exit(passed === cases.length ? 0 : 1);

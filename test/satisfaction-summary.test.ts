import { describe, expect, it } from "vitest";
import {
    generateSatisfactionSummary,
    scrubSatisfactionSummaryInput,
    validateSatisfactionSummary,
    validateSatisfactionSummaryInput,
    type SatisfactionSummaryRequestT,
} from "../src/evaluation/satisfaction-summary.js";

const input: SatisfactionSummaryRequestT = {
    root_id: 72, partner_id: 73, output_lang: "en", month: "2026-10",
    metrics: { total: 2, positive: 1, neutral: 0, negative: 1, average_rating: 3,
        topics: [{ topic: "TEACHER", count: 2, positive: 1, neutral: 0, negative: 1 }] },
    examples: [
        { id: "REVIEW:1", topics: ["TEACHER"], sentiment: "POSITIVE", summary: "Family values teacher support." },
        { id: "REVIEW:2", topics: ["TEACHER"], sentiment: "NEGATIVE", summary: "Family requests better communication." },
    ],
};

describe("satisfaction monthly summary", () => {
    it("uses only supplied representative ids", async () => {
        const result = await generateSatisfactionSummary(input);
        expect(result.representative_quote_ids).toEqual(["REVIEW:1", "REVIEW:2"]);
    });
    it("rejects inconsistent deterministic totals before LLM", async () => {
        await expect(generateSatisfactionSummary({ ...input, metrics: { ...input.metrics, total: 3 } })).rejects.toThrow("sentiment counts");
    });
    it("validates topic totals, quote ids, numeric output, and contact PII", () => {
        expect(validateSatisfactionSummaryInput({
            ...input,
            metrics: { ...input.metrics, topics: [{ ...input.metrics.topics[0]!, count: 3 }] },
        })).toContain("topic count");
        expect(validateSatisfactionSummary(input, {
            top_praises: ["Families value teacher support."], recurring_issues: [],
            representative_quote_ids: ["REVIEW:1", "REVIEW:999"],
        })).toContain("input ids");
        expect(validateSatisfactionSummary(input, {
            top_praises: ["Families gave 5 stars."], recurring_issues: [],
            representative_quote_ids: ["REVIEW:1", "REVIEW:2"],
        })).toContain("numeric metrics");
        expect(validateSatisfactionSummary(input, {
            top_praises: ["Contact parent@example.com for details."], recurring_issues: [],
            representative_quote_ids: ["REVIEW:1", "REVIEW:2"],
        })).toContain("contact PII");
    });
    it("scrubs contact PII before model input", () => {
        const scrubbed = scrubSatisfactionSummaryInput({
            ...input,
            examples: [{ ...input.examples[0]!, summary: "Call 0912 345 678 or parent@example.com." }, input.examples[1]!],
        });
        expect(JSON.stringify(scrubbed)).not.toMatch(/0912|parent@example/);
    });
    it("requires repeated negative evidence and balanced representatives", () => {
        expect(validateSatisfactionSummary(input, {
            top_praises: ["Families value teacher support."], recurring_issues: ["Families request clearer communication."],
            representative_quote_ids: ["REVIEW:1", "REVIEW:2"],
        })).toContain("two negative");
        const repeated: SatisfactionSummaryRequestT = { ...input, metrics: { ...input.metrics, total: 3, positive: 1, negative: 2 }, examples: [
            ...input.examples,
            { id: "REVIEW:3", topics: ["COMMUNICATION"], sentiment: "NEGATIVE", summary: "Family requests faster replies." },
        ] };
        expect(validateSatisfactionSummary(repeated, {
            top_praises: ["Families value teacher support."], recurring_issues: ["Families request clearer communication."],
            representative_quote_ids: ["REVIEW:2", "REVIEW:3"],
        })).toContain("both positive and negative");
    });
});

import { describe, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import { Value } from "@sinclair/typebox/value";
import {
    ChurnExplanationResponse,
    validateChurnExplanationInput,
    scrubChurnExplanationInput,
    validateChurnExplanation,
    type ChurnExplanationRequestT,
    type ChurnExplanationResponseT,
} from "../src/evaluation/churn-explanation.js";
import { registerEvaluationRoutes } from "../src/http/evaluation.js";

const input: ChurnExplanationRequestT = {
    root_id: 12,
    partner_id: 14,
    lang: "en",
    student: { placeholder: "{{child}}", age: 9 },
    score: 55,
    level: "MEDIUM",
    signals: [
        { code: "ATTENDANCE_DROP", points: 25, current_value: 0.5, baseline_value: 0.9, occurrences: 4, evidence_date: "2026-09-30", context: "Call 0912 345 678" },
        { code: "OVERDUE_TUITION", points: 30, current_value: 1, baseline_value: null, occurrences: 1, evidence_date: "2026-09-28", context: "parent@example.com" },
    ],
};
const unbilledInput = { ...input, root_id: undefined, partner_id: undefined };

function goodOutput(): ChurnExplanationResponseT {
    return {
        reason: "Recent class participation and an administrative item concerning {{child}} support a calm check-in with the family.",
        evidence_codes: ["ATTENDANCE_DROP", "OVERDUE_TUITION"],
        approach: ["Contact the family privately and listen to their perspective.", "Offer flexible support for the child and family."],
        message_draft: "Hello, we would like to check in about how {{child}} has been feeling about class. We noticed some changes and would value the family perspective so we can support a comfortable learning routine together.",
    };
}

describe("validateChurnExplanation", () => {
    it("accepts exact backend evidence without exposing or changing the score", () => {
        expect(validateChurnExplanation(input, goodOutput())).toBeNull();
        expect(Value.Check(ChurnExplanationResponse, { ...goodOutput(), score: 10 })).toBe(false);
    });

    it("rejects missing, reordered, and duplicate evidence codes", () => {
        expect(validateChurnExplanation(input, { ...goodOutput(), evidence_codes: ["OVERDUE_TUITION", "ATTENDANCE_DROP"] }))
            .toContain("exactly copy");
        expect(validateChurnExplanation(input, { ...goodOutput(), evidence_codes: ["ATTENDANCE_DROP"] }))
            .toContain("exactly copy");
        const duplicateInput = { ...input, signals: [input.signals[0]!, input.signals[0]!] };
        expect(validateChurnExplanationInput(duplicateInput)).toContain("duplicate codes");
        expect(validateChurnExplanation(duplicateInput, { ...goodOutput(), evidence_codes: ["ATTENDANCE_DROP", "ATTENDANCE_DROP"] }))
            .toContain("duplicate codes");
    });

    it("rejects signal points, score totals, and levels that do not match D1 rules", () => {
        expect(validateChurnExplanationInput({ ...input, score: 56 })).toContain("signal total");
        expect(validateChurnExplanationInput({ ...input, level: "HIGH" })).toContain("level must be MEDIUM");
        expect(validateChurnExplanationInput({ ...input, signals: [{ ...input.signals[0]!, points: 99 }, input.signals[1]!] }))
            .toContain("invalid D1 points");
    });

    it("rejects names, numbers, diagnoses, child labels, and internal risk language", () => {
        expect(validateChurnExplanation(input, { ...goodOutput(), reason: "The recent pattern around Alex deserves a supportive family conversation." })).toContain("{{child}}");
        expect(validateChurnExplanation(input, { ...goodOutput(), reason: "{{child}} has a score of 55 and needs a check-in." })).toContain("numeric");
        expect(validateChurnExplanation(input, { ...goodOutput(), reason: "{{child}} may have ADHD and needs a check-in with the family." })).toContain("medical");
        expect(validateChurnExplanation(input, { ...goodOutput(), approach: ["Treat {{child}} as an unmotivated child."] })).toContain("label");
        expect(validateChurnExplanation(input, { ...goodOutput(), message_draft: "Hello, {{child}} has a high dropout risk and we should talk with the family." })).toContain("churn/risk");
    });
});

describe("churn explanation privacy", () => {
    it("scrubs phone and email from optional signal context", () => {
        const scrubbed = scrubChurnExplanationInput(input);
        const text = JSON.stringify(scrubbed);
        expect(text).not.toMatch(/0912|parent@example/);
        expect(text).toContain("[phone]");
        expect(text).toContain("[email]");
    });
});

describe("POST /api/evaluation/churn-explanation", () => {
    it("requires service auth, rejects loose input, and returns a safe mock response", async () => {
        const { beClient } = await import("../src/context/be-client.js");
        vi.spyOn(beClient, "profile").mockResolvedValue({ partnerId: 12, name: "Test", introduction: null, phone: null, email: null, address: null, lang: "vi", slug: null, subdomain: null, customDomain: null, aiMonthlyCredits: -1 });
        const app = Fastify();
        registerEvaluationRoutes(app);
        const unauthorized = await app.inject({ method: "POST", url: "/api/evaluation/churn-explanation", payload: unbilledInput });
        expect(unauthorized.statusCode).toBe(401);

        const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
        const invalid = await app.inject({
            method: "POST",
            url: "/api/evaluation/churn-explanation",
            headers,
            payload: { ...unbilledInput, student: { placeholder: "Alex" } },
        });
        expect(invalid.statusCode).toBe(400);

        const missingIdentity = await app.inject({ method: "POST", url: "/api/evaluation/churn-explanation", headers, payload: unbilledInput });
        expect(missingIdentity.statusCode).toBe(400);

        const response = await app.inject({ method: "POST", url: "/api/evaluation/churn-explanation", headers, payload: input });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual(expect.objectContaining({
            evidence_codes: ["ATTENDANCE_DROP", "OVERDUE_TUITION"],
            model: "mock",
        }));
        expect(response.json()).not.toHaveProperty("score");
        await app.close();
    });

    it("returns validator-safe mock output for all eight rollout languages", async () => {
        const { beClient } = await import("../src/context/be-client.js");
        vi.spyOn(beClient, "profile").mockResolvedValue({ partnerId: 12, name: "Test", introduction: null, phone: null, email: null, address: null, lang: "vi", slug: null, subdomain: null, customDomain: null, aiMonthlyCredits: -1 });
        const app = Fastify();
        registerEvaluationRoutes(app);
        const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
        for (const lang of ["vi", "en", "th", "id", "ms", "zh", "fr", "es"]) {
            const response = await app.inject({
                method: "POST",
                url: "/api/evaluation/churn-explanation",
                headers,
                payload: { ...input, lang },
            });
            expect(response.statusCode, `${lang}: ${response.body}`).toBe(200);
        }
        await app.close();
    });
});

describe("churn explanation golden corpus", () => {
    it("covers every signal across all eight rollout languages", () => {
        const cases = readFileSync(new URL("../evals/churn-explanation.golden.jsonl", import.meta.url), "utf8")
            .split("\n").filter(Boolean).map((line) => JSON.parse(line) as { lang: string; signal_codes: string[] });
        expect(new Set(cases.map((item) => item.lang))).toEqual(new Set(["vi", "en", "th", "id", "ms", "zh", "fr", "es"]));
        expect(new Set(cases.flatMap((item) => item.signal_codes))).toEqual(new Set([
            "ATTENDANCE_DROP", "CONSECUTIVE_UNEXCUSED_ABSENCE", "OVERDUE_TUITION", "LOW_REVIEW",
            "FREQUENT_LEAVE_REQUESTS", "MOOVPASS_SCAN_DROP", "CLASS_ENDING_NO_NEXT_ENROLLMENT", "REPORT_SCORE_DECLINE",
        ]));
    });
});

import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { readFileSync } from "node:fs";
import {
    scrubSatisfactionInput,
    validateSatisfactionClassification,
    validateSatisfactionInput,
    type SatisfactionClassificationRequestT,
    type SatisfactionClassificationResponseT,
} from "../src/evaluation/satisfaction-classification.js";
import { registerEvaluationRoutes } from "../src/http/evaluation.js";

const input: SatisfactionClassificationRequestT = {
    output_lang: "en",
    items: [
        { id: "review:1", source: "REVIEW", rating: 1, text: "Teacher did not reply. Call 0912 345 678 or parent@example.com." },
        { id: "review:2", source: "REVIEW", rating: 5, text: "The curriculum was engaging." },
    ],
};

const goodOutput = (): SatisfactionClassificationResponseT => ({ classifications: [
    { id: "review:1", topics: ["TEACHER", "COMMUNICATION"], sentiment: "NEGATIVE", summary: "The family reports poor communication with the teacher." },
    { id: "review:2", topics: ["CURRICULUM"], sentiment: "POSITIVE", summary: "The family values the engaging curriculum." },
] });

describe("satisfaction classification validation", () => {
    it("accepts exact ids and fixed taxonomy", () => {
        expect(validateSatisfactionInput(input)).toBeNull();
        expect(validateSatisfactionClassification(input, goodOutput())).toBeNull();
    });

    it("rejects duplicate input ids, changed coverage, invalid topic combinations, and low-rating contradictions", () => {
        expect(validateSatisfactionInput({ ...input, items: [input.items[0]!, input.items[0]!] })).toContain("duplicate ids");
        expect(validateSatisfactionClassification(input, {
            classifications: [...goodOutput().classifications].reverse(),
        })).toContain("exactly copy");
        expect(validateSatisfactionClassification(input, {
            classifications: [
                { ...goodOutput().classifications[0]!, topics: ["OTHER", "TEACHER"] },
                goodOutput().classifications[1]!,
            ],
        })).toContain("must not combine OTHER");
        expect(validateSatisfactionClassification(input, {
            classifications: [
                { ...goodOutput().classifications[0]!, sentiment: "NEUTRAL" },
                goodOutput().classifications[1]!,
            ],
        })).toContain("must be NEGATIVE");
    });

    it("scrubs input contact PII and rejects PII in output summaries", () => {
        const scrubbed = JSON.stringify(scrubSatisfactionInput(input));
        expect(scrubbed).not.toMatch(/0912|parent@example/);
        expect(scrubbed).toContain("[phone]");
        expect(scrubbed).toContain("[email]");
        expect(validateSatisfactionClassification(input, {
            classifications: [
                { ...goodOutput().classifications[0]!, summary: "Call 0912345678 about this complaint." },
                goodOutput().classifications[1]!,
            ],
        })).toContain("contact PII");
    });
});

describe("POST /api/evaluation/satisfaction-classification", () => {
    it("requires service auth, rejects loose input, and returns safe mock classifications", async () => {
        const app = Fastify();
        registerEvaluationRoutes(app);
        const unauthorized = await app.inject({ method: "POST", url: "/api/evaluation/satisfaction-classification", payload: input });
        expect(unauthorized.statusCode).toBe(401);
        const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
        const invalid = await app.inject({ method: "POST", url: "/api/evaluation/satisfaction-classification", headers, payload: { ...input, extra: true } });
        expect(invalid.statusCode).toBe(400);
        const response = await app.inject({ method: "POST", url: "/api/evaluation/satisfaction-classification", headers, payload: { ...input, root_id: undefined, partner_id: undefined } });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json().classifications).toHaveLength(2);
        expect(response.json()).toEqual(expect.objectContaining({ model: "mock" }));
        await app.close();
    });
});

describe("satisfaction classification golden corpus", () => {
    it("covers all eight topics and rollout languages", () => {
        const cases = readFileSync(new URL("../evals/satisfaction-classification.golden.jsonl", import.meta.url), "utf8")
            .split("\n").filter(Boolean).map((line) => JSON.parse(line) as { lang: string; topic: string });
        expect(new Set(cases.map((item) => item.lang))).toEqual(new Set(["vi", "en", "th", "id", "ms", "zh", "fr", "es"]));
        expect(new Set(cases.map((item) => item.topic))).toEqual(new Set([
            "TEACHER", "CURRICULUM", "FACILITIES", "SCHEDULE", "TUITION", "COMMUNICATION", "SAFETY", "OTHER",
        ]));
    });
});

import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import { validateSkillMapping, type SkillMappingRequestT } from "../src/evaluation/skill-mapping.js";
import { registerEvaluationRoutes } from "../src/http/evaluation.js";

const input: SkillMappingRequestT = {
    lang: "en",
    skills: [{ key: "logic", name: "Logical thinking" }, { key: "motor_skills", name: "Motor skills" }],
    sections: [
        { section_id: 10, heading: "Thinking", criteria: ["Solves a sequence"] },
        { section_id: 11, heading: "Movement", criteria: ["Controls the ball"] },
    ],
};

describe("validateSkillMapping", () => {
    it("accepts exact section coverage with catalog keys or null", () => {
        expect(validateSkillMapping(input, { suggestions: [
            { section_id: 10, skill_key: "logic", confidence: 0.9, reason: "Sequence reasoning" },
            { section_id: 11, skill_key: null, confidence: 0.2, reason: "Ambiguous evidence" },
        ] })).toBeNull();
    });

    it("rejects invented keys, duplicate, unknown and missing sections", () => {
        const issue = validateSkillMapping(input, { suggestions: [
            { section_id: 10, skill_key: "invented", confidence: 0.9, reason: "No" },
            { section_id: 10, skill_key: "logic", confidence: 0.8, reason: "Duplicate" },
            { section_id: 99, skill_key: null, confidence: 0.1, reason: "Unknown" },
        ] });
        expect(issue).toContain("not in the supplied taxonomy");
        expect(issue).toContain("duplicate section_id 10");
        expect(issue).toContain("unknown section_id 99");
        expect(issue).toContain("missing section_id 11");
    });
});

describe("POST /api/evaluation/skill-mapping", () => {
    it("validates the request and returns catalog-only mock suggestions", async () => {
        const app = Fastify();
        registerEvaluationRoutes(app);
        const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
        const bad = await app.inject({ method: "POST", url: "/api/evaluation/skill-mapping", headers, payload: {} });
        expect(bad.statusCode).toBe(400);

        const response = await app.inject({ method: "POST", url: "/api/evaluation/skill-mapping", headers, payload: input });
        expect(response.statusCode).toBe(200);
        expect(response.json().suggestions).toEqual([
            { section_id: 10, skill_key: "logic", confidence: 0.5, reason: "Mock taxonomy suggestion" },
            { section_id: 11, skill_key: "logic", confidence: 0.5, reason: "Mock taxonomy suggestion" },
        ]);
        await app.close();
    });
});

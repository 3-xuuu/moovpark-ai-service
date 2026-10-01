import { describe, expect, it, vi } from "vitest";

const llm = vi.hoisted(() => ({ calls: 0, abortAfterFirst: false }));
const controller = vi.hoisted(() => new AbortController());

const validOutput = vi.hoisted(() => ({
    overview: `{{child}} ${Array.from({ length: 40 }, (_, index) => index % 2 ? "learns with clear guidance" : "and grows through classroom practice").join(" ")}`,
    skill_insights: [{ skill: "logic", direction: "up", narrative: "The evidence shows a positive direction over time." }],
    learning_style: ["The child engages with clear examples and time for hands-on practice."],
    roadmap: [
        { horizon: "1-3m", goal: "Build a consistent reflection habit.", in_class: ["Use guided questions."], at_home: ["Discuss one learning activity."], suggested_course_id: null },
        { horizon: "3-6m", goal: "Apply ideas in new situations.", in_class: ["Offer open tasks."], at_home: ["Explore a familiar problem."], suggested_course_id: null },
        { horizon: "6-12m", goal: "Take greater ownership of projects.", in_class: ["Plan a small project."], at_home: ["Maintain a personal project."], suggested_course_id: null },
    ],
    parent_tips: ["Ask how the child approached a task.", "Notice effort and revision.", "Keep practice playful and calm."],
}));

vi.mock("../src/llm/gateway.js", () => ({
    streamChat: async () => {
        llm.calls++;
        if (llm.calls === 1) {
            if (llm.abortAfterFirst) controller.abort();
            return { content: "{}", usage: { promptTokens: 10, completionTokens: 2 }, model: "fake" };
        }
        return { content: JSON.stringify(validOutput), usage: { promptTokens: 20, completionTokens: 5 }, model: "fake" };
    },
}));

import { generateGrowthProfile, type GrowthProfileRequestT } from "../src/evaluation/growth-profile.js";

const input: GrowthProfileRequestT = {
    lang: "en",
    student: { placeholder: "{{child}}" },
    skill_series: [{ skill: "logic", name: "Logic", trend: "UP", points: [
        { date: "2026-01-01", score: 0.4 }, { date: "2026-06-01", score: 0.6 },
    ] }],
    candidate_courses: [],
};

describe("generateGrowthProfile retry", () => {
    it("retries one invalid model response and aggregates usage", async () => {
        llm.calls = 0;
        llm.abortAfterFirst = false;
        const output = await generateGrowthProfile(input);
        expect(llm.calls).toBe(2);
        expect(output.skill_insights[0]?.direction).toBe("up");
        expect(output.usage).toEqual({ promptTokens: 30, completionTokens: 7 });
    });

    it("does not spend the retry after the request is aborted", async () => {
        llm.calls = 0;
        llm.abortAfterFirst = true;
        await expect(generateGrowthProfile(input, controller.signal)).rejects.toThrow("growth profile aborted");
        expect(llm.calls).toBe(1);
    });
});

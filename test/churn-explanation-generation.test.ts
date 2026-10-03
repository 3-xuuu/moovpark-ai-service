import { describe, expect, it, vi } from "vitest";

const llm = vi.hoisted(() => ({ calls: 0, abortAfterFirst: false, controller: new AbortController() }));
const validOutput = vi.hoisted(() => ({
    reason: "Recent class participation around {{child}} supports a calm and helpful check-in with the family.",
    evidence_codes: ["CONSECUTIVE_UNEXCUSED_ABSENCE"],
    approach: ["Contact the family privately and listen with care."],
    message_draft: "Hello, we would like to check in about how {{child}} has been feeling about class. We value the family perspective and hope to support a comfortable learning routine together.",
}));

vi.mock("../src/llm/gateway.js", () => ({
    streamChat: async () => {
        llm.calls++;
        if (llm.calls === 1) {
            if (llm.abortAfterFirst) llm.controller.abort();
            return { content: "{}", usage: { promptTokens: 10, completionTokens: 2 }, model: "fake" };
        }
        return { content: JSON.stringify(validOutput), usage: { promptTokens: 20, completionTokens: 5 }, model: "fake" };
    },
}));

import { generateChurnExplanation, type ChurnExplanationRequestT } from "../src/evaluation/churn-explanation.js";

const input: ChurnExplanationRequestT = {
    lang: "en",
    student: { placeholder: "{{child}}" },
    score: 30,
    level: "MEDIUM",
    signals: [{ code: "CONSECUTIVE_UNEXCUSED_ABSENCE", points: 30, current_value: 3, baseline_value: null, occurrences: 3 }],
};

describe("generateChurnExplanation retry", () => {
    it("retries one invalid model response and aggregates usage", async () => {
        llm.calls = 0;
        llm.abortAfterFirst = false;
        llm.controller = new AbortController();
        const output = await generateChurnExplanation(input);
        expect(llm.calls).toBe(2);
        expect(output.evidence_codes).toEqual(["CONSECUTIVE_UNEXCUSED_ABSENCE"]);
        expect(output.usage).toEqual({ promptTokens: 30, completionTokens: 7 });
    });

    it("does not spend the retry after the request is aborted", async () => {
        llm.calls = 0;
        llm.abortAfterFirst = true;
        llm.controller = new AbortController();
        await expect(generateChurnExplanation(input, llm.controller.signal)).rejects.toThrow("churn explanation aborted");
        expect(llm.calls).toBe(1);
    });
});

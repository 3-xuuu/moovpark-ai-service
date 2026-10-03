import { describe, expect, it, vi } from "vitest";

const llm = vi.hoisted(() => ({ calls: 0, abortAfterFirst: false, controller: new AbortController() }));
const validOutput = vi.hoisted(() => ({ classifications: [{
    id: "review:1",
    topics: ["TEACHER"],
    sentiment: "NEGATIVE",
    summary: "The family reports a poor experience with the teacher.",
}] }));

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

import { classifySatisfaction, type SatisfactionClassificationRequestT } from "../src/evaluation/satisfaction-classification.js";

const input: SatisfactionClassificationRequestT = {
    output_lang: "en",
    items: [{ id: "review:1", source: "REVIEW", rating: 1, text: "The teacher was not supportive." }],
};

describe("classifySatisfaction retry", () => {
    it("retries one invalid response and aggregates usage", async () => {
        llm.calls = 0;
        llm.abortAfterFirst = false;
        llm.controller = new AbortController();
        const output = await classifySatisfaction(input);
        expect(llm.calls).toBe(2);
        expect(output.classifications[0]?.topics).toEqual(["TEACHER"]);
        expect(output.usage).toEqual({ promptTokens: 30, completionTokens: 7 });
    });

    it("does not spend retry after abort", async () => {
        llm.calls = 0;
        llm.abortAfterFirst = true;
        llm.controller = new AbortController();
        await expect(classifySatisfaction(input, llm.controller.signal)).rejects.toThrow("satisfaction classification aborted");
        expect(llm.calls).toBe(1);
    });
});

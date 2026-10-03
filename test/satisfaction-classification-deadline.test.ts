import { describe, expect, it, vi } from "vitest";

const llm = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../src/llm/gateway.js", () => ({
    streamChat: (params: { signal?: AbortSignal }) => {
        llm.calls++;
        return new Promise((_resolve, reject) => {
            const fail = () => reject(Object.assign(new Error("Request was aborted."), { name: "AbortError" }));
            if (params.signal?.aborted) return fail();
            params.signal?.addEventListener("abort", fail);
        });
    },
}));

import { classifySatisfaction } from "../src/evaluation/satisfaction-classification.js";

describe("satisfaction classification deadline", () => {
    it("aborts hanging LLM without validator retry", async () => {
        await expect(classifySatisfaction({
            output_lang: "en",
            items: [{ id: "review:1", source: "REVIEW", rating: 1, text: "Unsafe classroom." }],
        }, AbortSignal.timeout(150))).rejects.toThrow("aborted");
        expect(llm.calls).toBe(1);
    });
});

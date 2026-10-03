import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

process.env.SATISFACTION_CLASSIFICATION_DEADLINE_MS = "150";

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

let app: FastifyInstance;
beforeAll(async () => {
    app = Fastify();
    const { registerEvaluationRoutes } = await import("../src/http/evaluation.js");
    registerEvaluationRoutes(app);
});
afterAll(async () => app.close());

describe("satisfaction classification deadline", () => {
    it("aborts hanging LLM without validator retry", async () => {
        const response = await app.inject({
            method: "POST",
            url: "/api/evaluation/satisfaction-classification",
            headers: { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" },
            payload: {
                output_lang: "en",
                items: [{ id: "review:1", source: "REVIEW", rating: 1, text: "Unsafe classroom." }],
            },
        });
        expect(response.statusCode).toBe(502);
        expect(llm.calls).toBe(1);
        expect(response.json().error).toContain("aborted");
    });
});

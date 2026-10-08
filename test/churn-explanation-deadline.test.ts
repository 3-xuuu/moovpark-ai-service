import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

process.env.CHURN_EXPLANATION_DEADLINE_MS = "150";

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
    const { beClient } = await import("../src/context/be-client.js");
    vi.spyOn(beClient, "profile").mockResolvedValue({ partnerId: 12, name: "Test", introduction: null, phone: null, email: null, address: null, lang: "en", slug: null, subdomain: null, customDomain: null, aiMonthlyCredits: -1 });
    app = Fastify();
    const { registerEvaluationRoutes } = await import("../src/http/evaluation.js");
    registerEvaluationRoutes(app);
});
afterAll(async () => app.close());

describe("churn explanation deadline", () => {
    it("aborts a hanging LLM and does not spend the validator retry", async () => {
        const response = await app.inject({
            method: "POST",
            url: "/api/evaluation/churn-explanation",
            headers: { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" },
            payload: {
                root_id: 12,
                partner_id: 12,
                lang: "en",
                student: { placeholder: "{{child}}" },
                score: 30,
                level: "MEDIUM",
                signals: [{ code: "CONSECUTIVE_UNEXCUSED_ABSENCE", points: 30, current_value: 3, occurrences: 3 }],
            },
        });
        expect(response.statusCode).toBe(502);
        expect(llm.calls).toBe(1);
        expect(response.json().error).toContain("aborted");
    });
});

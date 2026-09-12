import type { FastifyInstance } from "fastify";
import { Value } from "@sinclair/typebox/value";
import { requireServiceKey } from "./auth.js";
import { DraftRequest, generateReportDraft, type DraftRequestT } from "../evaluation/report-draft.js";
import { logger } from "../logger.js";

/**
 * POST /api/evaluation/report-draft (BE gọi, gate service-key — plan §7.1).
 * Body = DraftRequest; trả {comment, strengths, improvements, next_steps}.
 * Timeout phía BE 30s; ở đây LLM timeout theo config (20s) + retry 1.
 */
export function registerEvaluationRoutes(app: FastifyInstance) {
    app.post<{ Body: unknown }>("/api/evaluation/report-draft", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const body = req.body;
        if (!Value.Check(DraftRequest, body)) {
            const errs = [...Value.Errors(DraftRequest, body)].slice(0, 3).map((e) => `${e.path}: ${e.message}`);
            return reply.code(400).send({ error: "invalid body", details: errs });
        }
        try {
            const r = await generateReportDraft(body as DraftRequestT);
            return { comment: r.comment, strengths: r.strengths, improvements: r.improvements, next_steps: r.next_steps, model: r.model, usage: r.usage };
        } catch (e) {
            logger.error({ err: (e as Error).message }, "report draft failed");
            return reply.code(502).send({ error: (e as Error).message });
        }
    });
}

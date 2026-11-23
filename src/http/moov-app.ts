import type { FastifyInstance } from "fastify";
import { Value } from "@sinclair/typebox/value";
import { requireServiceKey } from "./auth.js";
import { ActivityGenerateRequest, generateActivity, validateActivityInput, type ActivityGenerateRequestT } from "../evaluation/activity-generate.js";
import { runCharged } from "../billing/charged.js";
import { creditsForActivityGenerate } from "../llm/credits.js";
import { config } from "../config.js";

/**
 * POST /api/moov-app/activities/generate — BE moov-app gọi (gate service-key) để AI sinh 1 Activity.
 * Trả `{ activity, meta }`. BE chỉ gửi `activity` sang API lưu bài; lưu/xuất bản là việc của moov-app.
 * Lỗi: 400/422 theo dạng `{ error: { code, message } }` của hợp đồng; 402/503/502 giữ dạng chung của runCharged.
 */
export function registerMoovAppRoutes(app: FastifyInstance) {
    app.post<{ Body: unknown }>("/api/moov-app/activities/generate", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(ActivityGenerateRequest, req.body)) {
            const first = [...Value.Errors(ActivityGenerateRequest, req.body)][0];
            return reply.code(400).send({
                error: { code: "INVALID_REQUEST", message: first ? `${first.path || "body"}: ${first.message}` : "Body không hợp lệ." },
            });
        }
        const input = req.body as ActivityGenerateRequestT;
        const issue = validateActivityInput(input);
        if (issue) return reply.code(400).send({ error: issue });

        const result = await runCharged(
            reply,
            {
                rootId: input.root_id,
                partnerId: input.partner_id,
                purpose: "activity_generate",
                credits: creditsForActivityGenerate(),
                deadlineMs: config.chat.reportDraftDeadlineMs,
                shape: { type: input.requested_type },
            },
            (signal) => generateActivity(input, signal),
        );
        if (!result) return;
        return {
            activity: result.activity,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });
}

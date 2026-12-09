import type { FastifyInstance } from "fastify";
import { Value } from "@sinclair/typebox/value";
import { requireServiceKey } from "./auth.js";
import { invalidBody, runFree } from "./run-free.js";
import { ContentTranslateRequest, translateContent, validateContentInput, type ContentTranslateRequestT } from "../evaluation/content-translate.js";
import { config } from "../config.js";

/**
 * API cho BE moovOS (gate service-key). Dịch nội dung của tenant, MIỄN PHÍ với tenant: không root_id/partner_id, không qua runCharged
 * (tenant không bị trừ credit; usage vẫn ghi qua gateway). Lỗi theo dạng `{ error: { code, message } }`, riêng 502 là `{ error: "..." }`.
 */
export function registerContentTranslateRoutes(app: FastifyInstance) {
    /**
     * POST /api/content/translate — dịch các ô chữ (chữ thường hoặc HTML) từ `source_language` sang `target_language` (8 ngôn ngữ moovOS).
     * Mỗi ô có `key` do BE đặt (vd `event:12:description`); trả `translations: [{key, text}]` theo thứ tự request, CHỈ gồm ô dịch được (ô hỏng nằm trong `skipped`).
     * Ô đã dịch rồi (cùng nguồn, đích, format, chữ) lấy từ cache, không gọi AI.
     */
    app.post<{ Body: unknown }>("/api/content/translate", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(ContentTranslateRequest, req.body)) return invalidBody(reply, ContentTranslateRequest, req.body);
        const input = req.body as ContentTranslateRequestT;
        const issue = validateContentInput(input);
        if (issue) return reply.code(400).send({ error: issue });
        const result = await runFree(reply, config.chat.contentTranslateDeadlineMs, (signal) => translateContent(input, signal));
        if (!result) return;
        return {
            translations: result.translations,
            // Ô không dịch được (hỏng 2 lần): vắng trong `translations`, BE đánh dấu field đó lỗi và để admin dịch lại.
            skipped: result.skipped,
            cached: result.calls === 0,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });
}

import type { FastifyInstance } from "fastify";
import { Value } from "@sinclair/typebox/value";
import { requireServiceKey } from "./auth.js";
import { ActivityGenerateRequest, generateActivity, SOURCE_MAX_CHARS, validateActivityInput, type ActivityGenerateRequestT } from "../evaluation/activity-generate.js";
import { runCharged } from "../billing/charged.js";
import { creditsForActivityGenerate } from "../llm/credits.js";
import { config } from "../config.js";
import { detectKind, extractText } from "../kb/extract.js";
import { logger } from "../logger.js";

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

    /**
     * POST /api/moov-app/sources/extract — multipart 1 file (PDF, Word .docx, .txt/.md) → chữ cho `source.text`.
     * Không gọi AI nên không trừ credit. Tách khỏi API sinh bài: BE gửi file 1 lần, dùng lại chữ cho nhiều lần sinh
     * (mỗi lần sinh chỉ ra 1 Activity), và giáo viên sửa được chữ trước khi tạo bài.
     */
    app.post("/api/moov-app/sources/extract", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const fail = (status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });
        const file = req.isMultipart() ? await req.file() : undefined;
        if (!file) return fail(400, "INVALID_REQUEST", "Cần gửi 1 file qua multipart/form-data.");
        // Đọc hết file trước khi trả lỗi: bỏ dở luồng upload thì request có thể treo.
        let bytes: Buffer;
        try {
            bytes = await file.toBuffer();
        } catch (e) {
            if ((e as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") return fail(413, "FILE_TOO_LARGE", "File lớn hơn 20MB.");
            throw e;
        }
        const kind = detectKind(file.filename, file.mimetype);
        if (!kind) return fail(400, "FILE_TYPE_NOT_SUPPORTED", "Chỉ nhận PDF, Word (.docx) hoặc file chữ (.txt, .md).");
        let text: string;
        try {
            text = await extractText(bytes, kind);
        } catch (e) {
            logger.warn({ err: e, kind, bytes: bytes.length }, "source extract failed");
            return fail(422, "FILE_UNREADABLE", "Không đọc được file: file hỏng hoặc có mật khẩu.");
        }
        if (!text) return fail(422, "FILE_NO_TEXT", "File không có chữ đọc được, có thể là PDF scan hoặc ảnh. Hiện chưa hỗ trợ đọc chữ trong ảnh.");
        return { text: text.slice(0, SOURCE_MAX_CHARS), file_kind: kind, total_chars: text.length, truncated: text.length > SOURCE_MAX_CHARS };
    });
}

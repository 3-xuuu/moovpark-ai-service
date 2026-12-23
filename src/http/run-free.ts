import type { FastifyReply } from "fastify";
import type { TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { AiActionError } from "../billing/charged.js";
import { logger } from "../logger.js";

/** Phần chung của các route AI miễn phí gate bằng service-key (Moov App, dịch nội dung moovOS): lỗi đầu vào theo dạng `{ error: { code, message } }`, không qua runCharged. */

export function invalidBody(reply: FastifyReply, schema: TSchema, body: unknown) {
    const first = [...Value.Errors(schema, body)][0];
    return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: first ? `${first.path || "body"}: ${first.message}` : "Body không hợp lệ." } });
}

/**
 * Gọi AI không tính credit: quá hạn hoặc BE ngắt kết nối thì huỷ lượt gọi để khỏi tốn token vô ích.
 * `privateInput`: request chứa bài của học sinh (chấm viết/nói, hợp đồng 23/12): lỗi chỉ log tên lỗi (chữ lỗi phía AI có thể chép lại request) và 502 theo dạng
 * `{ error: { code: "AI_FAILED", message } }`.
 */
export async function runFree<T>(reply: FastifyReply, deadlineMs: number, run: (signal: AbortSignal) => Promise<T>, opts: { privateInput?: boolean } = {}): Promise<T | undefined> {
    const gone = new AbortController();
    reply.raw.on("close", () => {
        if (!reply.raw.writableFinished) gone.abort();
    });
    try {
        return await run(AbortSignal.any([gone.signal, AbortSignal.timeout(deadlineMs)]));
    } catch (error) {
        if (error instanceof AiActionError) {
            reply.code(error.status).send(error.body);
        } else if (opts.privateInput) {
            logger.error({ err: (error as Error)?.name ?? "Error", url: reply.request.url }, "free AI call failed");
            reply.code(502).send({ error: { code: "AI_FAILED", message: "AI chưa chấm được bài, thử lại sau." } });
        } else {
            // Lỗi phía AI có thể chép lại phần request (ảnh base64 của em): bỏ data URL, cắt ngắn trước khi log và trả về.
            const message = String((error as Error).message).replace(/data:[^"'\s]+/g, "data:…").slice(0, 300);
            logger.error({ err: message, url: reply.request.url }, "free AI call failed");
            reply.code(502).send({ error: message });
        }
        return undefined;
    }
}

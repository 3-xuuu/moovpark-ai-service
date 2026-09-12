import type { FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config.js";

/**
 * Gate server-to-server: chỉ BE (giữ `APP_AI_SERVICE_KEY`) gọi được. Không có JWT ở ai-service
 * (plan §12) — partnerId do BE ép, ai-service tin BE.
 * Key blank ở dev = bỏ gate (giống BE). Prod bắt buộc khớp.
 */
export function requireServiceKey(req: FastifyRequest, reply: FastifyReply): boolean {
    if (!config.be.serviceKey) return true;
    if (req.headers["x-ai-service-key"] === config.be.serviceKey) return true;
    reply.code(401).send({ error: "Invalid AI service key" });
    return false;
}

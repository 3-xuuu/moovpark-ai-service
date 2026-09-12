import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config.js";
import * as repo from "../repo/chats.js";
import { beClient } from "../context/be-client.js";

/**
 * REST lịch sử (plan §4.2) — proxy Next gọi, shape BẤT BIẾN:
 *   GET /api/conversation/partner/:pid/user/:cid/chats/:chatId/messages → [{role,content}] | 404
 *   GET /api/conversation/partner/:pid/chats                            → [{chat_id,partner_id,customer_id,last_message}]
 *   GET /api/conversation/partner/:pid/chats/:chatId/messages            → [{role,content}]
 *
 * Endpoint BE gọi (gate X-AI-Service-Key):
 *   GET    /api/conversation/partner/:pid/chats?sandbox=true
 *   DELETE /api/conversation/partner/:pid/user/:cid      (B7 quyền xoá)
 *   POST   /api/cache/invalidate/:pid                     (B9)
 */

type P = { pid: string; cid?: string; chatId?: string };

/** Key blank ở dev = bỏ gate (giống BE). Prod bắt buộc khớp. */
function requireServiceKey(req: FastifyRequest, reply: FastifyReply): boolean {
    if (!config.be.serviceKey) return true;
    if (req.headers["x-ai-service-key"] === config.be.serviceKey) return true;
    reply.code(401).send({ error: "Invalid AI service key" });
    return false;
}

export function registerConversationRoutes(app: FastifyInstance) {
    app.get<{ Params: P }>("/api/conversation/partner/:pid/user/:cid/chats/:chatId/messages", async (req, reply) => {
        const rows = await repo.messagesForCustomerChat(Number(req.params.pid), Number(req.params.cid), req.params.chatId!);
        if (!rows || rows.length === 0) return reply.code(404).send({ error: "chat not found" });
        return rows;
    });

    app.get<{ Params: P; Querystring: { sandbox?: string } }>("/api/conversation/partner/:pid/chats", async (req, reply) => {
        const sandbox = req.query.sandbox === "true";
        // Sandbox = dữ liệu admin → chỉ BE (service-key) được xem.
        if (sandbox && !requireServiceKey(req, reply)) return;
        return repo.listChats(Number(req.params.pid), sandbox ? "sandbox" : "live");
    });

    app.get<{ Params: P }>("/api/conversation/partner/:pid/chats/:chatId/messages", async (req, reply) => {
        const rows = await repo.messagesForPartnerChat(Number(req.params.pid), req.params.chatId!);
        if (!rows) return reply.code(404).send({ error: "chat not found" });
        return rows;
    });

    app.delete<{ Params: P }>("/api/conversation/partner/:pid/user/:cid", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const deleted = await repo.deleteCustomerChats(Number(req.params.pid), Number(req.params.cid));
        return { deleted };
    });

    app.post<{ Params: P }>("/api/cache/invalidate/:pid", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        beClient.invalidate(Number(req.params.pid));
        return { ok: true };
    });
}

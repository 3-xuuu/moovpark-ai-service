import type { FastifyInstance } from "fastify";
import * as repo from "../repo/chats.js";
import { beClient } from "../context/be-client.js";
import { requireServiceKey } from "./auth.js";

/**
 * REST lịch sử (plan §4.2) — proxy Next gọi, shape BẤT BIẾN:
 *   GET /api/conversation/partner/:pid/user/:cid/chats/:chatId/messages → [{role,content}] ([] khi chat mới/sai customer —
 *       trước trả 404: FE vẫn bỏ qua nhưng console trình duyệt đỏ "Failed to load resource" mỗi lần mở widget)
 *   GET /api/conversation/partner/:pid/suggested?lang=xx                 → {questions:[...]} câu gợi ý admin đặt (hiện ngay khi mở widget)
 *   GET /api/conversation/partner/:pid/chats                            → [{chat_id,partner_id,customer_id,last_message}]
 *   GET /api/conversation/partner/:pid/chats/:chatId/messages            → [{role,content}]
 *
 * Endpoint BE gọi (gate X-AI-Service-Key):
 *   GET    /api/conversation/partner/:pid/chats?sandbox=true
 *   DELETE /api/conversation/partner/:pid/user/:cid      (B7 quyền xoá)
 *   POST   /api/cache/invalidate/:pid                     (B9)
 */

type P = { pid: string; cid?: string; chatId?: string };

export function registerConversationRoutes(app: FastifyInstance) {
    app.get<{ Params: P }>("/api/conversation/partner/:pid/user/:cid/chats/:chatId/messages", async (req, reply) => {
        const rows = await repo.messagesForCustomerChat(Number(req.params.pid), Number(req.params.cid), req.params.chatId!);
        return rows ?? [];
    });

    // Câu gợi ý admin đặt (/admin/ai-assistant) — widget hiện ngay lúc mở, trước lượt chat đầu.
    // Dữ liệu public (đã hiện cho khách trong widget); cache theo be-client, BE invalidate khi admin sửa.
    app.get<{ Params: P; Querystring: { lang?: string } }>("/api/conversation/partner/:pid/suggested", async (req) => {
        const pid = Number(req.params.pid);
        if (!pid) return { questions: [] };
        try {
            const qs = await beClient.suggested(pid, req.query.lang && req.query.lang !== "auto" ? req.query.lang : undefined);
            return { questions: (qs ?? []).filter((s) => typeof s === "string" && s.trim()).slice(0, 5) };
        } catch {
            return { questions: [] }; // partner sai / BE lỗi → widget vẫn mở bình thường
        }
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

import type { FastifyInstance } from "fastify";
import * as repo from "../repo/chats.js";
import { beClient } from "../context/be-client.js";
import { requireServiceKey } from "./auth.js";
import { demaskPii } from "../chat/pii.js";

/**
 * REST lịch sử (plan §4.2) — proxy Next gọi, shape BẤT BIẾN:
 * PUBLIC (proxy Next của widget gọi, không key):
 *   GET /api/conversation/partner/:pid/user/:cid/chats/:chatId/messages → [{role,content}] ĐÃ DE-MASK cho chính chủ
 *       ([] khi chat mới/sai customer — trước trả 404: FE vẫn bỏ qua nhưng console đỏ mỗi lần mở widget).
 *       Bind (pid, cid, chatId): cid guest = 9 số random, chatId 8 ký tự base36 — không liệt kê được từ ngoài
 *       (endpoint list đã gate). TODO: session token ký server (audit 2026-09-15 P0-1).
 *   GET /api/conversation/partner/:pid/suggested?lang=xx                 → {questions:[...]} câu gợi ý admin đặt
 *
 * Endpoint BE gọi (gate X-AI-Service-Key — audit 2026-09-15 P0-1: trước đây list/messages live KHÔNG gate →
 * ai biết partnerId cũng đọc được toàn bộ transcript; admin web phải đi qua BE /api/ai/chats có JWT thật):
 *   GET    /api/conversation/partner/:pid/chats[?sandbox=true]           → [{chat_id,partner_id,customer_id,last_message}]
 *   GET    /api/conversation/partner/:pid/chats/:chatId/messages         → [{role,content}] bản MASK (admin không thấy PII)
 *   DELETE /api/conversation/partner/:pid/user/:cid      (B7 quyền xoá)
 *   POST   /api/cache/invalidate/:pid                     (B9)
 */

type P = { pid: string; cid?: string; chatId?: string };

export function registerConversationRoutes(app: FastifyInstance) {
    app.get<{ Params: P }>("/api/conversation/partner/:pid/user/:cid/chats/:chatId/messages", async (req, _reply) => {
        const rows = await repo.messagesForCustomerChat(Number(req.params.pid), Number(req.params.cid), req.params.chatId!);
        if (!rows) return [];
        // Chính chủ (đúng cả 3 khoá) → trả bản thật: F5 widget không được thấy <PHONE_1>/<CHILD_1>.
        const map = await repo.loadPiiMap(req.params.chatId!);
        return rows.map((r) => ({ ...r, content: demaskPii(r.content, map) }));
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

    app.get<{ Params: P; Querystring: { sandbox?: string; page?: string; limit?: string } }>(
        "/api/conversation/partner/:pid/chats", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const sandbox = req.query.sandbox === "true";
        const mode = sandbox ? "sandbox" : "live";
        if (req.query.page === undefined && req.query.limit === undefined) {
            return repo.listChats(Number(req.params.pid), mode);
        }
        const page = Math.max(Number(req.query.page ?? 0) || 0, 0);
        const limit = Math.min(Math.max(Number(req.query.limit ?? 20) || 20, 1), 100);
        const result = await repo.listChatsPage(Number(req.params.pid), mode, limit, page * limit);
        return { ...result, page, limit };
    });

    app.patch<{ Params: P; Body: { title?: string } }>("/api/conversation/partner/:pid/chats/:chatId", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const title = (req.body?.title ?? "").trim();
        if (!title || title.length > 160) return reply.code(400).send({ error: "title must be 1..160 characters" });
        const ok = await repo.renameChat(Number(req.params.pid), req.params.chatId!, title);
        return ok ? { ok: true, title } : reply.code(404).send({ error: "chat not found" });
    });

    app.delete<{ Params: P }>("/api/conversation/partner/:pid/chats/:chatId", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const ok = await repo.softDeleteChat(Number(req.params.pid), req.params.chatId!);
        return ok ? { deleted: true } : reply.code(404).send({ error: "chat not found" });
    });

    app.get<{ Params: P }>("/api/conversation/partner/:pid/chats/:chatId/messages", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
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

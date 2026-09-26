import Fastify from "fastify";
import { afterAll, describe, expect, it } from "vitest";

/**
 * /api/usage/:rootId — danh sách "câu chưa trả lời" phải gộp theo ROOT như CSAT (review AI 2026-09-25 P2-6).
 * Trước đây lọc `chats.partner_id = rootId` → chat ở widget chi nhánh (partner_id = node chi nhánh) bị bỏ sót.
 */
afterAll(async () => {
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

describe("usage unanswered", () => {
    it("gồm cả chat ở chi nhánh cùng root, không lẫn root khác", async () => {
        const { sql } = await import("../src/db/client.js");
        const { config } = await import("../src/config.js");
        const { registerUsageRoutes } = await import("../src/http/usage.js");
        const chats = [
            { id: "un-root", partner: 40, root: 40, q: "Trung tâm có xe đưa đón không ạ?" },
            { id: "un-branch", partner: 41, root: 40, q: "Chi nhánh này có bãi đỗ xe không?" },
            { id: "un-other", partner: 50, root: 50, q: "Câu của tenant khác, không được lộ" },
        ];
        for (const c of chats) {
            await sql`INSERT INTO chats (id, partner_id, root_id, customer_id, lang, mode) VALUES (${c.id}, ${c.partner}, ${c.root}, 1, 'vi', 'live')`;
            await sql`INSERT INTO messages (chat_id, role, content) VALUES (${c.id}, 'user', ${c.q})`;
            await sql`INSERT INTO messages (chat_id, role, content, meta) VALUES (${c.id}, 'assistant', 'Em chưa có thông tin ạ.', '{"answered":false}'::jsonb)`;
        }

        const app = Fastify();
        registerUsageRoutes(app);
        const res = await app.inject({
            method: "GET",
            url: "/api/usage/40",
            headers: config.be.serviceKey ? { "x-ai-service-key": config.be.serviceKey } : {},
        });
        await app.close();
        expect(res.statusCode).toBe(200);
        const questions = (res.json() as { unanswered: { question: string }[] }).unanswered.map((u) => u.question).sort();
        expect(questions).toEqual([chats[1]!.q, chats[0]!.q].sort());
    });
});

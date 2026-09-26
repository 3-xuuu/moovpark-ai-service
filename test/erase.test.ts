import { afterAll, describe, expect, it } from "vitest";

/**
 * Quyền xoá dữ liệu (B7, NĐ13/PDPA) — review 2026-09-25 P1-3.
 * Trước 0009: xoá khách để lại PII trong pii_vault + comment feedback; chat tạo lại cùng chat_id đọc
 * lại được SĐT/tên bé của khách đã yêu cầu xoá.
 */
afterAll(async () => {
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

describe("deleteCustomerChats xoá sạch PII", () => {
    it("vault + feedback bị xoá theo chat; chat tạo lại cùng id không thấy PII cũ", async () => {
        const repo = await import("../src/repo/chats.js");
        const { sql } = await import("../src/db/client.js");
        await repo.getOrCreateChat({ chatId: "erase-1", partnerId: 12, rootId: 12, customerId: 777, lang: "vi", mode: "live" });
        await repo.savePiiRefs("erase-1", new Map([["<PHONE_1>", "0987000333"], ["<CHILD_1>", "Bin"]]));
        await sql`INSERT INTO chat_feedback (chat_id, thumbs, comment) VALUES ('erase-1', 'down', 'gọi tôi 0987000333')`;

        expect(await repo.deleteCustomerChats(12, 777)).toBe(1);
        expect((await sql`SELECT count(*)::int AS n FROM pii_vault WHERE chat_id = 'erase-1'`)[0]!.n).toBe(0);
        expect((await sql`SELECT count(*)::int AS n FROM chat_feedback WHERE chat_id = 'erase-1'`)[0]!.n).toBe(0);

        await repo.getOrCreateChat({ chatId: "erase-1", partnerId: 12, rootId: 12, customerId: 777, lang: "vi", mode: "live" });
        expect([...(await repo.loadPiiMap("erase-1"))]).toEqual([]);
    });

    it("migration 0009 chạy được trên DB đang có dòng mồ côi (dữ liệu prod từ các lần xoá trước)", async () => {
        const { sql } = await import("../src/db/client.js");
        const { readFileSync } = await import("node:fs");
        const body = readFileSync(new URL("../drizzle/0009_pii_cascade.sql", import.meta.url), "utf8");
        // Dựng lại trạng thái TRƯỚC 0009: chưa có FK, có vault/feedback của chat đã bị xoá.
        await sql`ALTER TABLE pii_vault DROP CONSTRAINT pii_vault_chat_fk`;
        await sql`ALTER TABLE chat_feedback DROP CONSTRAINT chat_feedback_chat_fk`;
        await sql`INSERT INTO pii_vault (chat_id, ref, cipher) VALUES ('orphan-1', '<PHONE_1>', 'x.y.z')`;
        await sql`INSERT INTO chat_feedback (chat_id, thumbs) VALUES ('orphan-1', 'up')`;
        await sql.begin((tx) => tx.unsafe(body));
        expect((await sql`SELECT count(*)::int AS n FROM pii_vault WHERE chat_id = 'orphan-1'`)[0]!.n).toBe(0);
        expect((await sql`SELECT count(*)::int AS n FROM chat_feedback WHERE chat_id = 'orphan-1'`)[0]!.n).toBe(0);
        const fks = await sql`SELECT conname FROM pg_constraint WHERE conname IN ('pii_vault_chat_fk', 'chat_feedback_chat_fk')`;
        expect(fks).toHaveLength(2);
    });

    it("không ghi được PII cho chat không tồn tại (FK)", async () => {
        const repo = await import("../src/repo/chats.js");
        await expect(repo.savePiiRefs("no-such-chat", new Map([["<PHONE_1>", "0987000444"]]))).rejects.toThrow();
    });
});

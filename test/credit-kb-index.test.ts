import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeBe } from "./fake-be.js";

/**
 * Index KB — tính tiền theo chunk THẬT SỰ phải embed.
 *
 * `creditsForKbIndex()` là hàm cuối cùng trong rate card chưa ai gọi: upload tài liệu
 * chạy hoàn toàn miễn phí. Ca quan trọng nhất ở đây là RE-UPLOAD: gần như toàn bộ
 * chunk trùng cache, chi phí thật ~$0, nên thu đủ giá là thu tiền cho việc không làm.
 *
 * Phần ingest chỉ chạy khi DB test có pgvector (CI dùng pgvector/pgvector:pg16; máy
 * dev PG thường → skip, giống kb.test.ts).
 */

let be: Awaited<ReturnType<typeof startFakeBe>>;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let kbOn = false;

const PARTNER = 7712;
const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const kb = await import("../src/kb/index.js");
    kbOn = await kb.kbAvailable();
});

afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

/** Chờ ĐÚNG document index xong; tổng credit có thể đã >0 từ test trước. */
async function settle(docId: string, ms = 5000) {
    const kb = await import("../src/kb/index.js");
    const { db } = await import("../src/db/client.js");
    const { kbDocuments } = await import("../src/db/schema.js");
    const { eq } = await import("drizzle-orm");
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([
            kb.waitForIngestIdle(),
            new Promise<never>((_, reject) => {
                timeout = setTimeout(() => reject(new Error(`Timed out waiting for KB indexing: ${docId}`)), ms);
            }),
        ]);
    } finally {
        if (timeout) clearTimeout(timeout);
    }
    const rows = await db.select({ status: kbDocuments.status }).from(kbDocuments)
        .where(eq(kbDocuments.id, docId)).limit(1);
    if (rows[0]?.status !== "INDEXED") throw new Error(`KB indexing failed for ${docId}`);
}

const docText = (marker: string) =>
    Buffer.from(
        `Chính sách trung tâm ${marker}.\n\n` +
        Array.from({ length: 40 }, (_, i) =>
            `Mục ${i}: Trung tâm nhận trẻ từ 4 đến 12 tuổi, lớp tối đa 12 bé, có giáo viên trợ giảng. ` +
            `Phụ huynh đăng ký học thử miễn phí một buổi và được hoàn học phí nếu huỷ trước 7 ngày.`,
        ).join("\n\n"),
        "utf8",
    );

describe("index KB — ghi sổ credit", () => {
    it("tính tiền lần index đầu, purpose='kb_index'", async (ctx) => {
        // Skip THẬT chứ không return sớm: một ca "passed" mà không chạy gì là báo
        // cáo sai — đúng loại lỗi khiến người đọc tin là đã kiểm mà thực ra chưa.
        if (!kbOn) return ctx.skip();
        const kb = await import("../src/kb/index.js");
        const repo = await import("../src/repo/chats.js");
        const before = await repo.monthlyCredits(PARTNER, monthStart());

        const doc = await kb.createDocument({ partnerId: PARTNER, title: "Chính sách", fileName: "cs.txt", bytes: docText("A") });
        await settle(doc.id);

        const after = await repo.monthlyCredits(PARTNER, monthStart());
        expect(after).toBeGreaterThan(before);

        const { db } = await import("../src/db/client.js");
        const { aiCreditEvents } = await import("../src/db/schema.js");
        const { desc, eq, and } = await import("drizzle-orm");
        const rows = await db.select().from(aiCreditEvents)
            .where(and(eq(aiCreditEvents.rootId, PARTNER), eq(aiCreditEvents.purpose, "kb_index")))
            .orderBy(desc(aiCreditEvents.id)).limit(1);
        expect(rows).toHaveLength(1);
        // chatId null — index không gắn hội thoại.
        expect(rows[0]!.chatId).toBeNull();
        expect(rows[0]!.credits).toBeGreaterThan(0);
    });

    it("re-upload cùng nội dung → KHÔNG tính lại (toàn cache hit, chi phí thật ~0)", async (ctx) => {
        if (!kbOn) return ctx.skip();
        const kb = await import("../src/kb/index.js");
        const repo = await import("../src/repo/chats.js");

        const doc = await kb.createDocument({ partnerId: PARTNER, title: "Trùng", fileName: "t1.txt", bytes: docText("B") });
        await settle(doc.id);
        const afterFirst = await repo.monthlyCredits(PARTNER, monthStart());

        // Re-upload đúng document, giữ title + nội dung → mọi chunk cache hit.
        await kb.createDocument({ partnerId: PARTNER, docId: doc.id, title: "Trùng", fileName: "t2.txt", bytes: docText("B") });
        await settle(doc.id);

        expect(await repo.monthlyCredits(PARTNER, monthStart())).toBe(afterFirst);
    });
});

describe("creditsForKbIndex — luật tính, chạy được không cần pgvector", () => {
    it("KHÔNG tính tiền khi mọi chunk đều cache hit", async () => {
        const { creditsForKbIndex } = await import("../src/llm/credits.js");
        // 0 chunk phải embed = 0 credit. Nếu chỗ gọi truyền chunks.length thay vì số
        // cache miss thì re-upload sẽ bị thu tiền cho việc ta không làm.
        expect(creditsForKbIndex(0)).toBe(0);
    });

    it("tài liệu nhỏ vẫn tối thiểu 1 credit", async () => {
        const { creditsForKbIndex } = await import("../src/llm/credits.js");
        expect(creditsForKbIndex(1)).toBe(1);
    });
});

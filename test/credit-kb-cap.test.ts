import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeBe } from "./fake-be.js";

/**
 * Trần chunk KB theo tháng (AI_ADDON_PRICING_PLAN §2.1).
 *
 * WHY cần trần dù đã tính tiền index: index KB CỐ Ý bán dưới giá vốn ~2,5× để khuyến
 * khích upload tài liệu (KB tốt làm tăng cache hit, giảm unanswered). Rẻ mà không có
 * trần thì ai đó đổ 200MB corpus vào và ta gánh toàn bộ chi phí embedding. Trần là
 * thứ giữ cho quyết định bán-dưới-giá-vốn không biến thành lỗ hổng.
 */

let be: Awaited<ReturnType<typeof startFakeBe>>;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let base = "";
let kbOn = false;

const ROOT = 66_010;
const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;
const today = () => new Date().toISOString().slice(0, 10);
const KEY = () => ({ "X-AI-Service-Key": process.env.AI_SERVICE_KEY! });

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    base = `http://127.0.0.1:${port}`;
    const kb = await import("../src/kb/index.js");
    kbOn = await kb.kbAvailable();
});

afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

/** Ghi giả N chunk đã index trong tháng cho 1 root. */
async function seedIndexed(rootId: number, embedded: number) {
    const repo = await import("../src/repo/chats.js");
    await repo.recordCreditEvent({
        rootId, partnerId: rootId, purpose: "kb_index",
        credits: Math.max(1, Math.ceil(embedded / 50)),
        costUsd: 0, day: today(),
        shape: { docId: "seed", chunks: embedded, embedded, dropped: 0 },
    });
}

describe("monthlyKbChunks — đếm từ shape.embedded", () => {
    it("cộng dồn chunk đã embed trong tháng", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 1;
        await seedIndexed(root, 300);
        await seedIndexed(root, 250);
        expect(await repo.monthlyKbChunks(root, monthStart())).toBe(550);
    });

    it("KHÔNG suy từ credits (credits đã làm tròn lên bậc 50)", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 2;
        await seedIndexed(root, 1); // credits = 1, nhưng chỉ 1 chunk
        // Suy ngược từ credits sẽ ra 50 — sai 49 đơn vị chỉ với 1 dòng.
        expect(await repo.monthlyKbChunks(root, monthStart())).toBe(1);
    });

    it("bỏ qua credit của mục đích khác (chat / nháp báo cáo)", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 3;
        await repo.recordCreditEvent({
            rootId: root, partnerId: root, purpose: "chat",
            credits: 4, costUsd: 0, day: today(), shape: { cacheHit: true },
        });
        await seedIndexed(root, 100);
        expect(await repo.monthlyKbChunks(root, monthStart())).toBe(100);
    });

    it("root khác không cộng lẫn", async () => {
        const repo = await import("../src/repo/chats.js");
        await seedIndexed(ROOT + 4, 500);
        expect(await repo.monthlyKbChunks(ROOT + 5, monthStart())).toBe(0);
    });
});

describe("chặn sớm ở tầng upload", () => {
    it("ví chunk đã cạn → 402 kb_chunk_cap_reached ngay lúc upload", async (ctx) => {
        // Route trả 503 ngay dòng đầu khi thiếu pgvector, TRƯỚC chỗ kiểm trần — nên
        // không skip thì ca này "xanh" mà chưa hề chạm tới thứ nó định kiểm.
        if (!kbOn) return ctx.skip();
        const { config } = await import("../src/config.js");
        const root = ROOT + 6;
        await seedIndexed(root, config.credits.kbMaxChunksPerMonth);

        const fd = new FormData();
        fd.set("partnerId", String(root));
        fd.set("file", new Blob([Buffer.from("noi dung bat ky")], { type: "text/plain" }), "a.txt");
        const res = await fetch(`${base}/api/kb/documents`, { method: "POST", headers: KEY(), body: fd });

        // 402 để BE/FE phân biệt "hết hạn mức" với lỗi file (400) hay thiếu pgvector (503).
        expect(res.status).toBe(402);
        const j = (await res.json()) as { error: string; used: number; cap: number };
        expect(j.error).toBe("kb_chunk_cap_reached");
        expect(j.used).toBeGreaterThanOrEqual(j.cap);
    });

    it("còn hạn mức → KHÔNG chặn ở tầng upload", async (ctx) => {
        if (!kbOn) return ctx.skip();
        const root = ROOT + 7;
        await seedIndexed(root, 10);

        const fd = new FormData();
        fd.set("partnerId", String(root));
        fd.set("file", new Blob([Buffer.from("noi dung bat ky")], { type: "text/plain" }), "b.txt");
        const res = await fetch(`${base}/api/kb/documents`, { method: "POST", headers: KEY(), body: fd });
        expect(res.status).not.toBe(402);
    });

    it("global KB (partnerId 0) miễn trần — nội dung của chính ta", async (ctx) => {
        if (!kbOn) return ctx.skip();
        const { config } = await import("../src/config.js");
        await seedIndexed(0, config.credits.kbMaxChunksPerMonth * 2);

        const fd = new FormData();
        fd.set("partnerId", "0");
        fd.set("file", new Blob([Buffer.from("chinh sach chuoi")], { type: "text/plain" }), "g.txt");
        const res = await fetch(`${base}/api/kb/documents`, { method: "POST", headers: KEY(), body: fd });
        expect(res.status).not.toBe(402);
    });
});

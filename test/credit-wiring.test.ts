import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { startFakeBe } from "./fake-be.js";

/**
 * Mắt xích cuối: một lượt chat THẬT qua WS có sinh dòng sổ credit không.
 *
 * WHY phải có test này dù đã có credits.test.ts (luật) + credit-ledger.test.ts (DB):
 * `recordCreditEvent` được gọi bên trong `try/catch` của consultant ("persist turn
 * failed"). Sai tên cột, quên migrate, hay đặt lời gọi vào nhánh không bao giờ chạy đều
 * bị NUỐT IM LẶNG — chat vẫn trả lời bình thường, chỉ là không ai bị tính tiền. Hai test
 * kia đều xanh trong khi mắt xích này đứt vẫn là chuyện hoàn toàn có thể.
 */

type Frame = { id?: string; type: string; data?: Record<string, unknown> };

let be: Awaited<ReturnType<typeof startFakeBe>>;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let wsUrl = "";

const PARTNER = 12; // fake-be: profile không có rootTenantId → rootId = partnerId.
const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    wsUrl = `ws://127.0.0.1:${port}/api/chat/ws`;
});

afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

function connect(): Promise<{ ws: WebSocket; next: (pred: (f: Frame) => boolean, ms?: number) => Promise<Frame> }> {
    return new Promise((resolve, reject) => {
        const ws = new WebSocket(wsUrl);
        const frames: Frame[] = [];
        const waiters: { pred: (f: Frame) => boolean; res: (f: Frame) => void }[] = [];
        ws.on("message", (raw) => {
            const f = JSON.parse(raw.toString()) as Frame;
            frames.push(f);
            for (let i = waiters.length - 1; i >= 0; i--) {
                if (waiters[i]!.pred(f)) waiters.splice(i, 1)[0]!.res(f);
            }
        });
        ws.on("error", reject);
        const next = (pred: (f: Frame) => boolean, ms = 8000) =>
            new Promise<Frame>((res, rej) => {
                const hit = frames.find(pred);
                if (hit) return res(hit);
                const t = setTimeout(() => rej(new Error("timeout waiting frame")), ms);
                waiters.push({ pred, res: (f) => { clearTimeout(t); res(f); } });
            });
        ws.once("open", () => resolve({ ws, next }));
    });
}

const gen = (id: string, message: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
        id,
        type: "request",
        event: "chat.generate",
        data: { partner_id: PARTNER, customer_id: 987654321, chat_id: "moov-12-credit", language: "vi", message, ...extra },
    });

describe("lượt chat live → sổ credit", () => {
    it("ghi đúng 1 dòng purpose='chat' cho lượt live, kèm shape để truy lại", async () => {
        const repo = await import("../src/repo/chats.js");
        const before = await repo.monthlyCredits(PARTNER, monthStart());

        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("credit-1", "Bé 5 tuổi học lớp nào?"));
        await c.next((f) => f.type === "done" && f.id === "credit-1");
        c.ws.close();

        const after = await repo.monthlyCredits(PARTNER, monthStart());
        // Không khoá cứng con số: mock LLM có thể có/không cache, có/không tool. Chỉ cần
        // CÓ tính tiền, và nằm trong trần reserve — đó là thứ đứt thì không ai biết.
        const charged = after - before;
        expect(charged).toBeGreaterThan(0);
        expect(charged).toBeLessThanOrEqual(4);

        const { db } = await import("../src/db/client.js");
        const { aiCreditEvents } = await import("../src/db/schema.js");
        const { desc, eq } = await import("drizzle-orm");
        const rows = await db
            .select()
            .from(aiCreditEvents)
            .where(eq(aiCreditEvents.rootId, PARTNER))
            .orderBy(desc(aiCreditEvents.id))
            .limit(1);

        expect(rows).toHaveLength(1);
        const r = rows[0]!;
        expect(r.purpose).toBe("chat");
        expect(r.partnerId).toBe(PARTNER); // node widget, để điều tra theo chi nhánh
        expect(r.chatId).toBe("moov-12-credit");
        expect(r.credits).toBe(charged);
        // shape phải đủ để truy lại vì sao tính bấy nhiêu credit.
        expect(r.shape).toMatchObject({
            cacheHit: expect.any(Boolean),
            rag: expect.any(Boolean),
            toolRounds: expect.any(Number),
        });
        // day phải là ngày, không phải timestamp — khớp usage_daily.day.
        expect(String(r.day)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    it("sandbox KHÔNG bị tính credit (chat thử phải miễn phí)", async () => {
        const repo = await import("../src/repo/chats.js");

        const addr = app.server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;
        const r = await fetch(`http://127.0.0.1:${port}/api/sandbox/token`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-AI-Service-Key": process.env.AI_SERVICE_KEY! },
            body: JSON.stringify({ partnerId: PARTNER }),
        });
        const { token } = (await r.json()) as { token: string };

        const before = await repo.monthlyCredits(PARTNER, monthStart());
        const c = await connect();
        await c.next((f) => f.type === "ack");
        c.ws.send(gen("credit-sbx", "thử nghiệm", { chat_id: "sbx-12-credit", mode: "sandbox", sandbox_token: token }));
        await c.next((f) => f.type === "done" && f.id === "credit-sbx");
        c.ws.close();

        expect(await repo.monthlyCredits(PARTNER, monthStart())).toBe(before);
    });
});

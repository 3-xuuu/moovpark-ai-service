import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeBe } from "./fake-be.js";

/**
 * GET /api/credits/:rootId — phần TIÊU THỤ của ví.
 *
 * Endpoint này cố ý KHÔNG trả `remaining`: hạn mức được cấp nằm ở BE
 * (plan_limits + ai_addon_subscriptions). Tự tính remaining từ dữ liệu mình không sở
 * hữu là dựng nguồn sự thật thứ hai — thứ sẽ lệch với hoá đơn mà không ai biết lệch
 * từ lúc nào.
 */

let be: Awaited<ReturnType<typeof startFakeBe>>;
let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let base = "";

const ROOT = 51_200;
const today = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;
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
});

afterAll(async () => {
    await app?.close();
    await be?.close();
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

type Balance = {
    rootId: number;
    monthStart: string;
    spent: number;
    held: number;
    used: number;
    kbChunksUsed: number;
    byPurpose: { purpose: string; credits: number; costUsd: number }[];
    byPartner: { partnerId: number; credits: number }[];
};

const get = async (rootId: number) => {
    const r = await fetch(`${base}/api/credits/${rootId}?monthStart=${monthStart()}`, { headers: KEY() });
    return { status: r.status, body: (await r.json()) as Balance };
};

const spend = async (rootId: number, partnerId: number, purpose: "chat" | "report_draft" | "growth_profile" | "kb_index", credits: number, shape?: Record<string, unknown>) => {
    const repo = await import("../src/repo/chats.js");
    await repo.recordCreditEvent({ rootId, partnerId, purpose, credits, costUsd: 0.0001, day: today(), shape: shape ?? null });
};

describe("GET /api/credits/:rootId", () => {
    it("gate service-key — không có key thì không đọc được số dư của tenant", async () => {
        const r = await fetch(`${base}/api/credits/${ROOT}?monthStart=${monthStart()}`);
        expect(r.status).toBe(401);
    });

    it("root chưa tiêu gì → tất cả 0, không phải 404", async () => {
        const { status, body } = await get(ROOT + 1);
        // 404 sẽ buộc FE phải xử lý riêng ca "chưa dùng bao giờ" — vô nghĩa vì ví
        // luôn tồn tại, chỉ là chưa tiêu.
        expect(status).toBe(200);
        expect(body.spent).toBe(0);
        expect(body.held).toBe(0);
        expect(body.used).toBe(0);
    });

    it("used = đã tiêu + đang GIỮ, không chỉ đã tiêu", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 2;
        await spend(root, root, "chat", 3);
        const r = await repo.reserveCredits({
            rootId: root, partnerId: root, purpose: "chat", credits: 4,
            day: today(), monthStart: monthStart(), limit: 1000, ttlMs: 60_000,
        });
        expect(r.ok).toBe(true);

        const { body } = await get(root);
        expect(body.spent).toBe(3);
        expect(body.held).toBe(4);
        // Bỏ `held` ra khỏi `used` = khách thấy số dư cao hơn thực tế rồi bấm và bị chặn.
        expect(body.used).toBe(7);
    });

    it("phân rã theo mục đích — trả lời được 'cái gì đang ăn hết credit'", async () => {
        const root = ROOT + 3;
        await spend(root, root, "chat", 5);
        await spend(root, root, "report_draft", 8);
        await spend(root, root, "kb_index", 2, { embedded: 100 });

        const { body } = await get(root);
        const m = Object.fromEntries(body.byPurpose.map((p) => [p.purpose, p.credits]));
        expect(m.chat).toBe(5);
        expect(m.report_draft).toBe(8);
        expect(m.kb_index).toBe(2);
    });

    it("phân rã theo chi nhánh — câu hỏi đầu tiên của chuỗi nhiều cơ sở", async () => {
        const root = ROOT + 4;
        await spend(root, root, "chat", 1);
        await spend(root, root + 900, "chat", 9);

        const { body } = await get(root);
        // Sắp xếp giảm dần → chi nhánh đốt nhiều nhất đứng đầu, không phải root.
        expect(body.byPartner[0]!.partnerId).toBe(root + 900);
        expect(body.byPartner[0]!.credits).toBe(9);
    });

    it("KHÔNG trả remaining/granted — hạn mức là của BE, không phải của ai-service", async () => {
        const { body } = await get(ROOT + 5);
        expect(body).not.toHaveProperty("remaining");
        expect(body).not.toHaveProperty("granted");
        expect(body).not.toHaveProperty("limit");
    });

    it("chunk KB trong tháng đi kèm — FE hiện được cả hai trần trên một màn", async () => {
        const root = ROOT + 6;
        await spend(root, root, "kb_index", 4, { embedded: 175 });
        const { body } = await get(root);
        expect(body.kbChunksUsed).toBe(175);
    });

    it("root khác không nhìn thấy số của nhau", async () => {
        const root = ROOT + 7;
        await spend(root, root, "chat", 6);
        const { body } = await get(root + 1);
        expect(body.used).toBe(0);
    });

    it("rootId không phải số → 400, không phải 500", async () => {
        const r = await fetch(`${base}/api/credits/abc?monthStart=${monthStart()}`, { headers: KEY() });
        expect(r.status).toBe(400);
    });

    it("bắt buộc BE truyền tháng theo múi giờ tenant", async () => {
        const r = await fetch(`${base}/api/credits/${ROOT}`, { headers: KEY() });
        expect(r.status).toBe(400);
    });
});

describe("GET /api/credits/:rootId/ledger", () => {
    it("paginates newest-first and does not expose internal cost or shape", async () => {
        const root = ROOT + 700;
        await spend(root, root, "chat", 1, { secretDiagnostic: true });
        await spend(root, root + 1, "report_draft", 4);
        await spend(root, root + 2, "kb_index", -2);

        const first = await fetch(`${base}/api/credits/${root}/ledger?limit=2`, { headers: KEY() });
        expect(first.status).toBe(200);
        const page1 = await first.json() as { items: Record<string, unknown>[]; nextCursor: string | null };
        expect(page1.items).toHaveLength(2);
        expect(page1.nextCursor).not.toBeNull();
        expect(page1.items[0]!.id as number).toBeGreaterThan(page1.items[1]!.id as number);
        expect(page1.items[0]).not.toHaveProperty("costUsd");
        expect(page1.items[0]).not.toHaveProperty("shape");

        const second = await fetch(`${base}/api/credits/${root}/ledger?limit=2&cursor=${page1.nextCursor}`, { headers: KEY() });
        const page2 = await second.json() as { items: Record<string, unknown>[]; nextCursor: string | null };
        expect(page2.items).toHaveLength(1);
        expect(page2.nextCursor).toBeNull();
    });
});

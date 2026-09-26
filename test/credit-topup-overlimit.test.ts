import { afterAll, describe, expect, it, vi } from "vitest";

/**
 * Gate THẬT + Postgres thật, chỉ giả ví top-up phía BE (review 2026-09-25 P0-7).
 *
 * Tenant đã tiêu vượt trần gói (grace chat 10%, hoặc index KB — recordSpend không qua gate) rồi
 * mua top-up. Trước fix: deficit 104 cho 1 lượt 4 credit → vi phạm CHECK topup_credits <= credits
 * (0008) → lượt bị chặn dù có top-up, và 104 credit top-up bị giữ treo bên BE.
 */
const wallet = vi.hoisted(() => ({
    reserveTopUp: vi.fn(async (_root: number, _ref: string, credits: number) => ({ allowed: true, reserved: credits, available: 5000, status: "ACTIVE" })),
    settleTopUp: vi.fn(async () => ({ allowed: true, reserved: 0, available: 0, status: "ACTIVE" })),
    releaseTopUp: vi.fn(async () => ({ allowed: true, reserved: 0, available: 0, status: "ACTIVE" })),
}));
vi.mock("../src/context/be-client.js", async (orig) => {
    const real = (await orig()) as { beClient: Record<string, unknown> };
    return { ...real, beClient: { ...real.beClient, ...wallet } };
});

const { reserveSpend, settleSpend } = await import("../src/billing/gate.js");
const repo = await import("../src/repo/chats.js");

afterAll(async () => {
    const { sql } = await import("../src/db/client.js");
    await sql.end();
});

describe("top-up khi gói đã vượt trần (DB thật)", () => {
    it("lượt được phép, trả toàn bộ bằng top-up, sổ gói không tăng thêm", async () => {
        const root = 990_701;
        const profile = { aiMonthlyCredits: 1000, aiCreditPeriodStart: "2026-09-01" };
        await repo.recordCreditEvent({ rootId: root, partnerId: root, purpose: "kb_index", credits: 1100, costUsd: 0, day: "2026-09-20" });

        const out = await reserveSpend({ rootId: root, partnerId: root, purpose: "chat", today: "2026-09-25", profile });
        expect(out.allowed).toBe(true);
        expect(wallet.reserveTopUp).toHaveBeenLastCalledWith(root, expect.any(String), 4, 300);
        expect(wallet.releaseTopUp).not.toHaveBeenCalled();

        await settleSpend(out.handle, { rootId: root, partnerId: root, chatId: null, purpose: "chat", credits: 1, costUsd: 0, day: "2026-09-25" });
        expect(wallet.settleTopUp).toHaveBeenLastCalledWith(expect.any(String), 1);
        // Phần GÓI vẫn 1.100 (lượt này đi hết vào top-up), không còn gì bị giữ.
        expect(await repo.monthlyCredits(root, "2026-09-01")).toBe(1100);
        expect(await repo.heldCredits(root, "2026-09-01")).toBe(0);
    });

    it("reserveCredits: lượt toàn top-up được qua dù gói đã vượt; lượt còn phần gói thì vẫn bị chặn", async () => {
        const root = 990_702;
        await repo.recordCreditEvent({ rootId: root, partnerId: root, purpose: "chat", credits: 1100, costUsd: 0, day: "2026-09-20" });
        const base = { rootId: root, partnerId: root, purpose: "chat", credits: 4, day: "2026-09-25", monthStart: "2026-09-01", limit: 1000, ttlMs: 60_000 };
        expect((await repo.reserveCredits({ ...base, topupCredits: 4 })).ok).toBe(true);
        expect((await repo.reserveCredits({ ...base, topupCredits: 3 })).ok).toBe(false);
        expect((await repo.reserveCredits(base)).ok).toBe(false);
    });
});

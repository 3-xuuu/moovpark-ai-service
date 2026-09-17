import { beforeEach, describe, expect, it, vi } from "vitest";

const reserveCredits = vi.fn();
const commitReservation = vi.fn();
const releaseReservation = vi.fn();
const reserveTopUp = vi.fn();
const settleTopUp = vi.fn();
const releaseTopUp = vi.fn();

vi.mock("../src/repo/chats.js", () => ({
    reserveCredits, commitReservation, releaseReservation,
    monthlyCredits: vi.fn(), monthlyTurns: vi.fn(), recordCreditEvent: vi.fn(),
}));
vi.mock("../src/context/be-client.js", () => ({
    beClient: { reserveTopUp, settleTopUp, releaseTopUp, profile: vi.fn() },
}));

const { reserveSpend, settleSpend, abandonSpend } = await import("../src/billing/gate.js");

describe("top-up credit gate", () => {
    beforeEach(() => vi.clearAllMocks());

    it("reserves only the deficit after subscription credits", async () => {
        reserveCredits
            .mockResolvedValueOnce({ ok: false, used: 998 })
            .mockResolvedValueOnce({ ok: true, reservationId: 44 });
        reserveTopUp.mockResolvedValue({ allowed: true, reserved: 2, available: 998, status: "ACTIVE" });

        const out = await reserveSpend({
            rootId: 7, partnerId: 8, purpose: "chat", today: "2026-09-17", ceiling: 4,
            profile: { aiMonthlyCredits: 1000, aiCreditPeriodStart: "2026-09-01" },
        });

        expect(out.allowed).toBe(true);
        expect(reserveTopUp).toHaveBeenCalledWith(7, expect.any(String), 2, 300);
        expect(reserveCredits).toHaveBeenLastCalledWith(expect.objectContaining({ topupCredits: 2 }));
    });

    it("uses chat grace only after top-up cannot cover the deficit", async () => {
        reserveCredits
            .mockResolvedValueOnce({ ok: false, used: 1_000 })
            .mockResolvedValueOnce({ ok: true, reservationId: 45 });
        reserveTopUp.mockResolvedValue({ allowed: false, reserved: 0, available: 0, status: "INSUFFICIENT" });

        const out = await reserveSpend({
            rootId: 7, partnerId: 8, purpose: "chat", today: "2026-09-17", ceiling: 4,
            profile: { aiMonthlyCredits: 1_000, aiCreditPeriodStart: "2026-09-01" },
        });

        expect(out.allowed).toBe(true);
        expect(reserveTopUp).toHaveBeenCalledWith(7, expect.any(String), 4, 300);
        expect(reserveCredits).toHaveBeenLastCalledWith(expect.objectContaining({ limit: 1_100 }));
    });

    it("settles only actual top-up usage and releases on abandon", async () => {
        const handle = { reservationId: 44, topupReference: "ai-7-x", topupReserved: 3, subscriptionReserved: 1 };
        settleTopUp.mockResolvedValue({ allowed: true });
        await settleSpend(handle, {
            rootId: 7, partnerId: 8, purpose: "chat", credits: 2,
            costUsd: 0.001, day: "2026-09-17",
        });
        expect(settleTopUp).toHaveBeenCalledWith("ai-7-x", 1);
        expect(commitReservation).toHaveBeenCalledWith(44, expect.objectContaining({ topupCredits: 1 }));

        await abandonSpend(handle);
        expect(releaseTopUp).toHaveBeenCalledWith("ai-7-x");
        expect(releaseReservation).toHaveBeenCalledWith(44);
    });

    it("answered:false settles top-up usage as zero", async () => {
        const handle = { reservationId: 45, topupReference: "ai-7-y", topupReserved: 3, subscriptionReserved: 1 };
        settleTopUp.mockResolvedValue({ allowed: true });
        await settleSpend(handle, {
            rootId: 7, partnerId: 8, purpose: "chat", credits: 4,
            costUsd: 0.001, day: "2026-09-17", refundReason: "answered_false",
        });
        expect(settleTopUp).toHaveBeenCalledWith("ai-7-y", 0);
    });
});

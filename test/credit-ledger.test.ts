import { describe, expect, it } from "vitest";

/**
 * Sổ credit ở tầng DB — migration 0005 + mapping cột.
 *
 * WHY cần test riêng ngoài credits.test.ts: `recordCreditEvent` được gọi bên trong
 * `try/catch` của consultant ("persist turn failed"), nên sai tên cột / migration chưa
 * chạy sẽ bị NUỐT IM LẶNG — chat vẫn trả lời bình thường, chỉ là không ai bị tính tiền.
 * Đó đúng là loại lỗi không bao giờ ai phát hiện cho tới lúc đối soát doanh thu.
 */
describe("ai_credit_events — ghi/đọc thật trên DB", () => {
    const ROOT = 990_001;
    const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;
    const today = () => new Date().toISOString().slice(0, 10);

    it("ghi 1 dòng rồi cộng được vào tổng tháng theo root", async () => {
        const repo = await import("../src/repo/chats.js");

        const before = await repo.monthlyCredits(ROOT, monthStart());
        await repo.recordCreditEvent({
            rootId: ROOT,
            partnerId: ROOT,
            purpose: "chat",
            credits: 3,
            costUsd: 0.000123,
            day: today(),
            shape: { cacheHit: false, rag: true, toolRounds: 1 },
        });
        expect(await repo.monthlyCredits(ROOT, monthStart())).toBe(before + 3);
    });

    it("chatId null được chấp nhận (kb_index / report_draft không gắn hội thoại)", async () => {
        const repo = await import("../src/repo/chats.js");

        const before = await repo.monthlyCredits(ROOT, monthStart());
        await repo.recordCreditEvent({
            rootId: ROOT,
            partnerId: ROOT,
            chatId: null,
            purpose: "kb_index",
            credits: 17,
            costUsd: 0.007,
            day: today(),
            shape: { chunkCount: 807 },
        });
        expect(await repo.monthlyCredits(ROOT, monthStart())).toBe(before + 17);
    });

    it("cộng dồn theo ROOT, không theo partner — ví là 1 ví chung", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 1;

        // 2 chi nhánh khác nhau dưới cùng 1 root.
        await repo.recordCreditEvent({ rootId: root, partnerId: root, purpose: "chat", credits: 1, costUsd: 0, day: today() });
        await repo.recordCreditEvent({ rootId: root, partnerId: root + 500, purpose: "chat", credits: 2, costUsd: 0, day: today() });

        expect(await repo.monthlyCredits(root, monthStart())).toBe(3);
    });

    it("root khác không nhìn thấy credit của nhau", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 2;

        await repo.recordCreditEvent({ rootId: root, partnerId: root, purpose: "chat", credits: 5, costUsd: 0, day: today() });
        expect(await repo.monthlyCredits(root + 9999, monthStart())).toBe(0);
    });

    it("refund là dòng credit ÂM, không phải xoá dòng cũ", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 3;

        await repo.recordCreditEvent({ rootId: root, partnerId: root, purpose: "chat", credits: 4, costUsd: 0.0002, day: today() });
        // AI trả lời sai (answered:false) → hoàn lại, nhưng giữ cả 2 dòng để còn dấu vết tranh chấp.
        await repo.recordCreditEvent({ rootId: root, partnerId: root, purpose: "chat", credits: -4, costUsd: 0, day: today() });

        expect(await repo.monthlyCredits(root, monthStart())).toBe(0);
    });
});

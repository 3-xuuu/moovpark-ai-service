import { describe, expect, it } from "vitest";

/**
 * reserve → commit atomic (AI_ADDON_PRICING_PLAN §3.3).
 *
 * Đây là thứ duy nhất chặn việc bán thật. Gate cũ đọc SUM(credits) rồi mới cho chạy,
 * nên N lượt song song cùng đọc thấy "còn đủ" và cùng chạy — phục vụ vượt phần khách
 * đã mua. Ca quan trọng nhất ở file này là ca CHẠY SONG SONG; các ca còn lại chỉ có
 * nghĩa khi ca đó đúng.
 */

const ROOT = 880_100;
const today = () => new Date().toISOString().slice(0, 10);
const monthStart = () => `${new Date().toISOString().slice(0, 7)}-01`;

const reserve = async (rootId: number, credits: number, limit: number, ttlMs = 60_000) => {
    const repo = await import("../src/repo/chats.js");
    return repo.reserveCredits({
        rootId, partnerId: rootId, purpose: "chat", credits,
        day: today(), monthStart: monthStart(), limit, ttlMs,
    });
};

describe("reserveCredits — atomic theo root", () => {
    /**
     * CHÚ Ý — ca này BẤP BÊNH, đừng tin nó một mình.
     *
     * Thử gỡ `pg_advisory_xact_lock` khỏi reserveCredits: có lần ca này bắt được
     * (3 lượt qua thay vì 2), có lần vẫn xanh. Cửa sổ race chỉ là 2 SELECT + 1
     * INSERT nên `Promise.all` chạm được hay không phụ thuộc tải máy và state DB.
     *
     * Giữ lại vì khi nó đỏ thì đỏ đúng chỗ, nhưng phần CHỨNG MINH khoá có tác dụng
     * nằm ở describe "khoá advisory" bên dưới — ca đó xác định, không phụ thuộc may rủi.
     */
    it("N lượt song song: tổng giữ không vượt trần", async () => {
        const root = ROOT + 1;
        // Trần 10, mỗi lượt giữ 4 → tối đa 2 lượt được qua, lượt thứ 3 phải bị chặn.
        const results = await Promise.all([
            reserve(root, 4, 10),
            reserve(root, 4, 10),
            reserve(root, 4, 10),
            reserve(root, 4, 10),
            reserve(root, 4, 10),
        ]);
        const ok = results.filter((r) => r.ok);
        expect(ok).toHaveLength(2);

        // Với check-then-act cũ, cả 5 đều đọc used=0 và cùng qua → 20 > 10.
        const repo = await import("../src/repo/chats.js");
        const held = await repo.heldCredits(root, monthStart());
        expect(held).toBe(8);
        expect(held).toBeLessThanOrEqual(10);
    });

    it("root khác nhau KHÔNG chặn nhau (khoá theo root, không khoá bảng)", async () => {
        const a = ROOT + 2;
        const b = ROOT + 3;
        const [ra, rb] = await Promise.all([reserve(a, 4, 4), reserve(b, 4, 4)]);
        expect(ra.ok).toBe(true);
        expect(rb.ok).toBe(true);
    });

    it("trần -1 (không giới hạn) vẫn giữ chỗ nhưng không bao giờ chặn", async () => {
        const root = ROOT + 4;
        const rs = await Promise.all(Array.from({ length: 6 }, () => reserve(root, 4, -1)));
        expect(rs.every((r) => r.ok)).toBe(true);
    });

    it("phần ĐÃ TIÊU cũng tính vào trần, không chỉ phần đang giữ", async () => {
        const root = ROOT + 5;
        const repo = await import("../src/repo/chats.js");
        await repo.recordCreditEvent({
            rootId: root, partnerId: root, purpose: "chat",
            credits: 8, costUsd: 0, day: today(),
        });
        // Trần 10, đã tiêu 8 → chỉ còn 2, không giữ nổi 4.
        expect((await reserve(root, 4, 10)).ok).toBe(false);
        expect((await reserve(root, 2, 10)).ok).toBe(true);
    });
});

describe("hết hạn — lượt chết không khoá ví tới hết tháng", () => {
    it("reservation quá hạn NGỪNG chiếm chỗ ngay, không chờ job dọn", async () => {
        const root = ROOT + 6;
        // TTL âm = đã hết hạn ngay khi ghi.
        const dead = await reserve(root, 4, 4, -1000);
        expect(dead.ok).toBe(true);

        const repo = await import("../src/repo/chats.js");
        expect(await repo.heldCredits(root, monthStart())).toBe(0);
        // Chỗ đã được nhả → lượt mới vào được, dù row cũ vẫn nằm trong bảng.
        expect((await reserve(root, 4, 4)).ok).toBe(true);
    });

    it("purge chỉ dọn rác, không đổi kết quả tính số dư", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 7;
        await reserve(root, 4, 100, -1000);
        const beforeHeld = await repo.heldCredits(root, monthStart());
        await repo.purgeExpiredReservations();
        expect(await repo.heldCredits(root, monthStart())).toBe(beforeHeld);
    });
});

describe("commit / release", () => {
    it("commit nhả chỗ và ghi số THẬT, không phải số đã giữ", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 8;

        const r = await reserve(root, 4, 100);
        expect(r.ok).toBe(true);
        if (!r.ok) return;

        // Giữ 4 (trần), lượt thật chỉ tốn 1 → phần thừa phải được hoàn.
        await repo.commitReservation(r.reservationId, {
            rootId: root, partnerId: root, purpose: "chat",
            credits: 1, costUsd: 0.0001, day: today(),
        });

        expect(await repo.heldCredits(root, monthStart())).toBe(0);
        expect(await repo.monthlyCredits(root, monthStart())).toBe(1);
    });

    it("release nhả chỗ và KHÔNG ghi sổ (lượt hỏng không bị tính tiền)", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 9;

        const r = await reserve(root, 4, 100);
        if (!r.ok) return;
        await repo.releaseReservation(r.reservationId);

        expect(await repo.heldCredits(root, monthStart())).toBe(0);
        expect(await repo.monthlyCredits(root, monthStart())).toBe(0);
    });

    it("commit với 0 credit chỉ nhả chỗ, không ghi dòng rỗng vào sổ", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 10;
        const r = await reserve(root, 4, 100);
        if (!r.ok) return;
        await repo.commitReservation(r.reservationId, {
            rootId: root, partnerId: root, purpose: "chat",
            credits: 0, costUsd: 0, day: today(),
        });
        expect(await repo.monthlyCredits(root, monthStart())).toBe(0);
    });

    it("answered:false ghi charge và refund nguyên tử, tổng credit ròng bằng 0", async () => {
        const repo = await import("../src/repo/chats.js");
        const root = ROOT + 11;
        const r = await reserve(root, 4, 100);
        if (!r.ok) return;

        await repo.commitReservation(r.reservationId, {
            rootId: root, partnerId: root, purpose: "chat",
            credits: 3, costUsd: 0.0003, day: today(),
            refundReason: "answered_false",
        });

        expect(await repo.heldCredits(root, monthStart())).toBe(0);
        expect(await repo.monthlyCredits(root, monthStart())).toBe(0);
    });
});

describe("khoá advisory — chứng minh reserve THỰC SỰ xếp hàng theo root", () => {
    it("reserve phải CHỜ khi khoá của root đó đang bị giữ", async () => {
        const { sql } = await import("../src/db/client.js");
        const { CREDIT_LOCK_NS } = await import("../src/repo/chats.js");
        const root = ROOT + 20;

        // Giữ khoá của root này trên một connection riêng, chưa commit.
        //
        // PHẢI đợi holder chiếm được khoá rồi mới đo: `sql.begin()` trả promise NGAY,
        // BEGIN + lock chạy bất đồng bộ sau đó. Bản đầu của ca này không đợi nên
        // reserve chạy xong trước khi khoá kịp được giữ → đo ra 6ms và ĐỎ oan, làm
        // tôi tưởng khoá hỏng.
        let acquired!: () => void;
        const gotLock = new Promise<void>((res) => { acquired = res; });
        const holder = sql.begin(async (tx) => {
            await tx`SELECT pg_advisory_xact_lock(${CREDIT_LOCK_NS}, ${root})`;
            acquired();
            await new Promise((r) => setTimeout(r, 600));
            return "released";
        });
        await gotLock;

        const t0 = Date.now();
        const r = await reserve(root, 4, 100);
        const waited = Date.now() - t0;
        await holder;

        expect(r.ok).toBe(true);
        // Gỡ pg_advisory_xact_lock khỏi reserveCredits thì waited ~0 và ca này ĐỎ.
        // Đây mới là chỗ bắt được việc ai đó bỏ khoá đi.
        expect(waited).toBeGreaterThan(400);
    });

    it("khoá của root KHÁC không làm reserve phải chờ", async () => {
        const { sql } = await import("../src/db/client.js");
        const { CREDIT_LOCK_NS } = await import("../src/repo/chats.js");
        const locked = ROOT + 21;
        const other = ROOT + 22;

        let acquired!: () => void;
        const gotLock = new Promise<void>((res) => { acquired = res; });
        const holder = sql.begin(async (tx) => {
            await tx`SELECT pg_advisory_xact_lock(${CREDIT_LOCK_NS}, ${locked})`;
            acquired();
            await new Promise((r) => setTimeout(r, 600));
        });
        await gotLock;

        const t0 = Date.now();
        await reserve(other, 4, 100);
        const waited = Date.now() - t0;
        await holder;

        // Khoá theo root chứ không khoá bảng — tenant khác không phải xếp hàng.
        expect(waited).toBeLessThan(400);
    });
});

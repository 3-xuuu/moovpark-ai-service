import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeBe, type FakeBe } from "./fake-be.js";

let be: FakeBe;
let mod: typeof import("../src/context/be-client.js");

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    mod = await import("../src/context/be-client.js");
});
afterAll(async () => {
    await be?.close();
});

describe("be-client cache (review AI 2026-09-25 P2-8)", () => {
    it("entry hết hạn bị xoá khỏi RAM, không chỉ bị bỏ qua", async () => {
        const base = mod.sweepBeCache();
        // Khoá lịch theo khoảng ngày do model chọn: mỗi khoảng là 1 entry mới.
        for (let d = 1; d <= 9; d++) await mod.beClient.schedule(12, "vi", `2026-10-0${d}`, `2026-10-1${d}`);
        await mod.beClient.profile(12, "vi");
        expect(mod.sweepBeCache()).toBeGreaterThanOrEqual(base + 9);

        // Sau 3 phút: lịch (TTL 2 phút) hết hạn → bị xoá.
        const after = mod.sweepBeCache(Date.now() + 3 * 60_000);
        expect(after).toBeLessThan(base + 9);
        const callsBefore = be.calls.length;
        await mod.beClient.schedule(12, "vi", "2026-10-01", "2026-10-11");
        expect(be.calls.length).toBe(callsBefore + 1); // entry đã thật sự bị xoá → gọi lại BE
    });
});

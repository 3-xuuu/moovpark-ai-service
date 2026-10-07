import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startFakeBe, type FakeBe } from "./fake-be.js";

let be: FakeBe;
let buildTenantBlock: typeof import("../src/context/tenant-block.js").buildTenantBlock;

beforeAll(async () => {
    be = await startFakeBe();
    process.env.BE_BASE_URL = be.url;
    ({ buildTenantBlock } = await import("../src/context/tenant-block.js"));
});
afterAll(async () => {
    await be?.close();
});

describe("tenant block — reviews (review AI 2026-09-25 P2-4)", () => {
    it("có review → in điểm trung bình kèm testimonial", async () => {
        const tb = await buildTenantBlock(12, "vi");
        expect(tb.text).toContain("average: 4.8/5 from 12 reviews");
        expect(tb.text).toContain("Con rất thích");
    });

    it("chỉ có testimonial (0 review) → không in 'average: 0.0/5'", async () => {
        const tb = await buildTenantBlock(13, "vi");
        expect(tb.text).not.toMatch(/average:|0\.0\/5|from 0 reviews/);
        expect(tb.text).toContain("Con rất thích");
    });
});

describe("tenant block — học phí chưa công khai (chốt 2026-10-01)", () => {
    it("khách chưa đăng nhập: bỏ gói chưa bật 'Hiện trên website', lớp rơi vào nhóm nhân viên báo giá", async () => {
        const tb = await buildTenantBlock(14, "vi", { publicOnly: true });
        expect(tb.text).not.toContain("Gói 12 buổi");
        expect(tb.text).toContain("no tuition configured for: Kids A");
    });

    it("phụ huynh đã đăng nhập: vẫn thấy đủ học phí", async () => {
        const tb = await buildTenantBlock(14, "vi", { publicOnly: false });
        expect(tb.text).toContain("Gói 12 buổi");
    });

    it("tổ hợp / BE cũ (publicListed true hoặc thiếu): khách vẫn thấy giá", async () => {
        const tb = await buildTenantBlock(12, "vi", { publicOnly: true });
        expect(tb.text).toContain("Gói 12 buổi");
    });
});

describe("tenant block — course age metadata (AI Insights §3)", () => {
    it("prints only the ages the center entered", async () => {
        const { ageRange } = await import("../src/context/tenant-block.js");
        expect(ageRange({ minAge: 6, maxAge: 9 })).toBe(", ages 6-9");
        expect(ageRange({ minAge: 10 })).toBe(", ages 10+");
        expect(ageRange({ maxAge: 5 })).toBe(", ages up to 5");
        expect(ageRange({})).toBe("");
        expect(ageRange({ minAge: null, maxAge: null })).toBe("");
    });
});

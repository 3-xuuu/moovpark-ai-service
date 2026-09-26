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

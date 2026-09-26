import { describe, expect, it } from "vitest";
import { isNumericDate, maskCell } from "../src/migration/map-columns.js";

describe("maskCell (review AI 2026-09-25 P2-2)", () => {
    it("ngày dạng số giữ nguyên để model nhận ra cột ngày", () => {
        for (const d of ["2026-09-25", "2019.1.5", "25-09-2026", "25.09.2026", "09-25-2026"]) {
            expect(isNumericDate(d), d).toBe(true);
            expect(maskCell(d), d).toBe(d);
        }
    });

    it("SĐT vẫn bị che, kể cả dạng chấm/gạch dễ nhầm với ngày", () => {
        expect(maskCell("0912345678")).toBe("091xxxxxxx");
        expect(maskCell("0912.345.678")).toBe("091xxxxxxx");
        expect(maskCell("84.912.345.678")).toBe("849xxxxxxxx");
        expect(maskCell("+84 912-345-678")).toBe("849xxxxxxxx");
        expect(isNumericDate("2026-13-40")).toBe(false);
        expect(maskCell("2026-13-40")).toBe("202xxxxx");
        expect(maskCell("me@school.edu")).toBe("user@school.edu");
    });
});

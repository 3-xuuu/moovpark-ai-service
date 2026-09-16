import { describe, expect, it } from "vitest";
import { fmtMoney } from "../src/context/tenant-block.js";

describe("fmtMoney (tenant block giá format sẵn)", () => {
    it.each([
        [2400000, "VND", "2.400.000 VND"],
        ["2400000", "VND", "2.400.000 VND"],
        [1500000, "IDR", "1.500.000 IDR"],
        [1200, "SGD", "1,200 SGD"],
        [3500.5, "THB", "3,500.5 THB"],
        [99.9, "USD", "99.9 USD"],
        [0, "VND", "0 VND"],
        ["liên hệ", "VND", "liên hệ VND"],
        [null, "VND", ""],
        [500, null, "500"],
    ])("%s %s → %s", (price, cur, want) => {
        expect(fmtMoney(price as never, cur)).toBe(want);
    });
});

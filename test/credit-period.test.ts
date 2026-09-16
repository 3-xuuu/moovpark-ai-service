import { describe, expect, it } from "vitest";
import { creditPeriodStartOf } from "../src/billing/gate.js";

describe("creditPeriodStartOf", () => {
    it("uses the one-time trial bucket start supplied by BE", () => {
        expect(creditPeriodStartOf("2026-09-16", { aiCreditPeriodStart: "2026-06-12" }))
            .toBe("2026-06-12");
    });

    it("falls back to month start during a rolling deploy", () => {
        expect(creditPeriodStartOf("2026-09-16", {})).toBe("2026-09-01");
        expect(creditPeriodStartOf("2026-09-16", { aiCreditPeriodStart: "invalid" }))
            .toBe("2026-09-01");
    });
});

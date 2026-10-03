import { describe, expect, it } from "vitest";
import { limitWithChatGrace } from "../src/billing/gate.js";

describe("chat credit overdraft grace", () => {
    it("adds 10% to ordinary plans", () => {
        expect(limitWithChatGrace(200, "chat")).toBe(220);
        expect(limitWithChatGrace(1_000, "chat")).toBe(1_100);
    });

    it("caps grace at 500 credits", () => {
        expect(limitWithChatGrace(20_000, "chat")).toBe(20_500);
        expect(limitWithChatGrace(100_000, "chat")).toBe(100_500);
    });

    it("does not grant overdraft to report drafts or disabled plans", () => {
        expect(limitWithChatGrace(1_000, "report_draft")).toBe(1_000);
        expect(limitWithChatGrace(1_000, "growth_profile")).toBe(1_000);
        expect(limitWithChatGrace(1_000, "churn_explanation")).toBe(1_000);
        expect(limitWithChatGrace(0, "chat")).toBe(0);
        expect(limitWithChatGrace(-1, "chat")).toBe(-1);
    });
});

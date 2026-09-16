import { describe, expect, it } from "vitest";
import { overVisitorLimit } from "../src/ws/chat-ws.js";

describe("public visitor session rate limit", () => {
    it("allows 30 turns, then blocks before credit reservation", () => {
        const ip = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
        const customerId = Date.now();
        for (let i = 0; i < 30; i++) expect(overVisitorLimit(ip, customerId)).toBe(false);
        expect(overVisitorLimit(ip, customerId)).toBe(true);
    });

    it("does not share a budget between visitors behind the same IP", () => {
        const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
        const first = Date.now();
        for (let i = 0; i < 30; i++) overVisitorLimit(ip, first);
        expect(overVisitorLimit(ip, first)).toBe(true);
        expect(overVisitorLimit(ip, first + 1)).toBe(false);
    });
});

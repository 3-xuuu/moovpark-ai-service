import { describe, expect, it } from "vitest";
import { mintSandboxToken, verifySandboxToken } from "../src/http/sandbox-token.js";

describe("sandbox token", () => {
    it("đúng partner + chưa hết hạn → hợp lệ; sai partner / hết hạn / sửa chữ ký → không", () => {
        const now = 1_800_000_000;
        const { token, expiresAt } = mintSandboxToken(12, now);
        expect(expiresAt).toBe(now + 3600);
        expect(verifySandboxToken(token, 12, now + 10)).toBe(true);
        expect(verifySandboxToken(token, 13, now + 10)).toBe(false);
        expect(verifySandboxToken(token, 12, now + 3601)).toBe(false);
        expect(verifySandboxToken(token.slice(0, -2) + "zz", 12, now)).toBe(false);
        expect(verifySandboxToken("garbage", 12, now)).toBe(false);
        expect(verifySandboxToken(undefined, 12, now)).toBe(false);
    });
});

import { describe, expect, it } from "vitest";
import { maskPii, demaskPii, encryptPii, decryptPii } from "../src/chat/pii.js";

describe("maskPii", () => {
    it("VN phone variants", () => {
        for (const s of ["0912345678", "0912 345 678", "091.234.5678", "+84912345678", "84912345678"]) {
            const r = maskPii(`SĐT em là ${s} nhé`);
            expect(r.masked, s).toBe("SĐT em là <PHONE_1> nhé");
            expect(r.added.get("<PHONE_1>")).toBe(s);
        }
    });
    it("SG / TH / ID / intl", () => {
        expect(maskPii("call 91234567").masked).toBe("call <PHONE_1>");
        expect(maskPii("โทร 0812345678").masked).toBe("โทร <PHONE_1>");
        expect(maskPii("wa 081234567890").masked).toBe("wa <PHONE_1>");
        expect(maskPii("tel +6591234567").masked).toBe("tel <PHONE_1>");
    });
    it("email", () => {
        const r = maskPii("mail: An.Nguyen@gmail.com ok");
        expect(r.masked).toBe("mail: <EMAIL_1> ok");
    });
    it("does NOT mask money / year / age", () => {
        expect(maskPii("học phí 2.500.000đ").masked).toBe("học phí 2.500.000đ");
        expect(maskPii("giá 3500000 đ/tháng").masked).toBe("giá 3500000 đ/tháng");
        expect(maskPii("năm 2026 bé 5 tuổi").masked).toBe("năm 2026 bé 5 tuổi");
        expect(maskPii("khoảng 1,200,000 VND").masked).toBe("khoảng 1,200,000 VND");
        expect(maskPii("$1500 per term").masked).toBe("$1500 per term");
    });
    it("số tiền 8 số viết liền / kèm 'đồng' KHÔNG bị pattern SG bắt (review 2026-09-16)", () => {
        expect(maskPii("học phí 80000000 đồng có đúng không").masked).toBe("học phí 80000000 đồng có đúng không");
        expect(maskPii("gói 24 buổi 96000000 phải không").masked).toBe("gói 24 buổi 96000000 phải không");
        expect(maskPii("khoảng 12500000 vnđ").masked).toBe("khoảng 12500000 vnđ");
        expect(maskPii("60000000 dong").masked).toBe("60000000 dong");
        // SĐT SG thật vẫn mask
        expect(maskPii("call 91234567 pls").masked).toBe("call <PHONE_1> pls");
    });
    it("reuses ref for same number, increments for new", () => {
        const r1 = maskPii("0912345678");
        const r2 = maskPii("gọi 0912345678 hoặc 0987654321", r1.added);
        expect(r2.masked).toBe("gọi <PHONE_1> hoặc <PHONE_2>");
        expect(r2.added.size).toBe(1);
    });
    it("demask", () => {
        const map = new Map([["<PHONE_1>", "0912345678"]]);
        expect(demaskPii("SĐT <PHONE_1> đúng không ạ?", map)).toBe("SĐT 0912345678 đúng không ạ?");
        expect(demaskPii("no refs", map)).toBe("no refs");
    });
    it("demask: ref không có trong vault (model bịa) bị xoá, không lộ ra khách", () => {
        const map = new Map([["<PHONE_1>", "0912345678"]]);
        expect(demaskPii("gọi <PHONE_2> để gặp nhân viên, hoặc <PHONE_1> ạ", map)).toBe("gọi để gặp nhân viên, hoặc 0912345678 ạ");
        expect(demaskPii("liên hệ <EMAIL_9>.", new Map())).toBe("liên hệ.");
    });
});

describe("vault", () => {
    it("round-trip AES-GCM", () => {
        const c = encryptPii("0912345678");
        expect(c).not.toContain("0912345678");
        expect(decryptPii(c)).toBe("0912345678");
    });
});

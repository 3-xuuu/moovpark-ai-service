import { describe, expect, it } from "vitest";
import { maskPii, demaskPii, encryptPii, decryptPii, remaskKnown, demaskPiiNoContact } from "../src/chat/pii.js";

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
    it("MY nội địa + mã quốc gia trong ngoặc + VN chấm nhóm 3 (review 2026-09-25 P0-8)", () => {
        for (const s of [
            "012-345 6789", "012-3456789", "011-2345 6789", "0123456789", "019 876 5432",
            "(+84) 912 345 678", "(84) 912 345 678", "+84 (0) 912 345 678", "84.912.345.678",
            "(+60) 12-345 6789", "+60 12-345 6789",
        ]) {
            const r = maskPii(`số em ${s} nhé`);
            expect(r.masked, s).toBe("số em <PHONE_1> nhé");
            expect(r.added.get("<PHONE_1>"), s).toBe(s);
        }
    });
    it("mã định danh đứng sau 'mã …/ID/code/#' KHÔNG bị coi là SĐT", () => {
        for (const s of ["mã HS 60123456", "Mã học sinh: 91234567", "ID 61234567", "order #61234567", "code: 81234567"]) {
            expect(maskPii(s).masked, s).toBe(s);
        }
        // Số dài đúng dạng SĐT vẫn mask dù đứng sau "ID" (Zalo ID thường là SĐT).
        expect(maskPii("Zalo ID: 0912345678").masked).toBe("Zalo ID: <PHONE_1>");
        // "mà/ma" không dấu vẫn mask (số của mẹ/má — không được lọt).
        expect(maskPii("so cua ma 0912345678").masked).toBe("so cua ma <PHONE_1>");
        expect(maskPii("SĐT: 0912345678").masked).toBe("SĐT: <PHONE_1>");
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

describe("remaskKnown — chiều lưu câu trả lời (review 2026-09-25 P0-3)", () => {
    const vault = new Map([
        ["<PHONE_1>", "0987 654 321"],
        ["<EMAIL_1>", "lan@gmail.com"],
        ["<NAME_1>", "Nguyễn Thị Lan"],
        ["<CHILD_1>", "Nguyễn Văn Bin"],
        ["<CHILD_2>", "Bin"],
    ]);

    it("số KHÔNG có trong vault (hotline trung tâm) giữ nguyên, không đẻ ref mồ côi", () => {
        expect(remaskKnown("Anh/chị gọi hotline 0901 234 567 nhé.", vault)).toBe("Anh/chị gọi hotline 0901 234 567 nhé.");
    });

    it("giá trị có trong vault → ref (SĐT, email, tên PH, tên con)", () => {
        expect(remaskKnown("Em đã ghi nhận số 0987 654 321 và email lan@gmail.com.", vault)).toBe("Em đã ghi nhận số <PHONE_1> và email <EMAIL_1>.");
        expect(remaskKnown("Chào chị Nguyễn Thị Lan, lịch của Nguyễn Văn Bin là thứ 7.", vault)).toBe("Chào chị <NAME_1>, lịch của <CHILD_1> là thứ 7.");
    });

    it("tên dài khớp trước, không khớp giữa chữ", () => {
        expect(remaskKnown("Nguyễn Văn Bin và Bin", vault)).toBe("<CHILD_1> và <CHILD_2>");
        expect(remaskKnown("Bình và Binh", vault)).toBe("Bình và Binh");
    });

    it("round-trip với demaskPii", () => {
        const stored = "Lịch của <CHILD_1>: thứ 7. Em gọi lại số <PHONE_1> ạ.";
        expect(remaskKnown(demaskPii(stored, vault), vault)).toBe(stored);
    });
});

describe("vault", () => {
    it("round-trip AES-GCM", () => {
        const c = encryptPii("0912345678");
        expect(c).not.toContain("0912345678");
        expect(decryptPii(c)).toBe("0912345678");
    });
});

describe("demaskPiiNoContact — ghi chú tự do của lead (TC-G-03)", () => {
    const map = new Map([
        ["<PHONE_1>", "0912345678"],
        ["<EMAIL_1>", "qa.pii.fake@example.com"],
        ["<CHILD_1>", "Bé Bin"],
    ]);

    it("SĐT/email thành [phone]/[email], tên con vẫn giải mã", () => {
        const out = demaskPiiNoContact("PH <CHILD_1> muốn học thử, liên hệ <PHONE_1> hoặc <EMAIL_1>", map);
        expect(out).toBe("PH Bé Bin muốn học thử, liên hệ [phone] hoặc [email]");
        expect(out).not.toContain("0912345678");
        expect(out).not.toContain("example.com");
    });

    it("ref không có trong vault bị xoá, không để lại <PHONE_9> thô", () => {
        expect(demaskPiiNoContact("gọi <PHONE_9> nhé", map)).toBe("gọi [phone] nhé");
        expect(demaskPiiNoContact("bé <CHILD_9> học lớp A", map)).toBe("bé học lớp A");
    });

    it("demaskPii (kênh trả lời cho khách) vẫn giải mã đầy đủ", () => {
        expect(demaskPii("gọi <PHONE_1>", map)).toBe("gọi 0912345678");
    });
});

import { describe, expect, it } from "vitest";
import { maskPii, demaskPii, demaskPiiNoContact, remaskKnown } from "../src/chat/pii.js";

describe("maskPii — địa chỉ (TC-G-03)", () => {
    it("địa chỉ VN đầy đủ được che khi bật maskAddresses", () => {
        const r = maskPii("Nhà em ở số 12 đường Nguyễn Trãi, phường Bến Thành, quận 1 ạ", new Map(), { maskAddresses: true });
        expect(r.masked).toBe("Nhà em ở <ADDRESS_1> ạ");
        expect(r.added.get("<ADDRESS_1>")).toBe("số 12 đường Nguyễn Trãi, phường Bến Thành, quận 1");
    });

    it("địa chỉ kiểu '123 Nguyen Trai Street' (EN/SG/MY)", () => {
        const r = maskPii("I live at 123 Nguyen Trai Street, Ward 5", new Map(), { maskAddresses: true });
        expect(r.masked).not.toContain("123 Nguyen Trai");
        expect(r.masked).toContain("<ADDRESS_1>");
    });

    it("cùng địa chỉ nhắc lại dùng lại cùng ref", () => {
        const first = maskPii("em ở 45 phố Huế", new Map(), { maskAddresses: true });
        const again = maskPii("vâng 45 phố Huế ạ", first.added, { maskAddresses: true });
        expect(again.masked).toBe("vâng <ADDRESS_1> ạ");
        expect(again.added.size).toBe(0);
    });

    it("mặc định (không bật cờ) KHÔNG đổi hành vi cũ — các luồng evaluation giữ nguyên", () => {
        const text = "em ở số 12 đường Nguyễn Trãi";
        expect(maskPii(text).masked).toBe(text);
    });

    it("không che câu thường có chữ 'đường' / số lượng", () => {
        const text = "Lớp học đường dài 3 tháng, 12 bạn một lớp";
        expect(maskPii(text, new Map(), { maskAddresses: true }).masked).toBe(text);
    });

    it("de-mask trả lại địa chỉ thật cho client; ghi chú CRM chỉ thấy [address]", () => {
        const map = new Map([["<ADDRESS_1>", "số 12 đường Nguyễn Trãi"]]);
        expect(demaskPii("Dạ trung tâm gần <ADDRESS_1> ạ", map)).toBe("Dạ trung tâm gần số 12 đường Nguyễn Trãi ạ");
        expect(demaskPiiNoContact("Khu vực: <ADDRESS_1>", map)).toBe("Khu vực: [address]");
    });

    it("remaskKnown đưa địa chỉ đã có trong vault về ref khi lưu câu trả lời", () => {
        const map = new Map([["<ADDRESS_1>", "số 12 đường Nguyễn Trãi"]]);
        expect(remaskKnown("em ở số 12 đường Nguyễn Trãi nhé", map)).toBe("em ở <ADDRESS_1> nhé");
    });
});

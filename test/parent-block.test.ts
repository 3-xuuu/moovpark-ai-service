import { describe, expect, it } from "vitest";
import { buildParentBlock, maskKnownNames } from "../src/context/parent-block.js";

const pb = buildParentBlock(
    {
        parentId: 1, parentName: "Trần Minh Anh", parentPhone: "0912000999", partnerId: 12, today: "2026-09-25",
        children: [
            { studentId: 1, name: "Nguyễn Ngọc Mai", age: 5, status: null, classes: ["Kids A"] },
            { studentId: 2, name: "Nguyễn Văn Nam", age: 7, status: null, classes: ["Kids B"] },
            { studentId: 3, name: "Lê Gia Bin", age: 6, status: null, classes: ["Kids C"] },
        ],
        sessions: [],
    },
    new Map(),
);
const mask = (s: string) => maskKnownNames(s, pb.names);
const ref = (name: string) => pb.names.get(name)!;

describe("maskKnownNames (review 2026-09-25 P1-7)", () => {
    it("tên gọi trùng từ thông dụng KHÔNG bị thay khi dùng như từ thường", () => {
        expect(mask("Ngày mai con có học không?")).toBe("Ngày mai con có học không?");
        expect(mask("Lớp học ở miền Nam hay miền Bắc?")).toBe("Lớp học ở miền Nam hay miền Bắc?");
        expect(mask("anh muốn hỏi học phí")).toBe("anh muốn hỏi học phí");
        expect(mask("Năm nay trung tâm có lớp mới không?")).toBe("Năm nay trung tâm có lớp mới không?");
    });

    it("gọi tên con/PH thì vẫn thay bằng ref", () => {
        expect(mask("Năm nay bé Nam học lớp nào?")).toBe(`Năm nay bé ${ref("Nguyễn Văn Nam")} học lớp nào?`);
        expect(mask("bé mai hôm nay có học không")).toBe(`bé ${ref("Nguyễn Ngọc Mai")} hôm nay có học không`);
        expect(mask("Bin học lớp nào vậy em?")).toBe(`${ref("Lê Gia Bin")} học lớp nào vậy em?`);
        expect(mask("bin hom nay co hoc k")).toBe(`${ref("Lê Gia Bin")} hom nay co hoc k`);
        expect(mask("Lịch của Mai tuần này?")).toBe(`Lịch của ${ref("Nguyễn Ngọc Mai")} tuần này?`);
    });

    it("tên đầy đủ luôn thay, không phân biệt hoa thường", () => {
        expect(mask("nguyễn ngọc mai học lớp nào")).toBe(`${ref("Nguyễn Ngọc Mai")} học lớp nào`);
        expect(mask("Tôi là Trần Minh Anh")).toBe(`Tôi là ${ref("Trần Minh Anh")}`);
    });
});

describe("buildParentBlock khi PH chưa đồng ý AI_PROCESSING (TC-G-13)", () => {
    const ctx = {
        parentId: 1, parentName: "Trần Minh Anh", parentPhone: "0912000999", partnerId: 12, today: "2026-09-25",
        children: [], sessions: [], childDataConsent: false,
    };

    it("nói rõ chưa có đồng ý, không liệt kê trẻ và không bảo là 'không có con'", () => {
        const block = buildParentBlock(ctx, new Map());
        expect(block.text).toContain("NOT AVAILABLE");
        expect(block.text).toContain("not consented");
        expect(block.text).not.toContain("no children linked");
        expect(block.text).not.toContain("<CHILD_");
    });

    it("BE cũ không gửi cờ → coi như đã đồng ý, hành vi cũ giữ nguyên", () => {
        const { childDataConsent: _drop, ...legacy } = ctx;
        const block = buildParentBlock(legacy, new Map());
        expect(block.text).not.toContain("NOT AVAILABLE");
        expect(block.text).toContain("no children linked");
    });
});

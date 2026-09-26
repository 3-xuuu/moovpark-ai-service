import { describe, expect, it } from "vitest";
import { leadDetailsChanged, mergeLeadState } from "../src/chat/consultant.js";

describe("mergeLeadState", () => {
    const prev = { child_age: 5, interest: "robotics", parent_name: "Lan", phone_ref: "<PHONE_1>", lead_id: 501, intent: "WARM" };

    it("null/undefined/rỗng từ META KHÔNG đè giá trị đã biết (model quên field)", () => {
        const out = mergeLeadState(prev, {
            child_age: null, interest: null, area: null, parent_name: null, phone_ref: null, preferred_time: null, intent: "COLD",
        });
        // intent "COLD" của template không hạ WARM (review 2026-09-25 P0-5 — trước đây test này khẳng định ngược lại).
        expect(out).toEqual(prev);
        expect(mergeLeadState(prev, { parent_name: "  " }).parent_name).toBe("Lan");
    });

    it("template META mặc định (children [] + intent COLD) không xoá danh sách con, không hạ HOT", () => {
        const hot = { ...prev, intent: "HOT", children: [{ age: 5, interest: "robotics" }, { age: 8 }] };
        const template = { child_age: null, children: [], interest: null, area: null, parent_name: null, phone_ref: null, email_ref: null, preferred_time: null, intent: "COLD" };
        const out = mergeLeadState(hot, template);
        expect(out.children).toEqual([{ age: 5, interest: "robotics" }, { age: 8 }]);
        expect(out.intent).toBe("HOT");
        expect(leadDetailsChanged(hot, template)).toBe(false);
    });

    it("intent chỉ tăng; danh sách con mới (non-empty) vẫn thay được", () => {
        expect(mergeLeadState({ intent: "COLD" }, { intent: "WARM" }).intent).toBe("WARM");
        expect(mergeLeadState({ intent: "WARM" }, { intent: "HOT" }).intent).toBe("HOT");
        expect(mergeLeadState({ intent: "HOT" }, { intent: "WARM" }).intent).toBe("HOT");
        expect(mergeLeadState({}, { intent: "COLD" }).intent).toBe("COLD");
        expect(mergeLeadState({ children: [{ age: 5 }] }, { children: [{ age: 6 }] }).children).toEqual([{ age: 6 }]);
    });

    it("leadDetailsChanged: đổi thứ tự key không phải thay đổi; đổi giá trị thật thì có", () => {
        const old = { children: [{ age: 5, interest: "robotics" }], area: "Q7" };
        expect(leadDetailsChanged(old, { children: [{ interest: "robotics", age: 5 }] })).toBe(false);
        expect(leadDetailsChanged(old, { children: [{ age: 5, interest: "robotics" }, { age: 8 }] })).toBe(true);
        expect(leadDetailsChanged(old, { area: "Q1" })).toBe(true);
    });

    it("giá trị mới non-null đè (latest wins: khách sửa tuổi/chương trình)", () => {
        const out = mergeLeadState(prev, { child_age: 7, interest: "soccer" });
        expect(out.child_age).toBe(7);
        expect(out.interest).toBe("soccer");
        expect(out.phone_ref).toBe("<PHONE_1>");
        expect(out.lead_id).toBe(501);
    });

    it("giá trị sai kiểu (model chép mô tả kiểu thay giá trị) bị bỏ qua", () => {
        const out = mergeLeadState(prev, {
            intent: "HOT|WARM|COLD",
            child_age: "integer",
            children: [{ age: "integer", interest: "string or null" }],
            lead_id: 1234,
        });
        expect(out).toEqual(prev);
        expect(mergeLeadState({}, { intent: "hot" })).toEqual({});
        expect(mergeLeadState({}, { child_age: 45 })).toEqual({});
        expect(mergeLeadState({}, { child_age: "6" }).child_age).toBe(6);
        expect(mergeLeadState({}, { children: [{ age: 5, interest: "" }, { age: 99 }, "x", { age: 7, interest: "art", extra: 1 }] }).children)
            .toEqual([{ age: 5 }, { age: 7, interest: "art" }]);
        expect(leadDetailsChanged({ children: [{ age: 5 }] }, { children: [{ age: 5, interest: null }] })).toBe(false);
        expect(leadDetailsChanged({}, { child_age: "integer" })).toBe(false);
    });

    it("META thiếu / undefined → giữ nguyên state cũ, không mutate", () => {
        expect(mergeLeadState(prev, undefined)).toEqual(prev);
        const out = mergeLeadState(prev, { area: "Q1" });
        expect(prev).not.toHaveProperty("area");
        expect(out.area).toBe("Q1");
    });
});

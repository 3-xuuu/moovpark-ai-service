import { describe, expect, it } from "vitest";
import { mergeLeadState } from "../src/chat/consultant.js";

describe("mergeLeadState", () => {
    const prev = { child_age: 5, interest: "robotics", parent_name: "Lan", phone_ref: "<PHONE_1>", lead_id: 501, intent: "WARM" };

    it("null/undefined/rỗng từ META KHÔNG đè giá trị đã biết (model quên field)", () => {
        const out = mergeLeadState(prev, {
            child_age: null, interest: null, area: null, parent_name: null, phone_ref: null, preferred_time: null, intent: "COLD",
        });
        expect(out).toEqual({ ...prev, intent: "COLD" });
        expect(mergeLeadState(prev, { parent_name: "  " }).parent_name).toBe("Lan");
    });

    it("giá trị mới non-null đè (latest wins: khách sửa tuổi/chương trình)", () => {
        const out = mergeLeadState(prev, { child_age: 7, interest: "soccer" });
        expect(out.child_age).toBe(7);
        expect(out.interest).toBe("soccer");
        expect(out.phone_ref).toBe("<PHONE_1>");
        expect(out.lead_id).toBe(501);
    });

    it("META thiếu / undefined → giữ nguyên state cũ, không mutate", () => {
        expect(mergeLeadState(prev, undefined)).toEqual(prev);
        const out = mergeLeadState(prev, { area: "Q1" });
        expect(prev).not.toHaveProperty("area");
        expect(out.area).toBe("Q1");
    });
});

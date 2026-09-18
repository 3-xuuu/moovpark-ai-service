import { describe, expect, it } from "vitest";
import { ensureClosingQuestion, leadDetailsChanged, needsScheduleHint, PRIMARY_LANGS, redactParentSessions, shouldRefundUnanswered, summaryForLead, unknownChildMention, unknownChildReply } from "../src/chat/consultant.js";

describe("consultant deterministic guards", () => {
    it("câu cố định quan trọng có đủ 8 ngôn ngữ chính", () => {
        for (const lang of PRIMARY_LANGS) {
            expect(unknownChildReply("Alex", lang), lang).toContain("Alex");
            expect(ensureClosingQuestion("Nội dung", lang), lang).not.toContain("undefined");
        }
    });

    it("refunds only explicit missing-information replies", () => {
        expect(shouldRefundUnanswered(false, "Em chưa có thông tin về chính sách này ạ.")).toBe(true);
        expect(shouldRefundUnanswered(false, "I'm not sure about that policy.")).toBe(true);
        expect(shouldRefundUnanswered(false, "Em đã ghi nhận số <PHONE_1>, nhân viên sẽ liên hệ ạ.")).toBe(false);
        expect(shouldRefundUnanswered(false, "Em không thể hỗ trợ phép tính 1+1 ạ.")).toBe(false);
        expect(shouldRefundUnanswered(true, "Em chưa có thông tin ạ.")).toBe(false);
    });

    it("detects day/time/schedule questions for a forced schedule hint", () => {
        expect(needsScheduleHint("Kids A học ngày nào trong tuần?")).toBe(true);
        expect(needsScheduleHint("Lớp bắt đầu mấy giờ?")).toBe(true);
        expect(needsScheduleHint("What day is Kids A?")).toBe(true);
        expect(needsScheduleHint("Học phí Kids A bao nhiêu?")).toBe(false);
        expect(needsScheduleHint("Lịch sử hình thành trung tâm thế nào?")).toBe(false);
        // "hôm nay có học/đi học/được nghỉ không" không chứa "lịch/giờ/thứ" — thiếu cụm này thì
        // unknownChildMention() (dùng chung trigger) không chạy, lộ lịch con khác (probe 2026-09-17:
        // "Bé Na ... hôm nay có học không?" / "Con Mai hôm nay đi học không?" đều lọt qua bản đầu).
        expect(needsScheduleHint("Bé Na nhà tôi hôm nay có học không?")).toBe(true);
        expect(needsScheduleHint("Con Mai hôm nay đi học không ạ?")).toBe(true);
        expect(needsScheduleHint("Hôm nay bé được nghỉ học không?")).toBe(true);
        expect(needsScheduleHint("Does Bin have class today?")).toBe(true);
    });

    it("detects an unknown named child after known names were masked and removes other children's sessions", () => {
        expect(unknownChildMention("Lịch học của bé Na hôm nay?")).toBe("Na");
        expect(unknownChildMention("Lịch học của bé <CHILD_1> hôm nay?")).toBeNull();
        expect(unknownChildMention("Lịch học của bé nhà tôi?")).toBeNull();
        // "con tui" (xưng hô miền Nam rất phổ biến — golden case vn-parent-today) từng bị coi "tui"
        // là tên bé → chặn nhầm câu hỏi hợp lệ, phá case đang pass (probe 2026-09-17, tái hiện 3/3).
        expect(unknownChildMention("lịch học hôm nay của con tui")).toBeNull();
        expect(unknownChildMention("con cháu hôm nay có học không")).toBeNull();
        const block = '<data type="parent">\nchildren (1):\n- <CHILD_1>\nsessions of their children — window x ONLY (1); dates after y:\n- 2026-09-15 16:30 Ball — <CHILD_1>\n</data>';
        const safe = redactParentSessions(block);
        expect(safe).not.toContain("16:30");
        expect(safe).toContain("sessions withheld");
        expect(unknownChildReply("Na", "vi")).toContain("không tìm thấy bé Na");
        expect(unknownChildReply("Na", "vi")).not.toContain("16:30");
    });

    it("updates an existing lead when meaningful details change", () => {
        const old = { parent_name: "An", child_age: 6, interest: "Kids A", area: "Q1" };
        expect(leadDetailsChanged(old, { child_age: 8 })).toBe(true);
        expect(leadDetailsChanged(old, { interest: "Kids B" })).toBe(true);
        expect(leadDetailsChanged(old, { area: "Q3" })).toBe(true);
        expect(leadDetailsChanged(old, { child_age: 6, interest: null })).toBe(false);
    });

    it("adds a localized closing question only when missing", () => {
        expect(ensureClosingQuestion("Dạ em đã ghi nhận.", "vi")).toMatch(/\?$/);
        expect(ensureClosingQuestion("Anh/chị quan tâm lớp nào ạ?", "vi")).toBe("Anh/chị quan tâm lớp nào ạ?");
    });

    it("uses a three-line META lead summary instead of transcript", () => {
        expect(summaryForLead({ lead_summary: "Nhu cầu: Kids A\nBé: 6 tuổi\nBước tiếp: gọi lại\nextra" }, {}, "raw").split("\n")).toHaveLength(3);
        const fallback = summaryForLead(null, { child_age: 6, interest: "Kids A", area: "Q1" }, "Xin tư vấn");
        expect(fallback.split("\n")).toHaveLength(3);
        expect(fallback).not.toContain("assistant:");
    });
});

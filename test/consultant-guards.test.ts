import { describe, expect, it } from "vitest";
import { DEFAULT_HANDOFF_KEYWORDS, endsWithQuestion, ensureClosingQuestion, leadDetailsChanged, matchHandoffKeyword, needsScheduleHint, PRIMARY_LANGS, redactParentSessions, shouldRefundUnanswered, summaryForLead, unknownChildMention, unknownChildReply } from "../src/chat/consultant.js";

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
        // "học thứ mấy" = hỏi ngày học, rất phổ biến — thiếu thì không có hint (review 2026-09-25 P1-6).
        expect(needsScheduleHint("Lớp Kids A học thứ mấy?")).toBe(true);
        expect(needsScheduleHint("lop kids a hoc thu may")).toBe(true);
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

    it("unknownChildMention: câu hỏi lịch bình thường KHÔNG bị coi là tên bé lạ (review 2026-09-25 P0-2)", () => {
        for (const m of [
            "Hôm nay bé có học không?",
            "Con có lịch học hôm nay không?",
            "Lịch học của con tuần này thế nào?",
            "Lịch học của con hôm nay?",
            "Con trai tôi hôm nay có học không?",
            "Con gái em học thứ mấy?",
            "Bé lớn nhà em thứ 7 học mấy giờ?",
            "Bé út học mấy giờ?",
            "con lich hoc tuan nay khong",
            "Ngày <CHILD_1> con có học không?",
        ]) expect(unknownChildMention(m, "vi"), m).toBeNull();
    });

    it("unknownChildMention: tên viết hoa không có trong hồ sơ vẫn bị bắt, kể cả khi không phải lần 'bé' đầu tiên", () => {
        expect(unknownChildMention("Bé Na hôm nay có học không?", "vi")).toBe("Na");
        expect(unknownChildMention("Con Mai hôm nay đi học không?", "vi")).toBe("Mai");
        expect(unknownChildMention("Lịch học của be Bin?", "vi")).toBe("Bin");
        expect(unknownChildMention("Hôm nay bé có học không, còn bé Na thì sao?", "vi")).toBe("Na");
        expect(unknownChildMention("Lịch của bé Ánh tuần này?", "vi")).toBe("Ánh");
    });

    it("unknownChildMention: chỉ tiếng Việt — 'be' (EN) / 'con' (ES) không phải từ chỉ trẻ", () => {
        expect(unknownChildMention("Will there be class tomorrow?", "en")).toBeNull();
        expect(unknownChildMention("Will there be Saturday classes?", "en")).toBeNull();
        expect(unknownChildMention("Can you be more specific about the schedule?", "en")).toBeNull();
        expect(unknownChildMention("¿Hay clase con Ana hoy?", "es")).toBeNull();
    });

    it("handoff keyword: câu phủ định / cụm quá rộng KHÔNG gọi nhân viên (review 2026-09-25 P1-5)", () => {
        for (const m of [
            "Không cần gặp nhân viên đâu, em trả lời giúp chị học phí nhé",
            "chưa cần gặp tư vấn viên, cho chị xem lịch trước",
            "I don't want to talk to a human, just answer",
            "No need to speak to a person, thanks",
            "Cho tôi gặp cô giáo của bé để hỏi bài được không?",
            "My son is shy, will he have to talk to someone new?",
        ]) expect(matchHandoffKeyword(m, DEFAULT_HANDOFF_KEYWORDS), m).toBeNull();
    });

    it("handoff keyword: xin gặp người thật vẫn khớp (kể cả không dấu, có phủ định ở mệnh đề khác)", () => {
        for (const m of [
            "Tôi muốn gặp nhân viên",
            "Tôi không hiểu, cho tôi gặp nhân viên",
            "Sao không cho tôi gặp nhân viên?",
            "cho toi gap nhan vien",
            "I'm not sure about this. Can I talk to a human?",
            "Please let me speak to a manager",
        ]) expect(matchHandoffKeyword(m, DEFAULT_HANDOFF_KEYWORDS), m).not.toBeNull();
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

    it("không thêm câu hỏi thứ hai khi câu hỏi có đuôi markdown/emoji/ngoặc (P2-1)", () => {
        for (const reply of [
            "**Anh/chị muốn đăng ký học thử không ạ?**",
            "Anh/chị cần thêm thông tin gì không ạ? 😊",
            "Would you like to book a visit? 👍🏻",
            "(Anh/chị muốn em gửi lịch lớp Kids A không?)",
            "Anh/chị hỏi \"lớp nào còn chỗ?\"",
            "Bạn muốn xem lịch nào?_",
        ]) expect(ensureClosingQuestion(reply, "vi"), reply).toBe(reply);
    });

    it("nhận câu hỏi tiếng Thái / tiếng Trung không có dấu hỏi (P2-1)", () => {
        expect(endsWithQuestion("สนใจทดลองเรียนไหมคะ")).toBe(true);
        expect(endsWithQuestion("ลูกอายุกี่ขวบครับ")).toBe(true);
        expect(endsWithQuestion("ต้องการให้เจ้าหน้าที่ติดต่อกลับหรือเปล่าคะ 😊")).toBe(true);
        expect(endsWithQuestion("สะดวกวันไหนคะ")).toBe(true);
        expect(endsWithQuestion("您想预约试听课吗")).toBe(true);
        expect(endsWithQuestion("ขอบคุณค่ะ")).toBe(false);
        expect(endsWithQuestion("ค่าเรียน 2,400,000 ดอง ค่ะ")).toBe(false);
        expect(endsWithQuestion("Dạ em đã ghi nhận.")).toBe(false);
        expect(endsWithQuestion("Dạ em đã ghi nhận 😊")).toBe(false);
    });

    it("uses a three-line META lead summary instead of transcript", () => {
        expect(summaryForLead({ lead_summary: "Nhu cầu: Kids A\nBé: 6 tuổi\nBước tiếp: gọi lại\nextra" }, {}, "raw").split("\n")).toHaveLength(3);
        const fallback = summaryForLead(null, { child_age: 6, interest: "Kids A", area: "Q1" }, "Xin tư vấn");
        expect(fallback.split("\n")).toHaveLength(3);
        expect(fallback).not.toContain("assistant:");
    });
});

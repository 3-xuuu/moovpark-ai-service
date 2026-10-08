import { describe, expect, it } from "vitest";
import { scrubReportInput, validateDraft } from "../src/evaluation/report-draft.js";

const good = {
    comment:
        "Trong kỳ học này, {{child}} đã có những tiến bộ rõ rệt cả về kỹ năng lẫn thái độ học tập. Chúng tôi nhận thấy con tập trung tốt hơn " +
        "trong các hoạt động nhóm, chủ động đặt câu hỏi và sẵn sàng thử những thử thách mới mà trước đây còn e ngại. Con hoàn thành các bài " +
        "thực hành đúng hạn và biết tự kiểm tra lại kết quả. Ở phần vận động, con phối hợp tay mắt ổn định hơn và tuân thủ luật chơi tốt. " +
        "Chúng tôi mong gia đình tiếp tục đồng hành để con phát huy sự tự tin và tinh thần hợp tác trong kỳ tới. Sự khích lệ đều đặn sẽ giúp con duy trì những thói quen tích cực này.",
    strengths: ["Tập trung tốt"],
    improvements: ["Làm việc nhóm"],
    next_steps: ["Đăng ký khoá tiếp theo"],
};

describe("validateDraft (audit P1-8)", () => {
    it("bản đạt → null", () => {
        expect(validateDraft(good, "vi")).toBeNull();
    });
    it("thiếu {{child}} / quá ngắn / nêu điểm số / sai ngôn ngữ / mảng rỗng → lý do", () => {
        expect(validateDraft({ ...good, comment: good.comment.replace("{{child}}", "Bin") }, "vi")).toMatch(/\{\{child\}\}/);
        expect(validateDraft({ ...good, comment: "{{child}} tiến bộ rõ rệt." }, "vi")).toMatch(/length/);
        expect(validateDraft({ ...good, strengths: ["Đạt 85% bài kiểm tra"] }, "vi")).toMatch(/scores|percentages/);
        expect(validateDraft({ ...good, strengths: ["Điểm 8/10"] }, "vi")).toMatch(/scores|percentages/);
        expect(validateDraft(good, "en")).toMatch(/English/);
        expect(validateDraft({ ...good, next_steps: [] }, "vi")).toMatch(/next_steps/);
    });
    it("'đi học đầy đủ 100%' chỉ hợp lệ khi điểm danh thật sự tuyệt đối (P2-3)", () => {
        const perfect = { present: 12, absent: 0, late: 0, total: 12, excused: 1 };
        const vi = { ...good, strengths: ["Đi học đầy đủ 100% các buổi"] };
        expect(validateDraft(vi, "vi", perfect)).toBeNull();
        expect(validateDraft({ ...good, strengths: ["Chuyên cần 100 %"] }, "vi", perfect)).toBeNull();
        expect(validateDraft(vi, "vi", { ...perfect, absent: 2 })).toMatch(/percentages/);
        expect(validateDraft(vi, "vi")).toMatch(/percentages/);
        // 100% ngoài ngữ cảnh điểm danh vẫn là điểm số.
        expect(validateDraft({ ...good, strengths: ["Đạt 100% bài kiểm tra"] }, "vi", perfect)).toMatch(/percentages/);
    });
    it("che SĐT/email trong văn bản tự do của GV trước khi tới LLM (P2-10)", () => {
        const out = scrubReportInput({
            lang: "vi",
            student: { placeholder: "{{child}}" },
            course: {},
            criteria: [{ section: "A", label: "Nhận xét", type: "TEXT", value: "PH gọi 0912 345 678 nếu cần", max: null }],
            section_scores: [],
            session_notes: ["{{child}} tập trung tốt", "mẹ nhắn qua lan.mom@gmail.com"],
            teacher_notes: "Liên hệ bố: +84 987 654 321",
            previous_report_summary: null,
            homework: { assigned: 1, submitted: 1, late: 0, items: [{ title: "Bài 1", submitted: true, late: false, grade: null, feedback: "gửi lại qua 0987000111" }] },
        });
        const all = JSON.stringify(out);
        expect(all).not.toMatch(/0912|987 654|lan\.mom|0987000111/);
        expect(out.session_notes).toEqual(["{{child}} tập trung tốt", "mẹ nhắn qua [email]"]);
        expect(out.teacher_notes).toBe("Liên hệ bố: [phone]");
        expect(out.criteria[0]!.value).toBe("PH gọi [phone] nếu cần");
        expect(out.previous_report_summary).toBeNull();
    });
});

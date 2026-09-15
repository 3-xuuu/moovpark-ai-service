import { describe, expect, it } from "vitest";
import { validateDraft } from "../src/evaluation/report-draft.js";

const good = {
    comment:
        "Trong kỳ học này, {{child}} đã có những tiến bộ rõ rệt cả về kỹ năng lẫn thái độ học tập. Chúng tôi nhận thấy con tập trung tốt hơn " +
        "trong các hoạt động nhóm, chủ động đặt câu hỏi và sẵn sàng thử những thử thách mới mà trước đây còn e ngại. Con hoàn thành các bài " +
        "thực hành đúng hạn và biết tự kiểm tra lại kết quả. Ở phần vận động, con phối hợp tay mắt ổn định hơn và tuân thủ luật chơi tốt. " +
        "Chúng tôi mong gia đình tiếp tục đồng hành để con phát huy sự tự tin và tinh thần hợp tác trong kỳ tới.",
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
});

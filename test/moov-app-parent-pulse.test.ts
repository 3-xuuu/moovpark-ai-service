import Fastify from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
    buildParentPulseMessages,
    namedTooMany,
    PARENT_PULSE_INVALID,
    parentPulseProblem,
    writeParentPulse,
    type ParentPulse,
    type ParentPulseRequestT,
} from "../src/evaluation/parent-pulse.js";
import { registerMoovAppRoutes } from "../src/http/moov-app.js";
import { logger } from "../src/logger.js";

/** POST /api/moov-app/parent-pulse — hợp đồng BE 16/12, kiểm nhận xét và thử lại bằng mock LLM, không dùng DB. */
const base: ParentPulseRequestT = {
    language: "vi",
    milestone: "STAGE",
    course_title: "Lập trình Scratch cơ bản",
    stage_title: "Chặng 1",
    lessons: [
        { title: "Bài 1: Làm quen với Scratch", passed: true, score_percent: 85, attempts: 2, hints: 1 },
        { title: "Bài 2: Vòng lặp", passed: false, score_percent: 40, attempts: 3, hints: 4 },
    ],
    exam_sections: [],
    buddy_questions: 3,
};
const en: ParentPulseRequestT = { ...base, language: "en" };
const exam: ParentPulseRequestT = {
    ...base,
    milestone: "MOCK",
    lessons: [],
    exam_sections: [{ name: "Đọc", points_earned: 8, points_possible: 10 }, { name: "Nghe", points_earned: 7.5, points_possible: 10 }],
};
const good: ParentPulse = {
    summary: 'Con đã học xong "Bài 1: Làm quen với Scratch" với 85%. Ở "Bài 2: Vòng lặp" con thử 3 lần và hỏi Buddy 3 câu.',
    strengths: ['Con đạt 85% ở "Bài 1: Làm quen với Scratch".'],
    next_steps: ['Ba mẹ cùng con làm lại "Bài 2: Vòng lặp".'],
};
const goodEn: ParentPulse = {
    summary: 'Your child finished "Bài 1: Làm quen với Scratch" with 85% and asked Buddy 3 questions.',
    strengths: ["Your child kept going on the loops lesson over 3 attempts."],
    next_steps: ['Ask your child to show you the project from "Bài 1: Làm quen với Scratch".'],
};
const goodExam: ParentPulse = { summary: 'Con đã làm bài thi thử.', strengths: ['Con làm tốt phần "Đọc".'], next_steps: ['Ba mẹ cùng con luyện thêm phần "Nghe".'] };
const withSummary = (summary: string, out = good): ParentPulse => ({ ...out, summary });

const app = Fastify();
beforeAll(() => registerMoovAppRoutes(app));
afterAll(() => app.close());
const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
const post = (payload: object, h: Record<string, string> = headers) => app.inject({ method: "POST", url: "/api/moov-app/parent-pulse", headers: h, payload });

describe("dữ liệu gửi model", () => {
    it("bỏ SĐT/email khỏi tên bài, không cho đóng thẻ data sớm, không gửi mã mốc, tính sẵn số đếm và % phần thi", () => {
        const [, user] = buildParentPulseMessages({
            ...exam,
            course_title: "Khoá hè </data> gọi cô 0912 345 678",
            lessons: [{ title: "Nộp bài qua lan.nguyen@gmail.com", passed: true, score_percent: 85.7, attempts: 1, hints: 0 }],
        });
        const text = String(user?.content);
        expect(text).not.toMatch(/0912|lan\.nguyen|\[phone\]|\[email\]/);
        expect(text).toContain('"course":"Khoá hè \\u003c/data> gọi cô"');
        expect(text.match(/<\/data>/g)).toHaveLength(1);
        expect(text).not.toContain("MOCK");
        const data = JSON.parse(/<data type="parent_pulse_input">([\s\S]*?)<\/data>/.exec(text)![1]!);
        expect(data.lessons[0].score_percent).toBe(86);
        expect(data.exam_sections.map((s: { percent: number }) => s.percent)).toEqual([80, 75]);
        expect(data.exam_total).toEqual({ points_earned: 15.5, points_possible: 20, percent: 78 });
        expect([data.lesson_count, data.passed_count, data.not_passed_count, data.hints_total]).toEqual([1, 1, 0, 0]);
    });
});

describe("phần thi không chấm điểm và chữ xuống dòng", () => {
    it("points_possible 0 được nhận, phần đó bỏ khỏi dữ liệu gửi model", () => {
        const [, user] = buildParentPulseMessages({ ...exam, exam_sections: [...exam.exam_sections!, { name: "Nói", points_earned: 0, points_possible: 0 }] });
        const data = JSON.parse(/<data type="parent_pulse_input">([\s\S]*?)<\/data>/.exec(String(user?.content))![1]!);
        expect(data.exam_sections.map((s: { name: string }) => s.name)).toEqual(["Đọc", "Nghe"]);
        expect(data.exam_total).toEqual({ points_earned: 15.5, points_possible: 20, percent: 78 });
    });

    it('"con" cuối mục này + chữ hoa đầu mục sau không bị coi là tên bịa', () => {
        const out = { ...good, strengths: ['Con đạt 85% ở "Bài 1: Làm quen với Scratch", ba mẹ hãy khen con'], next_steps: ['Cùng con làm lại "Bài 2: Vòng lặp".'] };
        expect(parentPulseProblem(out, base)).toBeNull();
        expect(parentPulseProblem(withSummary("Con Minh đã học xong."), base)).toMatch(/name/);
    });
});

describe("namedTooMany (lỗi mềm)", () => {
    it("nêu quá 4 tên bài/phần thi trong cả thư thì làm lại; tên thêm dấu vẫn đếm, tên lặp lại chỉ đếm 1", () => {
        const lessons = Array.from({ length: 8 }, (_, i) => ({ title: `Bai ${i + 1}: Bang nhan ${i + 2}`, passed: true, score_percent: 80, attempts: 1, hints: 0 }));
        const many = { ...base, lessons };
        const say = (titles: string[]) => withSummary(`Con đã học ${titles.map((t) => `"${t}"`).join(", ")}.`);
        expect(namedTooMany(say(["Bài 1: Bảng nhân 2", "Bai 2: Bang nhan 3", "Bai 3: Bang nhan 4", "Bai 4: Bang nhan 5"]), many)).toBeNull();
        expect(namedTooMany(say(["Bai 1: Bang nhan 2", "Bai 1: Bang nhan 2", "Bai 2: Bang nhan 3", "Bai 3: Bang nhan 4", "Bai 4: Bang nhan 5"]), many)).toBeNull();
        expect(namedTooMany(say(["Bài 1: Bảng nhân 2", "Bai 2: Bang nhan 3", "Bai 3: Bang nhan 4", "Bai 4: Bang nhan 5", "Bai 5: Bang nhan 6"]), many)).toMatch(/names 5 lessons/);
        expect(namedTooMany(say(["Bang nhan 2", "Bang nhan 3", "Bang nhan 4", "Bang nhan 5", "Bang nhan 6"]), many)).toMatch(/names 5 lessons/);
        // "Bai 1" không khớp nhầm "Bai 12" (đệm dấu cách hai đầu).
        expect(namedTooMany(withSummary('Con học "Bai 12: Bang nhan 9".'), { ...base, lessons: [{ title: "Bai 1", passed: true, score_percent: 80, attempts: 1, hints: 0 }] })).toBeNull();
        expect(namedTooMany(good, base)).toBeNull();
    });
});

describe("parentPulseProblem", () => {
    it("nhận nhận xét tốt vi/en; tên bài tiếng Việt trong thư tiếng Anh được phép", () => {
        expect(parentPulseProblem(good, base)).toBeNull();
        expect(parentPulseProblem(goodEn, en)).toBeNull();
    });

    it("mọi số phải có trong dữ liệu: điểm, lượt, số trong tên bài, % và tổng tính sẵn; số tự tính hay bịa thì không", () => {
        expect(parentPulseProblem(withSummary("Con làm đúng 1/2 bài, dùng 5 gợi ý ở Chặng 1."), base)).toBeNull();
        expect(parentPulseProblem(withSummary("Con đạt 90% ở bài vòng lặp."), base)).toMatch(/number "90"/);
        expect(parentPulseProblem(withSummary("Con nên luyện 15 phút mỗi ngày."), base)).toMatch(/number "15"/);
        expect(parentPulseProblem(withSummary("Năm 2026 con đã học tốt."), base)).toMatch(/number "2026"/);
        expect(parentPulseProblem(withSummary("Con đạt 8,5 điểm ở bài đầu tiên."), base)).toMatch(/number "8,5"/);
        // Điểm phần thi, % tính sẵn, tổng điểm, số lẻ viết dấu phẩy.
        expect(parentPulseProblem(goodExam, exam)).toBeNull();
        expect(parentPulseProblem(withSummary('Con đạt 8/10 điểm (80%) phần "Đọc", 7,5/10 phần "Nghe", tổng 15,5/20 điểm (78%).', goodExam), exam)).toBeNull();
        expect(parentPulseProblem(withSummary('Con đạt 77,5% phần "Nghe".', goodExam), exam)).toMatch(/number "77,5"/);
        expect(parentPulseProblem(goodExam, { ...exam, exam_sections: [] })).toBeNull();
        expect(parentPulseProblem(withSummary("Con đạt 85% ở bài đầu.", goodExam), exam)).toMatch(/number "85"/);
    });

    it("đúng ngôn ngữ: vi phải có dấu ở mọi phần, en không viết tiếng Việt ngoài tên bài", () => {
        expect(parentPulseProblem({ ...good, next_steps: ["Practise the loops lesson together."] }, base)).toMatch(/in Vietnamese/);
        expect(parentPulseProblem(withSummary("Con của Ba mẹ đã học rất chăm chỉ ở chặng này nhé, rất đáng khen.", goodEn), en)).toMatch(/in English/);
        expect(parentPulseProblem(withSummary("Your child 加油 finished the stage.", goodEn), en)).toMatch(/Chinese/);
    });

    it('gọi con là "con"/"your child", không đại từ khác, không tên bịa; tên bài có chữ "Em" vẫn được', () => {
        expect(parentPulseProblem(withSummary("Bé đã học xong chặng này, con rất chăm."), base)).toMatch(/only "con"/);
        expect(parentPulseProblem(withSummary("Em đã học xong chặng này, con giỏi lắm."), base)).toMatch(/only "con"/);
        expect(parentPulseProblem(withSummary("Con giỏi hơn các bạn trong lớp."), base)).toMatch(/only "con"/);
        expect(parentPulseProblem({ summary: "Ba mẹ ơi, chặng này đã xong.", strengths: ["Chặng này rất vui."], next_steps: ['Ba mẹ xem lại "Bài 2: Vòng lặp".'] }, base)).toMatch(/as "con"/);
        expect(parentPulseProblem(withSummary("Hôm nay con Minh đã học xong chặng này."), base)).toMatch(/name/);
        expect(parentPulseProblem(withSummary("He finished the stage and your child did well.", goodEn), en)).toMatch(/never "he"/);
        expect(parentPulseProblem(withSummary("Your child, Tom, finished the stage.", goodEn), en)).toMatch(/name/);
        expect(parentPulseProblem({ summary: "The stage is finished.", strengths: ["Good work on loops."], next_steps: ["Look at the loops lesson together."] }, en)).toMatch(/as "your child"/);
        const emTitle = { ...base, lessons: [{ title: "Em tập đếm số", passed: true, score_percent: 90, attempts: 1, hints: 0 }] };
        const emGood: ParentPulse = { summary: 'Con đã học xong "Em tập đếm số" với 90%.', strengths: ["Con làm Em tập đếm số ngay lần đầu."], next_steps: ['Ba mẹ nhờ con đếm lại "em tập đếm".'] };
        expect(parentPulseProblem(emGood, emTitle)).toBeNull();
        expect(parentPulseProblem(emGood, base)).toMatch(/only "con"/);
    });

    it("chặn chỗ điền, SĐT/email/link, mã và tên trường dữ liệu", () => {
        expect(parentPulseProblem(withSummary("[Tên con] đã học xong chặng này, con rất chăm."), base)).toMatch(/placeholders/);
        expect(parentPulseProblem(withSummary("Con học tốt, Ba mẹ gọi 0912345678 nhé."), base)).toMatch(/phone/);
        expect(parentPulseProblem(withSummary("Con học tốt, Ba mẹ xem thêm ở moovpark.com nhé."), base)).toMatch(/links/);
        expect(parentPulseProblem(withSummary("Con học tốt, Ba mẹ gửi [phone] nhé."), base)).toMatch(/phone/);
        expect(parentPulseProblem(withSummary("Con đã xong STAGE này."), base)).toMatch(/field names/);
        expect(parentPulseProblem(withSummary("Con có score_percent cao."), base)).toMatch(/field names/);
    });

    it("không so sánh, không hứa, không trách, không dán nhãn, không nói đỗ/trượt hay có chứng chỉ", () => {
        expect(parentPulseProblem(withSummary("Con đạt 85%, cao hơn trung bình."), base)).toMatch(/compare/);
        expect(parentPulseProblem(withSummary("Your child scored above the class average.", goodEn), en)).toMatch(/compare/);
        expect(parentPulseProblem(withSummary("Con chắc chắn sẽ giỏi lập trình."), base)).toMatch(/promise/);
        expect(parentPulseProblem(withSummary("Ba mẹ đảm bảo con sẽ đỗ."), base)).toMatch(/promise/);
        expect(parentPulseProblem(withSummary("Trung tâm cam kết con sẽ giỏi lập trình."), base)).toMatch(/promise/);
        expect(parentPulseProblem(withSummary("Thầy cô cam kết giúp con đạt điểm cao."), base)).toMatch(/promise/);
        expect(parentPulseProblem(withSummary("Trung tâm cam kết với Ba mẹ rằng con sẽ thành thạo lập trình."), base)).toMatch(/promise/);
        expect(parentPulseProblem(withSummary("Chúng tôi cam kết: con sẽ hoàn thành khoá học."), base)).toMatch(/promise/);
        expect(parentPulseProblem(withSummary("Trung tâm cam kết là con sẽ tiến bộ."), base)).toMatch(/promise/);
        expect(parentPulseProblem(withSummary("Chúng tôi cam kết mang lại kết quả tốt nhất cho con."), base)).toMatch(/promise/);
        // Đêm 25/12: lời khen "sự cam kết với lộ trình học tập" (2/6 lượt ca không có bài) bị bắt nhầm, cả hai lượt hỏng → 422.
        expect(parentPulseProblem(withSummary('Con đã kiên trì đi hết "Bài 2: Vòng lặp", thể hiện sự cam kết với lộ trình học tập.'), base)).toBeNull();
        expect(parentPulseProblem(withSummary('Sự cam kết giúp con hoàn thành "Bài 2: Vòng lặp".'), base)).toBeNull();
        expect(parentPulseProblem(withSummary("Con làm tốt hơn so với học sinh khác."), base)).toMatch(/compare/);
        expect(parentPulseProblem(withSummary("Điểm của con cao hơn điểm trung bình."), base)).toMatch(/compare/);
        // Live 16/12: so với chính con, "nắm chắc chắn", "để đảm bảo con hiểu" không phải so sánh hay hứa hẹn.
        expect(parentPulseProblem(withSummary('Con tiến bộ rõ so với các bài trước ở "Bài 2: Vòng lặp".'), base)).toBeNull();
        expect(parentPulseProblem(withSummary('Ba mẹ cùng con làm lại "Bài 2: Vòng lặp" để con nắm chắc chắn hơn.'), base)).toBeNull();
        expect(parentPulseProblem(withSummary('Ba mẹ xem lại "Bài 2: Vòng lặp" với con để đảm bảo con hiểu cách lặp.'), base)).toBeNull();
        // Review 16/12: "tự kỷ luật" không phải nhãn bệnh, "nhỏ bé" không phải gọi con là "bé", mục tiêu "để đạt chứng chỉ" không phải khẳng định đã có.
        expect(parentPulseProblem(withSummary('Con thể hiện tính tự kỷ luật tốt ở "Bài 1: Làm quen với Scratch".'), base)).toBeNull();
        expect(parentPulseProblem(withSummary('Từ những bước nhỏ bé ở "Bài 1: Làm quen với Scratch", con đã tiến bộ.'), base)).toBeNull();
        expect(parentPulseProblem(withSummary("Ba mẹ cùng con ôn phần \"Nghe\" để chuẩn bị đạt chứng chỉ.", goodExam), { ...exam, milestone: "CERT" })).toBeNull();
        expect(parentPulseProblem(withSummary("Con có dấu hiệu tự kỷ."), base)).toMatch(/medical/);
        expect(parentPulseProblem(withSummary("Con còn lười làm bài."), base)).toMatch(/blame/);
        expect(parentPulseProblem(withSummary("Con còn kém phần tính nhẩm."), base)).toMatch(/blame/);
        expect(parentPulseProblem(withSummary("Bài làm của con còn tệ."), base)).toMatch(/blame/);
        // Thuật ngữ, không phải chê (đêm 25/12: "tiền tệ" làm cả hai lượt hỏng → 422).
        expect(parentPulseProblem(withSummary('Con làm tốt "Bài 2: Vòng lặp" và các chủ đề về đo lường và tiền tệ.'), base)).toBeNull();
        expect(parentPulseProblem(withSummary('Con đọc đúng giờ kém trên đồng hồ và tìm được hai số hơn kém nhau ở "Bài 2: Vòng lặp".'), base)).toBeNull();
        expect(parentPulseProblem(withSummary('Con tìm được hai số kém nhau ở "Bài 2: Vòng lặp".'), base)).toBeNull();
        // Lời nhắn làm lại nêu đúng chữ bị bắt để model biết sửa chỗ nào.
        expect(parentPulseProblem(withSummary("Bài làm của con còn tệ."), base)).toMatch(/you wrote "tệ"/);
        expect(parentPulseProblem(withSummary("Your child failed the loops lesson.", goodEn), en)).toMatch(/blame/);
        expect(parentPulseProblem(withSummary("Con có dấu hiệu tăng động."), base)).toMatch(/medical/);
        expect(parentPulseProblem(withSummary("Con đã nhận chứng chỉ của khoá."), { ...exam, milestone: "CERT" })).toMatch(/certificate/);
        expect(parentPulseProblem(withSummary("Your child passed the final exam.", goodEn), { ...en, milestone: "CERT" })).toMatch(/certificate/);
    });

    it("giới hạn hợp đồng: summary ≤ 2000, strengths 1–3, next_steps 1–2, mỗi mục ≤ 300", () => {
        expect(parentPulseProblem(withSummary(""), base)).toMatch(/summary is empty/);
        expect(parentPulseProblem(withSummary("ơ".repeat(2001)), base)).toMatch(/exceeds 2000/);
        expect(parentPulseProblem({ ...good, strengths: [] }, base)).toMatch(/1 to 3/);
        expect(parentPulseProblem({ ...good, strengths: Array(4).fill(good.strengths[0]) }, base)).toMatch(/1 to 3/);
        expect(parentPulseProblem({ ...good, next_steps: Array(3).fill(good.next_steps[0]) }, base)).toMatch(/1 or 2/);
        expect(parentPulseProblem({ ...good, next_steps: [""] }, base)).toMatch(/not be empty/);
        expect(parentPulseProblem({ ...good, next_steps: [`Ba mẹ cùng con ${"ô".repeat(300)}`] }, base)).toMatch(/under 300/);
    });
});

describe("POST /api/moov-app/parent-pulse", () => {
    it("401 khi thiếu service key", async () => {
        expect((await post(base, {})).statusCode).toBe(401);
    });

    it("400 cho field thiếu/lạ, mốc/ngôn ngữ lạ, số ngoài khoảng, quá trần, tên trống, điểm vượt điểm tối đa", async () => {
        const lesson = base.lessons![0]!;
        const bad: object[] = [
            { ...base, milestone: undefined },
            { ...base, milestone: "WEEK" },
            { ...base, language: "fr" },
            { ...base, student_name: "Minh" },
            { ...base, course_title: "   " },
            { ...base, course_title: "a".repeat(301) },
            { ...base, lessons: [{ ...lesson, score_percent: 101 }] },
            { ...base, lessons: [{ ...lesson, attempts: -1 }] },
            { ...base, lessons: [{ ...lesson, hints: 1.5 }] },
            { ...base, lessons: [{ ...lesson, extra: 1 }] },
            { ...base, lessons: Array(61).fill(lesson) },
            { ...exam, exam_sections: Array(21).fill(exam.exam_sections![0]) },
            { ...exam, exam_sections: [{ name: "Đọc", points_earned: 8, points_possible: 0 }] },
            { ...base, buddy_questions: -2 },
        ];
        for (const payload of bad) {
            const r = await post(payload);
            expect([r.statusCode, r.json().error.code], JSON.stringify(payload).slice(0, 120)).toEqual([400, "INVALID_REQUEST"]);
        }
        const over = await post({ ...exam, exam_sections: [{ name: "Đọc", points_earned: 11, points_possible: 10 }] });
        expect([over.statusCode, over.json().error.code]).toEqual([400, "INVALID_REQUEST"]);
        expect(over.json().error.message).toMatch(/points_earned/);
    });

    it("200 tiếng Việt và tiếng Anh, đúng hợp đồng và trần", async () => {
        for (const input of [base, en, exam, { ...en, milestone: "CERT", lessons: [], exam_sections: [] }] as ParentPulseRequestT[]) {
            const r = await post(input);
            expect(r.statusCode).toBe(200);
            const body = r.json();
            expect(Object.keys(body).sort()).toEqual(["meta", "next_steps", "strengths", "summary"]);
            expect(body.meta).toMatchObject({ model: "mock", prompt_version: "parent-pulse-v1" });
            expect(body.summary.length).toBeLessThanOrEqual(2000);
            expect(body.strengths.length).toBeGreaterThanOrEqual(1);
            expect(body.strengths.length).toBeLessThanOrEqual(3);
            expect(body.next_steps.length).toBeGreaterThanOrEqual(1);
            expect(body.next_steps.length).toBeLessThanOrEqual(2);
            expect(parentPulseProblem(body, input)).toBeNull();
        }
    });

    it("trường có thể rỗng nhận cả vắng lẫn null", async () => {
        const { stage_title: _s, exam_sections: _e, buddy_questions: _b, ...rest } = base;
        expect((await post(rest)).statusCode).toBe(200);
        expect((await post({ ...base, stage_title: null, lessons: null, exam_sections: null, buddy_questions: null })).statusCode).toBe(200);
        expect((await post({ ...base, stage_title: "", lessons: [{ title: "Bài đọc", passed: true, attempts: 1, hints: 0 }] })).statusCode).toBe(200);
        expect((await post({ ...base, lessons: [{ title: "Bài đọc", passed: true, score_percent: null, attempts: 1, hints: 0 }] })).statusCode).toBe(200);
    });

    it("lượt đầu hỏng (mã trường, quá trần) → lượt sửa đạt", async () => {
        for (const marker of ["[pp-bad]", "[pp-long]", "[pp-four]"]) {
            const r = await post({ ...base, course_title: `${marker} Lập trình` });
            expect(r.statusCode, marker).toBe(200);
            expect(r.json().meta.prompt_tokens, marker).toBe(2400);
        }
    });

    it("hai lượt đều hỏng → 422 PARENT_PULSE_INVALID, log không có tên bài hay chữ nhận xét", async () => {
        const warn = vi.spyOn(logger, "warn");
        const secret = "Bài bí mật của cô Hằng";
        const r = await post({ ...base, course_title: "[pp-always-bad] Lập trình", lessons: [{ title: secret, passed: true, score_percent: 97, attempts: 1, hints: 0 }] });
        expect(r.statusCode).toBe(422);
        expect(r.json()).toEqual({ error: PARENT_PULSE_INVALID });
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).not.toContain(secret);
        expect(logged).not.toContain("Con đã học");
        expect(logged).toContain("output_chars");
        warn.mockRestore();
        await expect(writeParentPulse({ ...base, course_title: "[pp-always-bad]" })).rejects.toMatchObject({ status: 422 });
    });

    it("luồng thành công không ghi tên bài vào log", async () => {
        const spies = [vi.spyOn(logger, "info"), vi.spyOn(logger, "warn"), vi.spyOn(logger, "error")];
        expect((await post(base)).statusCode).toBe(200);
        for (const spy of spies) {
            expect(JSON.stringify(spy.mock.calls)).not.toContain("Vòng lặp");
            spy.mockRestore();
        }
    });
});

import { describe, expect, it } from "vitest";
import { buildActivityMessages, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";
import { topicFacts } from "../src/evaluation/vi-word-banks.js";

const input = (over: Partial<ActivityGenerateRequestT>) => ({
    requested_type: "CONTENT", lesson_kind: "STANDARD", subject: "Tiếng Việt", level: "Lớp 2", learner_age: 7, instruction_language: "vi", content_language: "vi",
    topic: "Quy tắc viết c, k, q", objective: null, instructions: null, source: null, ...over,
}) as ActivityGenerateRequestT;
const asks = (over: Partial<ActivityGenerateRequestT>) => /must agree with these facts/.test(String(buildActivityMessages(input(over)).at(-1)!.content));

describe("kiến thức Tiếng Việt AI hay dạy sai: c/k/q, g/gh, ng/ngh, họ hàng (đo 27/12)", () => {
    const kind = (topic: string) => (topicFacts(topic) === null ? null : topicFacts(topic)!.includes("relatives") ? "họ hàng" : "chữ");
    it("nhận chủ đề có dấu, không dấu; không nhận đơn vị, vitamin", () => {
        for (const topic of ["Quy tắc viết c, k, q", "quy tac viet g gh ng ngh", "Âm q, qu", "c/k/q", "C K Q", "Bài 5: c, k, q", "Ôn tập c, k, q", "Điền c, k hoặc q", "dien c k q", "Khi nào dùng c, k, q", "Cách dùng c và k", "Âm qu",
            "Âm ngh", "Khi nào dùng ngh", "Gh gh, Nh nh", "Chữ c, k, q", "Viết c, k hay q?", "Tuần 5: c k q", "c, k, q lớp 2", "viết đúng c/k/q"]) expect(kind(topic), topic).toBe("chữ");
        for (const topic of ["Từ ngữ về gia đình", "Gia   đình em", "ho hang nha em", "Họ nội họ ngoại", "Cách xưng hô với cô, dì, chú, bác", "co di chu bac", "Từ chỉ người thân", "Bà nội, bà ngoại", "Chú thím, cậu mợ"]) expect(kind(topic), topic).toBe("họ hàng");
        for (const topic of ["Vitamin C và K", "Đổi độ C sang K", "Âm k", "Tập đọc: Cây bàng", "", "Tập viết chữ hoa: Q, C", "Chữ hoa C, K", "Bảng chữ cái a, b, c, d, đ, e, g, h, i, k", "Viết đoạn văn về vitamin C và K",
            "Viết thư cho bạn C và bạn K", "Đọc nốt C, G", "Viết công thức Q = mc(t2 - t1)", "Tả kho hàng của bác Ba", "ta kho hang", "cho hang xom", "Em co di choi", "Đại từ xưng hô", "Tả chú bác sĩ", "chu bac ho",
            "ho noi gi ve em", "ho ngoai troi"]) expect(kind(topic), topic).toBeNull();
    });

    it("chỉ môn Tiếng Việt, khoá tiếng Việt, không có tài liệu", () => {
        expect(asks({ topic: "Từ ngữ về gia đình, họ hàng" })).toBe(true);
        expect(asks({ topic: "Âm q, qu", requested_type: "MCQ" })).toBe(true);
        expect(asks({ topic: "Từ ngữ về gia đình", subject: "Tiếng Anh" })).toBe(false);
        expect(asks({ topic: "Từ ngữ về gia đình", content_language: "en" })).toBe(false);
        expect(asks({ topic: "Từ ngữ về gia đình", source: { kind: "TEXT", text: "Bài đọc: gia đình em có bốn người." } as ActivityGenerateRequestT["source"] })).toBe(false);
    });

    it("luật và ví dụ của mỗi chữ đúng; chỉ nêu các chữ chủ đề hỏi", () => {
        const rules = (topic: string) => [...topicFacts(topic)!.matchAll(/(\p{L}+) is written before ([^(]+) \(([^)]+)\)/gu)].map((m) => [m[1]!, m[2]!.split(", "), m[3]!.split(", ")] as const);
        expect(rules("Quy tắc viết c, k, q").map(([x]) => x)).toEqual(["k", "c"]);
        expect(rules("Quy tắc viết g, gh, ng, ngh").map(([x]) => x)).toEqual(["gh", "g", "ngh", "ng"]);
        for (const [letter, vowels, words] of [...rules("Quy tắc viết c, k, q"), ...rules("Quy tắc viết g, gh, ng, ngh")]) {
            const front = ["k", "gh", "ngh"].includes(letter);
            for (const v of vowels) expect(/^[iey]$/.test(v.normalize("NFD")[0]!), `${letter} + ${v}`).toBe(front);
            for (const w of words) {
                expect(/^(?:ngh|ng|gh|gi|g|k|c)/.exec(w)?.[0], w).toBe(letter);
                expect(/[iey]/.test(w.slice(letter.length).normalize("NFD")[0]!), w).toBe(front);
            }
        }
        const q = topicFacts("Âm q, qu")!;
        expect(/"quờ" \(([^)]+)\)/.exec(q)![1]!.split(", ").every((w) => w.startsWith("qu"))).toBe(true);
        expect(q).not.toMatch(/is written before|"cuốc"/);
        expect(topicFacts("Quy tắc viết c, k, q")).toContain('("cuốc", "quốc")');
    });

    it("họ hàng: chỉ cách gọi mọi miền đều đúng", () => {
        const facts = topicFacts("Từ ngữ về gia đình")!;
        for (const line of ["ông bà nội là bố mẹ của bố", "ông bà ngoại là bố mẹ của mẹ", "bác là anh của bố", "chú là em trai của bố", "cô là em gái của bố", "cậu là em trai của mẹ", "dì là em gái của mẹ", "thím là vợ của chú", "mợ là vợ của cậu"]) expect(facts).toContain(line);
        // Chị của bố, chồng của dì: mỗi miền gọi một kiểu.
        expect(facts).not.toMatch(/dượng|chị của/);
    });

    it("bài đã có kho âm đầu (c/k) thì không kèm thêm", () => {
        const turn = String(buildActivityMessages(input({ topic: "Phân biệt c/k", requested_type: "FILL_BLANK" })).at(-1)!.content);
        expect(turn).toContain("spelling_bank");
        expect(turn).not.toContain("must agree with these facts");
    });
});

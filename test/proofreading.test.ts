import { describe, expect, it } from "vitest";
import { buildActivityMessages, distinctTitle, toActivity, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";
import { printProof, proofLesson } from "../src/evaluation/proofreading.js";

const input = (topic: string, over: Partial<ActivityGenerateRequestT> = {}) => ({
    requested_type: "FILL_BLANK", lesson_kind: "STANDARD", subject: "English (foreign language)", level: "A1 Movers", learner_age: 9, instruction_language: "vi", content_language: "en",
    topic, objective: null, instructions: null, source: null, ...over,
}) as ActivityGenerateRequestT;
const blanks = (...answers: string[]) => answers.map((a) => ({ answers: [a], caseSensitive: false }));
const print = (text: string, ...answers: string[]) => {
    const b = blanks(...answers);
    return { text: printProof(text, b).split("\n\n")[1]!.split("\n"), blanks: b };
};

describe("bài điền sửa chữ viết hoa, dấu câu (Explorer A1, 28/12)", () => {
    it("nhận ra chủ đề; bài bảng chữ cái, dấu phẩy, môn khác thì không", () => {
        for (const t of ["Correcting capitalization and punctuation in simple sentences", "Capital letters and full stops", "Sửa lỗi viết hoa và dấu câu", "sua loi viet hoa", "Viết hoa đầu câu", "Question marks", "Sửa lỗi chữ hoa", "viết in hoa", "Capitalised words", "Full-stop and capital-letters", "dấu hỏi chấm"]) expect(proofLesson(t, ""), t).toBe(true);
        for (const t of ["Fill in the missing capital letters of the alphabet", "Capital letters and commas", "Capital cities of Europe", "Countries and capitals", "Dấu chấm và phẩy", "dau cham phay", "Capital letters A-Z", "Capital letters Aa Bb Cc", "Small and capital letters", "Trạng từ đứng đầu câu", "Từ để hỏi đứng đầu câu", "Hội thoại hỏi chăm sóc sức khoẻ", "Phân biệt chữ hoa, chữ thường", "Past simple", "Speech marks and punctuation"]) expect(proofLesson(t, ""), t).toBe(false);
        const turn = (i: ActivityGenerateRequestT) => String(buildActivityMessages(i).at(-1)!.content);
        expect(turn(input("Capital letters and full stops"))).toContain("practises correcting capital letters");
        expect(turn(input("Capital letters and full stops", { requested_type: "MCQ" }))).not.toContain("practises correcting");
        expect(turn(input("Viết hoa tên riêng", { content_language: "vi", subject: "Tiếng Việt" }))).not.toContain("practises correcting");
    });

    it("in lại từng dòng, chấm phân biệt chữ hoa, chỉ để một lỗi trong câu", () => {
        const r = print("Correct the sentences.\n1. we play football on sunday → {{1}}\n- Where do you live → Missing mark: {{2}}\nMy sister doesnt like milk. ({{3}})\ni live in London. | {{4}}", "Sunday", "?", "doesn't", "I");
        expect(r.text).toEqual(["1. We play football on sunday. → Correct word: {{1}}", "2. Where do you live → Missing mark: {{2}}", "3. My sister doesnt like milk. → Correct word: {{3}}", "4. i live in London. → Correct word: {{4}}"]);
        expect(r.blanks).toEqual([{ answers: ["Sunday", "Sunday."], caseSensitive: true }, { answers: ["?"], caseSensitive: true }, { answers: ["doesn't"], caseSensitive: true }, { answers: ["I"], caseSensitive: true }]);
        expect(print("my name is sam. → {{1}}", "My").text).toEqual(["1. my name is Sam. → Correct word: {{1}}"]);
        expect(print("what time is it → {{1}}", "What").text).toEqual(["1. what time is it? → Correct word: {{1}}"]);
    });

    it("không tự sửa mất lỗi đang hỏi, không thêm lỗi thứ hai (review 28/12)", () => {
        const one = (s: string, answer: string) => print(`${s} → {{1}}`, answer).text[0]!.replace(/^1\. (.*) → Correct word: \{\{1\}\}$/, "$1");
        for (const [s, a] of [["i'm happy today.", "I'm"], ["This is tom's bag.", "Tom's"], ["I know i'm late.", "I'm"], ["We like monday's lesson.", "Monday's"], ["im happy.", "I'm"], ["I think i can swim.", "I"]] as const) expect(one(s, a)).toBe(s);
        expect(one("my name is tom and i'm nine.", "My")).toBe("my name is Tom and I'm nine.");
        // Dấu cuối câu model quên hay viết sai.
        for (const [s, a, end] of [["Whats your name", "What's", "?"], ["Dont you like milk", "Don't", "?"], ["May i go out", "I", "?"], ["When it rains i stay at home", "I", "."], ["Do your homework on monday", "Monday", "."], ["may is my favourite month", "May", "."], ["Have a nice day ben", "Ben", "."], ["Is this toms bag.", "Tom's", "?"]] as const) expect(one(s, a).at(-1), s).toBe(end);
        // Dòng hai câu: dấu theo câu cuối, dấu đúng thì giữ.
        for (const [s, a] of [["How are you? i am fine.", "I"], ["Where is ben? He is at school.", "Ben"], ["My name is tom. What is your name?", "Tom"], ["This is nice, isnt it?", "isn't"], ["we live in Viet Nam.", "We"]] as const) expect(one(s, a)).toBe(s);
        expect(print("My name is Tom. What is your name → {{1}}\nWhere is Ben? He is at school → {{2}}", "?", ".").text).toHaveLength(2);
        for (const [s, a] of [["I love summer.", "Summer"], ["My mum is here.", "Mum"]] as const) expect(() => print(`${s} → {{1}}`, a), s).toThrow(/stays in small letters/);
        expect(one("a) We speak english.", "English")).toBe("We speak english.");
        for (const [s, a] of [["Where do you live", "."], ["I live in Hanoi", "?"]] as const) expect(() => print(`${s} → {{1}}`, a), s).toThrow(/at the end, not/);
        expect(print("What a nice day → {{1}}", ".").text).toHaveLength(1);
        for (const [s, a] of [["We go to school on Monday.", "we"], ["We go to school on Monday.", "monday"]] as const) expect(() => print(`${s} → {{1}}`, a), s).toThrow(/needs a capital letter/);
    });

    it("dòng không có đúng một lỗi sửa được thì báo model", () => {
        // Lỗi thật trên prod: ô ở cuối câu mà đáp án là chữ đầu câu; ô khoét giữa câu.
        expect(() => print("we walked along the beach {{1}}", "sand")).toThrow(/does not contain the word/);
        expect(() => print("{{1}} is my favourite day of the week.", "Sunday")).toThrow(/its sentence first/);
        expect(() => print("We play on Sunday. → {{1}}", "Sunday")).toThrow(/written correctly/);
        expect(() => print("Where do you live? → {{1}}", "?")).toThrow(/already ends with a mark/);
        expect(() => print("We have milk eggs and bread. → {{1}}", ",")).toThrow(/not a full stop/);
        expect(() => print("Where do you live → {{1}}\nWe went home", "?", ".")).toThrow(/1 items but blanks has 2/);
        const long = `${" ".repeat(900)}{{1}}`;
        const t0 = Date.now();
        expect(() => print(long, "?")).toThrow();
        expect(Date.now() - t0).toBeLessThan(200);
    });

    it("qua trọn bước dựng bài, kể cả khi có tài liệu không chứa đáp án", () => {
        const raw = { title: "Fix the Mistakes", text: "We play football on sunday. → {{1}}\nMy aunt lives in london. → {{2}}\ni like milk. → {{3}}\nwe are happy. → {{4}}", blanks: blanks("Sunday", "London", "I", "We"), explanation: "Days, places and I take a capital letter." };
        const a = toActivity(input("Correcting capitalization and punctuation", { source: { kind: "TEXT", text: "Sunday is my favourite day. I like milk. We walked along the beach." } } as never), raw);
        expect((a.content as { text: string }).text).toBe("Each sentence has one mistake. Write the correct word or the missing mark.\n\n1. We play football on sunday. → Correct word: {{1}}\n2. My aunt lives in london. → Correct word: {{2}}\n3. i like milk. → Correct word: {{3}}\n4. we are happy. → Correct word: {{4}}");
    });
});

describe("tên bài trùng bài đã có trong bài học", () => {
    const job = "Use short sentences. The source is one excerpt (part 1 of 2) of a longer document: write the activity about THIS excerpt only. These activities already exist in this set, so pick a DIFFERENT topic and a different title: Past Ability: Could; Who or Which?; Past Ability: Could (2); Is it 5 o'clock.";
    it("thêm số; tên mới, lời giáo viên không có danh sách thì giữ", () => {
        expect(distinctTitle("past ability: could", job)).toBe("past ability: could (3)");
        expect(distinctTitle("Who or Which?", job)).toBe("Who or Which? (2)");
        expect(distinctTitle("Is it 5 o'clock", job)).toBe("Is it 5 o'clock (2)");
        expect(distinctTitle("Past Ability", job)).toBe("Past Ability");
        expect(distinctTitle("Who or Which?", "Title: Who or Which?")).toBe("Who or Which?");
        expect(distinctTitle("Fix it", null)).toBe("Fix it");
    });
    it("bài trả về mang tên mới", () => {
        const a = toActivity(input("Jobs", { instructions: job }), { title: "Who or Which?", text: "A nurse is a person {{1}} helps sick people.", blanks: blanks("who"), explanation: "Use who for people." });
        expect(a.title).toBe("Who or Which? (2)");
    });
});

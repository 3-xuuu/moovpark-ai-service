import { describe, expect, it, vi } from "vitest";
import { streamChat } from "../src/llm/gateway.js";
import { buildActivityMessages, disputedOptions, toActivity, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";
import { fixStressQuestion } from "../src/evaluation/en-stress.js";
import { STRESS_WORDS } from "../src/evaluation/en-stress-words.js";

vi.mock("../src/llm/gateway.js", async (original) => ({ ...(await original<object>()), streamChat: vi.fn(() => Promise.reject(new Error("không được gọi AI"))) }));

const input = (type: string, over: Partial<ActivityGenerateRequestT> = {}) => ({
    requested_type: type, lesson_kind: "STANDARD", subject: "Tiếng Anh", level: null, learner_age: 15, instruction_language: "vi", content_language: "en",
    topic: "word stress", objective: null, instructions: null, source: null, ...over,
}) as ActivityGenerateRequestT;
/** "*banana" = lựa chọn đánh dấu đúng. */
const options = (...texts: string[]) => texts.map((t) => ({ text: t.replace(/^\*/, ""), correct: t.startsWith("*") }));
const show = (os: { text: string; correct: boolean }[]) => os.map((o) => `${o.correct ? "*" : ""}${o.text}`);
const at = (word: string) => Object.entries(STRESS_WORDS).filter(([, words]) => words.split(" ").includes(word.toLowerCase())).map(([key]) => Number(key[0]))[0];

describe("trọng âm tiếng Anh tra từ điển (prod 27/12)", () => {
    const second = "Which word has the **main stress** on the **second syllable**?";
    const odd = "Choose the word whose main stress falls on a different syllable from the others.";
    const fix = (question: string, ...texts: string[]) => fixStressQuestion(question, options(...texts), false, () => 0);

    it("bảng từ: mỗi từ một chỗ nhấn, đúng như sách; từ hai cách nhấn thì không có", () => {
        const all = Object.values(STRESS_WORDS).flatMap((w) => w.split(" "));
        expect(new Set(all).size).toBe(all.length);
        const known = { computer: 2, banana: 2, museum: 2, second: 1, baseball: 1, lightweight: 1, infrastructure: 1, circulation: 3, renovations: 3, overcome: 3, sightseeing: 1, engineer: 3, japanese: 3, university: 3, photograph: 1, photography: 2, hospital: 1, communication: 4, vegetable: 1 };
        for (const [word, stress] of Object.entries(known)) expect(at(word), word).toBe(stress);
        // Quy tắc sách dạy: trọng âm ngay trước -tion, -ic, -ity, -logy, -ical.
        const before = (suffix: RegExp, back: number, except: string[]) => Object.entries(STRESS_WORDS).flatMap(([key, words]) =>
            words.split(" ").filter((w) => suffix.test(w) && !except.includes(w) && !key.slice(2).split(",").some((n) => Number(key[0]) === Number(n) - back)));
        expect(before(/(?:tion|sion|cian)s?$/, 1, ["television", "televisions", "workstation", "playstation"])).toEqual([]);
        expect(before(/ics?$/, 1, ["politics", "arabic", "rhetoric", "lunatic", "arsenic", "heretic", "heretics"])).toEqual([]);
        expect(before(/...it(?:y|ies)$/, 2, ["fruity"])).toEqual([]);
        expect(before(/logy$|graphy$|ical$/, 2, [])).toEqual([]);
        for (const word of ["record", "present", "magazine", "magazines", "locate", "located", "weekend", "address", "aluminium", "refugee", "researcher", "vaccines", "diagnose", "premier", "underwater", "temporarily", "picturesque", "controversy"]) expect(at(word), word).toBeUndefined();
    });

    it("câu đúng thì giữ nguyên các từ, lời giải viết lại theo từ điển", () => {
        expect(fix(second, "family", "*banana", "teacher", "elephant")).toEqual({
            question: second, options: options("family", "*banana", "teacher", "elephant"),
            explanation: "Main stress on the first syllable: family, teacher, elephant. Main stress on the second syllable: banana.",
        });
        expect(fixStressQuestion("Từ nào có trọng âm rơi vào âm tiết thứ hai?", options("happy", "*begin", "water", "table"), true, () => 0)?.explanation)
            .toBe("Trọng âm rơi vào âm tiết thứ nhất: happy, water, table. Trọng âm rơi vào âm tiết thứ hai: begin.");
    });

    it('"các từ sau", "các từ dưới đây" không phải đếm từ cuối lên', () => {
        for (const question of ["Trong các từ sau, từ nào có trọng âm rơi vào âm tiết thứ hai?", "Từ nào trong các từ dưới đây có trọng âm rơi vào âm tiết thứ hai?"]) expect(fix(question, "happy", "*begin", "water", "table"), question).not.toBeNull();
    });

    it("hai từ cùng đúng → thay từ thừa; đánh dấu sai → chuyển dấu; không từ nào đúng → thay từ đánh dấu", () => {
        const two = fix(second, "family", "*banana", "teacher", "computer")!;
        expect(show(two.options).slice(0, 3)).toEqual(["family", "*banana", "teacher"]);
        expect(at(two.options[3]!.text)).toBe(1);
        expect(show(fix(second, "*family", "banana", "teacher", "elephant")!.options)).toEqual(["family", "*banana", "teacher", "elephant"]);
        const none = fix(second, "family", "*hospital", "teacher", "elephant")!;
        expect(none.options.map((o) => at(o.text))).toEqual([1, 2, 1, 1]);
        expect(none.options[1]!.correct).toBe(true);
    });

    it("từ khác loại: đúng một từ nhấn khác, đủ 4 lựa chọn", () => {
        expect(show(fix(odd, "beautiful", "*beginning", "computer", "tomorrow")!.options)).toEqual(["*beautiful", "beginning", "computer", "tomorrow"]);
        const padded = fix(odd, "*photograph", "biology")!;
        expect(padded.options.map((o) => at(o.text))).toEqual([1, 2, 2, 2]);
        const mixed = fix(odd, "*happy", "begin", "engineer", "decide")!;
        expect(show(mixed.options).slice(0, 2)).toEqual(["*happy", "begin"]);
        expect(mixed.options.map((o) => at(o.text))).toEqual([1, 2, 2, 2]);
        expect(new Set(padded.options.map((o) => o.text)).size).toBe(4);
        const same = fix(odd, "*begin", "decide", "agree", "forget")!;
        expect(same.options.map((o) => at(o.text))).toEqual([1, 2, 2, 2]);
    });

    it("từ không tra được, sai số âm tiết đề nêu → thay, giữ chữ hoa đầu và sửa cả chỗ đề chép lại", () => {
        const syllables = fix("Which of these two-syllable words has the stress on the **first** syllable?", "Explain", "Arrive", "Computer", "*Mother")!;
        expect(show(syllables.options)).toEqual(["Explain", "Arrive", "Begin", "*Mother"]);
        const listed = fix(`${odd} 1. kindness 2. zzyzx 3. sadness 4. happiness`, "kindness", "*zzyzx", "sadness", "happiness")!;
        expect(at(listed.options[1]!.text)).toBe(2);
        expect(listed.question).toContain(`2. ${listed.options[1]!.text} 3.`);
    });

    it("danh từ, động từ cùng mặt chữ: biết nhờ từ loại ghi kèm; không ghi thì coi như không tra được", () => {
        const four = ["record (noun)", "present (n)", "object (danh từ)", "*import (verb)"];
        expect(show(fix("Which word has a different stress pattern from the others?", ...four)!.options)).toEqual(four);
        expect(at(fix(second, "record", "*banana", "teacher", "happy")!.options[0]!.text)).toBe(1);
        const viet = ["record (danh từ)", "present (tính từ)", "*import (động từ)", "object (danh từ)"];
        expect(show(fix(second, ...viet)!.options)).toEqual(viet);
    });

    it("chữ của lựa chọn nằm trong chính câu hỏi thì câu hỏi giữ nguyên; giáo viên dặn số lựa chọn thì không thêm", () => {
        const question = "Which word has a different stress pattern from the others?";
        expect(fix(question, "*different", "hospital", "animal", "holiday")!.question).toBe(question);
        const listed = fix(`${question} different, hospital, animal, holiday`, "*different", "hospital", "animal", "holiday")!;
        expect(listed.question.startsWith(question)).toBe(true);
        for (const o of listed.options) expect(listed.question.slice(question.length)).toContain(o.text);
        expect(fixStressQuestion(odd, options("*photograph", "biology", "banana"), false, () => 0, 0)!.options).toHaveLength(3);
        const three = { title: "Stress", question: odd, multiple: false, explanation: "x is different.", options: options("*photograph", "biology", "banana") };
        expect((toActivity(input("MCQ", { instructions: "moi cau 3 lua chon" }), three, () => 0).content as { options: unknown[] }).options).toHaveLength(3);
    });

    it("không phải câu hỏi từ nào nhấn ở đâu → null", () => {
        for (const question of ["Minh feels stressed before exams. Which feeling is different from the others?", "Which word has a different meaning from 'stressed'?", "Which word is a different cause of teen stress?", "Which word is different in meaning from the word 'stress'?", "Which word is different from the word **stress**?"]) {
            expect(fix(question, "worried", "nervous", "*happy", "anxious"), question).toBeNull();
        }
        for (const question of ["Từ nào có trọng âm rơi vào âm tiết thứ ba từ cuối lên?", "Từ nào có trọng âm rơi vào âm tiết thứ ba từ cuối?", "Từ nào có trọng âm rơi vào âm tiết thứ hai tính từ cuối lên?", "Which word has the main stress on the third syllable from the end?", "Which word has secondary stress on the first syllable?", "Từ nào có trọng âm phụ ở âm tiết thứ nhất?", "Từ nào có trọng âm ở âm tiết thứ hai, đếm từ phải sang?", "Counting backwards, which word has the stress on the third syllable?"]) {
            expect(fix(question, "*ability", "computer", "banana", "musician"), question).toBeNull();
        }
        for (const question of ["Which word is a different cause of stress?", "Which word does NOT have the stress on the first syllable?", "Which syllable is stressed in the word hospital?",
            "In which word does the stress shift to the second syllable when it is used as a verb?", "Three words have the stress on the first syllable. Which one is different?", "Từ nào khác nghĩa với các từ còn lại?"]) {
            expect(fix(question, "family", "*banana", "teacher", "table"), question).toBeNull();
        }
        expect(fix(second, "pi", "*hos", "tal")).toBeNull();
        expect(fixStressQuestion(second, options("*banana", "*computer", "table"), false, () => 0)).toBeNull();
    });

    it("chỉ chạy ở môn ngôn ngữ; lựa chọn vẫn đủ id; sửa xong thì không hỏi AI kiểm nữa", async () => {
        const raw = { title: "Stress", question: second, multiple: false, explanation: "'Banana' is stressed on the second syllable, 'computer' on the third.", options: options("family", "*banana", "computer") };
        const made = toActivity(input("MCQ"), raw, () => 0.5).content as { options: { id: string; text: string; correct: boolean }[]; explanation: string };
        expect(made.options.map((o) => o.id)).toEqual(["a", "b", "c", "d"]);
        expect(made.options.filter((o) => at(o.text) === 2).map((o) => o.text)).toEqual([made.options.find((o) => o.correct)!.text]);
        expect(made.explanation).toMatch(/^Main stress on the first syllable/);
        expect(await disputedOptions(made, input("MCQ"), { promptTokens: 0, completionTokens: 0 })).toEqual([]);
        expect(streamChat).not.toHaveBeenCalled();
        expect((toActivity(input("MCQ", { subject: "Science" }), raw, () => 0.5).content as { explanation: string }).explanation).toBe(raw.explanation);
    });
});

describe("trắc nghiệm tiếng Anh: nhãn A–D và chữ in đậm (prod 27/12)", () => {
    const mcq = (question: string, explanation: string, ...texts: string[]) =>
        toActivity(input("MCQ", { topic: "find the error", content_language: /[à-ỹđ]/i.test(question) ? "vi" : "en" }), { title: /[à-ỹđ]/i.test(question) ? "Bài luyện tập" : "Practice", question, multiple: false, explanation, options: options(...texts) }, () => 0).content as { prompt: { markdown: string }[]; options: { text: string; correct: boolean }[]; explanation: string };

    it("lựa chọn là chữ cái chỉ vào đề: xếp A, B, C, D như nhãn trên nút", () => {
        expect(show(mcq("She (A) enjoys reading (B) novels and (C) to watch films in (D) her free time.", "Use watching.", "A", "B", "*C", "D").options)).toEqual(["A", "B", "*C", "D"]);
        expect(show(mcq("(A) She (B) go (C) home.", "Use goes.", "No error", "C", "*B", "A").options)).toEqual(["A", "*B", "C", "No error"]);
        expect(mcq("Which one is a fruit?", "An apple is a fruit.", "*apple", "car", "pen", "desk").options.map((o) => o.text)).not.toEqual(["apple", "car", "pen", "desk"]);
    });

    it('lời giải gọi "Option C" → chữ của lựa chọn đó', () => {
        const say = (explanation: string) => mcq("Which one is a fruit?", explanation, "*apple", "car", "pen", "desk").explanation;
        expect(mcq("Which word has the long sound?", "Option A has a short i.", "f**i**sh", "*t**i**me", "b**i**te").explanation).toBe('"fish" has a short i.');
        expect(say("Option A is a fruit. Options B, C and D are things.")).toBe('"apple" is a fruit. "car", "pen", "desk" are things.');
        const vi = toActivity(input("MCQ", { topic: "Từ chỉ quả", content_language: "vi" }), { title: "Từ chỉ quả", question: "Từ nào chỉ quả?", multiple: false, explanation: "Chọn đáp án A, còn phương án B và C là đồ vật.", options: options("*quả táo", "cái bàn", "cây bút") }, () => 0);
        expect(vi.content.explanation).toBe('Chọn "quả táo", còn "cái bàn", "cây bút" là đồ vật.');
        for (const same of ["You have the option a lot.", "Vitamin A is in fruit.", "Option E is not here."]) expect(say(same)).toBe(same);
        const loan = "Phương án A: trả 5 lần. Phương án B: trả 3 lần. Phương án nào rẻ hơn?";
        expect(mcq(loan, "Phương án B trả 3 lần nên rẻ hơn.", "*200 nghìn", "300 nghìn").explanation).toBe("Phương án B trả 3 lần nên rẻ hơn.");
        expect(mcq("(A) She (B) go (C) home.", "Option B needs goes.", "A", "*B", "C").explanation).toBe("Option B needs goes.");
    });

    it("chữ in đậm giữa từ: lựa chọn bỏ dấu sao, đề liệt kê các từ; app không gạch chân được nên nói in đậm", () => {
        const sound = mcq("Choose the word whose underlined part is pronounced differently.", "'Fish' has a short i.", "*f**i**sh", "t**i**me", "b**i**te", "l**i**ke");
        expect(sound.options.map((o) => o.text).sort()).toEqual(["bite", "fish", "like", "time"]);
        expect(sound.prompt[0]!.markdown).toMatch(/^Choose the word whose bold part is pronounced differently\.\n\n/);
        for (const word of ["f**i**sh", "t**i**me", "b**i**te", "l**i**ke"]) expect(sound.prompt[0]!.markdown).toContain(word);
        const listed = "Choose the word whose underlined part is different: h**o**me, d**o**g, n**o**se.";
        expect(mcq(listed, "'Dog' is short.", "h**o**me", "*d**o**g", "n**o**se").prompt[0]!.markdown).toBe(listed.replace("underlined", "bold"));
        expect(mcq(listed, "'Dog' is short.", "home", "*dog", "nose").prompt[0]!.markdown).toBe(listed.replace("underlined", "bold"));
        expect(() => mcq("Choose the word whose underlined part is pronounced differently.", "'Dog' is short.", "home", "*dog", "nose")).toThrow(expect.objectContaining({ soft: true, message: expect.stringContaining("no letters are marked") }));
        expect(() => mcq("Choose the word whose **underlined part** is pronounced differently.", "'Dog' is short.", "home", "*dog", "nose")).toThrow(expect.objectContaining({ soft: true }));
    });

    it("đề in đậm cả từ, cả cụm là đã đánh dấu; môn khác không đổi chữ gạch chân", () => {
        for (const question of ["Choose the question for the bold part: She goes to school **by bus**.", 'Phần in đậm trong câu "**Hôm qua**, em đi thăm bà." trả lời cho câu hỏi nào?', 'Chữ in đậm trong câu "Mẹ **nấu** cơm." là từ loại gì?', "Choose the word closest in meaning to the bold part: He **gave up** smoking.", "How is the bold part pronounced: watch**ed**?"]) {
            expect(mcq(question, /[à-ỹđ]/i.test(question) ? "Đáp án đúng ở đầu." : "Because.", ...(/[à-ỹđ]/i.test(question) ? ["*một", "hai", "ba"] : ["*one", "two", "three"])).prompt[0]!.markdown).toBe(question);
        }
        expect(mcq('Bộ phận được gạch chân trong câu "**Hôm qua**, em đi thăm bà." trả lời cho câu hỏi nào?', "Chỉ thời gian.", "*Khi nào?", "Ở đâu?").prompt[0]!.markdown).toMatch(/^Bộ phận được in đậm/);
        for (const [subject, word] of [["Tin học", "Để **gạch chân** chữ trong Word, em nhấn tổ hợp phím nào?"], ["Tiếng Việt", "Để **gạch chân** chữ trong Word, em nhấn tổ hợp phím nào?"], ["Tin học", "Muốn bỏ phần gạch chân của chữ **Hà Nội** trong Word, em nhấn phím nào?"]] as const) {
            const made = toActivity(input("MCQ", { subject, content_language: "vi", topic: "phím tắt" }), { title: "Phím tắt", question: word, multiple: false, explanation: "Ctrl + U là gạch chân.", options: options("*Ctrl + U", "Ctrl + B") }, () => 0);
            expect((made.content as { prompt: { markdown: string }[] }).prompt[0]!.markdown, subject).toBe(word);
        }
    });
});

describe("bài điền luyện dạng từ tiếng Anh phải cho từ gốc (27/12)", () => {
    const asks = (over: Partial<ActivityGenerateRequestT>, type = "FILL_BLANK") => String(buildActivityMessages(input(type, over))[1]!.content).includes("write the base word in brackets");

    it("nhắc ở lượt user khi chủ đề là thì, dạng từ, so sánh, câu điều kiện", () => {
        for (const topic of ["present simple", "Thì hiện tại hoàn thành", "thi qua khu don", "word form", "Word formation", "Dạng đúng của từ", "chia động từ", "comparatives and superlatives", "so sánh hơn", "gerund or infinitive", "câu điều kiện loại 1", "wish sentences", "verb tenses", "hiện tại đơn", "hien tai don", "quá khứ tiếp diễn", "tương lai gần", "passive voice", "câu bị động", "Reported speech", "câu tường thuật", "used to", "be going to", "adverbs of manner", "plural nouns", "suffixes and prefixes", "các thì trong tiếng Anh", "câu ước", "past simple and present perfect for grade 8", "Present simple for daily routines", "future simple for just now", "cac thi", "trang tu chi cach thuc", "verb to be", "passive", "Thì hiện tại đơn và trạng từ chỉ tần suất"]) expect(asks({ topic }), topic).toBe(true);
        expect(asks({ topic: "Unit 5", instructions: "chia dong tu trong ngoac" })).toBe(true);
        for (const topic of ["linking words", "prepositions of time", "some any much many", "my family", "articles a an the", "environment vocabulary", "Christmas presents", "describing the past", "New year wish cards", "Teen stress: worried, tense, calm", "adverbs of frequency in the present simple", "since and for with the present perfect", "already, yet, just (present perfect)", "giới từ đi với v-ing", "passive smoking", "Places we are going to visit", "used to the weather", "Các thí nghiệm khoa học"]) expect(asks({ topic }), topic).toBe(false);
        for (const instructions of ["Học sinh đang dùng sách Global Success", "các em đang thi học kỳ 1", "I wish the students to learn 5 animals", "đang tự học ở nhà", "Học sinh đang từ lớp 6 lên lớp 7", "các thí sinh lớp 5", "chia từ theo nhóm", "hoc sinh dang tu hoc", "cac thi sinh lop 5"]) expect(asks({ topic: "animals", instructions }), instructions).toBe(false);
        expect(asks({ topic: "từ loại", subject: "Tiếng Việt", content_language: "vi" })).toBe(false);
        expect(asks({ topic: "present simple" }, "MCQ")).toBe(false);
    });

    it('từ gốc viết dính vào ô ("discover{{1}}") → "{{1}} (discover)"; phần còn lại của chữ thì giữ', () => {
        const fill = (text: string, ...answers: string[]) => (toActivity(input("FILL_BLANK", { topic: "word form" }), { title: "Word form", text, explanation: "Use the right form.", blanks: answers.map((a) => ({ answers: [a] })) }).content as { text: string }).text;
        expect(fill("She made a discover{{1}} and her decide{{2}} was final.", "discovery", "decision")).toBe("She made a {{1}} (discover) and her {{2}} (decide) was final.");
        expect(fill("She play{{1}} (play) tennis every day.", "plays")).toBe("She {{1}} (play) tennis every day.");
        expect(fill("The tele{{1}} is on. He is a teach{{2}} here.", "phone", "er")).toBe("The tele{{1}} is on. He is a teach{{2}} here.");
    });
});

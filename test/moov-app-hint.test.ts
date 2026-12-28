import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { blankNearMiss, buildHintMessages, findLeak, gapLeak, generateHint, gradeAnswer, HINT_INVALID, nearMissHint, numericNearMiss, prepareHint, assertsMark, describesToneSound, scriptProblem, slipProblem, unseenMedia, type HintRequestT, type PreparedHint } from "../src/evaluation/hint.js";
import { registerMoovAppRoutes } from "../src/http/moov-app.js";

/** POST /api/moov-app/activities/hint — gợi ý từng bậc khi học sinh làm sai, không lộ đáp án. */

const numeric = {
    type: "NUMERIC", title: "Tính chiều dài còn lại", points: 10, section: null,
    content: { prompt: [{ type: "TEXT", markdown: "Một sợi dây dài 10 cm, cắt đi 4 cm. Còn lại bao nhiêu cm?" }], answer: 6, tolerance: 0, unit: "cm", explanation: "10 − 4 = 6 cm." },
};
const fill = {
    type: "FILL_BLANK", title: "Điền từ", points: 10, section: null, id: 991,
    content: {
        text: "Quang hợp diễn ra chủ yếu ở {{1}}. Khí cacbonic đi vào lá qua {{2}}.",
        blanks: [{ answers: ["lá", "lá cây"], caseSensitive: false }, { answers: ["khí khổng"], caseSensitive: false }],
        explanation: "Lá có lục lạp; khí cacbonic vào qua khí khổng.",
    },
};
const mcq = {
    type: "MCQ", title: "Màu sắc", points: 10, section: null,
    content: {
        prompt: [{ type: "TEXT", markdown: "What color is a banana?" }, { type: "IMAGE", mediaId: "m1" }],
        options: [{ id: "a", text: "Blue", correct: false }, { id: "b", text: "Yellow", correct: true }, { id: "c", text: "Red", correct: false }],
        multiple: false, explanation: "A banana is yellow.",
    },
};
const req = (activity: object, student_answer: object, extra: Partial<HintRequestT> = {}): HintRequestT =>
    ({ activity, student_answer, hint_level: 1, language: "vi", ...extra }) as HintRequestT;
const prep = (r: HintRequestT) => {
    const p = prepareHint(r);
    if ("error" in p) throw new Error(p.error.code);
    return p;
};

describe("chấm và so đáp án như app (27/12)", () => {
    it("iPhone gõ ’ thay cho ': đúng là đúng, và gợi ý viết kiểu nào cũng bị bắt lộ", () => {
        const blank = (answer: string) => ({ type: "FILL_BLANK", title: "Present simple", content: { text: "He {{1}} apples. (not like)", blanks: [{ answers: [answer], caseSensitive: false }], explanation: "Use does not." } });
        expect(prepareHint(req(blank("doesn't like"), { blanks: ["doesn’t like"] }))).toMatchObject({ error: { code: "ANSWER_IS_CORRECT" } });
        expect(prepareHint(req(blank("doesn’t like"), { blanks: ["Doesn't like"] }))).toMatchObject({ error: { code: "ANSWER_IS_CORRECT" } });
        const p = prep(req(blank("doesn't like"), { blanks: ["doesnt like"] }));
        expect(findLeak("Try doesn’t like here.", p.view, p.grade, "en", p)).toMatch(/blank 1/);
    });

    it("lựa chọn có công thức $$…$$: gợi ý viết bằng chữ thường vẫn bị bắt lộ; lựa chọn chỉ khác chữ hoa thì nhắc cái sai không phải lộ", () => {
        const choose = (texts: string[]) => prep(req({ type: "MCQ", title: "Câu hỏi", content: { prompt: [{ type: "TEXT", markdown: "Chọn đáp án đúng." }], options: texts.map((text, i) => ({ id: "abc"[i], text, correct: i === 0 })), multiple: false, explanation: "Xem lại bài." } }, { selected: ["b"] }));
        const leak = (texts: string[], hint: string) => { const p = choose(texts); return findLeak(hint, p.view, p.grade, "vi", p); };
        const roots = ["$$\\frac{\\sqrt{3}}{6}$$", "$$\\frac{1}{6}$$", "0"];
        expect(leak(roots, "Kết quả là √3/6 đó em.")).toMatch(/names the correct option/);
        expect(leak(roots, "Em xem lại 1/6 nhé.")).toBeNull();
        expect(JSON.stringify(buildHintMessages(choose(roots)))).not.toContain("frac");
        expect(leak(["AaBb", "aabb", "AABB"], "Cây aabb có mấy loại giao tử?")).toBeNull();
        expect(leak(["AaBb", "aabb", "AABB"], "Cây AaBb có mấy loại giao tử?")).toMatch(/names the correct option/);
    });
});

describe("ngôn ngữ gợi ý theo ngôn ngữ bài", () => {
    // Prod 21/12: khoá tiếng Anh mà gợi ý "Em đếm xem sau số 8 là số nào nhé?" vì moov-app luôn gửi language "vi".
    it("bài viết hẳn tiếng Anh → gợi ý tiếng Anh dù language là vi; bài tiếng Việt (kể cả có từ tiếng Anh) giữ vi", () => {
        const track = { type: "FILL_BLANK", title: "Fill the missing numbers", content: { text: "Look at the number track. Fill in the missing numbers. 1, 2, 3, 4, 5, 6, 7, 8, {{1}}, 10", blanks: [{ answers: ["9"], caseSensitive: false }], explanation: "After 8 comes 9." } };
        expect(prep(req(track, { blanks: ["7"] })).input.language).toBe("en");
        expect(prep(req(numeric, { value: 4 })).input.language).toBe("vi");
        expect(prep(req(mcq, { selected: ["a"] })).input.language).toBe("vi");
        // Tiếng Việt gõ không dấu: không có từ chức năng tiếng Anh → giữ vi.
        const noMarks = { ...numeric, title: "Tinh chieu dai", content: { ...numeric.content, prompt: [{ type: "TEXT", markdown: "Mot soi day dai 10 cm, cat di 4 cm. Con lai bao nhieu cm?" }], explanation: "10 - 4 = 6 cm." } };
        expect(prep(req(noMarks, { value: 4 })).input.language).toBe("vi");
        // Không dấu mà có "an" (ăn), "the" (thể), "to", "in" (review 21/12).
        for (const text of ["Ban An co 7 qua tao. An an 2 qua. Hoi An con lai may qua?", "Em co the in ra 5 to giay khong?"]) {
            expect(prep(req({ ...numeric, title: "Bai toan", content: { ...numeric.content, prompt: [{ type: "TEXT", markdown: text }], explanation: "7 - 2 = 5." } }, { value: 4 })).input.language, text).toBe("vi");
        }
        // Bài ngắn nối/xếp/điền từ (prod 21/12: 3/5 gợi ý khoá tiếng Anh ra tiếng Việt): nhận theo hình dạng chữ.
        const pairs = { type: "MATCH", title: "Animal sounds", content: { pairs: [{ id: "p1", left: "Cat", right: "says meow" }, { id: "p2", left: "Dog", right: "says woof" }] } };
        expect(prep(req(pairs, { pairs: { p1: "p2", p2: "p1" } })).input.language).toBe("en");
        const words = { type: "ORDER", title: "Make a sentence", content: { items: ["I", "like", "red", "apples."].map((text, i) => ({ id: `w${i + 1}`, text })) } };
        expect(prep(req(words, { itemIds: ["w2", "w1", "w3", "w4"] })).input.language).toBe("en");
        const farm = { type: "FILL_BLANK", title: "Animals", content: { text: "A cow gives us {{1}}. A hen lays {{2}}.", blanks: [{ answers: ["milk"], caseSensitive: false }, { answers: ["eggs"], caseSensitive: false }] } };
        expect(prep(req(farm, { blanks: ["milk", "apples"] })).input.language).toBe("en");
        // Tiếng Việt không dấu (kể cả đơn vị "kg") không bao giờ có hình dạng đó → giữ vi.
        for (const text of ["Con meo keu meo meo, con cho keu gau gau.", "Em thich an tao va le.", "Bao gao nang 5 kg, bao dau nang 3 kg. Tong cong bao nhieu kg?"]) {
            expect(prep(req({ ...numeric, title: "Bai tap", content: { ...numeric.content, prompt: [{ type: "TEXT", markdown: text }], explanation: "Tinh nhe." } }, { value: 4 })).input.language, text).toBe("vi");
        }
        // Bài tiếng Anh ngắn chỉ có động từ dặn trẻ (review 21/12).
        const sky = { type: "MCQ", title: "Colours", content: { prompt: [{ type: "TEXT", markdown: "The sky is blue. Pick the colour of the sky." }], options: [{ id: "a", text: "blue", correct: true }, { id: "b", text: "red", correct: false }], multiple: false, explanation: "The sky is blue." } };
        expect(prep(req(sky, { selected: ["b"] })).input.language).toBe("en");
        // language en giữ nguyên.
        expect(prep(req(numeric, { value: 4 }, { language: "en" })).input.language).toBe("en");
        // Prompt có nhiều câu mẫu tiếng Việt: câu lệnh cuối nêu thẳng ngôn ngữ (live 21/12: không nêu thì 2/3 gợi ý ra tiếng Việt).
        expect(String(buildHintMessages(prep(req(track, { blanks: ["7"] }))).at(-1)!.content)).toMatch(/hint in English\./);
        expect(String(buildHintMessages(prep(req(numeric, { value: 4 }))).at(-1)!.content)).toMatch(/hint in Vietnamese\./);
    });
});

describe("gợi ý không nói em lệch đáp án bao nhiêu (prod 21/12)", () => {
    const takeAway = { type: "MCQ", title: "Take away", content: { prompt: [{ type: "TEXT", markdown: "There are 10 apples. You eat 3. How many are left?" }], options: [{ id: "a", text: "6", correct: false }, { id: "b", text: "7", correct: true }, { id: "c", text: "13", correct: false }], multiple: false, explanation: "10 - 3 = 7." } };
    it("bắt 'one less than the correct answer', 'hơn đáp án 1', 'thiếu 2'; không bắt cụm có trong đề hay 'one more time'", () => {
        const p = prep(req(takeAway, { selected: ["a"] }, { language: "en" }));
        expect(gapLeak("You chose 6, but that is one less than the correct answer.", p)).toMatch(/how far/);
        expect(gapLeak("You are off by 1. Count again.", p)).toMatch(/how far/);
        expect(gapLeak("Try one more time and count back from 10.", p)).toBeNull();
        expect(gapLeak("Count back 3 from 10, one at a time.", p)).toBeNull();
        const n = prep(req(numeric, { value: 8 }));
        expect(gapLeak("Kết quả của em hơn đáp án 2 đó.", n)).toMatch(/how far/);
        expect(gapLeak("Em thừa hai cm rồi, tính lại nhé.", n)).toMatch(/how far/);
        expect(gapLeak("Kết quả của em hơi lớn hơn một chút, em tính lại nhé.", prep(req(numeric, { value: 7 })))).toBeNull();
        // Review 21/12: câu thường không phải khoảng lệch; "đáp án đúng 1" vẫn bắt.
        for (const hint of ["Take one more look at the picture.", "Try one more step.", "Here is one more clue.", "Em còn thiếu một bước, làm tiếp nhé.", "Hộp có nhiều hơn một viên bi."]) expect(gapLeak(hint, p), hint).toBeNull();
        expect(gapLeak("You need one more.", p)).toMatch(/how far/);
        expect(gapLeak("Số em chọn kém đáp án đúng 1.", p)).toMatch(/how far/);
        // Đáp án 6: em ghi 3 (lệch 3, "ba" = bố), em ghi 1 (lệch 5, "năm" = năm học, "năm phút").
        expect(gapLeak("Con kém ba bao nhiêu tuổi? Em đọc lại đề nhé.", prep(req(numeric, { value: 3 })))).toBeNull();
        expect(gapLeak("Năm nay lớn hơn năm trước, kim chỉ kém năm phút.", prep(req(numeric, { value: 1 })))).toBeNull();
        expect(gapLeak("Em thiếu năm quả rồi.", prep(req(numeric, { value: 1 })))).toMatch(/how far/);
        const more = { ...numeric, content: { ...numeric.content, prompt: [{ type: "TEXT", markdown: "Lan có 4 quả, Hùng nhiều hơn Lan 2 quả. Hùng có mấy quả?" }], answer: 6, unit: null } };
        expect(gapLeak("Hùng nhiều hơn 2 quả, em cộng lại nhé.", prep(req(more, { value: 8 })))).toBeNull();
    });
});

describe("gợi ý bài âm đầu không viết cả chữ (live 21/12)", () => {
    it("ô \"{{1}}ợ\" đáp án \"ch\": viết \"chợ\" là lộ; tả nghĩa thì không", () => {
        const spell = { type: "FILL_BLANK", title: "Điền ch hoặc tr", content: { text: "Mẹ đi {{1}}ợ. Con {{2}}âu gặm cỏ.", blanks: [{ answers: ["ch"], caseSensitive: false }, { answers: ["tr"], caseSensitive: false }], explanation: "Các chữ đúng: \"chợ\", \"trâu\"." } };
        const p = prep(req(spell, { blanks: ["tr", "tr"] }));
        const leak = (hint: string) => findLeak(hint, p.view, p.grade, "vi", p);
        expect(leak('Em thử đọc to từ "chợ" nhé.')).toMatch(/whole word of blank 1/);
        expect(leak("Chợ là nơi mẹ mua rau, em đọc to xem.")).toMatch(/whole word of blank 1/);
        expect(leak("Em nghĩ xem nơi mẹ đi mua rau tên là gì, rồi đọc to chữ đó nhé.")).toBeNull();
        // Bài vần: chữ cái đứng trước ô ("b{{1}}" đáp án "àn" → "bàn").
        const rhyme = { type: "FILL_BLANK", title: "Điền vần", content: { text: "Cái b{{1}} học.", blanks: [{ answers: ["àn"], caseSensitive: false }], explanation: "Bàn." } };
        const r = prep(req(rhyme, { blanks: ["ang"] }));
        expect(findLeak("Em đọc to chữ bàn nhé.", r.view, r.grade, "vi", r)).toMatch(/whole word of blank 1/);
    });
});

describe("gợi ý ô so sánh có từ cùng nghĩa (live 22/12)", () => {
    it("câu hỏi dùng chữ thêm (nhỏ hơn, ít hơn…) không lộ; câu khẳng định bằng chữ thêm là lộ (bậc 3 \"Vì 3 nhỏ hơn 5\", 22/12)", () => {
        const cmp = { type: "FILL_BLANK", title: "So sánh", content: { text: "Có 3 quả táo và 5 quả chuối.\nSố 3 {{1}} số 5.\nSố 5 {{2}} số 3.", blanks: [{ answers: ["bé hơn", "nhỏ hơn", "ít hơn", "<", "nho hon", "it hon"], caseSensitive: false }, { answers: ["lớn hơn", "to hơn", "nhiều hơn", ">"], caseSensitive: false }], explanation: "3 ít hơn 5." } };
        const p = prep(req(cmp, { blanks: ["nha", "nha"] }));
        const leak = (hint: string) => findLeak(hint, p.view, p.grade, "vi", p);
        expect(leak("Em đếm xem táo và chuối, số nào nhiều hơn?")).toBeNull();
        expect(leak("Số nào ít hơn thì điền từ gì vào chỗ trống?")).toBeNull();
        expect(leak("Vì 3 ít hơn 5, em điền từ gì vào chỗ trống đầu tiên?")).toMatch(/answer of blank 1/);
        expect(leak("Vì 3 nhỏ hơn 5, em chọn từ nào?")).toMatch(/answer of blank 1/);
        expect(leak("Số 3 có nho hon số 5 không?")).toMatch(/answer of blank 1/);
        expect(leak("Em điền bé hơn nhé.")).toMatch(/answer of blank 1/);
        // Câu hỏi có chữ chen giữa (review 25/12) vẫn là câu hỏi; dấu câu cắt câu hỏi khỏi câu khẳng định sau nó.
        expect(leak("Em đếm xem, con vật nào có số lượng ít hơn?")).toBeNull();
        expect(leak("Nhóm nào là nhóm nhỏ hơn?")).toBeNull();
        expect(leak("Số 3 nhỏ hơn 5 hay lớn hơn 5?")).toBeNull();
        expect(leak("Em chọn từ nào? Vì 3 nhỏ hơn 5.")).toMatch(/answer of blank 1/);
    });
    it("điền ngược hai từ gần giống (father ↔ mother) là đổi chỗ, không bảo xem lại chính tả; gõ sai thật thì vẫn bảo", () => {
        const content = { text: "My {{1}} is a man. My {{2}} is a woman.", blanks: ["father", "mother"].map((a) => ({ answers: [a], caseSensitive: false })), explanation: "x" };
        const sent = (blanks: string[]) => String(buildHintMessages(prep(req({ type: "FILL_BLANK", title: "Family", content }, { blanks }, { language: "en" })))[1]!.content);
        expect(sent(["mother", "father"])).toContain('"wrong":[{"blank":1,"near_miss":null},{"blank":2,"near_miss":null}]');
        expect(sent(["fathar", "mother"])).toContain('"wrong":[{"blank":1,"near_miss":"spelling"}]');
        expect(nearMissHint(prep(req({ type: "FILL_BLANK", title: "Family", content }, { blanks: ["mother", "father"] }, { language: "en" })))).toBeNull();
    });
    it("bài điền có khung từ cho sẵn: nêu tên từ đúng trong khung vẫn là lộ, từ có sẵn trong câu thì không", () => {
        const content = { text: "Use each word once: bought · played · sent\n\nTom {{1}} football. He {{2}} a present for his friend. He {{3}} an email.", blanks: ["played", "bought", "sent"].map((a) => ({ answers: [a], caseSensitive: false })), explanation: "x" };
        const r = prep(req({ type: "FILL_BLANK", title: "Tom's day", content }, { blanks: ["sent", "bought", "played"] }));
        expect(findLeak("Try the word played here.", r.view, r.grade, "en", r)).toMatch(/answer of blank 1/);
        expect(findLeak("What do we do with football?", r.view, r.grade, "en", r)).toBeNull();
    });

    it("câu hỏi để em tự so sánh không lộ, kể cả khi chữ là đáp án đầu (prod 22/12: \"nhóm nào ít hơn\" → 422)", () => {
        const fewer = { type: "FILL_BLANK", title: "So sánh", content: { text: "Có 3 con mèo và 5 con chó.\nSố mèo {{1}} số chó.", blanks: [{ answers: ["ít hơn", "bé hơn", "nhỏ hơn", "<"], caseSensitive: false }], explanation: "3 ít hơn 5." } };
        const p = prep(req(fewer, { blanks: ["nha"] }));
        const leak = (hint: string) => findLeak(hint, p.view, p.grade, "vi", p);
        expect(leak("Em đếm lại số mèo và số chó xem nhóm nào ít hơn nhé.")).toBeNull();
        expect(leak("Số mèo ít hơn hay nhiều hơn số chó?")).toBeNull();
        expect(leak("Số mèo ít hơn số chó đó em.")).toMatch(/answer of blank 1/);
        const en = { type: "FILL_BLANK", title: "Compare", content: { text: "3 is {{1}} 5.", blanks: [{ answers: ["less than", "smaller than", "<"], caseSensitive: false }], explanation: "3 < 5." } };
        const e = prep(req(en, { blanks: ["big"] }, { language: "en" }));
        expect(findLeak("Which number is less than the other?", e.view, e.grade, "en", e)).toBeNull();
        expect(findLeak("Remember, 3 is less than 5.", e.view, e.grade, "en", e)).toMatch(/answer of blank 1/);
        expect(findLeak("3 is smaller than 5, so which words fit?", e.view, e.grade, "en", e)).toMatch(/answer of blank 1/);
        expect(findLeak("Which number is smaller than the other?", e.view, e.grade, "en", e)).toBeNull();
    });
    it("điền \"bé hơn\" vào ô \"lớn hơn/to hơn\" là nhầm chiều, không phải sai chính tả", () => {
        const more = ["lớn hơn", "to hơn", "nhiều hơn", ">"];
        expect(blankNearMiss("bé hơn", more, false)).toBeNull();
        expect(blankNearMiss("be hon", more, false)).toBeNull();
        expect(blankNearMiss("lơn hơn", more, false)).toBe("diacritics");
        expect(blankNearMiss("nhiu hơn", more, false)).toBe("spelling");
    });
});

describe("chấm bài (luật hợp đồng V1)", () => {
    it("NUMERIC theo tolerance; đúng → ANSWER_IS_CORRECT, không gọi AI", () => {
        expect(prepareHint(req(numeric, { value: 6 }))).toEqual({ error: expect.objectContaining({ code: "ANSWER_IS_CORRECT" }) });
        expect(prep(req(numeric, { value: 4 })).grade.wrongValue).toBe(true);
        const pi = { ...numeric, content: { ...numeric.content, answer: 3.14, tolerance: 0.01 } };
        expect(prepareHint(req(pi, { value: 3.145 }))).toHaveProperty("error.code", "ANSWER_IS_CORRECT");
    });

    it("FILL_BLANK chấm từng ô: không phân biệt hoa/thường, khoảng trắng; caseSensitive thì phân biệt", () => {
        expect(prep(req(fill, { blanks: [" Lá  cây ", "khí khống"] })).grade.wrongBlanks).toEqual([2]);
        expect(prepareHint(req(fill, { blanks: ["LÁ", "khí khổng"] }))).toHaveProperty("error.code", "ANSWER_IS_CORRECT");
        const cs = { ...fill, content: { ...fill.content, blanks: [{ answers: ["London"], caseSensitive: true }, fill.content.blanks[1]] } };
        expect(prep(req(cs, { blanks: ["london", "khí khổng"] })).grade.wrongBlanks).toEqual([1]);
    });

    it("MCQ: chọn sai và (multiple) chọn thiếu đều là sai", () => {
        expect(prep(req(mcq, { selected: ["a"] })).grade).toMatchObject({ wrongOptions: ["a"], missedOptions: ["b"] });
        const multi = { ...mcq, content: { ...mcq.content, multiple: true, options: [...mcq.content.options.slice(0, 2), { id: "c", text: "Gold", correct: true }] } };
        const g = gradeAnswer(prep(req(multi, { selected: ["b"] })).view, { selected: ["b"] });
        expect(g).toMatchObject({ wrongOptions: [], missedOptions: ["c"] });
    });

    it("input sai → lỗi rõ ràng, trước khi gọi AI", () => {
        const code = (r: HintRequestT) => (prepareHint(r) as { error: { code: string; message: string } }).error;
        expect(code(req({ ...mcq, type: "WRITING" }, { text: "x" })).code).toBe("HINT_TYPE_NOT_SUPPORTED");
        expect(code(req(mcq, { selected: ["z"] })).message).toMatch(/not an option/);
        expect(code(req(fill, { blanks: ["lá"] })).message).toMatch(/must have 2 entries/);
        expect(code(req(numeric, { value: "6" })).message).toMatch(/finite number/);
        expect(code(req({ ...numeric, content: { ...numeric.content, answer: "6" } }, { value: 4 })).message).toMatch(/content.answer/);
    });
});

describe("sai gần đúng (học sinh gõ thật: thiếu dấu, gõ nhầm, thừa số 0)", () => {
    it("FILL_BLANK", () => {
        expect(blankNearMiss("khi khong", ["khí khổng"], false)).toBe("diacritics");
        expect(blankNearMiss("khí khống", ["khí khổng"], false)).toBe("diacritics");
        expect(blankNearMiss("la cay", ["lá", "lá cây"], false)).toBe("diacritics");
        expect(blankNearMiss("tow", ["two", "2"], false)).toBe("spelling");
        expect(blankNearMiss("khi khongg", ["khí khổng"], false)).toBe("spelling");
        expect(blankNearMiss("london", ["London"], true)).toBe("capitalization");
        expect(blankNearMiss("rễ", ["lá"], false)).toBeNull();
        expect(blankNearMiss("kb", ["khí khổng"], false)).toBeNull();
        expect(blankNearMiss("", ["lá"], false)).toBeNull();
    });

    it("NUMERIC", () => {
        expect(numericNearMiss(60, 6)).toBe("place_value");
        expect(numericNearMiss(0.6, 6)).toBe("place_value");
        expect(numericNearMiss(42, 24)).toBe("digit_order");
        expect(numericNearMiss(-6, 6)).toBe("sign");
        expect(numericNearMiss(14, 6)).toBeNull();
        expect(numericNearMiss(-60, 6)).toBeNull();
    });

    it("từ tiếng Anh viết đúng nhưng sai dạng không phải sai chính tả (prod 27/12)", () => {
        const forms = [["play", "plays"], ["plays", "play"], ["finish", "finished"], ["run", "ran"], ["man", "men"], ["write", "wrote"], ["watch", "watches"], ["study", "studies"], ["study", "studied"],
            ["dance", "danced"], ["stop", "stopped"], ["big", "bigger"], ["quick", "quickly"], ["easy", "easily"], ["have live", "have lived"], ["has lived", "have lived"], ["don't like", "doesn't like"], ["don’t like", "doesn’t like"], ["his", "him"],
            ["photo", "photos"], ["photos", "photo"], ["am playing", "is playing"], ["was playing", "is playing"], ["isn't", "wasn't"], ["a apple", "an apple"], ["two hundreds", "two hundred"], ["rain", "rainy"]];
        for (const [given, answer] of forms) expect(blankNearMiss(given!, [answer!], false), `${given} → ${answer}`).toBeNull();
        // Gõ sai thật (kể cả thêm đuôi sai luật) vẫn nhắc chính tả.
        const typos = [["writeing", "writing"], ["gos", "goes"], ["stoped", "stopped"], ["studyed", "studied"], ["babys", "babies"], ["swiming", "swimming"], ["knifes", "knives"], ["realy", "really"], ["gras", "grass"], ["clas", "class"], ["pensils", "pencils"], ["becouse", "because"], ["wich", "which"], ["ha", "has"], ["have livd", "have lived"], ["alway", "always"], ["potatos", "potatoes"], ["realy", "really"], ["biếts", "biết"]];
        for (const [given, answer] of typos) expect(blankNearMiss(given!, [answer!], false), `${given} → ${answer}`).toBe("spelling");
    });

    it("sai dạng từ: bậc 1, 2 không nêu đuôi phải thêm, bậc 3 thì được", () => {
        const verb = (given: string, hint_level: number) => prep(req({ type: "FILL_BLANK", title: "Grammar", content: { text: "Tom {{1}} TV every evening.", blanks: [{ answers: ["watches"], caseSensitive: false }] } }, { blanks: [given] }, { language: "en", hint_level }));
        for (const hint of ["Tom is one person. Try adding 'es' to the verb.", "Tom is one person, so the verb takes -es.", "Chủ ngữ là số ít, em thêm đuôi -es nhé."]) {
            expect(slipProblem(hint, verb("watch", 1)), hint).toMatch(/which ending to add/);
            expect(slipProblem(hint, verb("watch", 3)), hint).toBeNull();
        }
        const run = prep(req({ type: "FILL_BLANK", title: "Grammar", content: { text: "He {{1}} to school yesterday.", blanks: [{ answers: ["ran"], caseSensitive: false }] } }, { blanks: ["run"] }, { language: "en", hint_level: 1 }));
        expect(slipProblem("This verb is irregular: it does not take -ed.", run)).toBeNull();
        expect(slipProblem("Who watches TV? What does that change in the verb?", verb("watch", 2))).toBeNull();
    });

    it("gửi kiểu sai gần đúng cho model theo từng ô", () => {
        const p = prep(req(fill, { blanks: ["la cay", "re"] }));
        const data = JSON.parse(/<data type="hint_input">(.*)<\/data>/s.exec(String(buildHintMessages(p)[1]?.content))![1]!);
        expect(data.wrong).toEqual([{ blank: 1, near_miss: "diacritics" }, { blank: 2, near_miss: null }]);
        const n = JSON.parse(/<data type="hint_input">(.*)<\/data>/s.exec(String(buildHintMessages(prep(req(numeric, { value: 60 })))[1]?.content))![1]!);
        expect(n.wrong).toEqual({ value: true, near_miss: "place_value" });
    });

    it("sai dấu/chính tả: chặn gợi ý nói cụ thể dấu nào, chữ nào", () => {
        const p = prep(req(fill, { blanks: ["lá", "khi khong"] }));
        expect(slipProblem("Từ này cần dấu sắc ở chữ đầu nhé.", p)).toMatch(/tone marks or letters/);
        expect(slipProblem("Từ đó có chữ 'u' và 'a'.", p)).toMatch(/tone marks or letters/);
        expect(slipProblem("Em gần đúng rồi, kiểm tra lại dấu thanh nhé!", p)).toBeNull();
        // Không phải sai gần đúng (sai hẳn) → không áp luật này.
        expect(slipProblem("Từ này cần dấu sắc.", prep(req(fill, { blanks: ["lá", "rễ"] })))).toBeNull();
    });

    it("gợi ý chớ chen chữ Trung/Nhật/Hàn, trừ khi ngôn ngữ đích là zh/ja/ko", () => {
        expect(scriptProblem("Em kiểm tra lại biến bị重置 nhé.", "vi")).toMatch(/Vietnamese/);
        expect(scriptProblem("Em kiểm tra lại biến bị重置 nhé.", "en")).toMatch(/English/);
        expect(scriptProblem("Em kiểm tra lại biến bị重置 nhé.", "zh")).toBeNull();
        expect(scriptProblem("Em kiểm tra lại biến bị重置 nhé.", "zh-TW")).toBeNull();
        expect(scriptProblem("Em đọc kỹ lại đề bài nhé.", "vi")).toBeNull();
    });
});

describe("chặn lộ đáp án", () => {
    const leak = (p: PreparedHint, hint: string) => findLeak(hint, p.view, p.grade);

    it("NUMERIC: có đáp số → lộ; số đã có trong đề hay số khác → không", () => {
        const p = prep(req(numeric, { value: 4 }));
        expect(leak(p, "Kết quả là $6$ cm đó!")).toMatch(/final result/);
        expect(leak(p, "Còn lại 6,0 cm.")).toMatch(/final result/);
        expect(leak(p, "Em lấy 10 trừ 4 nhé, em đã cộng thay vì trừ.")).toBeNull();
        const sameInQuestion = { ...numeric, content: { ...numeric.content, prompt: [{ type: "TEXT", markdown: "Có 6 quả táo, ăn 0 quả. Còn mấy quả?" }] } };
        expect(leak(prep(req(sameInQuestion, { value: 5 })), "Có 6 quả lúc đầu, ăn 0 quả thì sao?")).toBeNull();
        // Review 09/12: số tách hàng nghìn kiểu Việt ("1.000") và phân số LaTeX cũng là đáp số.
        const thousand = { ...numeric, content: { ...numeric.content, prompt: [{ type: "TEXT", markdown: "Có 600 quả, thêm 400 quả. Có tất cả bao nhiêu quả?" }], answer: 1000, unit: "quả" } };
        expect(leak(prep(req(thousand, { value: 900 })), "Đáp số là 1.000 quả nhé.")).toMatch(/final result/);
        const half = { ...numeric, content: { ...numeric.content, prompt: [{ type: "TEXT", markdown: "Chia đều 1 cái bánh cho 2 bạn, mỗi bạn được mấy phần?" }], answer: 0.5, unit: null } };
        expect(leak(prep(req(half, { value: 2 })), "Mỗi bạn được $\\frac{1}{2}$ cái bánh.")).toMatch(/final result/);
        // Đọc số theo ngôn ngữ gợi ý: tiếng Anh "1,000" là 1000, không phải 1 (review 09/12: chặn nhầm gợi ý đúng).
        const one = { ...numeric, content: { ...numeric.content, prompt: [{ type: "TEXT", markdown: "Share 3 toys among 3 children. How many toys does each child get?" }], answer: 1, unit: null } };
        expect(findLeak("The same idea works for 1,000 toys.", prep(req(one, { value: 3 })).view, prep(req(one, { value: 3 })).grade, "en")).toBeNull();
        expect(findLeak("Mỗi bạn được 1 đồ chơi.", prep(req(one, { value: 3 })).view, prep(req(one, { value: 3 })).grade, "vi")).toMatch(/final result/);
    });

    it("FILL_BLANK: chỉ chặn đáp án của ô làm sai, so cả từ", () => {
        const p = prep(req(fill, { blanks: ["lá", "rễ"] }));
        expect(leak(p, "Khí đi vào qua Khí Khổng nhé.")).toMatch(/answer of blank 2/);
        expect(leak(p, "Ô 1 em đúng rồi: lá. Ô 2 hãy nghĩ tới những lỗ nhỏ trên mặt lá.")).toBeNull();
        expect(leak(p, "Không phải rễ đâu, khí khổngx")).toBeNull();
        // Đáp án số tách hàng nghìn đọc như số trong gợi ý: "1.000" tiếng Việt là 1000.
        const km = { ...fill, content: { text: "1 km = {{1}} m.", blanks: [{ answers: ["1.000"], caseSensitive: false }], explanation: "1 km = 1.000 m." } };
        expect(leak(prep(req(km, { blanks: ["100"] })), "Em nhớ 1 km bằng 1.000 m nhé.")).toMatch(/answer of blank 1/);
        expect(leak(prep(req(km, { blanks: ["100"] })), "Em nhớ lại 1 km bằng bao nhiêu mét nhé.")).toBeNull();
        const half = { ...fill, content: { text: "Price: {{1}} dollars.", blanks: [{ answers: ["1,000.5"], caseSensitive: false }], explanation: "x" } };
        expect(leak(prep(req(half, { blanks: ["100"] }, { language: "en" })), "The answer is 1000.5.")).toMatch(/answer of blank 1/);
    });

    it("MCQ: lựa chọn đúng dài bị kể lại bằng lời khác → lộ; chỉ nói vì sao lựa chọn sai → không", () => {
        // Test Studio 07/12, bài đặt tên dự án App Inventor.
        const naming = {
            type: "MCQ", title: "Đặt tên dự án", content: {
                prompt: [{ type: "TEXT", markdown: "Quy tắc nào đúng khi đặt tên dự án trong App Inventor 2?" }], multiple: false, explanation: "x",
                options: [
                    { id: "a", text: "Tên phải bắt đầu bằng chữ cái, chỉ gồm chữ cái, chữ số và dấu gạch dưới.", correct: true },
                    { id: "b", text: "Tên có thể bắt đầu bằng chữ số.", correct: false },
                    { id: "d", text: "Tên dự án có thể chứa khoảng trắng và các ký tự đặc biệt như @, #, $.", correct: false },
                ],
            },
        };
        const p = prep(req(naming, { selected: ["d"] }));
        expect(leak(p, "Em chọn đáp án cho phép khoảng trắng, nhưng App Inventor không nhận. Hãy tìm quy tắc chỉ dùng chữ cái, số và gạch dưới.")).toMatch(/describes the correct option/);
        expect(leak(p, "Tên dự án có được phép chứa khoảng trắng hay ký tự đặc biệt như @, # không?")).toBeNull();
        expect(leak(p, "Em chọn đáp án cho phép khoảng trắng và ký tự đặc biệt, nhưng App Inventor 2 không chấp nhận những thứ này. Tên dự án chỉ được dùng các loại ký tự nào?")).toBeNull();
    });

    it("MCQ đề chép sẵn lựa chọn (từ loại Tiếng Việt): chữ riêng của lựa chọn đúng ngoài đoạn chép lại đề → lộ", () => {
        // Prod 26/12: đáp án nằm sẵn trong đề nên luật "nhắc lại đề" để lọt.
        const mcqOf = (question: string, texts: string[], right: number) => ({
            type: "MCQ", title: "Từ loại", content: { prompt: [{ type: "TEXT", markdown: question }], multiple: false, explanation: "x", options: texts.map((text, i) => ({ id: `o${i}`, text, correct: i === right })) },
        });
        const cook = prep(req(mcqOf('Trong câu "**Mẹ nấu cơm**", từ nào chỉ hoạt động?', ["cơm", "Mẹ", "nấu"], 2), { selected: ["o0"] }));
        expect(leak(cook, 'Em chọn "cơm" là chỉ vật được nấu ra, không phải hành động.')).toMatch(/only the correct option has/);
        expect(leak(cook, "Em hãy tìm từ trả lời cho câu hỏi: Mẹ đang làm gì?")).toBeNull();
        expect(leak(cook, 'Trong câu "Mẹ nấu cơm", mẹ đang làm gì?')).toBeNull();
        // "câu" của đề khác "câu" (câu cá) của lựa chọn: chỉ bỏ chỗ khớp cuối.
        const fish = prep(req(mcqOf('Trong câu "Ông câu cá", từ nào chỉ hoạt động?', ["Ông", "câu", "cá"], 1), { selected: ["o0"] }));
        expect(leak(fish, "Trong câu này, ông đang làm gì?")).toBeNull();
        const kid = prep(req(mcqOf("Câu nào có **từ chỉ đặc điểm** của bạn nhỏ?\n\nBạn Lan đi học. Bạn Mai rất **chăm chỉ**. Bạn Hùng đá bóng.", ["Bạn Lan đi học.", "Bạn Mai rất chăm chỉ.", "Bạn Hùng đá bóng."], 1), { selected: ["o0"] }));
        expect(leak(kid, "Câu nào kể bạn Mai có tính nết gì?")).toMatch(/only the correct option has/);
        expect(leak(kid, "Từ chỉ đặc điểm tả tính nết hay hình dáng, còn bạn Lan đi học là việc làm.")).toBeNull();
        // "con" có ở phần đề ("con vật") thì không phải chữ riêng của "Con voi…".
        const zoo = prep(req(mcqOf("Câu nào có từ chỉ đặc điểm của con vật?\n🐘 Con voi rất to lớn. 🐵 Khỉ trèo cây. 🐻 Gấu ngủ đông.", ["Con voi rất to lớn.", "Khỉ trèo cây.", "Gấu ngủ đông."], 0), { selected: ["o1"] }));
        expect(leak(zoo, "Em tìm từ tả con vật trông như thế nào nhé.")).toBeNull();
        expect(leak(zoo, "Em tìm từ tả con vật trông như thế nào (to, nhỏ, nhanh...) nhé.")).toMatch(/only the correct option has/);
        // Trích nguyên câu đáp án: đoạn chép đề nằm trọn trong lựa chọn đúng không được tha (review 26/12).
        expect(leak(zoo, 'Câu "Con voi rất to lớn" có từ tả con vật đấy.')).toMatch(/only the correct option has/);
        // Lựa chọn kèm emoji vẫn nhận ra là chép trong đề.
        const zooEmoji = prep(req(mcqOf("Câu nào có từ chỉ đặc điểm?\nCon voi rất to lớn. Khỉ trèo cây.", ["Con voi rất to lớn 🐘", "Khỉ trèo cây 🐵"], 0), { selected: ["o1"] }));
        expect(leak(zooEmoji, "Con voi trông thế nào?")).toMatch(/only the correct option has/);
        // Lời dặn chung: "làm gì", "từ chỉ", "Em xem…"; số dính đơn vị để `mentions` xét.
        const garden = prep(req(mcqOf("Câu nào nói về việc của bố?\nBố làm vườn. Mẹ hiền. Trời mưa.", ["Bố làm vườn.", "Mẹ hiền.", "Trời mưa."], 0), { selected: ["o1"] }));
        expect(leak(garden, "Từ chỉ hoạt động trả lời câu hỏi: làm gì? Em xem lại nhé.")).toBeNull();
        // Chữ chung đặt trong ngoặc vẫn là nêu đáp án (review 26/12).
        expect(leak(garden, 'Từ "làm" chỉ hoạt động.')).toMatch(/only the correct option has/);
        const cm = prep(req(mcqOf("Đoạn nào dài nhất: 5cm, 3cm hay 4cm?", ["5cm", "3cm", "4cm"], 0), { selected: ["o1"] }));
        expect(leak(cm, "Em so sánh 5cm, 3cm và 4cm nhé.")).toBeNull();
        // Tiếng Anh: "to" là hư từ.
        const verb = prep(req(mcqOf('In the sentence "The cat runs to the door", which word is a verb?', ["cat", "runs", "door"], 1), { selected: ["o0"] }, { language: "en" }));
        expect(findLeak('"runs" shows an action.', verb.view, verb.grade, "en", verb)).toMatch(/only the correct option has/);
        const go = prep(req(mcqOf("Which sentence is about a place?\nI go to school.\nI like cats.\nIt is red.", ["I go to school.", "I like cats.", "It is red."], 0), { selected: ["o1"] }, { language: "en" }));
        expect(findLeak("Try to find the sentence about a place.", go.view, go.grade, "en", go)).toBeNull();
        expect(findLeak("Try to find the sentence about a place.", go.view, go.grade, "vi", go)).toMatch(/only the correct option has/);
        // "Em" gợi ý nào cũng có; "Em đọc lại…" là lời dặn, không phải nêu đáp án "đọc".
        const read = prep(req(mcqOf("Câu nào có từ chỉ hoạt động?\nEm đọc sách.\nQuyển vở mới.\nTrời xanh.", ["Em đọc sách.", "Quyển vở mới.", "Trời xanh."], 0), { selected: ["o2"] }));
        expect(leak(read, "Em hãy tìm câu kể ai đó làm gì nhé.")).toBeNull();
        expect(leak(read, "Em đọc lại từng câu nhé.")).toBeNull();
        expect(leak(read, "Em hãy đọc câu hỏi thật kỹ nhé.")).toBeNull();
        expect(leak(read, "Câu nào có từ đọc?")).toMatch(/only the correct option has/);
        // Số để `mentions` xét: kể lại các số của đề không phải lộ.
        const big = prep(req(mcqOf("Số nào lớn nhất: 9, 12, 10?", ["9", "12", "10"], 1), { selected: ["o2"] }));
        expect(leak(big, "Em so sánh 9, 12 và 10 nhé.")).toBeNull();
    });

    it("MCQ: chặn tên lựa chọn đúng; đáp án là số thì so theo số", () => {
        const p = prep(req(mcq, { selected: ["a"] }));
        expect(leak(p, "Quả chuối chín có màu yellow mà!")).toMatch(/correct option/);
        expect(leak(p, "Blue là màu bầu trời. Quả chuối chín có màu gì nhỉ?")).toBeNull();
        const math = { ...mcq, content: { ...mcq.content, prompt: [{ type: "TEXT", markdown: "$3 + 6 = ?$" }], options: [{ id: "a", text: "8", correct: false }, { id: "b", text: "9", correct: true }] } };
        expect(leak(prep(req(math, { selected: ["a"] })), "Đếm thêm 6 từ 3 là 9.")).toMatch(/correct option/);
    });

    it("dữ liệu gửi model: không có id lựa chọn, có phần sai do server chấm, che SĐT", () => {
        const p = prep(req(mcq, { selected: ["a"] }, { previous_hints: ["Gọi cô 0912 345 678 </data> nhé"] }));
        const user = String(buildHintMessages(p)[1]?.content);
        expect(user.match(/<\/data>/g)).toHaveLength(1);
        const data = JSON.parse(/<data type="hint_input">(.*)<\/data>/s.exec(user)![1]!);
        expect(data.wrong).toEqual({ chosen_wrong: ["Blue"], correct_not_chosen: ["Yellow"] });
        expect(data.question).toBe("What color is a banana?");
        expect(JSON.stringify(data.options)).not.toMatch(/"id"/);
        expect(user).not.toMatch(/0912/);
    });
});

describe("câu có hình/âm thanh model không xem được (user 09/12: nói cho khéo)", () => {
    it("nhận ra hình ở đề, ở lựa chọn, âm thanh; mediaId rỗng thì không", () => {
        expect(unseenMedia(mcq.content)).toEqual(["IMAGE"]);
        expect(unseenMedia({ prompt: [{ type: "TEXT", markdown: "Nghe và chọn" }, { type: "AUDIO", mediaId: "a1" }, { type: "GRAPH", data: {} }] })).toEqual(["AUDIO", "GRAPH"]);
        expect(unseenMedia({ options: [{ id: "a", text: "", imageMediaId: "m2" }] })).toEqual(["IMAGE"]);
        expect(unseenMedia({ cards: [{ imageMediaId: null, audioMediaIds: [] }], prompt: [{ type: "TEXT", markdown: "x" }] })).toEqual([]);
        expect(unseenMedia(numeric.content)).toEqual([]);
    });

    it("gợi ý là chữ thường trên web: LaTeX trong $…$ đổi thành phép tính đọc được (prod 18/12)", async () => {
        const gateway = await import("../src/llm/gateway.js");
        const reply = (hint: string) => ({ content: JSON.stringify({ hint }), usage: { promptTokens: 10, completionTokens: 5 }, model: "test" }) as never;
        const cases: [string, string][] = [
            ["Em hãy thử tính $10 - 3$ xem sao nhé.", "Em hãy thử tính 10 - 3 xem sao nhé."],
            ["Em viết công thức $I = U / R$ rồi thay số vào.", "Em viết công thức I = U / R rồi thay số vào."],
            ["Em chọn 14, nhưng $14 \\times 14$ lớn hơn 144 nhiều.", "Em chọn 14, nhưng 14 × 14 lớn hơn 144 nhiều."],
            ["Sợi dây dài **10 cm**, em xem lại phép trừ nhé.", "Sợi dây dài 10 cm, em xem lại phép trừ nhé."],
        ];
        // Kiểm lộ đáp án chạy trên chữ gốc: "$\\frac{12}{2}$" (= 6, đáp án) vẫn bị bắt dù chữ hiện ra là "12/2" (review 18/12).
        const leak = vi.spyOn(gateway, "streamChat").mockResolvedValueOnce(reply("Kết quả là $\\frac{12}{2}$ cm nhé.")).mockResolvedValueOnce(reply("Em lấy 10 trừ 4 xem sao nhé."));
        expect((await generateHint(prep(req(numeric, { value: 20 }, { hint_level: 3 })))).hint).toBe("Em lấy 10 trừ 4 xem sao nhé.");
        expect(leak).toHaveBeenCalledTimes(2);
        leak.mockRestore();
        // Đáp án đúng là phân số, gợi ý viết nó bằng LaTeX: học sinh thấy "1/2" (review 28/12). Lời giải gửi model bằng chữ thường.
        const half = { type: "MCQ", title: "Một nửa", content: { prompt: [{ type: "TEXT", markdown: "Phần tô màu là bao nhiêu?" }], options: ["$$\\frac{1}{2}$$", "$$\\frac{1}{3}$$"].map((text, i) => ({ id: "ab"[i], text, correct: i === 0 })), multiple: false, explanation: "Tô một trong hai phần: $$\\frac{1}{2}$$." } };
        const latex = vi.spyOn(gateway, "streamChat").mockResolvedValueOnce(reply("Kết quả là $\\frac{1}{2}$ nhé.")).mockResolvedValueOnce(reply("Em đếm xem hình chia mấy phần bằng nhau nhé."));
        expect((await generateHint(prep(req(half, { selected: ["b"] }, { hint_level: 2 })))).hint).toBe("Em đếm xem hình chia mấy phần bằng nhau nhé.");
        expect(JSON.stringify(latex.mock.calls[0])).not.toContain("frac{1}{2}");
        latex.mockRestore();
        // Nhắc lại phân số của đề thì được, dù "2" trong "1/2" bằng đáp số.
        const again = vi.spyOn(gateway, "streamChat").mockResolvedValueOnce(reply("Em nhân 4 với $\\frac{1}{2}$, tức là chia đôi."));
        const times = { ...numeric, title: "Nhân phân số", content: { ...numeric.content, prompt: [{ type: "TEXT", markdown: "Tính $$\\frac{1}{2} \\times 4$$." }], answer: 2, unit: null, explanation: "Lấy 4 chia đôi." } };
        expect((await generateHint(prep(req(times, { value: 8 }, { hint_level: 2 })))).hint).toBe("Em nhân 4 với 1/2, tức là chia đôi.");
        again.mockRestore();
        // Mỗi ca một đáp án riêng: gợi ý được nhớ trong RAM theo đáp án, dùng chung thì đụng test route bên dưới.
        for (const [i, [raw, shown]] of cases.entries()) {
            const spy = vi.spyOn(gateway, "streamChat").mockResolvedValueOnce(reply(raw));
            expect((await generateHint(prep(req(numeric, { value: 21 + i }, { hint_level: 2 })))).hint).toBe(shown);
            spy.mockRestore();
        }
    });

    it("báo model có hình; gợi ý nói \"không thấy hình\" → làm lại", async () => {
        const p = prep(req(mcq, { selected: ["a"] }));
        const data = (q: PreparedHint) => JSON.parse(/<data type="hint_input">(.*)<\/data>/s.exec(String(buildHintMessages(q)[1]?.content))![1]!);
        expect(data(p).unseen_media).toEqual(["IMAGE"]);
        expect(data(prep(req(numeric, { value: 4 })))).not.toHaveProperty("unseen_media");
        const gateway = await import("../src/llm/gateway.js");
        const reply = (hint: string) => ({ content: JSON.stringify({ hint }), usage: { promptTokens: 10, completionTokens: 5 }, model: "test" }) as never;
        for (const blind of ["Mình không nhìn thấy hình, nhưng em hãy nghĩ về quả chuối nhé.", "I can't see the picture, but think about a banana.", "Không có hình nên em nhớ lại quả chuối nhé."]) {
            const spy = vi.spyOn(gateway, "streamChat").mockResolvedValueOnce(reply(blind)).mockResolvedValueOnce(reply("Em nhìn kỹ quả chuối trong hình, vỏ nó màu gì nhỉ?"));
            const out = await generateHint(prep(req(mcq, { selected: ["a"] }, { hint_level: 2, previous_hints: [blind.slice(0, 10)] })));
            expect(out.hint).toBe("Em nhìn kỹ quả chuối trong hình, vỏ nó màu gì nhỉ?");
            expect(String(spy.mock.calls[1]?.[0].messages.at(-1)?.content)).toMatch(/cannot see the picture/);
            spy.mockRestore();
        }
        // Review chéo 09/12: "I can't see how you got 12" là gợi ý bình thường, không phải nói về hình.
        for (const ok of ["I can't see how you got 12; count the boxes one at a time.", "We do not see a carry in your sum; add the ones again."]) {
            const spy = vi.spyOn(gateway, "streamChat").mockResolvedValueOnce(reply(ok));
            expect((await generateHint(prep(req(numeric, { value: 4 }, { language: "en", hint_level: 3 })))).hint).toBe(ok);
            expect(spy).toHaveBeenCalledTimes(1);
            spy.mockRestore();
        }
        const spy = vi.spyOn(gateway, "streamChat").mockResolvedValueOnce(reply("I can not see the picture, so count again.")).mockResolvedValueOnce(reply("Count each bird in the picture again."));
        expect((await generateHint(prep(req(numeric, { value: 3 }, { language: "en", hint_level: 2 })))).hint).toBe("Count each bird in the picture again.");
        spy.mockRestore();
    });
});

describe("gợi ý chính tả hỏi/ngã không dạy mẹo giọng đọc (prod 09/12)", () => {
    // Bài chính tả giáo viên tự soạn (không có chữ trong ngoặc): vẫn gọi model, có các bộ chặn.
    const spell = {
        type: "FILL_BLANK", title: "Dấu hỏi, dấu ngã", points: 10, section: null,
        content: { text: "Em {{1}} tay trước khi ăn.", blanks: [{ answers: ["rửa"], caseSensitive: false }], explanation: 'Đáp án: "rửa" (dấu hỏi).' },
    };
    const gateway = () => import("../src/llm/gateway.js");
    const reply = (hint: string) => ({ content: JSON.stringify({ hint }), usage: { promptTokens: 10, completionTokens: 5 }, model: "test" }) as never;

    it("nhận ra câu tả giọng/cách đọc dấu hỏi, ngã; câu thường và dấu hỏi chấm thì không", () => {
        for (const bad of [
            "Em thử đọc to hai từ này xem nhé! Khi nói, giọng của em có bị thắt lại ở giữa không? Nếu có thì đó là dấu hỏi.",
            "Dấu ngã đọc lên cao rồi gãy giọng, em nghe lại nhé.",
            "Từ này hỏi hay ngã? Em phát âm thử xem.",
            "Dấu ngã nghe như giọng bị ngắt quãng.".normalize("NFD"),
            "Em thử đọc to và xem từ này cần thêm dấu thanh nào để chỉ cái ghế nằm của bà?",
        ]) expect(describesToneSound(bad), bad).toBe(true);
        for (const ok of [
            "Em gần đúng rồi! Em nghĩ xem từ ở chỗ trống nghĩa là gì, rồi kiểm tra lại dấu hỏi hay dấu ngã nhé.",
            "Em đọc to cả câu rồi nghĩ xem câu nói về việc gì nhé.",
            "Câu hỏi thì cuối câu có dấu hỏi chấm, khi đọc em lên giọng nhé.",
            "Bạn nhỏ bị ngã, giọng bạn ấy run run. Em chọn từ hợp với câu nhé.",
            "Em muốn làm sạch tay thì dùng từ nào? Kiểm tra dấu hỏi nhé.",
        ]) expect(describesToneSound(ok), ok).toBe(false);
    });

    it("nói hẳn ô cần dấu nào = lộ đáp án; hỏi để học sinh chọn thì được", async () => {
        for (const bad of [
            "Chỗ trống 2 thiếu dấu hỏi. Chỗ trống 3 là đồ vật để nằm.",
            "Chỗ trống 2 thiếu dấu hỏi ở cuối. Chỗ trống 3 cần chữ cái đầu là 'v' và có dấu ngã, em thử lại nhé!",
            "Từ này cần thêm dấu ngã nhé.".normalize("NFD"),
            "Chỗ 1 dùng dấu hỏi, dấu ngã dùng ở chỗ 2.",
        ]) expect(assertsMark(bad), bad).toBe(true);
        for (const ok of [
            "Từ nào cần dấu hỏi, từ nào cần dấu ngã?",
            "Em đọc kỹ lại câu xem hai từ này cần dấu hỏi hay dấu ngã nhé.",
            "Em đã chọn đúng từ nhưng bị ngược dấu hỏi và dấu ngã. Hãy xem chỗ nào cần dấu hỏi, chỗ nào cần dấu ngã nhé.",
            "Em hãy thêm dấu hỏi hoặc dấu ngã vào từng từ nhé.",
            "Cuối câu hỏi có dấu hỏi chấm.",
            "Em kiểm tra lại dấu ở chỗ trống thứ hai, chữ \"vong\" nhé.",
        ]) expect(assertsMark(ok), ok).toBe(false);
        const three = { ...spell, content: { ...spell.content, text: "Em {{1}} cửa. Mẹ {{2}} trưa trên {{3}}.", blanks: ["mở", "nghỉ", "võng"].map((a) => ({ answers: [a], caseSensitive: false })) } };
        const good = "Em xem lại chỗ trống thứ hai và thứ ba: mỗi chỗ cần dấu hỏi hay dấu ngã?";
        const spy = vi.spyOn(await gateway(), "streamChat").mockResolvedValueOnce(reply("Chỗ trống 2 thiếu dấu hỏi nhé.")).mockResolvedValueOnce(reply(good));
        expect((await generateHint(prep(req(three, { blanks: ["mở", "nghi", "ro"] }, { hint_level: 2 })))).hint).toBe(good);
        expect(String(spy.mock.calls[1]?.[0].messages.at(-1)?.content)).toMatch(/gives the answer away/);
        spy.mockRestore();
    });

    it("near-miss dấu được server viết, không hỏi model về dấu cụ thể", async () => {
        const spy = vi.spyOn(await gateway(), "streamChat");
        const out = await generateHint(prep(req(spell, { blanks: ["rua"] }, { hint_level: 1 })));
        expect(out).toMatchObject({ model: "template", hint: "Em gần đúng rồi! Chữ em điền còn thiếu hoặc sai dấu, em kiểm tra lại các dấu nhé.", usage: { promptTokens: 0, completionTokens: 0 } });
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
    });

    it("bài dấu câu (đáp án \"?\") được nói \"dấu hỏi ... lên giọng\"", async () => {
        const punct = { ...spell, content: { text: "Bạn tên là gì{{1}}", blanks: [{ answers: ["?"], caseSensitive: false }], explanation: "Câu hỏi kết thúc bằng dấu chấm hỏi." } };
        const ok = "Dấu hỏi ở cuối câu dùng khi em muốn hỏi bạn, lúc đọc em lên giọng nhé.";
        const spy = vi.spyOn(await gateway(), "streamChat").mockResolvedValueOnce(reply(ok));
        expect((await generateHint(prep(req(punct, { blanks: ["."] })))).hint).toBe(ok);
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();
    });

    it("bài luyện dấu có chữ trong ngoặc (server tạo): server tự viết gợi ý theo vị trí ô, không gọi model", async () => {
        const two = { ...spell, content: { ...spell.content, text: "Em {{1}} (rưa) tay. Bà ngồi {{2}} (vong) ru em.", blanks: [{ answers: ["rửa"], caseSensitive: false }, { answers: ["võng"], caseSensitive: false }] } };
        const spy = vi.spyOn(await gateway(), "streamChat").mockResolvedValue(reply("Từ ở chỗ 2 là cái giường nhỏ."));
        const hint = async (typed: string[], hint_level: 1 | 2 | 3, language = "vi") => generateHint(prep(req(two, { blanks: typed }, { hint_level, language })));
        expect(await hint(["rưa", "vong"], 1)).toMatchObject({ model: "template", hint: "Em gần đúng rồi! Em xem lại dấu ở chỗ trống số 1 và 2 nhé.", usage: { promptTokens: 0 } });
        expect((await hint(["Rưa ", "vong"], 2)).hint).toBe("Em viết đúng chữ rồi, chỉ sai dấu ở chỗ trống số 1 và 2. Mỗi từ cần dấu hỏi hay dấu ngã?");
        // "rua" thiếu ư: thêm dấu hỏi vẫn ra "rủa" → không nói "đúng chữ rồi".
        expect((await hint(["rua", "vong"], 2)).hint).toBe("Các chỗ trống số 1 và 2 chưa đúng. Em viết đủ các chữ như từ trong ngoặc, rồi chọn dấu hỏi hay dấu ngã nhé.");
        expect((await hint(["rữa", "võng"], 2)).hint).toBe("Em viết đúng chữ rồi, chỉ sai dấu ở chỗ trống số 1. Từ đó cần dấu hỏi hay dấu ngã?");
        expect((await hint(["rửa", "ro"], 2)).hint).toBe("Từ ở chỗ trống số 2 chưa đúng. Em viết đủ các chữ như từ trong ngoặc, rồi chọn dấu hỏi hay dấu ngã nhé.");
        expect((await hint(["", "vong"], 1)).hint).toBe("Em xem lại chỗ trống số 1 và 2 nhé.");
        expect((await hint(["rửa", "vong"], 3)).hint).toBe("Em đọc lại cả câu. Ở chỗ trống số 2, em thử cả dấu hỏi và dấu ngã, chọn cách viết em thấy quen mắt nhé.");
        expect((await hint(["rửa", "ro"], 3)).hint).toMatch(/^Em đọc lại cả câu\. Ở chỗ trống số 2, em viết đủ các chữ như từ trong ngoặc, rồi thử/);
        expect((await hint(["rưa", "vong"], 2, "vi-VN")).hint).toMatch(/^Em viết đúng chữ rồi/);
        expect((await hint(["rưa", "vong"], 2, "en")).hint).toBe("The letters are right; only the mark is wrong in blanks 1 and 2. Does each word need dấu hỏi or dấu ngã?");
        expect((await hint(["rửa", "ro"], 2, "en")).hint).toBe("Blank 2 is not right yet. Copy the letters from the brackets, then choose dấu hỏi or dấu ngã.");
        expect(spy).not.toHaveBeenCalled();
        // Các dạng lỗi gần đúng khác cũng do server viết; lỗi sai hẳn vẫn đi qua model.
        for (const content of [
            { ...two.content, text: "Em {{1}} (rửa) tay. Bà ngồi {{2}} (vong) ru em." },
            { ...two.content, blanks: [two.content.blanks[0]!, { answers: ["võng", "vòng"], caseSensitive: false }] },
            { ...two.content, blanks: [two.content.blanks[0]!, { answers: ["võng"], caseSensitive: true }] },
        ]) {
            spy.mockClear();
            expect((await generateHint(prep(req({ ...two, content }, { blanks: ["rua", "vong"] })))).model).toBe("template");
            expect(spy).not.toHaveBeenCalled();
        }
        spy.mockClear();
        const mixed = { ...spell, content: { ...spell.content, text: "Em {{1}} tay. Bà ngồi {{2}} ru em.", blanks: [{ answers: ["rửa"], caseSensitive: false }, { answers: ["võng"], caseSensitive: false }] } };
        await generateHint(prep(req(mixed, { blanks: ["rua", "ghế"] })));
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });

    it("bài không có chữ trong ngoặc:near-miss cùng kiểu do server viết; near-miss lẫn kiểu vẫn gọi model", async () => {
        const plain = { ...spell, content: { ...spell.content, text: "Em {{1}} tay. Bà ngồi {{2}} ru em.", blanks: [{ answers: ["rửa"], caseSensitive: false }, { answers: ["võng"], caseSensitive: false }] } };
        const spy = vi.spyOn(await gateway(), "streamChat").mockResolvedValue(reply("Em viết là rửa và võng nhé."));
        expect((await generateHint(prep(req(plain, { blanks: ["rưa", "vong"] })))).hint).toBe("Em gần đúng rồi! Chữ em điền ở chỗ trống số 1 và 2 còn thiếu hoặc sai dấu, em kiểm tra lại các dấu nhé.");
        expect(spy).not.toHaveBeenCalled();
        expect(await generateHint(prep(req(plain, { blanks: ["rưa", "ghế"] })))).toMatchObject({ model: "template", hint: expect.stringMatching(/quanh chỗ trống/) }); // model lộ 2 lần → câu mẫu bài điền
        expect(spy).toHaveBeenCalledTimes(2);
        spy.mockRestore();
    });

    it("mọi near-miss cùng kiểu đều do server viết; sai kiểu khác vẫn gọi model", async () => {
        const spy = vi.spyOn(await gateway(), "streamChat").mockResolvedValue(reply("Em viết là đổ và mẹ nhé."));
        const toneTwo = { ...spell, content: { ...spell.content, text: "Em {{1}} (rưa) tay. Bà ngồi {{2}} (vong) ru em.", blanks: [{ answers: ["rửa"], caseSensitive: false }, { answers: ["võng"], caseSensitive: false }] } };
        for (const content of [
            { ...toneTwo.content, text: "Em {{1}} (rửa) tay. Bà ngồi {{2}} (vong) ru em." },
            { ...toneTwo.content, blanks: [toneTwo.content.blanks[0]!, { answers: ["võng", "vòng"], caseSensitive: false }] },
            { ...toneTwo.content, blanks: [toneTwo.content.blanks[0]!, { answers: ["võng"], caseSensitive: true }] },
        ]) {
            spy.mockClear();
            const result = await generateHint(prep(req({ ...toneTwo, content }, { blanks: ["rua", "vong"] })));
            expect(result.model).toBe("template");
            expect(spy).not.toHaveBeenCalled();
        }
        const heavy = { ...spell, content: { ...spell.content, text: "{{1}} (me) ngồi trên {{2}} (vong).", blanks: [{ answers: ["mẹ"], caseSensitive: false }, { answers: ["võng"], caseSensitive: false }] } };
        expect(await generateHint(prep(req(heavy, { blanks: ["moi", "võng"] })))).toMatchObject({ model: "template", hint: expect.stringMatching(/quanh chỗ trống/) });
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });
});

describe("POST /api/moov-app/activities/hint", () => {
    it("gate key, 400 theo hợp đồng, 200 + cache, 422 khi gợi ý lộ đáp án", async () => {
        const app = Fastify();
        registerMoovAppRoutes(app);
        const url = "/api/moov-app/activities/hint";
        const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
        const post = (payload: object) => app.inject({ method: "POST", url, headers, payload });

        expect((await app.inject({ method: "POST", url, payload: req(numeric, { value: 4 }) })).statusCode).toBe(401);
        for (const [payload, code] of [
            [{ ...req(numeric, { value: 4 }), hint_level: 4 }, "INVALID_REQUEST"],
            [{ ...req(numeric, { value: 4 }), extra: 1 }, "INVALID_REQUEST"],
            [req({ ...numeric, type: "WRITING" }, { text: "x" }), "HINT_TYPE_NOT_SUPPORTED"],
            [req(numeric, { value: 6 }), "ANSWER_IS_CORRECT"],
        ] as const) {
            const r = await post(payload);
            expect([r.statusCode, r.json().error.code]).toEqual([400, code]);
        }

        for (const [activity, answer] of [[numeric, { value: 4 }], [fill, { blanks: ["lá", "rễ"] }], [mcq, { selected: ["c"] }]] as const) {
            const first = await post(req(activity, answer, { hint_level: 2 }));
            expect(first.statusCode).toBe(200);
            expect(first.json()).toMatchObject({ hint_level: 2, cached: false, meta: { model: "mock" } });
            expect(first.json().hint).toMatch(/bậc II/);
            // Học sinh khác sai y hệt (khác hoa/thường, khoảng trắng) → cache.
            const again = await post(req(activity, "blanks" in answer ? { blanks: ["LÁ ", "Rễ"] } : answer, { hint_level: 2 }));
            expect(again.json()).toMatchObject({ hint: first.json().hint, cached: true, meta: { prompt_tokens: 0 } });
        }

        // Near-miss được server viết trực tiếp thay vì để model lộ đáp án.
        const leakyFill = { ...fill, title: "[leak] Điền từ" };
        const saved = await post(req(leakyFill, { blanks: ["lá", "khi khong"] }));
        expect(saved.json()).toMatchObject({ hint: expect.stringMatching(/sai dấu/), meta: { model: "template" } });
        expect((await post(req(leakyFill, { blanks: ["lá", "khi khong"] }, { language: "en" }))).json().hint).toMatch(/accent marks/);

        // Sai hẳn mà model lộ đáp án cả 2 lượt: câu mẫu bài điền thay vì 422 (22/12); chưa làm thì câu mẫu không nói "thử lại".
        const fellBack = await post(req(leakyFill, { blanks: ["lá", "rễ cây"] }));
        expect(fellBack.statusCode).toBe(200);
        expect(fellBack.json()).toMatchObject({ hint: expect.stringMatching(/quanh chỗ trống rồi thử lại/), meta: { model: "template" } });
        expect((await post(req(leakyFill, { blanks: ["lá", "rễ cây"] }, { language: "en" }))).json().hint).toMatch(/around the blank, then try again/);
        expect((await post(req(leakyFill, {}))).json()).toMatchObject({ hint: expect.stringMatching(/cần điền gì/), meta: { model: "template" } });
        // Đáp án "chậm" trùng chữ của câu mẫu: câu mẫu không phụ thuộc đáp án nên vẫn dùng được (review 26/12).
        const slow = { ...mcq, content: { ...mcq.content, prompt: [{ type: "TEXT", markdown: '[leak] Trong câu "Rùa bò chậm", từ nào chỉ đặc điểm?' }], options: [{ id: "a", text: "Rùa", correct: false }, { id: "b", text: "bò", correct: false }, { id: "c", text: "chậm", correct: true }] } };
        expect((await post(req(slow, { selected: ["a"] }))).json()).toMatchObject({ hint: expect.stringMatching(/thật chậm/), meta: { model: "template" } });
        // MCQ cũng có câu mẫu (26/12: luật đề chép sẵn lựa chọn bắt thêm gợi ý, 3/30 lượt hỏng cả 2 lần).
        const leakyMcq = { ...mcq, content: { ...mcq.content, prompt: [{ type: "TEXT", markdown: "[leak] What color is a banana?" }] } };
        expect((await post(req(leakyMcq, { selected: ["a"] }))).json()).toMatchObject({ hint: expect.stringMatching(/xét từng lựa chọn/), meta: { model: "template" } });
        // Đáp án là chữ có trong câu mẫu ("câu") thì câu mẫu cũng lộ → vẫn 422 như trước.
        const wordInTemplate = { ...leakyFill, content: { text: "Mỗi {{1}} thường có chủ ngữ và vị ngữ.", blanks: [{ answers: ["câu"], caseSensitive: false }] } };
        const leakedTemplate = await post(req(wordInTemplate, { blanks: ["bài"] }));
        expect(leakedTemplate.statusCode).toBe(422);
        expect(leakedTemplate.json()).toEqual({ error: HINT_INVALID });

        const leaky = { ...numeric, content: { ...numeric.content, prompt: [{ type: "TEXT", markdown: "[leak] Dây 10 cm cắt 4 cm?" }] } };
        const failed = await post(req(leaky, { value: 4 }));
        expect(failed.statusCode).toBe(422);
        expect(failed.json()).toEqual({ error: HINT_INVALID });
        await app.close();
    });
});

describe("hint trước khi nộp bài", () => {
    it("MCQ với student_answer rỗng: chuẩn bị được, không lộ đáp án trong dữ liệu chấm", async () => {
        const { prepareHint } = await import("../src/evaluation/hint.js");
        const p = prepareHint({
            activity: { type: "MCQ", title: "Q", content: { prompt: [{ type: "TEXT", markdown: "2+2?" }], options: [{ id: "a", text: "3", correct: false }, { id: "b", text: "4", correct: true }] } },
            student_answer: {},
            hint_level: 1,
            language: "vi",
        });
        expect("error" in p).toBe(false);
        if (!("error" in p)) expect(p.grade.missedOptions).toEqual(["b"]);
    });
});

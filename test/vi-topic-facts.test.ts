import { describe, expect, it } from "vitest";
import { buildActivityMessages, fixSpellingRule, settledByCode, toActivity, wrongSpellingRule, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";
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

    it("lời giải nêu luật ngược → code viết lại; nêu đúng hay phủ định thì giữ", () => {
        expect(fixSpellingRule("Viết gh trước e (ghế), viết ng trước u (ngủ) và viết ng trước e (nghe).")).toBe("Quy tắc: viết gh trước i, e, ê; viết g trước các chữ còn lại. Viết ngh trước i, e, ê; viết ng trước các chữ còn lại.");
        expect(wrongSpellingRule('Chữ **c** đứng trước các nguyên âm a, o, ê.')).toContain("c đứng trước các nguyên âm a, o, ê");
        expect(wrongSpellingRule("k luôn đứng trước a và o")).not.toBeNull();
        for (const ok of ["Âm c đứng trước i, e, ê viết là **k**.", "Khi ng đứng trước i, e, ê, ta thêm h thành ngh.", "Lỗi hay gặp: viết ng trước e, ê, i.", "Khi g đứng trước i, hai chữ ghép thành gi.", "Đừng viết ng trước e.", "Khi c đứng trước i, e, ê, ta dùng chữ k.", "Khi âm ng đứng trước i, e, ê, em viết ngh.", "Âm c đứng trước i, e, ê ghi là k.", "Âm c trước i, e, ê: viết k.", "Viết g trước i trong từ gì, gìn.", "Viết gh trước e, viết ng trước ô (ngồi).", 'Chữ "k" được viết trước các nguyên âm i, y, e, ê.', "Chữ c không đứng trước i, e, ê.", "Không viết ng trước e.", "Ta viết ngh trước nguyên âm i, e và ê.", "Bé đi học trước anh."]) {
            expect(wrongSpellingRule(ok), ok).toBeNull();
            expect(fixSpellingRule(ok)).toBe(ok);
        }
        expect(wrongSpellingRule("Viết g trước e, ê, i và viết gh trước a, o.")).not.toBeNull();
        expect(wrongSpellingRule("Viết ng trước e, ê, i còn ngh đứng trước các âm còn lại.")).not.toBeNull();
        const fill = (subject: string) => toActivity(input({ requested_type: "FILL_BLANK", topic: "Quy tắc viết g, gh, ng, ngh", subject }), { title: "Chính tả", text: "Chị thích {{1}}e nhạc.", blanks: [{ answers: ["ngh"], caseSensitive: false }], explanation: "Viết ng trước e (nghe)." }).content as { explanation: string };
        expect(fill("Tiếng Việt").explanation).toBe("Quy tắc: viết ngh trước i, e, ê; viết ng trước các chữ còn lại.");
        // Bài khác nói về thứ tự chữ cái: không phải luật chính tả.
        const abc = toActivity(input({ requested_type: "MCQ", topic: "Thứ tự bảng chữ cái" }), { title: "Bảng chữ cái", question: "Tên nào đứng trước?", options: [{ text: "Cúc", correct: true }, { text: "Em", correct: false }], explanation: "Vì chữ c đứng trước chữ e nên Cúc đứng trước Em." });
        expect((abc.content as { explanation: string }).explanation).toContain("Cúc đứng trước Em");
        const card = () => toActivity(input({ topic: "Âm ngh", requested_type: "FLASHCARD" }), { title: "Âm ngh", cards: [{ front: "ngh", back: "Đứng trước i, e, ê." }, { front: "ng", back: "Viết ng trước e." }] });
        expect(card).toThrow(/"ng trước e" is wrong/);
        const quiz = toActivity(input({ topic: "Âm ngh", requested_type: "MCQ" }), { title: "Âm ngh", question: "Câu nào đúng?", options: [{ text: "Viết ngh trước e", correct: true }, { text: "Viết ng trước e", correct: false }], explanation: "Viết ngh trước e." });
        expect((quiz.content as { options: { text: string }[] }).options.map((o) => o.text)).toContain("Viết ng trước e");
        const lesson = () => toActivity(input({ topic: "Quy tắc viết g, gh, ng, ngh" }), { title: "Quy tắc chính tả", blocks: [{ type: "TEXT", markdown: "Viết **g** trước e, ê, i." }] });
        expect(lesson).toThrow(expect.objectContaining({ soft: true, message: expect.stringContaining('the spelling rule "g trước e, ê, i" is wrong') }));
    });

    it("lựa chọn sai mà viết đúng chính tả → đổi thành cách viết sai", () => {
        const c = (topic: string, over = {}) => toActivity(input({ requested_type: "MCQ", topic, ...over }), { title: "Chính tả", question: "Từ nào được viết **đúng** chính tả?", options: [{ text: "nghe nhạc", correct: false }, { text: "ngỉ ngơi", correct: false }, { text: "nghỉ ngơi", correct: true }], explanation: "Vì viết ngh trước i." }, () => 0.99).content as { options: { text: string; correct: boolean }[]; explanation: string };
        for (const topic of ["Âm ngh", "Quy tắc viết g, gh, ng, ngh"]) {
            expect(c(topic).options.map((o) => o.text).sort(), topic).toEqual(["nghỉ ngơi", "nge nhạc", "ngỉ ngơi"].sort());
            expect(c(topic).explanation).toContain("viết ngh trước i, e, ê");
        }
        expect(c("Từ ngữ về âm nhạc").options.map((o) => o.text)).toContain("nghe nhạc");
    });

    it("câu \"viết đúng chính tả\": chỉ giữ lựa chọn sai chắc chắn trái luật", () => {
        const c = (options: string[], over = {}) => (toActivity(input({ requested_type: "MCQ", topic: "Quy tắc viết c, k, q", ...over }), { title: "Chính tả", question: "Từ nào được viết **đúng** chính tả?", options: options.map((text, i) => ({ text, correct: i === 0 })), explanation: "Viết k trước e." }, () => 0.99).content as { options: { id: string; text: string }[] }).options;
        const texts = (...a: Parameters<typeof c>) => c(...a).map((o) => o.text).sort();
        expect(texts(["kéo", "ki", "céo", "qéo"])).toEqual(["céo", "kéo", "qéo"]);
        expect(c(["kéo", "ki", "céo", "qéo"]).map((o) => o.id)).toEqual(["a", "b", "c"]);
        // Không lựa chọn nào chắc sai → cách viết sai của chính đáp án.
        expect(texts(["cá", "kí", "ki"])).toEqual(["cá", "ká", "qá"]);
        // Đáp án đánh dấu nhầm (hay code không biết): không đụng tới lựa chọn nào.
        for (const list of [["cuyển sách", "quyển sách", "kuyển sách"], ["cuả cam", "quả cam", "kuả cam"], ["cuyển sách", "kuyển sách", "qyển sách"], ["cuốc", "quốc", "kuốc"], ["con ká", "con cá", "con qá"], ["cua", "qua", "kua"], ["quả cam", "cuả cam", "quã cam"], ["quốc ca", "cuốc ca", "kuốc ca", "quấc ca"]]) expect(texts(list), list[0]).toEqual([...list].sort());
        // Câu hỏi còn ngữ cảnh khác: code không chắc.
        const asked = (question: string, topic: string, list: string[]) => {
            const a = toActivity(input({ requested_type: "MCQ", topic }), { title: "Chính tả", question, options: list.map((text, i) => ({ text, correct: i === 0 })), explanation: "Nhớ luật chính tả." }, () => 0.99).content as { options: { text: string }[] };
            expect(settledByCode(a), question).toBe(false);
            expect((a as unknown as { explanation: string }).explanation).toBe("Nhớ luật chính tả.");
            return a.options.map((o) => o.text).sort();
        };
        for (const [q, topic, list] of [["Điền vào chỗ trống: Bé ___ ngơi. Từ nào viết đúng chính tả?", "Âm ngh", ["nghĩ", "nghỉ", "ngỉ"]], ["Mẹ ___ chuyện cho bé. Chọn từ viết đúng.", "Quy tắc viết c, k, q", ["kẻ", "kể", "cể"]], ["Từ nào viết đúng chính tả?", "Quy tắc viết c, k, q", ["cuyển sách", "quyển sách", "kuyển sách"]],
            ["Từ nào viết đúng theo quy tắc viết chữ k?", "Quy tắc viết c, k, q", ["cá", "kẻ", "cẻ"]]] as const) expect(asked(q, topic, [...list])).toEqual([...list].sort());
        for (const wrong of ["nghĩ ngơi", "nghi ngơi"]) expect(texts([wrong, "nghỉ ngơi", "ngỉ ngơi"], { topic: "Âm ngh" }), wrong).toEqual([wrong, "nghỉ ngơi", "ngỉ ngơi"].sort());
        expect(texts(["nghỉ ngơi", "nghi ngơi"], { topic: "Âm ngh" })).toEqual(["nghỉ ngơi", "ngỉ ngơi"].sort());
        expect(texts(["nghỉ ngơi", "nghi ngơi"], { topic: "Quy tắc viết g, gh, ng, ngh" })).toEqual(["nghỉ ngơi", "ngỉ ngơi"].sort());
        // Thay không đủ thì giữ cả câu, không để còn hai lựa chọn.
        expect(texts(["nghỉ ngơi", "nghĩ ngơi", "nghi ngơi", "ngỉ ngơi"], { topic: "Âm ngh" })).toEqual(["nghỉ ngơi", "nghĩ ngơi", "nghi ngơi", "ngỉ ngơi"].sort());
        // "gi" không theo luật g/gh, bài khác: giữ nguyên.
        expect(texts(["giếng", "gì", "gế"], { topic: "Quy tắc viết g, gh" })).toEqual(["giếng", "gì", "gế"].sort());
        expect(texts(["kéo", "ki", "céo"], { topic: "Từ chỉ đồ vật" })).toEqual(["céo", "ki", "kéo"]);
    });

    it("câu hỏi từ viết CHƯA đúng: giữ nguyên lựa chọn", () => {
        for (const [topic, list] of [["Quy tắc viết g, gh, ng, ngh", ["nge nhạc", "ghế gỗ", "ngôi nhà"]], ["Quy tắc viết c, k, q", ["cuyển sách", "kéo", "cá vàng"]], ["Phân biệt c/k", ["céo", "con cá", "mắt kính"]]] as const) for (const ask of ["chưa đúng", "sai", "không đúng", "cần sửa lại để viết đúng"]) {
            const a = toActivity(input({ requested_type: "MCQ", topic }), { title: "Chính tả", question: `Từ nào viết ${ask} chính tả?`, options: list.map((text, i) => ({ text, correct: i === 0 })), explanation: "Nhớ luật chính tả." }, () => 0.99).content as { options: { text: string }[]; explanation: string };
            expect(a.options.map((o) => o.text).sort(), topic + ask).toEqual([...list].sort());
            expect(a.explanation).toBe("Nhớ luật chính tả.");
            expect(settledByCode(a)).toBe(false);
        }
    });

    it("câu code chắc thì không hỏi lại model", () => {
        const mcq = (question: string, options: readonly string[]) => toActivity(input({ requested_type: "MCQ", topic: "Điền c/k/q" }), { title: "Chính tả", question, options: options.map((text, i) => ({ text, correct: i === 0 })), explanation: "Nhớ luật chính tả." }).content;
        for (const [q, o] of [["Điền chữ vào chỗ trống: **...éo** (dụng cụ cắt giấy)", ["k", "c", "q"]], ["Điền chữ: **...**á", ["c", "k", "q"]], ["Điền chữ: __éo", ["k", "c", "q"]], ["Từ nào viết đúng chính tả?", ["kéo", "ki"]],
            ["Từ nào được viết với âm **ngh**?", ["nghe nhạc", "người", "ngủ"]]] as const) expect(settledByCode(mcq(q, o)), q).toBe(true);
        for (const [q, o, word] of [["Điền chữ: ...éo", ["c", "k", "q"], "céo"], ["Điền chữ: **...ê** (nơi ở)", ["q", "c", "k"], "qê"], ["Điền chữ: ...u (trái cây)", ["q", "c", "k"], "qu"]] as const) expect(() => mcq(q, o), q).toThrow(`gives "${word}"`);
        const shown = (q: string, o: string[]) => (mcq(q, o) as { prompt: { markdown: string }[] }).prompt[0]!.markdown;
        expect(shown("Điền chữ vào từ: **...ính** (dụng cụ cắt giấy).", ["k", "c", "q"])).toBe("Điền chữ vào từ: **...ính**.");
        expect(shown("Điền chữ vào từ: **...ua** (con vật có càng).", ["c", "k", "q"])).toContain("(con vật có càng)");
        // "cua", "qua" đều là từ nên code không chắc.
        for (const [q, o] of [["Điền chữ: ...ua", ["c", "k", "q"]], ["Từ nào là đồ vật?", ["kéo", "ki"]], ["Từ nào có âm ng?", ["ngủ", "nghỉ ngơi"]], ["Từ nào không có âm ngh?", ["ngủ", "nghe"]],
            // "học", "bóng" cũng có chữ đó; câu hỏi còn điều kiện khác; tên riêng, từ mượn; câu hỏi về luật chứ không phải điền vào từ.
            ["Từ nào có chữ c?", ["cá", "học", "kẹo"]], ["Từ nào có chữ ng?", ["ngủ", "bo\u0301ng", "ghế"]], ["Từ nào có chữ ng?", ["bóng", "ghế", "kẹo"]], ["Từ nào có chữ c ở cuối?", ["cá", "học", "kẹo"]], ["Từ nào bắt đầu bằng chữ c và chỉ con vật?", ["cốc", "kiến", "quạ"]],
            ["Chỉ con vật: từ nào bắt đầu bằng chữ c?", ["cốc", "kiến", "quạ"]], ["Trước a, o, u,...em viết chữ nào?", ["c", "k", "q"]], ["Điền chữ: tỉnh ...on Tum", ["K", "C", "Q"]],
            ["Từ nào chỉ con vật và bắt đầu bằng chữ c?", ["cốc", "kiến", "quạ"]], ["Từ nào chỉ con vật và viết đúng chính tả?", ["kéo", "cá"]], ["Từ nào viết đúng chính tả?", ["cuyển sách", "kuyển sách", "qyển sách"]],
            ["Trước các nguyên âm a, ă, â, o, ô, ơ, u, ư… em viết chữ nào?", ["c", "k", "q"]], ["Khi đứng trước i, e, ê… âm “cờ” được viết bằng chữ nào?", ["k", "c", "q"]], ["Điền chữ: chim ...u gáy", ["c", "k", "q"]],
            ["Điền chữ: Bắc ...ạn", ["k", "c", "q"]], ["Điền chữ: quần ...a-ki", ["k", "c", "q"]], ["Điền chữ: hát ...araoke", ["k", "c", "q"]], ["Chữ nào không điền được vào ...éo?", ["c", "k"]]] as const) expect(settledByCode(mcq(q, o)), q).toBe(false);
    });

    it("ô điền: đáp án trái luật thì sửa theo chữ đứng sau ô", () => {
        const answers = (text: string, ...a: string[]) => (toActivity(input({ requested_type: "FILL_BLANK", topic: "Quy tắc viết g, gh, ng, ngh" }), { title: "Chính tả", text, blanks: a.map((x) => ({ answers: [x], caseSensitive: false })), explanation: "Nhớ luật chính tả." }).content as { blanks: { answers: string[] }[] }).blanks.map((b) => b.answers[0]);
        expect(answers("Con {{1}}ười bơi rất nhanh. Em {{2}}ỉ ngơi. Cái {{3}}ế.", "ngh", "ng", "gh")).toEqual(["ng", "ngh", "gh"]);
        expect(answers("Cái {{1}} ghế.", "gh")).toEqual(["gh"]);
        expect(answers("Nước {{1}}iếng rất mát. Bé {{2}}ồi học.", "g", "ng")).toEqual(["g", "ng"]);
        const given = toActivity(input({ requested_type: "FILL_BLANK", topic: "Quy tắc viết g, gh, ng, ngh" }), { title: "Chính tả", text: "1. Cái {{1}}ế (gh)\n2. Con {{2}}à (con vật)", blanks: ["gh", "g"].map((x) => ({ answers: [x], caseSensitive: false })), explanation: "Nhớ luật chính tả." }).content as { text: string };
        expect(given.text).toBe("1. Cái {{1}}ế\n2. Con {{2}}à (con vật)");
        // Tên riêng viết hoa, từ mượn, bài tiếng Anh: đáp án vốn đúng.
        expect(answers("Bạn {{1}}uyễn An ở {{2}}on Tum. Anh mặc quần {{3}}a-ki, hát {{4}}araoke.", "Ng", "K", "k", "k")).toEqual(["Ng", "K", "k", "k"]);
        const en = toActivity(input({ requested_type: "FILL_BLANK", topic: "Âm c, k", subject: "Tiếng Anh" }), { title: "Chữ c và k", text: "Thành phố là {{1}}ity.", blanks: [{ answers: ["c"], caseSensitive: false }], explanation: "Nhớ mặt chữ tiếng Anh." }).content as { blanks: { answers: string[] }[] };
        expect(en.blanks[0]!.answers[0]).toBe("c");
        for (const text of ["Bắc {{1}}ạn rất đẹp.", "Hồng {{1}}ông rất đông.", "Nhà em ở {{1}}on Tum."]) {
            const name = toActivity(input({ requested_type: "FILL_BLANK", topic: "Quy tắc viết c, k, q" }), { title: "Chính tả", text, blanks: [{ answers: ["k"], caseSensitive: false }], explanation: "Tên riêng này viết bằng chữ k." }).content as { blanks: { answers: string[] }[]; explanation: string };
            expect([name.blanks[0]!.answers[0], name.explanation], text).toEqual(["k", "Tên riêng này viết bằng chữ k."]);
        }
        const well = toActivity(input({ requested_type: "FILL_BLANK", topic: "Quy tắc viết g, gh, ng, ngh" }), { title: "Chính tả", text: "Nước {{1}}iếng rất mát.", blanks: [{ answers: ["g"], caseSensitive: false }], explanation: "Giếng viết bằng gi." }).content as { explanation: string };
        expect(well.explanation).toBe("Giếng viết bằng gi.");
        const copy = toActivity(input({ requested_type: "FILL_BLANK", topic: "Quy tắc viết c, k, q" }), { title: "Chính tả", text: "Chép lại từ trong ngoặc: {{1}} (con cá)", blanks: [{ answers: ["con cá"], caseSensitive: false }], explanation: "Chép đúng từng chữ." }).content as { text: string };
        expect(copy.text).toContain("(con cá)");
    });
});

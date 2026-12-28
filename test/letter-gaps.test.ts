import { describe, expect, it } from "vitest";
import { buildActivityMessages, fillInBlanks, toActivity, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";
import { findLeak } from "../src/evaluation/hint.js";
import { latexToPlain } from "../src/evaluation/latex-plain.js";
import { dropLeaks, dropStaleGaps, gapped, letterGapLesson, namesMissingLetter, printGaps, shownWord } from "../src/evaluation/letter-gaps.js";

const input = (type: string, topic: string, over: Partial<ActivityGenerateRequestT> = {}) => ({
    requested_type: type, lesson_kind: "STANDARD", subject: "English (foreign language)", level: "A1 Movers", learner_age: 9, instruction_language: "vi", content_language: "en",
    topic, objective: null, instructions: null, source: null, ...over,
}) as ActivityGenerateRequestT;
const userTurn = (i: ActivityGenerateRequestT) => String(buildActivityMessages(i).at(-1)!.content);
const blanks = (...answers: string[]) => answers.map((a) => ({ answers: [a], caseSensitive: false }));
const fill = (topic: string, text: string, ...answers: string[]) => toActivity(input("FILL_BLANK", topic), { title: "Spelling Practice", text, blanks: blanks(...answers), explanation: "Read the words again." }).content as { text: string; blanks: { answers: string[] }[] };

describe("bài \"điền chữ cái còn thiếu\" tiếng Anh: server in từ khuyết chữ (giáo trình Explorer A1, 27/12)", () => {
    it("nhận ra chủ đề người thật gõ: tiếng Anh, tiếng Việt có dấu, không dấu, từ khuyết sẵn", () => {
        for (const topic of ["Fill letters: shoulder, stomach, neck", "Fill in the missing letters: waterfall", "Missing letters: balcony", "điền chữ cái còn thiếu pineapple, onion", "chinh ta dien chu cai thieu sunny cloudy",
            "chính tả trường học điền chữ cái library homework", "h_sp_tal, c_nema", "kitch_n", "c_t, d_g", "b__k", "Nhìn tranh điền chữ cái còn thiếu: cat", "Fill in the letters to complete the words",
            "Fill in missing vowels", "Dùng dạng điền chữ cái còn thiếu", "Fill in the missing letters a, e, i, o, u", "Fill letters: a cat, a dog",
            "Hoàn thành từ bằng chữ cái còn thiếu", "Điền thêm chữ cái để hoàn thành từ", "Fill in the missing letters (first letter given): neck", "Fill in the missing letters: country and capital city",
            "Điền chữ cái còn thiếu: các từ em hay bị sai", "điền chữ cái hoa quả: apple, banana", "dien chu cai hoa qua apple", "Fill in the missing letters: go or do, make, play", "Fill in the missing letters: neck. Use lower case letters", "v_t, v_n", "dr_v_r",
            "Spelling practice: h _ s p _ t _ l", "Spelling practice c _ u s _ n (cousin)", "Spelling practice: _ u n t (aunt)", "Beach nouns: b _ _ c h, s h _ l l", "Numbers: s _ v _ n", "v _ s _ t"]) expect(letterGapLesson({ topic }), topic).toBe(true);
        for (const topic of ["Fill in the letter to your friend", "Writing letters and emails", "Capital letters and full stops", "Điền chữ cái A, B, C vào ô trống", "Fill in the blanks: present simple", "Chữ cái A đến M", "She ___ to school",
            // Chữ cái chính là đáp án: bảng chữ cái, ghép theo chữ, chọn A–D; luyện âm sh/ch, chữ đầu, chữ câm.
            "Alphabet: fill in the missing letters", "bảng chữ cái: điền chữ cái còn thiếu", "Fill in the correct letters A-H", "Điền chữ cái A-D", "Điền chữ cái A, B, C hoặc D", "Điền chữ cái A hoặc B",
            "Fill in the missing letters: sh or ch", "Fill in the missing letters: first letter", "điền chữ cái đầu của từ", "silent letters: fill in the missing letters",
            // Tên bài, tên file có gạch dưới; giáo viên bảo đừng ra dạng này.
            "Fill in the missing letters A - Z", "Fill in the missing letters: s or es", "Fill in the missing letters: b or d", "Fill in the letters T or F", "Fill in the missing capital letters", "Fill in the missing letters: tr or dr", "like + V_ing", "Would like + to_V", "S_V_O", "wh_questions", "th_words", "ch_sh_sounds", "T_shirt",
            "I___a student", "I _ a student", "A _ C _ E _ G", "Chọn A _ B _ C _ D", "Spelling Rule: Adding -d to verbs ending in e (wave, skate)", "Spelling -ing forms: adding directly (jump -> jumping)", "Spelling superlatives: hot -> hottest", "Spelling correction: mountian", "Spelling rules", "Spelling practice: the rule for -es", "Spelling practice: unscramble letters for 'dolphin'", "Spelling past forms with -ought: bring, buy", "Spelling numbers 1 to 20", "Spelling: double letters", "Asking how to spell a surname", "Luyện chính tả: quy tắc thêm -ing", "Spelling practice: words with sh or ch", "Word order: S _ V _ O", "V _ S _ O", "C _ V _ C words", "V _ s _ es", "Reading T _ F", "She is a _ n _", "Vitamin C _ why we need it", "present_simple", "Unit_two_vocab.pdf", "be_going_to", "part_b", "Không dùng dạng điền chữ cái còn thiếu", "Do not use missing letters", "đừng cho điền chữ cái", "Don't fill letters"]) expect(letterGapLesson({ topic }), topic).toBe(false);
        for (const note of ["Không phân biệt chữ hoa, chữ thường", "Nhớ viết hoa tên riêng", "khong viet hoa", "no capital letters"]) expect(letterGapLesson({ topic: "Điền chữ cái còn thiếu: neck, shoulder" }, note), note).toBe(true);
        // Mục tiêu là của cả bài học: chỉ xét khi chủ đề trống. Lời dặn của giáo viên thì xét.
        expect(letterGapLesson({ topic: "Present simple", objective: "Fill in the missing letters" })).toBe(false);
        expect(letterGapLesson({ topic: " ", objective: "Fill in the missing letters" })).toBe(true);
        expect(letterGapLesson({ topic: "Family words" }, "dạng điền chữ cái còn thiếu")).toBe(true);
        expect(letterGapLesson({ topic: "Family words" }, "không cho điền chữ cái còn thiếu")).toBe(false);
        expect(letterGapLesson({ topic: "Điền chữ cái còn thiếu: neck" }, "Cho sẵn chữ cái đầu")).toBe(true);
        expect(letterGapLesson({ topic: "Family words" }, "Tạo không quá 5 câu điền chữ cái còn thiếu")).toBe(true);
    });

    it("chủ đề luyện chính tả một nhóm từ cũng là bài điền chữ cái; quy tắc, dấu câu, nghe viết, cặp từ dễ lẫn thì không", () => {
        for (const topic of ["Spelling practice for key job words like 'dentist' and 'farmer'", "Spelling practice: brilliant and terrible", "Spelling practice: safe, rule, vet, police", "Spelling farm tools and places: tractor, field, fence",
            "Practise spelling: beach words", "Practise spelling food words correctly", "Spelling practice: names of jobs", "Spelling: change, money, bank", "Spelling practice: living room, kitchen", "Luyện chính tả từ vựng gia đình", "Luyện chính tả từ vựng nghề nghiệp", "Luyện chính tả từ vựng lời chào", "Chính tả từ vựng: đầu, cổ, vai", "Spelling practice - dentist, farmer", "Spelling: dentist, farmer, and nurse", "Ôn chính tả: tractor, fence", "chính tả: neck, shoulder"]) expect(letterGapLesson({ topic }), topic).toBe(true);
        for (const topic of ["Spelling practice", "Spelling: y to i", "Spelling: adding ing", "Spelling: s, es, ies", "Spelling: to, too, two", "Spelling: their, there, they're", "Spelling: big, bigger, biggest", "Spelling: baby/babies, city/cities", "Spelling: hot -> hottest, wet -> wettest", "Spelling dictation: listen and write the sentence",
            "Chính tả: thêm đuôi ing", "Chính tả: các số từ 1 đến 20", "Spelling: 11 to 20", "Spelling practice\nChange y to i", "Spelling and vocabulary", "Spelling & vocabulary", "Chính tả và từ vựng", "Spelling rules: wave, skate", "Spelling practice rules: wave, skate", "Spelling practice and vocabulary", "Spelling practice & vocabulary", "Spelling practice: rules for -ing words", "Spelling: words that rhyme", "Spelling: words which end in y", "Spelling words: add -ing", "Chính tả từ vựng: thêm ing", "Spelling: listen and write", "Spelling dictation: animal words", "Spelling: jumbled words", "Spelling: anagrams of food words", "Spelling: rearrange the letters to make words", "Spelling: homophone words", "Spelling irregular nouns: child, foot", "Spelling: question marks, hyphens", "Spelling: full stops, hyphens", "Asking how to spell food words",
            "Spelling words with silence", "Spelling words ending in y", "Spelling past forms: bring, think", "Spelling plural nouns", "Spelling adverbs: slowly, happily", "Spelling correction: mountain, island", "Spelling: wrong words", "Spelling: misspelled words", "Spelling practice: unscramble animal words",
            "Spelling: commonly confused words", "Spelling words: silent k", "Spelling words: doubling the consonant", "Spelling words: long vowel sounds", "Spelling numbers: seven, eleven", "Spelling names and places", "Spelling: British and American words", "Spelling: punctuation and words", "Spelling: apostrophes and hyphens", "Spelling: commas and hyphens", "Spelling: grammar and vocabulary", "Spelling words: capitals",
            "Chính tả từ vựng: quy tắc -es", "Chính tả: dấu phẩy, gạch nối", "Chính tả từ vựng: tìm lỗi", "Chính tả: từ vựng hay viết sai", "Chính tả: xếp chữ thành từ vựng", "Chính tả: nghe từ vựng", "Chính tả: phân biệt từ vựng", "Chính tả: từ vựng đồng âm", "Chính tả từ vựng: so sánh hơn", "Chính tả: ngữ pháp, từ vựng", "Chính tả từ vựng: viết hoa"]) expect(letterGapLesson({ topic }), topic).toBe(false);
        for (const note of ["Không dùng dạng điền chữ cái còn thiếu", "Do not use missing letters", "Không khoét chữ", "Use a word bank", "Cho khung từ", "Cho hộp từ"]) expect(letterGapLesson({ topic: "Spelling practice: food words" }, note), note).toBe(false);
        expect(letterGapLesson({ topic: "Spelling practice (no missing letters): food words" })).toBe(false);
        for (const note of ["Tạo 5 câu ngắn", "No word bank", "Không cho khung từ"]) expect(letterGapLesson({ topic: "Spelling practice: food words" }, note), note).toBe(true);
        expect(letterGapLesson({ topic: "", objective: "Spelling practice: food words" })).toBe(true);
        expect(userTurn(input("FILL_BLANK", "Spelling and punctuation"))).not.toContain("This lesson practises spelling");
    });

    it("chỉ bài điền tiếng Anh nhận câu nhắc; không kèm câu nhắc dạng của từ", () => {
        const topic = "Fill letters: past simple verbs";
        expect(userTurn(input("FILL_BLANK", topic))).toContain("This lesson practises spelling");
        expect(userTurn(input("FILL_BLANK", topic))).not.toContain("drills the form of a word");
        for (const other of [input("MCQ", topic), input("FILL_BLANK", topic, { content_language: "vi" }), input("FILL_BLANK", "điền chữ cái còn thiếu", { subject: "Lập trình Python" })]) expect(userTurn(other)).not.toContain("This lesson practises spelling");
    });

    it("từ khuyết: giữ chữ đầu, bỏ nguyên âm, không quá nửa số chữ", () => {
        expect(["neck", "pineapple", "sky", "queue", "aunt", "couldn't", "I", "ice cream"].map(gapped)).toEqual(["n _ c k", "p _ n _ _ p p l _", "s _ y", "q _ _ u e", "a _ n t", "c _ _ l d n ' t", "I", "i c _ / c r _ _ m"]);
    });

    it("in từ khuyết sau ô; bỏ số thứ tự và từ khuyết model tự viết", () => {
        expect(printGaps("1. Your {{1}} (n _ c k) is under your head.\n2. We put a f_nce: {{2}} there.\n3. s _ n n y: {{3}} day.", blanks("neck", "fence", "sunny")))
            .toBe("Write the whole word in each blank.\nYour {{1}} (n _ c k) is under your head.\nWe put a {{2}} (f _ n c _) there.\n{{3}} (s _ n n y) day.");
        expect(fill("Fill letters: neck, fence", "Your {{1}} is under your head.\nA wooden {{2}} keeps the cows in.", "neck", "fence").text).toBe("Write the whole word in each blank.\nYour {{1}} (n _ c k) is under your head.\nA wooden {{2}} (f _ n c _) keeps the cows in.");
        expect(printGaps("The {{1}} n_ck.", blanks("neck"))).toBe("Write the whole word in each blank.\nThe {{1}} (n _ c k).");
        expect(printGaps("v_t: An animal doctor is a {{1}}.", blanks("vet"))).toBe("Write the whole word in each blank.\nAn animal doctor is a {{1}} (v _ t).");
        // Từ khuyết và ô nằm chung ngoặc: không được xoá mất ô.
        expect(printGaps("It is under your head (n_ck → {{1}}).\nIt has five fingers ({{2}}: h _ n d).", blanks("neck", "hand"))).toBe("Write the whole word in each blank.\nIt is under your head ({{1}} (n _ c k)).\nIt has five fingers ({{2}} (h _ n d)).");
        // Bài điền thường không in gì thêm.
        expect(fill("Body parts", "Your {{1}} is under your head.\nA wooden {{2}} keeps the cows in.", "neck", "fence").text).not.toContain("_");
    });

    it("ô chỉ là một phần của từ → làm lại, nêu cách viết", () => {
        expect(() => fill("Fill letters: above", "The lamp is a{{1}}bove the bed.", "b")).toThrow(/blank 1 \(answer "b"\) hides only part of a word/);
        expect(() => fill("Fill letters: neck", "This is your n {{1}} ck.", "e")).toThrow(/hides only part of a word/);
    });

    it("từ khuyết nằm giữa câu, không phải của ô nào → làm lại, không tự xoá", () => {
        expect(() => printGaps("The doctor works at the h_sp_tal. The word is {{1}}.", blanks("hospital"))).toThrow(/contains the gapped word "h_sp_tal"/);
        expect(() => printGaps("Dad and I b _ y a {{1}}.", blanks("balloon"))).toThrow(/contains the gapped word/);
    });

    it("câu quá dài: lỗi nói đúng số ký tự còn được viết", () => {
        const line = "Your {{1}} is under your head and it is long, long, long, long, long. ";
        const text = line.repeat(14).slice(0, 985).replace(/\{\{1\}\}/g, (m, at) => (at < 10 ? m : "nose"));
        const room = 1000 - "Write the whole word in each blank.\n".length - " (n _ c k)".length;
        expect(() => fill("Fill letters: neck", text, "neck")).toThrow(new RegExp(`at most ${room} characters`));
    });

    it("gợi ý nói thẳng chữ còn thiếu là lộ; bản dịch bỏ từ khuyết của từ cũ", () => {
        const text = "Your {{1}} (n _ c k) hurts. I have {{2}} (e l _ v _ n) books.";
        expect(namesMissingLetter('The missing letter in blank 1 is "e".', text, 1, "neck")).toBe(true);
        expect(namesMissingLetter("Em còn thiếu chữ e đó.", text, 1, "neck")).toBe(true);
        expect(namesMissingLetter('Two missing letters are both "e".', text, 2, "eleven")).toBe(true);
        for (const ok of ['The word starts with "n".', "It is between your head and your shoulders."]) expect(namesMissingLetter(ok, text, 1, "neck"), ok).toBe(false);
        expect(namesMissingLetter('The missing letter is "e".', "Your {{1}} hurts.", 1, "neck")).toBe(false);
        const view = { type: "FILL_BLANK", title: "Body", sentence: text, blanks: blanks("neck", "eleven") } as unknown as Parameters<typeof findLeak>[1];
        const grade = { wrongBlanks: [1], missedOptions: [], wrong: [] } as unknown as Parameters<typeof findLeak>[2];
        expect(findLeak('The missing letter is "e".', view, grade, "en")).toContain("names a missing letter of blank 1");
        expect(findLeak("It holds up your head.", view, grade, "en")).toBeNull();
for (const leak of ["The missing letter is **e**.", "The missing letter is E.", "Spell it: n-e-c-k.", 'The word has "e" in the middle.']) expect(namesMissingLetter(leak, text, 1, "neck"), leak).toBe(true);
        const other = "A {{1}} (b _ l c _ n y) and an {{2}} (e l _ p h _ n t).";
        expect(namesMissingLetter("Hai chữ thiếu là a và o.", other, 1, "balcony")).toBe(true);
        for (const [ok, n, word] of [["The missing letter is a vowel.", 1, "balcony"], ['The word "a" before the blank tells you it is one thing.', 1, "balcony"], ['The word starts with "e". Two letters are missing in the middle.', 2, "elephant"]] as const) expect(namesMissingLetter(ok, other, n, word), ok).toBe(false);
        // Nhắc lại chữ em đã gõ thì không lộ thêm gì.
        expect(namesMissingLetter('You typed "e", but the blank needs the whole word.', text, 1, "neck", "e")).toBe(false);
        const house = "My {{1}} (h _ _ s e) is big.";
        for (const leak of ['The missing letters are "ou".', 'Hai chữ còn thiếu là "ou".']) expect(namesMissingLetter(leak, house, 1, "house"), leak).toBe(true);
        expect(namesMissingLetter('It starts with "h" and ends with "se".', house, 1, "house")).toBe(false);
        // Model dịch viết lại từ khuyết khác đi: vẫn bỏ. Đáp án giữ nguyên thì giữ.
        for (const note of ["( n _ c k )", "(N _ c k)", "(c _)"]) expect(dropStaleGaps(`Cái {{1}} ${note} đau.`, blanks("cổ"), { text: "My {{1}} (n _ c k) hurts.", blanks: blanks("neck") }), note).toBe("Cái {{1}} đau.");
        // Bài thường có ngoặc chứa gạch dưới (tham số hàm, tên biến): giữ.
        for (const [text, was, now] of [["def {{1}}(num_a, num_b):", "tinh_tong", "calculate_sum"], ["Use a {{1}} (for example user_name) to store a name.", "biến", "variable"]] as const) expect(dropStaleGaps(text, blanks(now), { text, blanks: blanks(was) })).toBe(text);
        expect(dropStaleGaps("My {{1}} (n _ c k) hurts.", blanks("neck"), { text: "My {{1}} (n _ c k) hurts.", blanks: blanks("neck") })).toBe("My {{1}} (n _ c k) hurts.");
        expect(dropStaleGaps("Cái {{1}} của em (n _ c k) và {{2}} (e l _ v _ n).", blanks("cổ", "eleven"), { text: "My {{1}} (n _ c k), {{2}} (e l _ v _ n).", blanks: blanks("neck", "eleven") })).toBe("Cái {{1}} của em và {{2}} (e l _ v _ n).");
    });

    it("câu hay tên bài viết sẵn từ đang luyện → lỗi mềm; từ khuyết in ra không tính", () => {
        expect(() => fill("Fill letters: uncle, aunt", "My dad's brother is my {{1}}.\nMy uncle has a wife. She is my {{2}}.", "uncle", "aunt")).toThrow(expect.objectContaining({ soft: true, message: expect.stringContaining('practised word "uncle"') }));
        expect(shownWord("Spelling: Neck", "Your {{1}} (n _ c k) hurts.", blanks("neck"))).toBe("neck");
        expect(shownWord("Spelling", "Your {{1}} (n _ c k) hurts.", blanks("neck"))).toBeNull();
        expect(shownWord("Spelling", "My {{1}} (T - s h _ r t) is a red T-shirt.", blanks("T-shirt"))).toBe("T-shirt");
        expect(shownWord("Farm", "He works in the fields.\nCows eat grass in the {{1}} (f _ _ l d).", blanks("field"))).toBe("field");
        // Câu dặn của server không tính.
        expect(shownWord("Spelling", printGaps("A {{1}} has letters.", blanks("word")), blanks("word"))).toBeNull();
    });

    it("câu thiếu hẳn một ô → báo lỗi rõ", () => {
        expect(() => printGaps("Your {{1}} hurts.", blanks("neck", "elbow"))).toThrow("no {{2}} for blank 2");
    });

    it("điền sẵn một ô thì bỏ luôn từ khuyết của ô đó", () => {
        expect(fillInBlanks({ text: "Your {{1}} (n _ c k) and a {{2}} (f _ n c _).", blanks: blanks("neck", "fence") }, [1])!.text).toBe("Your neck and a {{1}} (f _ n c _).");
        // Ngoặc của bài thường (từ gốc) giữ như cũ.
        expect(fillInBlanks({ text: "She {{1}} (go) and {{2}} (eat).", blanks: blanks("goes", "eats") }, [1])!.text).toBe("She goes (go) and {{1}} (eat).");
    });
});

describe("lỗi soạn bài khác thấy ở giáo trình Explorer A1 (prod 27/12)", () => {
    const mcq = (question: string, right: string, ...wrong: string[]) => (toActivity(input("MCQ", "Past simple"), { title: "Past Simple", question, options: [right, ...wrong].map((text, i) => ({ text, correct: i === 0 })), explanation: "These verbs are irregular." }, () => 0.99).content as { prompt: { markdown: string }[]; options: { text: string; correct: boolean }[] });
    const prompt = (...a: Parameters<typeof mcq>) => mcq(...a).prompt[0]!.markdown;

    it("câu hoàn thành đã điền sẵn đáp án in đậm → trả lại chỗ trống", () => {
        expect(prompt("Choose the correct form to complete the sentence:\n\nYesterday, I **went** to the park and I **saw** a dog.", "went / saw", "go / see", "gone / seen")).toContain("I ___ to the park and I ___ a dog.");
        expect(prompt("Complete the sentence: My cat **is** black.", "is", "are", "am")).toContain("My cat ___ black.");
        expect(prompt("Choose the correct past simple forms for **sleep** and **wear**.\n\nLast night, I **slept** well. She **wore** a hat.", "slept / wore", "sleeped / weared", "slept / weared")).toBe("Choose the correct past simple forms for **sleep** and **wear**.\n\nLast night, I ___ well. She ___ a hat.");
        expect(prompt("Which two words rhyme? **cat**, **hat**, **dog**", "cat / hat", "cat / dog")).toContain("**cat**");
        expect(prompt("Which is the correct past form? Look at **went** and **go**.", "went", "go")).not.toContain("___");
        // Chỉ một phần in đậm: code không tự mở lại được, nhưng câu vẫn in đủ đáp án → lỗi mềm, model làm lại.
        expect(() => prompt("Complete the sentence: I **went** to the park and I saw a dog.", "went / saw", "go / see")).toThrow(/has no gap/);
        // Đã có chỗ trống, hay không bảo hoàn thành câu: giữ câu.
        expect(prompt("Complete: I **went** home. She ___ home too.", "went", "goes")).toContain("I went home. She ___ home too.");
        expect(prompt("Which word in \"I **went** home\" is a verb?", "went", "home")).not.toContain("___");
        // Chữ in đậm trong lời dặn, hay sau "the verb": chữ được hỏi tới (động từ, danh từ không đổi dạng thì trùng đáp án).
        expect(prompt("What is the correct past simple form of **cut**?", "cut", "cutted", "cuted")).not.toContain("___");
        for (const [q, right] of [["Choose the correct past simple form: **cut**", "cut"], ["What is the correct past simple form? **put**", "put"], ["Choose the correct form of the verb: **read** (past simple)", "read"],
            ["Choose the correct form of the verb in bold.\n\nYesterday I **put** my bag on the chair.", "put"]] as const) expect(prompt(q, right, `${right}ed`), q).toContain(right);
        expect(prompt("Choose the correct past form. The verb **read** never changes its spelling.", "read", "readed")).not.toContain("___");
        expect(prompt("**Hit** is an irregular verb. Which is the correct past form?", "hit", "hitted")).not.toContain("___");
        // Đề không bảo điền: chữ in đậm là chữ được hỏi tới.
        expect(prompt("Which words are the past simple verbs? I **went** home and **saw** a dog.", "went, saw", "go, see")).toContain("**went**");
        expect(prompt("What did Anna do? Anna **completed** the race.", "completed", "complete")).toContain("Anna completed the race");
        expect(prompt("Which word in this sentence is the verb? Please **complete** the form.", "complete", "form")).not.toContain("___");
        const vi = toActivity(input("MCQ", "Từ láy", { subject: "Tiếng Việt", content_language: "vi" }), { title: "Từ láy", question: "Tìm các từ láy trong câu: Suối chảy **rì rào**, lá **xào xạc**.", options: [{ text: "rì rào, xào xạc", correct: true }, { text: "suối chảy, lá rơi", correct: false }], explanation: "Hai từ này lặp âm đầu." });
        expect((vi.content as { prompt: { markdown: string }[] }).prompt[0]!.markdown).not.toContain("___");
    });

    it("bài điền: chữ to be in thừa sau ô, lời dặn is/are mà đáp án There is/are, ô không có từ nào để gõ", () => {
        expect(fill("There, their, they're", "Look at the cows! {{1}} are eating grass. {{2}} am happy.", "They're", "I'm").text).toBe("Look at the cows! {{1}} eating grass. {{2}} happy.");
        expect(fill("There, their, they're", "{{1}} are two cows. {{2}} are not here. {{3}} is red.", "There", "They", "Tom's").text).toBe("{{1}} are two cows. {{2}} are not here. {{3}} is red.");
        expect(fill("There is or There are", "Fill in is or are.\n\n{{1}} a cat on the mat.\n{{2}} two dogs in the garden.", "There is", "There are").text).toContain("Fill in There is or There are.");
        expect(fill("There is or There are", "Use There is or There are.\n\n{{1}} a cat on the mat.\n{{2}} two dogs in the garden.", "There is", "There are").text).toContain("Use There is or There are.");
        expect(fill("There is or There are", "Fill in is or are.\n\nThere {{1}} a cat on the mat.\nThere {{2}} two dogs in the garden.", "is", "are").text).toContain("Fill in is or are.");
        expect(fill("There is or There are", "Fill in **is** or **are**.\n\n{{1}} a cat on the mat.\n{{2}} two dogs in the garden.", "There is", "There are").text).toContain("Fill in **There is** or **There are**.");
        expect(fill("There is or There are", "Use **There is** or **There are**.\n\n{{1}} a cat on the mat.\n{{2}} two dogs in the garden.", "There is", "There are").text).toContain("Use **There is** or **There are**.");
        expect(fill("There is or There are", "Choose There is or are.\n\n{{1}} a cat on the mat.", "There is").text).toContain("Choose There is or are.");
        // Động từ thật của câu, dạng rút gọn khác, chủ ngữ số ít.
        expect(fill("It's or its", "{{1}} is short for it is. {{2}} is the short form of he is. {{3}} is a cat.", "It's", "He's", "It's").text).toBe("{{1}} is short for it is. {{2}} is the short form of he is. {{3}} a cat.");

        expect(fill("Describing people", "{{1}} is short and thin. {{2}} are the same age. {{3}} is another way to write it is.", "He's", "They're", "It's").text).toBe("{{1}} short and thin. {{2}} the same age. {{3}} is another way to write it is.");
        const gaps = (topic: string, text: string, ...answers: string[]) => { const c = fill(topic, text, ...answers); return [c.text, c.blanks.map((b) => b.answers[0])]; };
        expect(gaps("Articles: a beard / - hair", "{{1}} hair is short. He has got {{2}} black hair. He has got {{3}} beard and {{4}} umbrella.", "-", "–", "a", "an")).toEqual(["Hair is short. He has got black hair. He has got {{1}} beard and {{2}} umbrella.", ["a", "an"]]);
        // Ô đứng lộn thứ tự, đáp án "no article".
        expect(gaps("a/an or nothing", "I see {{3}} sun, {{1}} milk and {{4}} egg on {{2}} table.", "no article", "a", "the", "an")).toEqual(["I see {{2}} sun, milk and {{3}} egg on {{1}} table.", ["a", "the", "an"]]);
        // Ô nào cũng không có từ → báo model.
        expect(() => fill("Zero article", "He has got {{1}} black hair.", "-")).toThrow(/need no word/);
        // "-" là chữ phải gõ, đáp án là chính cụm "zero article", hay ô dính vào từ: giữ nguyên.
        for (const [topic, text, ...answers] of [
            ["Dấu gạch nối trong số đếm", "Twenty {{1}} one. Thirty {{2}} two.", "-", "-"], ["Compound adjectives", "She is a well {{1}} known singer. He is a {{2}} man.", "-", "tall"],
            ["Articles", "Milk uses the {{1}}. A dog uses the {{2}} article.", "zero article", "indefinite"], ["Articles and plurals", "Two sheep{{1}} and two cat{{2}}.", "-", "s"],
        ] as const) expect(gaps(topic, text, ...answers), topic).toEqual([text, answers]);
        const maths = toActivity(input("FILL_BLANK", "a or an: 5 - 3", { subject: "Math" }), { title: "Signs", text: "Five {{1}} three is two. Five {{2}} three is eight.", blanks: blanks("-", "+"), explanation: "Look at the result." }).content as { blanks: unknown[] };
        expect(maths.blanks).toHaveLength(2);
        expect(fill("Spelling practice: h _ s p _ t _ l", "Doctors work at the {{1}}.", "hospital").text).toContain("{{1}} (h _ s p _ t _ l)");
    });

    it("bài điền chữ cái: tên bài hay câu khác không in sẵn từ đang luyện", () => {
        const lesson = (topic: string, title: string, text: string, ...answers: string[]) => {
            const a = toActivity(input("FILL_BLANK", topic), { title, text, blanks: blanks(...answers), explanation: "Read the words again." });
            const c = a.content as { text: string; blanks: { answers: string[] }[] };
            return [a.title, c.text.split("\n").slice(1).join("\n").replace(/ \([^)]*\)/g, ""), c.blanks.map((b) => b.answers[0]).join()];
        };
        const family = "Your aunt and uncle's child is your {{1}}.\nYour dad's brother is your {{2}}.\nYour mum's sister is your {{3}}.\nYour son's son is your {{4}}.\nThe person next door is your {{5}}.";
        const words = ["cousin", "uncle", "aunt", "grandson", "neighbour"];
        // Giáo viên nêu "cousin": giữ câu đó, bỏ hai ô bị nó để lộ. Nêu "aunt": bỏ câu để lộ.
        expect(lesson("Spelling practice: c _ u s _ n (cousin)", "Family Words", family, ...words)).toEqual(["Family Words", "Your aunt and uncle's child is your {{1}}.\nYour son's son is your {{2}}.\nThe person next door is your {{3}}.", "cousin,grandson,neighbour"]);
        expect(lesson("Spelling practice: _ u n t", "Family Words", family, ...words)[2]).toBe("uncle,aunt,grandson,neighbour");
        // Cả hai từ đều do giáo viên nêu, hay bỏ thì còn một ô: để lỗi mềm cho model viết lại.
        expect(() => lesson("Fill in the missing letters: cousin, aunt", "Family Words", "The child of your aunt is your {{1}}.\nYour mum's sister is your {{2}}.\nYour son's son is your {{3}}.", "cousin", "aunt", "grandson")).toThrow(/already shows the practised word "aunt"/);
        expect(() => lesson("Fill in the missing letters: cousin", "Family Words", "The child of your aunt is your {{1}}.\nYour mum's sister is your {{2}}.", "cousin", "aunt")).toThrow(/already shows/);
        // Từ giáo viên nêu dưới mọi cách gõ thì không bỏ.
        const books = "You borrow books from the {{1}}.\nYou do your {{2}} at home or in the library.\nLook up new words in a {{3}}.\nYou sit at a {{4}}.";
        for (const topic of ["Spelling practice: l_br_r_y, h_m_w_r_k, d_ct_n_r_y", "Missing letters: l _ b r _ r y, h _ m _ w _ r k", "Fill in the missing letters: 'library', 'homework'", "Fill in the missing letters: libraries, homeworks", "Fill in the missing letters: the library's name, homework"]) {
            expect(() => lesson(topic, "School", books, "library", "homework", "dictionary", "desk"), topic).toThrow(/already shows the practised word "library"/);
        }
        expect(() => lesson("Missing letters: c _ r / p _ r k, b _ s / s t _ p", "Town", "Leave your car in the {{1}}.\nThe {{2}} is next to the car park.\nBuy food at the {{3}}.\nWe swim in the {{4}}.", "car park", "bus stop", "supermarket", "pool")).toThrow(/already shows the practised word "car park"/);
        expect(() => lesson("Missing letters: c _ r p _ r k, b _ n k", "Town", "Leave it in the {{1}}.\nThe shop is next to the car park and the {{2}}.\nBuy food at the {{3}}.\nWe swim in the {{4}}.", "car park", "bank", "supermarket", "pool")).toThrow(/already shows the practised word "car park"/);
        expect(() => lesson("Missing letters: box, glasses", "Things", "Put it in the {{1}}.\nA {{2}} is next to the box and the glass.\nDrink from a {{3}}.\nWrite with a {{4}}.", "box", "glasses", "glass", "pen")).toThrow(/already shows/);
        // Dòng không có ô mà để lộ thì bỏ dòng đó.
        expect(lesson("Fill in the missing letters: family", "Family Words", "I love my aunt.\nYour mum's sister is your {{1}}.\nYour dad's brother is your {{2}}.", "aunt", "uncle")[1]).toBe("Your mum's sister is your {{1}}.\nYour dad's brother is your {{2}}.");
        expect(dropLeaks("I love my aunt.\nYour mum's sister is your {{1}}.", blanks("aunt"), "family").text).toBe("Your mum's sister is your {{1}}.");
        // Giáo viên đặt số ô thì không bớt; "it's" không bị "it" để lộ; bỏ dòng ít ô hơn.
        expect(dropLeaks(family, blanks(...words), "family", 5).blanks).toHaveLength(5);
        expect(shownWord("", "I like it because {{1}} happy.", blanks("it's"))).toBeNull();
        expect(dropLeaks("The child of your aunt is your {{1}} and next door is your {{2}}.\nMum's sister is your {{3}}.\nYour son's son is your {{4}}.", blanks("cousin", "neighbour", "aunt", "grandson"), "family").blanks.map((b) => b.answers[0])).toEqual(["cousin", "neighbour", "grandson"]);
        expect(lesson("Beach nouns: b _ _ c h, s h _ l l", "Beach Spelling Practice", "We swam at the {{1}}.\nI found a white {{2}}.", "beach", "shell")).toEqual(["Spelling Practice", "We swam at the {{1}}.\nI found a white {{2}}.", "beach,shell"]);
    });

    const dialogueOf = (asked: string, right: string, wrong: string, explanation = "Use did for the past.") => {
        const c = toActivity(input("DIALOGUE", "Did you ...?"), { title: "Weekend Chat", partnerName: "Ben", turns: [{ speaker: "PARTNER", text: asked }, { speaker: "STUDENT", options: [{ text: right, correct: true }, { text: wrong, correct: false }] }], explanation }).content as { explanation: string; turns: { options: { text: string; correct: boolean }[] }[] };
        return { wrong: c.turns[1]!.options.find((o) => !o.correct)!.text, explanation: c.explanation };
    };
    const dialogue = (...a: Parameters<typeof dialogueOf>) => dialogueOf(...a).wrong;
    it("hai câu đáp Yes/No đều đúng → đổi câu sai thành câu đáp lệch", () => {
        expect(dialogue("Nice! Did you play football on Saturday?", "Yes, I did.", "No, I didn't.")).toBe("No, I don't.");
        expect(dialogue("Did you watch TV?", "No, I didn't.", "Yes, I did.")).toBe("Yes, I do.");
        expect(dialogue("Do you like pizza?", "Yes, I do.", "No, I do not.")).toBe("No, I wasn't.");
        expect(dialogue("Are you hungry?", "Yes, I am.", "No, I'm not.")).toBe("No, I don't.");
        expect(dialogue("Hi! Shall I buy some balloons?", "Yes, please!", "No, thank you.")).toBe("You're welcome.");
        expect(dialogue("How about making sandwiches?", "Good idea!", "No, thanks.")).toBe("You're welcome.");
        expect(dialogue("Have you got a pet?", "Yes, I have.", "No, I haven't.")).toBe("No, I wasn't.");
        expect(dialogue("Are you and Tom ready? Are you two hungry?", "Yes, we are.", "No, we're not.")).toBe("No, I don't.");
        expect(dialogue("Thank you for the cake! Would you like some juice?", "Yes, please.", "No, thank you.")).toBe("Yes, I did.");
        // Lời giải nhắc tới câu vừa bị đổi: bỏ câu đó.
        expect(dialogueOf("Did you watch TV?", "Yes, I did.", "No, I didn't.", "Use did in short answers. \"No, I didn't.\" is wrong here.").explanation).toBe("Use did in short answers.");
        expect(dialogueOf("Did you watch TV?", "Yes, I did.", "No, I didn't.", "\"No, I didn't.\" says the opposite.").explanation).toBe("\"Yes, I did.\" is the reply that fits.");
        expect(dialogueOf("Did you watch TV?", "Yes, I did.", "No, I didn't.", "Use the past. We use did, e.g. No, I didn't.").explanation).toBe("Use the past.");
        // Không để lại câu cụt, câu dính liền, hay số thứ tự trơ trọi.
        const long = (e: string) => dialogueOf("Did you watch TV?", "Yes, I did.", "No, I didn't.", e).explanation;
        expect(long('We use did to ask about the past. We answer "Yes, I did." or "No, I didn\'t." The verb after did does not change.')).toBe("We use did to ask about the past.");
        expect(long('Say it politely. "No, I didn\'t." is the opposite. Please smile.')).toBe("Say it politely.");
        expect(long('1. Use did for the past.\n2. "No, I didn\'t." does not fit.\n3. Listen again.')).toBe("1. Use did for the past.\n3. Listen again.");
        // Câu sai vốn đã lệch, câu hỏi về người khác (đoạn trước đã nói), và lời từ chối khi đáp án đúng cũng là từ chối: giữ.
        expect(dialogue("Did you watch TV?", "No, I didn't.", "Yes, I do.")).toBe("Yes, I do.");
        expect(dialogue("I am very sad. Did he win?", "No, he didn't.", "Yes, he did.")).toBe("Yes, he did.");
        // Hỏi cảnh không có tranh ("Is he climbing...?"): Yes/No đều đáp được → đổi câu sai thành câu lệch trợ động từ.
        expect(dialogue("Look at Ben. Is he climbing the tree?", "Yes, he is.", "No, he isn't.")).toBe("No, he doesn't.");
        expect(dialogue("Is Anna skating?", "No, she isn't.", "Yes, she is.")).toBe("Yes, she does.");
        expect(dialogue("Are they waving at us?", "Yes, they are.", "No, they're not.")).toBe("No, they don't.");
        expect(dialogue("Was the dog sleeping?", "Yes, it was.", "No, it wasn't.")).toBe("No, it doesn't.");
        expect(dialogue("Is she reading a book?", "Yes, she is.", "No, she's not.")).toBe("No, she doesn't.");
        expect(dialogue("Were they playing football?", "No, they weren't.", "Yes, they were.")).toBe("Yes, they do.");
        expect(dialogue("Is it raining now?", "Yes, it is.", "No, it isn't.")).toBe("No, it doesn't.");
        expect(dialogue("Are you and Tom playing?", "Yes, we are.", "No, we aren't.")).toBe("No, I don't.");
        const three = toActivity(input("DIALOGUE", "Actions"), { title: "Actions", partnerName: "Ben", turns: [{ speaker: "PARTNER", text: "Is he climbing the tree?" }, { speaker: "STUDENT", options: [{ text: "Yes, he is.", correct: true }, { text: "No, he doesn't.", correct: false }, { text: "No, he isn't.", correct: false }] }], explanation: "We use is." });
        expect((three.content as { turns: { options: { text: string }[] }[] }).turns[1]!.options.map((o) => o.text).sort()).toEqual(["No, he doesn't.", "No, he hasn't.", "Yes, he is."]);
        // Câu đáp dài (prod 28/12), câu kể trống không cũng đáp được.
        expect(dialogue("Oh, I meant just Anna. Is she skating?", "No, she isn't. She is bouncing a ball.", "Yes, she is skating.")).toBe("Yes, she does.");
        expect(dialogue("Is he climbing the tree?", "Yes, he is climbing it.", "No, he's sleeping.")).toBe("No, he doesn't.");
        expect(dialogue("Is she skipping?", "Yes, she is.", "She is sleeping.")).toBe("No, she doesn't.");
        expect(dialogue("Is she skipping?", "Yes, she is.", "She is tall.")).toBe("She is tall.");
        expect(dialogue("Is she skipping?", "Yes, she is.", "Yes, she is a skipping.")).toBe("Yes, she is a skipping.");
        expect(dialogue("Is she skipping?", "Yes, she is.", "Yes, she is skipping.")).toBe("Yes, she does.");
        expect(dialogue("Is the king sleeping?", "Yes, he is.", "Yes, he is sleeping.")).toBe("Yes, he does.");
        expect(dialogue("Is she skipping?", "No, she isn't skipping.", "No, she isn't.")).toBe("No, she doesn't.");
        expect(dialogue("Is she skipping?", "Yes, she is.", "Yes, she isn't.")).toBe("Yes, she isn't.");
        expect(dialogue("Is she skipping?", "Yes, she is.", "Yes, she is sleeping.")).toBe("Yes, she is sleeping.");
        // Không phải hỏi cảnh (hỏi sự thật, hỏi khả năng), câu sai đã lệch, khác ngôi: giữ.
        expect(dialogue("Can pandas fly?", "No, they can't.", "Yes, they can.")).toBe("Yes, they can.");
        expect(dialogue("Do lions live in the ocean?", "No, they don't.", "Yes, they do.")).toBe("Yes, they do.");
        expect(dialogue("Is he tall?", "Yes, he is.", "No, he isn't.")).toBe("No, he isn't.");
        expect(dialogue("Is he climbing the tree?", "Yes, he is.", "Yes, he does.")).toBe("Yes, he does.");
        expect(dialogue("Is he climbing the tree?", "Yes, he is.", "No, she isn't.")).toBe("No, she isn't.");
        expect(dialogue("Is he climbing the tree?", "Yes, he can.", "No, he can't.")).toBe("No, he can't.");
        expect(dialogue("You are full. Would you like some cake?", "No, thank you.", "Yes, please.")).toBe("Yes, please.");
        const offer = mcq('Your friend asks: "Shall I buy some balloons?" Which is the best response?', "Yes, please!", "No, thank you.", "It is sunny today.");
        const rude = mcq("Your friend asks: \"Would you like some cake?\" Which reply is NOT polite?", "Go away!", "Yes, please.", "No, thank you.");
        expect(rude.options.map((o) => o.text)).toContain("No, thank you.");
        // Lời giải gọi "Option B" là câu vừa bị đổi: bỏ câu đó, giữ xuống dòng của phần còn lại.
        const named = toActivity(input("MCQ", "Offers"), { title: "Offers", question: "Shall I buy some balloons?", options: [{ text: "Yes, please!", correct: true }, { text: "No, thank you.", correct: false }], explanation: "Say yes to accept.\nOption B refuses the offer.\nUse please to be polite." }, () => 0.99).content as { explanation: string };
        expect(named.explanation).toBe("Say yes to accept.\nUse please to be polite.");
        // Bài trọng âm, chính tả có lời giải do code viết: model để trống cũng được.
        const spelling = input("MCQ", "c hay k", { subject: "Tiếng Việt", content_language: "vi" });
        expect(() => toActivity(spelling, { title: "Chọn từ đúng", question: "Từ nào viết đúng chính tả?", options: [{ text: "con cá", correct: true }, { text: "con ká", correct: false }], explanation: "" })).not.toThrow();
        expect(() => toActivity(input("MCQ", "Word stress"), { title: "Word Stress", question: "Which word has a different stress pattern?", options: [{ text: "teacher", correct: false }, { text: "hotel", correct: true }, { text: "doctor", correct: false }, { text: "student", correct: false }], explanation: "" })).not.toThrow();
        expect(offer.options.filter((o) => !o.correct).map((o) => o.text).sort()).toEqual(["It is sunny today.", "You're welcome."]);
    });

    it("câu FILL của bài đọc có hai chỗ trống mà chỉ một ô trả lời → làm lại", () => {
        const passage = (prompt: string, answers: string[]) => toActivity(input("PASSAGE", "At the beach"), { title: "At the Beach", passage: ["Mia lives in New York. Mia went to the beach to see the boats in the sea. Her T-shirt is blue."], questions: [{ kind: "FILL", prompt, answers }], explanation: "Read the story again." });
        expect(() => passage("Mia wanted to ___ the boats in the ___.", ["see", "sea"])).toThrow(/questions\[0\] has 2 gaps/);
        // Một từ có gạch nối là một chỗ trống, dù nhận hai cách viết.
        expect(passage("Her ___-___ is blue.", ["T-shirt", "T shirt"]).type).toBe("PASSAGE");
        expect(() => passage("Mia ___ in New ___.", ["lives"])).toThrow(/has 2 gaps/);
        for (const [prompt, answer] of [["Mia wanted to see the boats in the ______.", "sea"], ["Mia lives in ___ ___.", "New York"], ["Mia went to the ___. At the ___ she saw boats.", "beach"], ["The method __init__ makes ___.", "boats"]]) expect(passage(prompt!, [answer!]).type).toBe("PASSAGE");
    });

    it("bài nghe: nhắc chỉ một, hai người nói", () => {
        expect(userTurn(input("LISTENING", "match people with hobbies"))).toContain("Only one or two people speak in the script");
        expect(userTurn(input("MCQ", "match people with hobbies"))).not.toContain("Only one or two people speak");
    });

    it("ký hiệu đồng dạng của sách Việt Nam (đo 26/12: lời giải hiện nguyên \"\\backsim\")", () => {
        expect(latexToPlain("\\triangle ABC \\backsim \\triangle MNP")).toBe("△ ABC ∽ △ MNP");
    });
});

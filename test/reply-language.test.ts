import { afterEach, describe, expect, it, vi } from "vitest";
import { Value } from "@sinclair/typebox/value";
import * as gateway from "../src/llm/gateway.js";
import { languageName } from "../src/evaluation/activity-generate.js";
import { buddyProblem, buildBuddyMessages, type BuddyRequestT } from "../src/evaluation/buddy.js";
import { buildCodeDebugMessages, CodeDebugRequest, codeDebugPrompt, readReply, type CodeDebugRequestT } from "../src/evaluation/code-debug.js";
import { buildHintMessages, claimsAttempt, findLeak, gapLeak, generateHint, oneWrongHint, prepareHint, templateHint, type HintRequestT, type PreparedHint, vietnameseProblem } from "../src/evaluation/hint.js";
import { buildParentPulseMessages, ParentPulseRequest, parentPulseProblem, writeParentPulse, type ParentPulseRequestT } from "../src/evaluation/parent-pulse.js";
import { languageNote, wrongAddress, wrongLanguage, type NewLanguage } from "../src/evaluation/reply-language.js";
import { CODE_DEBUG_PROMPT } from "../src/prompt/builder.js";

const NEW: NewLanguage[] = ["zh", "fr", "es", "id"];
const reply = (o: unknown) => ({ content: JSON.stringify(o), usage: { promptTokens: 1, completionTokens: 1 }, model: "test" }) as never;
afterEach(() => vi.restoreAllMocks());

describe("ngôn ngữ trả lời zh, fr, es, id (issue 22)", () => {
    const GOOD: Record<NewLanguage, string> = {
        zh: "仔细读Anna的问题，她在问你的名字还是你的感受？",
        fr: "Relis bien la question d'Anna : est-ce qu'elle demande ton nom ?",
        es: "Lee otra vez la pregunta de Anna. ¿Qué te pregunta: tu nombre o tu edad?",
        id: "Coba baca lagi pertanyaan Anna. Apa yang dia tanyakan?",
    };
    it("nhận đúng tiếng, kể cả khi trích tiếng Anh, tiếng Việt trong ngoặc; bắt tiếng khác", () => {
        for (const l of NEW) {
            expect(wrongLanguage(GOOD[l], l), l).toBeNull();
            expect(wrongLanguage(`${GOOD[l]} "What is your name and where are you from?" "Bài 2: Mèo nói xin chào"`, l), l).toBeNull();
            for (const other of NEW) if (other !== l) expect(wrongLanguage(GOOD[other], l), `${other} trong ${l}`).not.toBeNull();
            expect(wrongLanguage("Read the question again and think about what it is asking you.", l)).not.toBeNull();
            expect(wrongLanguage("Em đọc lại câu hỏi rồi thử lại nhé, chữ nào chưa đúng thì sửa.", l)).not.toBeNull();
            // Nửa sau chuyển sang tiếng Anh.
            expect(wrongLanguage(`${GOOD[l]} Then look at the answer that is in the box.`, l), l).not.toBeNull();
        }
        // "tu" (của em) là chữ chung của tiếng Pháp và Tây Ban Nha.
        expect(wrongLanguage("Tu respuesta habla de tu ciudad, no de tu edad.", "es")).toBeNull();
        expect(wrongLanguage("Tu dois relire ta réponse avec attention.", "es")).not.toBeNull();
        expect(wrongLanguage("請再讀一遍這個問題。", "zh")).toMatch(/Simplified/);
        expect(wrongLanguage("この問題をもう一度読んでください。", "zh")).not.toBeNull();
        expect(languageName("zh")).toBe("Simplified Chinese");
    });
    it("thân mật với em, lịch sự với phụ huynh", () => {
        const formal: Record<NewLanguage, string> = { zh: "请您再读一遍。", fr: "Relisez votre réponse.", es: "Usted debe leer otra vez.", id: "Coba Anda baca lagi." };
        const casual: Record<NewLanguage, string> = { zh: "你再读一遍。", fr: "Relis ta réponse.", es: "Tú debes leer otra vez.", id: "Coba kamu baca lagi." };
        for (const l of NEW) {
            expect(wrongAddress(formal[l], l, "learner"), l).not.toBeNull();
            expect(wrongAddress(casual[l], l, "learner"), l).toBeNull();
            expect(wrongAddress(casual[l], l, "parent"), l).not.toBeNull();
            expect(wrongAddress(formal[l], l, "parent"), l).toBeNull();
        }
        // Chữ của bài ("mini", "nói xin chào") không phải gọi phụ huynh là 你; "tu", "te" không dấu vẫn là gọi thân mật.
        for (const t of ["孩子做了一个迷你计算器。", "孩子学会了让小猫说你好。", "小猫会说出你好。", "孩子完成了\"你好世界\"这一课。"]) expect(wrongAddress(t, "zh", "parent"), t).toBeNull();
        for (const t of ["你好！您的孩子学完了。", "你的孩子学完了。", "你们可以一起练习。"]) expect(wrongAddress(t, "zh", "parent"), t).not.toBeNull();
        for (const t of ["Tu hijo o hija terminó la etapa.", "Te recomendamos repasar juntos.", "Puedes repasar con su hijo.", "Pregúntale cómo lo hizo."]) expect(wrongAddress(t, "es", "parent"), t).not.toBeNull();
        expect(wrongAddress("Su hijo o hija terminó \"Tu primer programa\". Pregúntele cómo tomó té.", "es", "parent")).toBeNull();
    });
});

describe("gợi ý bằng bốn tiếng mới", () => {
    const mcq = { type: "MCQ", title: "Animals", content: { prompt: [{ type: "TEXT", markdown: "Which animal says meow?" }], options: [{ id: "a", text: "a dog", correct: false }, { id: "b", text: "a cat", correct: true }, { id: "c", text: "a cow", correct: false }], multiple: false, explanation: "Cats say meow." } };
    const ask = (language: string, activity: unknown = mcq, student_answer: unknown = { selected: ["a"] }, hint_level = 1) => prepareHint({ activity, student_answer, hint_level, language, previous_hints: [], learner_age: 9 } as unknown as HintRequestT) as PreparedHint;
    it("vi, en giữ nguyên lượt user; tiếng mới thêm câu dặn", () => {
        const last = (l: string) => buildHintMessages(ask(l))[1]!.content as string;
        expect(last("en")).toMatch(/Write the level 1 hint in English\. Return only the JSON object\.$/);
        expect(languageNote("vi", "learner")).toBe("");
        for (const l of NEW) expect(last(l), l).toContain(languageNote(l, "learner"));
    });
    it("gợi ý sai tiếng hay viết liền đáp án trong câu tiếng Trung thì làm lại", async () => {
        const spy = vi.spyOn(gateway, "streamChat");
        spy.mockResolvedValueOnce(reply({ hint: "想一想，选a cat吧。" })).mockResolvedValueOnce(reply({ hint: "想一想，哪种动物会这样叫？" }));
        expect(await generateHint(ask("zh"))).toMatchObject({ hint: "想一想，哪种动物会这样叫？" });
        expect(spy).toHaveBeenCalledTimes(2);
        const num = { type: "NUMERIC", title: "加法", content: { prompt: [{ type: "TEXT", markdown: "3 + 4 = ?" }], answer: 7, tolerance: 0, unit: null, explanation: "" } };
        spy.mockResolvedValueOnce(reply({ hint: "3加4等于7。" })).mockResolvedValueOnce(reply({ hint: "从3开始，再往后数4个数。" }));
        expect(await generateHint(ask("zh", num, { value: 9 }))).toMatchObject({ hint: "从3开始，再往后数4个数。" });
        spy.mockResolvedValueOnce(reply({ hint: "Think about which animal it is and what you can hear." })).mockResolvedValueOnce(reply({ hint: "Quel animal fait ce cri ? Pense à ton voisin." }));
        expect(await generateHint(ask("fr"))).toMatchObject({ hint: "Quel animal fait ce cri ? Pense à ton voisin." });
    });
    it("bài sắp xếp: bảo đổi chỗ hay phải đứng trước là lộ; hội thoại: trích một phần đáp án là lộ", async () => {
        const spy = vi.spyOn(gateway, "streamChat");
        const order = { type: "ORDER", title: "Numbers", content: { items: [{ id: "a", text: "3" }, { id: "b", text: "7" }, { id: "c", text: "9" }], explanation: "" } };
        for (const [l, bad, good] of [["es", "Recuerda que uno de los números debe ir antes.", "Mira otra vez los números. ¿Cuál es más pequeño?"], ["id", "Letakkan angka kecil sebelum angka besar.", "Coba lihat lagi angkanya. Mana yang lebih kecil?"], ["zh", "最后一步是大的数。", "想一想，哪个数更小？"], ["id", "Coba tukar tempat keduanya ya!", "Coba lihat lagi angkanya. Mana yang lebih kecil?"], ["zh", "把这两个数交换一下。", "想一想，哪个数更小？"], ["fr", "Échange les deux nombres.", "Regarde encore les nombres : quel est le plus petit ?"], ["fr", "Tu dois placer le petit nombre d'abord.", "Qu'est-ce que tu dois regarder d'abord ?"]] as const) {
            spy.mockReset().mockResolvedValueOnce(reply({ hint: bad })).mockResolvedValueOnce(reply({ hint: good }));
            expect((await generateHint(ask(l, order, { itemIds: ["b", "a", "c"] }))).hint, l).toBe(good);
        }
        const talk = { type: "DIALOGUE", title: "Hello", content: { partnerName: "Anna", turns: [{ id: "t1", speaker: "PARTNER", text: "What's your name?", options: [] }, { id: "t2", speaker: "STUDENT", text: null, options: [{ id: "a", text: "I'm fine, thanks.", correct: false }, { id: "b", text: "My name is Lan.", correct: true }] }], explanation: "" } };
        spy.mockReset().mockResolvedValueOnce(reply({ hint: "Choisis la réponse qui dit \"My name is...\"." })).mockResolvedValueOnce(reply({ hint: "Relis la question d'Anna : que veut-elle savoir ?" }));
        expect((await generateHint(ask("fr", talk, { choices: { t2: "a" } }))).hint).toBe("Relis la question d'Anna : que veut-elle savoir ?");
    });
    it("bài luyện dấu hỏi/ngã: server tự viết, không gọi model", async () => {
        const spy = vi.spyOn(gateway, "streamChat");
        const tone = { type: "FILL_BLANK", title: "Dấu hỏi, dấu ngã", content: { text: "Điền dấu hỏi hoặc dấu ngã: Mẹ {{1}} (sưa) xe. Bé {{2}} (ve) tranh.", blanks: [{ id: 1, answers: ["sửa"], caseSensitive: false }, { id: 2, answers: ["vẽ"], caseSensitive: false }], explanation: "" } };
        const said: Record<string, string> = {};
        for (const l of NEW) {
            const r = await generateHint(ask(l, tone, { blanks: ["sũa", "vẻ"] }, 2));
            expect(r.model).toBe("template");
            expect(wrongLanguage(r.hint, l), r.hint).toBeNull();
            said[l] = r.hint;
        }
        expect(said.fr).toBe('Regarde le trou 1 et le trou 2 : recopie les lettres entre parenthèses, puis choisis "dấu hỏi" ou "dấu ngã".');
        expect(said.zh).toContain("第1个空和第2个空");
        expect(spy).not.toHaveBeenCalled();
    });
    // Bảng câu của lượt review 29/12: câu lộ đáp án phải chặn, câu dạy đúng phải qua.
    const leak = (p: PreparedHint, hint: string) => findLeak(hint, p.view, p.grade, p.input.language, p) ?? gapLeak(hint, p);
    const zhMcq = { type: "MCQ", title: "水果", content: { prompt: [{ type: "TEXT", markdown: "哪个是红色的水果？" }], options: [{ id: "a", text: "香蕉", correct: false }, { id: "b", text: "苹果", correct: true }, { id: "c", text: "葡萄", correct: false }], multiple: false, explanation: "" } };
    const pencils = { type: "MCQ", title: "数一数", content: { prompt: [{ type: "TEXT", markdown: "桌上有什么？" }], options: [{ id: "a", text: "2本书", correct: false }, { id: "b", text: "3支铅笔", correct: true }], multiple: false, explanation: "" } };
    const east = { type: "FILL_BLANK", title: "方向", content: { text: "太阳从{{1}}升起。", blanks: [{ id: 1, answers: ["东方"], caseSensitive: false }], explanation: "" } };
    const wash = { type: "ORDER", title: "吃饭", content: { items: [{ id: "a", text: "洗手" }, { id: "b", text: "吃饭" }, { id: "c", text: "刷牙" }], explanation: "" } };
    const nums = { type: "ORDER", title: "Numbers", content: { items: [{ id: "a", text: "3" }, { id: "b", text: "7" }, { id: "c", text: "9" }], explanation: "" } };
    const five = { type: "NUMERIC", title: "小明", content: { prompt: [{ type: "TEXT", markdown: "小明有5个苹果，妈妈又给他几个，现在有10个。妈妈给了几个？" }], answer: 5, tolerance: 0, unit: null, explanation: "" } };
    const seven = { type: "NUMERIC", title: "3 + 4", content: { prompt: [{ type: "TEXT", markdown: "3 + 4 = ?" }], answer: 7, tolerance: 0, unit: null, explanation: "" } };
    const cat = { type: "MCQ", title: "单词", content: { prompt: [{ type: "TEXT", markdown: "单词cat是什么意思？cat和dog哪个会喵喵叫？" }], options: [{ id: "a", text: "dog", correct: false }, { id: "b", text: "cat", correct: true }], multiple: false, explanation: "" } };
    const big = { type: "FILL_BLANK", title: "大小", content: { text: "大象很{{1}}。", blanks: [{ id: 1, answers: ["大"], caseSensitive: false }], explanation: "" } };
    const one = { type: "MCQ", title: "数一数", content: { prompt: [{ type: "TEXT", markdown: "哪个数最小？" }], options: [{ id: "a", text: "15", correct: false }, { id: "b", text: "1", correct: true }, { id: "c", text: "9", correct: false }], multiple: false, explanation: "" } };
    const cafe = { type: "PASSAGE", title: "The city library", content: { blocks: [{ type: "TEXT", markdown: "The city library opens at nine in the morning. Children can borrow three books." }], questions: [{ id: "q1", kind: "TFNG", prompt: "The library has a café.", answer: "NOT_GIVEN" }], explanation: "" } };
    const swapped = { itemIds: ["b", "a", "c"] };
    const TASKS: [unknown, unknown, Partial<Record<NewLanguage, { leaks: string[]; fine: string[] }>>][] = [
        [zhMcq, { selected: ["a"] }, { zh: { leaks: ["选苹果吧。", "答案是苹果。"], fine: ["想一想，哪种水果是红色的？", "再把其他选项都读一遍。"] } }],
        [pencils, { selected: ["a"] }, { zh: { leaks: ["答案是“3支铅笔”。", "选3支铅笔。"], fine: ["再数一数桌上的东西。"] } }],
        [east, { blanks: ["西方"] }, { zh: { leaks: ["应该填东方。", "应该填“东方”。"], fine: ["早上太阳在哪一边？"] } }],
        [wash, swapped, { zh: { leaks: ["先洗手，然后吃饭，再刷牙。", "你最后两步的顺序反了。", "先放“洗手”，再想下一步是什么？"], fine: ["想一想哪件事要先做。", "先让手变湿，还是先擦肥皂？", "再想想“洗手”和“吃饭”的位置。"] } }],
        [nums, swapped, {
            zh: { leaks: ["3在7的前面。", "从3开始。", "先3后7。", "第1步是3。"], fine: ["想一想，哪个数更小？", "再看看3和7的位置。", "3和7的位置不对，再想一想。", "第一步应该做什么，是大的数还是小的数？"] },
            fr: { leaks: ["« 3 » vient avant « 7 ».", "Le 3 est le premier.", "Commence par 3."], fine: ["Cherche la première étape.", "Quel nombre est le plus petit ?"] },
            es: { leaks: ["El 3 va antes que el 7.", "El 3 es el primero."], fine: ["Busca el primer paso.", "¿Cuál es más pequeño?"] },
            id: { leaks: ["3 ada sebelum 7.", "3 adalah yang pertama."], fine: ["Cari langkah pertama.", "Mana yang lebih kecil?"] },
        }],
        [five, { value: 9 }, {
            zh: { leaks: ["答案应该是5。"], fine: ["小明原来有5个苹果，再想想现在有几个。"] },
            fr: { leaks: ["La réponse est donc 5.", "La réponse, c'est 5.", "C'est 5 !", "Il reste 5."], fine: ["Au début, il a 5 pommes. Que se passe-t-il ensuite ?"] },
            es: { leaks: ["La respuesta correcta es 5.", "Quedan 5."], fine: ["Al principio tiene 5 manzanas. ¿Qué pasa después?"] },
            id: { leaks: ["Jawaban yang benar adalah 5."], fine: ["Awalnya ada 5 apel. Lalu apa yang terjadi?"] },
        }],
        [seven, { value: 9 }, {
            zh: { leaks: ["你的答案多了2。"], fine: ["请再数至少2次。", "你的答案不对，再读一读。"] },
            fr: { leaks: ["Il te manque 2."], fine: ["Compte encore une fois à partir de 3."] },
            es: { leaks: ["Te sobran 2."], fine: ["Cuenta otra vez a partir de 3."] },
            id: { leaks: ["Jawabanmu kelebihan 2."], fine: ["Coba hitung lagi mulai dari 3."] },
        }],
        [cat, { selected: ["a"] }, { zh: { leaks: ["答案是cat。", "应该选“cat”。"], fine: ["再想想cat和dog的叫声。", "你选了dog，它是这样叫的吗？"] } }],
        [big, { blanks: ["小"] }, { zh: { leaks: ["应该填“大”。", "答案是大。"], fine: ["想一想，大象和老鼠比怎么样？"] } }],
        [one, { selected: ["a"] }, { zh: { leaks: ["选1吧。"], fine: ["你选15，再和其他数比一比。"] } }],
        [cafe, { answers: { q1: { value: "FALSE" } } }, {
            zh: { leaks: ["文章里没有说有咖啡馆。", "文章没提到咖啡馆。", "这句话是错的。", "文中没有这个信息。", "再读一遍，文章里没有提到咖啡馆。", "请再看看，这句话是错的。", "文章里没有说哪里有咖啡馆。", "文章没有提到什么咖啡馆。"], fine: ["你的答案不对，再读一读。", "再读一遍，看看文章有没有说到咖啡馆。"] },
            fr: { leaks: ["Le texte ne parle pas d'un café.", "Cette information n'est pas dans le texte.", "La phrase n'est pas correcte.", "Relis bien : le texte ne parle pas d'un café.", "Regarde, c'est faux.", "Le texte ne dit pas où il y a un café.", "Le texte ne dit pas si la bibliothèque a un café.", "Ta réponse est fausse car le texte ne parle pas d'un café."], fine: ["Relis le texte, puis décide si c'est vrai ou faux.", "Ta réponse est fausse, relis le texte.", "Relis le texte : est-ce qu'il parle d'un café ?"] },
            es: { leaks: ["El texto no menciona un café.", "No aparece en el texto.", "El texto no dice si hay un café.", "El texto no dice dónde hay un café.", "Lee otra vez: el texto no menciona un café.", "Tu respuesta no es correcta porque el texto no menciona un café."], fine: ["Lee otra vez el texto. ¿Habla de un café?"] },
            id: { leaks: ["Teks tidak menyebut kafe.", "Teks tidak menyebut apa pun tentang kafe.", "Teks tidak menyebutkan di mana ada kafe.", "Coba baca lagi, teks tidak menyebut kafe.", "Jawabanmu salah karena teks tidak menyebut kafe."], fine: ["Teks tidak panjang, jadi baca lagi pelan-pelan.", "Baca lagi teksnya. Apakah ada kafe?"] },
        }],
    ];
    it("chặn câu lộ đáp án, cho qua câu dạy đúng", () => {
        for (const [activity, answer, langs] of TASKS) for (const [l, t] of Object.entries(langs)) {
            const p = ask(l, activity, answer);
            for (const h of t.leaks) expect.soft(leak(p, h), `${l} phải chặn: ${h}`).not.toBeNull();
            for (const h of t.fine) expect.soft(leak(p, h), `${l} phải qua: ${h}`).toBeNull();
        }
        for (const [l, h] of [["fr", "Compare ton choix avec les trois autres mots."], ["es", "Compara tu opción con las otras tres."], ["fr", "Lis aussi les trois autres mots."], ["zh", "把其他三个词都想一想。"], ["es", "Puedes leer las otras tres palabras."]] as const) expect.soft(leak(ask(l), h), h).toBeNull();
        for (const [l, h] of [["fr", "Regarde, les trois autres ne sont pas des animaux."], ["zh", "看看，其他三个都不是动物。"]] as const) expect.soft(leak(ask(l), h), h).not.toBeNull();
        // Gợi ý tiếng Việt, tiếng Anh của bài có chữ Hán: cách tách từ như trước.
        const mixed = { ...five, content: { ...five.content, prompt: [{ type: "TEXT", markdown: "小明有5个苹果，又买了一些，现在有10个。Hỏi bạn mua mấy quả?" }] } };
        for (const [l, h] of [["vi", "Em nhớ là số 5 nhé."], ["en", "Start from 5 and count on."]] as const) expect.soft(leak(ask(l, mixed, { value: 9 }), h), h).not.toBeNull();
    });
    it("em chưa trả lời thì không được chê; trích tiếng Việt trong ngoặc không phải viết tiếng Việt", () => {
        for (const [l, h] of [["fr", "Ta réponse n'est pas correcte, relis la question."], ["zh", "你的答案不对。"], ["es", "Tu respuesta no es correcta."], ["id", "Jawabanmu belum tepat."]] as const) expect.soft(claimsAttempt(h, l), h).toBe(true);
        expect(claimsAttempt("Relis la question et cherche le mot important.", "fr")).toBe(false);
        for (const [l, h] of [["fr", "Regarde l'ordre logique et relis \"Tưới nước cho hạt\"."], ["fr", "Relis le mot « đỏ »."], ["zh", "再读一读「đỏ」。"], ["zh", "再看看《Mèo đỏ》。"]] as const) expect.soft(vietnameseProblem(h, l), h).toBeNull();
        expect(vietnameseProblem("Em đọc lại câu hỏi nhé.", "fr")).not.toBeNull();
    });
    it("bài sắp xếp, bài nối bậc 2: server tự viết, đúng tiếng, không lộ", () => {
        const match = { type: "MATCH", title: "Animals", content: { pairs: [{ id: "1", left: "cat", right: "con mèo" }, { id: "2", left: "dog", right: "con chó" }, { id: "3", left: "cow", right: "con bò" }], explanation: "" } };
        for (const l of NEW) for (const p of [ask(l, nums, swapped, 2), ask(l, match, { pairs: { 1: "2", 2: "1", 3: "3" } }, 2)]) {
            const hint = oneWrongHint(p);
            if (hint === null) continue;
            expect(wrongLanguage(hint, l), hint).toBeNull();
            expect(wrongAddress(hint, l, "learner"), hint).toBeNull();
            expect(leak(p, hint), hint).toBeNull();
        }
        expect(oneWrongHint(ask("fr", nums, { itemIds: ["a", "c", "b"] }, 2))).not.toBeNull();
    });
    it("câu mẫu có đủ bốn tiếng, đúng tiếng và đúng xưng hô", () => {
        for (const l of NEW) {
            const hint = templateHint(ask(l))!;
            expect(wrongLanguage(hint, l), hint).toBeNull();
            expect(wrongAddress(hint, l, "learner"), hint).toBeNull();
        }
    });
});

describe("Buddy, tìm lỗi code, Parent Pulse bằng bốn tiếng mới", () => {
    const buddy = (language: string) => ({ tool: "BLOCK_STAGE", language, question: "how to move the cat" }) as BuddyRequestT;
    it("Buddy: đúng tiếng, tên khối giữ tiếng Anh, bắt khối bịa cả trong « »", () => {
        const text = (l: string) => buildBuddyMessages(buddy(l))[1]!.content as string;
        expect(text("en")).toMatch(/latest question in English\. Return only the JSON object\.$/);
        expect(text("fr")).toContain('"answer_language":"French"');
        expect(text("fr")).toContain("Move … steps");
        expect(buddyProblem("Glisse le bloc « Move … steps » sous le bloc « When green flag clicked » pour que ton chat avance.", buddy("fr"))).toBeNull();
        // Dấu nháy của "l'événement" không phải dấu mở ngoặc tên khối.
        expect(buddyProblem("Ton 'Clock' est là ! Il faut maintenant ajouter l'événement qui se répète.", { ...buddy("fr"), tool: "APP_BUILDER" } as BuddyRequestT)).toBeNull();
        expect(buddyProblem("Glisse le bloc « Danse du chat » dans ton programme.", buddy("fr"))).toMatch(/does not exist/);
        expect(buddyProblem('把积木 "Move … steps" 放在 "When green flag clicked" 积木的下面。', buddy("zh"))).toBeNull();
        expect(buddyProblem('试试 "跳舞" 积木吧。', buddy("zh"))).toMatch(/does not exist/);
        expect(buddyProblem("Drag the block under the hat and then try it again.", buddy("es"))).toMatch(/Spanish/);
        expect(buddyProblem("找一找让小猫说“你好”的积木。", buddy("zh"))).toBeNull();
        // Ngoặc « mở mà không đóng, kèm chuỗi dấu cách dài: không được treo máy chủ.
        const start = performance.now();
        buddyProblem(`Bonjour « ${" ".repeat(20_000)}x`, buddy("fr"));
        expect(performance.now() - start).toBeLessThan(500);
        // vi, en giữ đúng cách đọc ngoặc cũ.
        expect(buddyProblem("Add the 'Let's dance' block to your program.", buddy("en"))).not.toBeNull();
        expect(buddyProblem("Add the «dance» block to your program.", buddy("en"))).toBeNull();
        expect(buddyProblem("Em kéo khối 'nhảy múa'vào chương trình nhé.", buddy("vi"))).not.toBeNull();
    });
    it("tìm lỗi code: thiếu answer_language thì tiếng Việt và prompt như cũ; có thì đủ sáu tiếng", () => {
        const input = (answer_language?: string) => ({ language: "python", code: "a = int(input())\nprint(b)", error: "NameError", ...(answer_language ? { answer_language } : {}) }) as CodeDebugRequestT;
        const [system, user] = buildCodeDebugMessages(input());
        expect(system!.content).toBe(CODE_DEBUG_PROMPT);
        expect(user!.content).toMatch(/Write "explanation" in Vietnamese\. Return only the JSON object\.$/);
        for (const l of ["en", ...NEW] as const) {
            expect(Value.Check(CodeDebugRequest, input(l)), l).toBe(true);
            expect(codeDebugPrompt(l)).not.toMatch(/Vietnamese with full|Use "em"/);
        }
        expect(Value.Check(CodeDebugRequest, input("zh-CN"))).toBe(false);
        expect(readReply({ explanation: "你在第2行用了 `b`，但是没有创建它。", line: 2 }, input("zh"))).toMatchObject({ line: 2 });
        expect(readReply({ explanation: "You print `b`, but you never made it.", line: 2 }, input("en"))).toMatchObject({ line: 2 });
        expect(() => readReply({ explanation: "Em in biến `b` nhưng chưa tạo nó.", line: 2 }, input("en"))).toThrow(/English/);
        expect(() => readReply({ explanation: "Vous affichez `b`, mais elle n'existe pas dans votre programme.", line: 2 }, input("fr"))).toThrow(/tu/);
        expect(() => readReply({ explanation: "You print b.", line: 2 }, input())).toThrow(/Vietnamese/);
        expect(() => readReply({ explanation: "Biến 'số 重置' của em sai ở dòng 2.", line: 2 }, input())).toThrow();
    });
    it("Parent Pulse: gọi con và phụ huynh đúng, không so sánh, không hứa", () => {
        const input = (language: string) => ({ language, milestone: "STAGE", course_title: "Scratch cho bé", lessons: [{ title: "Bài 1: Mèo đi", passed: true, score_percent: 90, attempts: 1, hints: 0 }] }) as ParentPulseRequestT;
        expect(Value.Check(ParentPulseRequest, input("fr"))).toBe(true);
        expect(buildParentPulseMessages(input("en"))[1]!.content).toMatch(/Write the note in English\. Return only the JSON object\.$/);
        const note: Record<NewLanguage, [string, string]> = {
            zh: ["您的孩子完成了“Bài 1: Mèo đi”。", "您可以请孩子讲一讲这个作品。"],
            fr: ['Votre enfant a terminé "Bài 1: Mèo đi" et il a bien travaillé.', "Demandez à votre enfant de vous montrer son application et comment elle fonctionne."],
            es: ['Su hijo o hija completó "Bài 1: Mèo đi" con 90%.', "Pídale que le muestre el proyecto que hizo."],
            id: ['Anak Anda sudah menyelesaikan "Bài 1: Mèo đi" dengan nilai 90%.', "Ajak anak Anda untuk menjelaskan proyek ini."],
        };
        const bad: Record<NewLanguage, string[]> = {
            zh: ["孩子比其他同学学得更好。", "他一定会通过。", "你的孩子很棒。"],
            fr: ["Il est au-dessus de la moyenne de la classe.", "Ils ont bien travaillé.", "Elle a bien travaillé.", "Tu peux aider votre enfant."],
            es: ["Está por encima del promedio de la clase.", "Seguro que aprobará el curso.", "Ella trabajó mucho en la clase."],
            id: ["Nilainya di atas rata-rata kelas.", "Dia pasti akan lulus."],
        };
        for (const l of NEW) {
            const out = { summary: note[l][0], strengths: [note[l][0]], next_steps: [note[l][1]] };
            expect(parentPulseProblem(out, input(l)), l).toBeNull();
            for (const b of bad[l]) expect(parentPulseProblem({ ...out, strengths: [b] }, input(l)), b).not.toBeNull();
        }
    });
    it("Parent Pulse: chặn so sánh, hứa hẹn, chê, tên bịa; không chặn câu về bài học", () => {
        const input = (language: string) => ({ language, milestone: "STAGE", course_title: "Scratch", lessons: [{ title: "Bài 1", passed: true, score_percent: 90, attempts: 1, hints: 0 }] }) as ParentPulseRequestT;
        const base: Record<NewLanguage, string> = { zh: "您的孩子完成了“Bài 1”。", fr: 'Votre enfant a terminé "Bài 1" et il a bien travaillé.', es: 'Su hijo o hija completó "Bài 1" con 90%.', id: 'Anak Anda sudah menyelesaikan "Bài 1" dengan nilai 90%.' };
        const cases: Record<NewLanguage, { bad: string[]; fine: string[] }> = {
            zh: { bad: ["孩子是全班第一。", "孩子比班上的同学学得快。", "孩子肯定能通过。", "孩子的考试通过了。", "孩子已经通过考试。", "孩子获得了证书。", "他学得很好。", "孩子是班里第一。", "孩子一定可以通过。", "孩子通过考试了。"], fine: ["孩子试了几次，失败后仍然坚持。", "这将帮助孩子获得证书。", "孩子会弹吉他的旋律了。", "孩子正在为获得证书做准备。", "孩子学会了计算平均分。"] },
            fr: { bad: ["Votre enfant travaille mieux que les autres.", "Votre enfant est premier de sa classe.", "Votre enfant a réussi l’examen.", "Votre enfant est faible en calcul.", "Votre enfant, Tom, a bien travaillé.", "Votre fille a bien travaillé.", "Votre petite fille a bien travaillé.", "Votre enfant est meilleur que ses amis."], fine: ["Votre enfant a mieux réussi cette leçon que les autres leçons.", "Votre enfant sait calculer une moyenne.", "Votre enfant a créé une petite fille qui danse.", "Votre enfant range les blocs et vérifie comment ils fonctionnent."] },
            es: { bad: ["Su hijo o hija trabaja mejor que los demás.", "Definitivamente aprobará.", "Su hijo o hija es flojo.", "Su hijo o hija Minh trabajó bien.", "Es la mejor de la clase."], fine: ["La niña del juego baila cuando se pulsa.", "Su hijo o hija compartió el proyecto con sus compañeros.", "Su hijo o hija corrigió la mala dirección del gato."] },
            id: { bad: ["Anak Anda belajar lebih baik dari teman-temannya.", "Anak Anda pasti lulus.", "Anak Anda lemah dalam berhitung.", "Anak Anda Minh belajar dengan baik.", "Anak Anda paling pintar di kelas."], fine: ["Bersama anak Anda, Anda bisa membuka proyek ini.", "Anak Anda bersiap untuk mendapatkan sertifikat.", "Anak Anda belajar menghitung rata-rata.", "Anak Anda memperbaiki blok yang gagal berjalan."] },
        };
        for (const l of NEW) {
            const problem = (x: string) => parentPulseProblem({ summary: base[l], strengths: [x], next_steps: [base[l]] }, input(l));
            for (const x of cases[l].bad) expect.soft(problem(x), `${l} phải chặn: ${x}`).not.toBeNull();
            for (const x of cases[l].fine) expect.soft(problem(x), `${l} phải qua: ${x}`).toBeNull();
        }
    });
    it("Parent Pulse: \"họ\" chỉ đổi ở câu dặn phụ huynh làm cùng con; câu kể và tên bài giữ nguyên", async () => {
        const spy = vi.spyOn(gateway, "streamChat");
        const input = (language: string, title: string) => ({ language, milestone: "STAGE", course_title: "Scratch", lessons: [{ title, passed: true, score_percent: 90, attempts: 1, hints: 0 }] }) as ParentPulseRequestT;
        const run = async (l: "zh" | "id", item: string) => {
            const base = l === "zh" ? "您的孩子完成了“他们的故事”。" : 'Anak Anda sudah menyelesaikan "Cerita mereka".';
            spy.mockResolvedValueOnce(reply({ summary: base, strengths: [base], next_steps: [item] }));
            const out = await writeParentPulse(input(l, l === "zh" ? "他们的故事" : "Cerita mereka"));
            expect(out.summary).toBe(base);
            return out.next_steps[0];
        };
        for (const [l, from, to] of [["zh", "请听听他们的想法。", "请听听孩子的想法。"], ["zh", "您也可以问问他们喜欢哪个角色。", "您也可以问问他们喜欢哪个角色。"], ["zh", "在家可以多鼓励他们。", "在家可以多鼓励孩子。"], ["id", "Tanyakan pendapat mereka.", "Tanyakan pendapat anak Anda."], ["id", "Anda bisa ajak mereka bermain.", "Anda bisa ajak anak Anda bermain."]] as const) expect.soft(await run(l, from), from).toBe(to);
        for (const [l, x] of [["zh", "孩子创建了两个角色。他们会互相问好。"], ["zh", "孩子做了两只小狗，他们会赛跑。"], ["zh", "孩子做了两只小狗，让他们赛跑。"], ["zh", "孩子画了两个机器人，和他们一起跳舞。"], ["zh", "孩子做了两只小狗。您可以和他们一起玩。"], ["id", "Anak Anda membuat dua kucing, bantu mereka bergerak."], ["zh", "孩子和弟弟妹妹一起玩，他们都很喜欢这个游戏。"], ["id", "Anak Anda membuat dua karakter. Mereka saling menyapa."], ["id", "Anak Anda menambah dua sprite, lalu mereka bergerak."], ["id", "Anak Anda bermain bersama adik, dan mereka senang."]] as const) expect.soft(await run(l, x), x).toBe(x);
    });
});

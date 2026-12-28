import { describe, expect, it } from "vitest";
import { orderPieces, toActivity } from "../src/evaluation/activity-generate.js";

const cut = (items: string[], about = "", english = true, counted = false) => orderPieces(items, about, english, counted);

describe("bài sắp xếp: chữ lặp và câu cắt quá ít mảnh", () => {
    it("ghép chữ lặp vào chữ sau nó, chữ lặp cuối câu thì ghép vào chữ trước", () => {
        expect(cut(["When", "I", "was", "five,", "I", "couldn't", "swim."])).toEqual(["When", "I", "was", "five,", "I couldn't", "swim."]);
        expect(cut(["Is", "the", "cat", "near", "the", "dog", "or", "the", "bird?"])).toEqual(["Is", "the", "cat", "near", "the dog", "or", "the bird?"]);
        expect(cut(["We", "had", "to", "do", "what", "they", "had", "to."])).toEqual(["We", "had", "to", "do", "what", "they", "had to."]);
        expect(cut(["Bà", "cho", "em", "na,", "em", "cảm", "ơn."], "", false)).toEqual(["Bà", "cho", "em", "na,", "em cảm", "ơn."]);
    });
    it("chỉ một cách xếp đọc ra đúng câu: cụm lặp ghép kèm chữ khác biệt", () => {
        const ways = (text: string, left: string[], gap: string): number => (left.length ? left.reduce((n, t, i) => n + (text === t || text.startsWith(t + gap) ? ways(text.slice(t.length + gap.length), left.filter((_, j) => j !== i), gap) : 0), 0) : 1);
        const monkeys = cut("Monkeys live in the tall trees in the jungle.".split(" "));
        expect(monkeys).toEqual(["Monkeys", "live", "in", "the", "tall", "trees", "in the jungle."]);
        for (const line of ["Monkeys live in the tall trees in the jungle.", "The boy in the park and the girl in the park play.", "I like to read and I like to sing.", "Do you know what you want to do when you grow up?"].map((l) => l.split(" "))) {
            const out = cut(line);
            expect([out.join(" "), ways(line.join(" "), out, " "), out.length > 3]).toEqual([line.join(" "), 1, true]);
        }
        for (const word of ["Wednesday", "yesterday", "tomorrow", "butterfly", "grandmother"]) expect([cut([...word]).join(""), ways(word, cut([...word]), "")]).toEqual([word, 1]);
    });
    it("câu tiếng Anh chỉ có 2–3 mảnh thì cắt thành từng chữ, giáo viên dặn số mảnh thì giữ", () => {
        const two = ["When I was three,", "I couldn't read."];
        expect(cut(two)).toEqual(["When", "I", "was", "three,", "I couldn't", "read."]);
        expect(cut(two, "", true, true)).toEqual(two);
        expect(cut(two, "", false)).toEqual(two);
        const long = cut(["When my little brother was three years old,", "he couldn't ride a big red bike."]);
        expect(long.length).toBe(8);
        expect(cut(["When Tom gets up,", "he eats a big bowl of rice."]).filter((t) => t.includes(", "))).toEqual([]);
        expect(long.join(" ")).toBe("When my little brother was three years old, he couldn't ride a big red bike.");
    });
    it("xếp chữ cái: lấy lại chữ model bỏ hay đánh số, không để hai mảnh giống nhau", () => {
        const wednesday = ["W", "e", "d", "n", "es", "da", "y"];
        for (const items of [[..."Wednesday"], [..."Wednsay"], ["W", "e", "d", "n", "e2", "s", "d2", "a", "y"]]) expect(cut(items, "Unscrambling the word Wednesday from jumbled letters")).toEqual(wednesday);
        expect(cut([..."Thursday"], "the word Thursday")).toEqual([..."Thursday"]);
        expect(cut(["a", "b", "c", "d"], "Order the letters of the alphabet")).toEqual(["a", "b", "c", "d"]);
    });
    it("từ có sẵn trong bài thì không đổi thành từ khác cùng chữ cái", () => {
        for (const [word, about] of [["from", "Put the letters in order to form a word. The word is from."], ["quiet", "quite or quiet"], ["desert", "dessert or desert"], ["from", "form a word"], ["dear", "dreaded"], ["horse", "Farm animals: horses, cows"], ["learn", "learner"]]) expect(cut([...word!], about).join("")).toBe(word);
        expect(cut([..."there"], "three and there").join("")).toBe("there");
    });
    it("câu có tên riêng, số, Mr., lời nói vẫn ghép được chữ lặp", () => {
        for (const line of ["Is Tom near the dog or the cat?", "On Monday I play football and I swim.", "My name is Tom and my dog is Max.", "I get up at 7:30 and I eat.", "Mr. Brown has the key to the house.",
            "“Can I go?” asked Tom and I smiled.", "My sister has 2 cats and my brother has 2 dogs."]) {
            const out = cut(line.split(" "));
            expect([out.join(" "), new Set(out).size, out.length < line.split(" ").length, out.length <= 10]).toEqual([line, out.length, true, true]);
        }
        expect(cut("Lan cho Hoa bánh, em cho bà na.".split(" "), "", false)).toEqual(["Lan", "cho", "Hoa", "bánh,", "em", "cho bà", "na."]);
    });
    it("các bước, sự việc, trạng từ, số thì giữ nguyên", () => {
        for (const items of [
            ["We arrive at the beach.", "We put down our towel on the sand.", "We swim in the sea."], ["never", "often", "always"], ["Wash your hands", "Dry your hands", "Eat your lunch."],
            ["wash the apple", "cut the apple", "eat the apple."], ["Wake up", "brush your teeth", "go to school."], ["wash your hands", "before lunch", "eat lunch."], ["Wake up", "after that wash your face", "go to school."], ["Wake up", "eat breakfast", "before school pack your bag."],
            ["After breakfast,", "before lunch,", "at dinner."], [..."abcdefghijkl"], ["hardly ever", "sometimes", "almost always."],
            ["A1", "A2", "B1", "B2", "C1", "C2"], ["Monkeys live", "in the tall trees", "in the jungle."], ["Wash", "Rinse", "Dry", "Rinse"], ["Egg", "small caterpillar", "beautiful butterfly"], ["3", "7", "12"], ["Tom", "is", "wearing", "a", "scarf"], ["Hello, this is my uncle.", "He is a doctor."],
        ]) expect(cut(items)).toEqual(items);
    });
});

const make = (type: string, output: object, more: object = {}) =>
    toActivity({ subject: "English", content_language: "en", instruction_language: "vi", topic: "Could / couldn't", requested_type: type, ...more } as never, output, () => 0.5).content;

it("ORDER: ghép chữ lặp trong bài thật; bước lặp lại thì vẫn báo lỗi", () => {
    const texts = (c: Record<string, unknown>) => (c.items as { id: string; text: string }[]).map((x) => `${x.id} ${x.text}`);
    expect(texts(make("ORDER", { title: "Order", items: ["When I was five,", "I couldn't swim."], explanation: "Past." }))).toEqual(["w1 When", "w2 I", "w3 was", "w4 five,", "w5 I couldn't", "w6 swim."]);
    expect(() => make("ORDER", { title: "Order", items: ["Rinse your hands.", "Dry your hands.", "Rinse your hands."], explanation: "Steps." })).toThrow("must not repeat");
    for (const items of [["Water evaporates", "water vapour cools", "clouds form", "water vapour cools", "rain falls."], ["Water", "evaporates", "and", "water", "cools", "and", "falls."]]) expect(() => make("ORDER", { title: "Order", items, explanation: "Steps." }, { subject: "Science" })).toThrow("must not repeat");
    expect(() => make("ORDER", { title: "Xếp chữ cái", items: [..."nhanh"], explanation: "Từ đúng." }, { subject: "Tiếng Việt", content_language: "vi" })).toThrow(/join a repeated piece .* leave out only a repeated step/);
    expect(() => make("ORDER", { title: "Order", items: ["He", "walks to school,", "eats", "lunch,", "walks to school,", "and", "sleeps."], explanation: "Steps." })).toThrow("must not repeat");
    expect(texts(make("ORDER", { title: "Unscramble the word", items: [..."grandmother"], explanation: "The word is grandmother." }))).toHaveLength(10);
    expect(() => make("ORDER", { title: "Order", items: Array.from({ length: 11 }, (_, i) => `Step number ${i}`), explanation: "Steps." })).toThrow("2-10");
});

it("ORDER: giáo viên dặn số từ thì đếm trước khi ghép; dặn cắt theo cụm thì không cắt từng chữ", () => {
    const seven = { title: "Order", items: "When I was five, I couldn't swim.".split(" "), explanation: "Past." };
    expect(make("ORDER", seven, { instructions: "7 words" }).items).toHaveLength(6);
    expect(make("ORDER", { ...seven, items: "When I was five, I couldn't ride my big red bike.".split(" ") }, { instructions: "11 words" }).items).toHaveLength(10);
    expect(() => make("ORDER", seven, { instructions: "5 words" })).toThrow("you wrote 7");
    for (const instructions of ["cut into chunks", "Cắt thành cụm từ", "chia làm 3 đoạn", "giữ nguyên các vế"]) expect(make("ORDER", { title: "Order", items: ["When I was five,", "I couldn't", "swim."], explanation: "Past." }, { instructions }).items).toHaveLength(3);
});

it("ORDER về một ngày: chỉ vài mục có giờ thì làm lại; đủ giờ, không giờ, câu cắt chữ, khoảng thời gian, Lịch sử thì không", () => {
    const run = (items: string[], more = {}) => () => make("ORDER", { title: "Order the day", items, explanation: "Look at the times." }, more);
    const vi = { subject: "Tiếng Việt", content_language: "vi" };
    const runVi = (items: string[], subject = "Tiếng Việt") => () => make("ORDER", { title: "Một ngày của em", items, explanation: "Em xếp theo giờ." }, { ...vi, subject });
    expect(run(["I wake up at 8:00.", "I take a shower.", "I have breakfast."])).toThrow("clock time in every item");
    expect(run(["I get up at 7 o'clock.", "I have a shower.", "I go to school at quarter past eight."])).toThrow("clock time in every item");
    expect(runVi(["Em thức dậy lúc 6 giờ.", "Em đánh răng.", "Em ăn sáng lúc 7 giờ."])).toThrow("clock time in every item");
    for (const ok of [
        run(["I wake up at 8:00.", "I eat at half past eight.", "I go out at 9 am."]), run(["Draw a grid.", "Throw a stone.", "Hop to the end."]), run("I have breakfast at seven o'clock.".split(" ")),
        runVi(["18 giờ: Em ăn cơm tối.", "Em làm bài tập lúc 19 giờ.", "21 giờ: Em đi ngủ."]),
        runVi(["Khi bấm cờ xanh, đi 10 bước.", "Sau đó đợi (0.15) giây.", "Xoay phải 90 độ rồi dừng."], "Lập trình Scratch"), runVi(["2 giờ sau, đậu nở mềm.", "Em đãi sạch vỏ đậu.", "Em nấu chín đậu."], "Khoa học"),
        run(["Weigh 7.50 g of salt.", "Pour it into the water.", "Stir the water slowly."], { subject: "Science" }), run(["First, we arrive at the zoo at 9:00.", "Then, we see the lions.", "Finally, we go home."]),
        runVi(["Em ngâm đậu trong 2 giờ.", "Em rửa sạch đậu.", "Em nấu chín đậu."]), runVi(["Xe tăng tiến vào lúc 11 giờ.", "Cờ được kéo lên.", "Chiến dịch kết thúc thắng lợi."], "Lịch sử"),
    ]) expect(ok).not.toThrow();
});

describe("đáp án in sẵn cạnh chỗ trống", () => {
    const ask = (question: string, right: string, wrong: string[], more = {}, title = "Choose", explanation = "Grammar.") =>
        ((make("MCQ", { title, question, options: [{ text: right, correct: true }, ...wrong.map((text) => ({ text, correct: false }))], explanation }, more).prompt as { markdown: string }[])[0]!).markdown;
    it("bỏ chữ in sẵn trước hay sau chỗ trống", () => {
        expect(ask("Choose the correct word to complete the question:\n\nWould ___ you like to watch a film tonight?", "Would", ["Can", "Are", "Do"])).toContain("\n___ you like to watch a film tonight?");
        expect(ask("She ___ **is** playing in the park.", "is", ["are", "am"])).toBe("She ___ playing in the park.");
    });
    it("câu đúng thì giữ nguyên", () => {
        for (const [q, right, wrong] of [
            ["What ___ you like to eat for lunch?", "would", ["are", "is"]], ["He had ___ lunch before I came.", "had", ["has", "have"]], ["Would you like tea? I ___ like tea.", "would", ["am", "is"]],
            ["Where ___? Is it on the table or under it?", "is", ["are", "am"]], ["cut ___", "cut", ["cutted", "cuts"]],
            ["The teacher asked her ___ name.", "her", ["hers", "she"]], ["The past simple form of cut ___", "cut", ["cutted", "cuts"]], ["The correct verb after the word she is ___", "is", ["are", "am"]],
        ] as const) expect(ask(q, right, [...wrong])).toContain(q);
        expect(ask("Bầu trời hôm nay xanh ___ rất đẹp.", "xanh", ["đỏ", "tím"], { subject: "Tiếng Việt", content_language: "vi" }, "Chọn từ đúng", "Xanh là màu của trời.")).toContain("xanh ___");
    });
});

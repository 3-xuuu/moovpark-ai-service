import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerMoovAppRoutes } from "../src/http/moov-app.js";
import { glossaryFor, glossaryMisses, glossaryProblem } from "../src/translation/glossary.js";

/** T12: glossary dịch khoá (tên in trên khối, chữ trong ảnh). LLM mock thay đúng chữ nguồn bằng chữ đích; "[glossary-miss]" quên ở lượt đầu, "[glossary-never]" luôn quên. */
const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
const blocks = [
    { source: "di chuyển … bước", target: "move … steps" },
    { source: "khi bấm cờ xanh", target: "when green flag clicked" },
    { source: "Mèo", target: "Cat" },
];

describe("glossary: khớp thuật ngữ", () => {
    it("không phân biệt hoa thường, \"…\" khớp ô điền, không khớp giữa một từ; chỉ gửi mục có trong chữ, mục dài trước", () => {
        expect(glossaryFor(blocks, ["Bấm \"Khi bấm cờ xanh\" rồi DI CHUYỂN 10 BƯỚC"]).map((g) => g.source)).toEqual(["di chuyển … bước", "khi bấm cờ xanh"]);
        expect(glossaryFor(blocks, ["Mèomèo kêu"])).toEqual([]);
        expect(glossaryFor(blocks, ["Con mèo đi"]).map((g) => g.source)).toEqual(["Mèo"]);
        expect(glossaryFor(undefined, ["x"])).toEqual([]);
    });

    it("bản dịch thiếu thuật ngữ → lý do gửi lại model; đủ (kể cả ô điền khác chữ số) → null", () => {
        const src = "Dùng khối \"di chuyển 10 bước\" sau \"khi bấm cờ xanh\".";
        expect(glossaryProblem(blocks, src, "Use \"move 10 steps\" after \"when green flag clicked\".")).toBeNull();
        expect(glossaryProblem(blocks, src, "Use \"move ten steps\" after \"When Green Flag Clicked\".")).toBeNull();
        expect(glossaryProblem(blocks, src, "Use \"go 10 steps\" after \"when green flag clicked\".")).toBe('must use the glossary wording "move … steps" for "di chuyển … bước"');
        // Mục ngắn nằm trong mục dài đã được dịch đúng thì không đòi thêm ("di chuyển" nằm trong "di chuyển … bước").
        const nested = [...blocks, { source: "di chuyển", target: "move" }];
        expect(glossaryMisses(nested, "\"di chuyển 5 bước\"", "\"move 5 steps\"")).toEqual([]);
        // Tên khối giữa câu thường (không ngoặc) chỉ là gợi ý cho model, không ép: tiếng Anh chia động từ "turns right".
        const turn = [{ source: "Xoay phải … độ", target: "Turn right … degrees" }];
        expect(glossaryMisses(turn, "Mèo xoay phải 15 độ", "The cat turns right 15 degrees")).toEqual([]);
        expect(glossaryMisses(turn, "Dùng \"Xoay phải 15 độ\"", "Use \"Rotate right 15 degrees\"")).toEqual(turn);
        // Mục ô điền với chữ cố định quá ngắn ("… và …") không gửi model.
        expect(glossaryFor([{ source: "… và …", target: "… and …" }], ["Mèo và chó"])).toEqual([]);
    });

    it("mục ngắn có ô điền nằm trong mục dài đã dịch đúng thì không đòi; ô điền trong ngoặc không chạy qua dấu ngoặc", () => {
        // Không có điều kiện "nằm trong mục dài", "… bước" → "… paces" bị báo thiếu dù "move 5 steps" đúng theo mục dài.
        const nested = [...blocks, { source: "… bước", target: "… paces" }];
        expect(glossaryMisses(nested, "\"di chuyển 5 bước\"", "\"move 5 steps\"")).toEqual([]);
        expect(glossaryMisses(blocks, "\"di chuyển\" rồi \"bước\"", "\"go\" then \"step\"")).toEqual([]);
    });

    it("bỏ mục rỗng, trùng hoa thường, quá 3 ô điền; tối đa 60 mục; đích tiếng Trung không cần ranh giới từ", () => {
        expect(glossaryFor([{ source: " ", target: "x" }], ["a b"])).toEqual([]);
        expect(glossaryFor([{ source: "Mèo", target: "Cat" }, { source: "mèo", target: "Kitty" }], ["Mèo kêu"]).map((g) => g.target)).toEqual(["Cat"]);
        expect(glossaryFor([{ source: "a … b … c … d … e", target: "x" }], ["a 1 b 2 c 3 d 4 e"])).toEqual([]);
        const many = Array.from({ length: 70 }, (_, i) => ({ source: `từ${i}`, target: `word${i}` }));
        expect(glossaryFor(many, [many.map((g) => g.source).join(" ")])).toHaveLength(60);
        expect(glossaryMisses([{ source: "Mèo", target: "猫" }], "\"Mèo\"", "点击小猫")).toEqual([]);
    });

    it("dòng chấm và nhiều ô điền không làm treo regex (học sinh gõ chữ dài)", () => {
        const long = "Tên em là: " + "a".repeat(1990);
        const dots = [
            { source: "Tên em là: " + "…".repeat(6), target: "My name is: " + "…".repeat(6) },
            { source: "Tên em là: " + ".".repeat(15), target: "My name is: ……" },
            { source: "Tên … em … là … gì … nhỉ … bạn … ơi", target: "x" },
        ];
        const started = performance.now();
        glossaryFor(dots, [long]);
        glossaryMisses(dots, `"${long}"`, `"${long}"`);
        expect(performance.now() - started).toBeLessThan(100);
    });
});

describe("glossary trong API dịch", () => {
    const setup = async () => {
        const app = Fastify();
        registerMoovAppRoutes(app);
        const gateway = await import("../src/llm/gateway.js");
        const llm = vi.spyOn(gateway, "streamChat");
        llm.mockClear();
        const post = (url: string, payload: object) => app.inject({ method: "POST", url, headers, payload });
        return { app, llm, post };
    };

    it("texts/translate: model chỉ thấy mục có trong lượt; quên lượt đầu thì làm lại; quên mãi vẫn trả ô, đếm glossary_missed", async () => {
        const { app, llm, post } = await setup();
        const url = "/api/moov-app/texts/translate";
        const ok = await post(url, { target_language: "en", glossary: blocks, texts: [{ key: "a", text: "Bài 1: \"khi bấm cờ xanh\"" }] });
        expect(ok.statusCode).toBe(200);
        expect(ok.json().translations).toEqual([{ key: "a", text: "[English] Bài 1: \"when green flag clicked\"" }]);
        expect(ok.json().meta.glossary_missed).toBe(0);
        const user = String(llm.mock.calls.at(-1)?.[0].messages.at(-1)?.content);
        expect(user).toContain('"glossary":[["khi bấm cờ xanh","when green flag clicked"]]');

        llm.mockClear();
        const retried = await post(url, { target_language: "en", glossary: blocks, texts: [{ key: "b", text: "[glossary-miss] Bài 2: \"khi bấm cờ xanh\"" }] });
        expect([retried.json().translations[0].text, retried.json().meta.glossary_missed, llm.mock.calls.length]).toEqual(["[English] [glossary-miss] Bài 2: \"when green flag clicked\"", 0, 2]);

        const never = await post(url, { target_language: "en", glossary: blocks, texts: [{ key: "c", text: "[glossary-never] Bài 3: \"khi bấm cờ xanh\"" }] });
        expect([never.statusCode, never.json().skipped, never.json().meta.glossary_missed]).toEqual([200, [], 1]);
        expect(never.json().translations[0].text).toContain("khi bấm cờ xanh");

        // Không gửi glossary: response như cũ (không có glossary_missed); bản dịch không glossary không dùng lại cho request có glossary.
        llm.mockClear();
        const plain = await post(url, { target_language: "en", texts: [{ key: "d", text: "Bài 4: \"khi bấm cờ xanh\"" }] });
        expect(plain.json().meta).not.toHaveProperty("glossary_missed");
        const withGlossary = await post(url, { target_language: "en", glossary: blocks, texts: [{ key: "d", text: "Bài 4: \"khi bấm cờ xanh\"" }] });
        expect([withGlossary.json().translations[0].text, withGlossary.json().cached, llm.mock.calls.length]).toEqual(["[English] Bài 4: \"when green flag clicked\"", false, 2]);
        await app.close();
    });

    it("activities/translate: thiếu thuật ngữ lượt đầu → làm lại; glossary_missed trong meta; bài vẫn giữ cấu trúc", async () => {
        const { app, llm, post } = await setup();
        const url = "/api/moov-app/activities/translate";
        const activity = {
            type: "MCQ",
            title: "[glossary-miss] Khối \"khi bấm cờ xanh\"",
            content: { question: "Khối nào chạy đầu tiên?", options: [{ id: "o1", text: "khi bấm cờ xanh", correct: true }, { id: "o2", text: "Mèo kêu", correct: false }], explanation: "Chương trình bắt đầu khi bấm cờ xanh." },
        };
        const res = await post(url, { activity, target_language: "en", glossary: blocks });
        expect(res.statusCode).toBe(200);
        const out = res.json();
        expect(out.activity.title).toBe("[English] [glossary-miss] Khối \"when green flag clicked\"");
        expect(out.activity.content.options.map((o: { id: string; correct: boolean }) => [o.id, o.correct])).toEqual([["o1", true], ["o2", false]]);
        expect([out.meta.glossary_missed, llm.mock.calls.length]).toEqual([0, 2]);
        // Bài lặp lại: lấy từ cache, vẫn có glossary_missed.
        const again = await post(url, { activity, target_language: "en", glossary: blocks });
        expect([again.json().cached, again.json().meta.glossary_missed, llm.mock.calls.length]).toEqual([true, 0, 2]);

        // Không glossary: meta như cũ; bài dịch không glossary không dùng lại cho request có glossary (và ngược lại).
        llm.mockClear();
        const plainActivity = { ...activity, title: "Khối \"khi bấm cờ xanh\" (2)" };
        const plain = await post(url, { activity: plainActivity, target_language: "en" });
        expect(plain.json().meta).not.toHaveProperty("glossary_missed");
        const glossed = await post(url, { activity: plainActivity, target_language: "en", glossary: blocks });
        expect([glossed.json().cached, glossed.json().activity.title, llm.mock.calls.length]).toEqual([false, "[English] Khối \"when green flag clicked\" (2)", 2]);

        // Quên mãi: lượt làm lại vẫn thiếu → vẫn trả bài, đếm glossary_missed.
        llm.mockClear();
        const never = await post(url, { activity: { ...activity, title: "[glossary-never] Khối \"khi bấm cờ xanh\"" }, target_language: "en", glossary: blocks });
        expect([never.statusCode, never.json().meta.glossary_missed, llm.mock.calls.length]).toEqual([200, 1, 2]);
        await app.close();
    });

    it("lượt làm lại theo glossary mà hỏng (vượt trần độ dài) → giữ bản lượt đầu, không 422", async () => {
        const { app, post } = await setup();
        // Tên khối tiếng Anh dài hơn 8 ký tự: bản lượt đầu (thiếu thuật ngữ) vừa trần, bản làm lại vượt trần.
        const text = "[glossary-miss] Bài 1: \"khi bấm cờ xanh\"";
        const max = `[English] ${text}`.length + 4;
        const texts = await post("/api/moov-app/texts/translate", { target_language: "en", glossary: blocks, texts: [{ key: "a", text, max }] });
        expect([texts.statusCode, texts.json().translations, texts.json().meta.glossary_missed]).toEqual([200, [{ key: "a", text: `[English] ${text}` }], 1]);

        const head = "[glossary-miss] Khối \"khi bấm cờ xanh\" ";
        const title = head + "x".repeat(186 - head.length);
        const activity = { type: "MCQ", title, content: { question: "Khối nào chạy đầu tiên?", options: [{ id: "o1", text: "Mũi tên", correct: true }, { id: "o2", text: "Mèo kêu", correct: false }], explanation: "Vì vậy." } };
        const res = await post("/api/moov-app/activities/translate", { activity, target_language: "en", glossary: blocks });
        expect([res.statusCode, res.json().activity?.title, res.json().meta?.glossary_missed]).toEqual([200, `[English] ${title}`, 1]);
        await app.close();
    });
});

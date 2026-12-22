import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerMoovAppRoutes } from "../src/http/moov-app.js";
import { blockLabelLookup, readLookup, wholeWord, type LookupRequestT } from "../src/evaluation/lookup.js";
import { maskItem } from "../src/translation/engine.js";

/** POST /api/moov-app/lookup — học sinh bôi đen chữ: tra từ / dịch (hợp đồng 22/12). LLM mock theo mode, chữ có dấu "[lookup-…]" để ép từng nhánh. */
describe("POST /api/moov-app/lookup", () => {
    const url = "/api/moov-app/lookup";
    const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
    const setup = async () => {
        const app = Fastify();
        registerMoovAppRoutes(app);
        const gateway = await import("../src/llm/gateway.js");
        const llm = vi.spyOn(gateway, "streamChat");
        const post = (payload: object, h: Record<string, string> = headers) => app.inject({ method: "POST", url, headers: h, payload });
        return { llm, post };
    };

    it("1 từ → kind word đủ trường; gọi lại cùng chữ lấy từ cache, không gọi model", async () => {
        const { llm, post } = await setup();
        llm.mockClear();
        const body = { text: "  beautiful ", mode: "word", target_language: "vi", context: "She has a beautiful voice." };
        const res = await post(body);
        expect(res.statusCode).toBe(200);
        const out = res.json();
        expect(out).toMatchObject({ kind: "word", source_language: "en", text: "beautiful", translation: null, cached: false });
        expect(out.word).toMatchObject({ headword: "beautiful", phonetic_system: "ipa", senses: [{ part_of_speech: "adjective", meanings: ["xinh đẹp", "tuyệt đẹp"] }] });
        expect(out.meta.prompt_version).toBe("lookup-v3");
        const user = String(llm.mock.calls[0]?.[0].messages.at(-1)?.content);
        expect(user).toContain('"target_code":"vi"');
        expect(user).toContain('"context":"She has a beautiful voice."');
        const again = await post(body);
        expect(again.json().cached).toBe(true);
        expect(llm.mock.calls.length).toBe(1);
    });

    it("bôi hụt vài chữ cái → tra chữ trọn trong ngữ cảnh (text trả về là chữ trọn)", async () => {
        const { llm, post } = await setup();
        llm.mockClear();
        const res = await post({ text: "beauti", mode: "word", target_language: "vi", context: "The garden is beautiful in spring." });
        expect(res.statusCode).toBe(200);
        expect(res.json().text).toBe("beautiful");
        expect(String(llm.mock.calls[0]?.[0].messages.at(-1)?.content)).toContain('"text":"beautiful"');
    });

    it("bôi đúng tên khối → trả tên khối moov-app, không gọi model; câu có tên khối → gửi glossary cho model", async () => {
        const { llm, post } = await setup();
        llm.mockClear();
        const res = await post({ text: "when green flag clicked", mode: "text", target_language: "vi" });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ kind: "text", source_language: "en", translation: "Khi bấm vào cờ xanh", meta: { model: "block-labels", prompt_tokens: 0 } });
        expect(llm).not.toHaveBeenCalled();
        await post({ text: "Kéo khối \"Di chuyển 10 bước\" vào vùng lập trình.", mode: "text", target_language: "en" });
        const user = String(llm.mock.calls[0]?.[0].messages.at(-1)?.content);
        expect(user).toContain('"glossary":[["Di chuyển … bước","Move … steps"]]');
        // Câu thường trùng tên khối, không ngoặc, không nhắc "khối/block" → không gửi glossary.
        for (const text of ["The cat is sleeping.", "After school, I go home and play.", "Cô giáo bảo cả lớp về chỗ cũ.", "Em hãy đọc to và lặp lại 3 lần từ này.", "I installed a Minecraft mod yesterday."]) {
            llm.mockClear();
            await post({ text, mode: "text", target_language: text.startsWith("C") || text.startsWith("Em") ? "en" : "vi" });
            expect(String(llm.mock.calls[0]?.[0].messages.at(-1)?.content), text).not.toContain("glossary");
        }
        // Có chữ "khối" thì tên khối không ngoặc cũng gửi.
        llm.mockClear();
        await post({ text: "Thêm khối lặp lại 3 lần.", mode: "text", target_language: "en" });
        expect(String(llm.mock.calls[0]?.[0].messages.at(-1)?.content)).toContain('"glossary":[["Lặp lại … lần","Repeat … times"]]');
    });

    it("đoạn văn → kind text; ngữ cảnh không gửi model; SĐT che trước khi gửi rồi khôi phục", async () => {
        const { llm, post } = await setup();
        llm.mockClear();
        const res = await post({ text: "Call me at 0912 345 678 tomorrow.", mode: "text", target_language: "vi", context: "ignored" });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ kind: "text", word: null, translation: "(vi) Call me at 0912 345 678 tomorrow." });
        const user = String(llm.mock.calls[0]?.[0].messages.at(-1)?.content);
        expect(user).not.toContain("0912");
        expect(user).toContain('"context":null');
    });

    it("từ không có trong từ điển → trả luôn bản dịch (kind text); cùng ngôn ngữ đích → same_language", async () => {
        const { post } = await setup();
        expect((await post({ text: "[lookup-unknown] Xyzzy", mode: "word", target_language: "vi" })).json()).toMatchObject({ kind: "text", word: null });
        expect((await post({ text: "[lookup-same] xin chào", mode: "text", target_language: "vi" })).json()).toMatchObject({ kind: "same_language", source_language: "vi", target_language: "vi", word: null, translation: null });
    });

    it("fallback_language: chữ đã là ngôn ngữ đích → dịch sang ngôn ngữ dự phòng, target_language cho biết ngôn ngữ thật", async () => {
        const { post } = await setup();
        const gateway = await import("../src/llm/gateway.js");
        const llm = vi.spyOn(gateway, "streamChat");
        let from = llm.mock.calls.length;
        expect((await post({ text: "[lookup-same] con mèo", mode: "text", target_language: "vi", fallback_language: "en" })).json())
            .toMatchObject({ kind: "text", source_language: "vi", target_language: "en", translation: "(en) [lookup-same] con mèo" });
        expect(llm.mock.calls.length - from).toBe(2);
        // Chữ khác ngôn ngữ đích: fallback không dùng, chỉ 1 lượt model.
        from = llm.mock.calls.length;
        expect((await post({ text: "pencil case", mode: "text", target_language: "vi", fallback_language: "en" })).json()).toMatchObject({ kind: "text", target_language: "vi" });
        expect(llm.mock.calls.length - from).toBe(1);
        // fallback trùng đích hoặc null → same_language như cũ.
        expect((await post({ text: "[lookup-same] con chó", mode: "text", target_language: "vi", fallback_language: "vi" })).json()).toMatchObject({ kind: "same_language", target_language: "vi" });
        expect((await post({ text: "[lookup-same] con gà", mode: "text", target_language: "vi", fallback_language: null })).json()).toMatchObject({ kind: "same_language" });
        // Mã lạ → 400.
        expect((await post({ text: "con mèo", mode: "text", target_language: "vi", fallback_language: "de" })).statusCode).toBe(400);
        // Lượt dịch dự phòng hỏng → vẫn trả same_language (không 422).
        llm.mockResolvedValueOnce({ content: JSON.stringify({ source_language: "vi", kind: "same_language", word: null, translation: null }), usage: { promptTokens: 1, completionTokens: 1 }, model: "test" } as never)
            .mockResolvedValueOnce({ content: "not json", usage: { promptTokens: 1, completionTokens: 1 }, model: "test" } as never)
            .mockResolvedValueOnce({ content: "not json", usage: { promptTokens: 1, completionTokens: 1 }, model: "test" } as never);
        expect((await post({ text: "con vịt", mode: "text", target_language: "vi", fallback_language: "en" })).json()).toMatchObject({ kind: "same_language", target_language: "vi" });
        llm.mockRestore();
    });

    it("fallback_language: hết hạn 12 giây giữa lượt dịch dự phòng → vẫn trả same_language của lượt đầu", async () => {
        const gateway = await import("../src/llm/gateway.js");
        const { lookup } = await import("../src/evaluation/lookup.js");
        const llm = vi.spyOn(gateway, "streamChat");
        try {
            llm.mockResolvedValueOnce({ content: JSON.stringify({ source_language: "vi", kind: "same_language", word: null, translation: null }), usage: { promptTokens: 3, completionTokens: 1 }, model: "test" } as never)
                .mockImplementationOnce((p) => new Promise((_, reject) => p.signal?.addEventListener("abort", () => reject(p.signal!.reason))));
            const out = await lookup({ text: "con ngỗng trắng", mode: "text", target_language: "vi", fallback_language: "en" }, AbortSignal.timeout(100));
            expect(out).toMatchObject({ kind: "same_language", target_language: "vi" });
            // BE ngắt kết nối (không phải hết hạn) → không trả gì nữa.
            const gone = new AbortController();
            llm.mockResolvedValueOnce({ content: JSON.stringify({ source_language: "vi", kind: "same_language", word: null, translation: null }), usage: { promptTokens: 3, completionTokens: 1 }, model: "test" } as never)
                .mockImplementationOnce((p) => new Promise((_, reject) => p.signal?.addEventListener("abort", () => reject(p.signal!.reason))));
            setTimeout(() => gone.abort(), 50);
            await expect(lookup({ text: "con ngỗng đen", mode: "text", target_language: "vi", fallback_language: "en" }, gone.signal)).rejects.toBeDefined();
        } finally {
            llm.mockRestore();
        }
    });

    it("model sai khuôn 2 lần → 422 LOOKUP_INVALID; đầu vào sai → 400; thiếu khoá → 401", async () => {
        const { post } = await setup();
        const bad = await post({ text: "[lookup-bad] cat", mode: "word", target_language: "vi" });
        expect([bad.statusCode, bad.json().error.code]).toEqual([422, "LOOKUP_INVALID"]);
        for (const body of [
            { text: "123 !!! 😀", mode: "text", target_language: "vi" },
            { text: "x".repeat(2001), mode: "text", target_language: "vi" },
            { text: "cat", mode: "word", target_language: "de" },
            { text: "cat", mode: "sentence", target_language: "vi" },
            { text: "cat", mode: "word", target_language: "vi", context: "y".repeat(1001) },
        ]) expect((await post(body)).statusCode).toBe(400);
        expect((await post({ text: "cat", mode: "word", target_language: "vi" }, {})).statusCode).toBe(401);
    });
});

describe("readLookup — kiểm output model", () => {
    const input = (o: Partial<LookupRequestT> = {}): LookupRequestT => ({ text: "cat", mode: "word", target_language: "vi", ...o });
    const read = (raw: unknown, o: Partial<LookupRequestT> = {}) => {
        const i = input(o);
        return readLookup(raw, i, i.text, maskItem(i.text));
    };
    const word = { headword: "cat", phonetic: "/kæt/", phonetic_system: "ipa", senses: [{ part_of_speech: "noun", meanings: ["con mèo"] }], examples: [] };

    it("phiên âm thiếu/lạ hệ ghi thì bỏ, từ loại lạ thành null, ví dụ hỏng bị bỏ, tối đa 4 nhóm × 4 nghĩa", () => {
        const out = read({ source_language: "en", kind: "word", word: {
            ...word, phonetic_system: "made-up",
            senses: [{ part_of_speech: "Noun", meanings: ["a", "b", "c", "d", "e"] }, { part_of_speech: "thing", meanings: ["f"] }, ...Array(4).fill({ part_of_speech: null, meanings: ["g"] })],
            examples: [{ text: "A cat.", translation: "Một con mèo." }, { text: "x" }, { text: "B", translation: "C" }, { text: "D", translation: "E" }],
        }, translation: null });
        expect(out.word?.phonetic).toBeNull();
        expect(out.word?.phonetic_system).toBeNull();
        expect(out.word?.senses.length).toBe(4);
        expect(out.word?.senses[0]).toEqual({ part_of_speech: "noun", meanings: ["a", "b", "c", "d"] });
        expect(out.word?.senses[1]?.part_of_speech).toBeNull();
        expect(out.word?.examples).toEqual([{ text: "A cat.", translation: "Một con mèo." }, { text: "B", translation: "C" }]);
    });

    it("ngôn ngữ nguồn trùng đích luôn là same_language; und trả nguyên chữ; same_language sai thì làm lại", () => {
        expect(read({ source_language: "vi", kind: "word", word, translation: null }).kind).toBe("same_language");
        expect(read({ source_language: "und", kind: "text", word: null, translation: "bịa" }, { text: "asdfgh" })).toMatchObject({ kind: "text", translation: "asdfgh" });
        expect(() => read({ source_language: "en", kind: "same_language" })).toThrow(/not the target/);
        expect(() => read({ source_language: "English", kind: "text", translation: "x" })).toThrow(/ISO 639-1/);
    });

    it("mode text mà model trả word → làm lại; bản dịch có thẻ HTML hay dồn đoạn → làm lại", () => {
        expect(() => read({ source_language: "en", kind: "word", word }, { mode: "text" })).toThrow(/mode is "text"/);
        expect(() => read({ source_language: "en", kind: "text", translation: "<b>con mèo</b>" }, { mode: "text" })).toThrow(/HTML/);
        const two = "First paragraph.\n\nSecond paragraph.";
        expect(() => read({ source_language: "en", kind: "text", translation: "Đoạn một. Đoạn hai." }, { mode: "text", text: two })).toThrow(/paragraphs/);
        expect(read({ source_language: "en", kind: "text", translation: "Đoạn một.\n\nĐoạn hai." }, { mode: "text", text: two }).translation).toBe("Đoạn một.\n\nĐoạn hai.");
        expect(() => read({ source_language: "en", kind: "word", word: { ...word, senses: [] } })).toThrow(/senses/);
    });
});

describe("lookup — sửa sau review 22/12", () => {
    it("ngữ cảnh dài được cắt còn 500 quanh từ; > 1000 → 400", async () => {
        const { contextAround } = await import("../src/evaluation/lookup.js");
        const long = "a ".repeat(300) + "river bank here " + "b ".repeat(300);
        const cut = contextAround(long, "bank");
        expect(cut.length).toBe(500);
        expect(cut).toContain("river bank here");
        expect(contextAround("short one", "x")).toBe("short one");
    });

    it("hệ phiên âm viết hoa vẫn nhận, mã vùng zh-CN thành zh, nhóm nghĩa rỗng bị bỏ, đoạn cách 1 dòng vẫn đúng, headword là email thì giữ chữ gốc", () => {
        const i = (o: Partial<LookupRequestT>): LookupRequestT => ({ text: "cat", mode: "word", target_language: "vi", ...o });
        const run = (raw: unknown, o: Partial<LookupRequestT> = {}) => { const x = i(o); return readLookup(raw, x, x.text, maskItem(x.text)); };
        const out = run({ source_language: "zh-CN", kind: "word", word: { headword: "猫", phonetic: "māo", phonetic_system: "PINYIN", senses: [{ part_of_speech: "noun", meanings: [] }, { part_of_speech: "noun", meanings: ["con mèo"] }], examples: [] } });
        expect(out.source_language).toBe("zh");
        expect(out.word?.phonetic_system).toBe("pinyin");
        expect(out.word?.senses).toEqual([{ part_of_speech: "noun", meanings: ["con mèo"] }]);
        const two = "One.\n\nTwo.";
        expect(run({ source_language: "en", kind: "text", translation: "Một.\nHai." }, { mode: "text", text: two }).translation).toBe("Một.\nHai.");
        const email = run({ source_language: "en", kind: "word", word: { headword: "[email]", senses: [{ part_of_speech: "noun", meanings: ["địa chỉ thư"] }] } }, { text: "an@example.com" });
        expect(email.word?.headword).toBe("an@example.com");
    });
});

describe("wholeWord — nới chữ bôi hụt", () => {
    it.each([
        ["beauti", "The garden is beautiful in spring.", "beautiful"],
        ["eauti", "The garden is Beautiful.", "Beautiful"],
        ["ngoa", "Em bé rất ngoan.", "ngoan"],
        ["cat", "The category has a cat.", "cat"], // có đúng chữ đó → giữ
        ["at", "A cat sat on a mat.", "at"], // nhiều chữ chứa → không đoán
        ["beauti", null, "beauti"],
        ["xyz", "The garden is beautiful.", "xyz"],
        ["美", "美しい花", "美"], // chữ không cách dấu cách → không nới
        ["a", "apple", "a"], // 1 chữ cái → không nới
        ["nguy", "Liên hệ cô an.nguyen@gmail.com nhé.", "nguy"], // email che trước khi dò: không lộ mảnh email
        ["exam", "Write to an@example.com today.", "exam"],
        ["école", "Je vais à l'école.", "école"], // chọn đúng chữ cạnh dấu nháy → giữ
        ["John", "This is John’s dog.", "John"],
        ["ngoa", "Em be\u0301 ra\u0302\u0301t ngoan.", "ngoan"], // ngữ cảnh NFD
    ])("%s trong %s → %s", (text, context, want) => {
        expect(wholeWord(text, context)).toBe(want);
    });
});

describe("blockLabelLookup — tên khối Scratch vi ↔ en", () => {
    it.each([
        ["when green flag clicked", "vi", "Khi bấm vào cờ xanh"],
        ["\u201cKhi bấm vào cờ xanh\u201d", "en", "When green flag clicked"], // ngoặc kéo dính theo
        ["Move 10 steps.", "vi", "Di chuyển 10 bước"], // dấu chấm cuối
        ["di chuyển 10 bước", "en", "Move 10 steps"],
        ["Turn right 15 degrees", "vi", "Xoay phải 15 độ"],
        ["Repeat 10 times", "vi", "Lặp lại 10 lần"],
        ["Nếu … thì", "en", "If … then"],
        ["Say Hello! for 2 seconds", "vi", null], // ô có chữ → để model dịch kèm glossary
        ["When space key pressed", "vi", null],
        ["show", "vi", null], // tên 1 từ trùng từ thường
        ["when green flag clicked", "ja", null], // chỉ có tên vi/en
        ["Click the green flag to start.", "vi", null], // câu thường, không phải đúng một tên khối
        ["go home", "vi", null], // tên khối ScratchJr là cụm thường ngày → không trả thẳng
        ["gửi thư", "en", null],
        ["Turn left", "vi", null],
        ["\u201cwhen green flag clicked\u201d.", "vi", "Khi bấm vào cờ xanh"], // dấu chấm sau ngoặc
        ["Touching mouse-pointer?", "vi", null], // ô có chữ
        ["Đang chạm vào …?", "en", "Touching …?"], // không chèn dấu cách trước "?"
        ["Move , steps", "vi", null], // ô không có số
    ])("%s → %s: %s", (text, target, want) => {
        expect(blockLabelLookup(text, target)?.translation ?? null).toBe(want);
    });
});

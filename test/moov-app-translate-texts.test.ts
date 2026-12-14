import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerMoovAppRoutes } from "../src/http/moov-app.js";
import { checkTranslations } from "../src/evaluation/translate-texts.js";
import { TRANSLATION_INVALID } from "../src/evaluation/translate.js";

/** POST /api/moov-app/texts/translate — dịch chữ rời của khóa (tên khóa, mô tả, tên chương, tên bài học), miễn phí, có cache theo từng ô. LLM mock ("[Vietnamese] <chữ>"). */
describe("POST /api/moov-app/texts/translate", () => {
    const url = "/api/moov-app/texts/translate";
    const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
    const setup = async () => {
        const app = Fastify();
        registerMoovAppRoutes(app);
        const gateway = await import("../src/llm/gateway.js");
        const llm = vi.spyOn(gateway, "streamChat");
        const post = (payload: object, h: Record<string, string> = headers) => app.inject({ method: "POST", url, headers: h, payload });
        return { app, llm, post };
    };

    it("nhận ja/ko/zh làm ngôn ngữ đích và để model tự nhận ra ngôn ngữ nguồn (khối dịch của Sân khấu Khối)", async () => {
        const { llm, post } = await setup();
        for (const [lang, name] of [["ja", "Japanese"], ["ko", "Korean"], ["zh", "Simplified Chinese"]]) {
            llm.mockClear();
            const res = await post({ target_language: lang, texts: [{ key: "t", text: `con mèo ${lang}`, max: 300 }] });
            expect(res.statusCode).toBe(200);
            expect(res.json().translations).toEqual([{ key: "t", text: `[${name}] con mèo ${lang}` }]);
            const user = String(llm.mock.calls.at(-1)?.[0].messages.at(-1)?.content);
            expect(user).toContain(`"target_language":"${name}"`);
            expect(user).toMatch(/"source_language":"[^"]*detect it from each text\)"/);
        }
    });

    it("chữ vô nghĩa vào skipped (200, không 422), ô khác vẫn dịch; lần sau lấy từ cache", async () => {
        const { llm, post } = await setup();
        llm.mockClear();
        const one = await post({ target_language: "vi", texts: [{ key: "t", text: "[gibberish] asdfgh" }] });
        expect([one.statusCode, one.json().translations, one.json().skipped]).toEqual([200, [], ["t"]]);
        const mixed = await post({ target_language: "vi", texts: [{ key: "a", text: "hello" }, { key: "t", text: "[gibberish] asdfgh" }] });
        expect([mixed.json().translations, mixed.json().skipped]).toEqual([[{ key: "a", text: "[Vietnamese] hello" }], ["t"]]);
        expect(llm.mock.calls.length).toBe(2);
    });

    it("review 12/12: chữ vô nghĩa trong ô có max nhỏ hơn độ dài dấu \"không dịch được\" vẫn vào skipped, không 422", async () => {
        const { llm, post } = await setup();
        llm.mockClear();
        const small = await post({ target_language: "ja", texts: [{ key: "x", text: "[gibberish] qwzx", max: 10 }] });
        expect([small.statusCode, small.json().translations, small.json().skipped]).toEqual([200, [], ["x"]]);
        expect(llm.mock.calls.length).toBe(1);
        const again = await post({ target_language: "ja", texts: [{ key: "x", text: "[gibberish] qwzx", max: 10 }] });
        expect([again.statusCode, again.json().skipped, llm.mock.calls.length]).toEqual([200, ["x"], 1]);
        // Dấu viết lệch hoa/thường, thêm dấu chấm vẫn là "không dịch được", không hiện cho em như bản dịch.
        const odd = await post({ target_language: "ko", texts: [{ key: "y", text: "[gibberish-odd] zzqx" }] });
        expect([odd.statusCode, odd.json().translations, odd.json().skipped]).toEqual([200, [], ["y"]]);
    });

    it("trả bản dịch đủ key, đúng thứ tự; ô đã dịch lấy từ cache, chữ giống nhau chỉ dịch một lần", async () => {
        const { app, llm, post } = await setup();
        llm.mockClear();
        const texts = [
            { key: "course", text: "Tiếng Anh cho bé", max: 200 },
            { key: "desc", text: "Khóa học mở đầu cho bé 6 tuổi.", max: 2000 },
            { key: "m1", text: "Chương 1" },
            { key: "l1", text: "Bài 1" },
            { key: "l2", text: "Bài 1" },
        ];
        const res = await post({ target_language: "en", texts });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.translations.map((t: { key: string }) => t.key)).toEqual(["course", "desc", "m1", "l1", "l2"]);
        expect(body.translations[0].text).toBe("[English] Tiếng Anh cho bé");
        expect(body.translations[3].text).toBe(body.translations[4].text);
        expect(body).toMatchObject({ cached: false, meta: { model: "mock" } });
        // 4 chữ khác nhau trong MỘT lượt gọi model.
        expect(llm.mock.calls.length).toBe(1);

        llm.mockClear();
        const again = await post({ target_language: "en", texts: [{ key: "x", text: "Chương 1" }, { key: "y", text: "Bài 1" }] });
        expect(again.json()).toMatchObject({ cached: true, meta: { prompt_tokens: 0, completion_tokens: 0 }, translations: [{ key: "x", text: "[English] Chương 1" }, { key: "y", text: "[English] Bài 1" }] });
        expect(llm.mock.calls.length).toBe(0);
        // Khác ngôn ngữ đích → không dùng chung cache.
        expect((await post({ target_language: "vi", texts: [{ key: "x", text: "Chương 1" }] })).json().cached).toBe(false);
        await app.close();
    });

    it("chia nhiều lượt gọi model khi có nhiều ô (40 ô một lượt)", async () => {
        const { app, llm, post } = await setup();
        llm.mockClear();
        const texts = Array.from({ length: 95 }, (_, i) => ({ key: `k${i}`, text: `Tiêu đề số ${i} của chương riêng biệt` }));
        const res = await post({ target_language: "en", texts });
        expect(res.statusCode).toBe(200);
        expect(res.json().translations).toHaveLength(95);
        expect(res.json().translations[94]).toEqual({ key: "k94", text: "[English] Tiêu đề số 94 của chương riêng biệt" });
        expect(llm.mock.calls.length).toBe(3);
        await app.close();
    });

    it("401, 400 theo hợp đồng, 422 khi AI trả hỏng 2 lần hoặc vượt trần độ dài", async () => {
        const { app, post } = await setup();
        const one = [{ key: "a", text: "Bài 1" }];
        expect((await post({ target_language: "vi", texts: one }, {})).statusCode).toBe(401);
        for (const bad of [
            { target_language: "fr", texts: one },
            { target_language: "vi" },
            { target_language: "vi", texts: [] },
            { target_language: "vi", texts: [{ key: "", text: "x" }] },
            { target_language: "vi", texts: [{ key: "a", text: "" }] },
            { target_language: "vi", texts: [{ key: "a", text: "x".repeat(2_001) }] },
            { target_language: "vi", texts: [{ key: "a", text: "x", max: 0 }] },
            { target_language: "vi", texts: one, root_id: 1 },
            { target_language: "vi", texts: Array.from({ length: 201 }, (_, i) => ({ key: `k${i}`, text: "x" })) },
            { target_language: "vi", texts: [{ key: "a", text: "x" }, { key: "a", text: "y" }] },
            { target_language: "vi", texts: [{ key: "a", text: "   " }] },
        ]) {
            const r = await post(bad);
            expect([r.statusCode, r.json().error.code]).toEqual([400, "INVALID_REQUEST"]);
        }
        // Tổng chữ vượt trần của một lượt.
        const big = Array.from({ length: 16 }, (_, i) => ({ key: `b${i}`, text: `${i}`.repeat(1_999) }));
        expect((await post({ target_language: "vi", texts: big })).statusCode).toBe(400);

        const failed = await post({ target_language: "vi", texts: [{ key: "a", text: "[invalid] Bài" }] });
        expect(failed.statusCode).toBe(422);
        expect(failed.json()).toEqual({ error: TRANSLATION_INVALID });
        // Mock luôn thêm "[Vietnamese] " nên bản dịch dài hơn trần của ô: bị từ chối (và không vào cache).
        const long = await post({ target_language: "vi", texts: [{ key: "a", text: "Hi", max: 5 }] });
        expect(long.statusCode).toBe(422);
        await app.close();
    });

    it("tên có SĐT hay email: model chỉ thấy bản che, bản dịch được khôi phục số thật (không lưu [phone] vào tên bài)", async () => {
        const { app, llm, post } = await setup();
        llm.mockClear();
        const res = await post({ target_language: "en", texts: [{ key: "l1", text: "Hotline 0912345678" }, { key: "l2", text: "Gửi bài tới a.b@example.com" }] });
        expect(res.statusCode).toBe(200);
        expect(res.json().translations).toEqual([
            { key: "l1", text: "[English] Hotline 0912345678" },
            { key: "l2", text: "[English] Gửi bài tới a.b@example.com" },
        ]);
        // Số thật không bao giờ tới model.
        const sent = JSON.stringify(llm.mock.calls.map((c) => c[0]));
        expect(sent).not.toContain("0912345678");
        expect(sent).not.toContain("a.b@example.com");
        expect(sent).toContain("[phone]");
        await app.close();
    });

    it("một ô hỏng không làm hỏng cả lô: ô dịch được vẫn trả, ô hỏng nằm trong skipped", async () => {
        const { app, post } = await setup();
        // Mock luôn thêm "[English] " nên ô có trần 5 không bao giờ vừa; ô kia vẫn dịch được.
        const res = await post({ target_language: "en", texts: [{ key: "short", text: "Hi", max: 5 }, { key: "ok", text: "Bài học riêng 77" }] });
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ translations: [{ key: "ok", text: "[English] Bài học riêng 77" }], skipped: ["short"] });
        // Ô hỏng không vào cache: hỏi lại vẫn skipped, ô tốt lấy từ cache.
        const again = await post({ target_language: "en", texts: [{ key: "short", text: "Hi", max: 5 }, { key: "ok", text: "Bài học riêng 77" }] });
        expect(again.json()).toMatchObject({ translations: [{ key: "ok" }], skipped: ["short"] });
        await app.close();
    });

    it("kiểm bản dịch: đủ số, không rỗng, trong trần, giữ [phone] và [email]", () => {
        const sources = [{ text: "Bài 1", max: 200 }, { text: "Gọi [phone]", max: 200 }];
        expect(checkTranslations(sources, ["Lesson 1", " Call [phone] "])).toEqual(["Lesson 1", "Call [phone]"]);
        expect(() => checkTranslations(sources, ["Lesson 1"])).toThrow(/exactly 2 strings/);
        expect(() => checkTranslations(sources, ["Lesson 1", ""])).toThrow(/non-empty/);
        expect(() => checkTranslations(sources, ["Lesson 1", "Call"])).toThrow(/\[phone\]/);
        expect(() => checkTranslations([{ text: "a", max: 3 }], ["abcd"])).toThrow(/exceeds 3/);
    });
});

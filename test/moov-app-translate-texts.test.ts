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

    it("kiểm bản dịch: đủ số, không rỗng, trong trần, giữ [phone] và [email]", () => {
        const sources = [{ text: "Bài 1", max: 200 }, { text: "Gọi [phone]", max: 200 }];
        expect(checkTranslations(sources, ["Lesson 1", " Call [phone] "])).toEqual(["Lesson 1", "Call [phone]"]);
        expect(() => checkTranslations(sources, ["Lesson 1"])).toThrow(/exactly 2 strings/);
        expect(() => checkTranslations(sources, ["Lesson 1", ""])).toThrow(/non-empty/);
        expect(() => checkTranslations(sources, ["Lesson 1", "Call"])).toThrow(/\[phone\]/);
        expect(() => checkTranslations([{ text: "a", max: 3 }], ["abcd"])).toThrow(/exceeds 3/);
    });
});

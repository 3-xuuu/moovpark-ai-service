import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerContentTranslateRoutes } from "../src/http/content-translate.js";
import { CHUNK_MAX, contentProblem, splitContent } from "../src/evaluation/content-translate.js";
import { TRANSLATION_INVALID } from "../src/evaluation/translate.js";

/**
 * POST /api/content/translate — dịch nội dung moovOS (chữ thường / HTML) giữa 8 ngôn ngữ, miễn phí, cache theo mảnh, lỗi theo từng ô.
 * LLM mock ("[French] <chữ>"). Cache RAM sống suốt file nên mỗi test dùng chữ riêng.
 */
describe("POST /api/content/translate", () => {
    const url = "/api/content/translate";
    const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
    const setup = async () => {
        const app = Fastify();
        registerContentTranslateRoutes(app);
        const gateway = await import("../src/llm/gateway.js");
        const llm = vi.spyOn(gateway, "streamChat");
        const post = (payload: object, h: Record<string, string> = headers) => app.inject({ method: "POST", url, headers: h, payload });
        return { app, llm, post };
    };
    const req = (texts: object[], extra: object = {}) => ({ source_language: "vi", target_language: "fr", texts, ...extra });

    it("trả bản dịch đủ key đúng thứ tự, dùng purpose content-translate; chạy lại lấy từ cache; khác ngôn ngữ đích không dùng chung cache", async () => {
        const { app, llm, post } = await setup();
        llm.mockClear();
        const texts = [
            { key: "event:1:title", text: "Ngày hội đọc sách A1" },
            { key: "event:1:description", text: "Mời các bé tham gia ngày hội A1.", format: "text" },
            { key: "faq:2:question", text: "Ngày hội A1 có mất phí không?" },
        ];
        const res = await post(req(texts));
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.translations).toEqual([
            { key: "event:1:title", text: "[French] Ngày hội đọc sách A1" },
            { key: "event:1:description", text: "[French] Mời các bé tham gia ngày hội A1." },
            { key: "faq:2:question", text: "[French] Ngày hội A1 có mất phí không?" },
        ]);
        expect(body).toMatchObject({ skipped: [], cached: false, meta: { model: "mock" } });
        // 3 ô cùng format trong MỘT lượt gọi model, đúng purpose (quyết định model MoovPark, không phải Moov App).
        expect(llm.mock.calls.length).toBe(1);
        expect(llm.mock.calls[0]?.[0]).toMatchObject({ purpose: "content-translate" });
        const sent = JSON.stringify(llm.mock.calls[0]?.[0].messages);
        expect(sent).toContain('\\"source_language\\":\\"Vietnamese\\"');
        expect(sent).toContain('\\"target_language\\":\\"French\\"');

        llm.mockClear();
        const again = await post(req([{ key: "x", text: "Ngày hội đọc sách A1" }]));
        expect(again.json()).toMatchObject({ cached: true, meta: { prompt_tokens: 0, completion_tokens: 0 }, translations: [{ key: "x", text: "[French] Ngày hội đọc sách A1" }] });
        expect(llm.mock.calls.length).toBe(0);
        // Khác ngôn ngữ đích → dịch lại.
        const other = await post(req([{ key: "x", text: "Ngày hội đọc sách A1" }], { target_language: "th" }));
        expect(other.json().cached).toBe(false);
        expect(other.json().translations[0].text).toBe("[Thai] Ngày hội đọc sách A1");
        await app.close();
    });

    it("hỗ trợ cả 8 ngôn ngữ làm đích, tên đầy đủ gửi model (zh = giản thể)", async () => {
        const { app, post } = await setup();
        const names = { en: "English", vi: "Vietnamese", zh: "Simplified Chinese", th: "Thai", id: "Indonesian", ms: "Malay", fr: "French", es: "Spanish" };
        for (const [code, name] of Object.entries(names)) {
            const res = await post({ source_language: code === "en" ? "vi" : "en", target_language: code, texts: [{ key: "k", text: `Tám ngôn ngữ ${code}` }] });
            expect(res.statusCode).toBe(200);
            expect(res.json().translations[0].text).toBe(`[${name}] Tám ngôn ngữ ${code}`);
        }
        await app.close();
    });

    it("HTML: gửi format cho model, giữ thẻ; chữ giống nhau ở 2 key chỉ dịch một lần", async () => {
        const { app, llm, post } = await setup();
        llm.mockClear();
        const html = '<h2>Giới thiệu</h2><p>Xin chào <a href="https://moovpark.com">MoovPark</a></p><ul><li>Một</li></ul>';
        const res = await post(req([{ key: "blog:1:content", text: html, format: "html" }, { key: "blog:2:content", text: html, format: "html" }]));
        expect(res.statusCode).toBe(200);
        const [a, b] = res.json().translations;
        expect(a.text).toBe(`[French] ${html}`);
        expect(b.text).toBe(a.text);
        expect(llm.mock.calls.length).toBe(1);
        expect(JSON.stringify(llm.mock.calls[0]?.[0].messages)).toContain('\\"format\\":\\"html\\"');
        // Cùng chữ nhưng format khác: không dùng chung cache.
        llm.mockClear();
        await post(req([{ key: "k", text: html, format: "text" }]));
        expect(llm.mock.calls.length).toBe(1);
        await app.close();
    });

    it("ô dài bị cắt theo khối, dịch từng mảnh rồi nối lại đúng thứ tự (HTML và chữ thường)", async () => {
        const { app, llm, post } = await setup();
        llm.mockClear();
        const paragraphs = Array.from({ length: 9 }, (_, i) => `Đoạn ${i} ${"nội dung dài ".repeat(40)}`.trim());
        const html = paragraphs.map((p) => `<p>${p}</p>`).join("\n");
        expect(html.length).toBeGreaterThan(CHUNK_MAX);
        const res = await post(req([{ key: "blog:9:content", text: html, format: "html" }]));
        expect(res.statusCode).toBe(200);
        const out: string = res.json().translations[0].text;
        // Mỗi mảnh nhận 1 tiền tố của mock; mọi đoạn có mặt, đúng thứ tự, không đoạn nào bị cắt giữa thẻ.
        expect(out.match(/\[French\]/g)?.length).toBeGreaterThan(1);
        const at = paragraphs.map((p) => out.indexOf(`<p>${p}</p>`));
        expect(at.every((n) => n >= 0)).toBe(true);
        expect([...at].sort((x, y) => x - y)).toEqual(at);

        const text = paragraphs.join("\n\n");
        const plain = await post(req([{ key: "faq:9:answer", text }]));
        expect(plain.statusCode).toBe(200);
        const plainOut: string = plain.json().translations[0].text;
        expect(paragraphs.every((p) => plainOut.includes(p))).toBe(true);
        expect(plainOut.match(/\[French\]/g)?.length).toBeGreaterThan(1);
        await app.close();
    });

    it("chia lượt theo 20 ô: 50 ô riêng biệt = 3 lượt gọi model", async () => {
        const { app, llm, post } = await setup();
        llm.mockClear();
        const texts = Array.from({ length: 50 }, (_, i) => ({ key: `k${i}`, text: `Tiêu đề lượt riêng ${i}` }));
        const res = await post(req(texts));
        expect(res.statusCode).toBe(200);
        expect(res.json().translations).toHaveLength(50);
        expect(res.json().translations[49]).toEqual({ key: "k49", text: "[French] Tiêu đề lượt riêng 49" });
        expect(llm.mock.calls.length).toBe(3);
        await app.close();
    });

    it("401, 400 theo hợp đồng, 422 khi AI trả hỏng hết", async () => {
        const { app, post } = await setup();
        const one = [{ key: "a", text: "Bài 1" }];
        expect((await post(req(one), {})).statusCode).toBe(401);
        for (const bad of [
            req(one, { target_language: "de" }),
            req(one, { source_language: "xx" }),
            req(one, { target_language: "vi" }), // nguồn = đích
            { source_language: "vi", target_language: "fr" },
            req([]),
            req([{ key: "", text: "x" }]),
            req([{ key: "a", text: "" }]),
            req([{ key: "a", text: "   " }]),
            req([{ key: "a", text: "x".repeat(20_001) }]),
            req([{ key: "a".repeat(129), text: "x" }]),
            req([{ key: "a", text: "x", format: "markdown" }]),
            req([{ key: "a", text: "x", max: 5 }]),
            req(one, { root_id: 1 }),
            req(Array.from({ length: 101 }, (_, i) => ({ key: `k${i}`, text: "x" }))),
            req([{ key: "a", text: "x" }, { key: "a", text: "y" }]),
        ]) {
            const r = await post(bad);
            expect([r.statusCode, r.json().error.code]).toEqual([400, "INVALID_REQUEST"]);
        }
        // Tổng chữ vượt trần của một lượt (4 ô × 16.000).
        const big = Array.from({ length: 4 }, (_, i) => ({ key: `b${i}`, text: `${i}`.repeat(16_000) }));
        expect((await post(req(big))).statusCode).toBe(400);

        const failed = await post(req([{ key: "a", text: "[invalid] Bài" }]));
        expect(failed.statusCode).toBe(422);
        expect(failed.json()).toEqual({ error: TRANSLATION_INVALID });
        await app.close();
    });

    it("tên có SĐT hay email: model chỉ thấy bản che, bản dịch được khôi phục số thật", async () => {
        const { app, llm, post } = await setup();
        llm.mockClear();
        const res = await post(req([{ key: "p:1", text: "Hotline 0912345678 hoặc a.b@example.com" }]));
        expect(res.statusCode).toBe(200);
        expect(res.json().translations[0].text).toBe("[French] Hotline 0912345678 hoặc a.b@example.com");
        const sent = JSON.stringify(llm.mock.calls.map((c) => c[0]));
        expect(sent).not.toContain("0912345678");
        expect(sent).not.toContain("a.b@example.com");
        await app.close();
    });

    it("một ô hỏng không làm hỏng ô khác: ô hỏng vào skipped, ô tốt vẫn trả", async () => {
        const { app, post } = await setup();
        // Mock trả "not json" cho cả lượt có "[invalid]"; text và html là hai lượt riêng nên chỉ ô html hỏng.
        const res = await post(req([{ key: "ok", text: "Bài học tốt số 77" }, { key: "bad", text: "<p>[invalid]</p>", format: "html" }]));
        expect(res.statusCode).toBe(200);
        expect(res.json()).toMatchObject({ translations: [{ key: "ok", text: "[French] Bài học tốt số 77" }], skipped: ["bad"] });
        await app.close();
    });
});

describe("splitContent", () => {
    it("ô ngắn giữ nguyên một mảnh", () => {
        expect(splitContent("Xin chào", "text")).toEqual(["Xin chào"]);
        expect(splitContent("<p>Xin chào</p>", "html")).toEqual(["<p>Xin chào</p>"]);
    });

    it("HTML cắt sau thẻ đóng khối, mỗi mảnh đủ ngắn và không cắt giữa thẻ", () => {
        const html = Array.from({ length: 12 }, (_, i) => `<p>Đoạn ${i} <b>đậm</b> ${"chữ ".repeat(80)}</p>`).join("");
        const parts = splitContent(html, "html");
        expect(parts.length).toBeGreaterThan(1);
        for (const p of parts) {
            expect(p.length).toBeLessThanOrEqual(CHUNK_MAX);
            expect(p.startsWith("<p>")).toBe(true);
            expect(p.endsWith("</p>")).toBe(true);
        }
        expect(parts.join("")).toBe(html);
    });

    it("chữ thường cắt theo đoạn; đoạn khổng lồ cắt tiếp theo câu", () => {
        const paras = Array.from({ length: 6 }, (_, i) => `Đoạn ${i}. ${"Câu dài. ".repeat(100)}`.trim());
        const parts = splitContent(paras.join("\n\n"), "text");
        expect(parts.length).toBeGreaterThan(1);
        expect(parts.every((p) => p.length <= CHUNK_MAX)).toBe(true);

        const giant = "Một câu khá dài. ".repeat(600).trim();
        const sentences = splitContent(giant, "text");
        expect(sentences.length).toBeGreaterThan(1);
        expect(sentences.every((p) => p.length <= CHUNK_MAX)).toBe(true);
        expect(sentences.join(" ")).toBe(giant);
    });

    it("một khối HTML đơn lẻ quá dài không bị cắt giữa thẻ", () => {
        const one = `<p>${"chữ ".repeat(1500)}</p>`;
        expect(splitContent(one, "html")).toEqual([one]);
    });
});

describe("contentProblem", () => {
    it("bắt placeholder bị đổi/mất và thẻ HTML bị thêm/bớt, cho qua bản đúng", () => {
        const text = contentProblem("text");
        expect(text("Chào {name}", "Bonjour {name}")).toBeNull();
        expect(text("Chào {name}", "Bonjour {nom}")).toMatch(/placeholder/);
        expect(text("Chào {name}, {n}", "Bonjour {n}")).toMatch(/placeholder/);

        const html = contentProblem("html");
        const src = '<p>Chào <a href="/x">bạn</a></p>';
        expect(html(src, '<p>Bonjour <a href="/x">toi</a></p>')).toBeNull();
        expect(html(src, "<p>Bonjour toi</p>")).toMatch(/tag/);
        expect(html(src, '<p>Bonjour <a href="/x">toi</a><br></p>')).toMatch(/tag/);
        // Chữ thường không kiểm thẻ.
        expect(text("a < b", "a < b")).toBeNull();
    });
});

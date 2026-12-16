import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerMoovAppRoutes } from "../src/http/moov-app.js";
import { config } from "../src/config.js";

/** POST /api/moov-app/tts — đọc to (BE 12/12 mục 8.1). LLM_MODE=mock: máy đọc trả một khung MP3 im lặng. */
describe("POST /api/moov-app/tts", () => {
    const url = "/api/moov-app/tts";
    const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "" };
    const setup = async () => {
        const app = Fastify();
        registerMoovAppRoutes(app);
        const tts = await import("../src/llm/tts.js");
        const speak = vi.spyOn(tts, "speak");
        const post = (payload: object, h: Record<string, string> = headers) => app.inject({ method: "POST", url, headers: h, payload });
        return { app, speak, post };
    };

    it("trả byte mp3, giọng mặc định theo ngôn ngữ, tốc độ mặc định 0.9; câu đã đọc lấy từ cache", async () => {
        const { app, speak, post } = await setup();
        speak.mockClear();
        const res = await post({ text: "Chào em, hôm nay mình học về con mèo.", language: "vi", speed: 0.9 });
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toBe("audio/mpeg");
        expect(res.headers["x-tts-cached"]).toBe("false");
        expect([res.rawPayload[0], res.rawPayload[1]! & 0xe0]).toEqual([0xff, 0xe0]);
        expect(speak.mock.calls.at(-1)?.[0]).toEqual({ text: "Chào em, hôm nay mình học về con mèo.", language: "vi", voice: "Despina", rate: 0.9 });
        const again = await post({ text: "  Chào em,   hôm nay mình học về con mèo. ", language: "vi-VN", speed: 0.9 });
        expect([again.statusCode, again.headers["x-tts-cached"]]).toEqual([200, "true"]);
        expect(speak).toHaveBeenCalledTimes(1);
        await post({ text: "Hello, cat!", language: "en" });
        expect(speak.mock.calls.at(-1)?.[0]).toEqual({ text: "Hello, cat!", language: "en", voice: "Aoede", rate: 0.9 });
        await post({ text: "こんにちは", language: "ja" });
        expect(speak.mock.calls.at(-1)?.[0]).toMatchObject({ language: "ja", voice: "Kore" });
        // Tên giọng không phân biệt hoa thường.
        await post({ text: "Hello, cat!", language: "en", voice: " puck ", speed: 1.2 });
        expect(speak.mock.calls.at(-1)?.[0]).toMatchObject({ voice: "Puck", rate: 1.2 });
        await app.close();
    });

    it("401, 400 đúng mã theo hợp đồng, 422 khi máy đọc từ chối", async () => {
        const { app, speak, post } = await setup();
        speak.mockClear();
        expect((await post({ text: "xin chào", language: "vi" }, {})).statusCode).toBe(401);
        for (const [bad, code] of [
            [{ text: "", language: "vi" }, "INVALID_REQUEST"],
            [{ text: "   ", language: "vi" }, "INVALID_REQUEST"],
            [{ text: "a".repeat(1001), language: "vi" }, "INVALID_REQUEST"],
            [{ text: "xin chào" }, "INVALID_REQUEST"],
            [{ text: "xin chào", language: "vi", speed: 1.6 }, "INVALID_REQUEST"],
            [{ text: "xin chào", language: "vi", speed: 0.4 }, "INVALID_REQUEST"],
            [{ text: "xin chào", language: "vi", ssml: true }, "INVALID_REQUEST"],
            [{ text: "bonjour", language: "fr" }, "LANGUAGE_NOT_SUPPORTED"],
            [{ text: "xin chào", language: "vie" }, "LANGUAGE_NOT_SUPPORTED"],
            [{ text: "xin chào", language: "vi", voice: "giọng lạ" }, "VOICE_NOT_FOUND"],
        ] as const) {
            const r = await post(bad);
            expect([r.statusCode, r.json().error.code]).toEqual([400, code]);
        }
        expect(speak).not.toHaveBeenCalled();
        // voice null hoặc rỗng = giọng mặc định.
        expect((await post({ text: "xin chào bạn nhỏ", language: "vi", voice: null, speed: null })).statusCode).toBe(200);
        expect((await post({ text: "xin chào bạn nhỏ", language: "vi", voice: "" })).statusCode).toBe(200);
        // Tên giọng Alibaba cũ (trước 16/12/2026) → giọng mặc định, không 400.
        expect((await post({ text: "xin chào bạn nhỏ nhé", language: "vi", voice: "longanhuan_v3.1" })).statusCode).toBe(200);
        expect(speak.mock.calls.at(-1)?.[0]).toMatchObject({ voice: "Despina" });
        const failed = await post({ text: "[tts-fail] chữ lạ", language: "vi" });
        expect([failed.statusCode, failed.json().error.code]).toEqual([422, "TTS_FAILED"]);
        // Mạng lỗi giữa chừng: vẫn đúng dạng lỗi hợp đồng { error: { code, message } } (review 12/12).
        const net = await post({ text: "[tts-net] xin chào", language: "vi" });
        expect([net.statusCode, net.json().error.code]).toEqual([502, "TTS_UNAVAILABLE"]);
        await app.close();
    });

    it("review 12/12: hai em cùng bấm đọc một câu chưa có cache → chỉ gọi máy đọc một lần", async () => {
        const { app, speak, post } = await setup();
        speak.mockClear().mockImplementation(async (input) => {
            await new Promise((r) => setTimeout(r, 30));
            return { audio: Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(413)]), contentType: "audio/mpeg", model: "mock", characters: input.text.length, costUsd: 0 };
        });
        const payload = { text: "Hai bạn cùng nghe câu này.", language: "vi" };
        const [a, b] = await Promise.all([post(payload), post(payload)]);
        expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
        expect(speak).toHaveBeenCalledTimes(1);
        expect((await post(payload)).headers["x-tts-cached"]).toBe("true");
        speak.mockRestore();
        await app.close();
    });
});

describe("gọi Google Chirp 3 HD", () => {
    const mp3 = Buffer.concat([Buffer.from([0xff, 0xf3, 0x44, 0xc4]), Buffer.alloc(100)]);
    const live = async (run: (speak: typeof import("../src/llm/tts.js").speak, fetchSpy: ReturnType<typeof vi.spyOn<typeof globalThis, "fetch">>) => Promise<void>, apiKey = "test-google-key") => {
        const { speak } = await import("../src/llm/tts.js");
        const before = { mode: config.llmMode, key: config.tts.apiKey };
        config.llmMode = "live";
        config.tts.apiKey = apiKey;
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        try {
            await run(speak, fetchSpy);
        } finally {
            fetchSpy.mockRestore();
            config.llmMode = before.mode;
            config.tts.apiKey = before.key;
        }
    };
    const input = { text: "Chào em.", language: "vi", voice: "Despina", rate: 0.9 };

    it("gửi đúng giọng, ngôn ngữ, tốc độ; key trong header, không trong URL; trả byte mp3", () =>
        live(async (speak, fetchSpy) => {
            fetchSpy.mockResolvedValueOnce(Response.json({ audioContent: mp3.toString("base64") }));
            const r = await speak(input);
            expect(r.audio).toEqual(mp3);
            expect([r.contentType, r.model, r.characters]).toEqual(["audio/mpeg", "chirp3-hd", 8]);
            const [url, init] = fetchSpy.mock.calls[0]!;
            expect(String(url)).toBe("https://texttospeech.googleapis.com/v1/text:synthesize");
            expect((init!.headers as Record<string, string>)["X-Goog-Api-Key"]).toBe("test-google-key");
            expect(JSON.parse(String(init!.body))).toEqual({
                input: { text: "Chào em." },
                voice: { languageCode: "vi-VN", name: "vi-VN-Chirp3-HD-Despina" },
                audioConfig: { audioEncoding: "MP3", speakingRate: 0.9 },
            });
            fetchSpy.mockResolvedValueOnce(Response.json({ audioContent: mp3.toString("base64") }));
            await speak({ text: "你好。", language: "zh", voice: "Erinome", rate: 1 });
            expect(JSON.parse(String(fetchSpy.mock.calls[1]![1]!.body)).voice).toEqual({ languageCode: "cmn-CN", name: "cmn-CN-Chirp3-HD-Erinome" });
        }));

    it("lỗi Google → đúng mã hợp đồng", () =>
        live(async (speak, fetchSpy) => {
            for (const [status, want, code] of [
                [400, 422, "TTS_FAILED"],
                [403, 502, "TTS_UNAVAILABLE"],
                [429, 503, "TTS_UNAVAILABLE"],
                [500, 502, "TTS_UNAVAILABLE"],
            ] as const) {
                fetchSpy.mockResolvedValueOnce(Response.json({ error: { code: status, status: "X", message: "m" } }, { status }));
                await expect(speak(input)).rejects.toMatchObject({ status: want, body: { error: { code } } });
            }
            // Key sai/bị xoá: Google trả 400 API_KEY_INVALID → lỗi cấu hình server, moov-app retry được, không phải 422 (review 16/12).
            fetchSpy.mockResolvedValueOnce(
                Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid. Please pass a valid API key.", details: [{ reason: "API_KEY_INVALID" }] } }, { status: 400 }),
            );
            await expect(speak(input)).rejects.toMatchObject({ status: 502, body: { error: { code: "TTS_UNAVAILABLE" } } });
            // Trả về không phải mp3 → 502.
            fetchSpy.mockResolvedValueOnce(Response.json({ audioContent: Buffer.from("not audio").toString("base64") }));
            await expect(speak(input)).rejects.toMatchObject({ status: 502, body: { error: { code: "TTS_UNAVAILABLE" } } });
            fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed"));
            await expect(speak(input)).rejects.toMatchObject({ status: 502, body: { error: { code: "TTS_UNAVAILABLE" } } });
        }));

    it("câu dài gửi Google đã ngắt, theo tốc độ đọc", () =>
        live(async (speak, fetchSpy) => {
            const long = Array(5).fill("em kéo khối di chuyển rồi bấm lá cờ xanh").join(", ") + ".";
            for (let i = 0; i < 2; i++) fetchSpy.mockResolvedValueOnce(Response.json({ audioContent: mp3.toString("base64") }));
            await speak({ ...input, text: long, rate: 1 });
            await speak({ ...input, text: long, rate: 0.5 });
            const sent = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).input.text as string);
            expect(sent[0]).toBe(long);
            expect(sent[1]!.split(/(?<=\.)\s/u).length).toBeGreaterThan(1);
            for (const s of sent[1]!.split(/(?<=\.)\s/u)) expect(Buffer.byteLength(s)).toBeLessThanOrEqual(203);
        }));

    it("chưa đặt GOOGLE_TTS_API_KEY → 503, không gọi mạng", () =>
        live(async (speak, fetchSpy) => {
            await expect(speak(input)).rejects.toMatchObject({ status: 503, body: { error: { code: "TTS_UNAVAILABLE" } } });
            expect(fetchSpy).not.toHaveBeenCalled();
        }, ""));
});

describe("fitSentences: câu dài ngắt thành câu ngắn (Chirp 3 HD từ chối câu quá dài)", () => {
    const sentences = (t: string, end: RegExp) => t.split(end).filter((s) => s.trim());
    it("câu ngắn giữ nguyên", async () => {
        const { fitSentences } = await import("../src/llm/tts.js");
        const t = "Chào em! Hôm nay mình học về con mèo, con chó và 1,000 con cá. Em sẵn sàng chưa?";
        expect(fitSentences(t, "vi")).toBe(t);
    });
    it("câu tiếng Việt quá 400 byte ngắt ở dấu phẩy, mỗi câu ≤ 400 byte, không mất chữ", async () => {
        const { fitSentences } = await import("../src/llm/tts.js");
        const clause = "em kéo khối di chuyển vào vùng lập trình rồi bấm lá cờ xanh để nhân vật bước đi";
        const t = Array(6).fill(clause).join(", ") + ". Xong rồi.";
        const out = fitSentences(t, "vi");
        const parts = sentences(out, /(?<=\.)\s/u);
        expect(parts.length).toBeGreaterThan(2);
        for (const p of parts) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(400);
        expect(out.replace(/[.,]/gu, "").replace(/\s+/gu, " ")).toBe(t.replace(/[.,]/gu, "").replace(/\s+/gu, " "));
    });
    it("câu tiếng Trung quá 150 byte ngắt ở dấu phẩy Trung bằng dấu 。", async () => {
        const { fitSentences } = await import("../src/llm/tts.js");
        const t = Array(5).fill("小猫走到舞台中间然后说你好").join("，") + "。";
        const out = fitSentences(t, "zh");
        const parts = sentences(out, /(?<=。)/u);
        expect(parts.length).toBeGreaterThan(1);
        for (const p of parts) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(150);
        expect(out.replace(/[。，]/gu, "")).toBe(t.replace(/[。，]/gu, ""));
    });
    it("tiếng Trung không dấu câu, hay dấu Latin liền chữ: vẫn ngắt, mỗi câu ≤ 150 byte, không mất chữ", async () => {
        const { fitSentences } = await import("../src/llm/tts.js");
        const plain = "小猫走到舞台中间然后说你好".repeat(10);
        const parts = sentences(fitSentences(plain, "zh"), /(?<=。)/u);
        expect(parts.length).toBeGreaterThan(2);
        for (const p of parts) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(153);
        expect(fitSentences(plain, "zh").replace(/。/gu, "")).toBe(plain);
        const ascii = Array(6).fill("小猫走到舞台中间然后说你好").join("!") + "!";
        const out = fitSentences(ascii, "zh");
        expect(out).not.toMatch(/!。|。!/u);
        for (const p of out.split(/(?<=[。!])/u).filter(Boolean)) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(153);
    });
    it("không có dấu phẩy → ngắt ở dấu cách, không cắt giữa chữ", async () => {
        const { fitSentences } = await import("../src/llm/tts.js");
        const t = Array(120).fill("move").join(" ");
        const parts = sentences(fitSentences(t, "en"), /(?<=\.)\s/u);
        expect(parts.length).toBeGreaterThan(1);
        for (const p of parts) expect(p).toMatch(/^(move ?)+\.?$/u);
    });
});

describe("prepareTts", () => {
    it("bỏ emoji trước khi đọc (icon đếm 🍎🍎🍎 không đọc thành lời)", async () => {
        const { prepareTts } = await import("../src/evaluation/tts.js");
        const prepared = prepareTts({ text: "🍎🍎🍎🍎🍎 - 🍎🍎🍎 = ? 👍", language: "vi" } as Parameters<typeof prepareTts>[0]);
        expect(prepared).toMatchObject({ text: "- = ?" });
        expect(prepareTts({ text: "🇻🇳 Việt Nam 👍🏽", language: "vi" } as Parameters<typeof prepareTts>[0])).toMatchObject({ text: "Việt Nam" });
        expect(prepareTts({ text: "🍎🍎", language: "vi" } as Parameters<typeof prepareTts>[0])).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    });
});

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
        expect(speak.mock.calls.at(-1)?.[0]).toEqual({ text: "Chào em, hôm nay mình học về con mèo.", language: "vi", voice: config.tts.voiceVi, rate: 0.9 });
        const again = await post({ text: "  Chào em,   hôm nay mình học về con mèo. ", language: "vi-VN", speed: 0.9 });
        expect([again.statusCode, again.headers["x-tts-cached"]]).toEqual([200, "true"]);
        expect(speak).toHaveBeenCalledTimes(1);
        await post({ text: "Hello, cat!", language: "en" });
        expect(speak.mock.calls.at(-1)?.[0]).toEqual({ text: "Hello, cat!", language: "en", voice: config.tts.voice, rate: 0.9 });
        await post({ text: "Hello, cat!", language: "en", voice: "xunanchuan_v3.1", speed: 1.2 });
        expect(speak.mock.calls.at(-1)?.[0]).toMatchObject({ voice: "xunanchuan_v3.1", rate: 1.2 });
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
        const failed = await post({ text: "[tts-fail] chữ lạ", language: "vi" });
        expect([failed.statusCode, failed.json().error.code]).toEqual([422, "TTS_FAILED"]);
        // Mạng lỗi giữa chừng: vẫn đúng dạng lỗi hợp đồng { error: { code, message } } (review 12/12).
        const net = await post({ text: "[tts-net] xin chào", language: "vi" });
        expect([net.statusCode, net.json().error.code]).toEqual([502, "TTS_UNAVAILABLE"]);
        await app.close();
    });

    it("review 12/12: giọng mặc định đổi bằng env hợp lệ dù chưa có trong danh sách giọng", async () => {
        const { app, speak, post } = await setup();
        const before = config.tts.voice;
        config.tts.voice = "giong-moi-v4";
        try {
            const r = await post({ text: "Hello from a new voice", language: "en" });
            expect(r.statusCode).toBe(200);
            expect(speak.mock.calls.at(-1)?.[0]).toMatchObject({ voice: "giong-moi-v4" });
        } finally {
            config.tts.voice = before;
            await app.close();
        }
    });

    it("review 12/12: hai em cùng bấm đọc một câu chưa có cache → chỉ gọi máy đọc một lần", async () => {
        const { app, speak, post } = await setup();
        speak.mockClear().mockImplementation(async (input) => {
            await new Promise((r) => setTimeout(r, 30));
            return { audio: Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(413)]), contentType: "audio/mpeg", model: "mock", usage: { inputTokens: 0, outputTokens: 0, characters: input.text.length }, costUsd: 0 };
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

describe("tải file đọc to (review 12/12)", () => {
    it("chỉ tải từ *.aliyuncs.com qua https, không theo chuyển hướng, dừng khi vượt 5 MiB", async () => {
        const { download } = await import("../src/llm/tts.js");
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        for (const bad of ["http://169.254.169.254/latest/meta-data", "https://evil.example.com/a.mp3", "https://x.aliyuncs.com.evil.com/a.mp3", "file:///etc/passwd", "không phải link"]) {
            await expect(download(bad)).rejects.toMatchObject({ status: 502 });
        }
        expect(fetchSpy).not.toHaveBeenCalled();
        fetchSpy.mockResolvedValueOnce(new Response(new Uint8Array([0xff, 0xfb, 1, 2])));
        expect(await download("http://dashscope-result-sgp.oss-ap-southeast-1.aliyuncs.com/a.mp3?Expires=1")).toEqual(Buffer.from([0xff, 0xfb, 1, 2]));
        const [link, init] = fetchSpy.mock.calls[0]!;
        expect(String(link)).toBe("https://dashscope-result-sgp.oss-ap-southeast-1.aliyuncs.com/a.mp3?Expires=1");
        expect(init).toMatchObject({ redirect: "error" });
        let pulled = 0;
        const endless = new ReadableStream<Uint8Array>({ pull: (c) => void (pulled++, c.enqueue(new Uint8Array(1024 * 1024))) });
        fetchSpy.mockResolvedValueOnce(new Response(endless));
        await expect(download("https://a.aliyuncs.com/big.mp3")).rejects.toMatchObject({ status: 502 });
        expect(pulled).toBeLessThan(10);
        fetchSpy.mockRestore();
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

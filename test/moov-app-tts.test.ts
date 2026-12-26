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
    const silent = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(413)]);

    it("trả byte mp3, giọng mặc định theo ngôn ngữ, tốc độ mặc định 0.9; câu đã đọc lấy từ cache", async () => {
        const { app, speak, post } = await setup();
        speak.mockClear();
        const res = await post({ text: "Chào em, hôm nay mình học về con mèo.", language: "vi", speed: 0.9 });
        expect(res.statusCode).toBe(200);
        expect(res.headers["content-type"]).toBe("audio/mpeg");
        expect(res.headers["x-tts-cached"]).toBe("false");
        expect([res.rawPayload[0], res.rawPayload[1]! & 0xe0]).toEqual([0xff, 0xe0]);
        expect(speak.mock.calls.at(-1)?.[0]).toEqual({ text: "Chào em, hôm nay mình học về con mèo.", language: "vi", voice: "Sulafat", rate: 0.9 });
        const again = await post({ text: "  Chào em,   hôm nay mình học về con mèo. ", language: "vi-VN", speed: 0.9 });
        expect([again.statusCode, again.headers["x-tts-cached"]]).toEqual([200, "true"]);
        expect(speak).toHaveBeenCalledTimes(1);
        await post({ text: "Hello, cat!", language: "en" });
        expect(speak.mock.calls.at(-1)?.[0]).toEqual({ text: "Hello, cat!", language: "en", voice: "Aoede", rate: 0.9 });
        await post({ text: "こんにちは", language: "ja" });
        expect(speak.mock.calls.at(-1)?.[0]).toMatchObject({ language: "ja", voice: "Kore" });
        // Tên giọng không phân biệt hoa thường; "male"/"female" theo ngôn ngữ (BE 16/12).
        await post({ text: "Hello, cat!", language: "en", voice: " puck ", speed: 1.2 });
        expect(speak.mock.calls.at(-1)?.[0]).toMatchObject({ voice: "Puck", rate: 1.2 });
        for (const [language, voice, want] of [["vi", "male", "Sadaltager"], ["vi", "Female", "Sulafat"], ["en", "MALE", "Iapetus"], ["en", "female", "Aoede"]] as const) {
            await post({ text: `Giọng ${voice} ${language}`, language, voice });
            expect(speak.mock.calls.at(-1)?.[0]).toMatchObject({ voice: want });
        }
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
            [{ text: "guten Tag", language: "de" }, "LANGUAGE_NOT_SUPPORTED"],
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
        expect(speak.mock.calls.at(-1)?.[0]).toMatchObject({ voice: "Sulafat" });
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
            return { audio: silent, contentType: "audio/mpeg", model: "mock", characters: input.text.length, costUsd: 0 };
        });
        const payload = { text: "Hai bạn cùng nghe câu này.", language: "vi" };
        const [a, b] = await Promise.all([post(payload), post(payload)]);
        expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
        expect(speak).toHaveBeenCalledTimes(1);
        expect((await post(payload)).headers["x-tts-cached"]).toBe("true");
        speak.mockRestore();
        await app.close();
    });

    it("bài nghe `lines`: mỗi dòng một giọng, trả một file mp3 có khoảng lặng; cache theo dòng", async () => {
        const { app, speak, post } = await setup();
        speak.mockClear();
        const lines = [
            // moov-app gửi nguyên dòng của content.script (id, speaker): nhận được, không đọc tên người nói.
            { id: "l1", speaker: "Mai", text: "Hi Tom! Where are you going?", voice: "female" },
            { id: "l2", speaker: "Tom", text: "I'm going to the park. 🌳", voice: "male" },
            { id: "l3", speaker: null, text: "Can I come too?" },
        ];
        const res = await post({ language: "en", lines, pause_ms: 500, speed: 1 });
        expect([res.statusCode, res.headers["content-type"], res.headers["x-tts-cached"], res.headers["x-tts-model"]]).toEqual([200, "audio/mpeg", "false", "mock"]);
        expect(speak.mock.calls.map(([i]) => [i.text, i.voice, i.rate])).toEqual([
            ["Hi Tom! Where are you going?", "Aoede", 1],
            ["I'm going to the park.", "Iapetus", 1],
            ["Can I come too?", "Aoede", 1],
        ]);
        // Mock = khung MPEG-1 44,1 kHz 417 byte: 500 ms = 19 khung im lặng mỗi chỗ nối.
        expect(res.rawPayload.length).toBe(417 * 3 + 2 * 19 * 417);
        // Giọng chung `voice` dùng cho dòng không ghi giọng; mặc định chỗ nối 700 ms (27 khung).
        const again = await post({ language: "en", voice: "male", speed: 1, lines: [lines[0], { text: "Can I come too?", voice: null }] });
        expect([again.statusCode, again.rawPayload.length]).toEqual([200, 417 * 2 + 27 * 417]);
        expect(speak.mock.calls.at(-1)?.[0]).toMatchObject({ text: "Can I come too?", voice: "Iapetus" });
        // Dòng đầu đã đọc ở lượt trước: chỉ đọc dòng mới.
        expect(speak).toHaveBeenCalledTimes(4);
        const cached = await post({ language: "en", lines, pause_ms: 500, speed: 1 });
        expect([cached.headers["x-tts-cached"], speak.mock.calls.length]).toEqual(["true", 4]);
        await app.close();
    });

    it("bài nghe `lines`: lỗi đầu vào 400, dòng hỏng nêu số dòng", async () => {
        const { app, speak, post } = await setup();
        speak.mockClear();
        const line = { text: "Hello." };
        for (const [bad, code, message] of [
            [{ language: "en" }, "INVALID_REQUEST", /text hoặc lines/],
            [{ language: "en", text: "Hello.", lines: [line] }, "INVALID_REQUEST", /text hoặc lines/],
            [{ language: "en", lines: [] }, "INVALID_REQUEST", null],
            [{ language: "en", lines: Array(21).fill(line) }, "INVALID_REQUEST", null],
            [{ language: "en", lines: [line], pause_ms: 3001 }, "INVALID_REQUEST", null],
            [{ language: "en", lines: [line], pause_ms: 1.5 }, "INVALID_REQUEST", null],
            [{ language: "en", lines: [{ text: "Hello.", note: "Mai" }] }, "INVALID_REQUEST", null],
            [{ language: "en", lines: [{ text: "Hello.", id: "x".repeat(41) }] }, "INVALID_REQUEST", null],
            [{ language: "en", lines: [line, { text: "Bye.", voice: "giọng lạ" }] }, "VOICE_NOT_FOUND", /^lines\[1\]: /],
            [{ language: "en", lines: [line, { text: "🌳🌳" }] }, "INVALID_REQUEST", /^lines\[1\]: /],
            [{ language: "de", lines: [line] }, "LANGUAGE_NOT_SUPPORTED", /^lines\[0\]: /],
            [{ language: "en", lines: [{ text: "a ".repeat(400) }, { text: "b ".repeat(400) }] }, "INVALID_REQUEST", /tối đa 1500/],
            [{ language: "en", lines: [{ text: "a".repeat(1501) }] }, "INVALID_REQUEST", null],
        ] as const) {
            const r = await post(bad);
            expect([r.statusCode, r.json().error.code]).toEqual([400, code]);
            if (message) expect(r.json().error.message).toMatch(message);
        }
        expect(speak).not.toHaveBeenCalled();
        // Độc thoại viết trong một dòng dài bằng cả lời băng (web của moov-app cho phép) vẫn đọc được.
        const long = await post({ language: "en", lines: [{ text: `${"abcd ".repeat(299)}end.` }] });
        expect([long.statusCode, speak.mock.calls.length]).toEqual([200, 1]);
        await app.close();
    });

    it("bài nghe `lines`: hết hạn giữa chừng → lỗi đúng khuôn hợp đồng (502 TTS_UNAVAILABLE), không đọc dòng nào", async () => {
        const { app, speak } = await setup();
        speak.mockClear();
        const { prepareLines, synthesizeLines } = await import("../src/evaluation/tts.js");
        const p = prepareLines({ language: "en", lines: [{ text: "Hello there." }, { text: "Bye now." }] });
        if ("error" in p) throw new Error(p.error.message);
        await expect(synthesizeLines(p, AbortSignal.abort())).rejects.toMatchObject({ status: 502, body: { error: { code: "TTS_UNAVAILABLE" } } });
        expect(speak).not.toHaveBeenCalled();
        await app.close();
    });

    it("bài nghe `lines` (phòng hờ): một dòng trả bản dự phòng (khác định dạng) → 503, dòng Google đã đọc vẫn trong cache", async () => {
        const { app, speak, post } = await setup();
        const google = Buffer.concat([Buffer.from([0xff, 0xf3, 0x44, 0xc4]), Buffer.alloc(92)]);
        speak.mockClear().mockImplementation(async (input) =>
            input.voice === "Iapetus"
                ? { audio: silent, contentType: "audio/mpeg", model: "qwen-audio-3.1-tts-flash", characters: input.text.length, costUsd: 0, fallback: true }
                : { audio: google, contentType: "audio/mpeg", model: "chirp3-hd", characters: input.text.length, costUsd: 0 },
        );
        const payload = { language: "en", lines: [{ text: "Where is the cat?", voice: "female" }, { text: "Under the table.", voice: "male" }] };
        const res = await post(payload);
        expect([res.statusCode, res.json().error.code]).toEqual([503, "TTS_UNAVAILABLE"]);
        // Bài nghe chỉ đọc bằng Google: gọi máy đọc kèm fallback: false.
        expect(speak.mock.calls.map(([, , o]) => o)).toEqual([{ fallback: false }, { fallback: false }]);
        speak.mockClear().mockImplementation(async (input) => ({ audio: google, contentType: "audio/mpeg", model: "chirp3-hd", characters: input.text.length, costUsd: 0 }));
        const retry = await post(payload);
        expect([retry.statusCode, retry.headers["x-tts-model"], retry.rawPayload.length]).toEqual([200, "chirp3-hd", 96 * 2 + 29 * 96]);
        // Dòng giọng nữ đã cache từ lượt 503: lượt thử lại chỉ đọc dòng giọng nam.
        expect(speak.mock.calls.map(([i]) => i.voice)).toEqual(["Iapetus"]);
        speak.mockRestore();
        await app.close();
    });

    it("bản dự phòng Alibaba không cache: lượt sau thử lại Google", async () => {
        const { app, speak, post } = await setup();
        speak.mockClear().mockImplementation(async (input) => ({ audio: silent, contentType: "audio/mpeg", model: "qwen-audio-3.1-tts-flash", characters: input.text.length, costUsd: 0, fallback: true }));
        const payload = { text: "Câu đọc bằng giọng dự phòng.", language: "vi" };
        const first = await post(payload);
        expect([first.statusCode, first.headers["x-tts-model"]]).toEqual([200, "qwen-audio-3.1-tts-flash"]);
        expect((await post(payload)).headers["x-tts-cached"]).toBe("false");
        expect(speak).toHaveBeenCalledTimes(2);
        speak.mockRestore();
        await app.close();
    });
});

describe("gọi Google Chirp 3 HD, dự phòng Alibaba (BE 16/12)", () => {
    const mp3 = Buffer.concat([Buffer.from([0xff, 0xf3, 0x44, 0xc4]), Buffer.alloc(100)]);
    const aliMp3 = Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x64]), Buffer.alloc(50)]);
    const google = () => Response.json({ audioContent: mp3.toString("base64") });
    const alibaba = () => Response.json({ output: { audio: { data: aliMp3.toString("base64") } }, usage: { characters: 8 } });
    type Run = (
        speak: typeof import("../src/llm/tts.js").speak,
        fetchSpy: ReturnType<typeof vi.spyOn<typeof globalThis, "fetch">>,
        used: () => Promise<number>,
    ) => Promise<void>;
    const live = async (run: Run, opts: { apiKey?: string; cap?: number } = {}) => {
        const { speak } = await import("../src/llm/tts.js");
        const { sql } = await import("../src/db/client.js");
        await sql`DELETE FROM tts_google_monthly`;
        const before = { mode: config.llmMode, key: config.tts.apiKey, cap: config.tts.monthlyChars };
        config.llmMode = "live";
        config.tts.apiKey = opts.apiKey ?? "test-google-key";
        config.tts.monthlyChars = opts.cap ?? 1_000_000;
        const fetchSpy = vi.spyOn(globalThis, "fetch");
        const used = async () => Number((await sql`SELECT COALESCE(SUM(chars), 0) AS n FROM tts_google_monthly`)[0]!.n);
        try {
            await run(speak, fetchSpy, used);
        } finally {
            fetchSpy.mockRestore();
            Object.assign(config, { llmMode: before.mode });
            Object.assign(config.tts, { apiKey: before.key, monthlyChars: before.cap });
        }
    };
    const input = { text: "Chào em.", language: "vi", voice: "Sulafat", rate: 0.9 };
    const urls = (fetchSpy: ReturnType<typeof vi.spyOn<typeof globalThis, "fetch">>) => fetchSpy.mock.calls.map(([u]) => new URL(String(u)).hostname);

    it("gửi đúng giọng, ngôn ngữ, tốc độ; key trong header, không trong URL; trả byte mp3; đếm ký tự tháng", () =>
        live(async (speak, fetchSpy, used) => {
            fetchSpy.mockResolvedValueOnce(google());
            const r = await speak(input);
            expect(r.audio).toEqual(mp3);
            expect([r.contentType, r.model, r.characters, r.fallback]).toEqual(["audio/mpeg", "chirp3-hd", 8, undefined]);
            const [url, init] = fetchSpy.mock.calls[0]!;
            expect(String(url)).toBe("https://texttospeech.googleapis.com/v1/text:synthesize");
            expect((init!.headers as Record<string, string>)["X-Goog-Api-Key"]).toBe("test-google-key");
            expect(JSON.parse(String(init!.body))).toEqual({
                input: { text: "Chào em." },
                voice: { languageCode: "vi-VN", name: "vi-VN-Chirp3-HD-Sulafat" },
                audioConfig: { audioEncoding: "MP3", speakingRate: 0.9 },
            });
            fetchSpy.mockResolvedValueOnce(google());
            await speak({ text: "你好。", language: "zh", voice: "Erinome", rate: 1 });
            expect(JSON.parse(String(fetchSpy.mock.calls[1]![1]!.body)).voice).toEqual({ languageCode: "cmn-CN", name: "cmn-CN-Chirp3-HD-Erinome" });
            // Ngôn ngữ của tra từ (22/12): Thái đọc Chirp 3 HD, Mã Lai đọc Wavenet (Chirp 3 HD chưa có ms-MY).
            fetchSpy.mockResolvedValueOnce(google());
            await speak({ text: "สวัสดี", language: "th", voice: "Aoede", rate: 1 });
            expect(JSON.parse(String(fetchSpy.mock.calls[2]![1]!.body)).voice).toEqual({ languageCode: "th-TH", name: "th-TH-Chirp3-HD-Aoede" });
            fetchSpy.mockResolvedValueOnce(google());
            await speak({ text: "Selamat pagi.", language: "ms", voice: "Wavenet-B", rate: 1 });
            expect(JSON.parse(String(fetchSpy.mock.calls[3]![1]!.body)).voice).toEqual({ languageCode: "ms-MY", name: "ms-MY-Wavenet-B" });
            expect(await used()).toBe(11 + "สวัสดี".length + "Selamat pagi.".length);
        }));

    it("Google lỗi kiểu gì cũng đọc bằng Alibaba longanlingxin_v3.1; chỉ lỗi HTTP mới trả lại ký tự đã giữ", () =>
        live(async (speak, fetchSpy, used) => {
            const errors = [
                ...[400, 403, 429, 500].map((status) => () => Response.json({ error: { code: status, status: "X", message: "m" } }, { status })),
                () => Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "API key not valid.", details: [{ reason: "API_KEY_INVALID" }] } }, { status: 400 }),
                () => Response.json({ audioContent: Buffer.from("not audio").toString("base64") }),
            ];
            for (const error of errors) {
                fetchSpy.mockClear().mockResolvedValueOnce(error()).mockResolvedValueOnce(alibaba());
                const r = await speak(input);
                expect([r.model, r.fallback, r.audio]).toEqual(["qwen-audio-3.1-tts-flash", true, aliMp3]);
                expect(urls(fetchSpy)).toEqual(["texttospeech.googleapis.com", "dashscope-intl.aliyuncs.com"]);
                const body = JSON.parse(String(fetchSpy.mock.calls[1]![1]!.body));
                expect(body).toMatchObject({ model: "qwen-audio-3.1-tts-flash", input: { text: "Chào em.", voice: "longanlingxin_v3.1", rate: 0.9, language_hints: ["vi"] } });
            }
            // 6 lỗi HTTP trả lại hết; file hỏng (Google trả 200) giữ 8 ký tự vì Google có thể đã tính tiền.
            expect(await used()).toBe(8);
            fetchSpy.mockClear().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(alibaba());
            expect((await speak(input)).fallback).toBe(true);
            expect(await used()).toBe(16);
        }));

    it("ngôn ngữ thêm cho tra từ (th) mà Google lỗi → báo lỗi, không đọc bằng giọng Alibaba chưa kiểm", () =>
        live(async (speak, fetchSpy) => {
            fetchSpy.mockClear().mockResolvedValueOnce(Response.json({ error: { code: 500 } }, { status: 500 }));
            await expect(speak({ text: "สวัสดี", language: "th", voice: "Aoede", rate: 1 })).rejects.toMatchObject({ body: { error: { code: "TTS_UNAVAILABLE" } } });
            expect(urls(fetchSpy)).toEqual(["texttospeech.googleapis.com"]);
        }));

    it("Google và Alibaba cùng lỗi → mã hợp đồng", () =>
        live(async (speak, fetchSpy) => {
            const gErr = () => Response.json({ error: { code: 500 } }, { status: 500 });
            for (const [status, aliCode, want, code] of [
                [400, "InvalidParameter", 422, "TTS_FAILED"],
                [400, "DataInspectionFailed", 422, "TTS_FAILED"],
                [400, "Arrearage", 502, "TTS_UNAVAILABLE"],
                [429, "Throttling", 503, "TTS_UNAVAILABLE"],
                [500, "InternalError", 502, "TTS_UNAVAILABLE"],
            ] as const) {
                fetchSpy.mockResolvedValueOnce(gErr()).mockResolvedValueOnce(Response.json({ code: aliCode, message: "m" }, { status }));
                await expect(speak(input)).rejects.toMatchObject({ status: want, body: { error: { code } } });
            }
            fetchSpy.mockRejectedValueOnce(new TypeError("fetch failed")).mockRejectedValueOnce(new TypeError("fetch failed"));
            await expect(speak(input)).rejects.toMatchObject({ status: 502, body: { error: { code: "TTS_UNAVAILABLE" } } });
        }));

    it("chạm trần tháng → đọc bằng Alibaba, không gọi Google, không vượt trần", () =>
        live(async (speak, fetchSpy, used) => {
            fetchSpy.mockResolvedValueOnce(google()).mockResolvedValueOnce(alibaba()).mockResolvedValueOnce(alibaba());
            expect((await speak(input)).model).toBe("chirp3-hd");
            expect((await speak(input)).fallback).toBe(true);
            expect((await speak({ ...input, text: "x".repeat(20) })).fallback).toBe(true);
            expect(urls(fetchSpy)).toEqual(["texttospeech.googleapis.com", "dashscope-intl.aliyuncs.com", "dashscope-intl.aliyuncs.com"]);
            expect(await used()).toBe(8);
        }, { cap: 12 }));

    it("bài nghe (fallback: false): Google lỗi hay chạm trần → báo lỗi, không gọi Alibaba", () =>
        live(async (speak, fetchSpy, used) => {
            fetchSpy.mockResolvedValueOnce(Response.json({ error: { code: 500 } }, { status: 500 }));
            await expect(speak(input, undefined, { fallback: false })).rejects.toMatchObject({ status: 502, body: { error: { code: "TTS_UNAVAILABLE" } } });
            fetchSpy.mockResolvedValueOnce(Response.json({ error: { code: 400, status: "INVALID_ARGUMENT", message: "m" } }, { status: 400 }));
            await expect(speak(input, undefined, { fallback: false })).rejects.toMatchObject({ status: 422, body: { error: { code: "TTS_FAILED" } } });
            expect(urls(fetchSpy)).toEqual(["texttospeech.googleapis.com", "texttospeech.googleapis.com"]);
            // Lỗi HTTP: Google không tính tiền, trả lại ký tự đã giữ.
            expect(await used()).toBe(0);
            fetchSpy.mockClear();
            await expect(speak({ ...input, text: "x".repeat(20) }, undefined, { fallback: false })).rejects.toMatchObject({ status: 503, body: { error: { code: "TTS_UNAVAILABLE" } } });
            expect(fetchSpy).not.toHaveBeenCalled();
        }, { cap: 12 }));

    it("bài nghe (fallback: false), chưa có key → 503, không gọi Alibaba", () =>
        live(async (speak, fetchSpy) => {
            await expect(speak(input, undefined, { fallback: false })).rejects.toMatchObject({ status: 503, body: { error: { code: "TTS_UNAVAILABLE" } } });
            expect(fetchSpy).not.toHaveBeenCalled();
        }, { apiKey: "" }));

    it("trần 0 → không bao giờ gọi Google", () =>
        live(async (speak, fetchSpy, used) => {
            fetchSpy.mockResolvedValueOnce(alibaba());
            expect((await speak(input)).fallback).toBe(true);
            expect(urls(fetchSpy)).toEqual(["dashscope-intl.aliyuncs.com"]);
            expect(await used()).toBe(0);
        }, { cap: 0 }));

    it("chưa đặt GOOGLE_TTS_API_KEY → đọc bằng Alibaba, không gọi Google", () =>
        live(async (speak, fetchSpy) => {
            fetchSpy.mockResolvedValueOnce(alibaba());
            expect((await speak(input)).fallback).toBe(true);
            expect(urls(fetchSpy)).toEqual(["dashscope-intl.aliyuncs.com"]);
        }, { apiKey: "" }));

    it("hết hạn chờ giữa lượt Google → không gọi tiếp Alibaba, ký tự vẫn tính (Google có thể đã đọc)", () =>
        live(async (speak, fetchSpy, used) => {
            const ac = new AbortController();
            fetchSpy.mockImplementationOnce(async () => {
                ac.abort();
                throw new DOMException("aborted", "AbortError");
            });
            await expect(speak(input, ac.signal)).rejects.toMatchObject({ status: 502 });
            expect(fetchSpy).toHaveBeenCalledTimes(1);
            expect(await used()).toBe(8);
        }));

    it("câu dài gửi Google đã ngắt, theo tốc độ đọc", () =>
        live(async (speak, fetchSpy) => {
            const long = Array(5).fill("em kéo khối di chuyển rồi bấm lá cờ xanh").join(", ") + ".";
            fetchSpy.mockResolvedValueOnce(google()).mockResolvedValueOnce(google());
            await speak({ ...input, text: long, rate: 1 });
            await speak({ ...input, text: long, rate: 0.5 });
            const sent = fetchSpy.mock.calls.map(([, init]) => JSON.parse(String(init!.body)).input.text as string);
            expect(sent[0]).toBe(long);
            expect(sent[1]!.split(/(?<=\.)\s/u).length).toBeGreaterThan(1);
            for (const s of sent[1]!.split(/(?<=\.)\s/u)) expect(Buffer.byteLength(s)).toBeLessThanOrEqual(203);
        }));
});

describe("tải file Alibaba (review 12/12)", () => {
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
    it("tiếng Thái không có dấu cách: ngắt ở ranh giới từ, không cắt giữa từ hay tách dấu khỏi chữ", async () => {
        const { fitSentences } = await import("../src/llm/tts.js");
        const t = "นักเรียนชอบอ่านหนังสือ".repeat(12);
        const out = fitSentences(t, "th", 0.9);
        const parts = out.split(". ").map((x) => x.trim()).filter(Boolean);
        expect(parts.length).toBeGreaterThan(1);
        expect(parts.join("")).toBe(t);
        for (const part of parts) {
            expect(Buffer.byteLength(part)).toBeLessThanOrEqual(360);
            expect(part).not.toMatch(/^[\u0E31\u0E34-\u0E3A\u0E47-\u0E4E]/u);
            expect(part).not.toMatch(/เรีย$|^นช|^นอ/u); // "นักเรียน" không bị cắt đôi
        }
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
    it("nhận tên giọng đầy đủ của Google (moov-app lưu \"vi-VN-Chirp3-HD-Despina\", BE 22/12); vùng lệch ngôn ngữ → VOICE_NOT_FOUND", async () => {
        const { prepareTts } = await import("../src/evaluation/tts.js");
        const p = (language: string, voice: string) => prepareTts({ text: "xin chào", language, voice } as Parameters<typeof prepareTts>[0]);
        expect(p("vi", "vi-VN-Chirp3-HD-Despina")).toMatchObject({ voice: "Despina", language: "vi" });
        expect(p("en-US", "en-US-Chirp3-HD-Aoede")).toMatchObject({ voice: "Aoede", language: "en" });
        expect(p("zh", "cmn-CN-Chirp3-HD-Erinome")).toMatchObject({ voice: "Erinome", language: "zh" }); // Google ghi tiếng Trung là "cmn"
        expect(p("en", "vi-VN-Chirp3-HD-Despina")).toMatchObject({ error: { code: "VOICE_NOT_FOUND" } });
        expect(p("vi", "vi-VN-Chirp3-HD-Khonco")).toMatchObject({ error: { code: "VOICE_NOT_FOUND" } });
        expect(p("vi", "Despina")).toMatchObject({ voice: "Despina" });
        expect(p("zh", "zh-CN-Chirp3-HD-Erinome")).toMatchObject({ voice: "Erinome" });
        expect(p("zh", "yue-HK-Chirp3-HD-Erinome")).toMatchObject({ error: { code: "VOICE_NOT_FOUND" } }); // tiếng Quảng Đông ≠ phổ thông
        expect(p("vi", "vi-VN-Chirp3-HD-male")).toMatchObject({ error: { code: "VOICE_NOT_FOUND" } });
    });
    it("đủ 10 ngôn ngữ của tra từ: giọng mặc định nữ; tiếng Mã Lai chỉ chọn nam/nữ (tên giọng Chirp → nữ)", async () => {
        const { prepareTts } = await import("../src/evaluation/tts.js");
        const p = (language: string, voice?: string) => prepareTts({ text: "Hello.", language, ...(voice ? { voice } : {}) });
        for (const l of ["th", "id", "fr", "es"]) expect(p(l)).toMatchObject({ language: l, voice: "Aoede" });
        expect(p("fr", "male")).toMatchObject({ voice: "Iapetus" });
        expect(p("th-TH", "th-TH-Chirp3-HD-Kore")).toMatchObject({ voice: "Kore", language: "th" });
        expect(p("ms")).toMatchObject({ voice: "Wavenet-A" });
        expect(p("ms-MY", "male")).toMatchObject({ voice: "Wavenet-B" });
        expect(p("ms", "Aoede")).toMatchObject({ voice: "Wavenet-A" });
        expect(p("ms", "ms-MY-Wavenet-D")).toMatchObject({ voice: "Wavenet-D" });
    });

    it("bỏ emoji trước khi đọc (icon đếm 🍎🍎🍎 không đọc thành lời)", async () => {
        const { prepareTts } = await import("../src/evaluation/tts.js");
        const prepared = prepareTts({ text: "🍎🍎🍎🍎🍎 - 🍎🍎🍎 = ? 👍", language: "vi" } as Parameters<typeof prepareTts>[0]);
        expect(prepared).toMatchObject({ text: "- = ?" });
        expect(prepareTts({ text: "🇻🇳 Việt Nam 👍🏽", language: "vi" } as Parameters<typeof prepareTts>[0])).toMatchObject({ text: "Việt Nam" });
        expect(prepareTts({ text: "🍎🍎", language: "vi" } as Parameters<typeof prepareTts>[0])).toMatchObject({ error: { code: "INVALID_REQUEST" } });
    });
});

import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { config } from "../src/config.js";
import { logger } from "../src/logger.js";

/**
 * POST /api/moov-app/speaking/pronunciation (hợp đồng 4.2): multipart → máy chấm tự chạy (pronun-svc) qua `PRONUN_URL`. Máy chấm giả
 * là một server HTTP cục bộ trả lời theo `next`; app thật (buildApp) để test đúng plugin multipart.
 */

let app: Awaited<ReturnType<typeof import("../src/app.js").buildApp>>;
let url = "";
let upstream: Server;
let upstreamUrl = "";
let next: { status: number; body: unknown; delayMs?: number } = { status: 200, body: {} };
let seen: { path?: string; headers: IncomingMessage["headers"]; body: { text?: string; audio_b64?: string; phone_caps?: unknown; deadline_s?: number } } | undefined;
const KEY = { "X-AI-Service-Key": process.env.AI_SERVICE_KEY ?? "" };

const RESULT = {
    score: 71,
    accuracy: 68,
    fluency: 80,
    completeness: 75,
    words: [
        { text: "I", score: 95, error_type: "NONE", phonemes: [{ ipa: "aɪ", score: 95 }] },
        { text: "like", score: 0, error_type: "OMISSION", phonemes: [] },
        { text: "apples", score: 52, error_type: "MISPRONUNCIATION", phonemes: [{ ipa: "æ", score: 45 }] },
    ],
    extra_words: [],
    tips: [{ word: "apples", ipa: "ˈæpəlz", text: "Em mở miệng rộng hơn ở âm đầu nhé." }],
    meta: { engine: "wav2vec2-gop", engine_version: "gop1-test" },
};

beforeAll(async () => {
    upstream = createServer((req, res) => {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
            seen = { path: req.url, headers: req.headers, body: JSON.parse(raw || "{}") };
            setTimeout(() => {
                res.writeHead(next.status, { "content-type": "application/json" });
                res.end(typeof next.body === "string" ? next.body : JSON.stringify(next.body));
            }, next.delayMs ?? 0);
        });
    });
    await new Promise<void>((ok) => upstream.listen(0, "127.0.0.1", ok));
    const up = upstream.address();
    upstreamUrl = `http://127.0.0.1:${typeof up === "object" && up ? up.port : 0}`;
    const { buildApp } = await import("../src/app.js");
    app = await buildApp();
    await app.listen({ port: 0, host: "127.0.0.1" });
    const addr = app.server.address();
    url = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}/api/moov-app/speaking/pronunciation`;
});
afterAll(async () => {
    await app?.close();
    upstream?.closeAllConnections();
    await new Promise((ok) => upstream?.close(ok));
});
afterEach(() => {
    vi.restoreAllMocks();
    Object.assign(config.pronun, { url: "", key: "", deadlineMs: 12_000, longDeadlineMs: 50_000 });
    next = { status: 200, body: {} };
    seen = undefined;
});

/** Một cổng vừa đóng: gọi tới là ECONNREFUSED (cổng 1 bị fetch chặn sẵn, không ra lỗi mạng thật). */
async function closedPort() {
    const srv = createTcpServer();
    await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
    const port = (srv.address() as { port: number }).port;
    await new Promise((ok) => srv.close(ok));
    return `http://127.0.0.1:${port}`;
}

const on = () => Object.assign(config.pronun, { url: upstreamUrl, key: "svc-key" });

async function send(parts: { text?: string; language?: string; audio?: Uint8Array; audioField?: string; extraFile?: boolean } = {}) {
    const fd = new FormData();
    if (parts.text !== undefined) fd.set("text", parts.text);
    if (parts.language !== undefined) fd.set("language", parts.language);
    if (parts.audio) fd.set(parts.audioField ?? "audio", new Blob([parts.audio], { type: "audio/webm" }), "rec.webm");
    if (parts.extraFile) fd.append("audio2", new Blob([new Uint8Array(10)]), "b.webm");
    const res = await fetch(url, { method: "POST", headers: KEY, body: fd });
    return { status: res.status, body: await res.json() };
}
const ok = { text: "I like apples", language: "en", audio: new Uint8Array([1, 2, 3, 4]) };

describe("POST /api/moov-app/speaking/pronunciation", () => {
    it("chuyển câu + bản ghi base64 kèm khoá dịch vụ, trả đúng khuôn hợp đồng (bỏ trường thừa)", async () => {
        on();
        // meta.window_words: máy chấm ghi khi chấm theo cụm (từ 27/12), ngoài khuôn moov-app nên bỏ
        next = { status: 200, body: { ...RESULT, debug: "x", meta: { ...RESULT.meta, window_words: 10 }, words: RESULT.words.map((w) => ({ ...w, start_ms: 1 })) } };
        const r = await send(ok);
        expect(r.status).toBe(200);
        expect(r.body).toEqual(RESULT);
        expect(seen?.headers["x-pronun-key"]).toBe("svc-key");
        // phone_caps: mức chấm chặt âm user chốt 25/12 (máy chấm kẹp điểm âm đọc thành âm khác)
        // deadline_s: máy chấm thôi giữ lượt khi ai-service sắp hết chờ (giây còn chờ làm tròn xuống, trừ 1 giây đường truyền:
        // còn 11,99 giây → 10; máy CI nhanh tới mức còn trọn 12 giây → 11)
        const { deadline_s, ...rest } = seen!.body;
        expect(rest).toEqual({ text: "I like apples", audio_b64: Buffer.from([1, 2, 3, 4]).toString("base64"), phone_caps: [[-3, 70], [-5, 55]], window_words: 10 });
        expect([10, 11]).toContain(deadline_s);
    });

    it("gate key; kiểm đầu vào trước khi gọi máy chấm", async () => {
        on();
        const fd = new FormData();
        fd.set("text", "hi");
        expect((await fetch(url, { method: "POST", body: fd })).status).toBe(401);
        const json = await fetch(url, { method: "POST", headers: { ...KEY, "content-type": "application/json" }, body: "{}" });
        expect([json.status, (await json.json()).error.code]).toEqual([400, "INVALID_REQUEST"]);
        const bad: [Parameters<typeof send>[0], RegExp][] = [
            [{ ...ok, text: "  " }, /Thiếu text/],
            [{ ...ok, language: "vi" }, /tiếng Anh/],
            [{ text: ok.text, language: "en" }, /Thiếu file audio/],
            [{ ...ok, audioField: "file" }, /Thiếu file audio/],
            [{ ...ok, audio: new Uint8Array(2_000_001) }, /lớn hơn 2 MB/],
            [{ ...ok, extraFile: true }, /multipart không hợp lệ/],
        ];
        for (const [parts, msg] of bad) {
            const r = await send(parts);
            expect([r.status, r.body.error.code], JSON.stringify(r.body)).toEqual([400, "INVALID_REQUEST"]);
            expect(r.body.error.message).toMatch(msg);
        }
        // Câu quá dài là lỗi của câu giáo viên soạn (giống chữ số, từ lạ), không phải của bản ghi.
        const long = await send({ ...ok, text: "a".repeat(1001) });
        expect([long.status, long.body]).toEqual([400, { error: { code: "TEXT_NOT_SUPPORTED", message: "Bài đọc dài hơn 1.000 ký tự.", unsupported_words: [] } }]);
        expect(seen).toBeUndefined();
        // Đúng 1.000 ký tự (chữ có dấu tính một ký tự) và thiếu language (mặc định en) vẫn qua.
        next = { status: 200, body: RESULT };
        expect((await send({ text: "é".repeat(1000), audio: ok.audio })).status).toBe(200);
        expect((await send({ ...ok, audio: new Uint8Array(2_000_000) })).status).toBe(200);
    });

    it("thứ tự phần trong multipart không quan trọng; file quá 2 MB đứng trước các trường khác vẫn trả 400", async () => {
        on();
        next = { status: 200, body: RESULT };
        const post = async (fd: FormData) => {
            const res = await fetch(url, { method: "POST", headers: KEY, body: fd });
            return { status: res.status, body: await res.json() };
        };
        const first = new FormData();
        first.set("audio", new Blob([ok.audio]), "rec.wav");
        first.set("language", "en");
        first.set("text", ok.text);
        expect((await post(first)).status).toBe(200);
        expect(seen?.body.text).toBe(ok.text);
        const big = new FormData();
        big.set("audio", new Blob([new Uint8Array(2_500_000)]), "rec.wav");
        big.set("text", ok.text);
        big.set("language", "en");
        const r = await post(big);
        expect([r.status, r.body.error.code, r.body.error.message]).toEqual([400, "INVALID_REQUEST", "Bản ghi lớn hơn 2 MB."]);
    });

    it("bài đọc dài (> 200 ký tự hoặc > 60 từ): hạn chờ 50 giây, máy chấm nhận deadline_s 48; kết quả tới 150 từ", async () => {
        on();
        const words = (n: number) => Array.from({ length: n }, (_, i) => ({ text: `w${i}`, score: 80, error_type: "NONE", phonemes: [{ ipa: "w", score: 80 }] }));
        next = { status: 200, body: { ...RESULT, words: words(150) } };
        const passage = "Good morning everyone. ".repeat(10).trim(); // 229 ký tự, 30 từ
        const r = await send({ ...ok, text: passage });
        expect([r.status, r.body.words.length]).toEqual([200, 150]);
        expect([48, 49]).toContain(seen?.body.deadline_s); // 49 khi máy nhanh tới mức còn trọn 50 giây
        await send({ ...ok, text: "a ".repeat(61).trim() }); // 121 ký tự nhưng 61 từ
        expect([48, 49]).toContain(seen?.body.deadline_s);
        await send({ ...ok, text: "a ".repeat(60).trim() });
        expect([10, 11]).toContain(seen?.body.deadline_s);
        next = { status: 200, body: { ...RESULT, words: words(151) } };
        const over = await send({ ...ok, text: passage });
        expect([over.status, over.body.error.code]).toEqual([502, "AI_FAILED"]);
    });

    it("không log câu hay bản ghi của học sinh, ở mọi đường", async () => {
        on();
        const logged: unknown[] = [];
        for (const level of ["error", "warn", "info", "debug"] as const) vi.spyOn(logger, level).mockImplementation(((...args: unknown[]) => void logged.push(args)) as never);
        const audio = new TextEncoder().encode("SECRET-AUDIO-BYTES-0123456789");
        const parts = { text: "Secret sentence of the child", language: "en", audio };
        const runs: (typeof next)[] = [
            { status: 200, body: RESULT },
            { status: 422, body: { error: { code: "NO_SPEECH", message: "Máy chưa nghe thấy em đọc." } } },
            { status: 200, body: { ...RESULT, words: [{ text: "Secret sentence of the child", score: 500 }] } },
            { status: 500, body: { error: { code: "AI_FAILED", message: "Secret sentence of the child" } } },
            { status: 200, body: RESULT, delayMs: 2_500 },
        ];
        Object.assign(config.pronun, { deadlineMs: 200 });
        for (const run of runs) {
            next = run;
            await send(parts);
        }
        Object.assign(config.pronun, { url: await closedPort() });
        await send(parts);
        expect(logged.length).toBeGreaterThan(3);
        const dump = JSON.stringify(logged);
        expect(dump).not.toContain("Secret sentence");
        expect(dump).not.toContain("SECRET-AUDIO");
        expect(dump).not.toContain(Buffer.from(audio).toString("base64").slice(0, 16));
        expect(dump).toContain("ECONNREFUSED");
    });

    it("chưa cài máy chấm → 503 NOT_CONFIGURED", async () => {
        const r = await send(ok);
        expect([r.status, r.body.error.code]).toEqual([503, "NOT_CONFIGURED"]);
    });

    it("lỗi máy chấm: mã hợp đồng chuyển nguyên, còn lại 502 AI_FAILED", async () => {
        on();
        const cases: [number, unknown, number, string][] = [
            [400, { error: { code: "INVALID_REQUEST", message: "Bản ghi dài hơn 15 giây." } }, 400, "INVALID_REQUEST"],
            [400, { error: { code: "TEXT_NOT_SUPPORTED", message: "Câu có chữ số: hãy viết số bằng chữ.", unsupported_words: ["3"] } }, 400, "TEXT_NOT_SUPPORTED"],
            [422, { error: { code: "NO_SPEECH", message: "Máy chưa nghe thấy em đọc." } }, 422, "NO_SPEECH"],
            [422, { error: { code: "AUDIO_UNREADABLE", message: "Không đọc được bản ghi." } }, 422, "AUDIO_UNREADABLE"],
            [422, { error: { code: "OFF_SCRIPT", message: "Em đọc thiếu nhiều từ quá." } }, 422, "OFF_SCRIPT"],
            [429, { error: { code: "BUSY", message: "Máy chấm đang bận." } }, 429, "BUSY"],
            [401, { error: { code: "UNAUTHORIZED", message: "Sai khoá." } }, 502, "AI_FAILED"],
            [500, { error: { code: "AI_FAILED", message: "lỗi" } }, 502, "AI_FAILED"],
            [422, { error: { code: "WEIRD", message: "?" } }, 502, "AI_FAILED"],
            [200, "not json", 502, "AI_FAILED"],
            [200, { ...RESULT, score: 101 }, 502, "AI_FAILED"],
            [200, { ...RESULT, words: [] }, 502, "AI_FAILED"],
        ];
        for (const [status, body, want, code] of cases) {
            next = { status, body };
            const r = await send(ok);
            expect([r.status, r.body.error?.code], JSON.stringify(body)).toEqual([want, code]);
            if (want < 500) expect(r.body.error.message).toBe((body as { error: { message: string } }).error.message);
        }
    });

    it("TEXT_NOT_SUPPORTED giữ danh sách từ không chấm được (chỉ chuỗi, ≤ 20 từ, mỗi từ ≤ 50 ký tự); mã khác không có trường này", async () => {
        on();
        next = { status: 400, body: { error: { code: "TEXT_NOT_SUPPORTED", message: "Câu có từ máy chưa biết cách đọc: khanh.", unsupported_words: ["Khanh", 7, "x".repeat(60), ...Array(30).fill("w")] } } };
        const r = await send(ok);
        expect(r.body.error.unsupported_words).toEqual(["Khanh", "x".repeat(50), ...Array(18).fill("w")]);
        next = { status: 400, body: { error: { code: "TEXT_NOT_SUPPORTED", message: "Câu không có từ tiếng Anh nào." } } };
        expect((await send(ok)).body.error).toEqual({ code: "TEXT_NOT_SUPPORTED", message: "Câu không có từ tiếng Anh nào.", unsupported_words: [] });
        next = { status: 422, body: { error: { code: "NO_SPEECH", message: "Không nghe thấy.", unsupported_words: ["a"] } } };
        expect((await send(ok)).body.error).toEqual({ code: "NO_SPEECH", message: "Không nghe thấy." });
    });

    describe("kiểm câu lúc soạn: POST …/pronunciation/check", () => {
        const check = async (body: unknown, headers: Record<string, string> = KEY) => {
            const res = await fetch(`${url}/check`, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
            return { status: res.status, body: await res.json() };
        };

        it("hỏi máy chấm POST /check, trả đúng khuôn", async () => {
            on();
            next = { status: 200, body: { supported: false, message: "Câu có từ máy chưa biết cách đọc: khanh.", unsupported_words: ["Khanh"], extra: 1 } };
            const r = await check({ text: "  Khanh likes apples ", language: "en" });
            expect(r).toEqual({ status: 200, body: { supported: false, message: "Câu có từ máy chưa biết cách đọc: khanh.", unsupported_words: ["Khanh"] } });
            expect([seen?.path, seen?.headers["x-pronun-key"], seen?.body]).toEqual(["/check", "svc-key", { text: "Khanh likes apples" }]);
            next = { status: 200, body: { supported: true, message: null, unsupported_words: [] } };
            expect((await check({ text: "I like apples" })).body).toEqual({ supported: true, message: null, unsupported_words: [] });
            // máy chấm cắt theo ký tự (emoji = 1), TypeBox đếm UTF-16 (emoji = 2): cắt lại chứ không trả 502
            next = { status: 200, body: { supported: false, message: "🍎".repeat(150), unsupported_words: ["3" + "🍎".repeat(49), ...Array(25).fill("w")] } };
            const emoji = await check({ text: "I have 3🍎" });
            expect([emoji.status, emoji.body.unsupported_words[0], emoji.body.unsupported_words.length, emoji.body.message.length]).toEqual([200, "3" + "🍎".repeat(24), 20, 200]);
            next = { status: 400, body: { error: { code: "INVALID_REQUEST", message: "Cần JSON {text} hợp lệ." } } };
            expect(await check({ text: "hi" })).toEqual({ status: 400, body: { error: { code: "INVALID_REQUEST", message: "Cần JSON {text} hợp lệ." } } });
        });

        it("kiểm đầu vào; bài quá 1.000 ký tự trả ngay không gọi máy chấm; chưa cài → 503; máy chấm lỗi → 502", async () => {
            expect((await check({ text: "hi" }, {})).status).toBe(401);
            for (const body of [{}, { text: 5 }, { text: "x".repeat(2001) }, { text: "  " }, { text: "hi", language: "vi" }]) {
                const r = await check(body);
                expect([r.status, r.body.error.code], JSON.stringify(body)).toEqual([400, "INVALID_REQUEST"]);
            }
            expect(await check({ text: "a ".repeat(501) })).toEqual({ status: 200, body: { supported: false, message: "Bài đọc dài hơn 1.000 ký tự.", unsupported_words: [] } });
            expect(seen).toBeUndefined();
            const off = await check({ text: "hi" });
            expect([off.status, off.body.error.code]).toEqual([503, "NOT_CONFIGURED"]);
            on();
            for (const bad of [{ status: 200, body: { supported: "yes" } }, { status: 500, body: {} }]) {
                next = bad;
                const r = await check({ text: "hi" });
                expect([r.status, r.body.error.code]).toEqual([502, "AI_FAILED"]);
            }
        });
    });

    it("máy chấm không trả lời kịp hoặc tắt → 502 AI_FAILED", async () => {
        on();
        Object.assign(config.pronun, { deadlineMs: 200 });
        next = { status: 200, body: RESULT, delayMs: 2_500 }; // hạn tối thiểu 1 giây
        const slow = await send(ok);
        expect([slow.status, slow.body.error.code]).toEqual([502, "AI_FAILED"]);
        Object.assign(config.pronun, { url: await closedPort(), deadlineMs: 2_000 });
        const down = await send(ok);
        expect([down.status, down.body.error.code]).toEqual([502, "AI_FAILED"]);
    });
});

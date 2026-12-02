import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { generateActivity, GENERATION_INVALID, toActivity, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";
import { codeTextProblem, normalizeOutput } from "../src/evaluation/code-text.js";

/**
 * CODE_TEXT: lời giải mẫu phải chạy đúng mọi test trước khi trả (hợp đồng V2 trang 13). Test chạy THẬT Pyodide 0.29.3 và
 * QuickJS 0.32.0 (CODE_RUNNER_URL=inline trong test/setup.ts); phần cách ly (giết lệnh lặp vô hạn, env rỗng) chạy qua server.
 */
const input: ActivityGenerateRequestT = {
    requested_type: "CODE_TEXT", lesson_kind: "STANDARD", instruction_language: "vi", content_language: "en",
    topic: "Loops", source: null, instructions: null, points: 10, section: null,
};
const content = (over: Record<string, unknown> = {}) => ({
    language: "PYTHON" as const,
    starterCode: "n = int(input())\n# viết code của em ở đây\n",
    timeLimitSeconds: 2,
    tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "10", expected: "55" }],
    sampleSolution: "n = int(input())\nprint(n * (n + 1) // 2)\n",
    ...over,
});

describe("so đầu ra như moov-app (normalizeOutput)", () => {
    it("bỏ khác biệt xuống dòng, khoảng trắng cuối dòng và cuối bài; giữ khoảng trắng đầu dòng và NBSP", () => {
        expect(normalizeOutput("6\r\n")).toBe("6");
        expect(normalizeOutput("1 2 \t\n3\v\n\n")).toBe("1 2\n3");
        expect(normalizeOutput("  x")).toBe("  x");
        expect(normalizeOutput("x ")).toBe("x ");
    });
});

describe("chạy lời giải mẫu", () => {
    it("Python và JavaScript đúng mọi test → đạt", async () => {
        expect(await codeTextProblem(content())).toBeNull();
        const js = content({ language: "JAVASCRIPT", starterCode: "const n = Number(readline());\n// viết code của em ở đây\n", sampleSolution: "const n = Number(readline());\nconsole.log(n * (n + 1) / 2);\n" });
        expect(await codeTextProblem(js)).toBeNull();
    });

    it("sai đáp số, lỗi khi chạy, mã khởi đầu đã giải sẵn hay lỗi cú pháp → lý do cụ thể cho model sửa", async () => {
        expect(await codeTextProblem(content({ tests: [{ id: "t1", input: "3", expected: "7" }] }))).toMatch(/t1 \(input "3"\) expected "7" but printed "6\\n"/);
        expect(await codeTextProblem(content({ sampleSolution: "n = int(input())\nprint(m)\n" }))).toMatch(/raised "NameError: name 'm' is not defined"/);
        // JS kiểu Node → nhắc dùng readline() (eval 2026-12-02: model dùng require 2 lượt liền).
        const node = content({ language: "JAVASCRIPT", starterCode: "", sampleSolution: "const rl = require('readline');\n" });
        expect(await codeTextProblem(node)).toMatch(/read each input line with readline\(\)/);
        expect(await codeTextProblem(content({ starterCode: "n = int(input())\nprint(n * (n + 1) // 2)\n" }))).toMatch(/starterCode already solves every test/);
        expect(await codeTextProblem(content({ starterCode: "def tong(n):\n    # viết code ở đây\n" }))).toMatch(/starterCode does not run: "IndentationError/);
    });

    it("AI viết lời giải sai 2 lần → 422, không trả bài có lời giải sai", async () => {
        const gateway = await import("../src/llm/gateway.js");
        const llm = vi.spyOn(gateway, "streamChat");
        const calls = llm.mock.calls.length;
        await expect(generateActivity({ ...input, instructions: "[wrong-solution]" })).rejects.toMatchObject({ status: 422, body: { error: GENERATION_INVALID } });
        expect(llm.mock.calls.length - calls).toBe(2);
        expect(String(llm.mock.calls.at(-1)?.[0].messages.at(-1)?.content)).toMatch(/expected "6" but printed "3\\n"/);
        const { activity } = await generateActivity(input);
        expect(activity.content).toMatchObject({ tests: [{ id: "t1" }, { id: "t2" }, { id: "t3", hidden: true }] });
    });

    it("kiểm cấu trúc trước khi chạy: ngôn ngữ, giờ chạy, test ẩn hết, đầu vào trùng", () => {
        const raw = { title: "Tổng", task: "Read n.", language: "PYTHON", starterCode: "", timeLimitSeconds: 2, sampleSolution: "print(1)", explanation: "Giải thích.", tests: [{ input: "1", expected: "1" }] };
        expect(() => toActivity(input, { ...raw, language: "C++" })).toThrow(/language must be/);
        expect(() => toActivity(input, { ...raw, timeLimitSeconds: 11 })).toThrow(/timeLimitSeconds must be an integer 1-10/);
        expect(() => toActivity(input, { ...raw, tests: [{ input: "1", expected: "1", hidden: true }] })).toThrow(/at least one test must be visible/);
        expect(() => toActivity(input, { ...raw, tests: [{ input: "1", expected: "1" }, { input: "1 ", expected: "1" }] })).toThrow(/tests input must not repeat/);
        expect(() => toActivity(input, { ...raw, sampleSolution: "  " })).toThrow(/sampleSolution must be a non-empty string/);
        // Thụt lề là cú pháp: code giữ nguyên, không trim.
        expect(toActivity(input, { ...raw, sampleSolution: "for i in range(1):\n    print(1)\n" }).content.sampleSolution).toBe("for i in range(1):\n    print(1)\n");
    });
});

describe("container code-runner (server + tiến trình con)", () => {
    it("chạy được, giết lệnh lặp vô hạn đúng hạn, code không thấy biến môi trường", { timeout: 60_000 }, async () => {
        const port = 18_000 + Math.floor(Math.random() * 1000);
        const server = spawn("npx", ["tsx", "src/runner/server.ts"], { env: { ...process.env, PORT: String(port), SECRET_FOR_TEST: "leak-me" }, stdio: "ignore" });
        try {
            const url = `http://127.0.0.1:${port}`;
            for (let i = 0; i < 100 && !(await fetch(`${url}/healthz`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 200));
            const run = async (job: object) => (await (await fetch(`${url}/run`, { method: "POST", body: JSON.stringify(job) })).json()) as { results: ({ output: string; error: string | null; timedOut: boolean } | null)[][] };

            const loop = await run({ language: "PYTHON", timeLimitMs: 1000, programs: ["while True:\n    pass", "print(1)"], inputs: ["1", "2"] });
            expect(loop.results).toEqual([[{ output: "", error: "time limit exceeded", timedOut: true }, null], [null, null]]);

            const env = await run({ language: "PYTHON", timeLimitMs: 2000, programs: ["import js\nprint(js.process.env.SECRET_FOR_TEST)"], inputs: [""] });
            expect(env.results[0]![0]!.output).not.toContain("leak-me");

            const js = await run({ language: "JAVASCRIPT", timeLimitMs: 500, programs: ["console.log(Number(readline()) * 2)", "while (true) {}"], inputs: ["21"] });
            expect(js.results[0]![0]).toEqual({ output: "42\n", error: null, timedOut: false });
            expect(js.results[1]![0]).toMatchObject({ timedOut: true });

            expect((await fetch(`${url}/run`, { method: "POST", body: '{"language":"RUBY"}' })).status).toBe(400);
        } finally {
            server.kill();
        }
    });
});

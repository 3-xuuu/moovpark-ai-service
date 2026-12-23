import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { generateActivity, GENERATION_INVALID, toActivity, type ActivityGenerateRequestT } from "../src/evaluation/activity-generate.js";
import { codeTextProblem, normalizeOutput } from "../src/evaluation/code-text.js";

/**
 * CODE_TEXT: lời giải mẫu phải chạy đúng mọi test trước khi trả (hợp đồng V2 trang 13). Test chạy THẬT Pyodide 0.29.3 và
 * QuickJS 0.32.0 (CODE_RUNNER_URL=inline trong test/setup.ts); phần cách ly (giết lệnh lặp vô hạn, env rỗng) chạy qua server.
 */
const input: ActivityGenerateRequestT = {
    requested_type: "CODE_TEXT", lesson_kind: "STANDARD", instruction_language: "vi", content_language: "vi",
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
        expect(await codeTextProblem(content({ tests: [{ id: "t1", input: "3", expected: "7" }] }))).toMatch(/t1 \(input "3"\) expected "7" but printed "6"/);
        expect(await codeTextProblem(content({ sampleSolution: "n = int(input())\nprint(m)\n" }))).toMatch(/raised "NameError: name 'm' is not defined"/);
        // JS kiểu Node → nhắc dùng readline() (eval 2026-12-02: model dùng require 2 lượt liền).
        const node = content({ language: "JAVASCRIPT", starterCode: "", sampleSolution: "const rl = require('readline');\n" });
        expect(await codeTextProblem(node)).toMatch(/read each input line with readline\(\)/);
        expect(await codeTextProblem(content({ starterCode: "n = int(input())\nprint(n * (n + 1) // 2)\n" }))).toMatch(/starterCode already solves every test/);
        expect(await codeTextProblem(content({ starterCode: "def tong(n):\n    # viết code ở đây\n" }))).toMatch(/starterCode does not run: "IndentationError/);
    });

    it("lượt cuối nhận expected chạy đúng, sửa output cấu trúc; lệch quá nửa vẫn báo lỗi", async () => {
        const tests = () => [
            { id: "t1", input: "3", expected: "6" },
            { id: "t2", input: "10", expected: "56" },
            { id: "t3", input: "4", expected: "10" },
            { id: "t4", input: "100", expected: "5050" },
        ];
        const prompt = (example: string) => [{ type: "TEXT", markdown: `Read n and print 1 + 2 + ... + n.\n\nExample: input \`10\`, output ${example}.` }];
        // Lượt 1 (không trust): vẫn bắt AI sửa.
        expect(await codeTextProblem(content({ tests: tests(), prompt: prompt("`56`") }))).toMatch(/t2 \(input "10"\) expected "56" but printed "55"/);
        const ok = content({ tests: tests(), prompt: prompt("`56`") });
        expect(await codeTextProblem(ok, undefined, true)).toBeNull();
        expect(ok.tests.map((t) => t.expected)).toEqual(["6", "55", "10", "5050"]);
        expect(ok.prompt[0]!.markdown).toMatch(/output `55`\.$/);
        // Trust thay output trong ví dụ theo span đã parse, kể cả output cũ không phải số.
        const stuck = content({ tests: tests(), prompt: prompt("fifty-six") });
        expect(await codeTextProblem(stuck, undefined, true)).toBeNull();
        expect(stuck.tests[1]!.expected).toBe("55");
        expect(stuck.prompt[0]!.markdown).toMatch(/output fifty-six\.$/);
        // Lệch quá nửa: lời giải có thể hiểu sai đề.
        const most = tests().map((t, i) => (i < 3 ? { ...t, expected: `${t.expected}0` } : t));
        expect(await codeTextProblem(content({ tests: most, prompt: prompt("`560`") }), undefined, true)).toMatch(/must pass every test/);
    });

    it("ví dụ trong đề phải đúng output của test cùng đầu vào", async () => {
        const reverse = (example: string) => content({
            starterCode: "",
            sampleSolution: "print(' '.join(w[::-1] for w in input().split()))\n",
            tests: [{ id: "t1", input: "hello world", expected: "olleh dlrow" }, { id: "t2", input: "python coding", expected: "nohtyp gnidoc" }],
            prompt: [{ type: "TEXT", markdown: `Reverse each word.\n\nExample:\nInput:\npython coding\nOutput:\n${example}` }],
        });
        expect(await codeTextProblem(reverse("nohtyp gnidoc"))).toBeNull();
        expect(await codeTextProblem(reverse("nhtyp gnidoc"))).toContain('in "task", the example with input "python coding" shows the output "nhtyp gnidoc" but the sample solution prints "nohtyp gnidoc"; change that example\'s output to exactly "nohtyp gnidoc"');
        // Đầu vào trùng chữ trong câu văn hay giới hạn của đề không phải ví dụ (eval 2026-12-02: test "single" vs "a single line").
        const prose = content({
            starterCode: "",
            sampleSolution: "print(input()[::-1])\n",
            tests: [{ id: "t1", input: "single", expected: "elgnis" }, { id: "t2", input: "1000", expected: "0001" }],
            prompt: [{ type: "TEXT", markdown: "Read a single line (at most 1000 characters) and print it reversed." }],
        });
        expect(await codeTextProblem(prose)).toBeNull();
    });

    it("không nhầm chữ được nhấn mạnh trong câu văn thành ví dụ", async () => {
        const c = content({
            starterCode: "",
            sampleSolution: "print(input()[::-1])\n",
            tests: [{ id: "t1", input: "single", expected: "elgnis" }, { id: "t2", input: "ab", expected: "ba" }],
            prompt: [{ type: "TEXT", markdown: "Read a *single* line and print it reversed." }],
        });
        expect(await codeTextProblem(c)).toBeNull();
    });

    it("kiểm ví dụ đầu vào một ký tự theo nhãn Input, tránh nhầm giới hạn và output khác", async () => {
        const wrong = content({
            tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "10", expected: "55" }],
            prompt: [{ type: "TEXT", markdown: "Read n and print 1 + 2 + ... + n.\n\nExample:\nInput: 3\nOutput: 7" }],
        });
        expect(await codeTextProblem(wrong)).toContain('in "task", the example with input "3" shows the output "7" but the sample solution prints "6"; change that example\'s output to exactly "6"');

        const correct = content({
            tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "10", expected: "55" }],
            prompt: [{ type: "TEXT", markdown: "Read n and print 1 + 2 + ... + n.\n\nExample:\nInput: 3\nOutput: 6" }],
        });
        expect(await codeTextProblem(correct)).toBeNull();

        const limits = content({
            tests: [{ id: "t1", input: "1", expected: "1" }, { id: "t2", input: "3", expected: "6" }],
            prompt: [{ type: "TEXT", markdown: "Range: 1.\nExample: input `3`, output `6`." }],
        });
        expect(await codeTextProblem(limits)).toBeNull();

        const emptyInput = content({
            starterCode: "",
            sampleSolution: "import sys\nprint(len(sys.stdin.read().split()))\n",
            tests: [{ id: "t1", input: "", expected: "0" }, { id: "t2", input: "a b", expected: "2" }],
            prompt: [{ type: "TEXT", markdown: "Count the words.\n\nExample:\nInput: a b\nOutput: 2" }],
        });
        expect(await codeTextProblem(emptyInput)).toBeNull();

        const underscoreLabel = content({
            tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "10", expected: "55" }],
            prompt: [{ type: "TEXT", markdown: "Read n and print 1 + 2 + ... + n.\n\n__Input__: 3\n__Output__: 7" }],
        });
        expect(await codeTextProblem(underscoreLabel)).toContain('in "task", the example with input "3"');

        const otherOutput = content({
            tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "6", expected: "21" }],
            prompt: [{ type: "TEXT", markdown: "Read n and print 1 + 2 + ... + n.\n\nExample:\nInput: 3\nOutput: 6" }],
        });
        expect(await codeTextProblem(otherOutput)).toBeNull();

        const trusted = content({
            tests: [{ id: "t1", input: "3", expected: "7" }, { id: "t2", input: "10", expected: "55" }, { id: "t3", input: "4", expected: "10" }, { id: "t4", input: "100", expected: "5050" }],
            prompt: [{ type: "TEXT", markdown: "Read n and print 1 + 2 + ... + n.\n\nExample:\nInput: 3\nOutput: 7" }],
        });
        expect(await codeTextProblem(trusted, undefined, true)).toBeNull();
        expect(trusted.tests[0]!.expected).toBe("6");
        expect(trusted.prompt[0]!.markdown).toMatch(/Output: 6$/);
    });

    it("nhận đầu vào một ký tự được nhấn mạnh hoặc theo sau bởi nhãn Output", async () => {
        const example = (markdown: string) => content({
            tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "10", expected: "55" }],
            prompt: [{ type: "TEXT", markdown }],
        });
        expect(await codeTextProblem(example("Input: _3_\nOutput: 7"))).toContain('in "task", the example with input "3"');
        expect(await codeTextProblem(example("Input: 3, Output: 7"))).toContain('in "task", the example with input "3"');
        expect(await codeTextProblem(example("Input: 3, Output: 6"))).toBeNull();
    });

    it("chấp nhận output có phần giải thích sau đáp án", async () => {
        const c = content({
            tests: [{ id: "t1", input: "3", expected: "6" }],
            prompt: [{ type: "TEXT", markdown: "**Đầu vào:** 3\n**Đầu ra:** 6 (vì 1 + 2 + 3 = 6)" }],
        });
        const markdown = c.prompt[0]!.markdown;
        expect(await codeTextProblem(c)).toBeNull();
        expect(await codeTextProblem(c, undefined, true)).toBeNull();
        expect(c.prompt[0]!.markdown).toBe(markdown);
    });

    it("dừng output cùng dòng ở mọi nhãn để chỉ sửa đúng ví dụ sai", async () => {
        const tests = [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "4", expected: "10" }];
        const markdown = "Input: 3, Output: 6; Input: 4, Output: 10";
        const correct = content({ tests, prompt: [{ type: "TEXT", markdown }] });
        expect(await codeTextProblem(correct)).toBeNull();

        const wrong = content({ tests, prompt: [{ type: "TEXT", markdown: "Input: 3, Output: 7; Input: 4, Output: 10" }] });
        expect(await codeTextProblem(wrong, undefined, true)).toBeNull();
        expect(wrong.prompt[0]!.markdown).toBe("Input: 3, Output: 6; Input: 4, Output: 10");
    });

    it("kết thúc output nhiều dòng tại Ví dụ có số và chỉ sửa ví dụ sai", async () => {
        const tests = [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "4", expected: "10" }];
        const correctText = "Ví dụ 1:\nĐầu vào:\n3\nĐầu ra:\n6\nVí dụ 2:\nĐầu vào:\n4\nĐầu ra:\n10";
        const correct = content({ tests, prompt: [{ type: "TEXT", markdown: correctText }] });
        expect(await codeTextProblem(correct)).toBeNull();
        expect(await codeTextProblem(correct, undefined, true)).toBeNull();
        expect(correct.prompt[0]!.markdown).toBe(correctText);

        const wrong = content({
            tests,
            prompt: [{ type: "TEXT", markdown: "Ví dụ 1:\nĐầu vào:\n3\nĐầu ra:\n7\nVí dụ 2:\nĐầu vào:\n4\nĐầu ra:\n10" }],
        });
        expect(await codeTextProblem(wrong, undefined, true)).toBeNull();
        expect(wrong.prompt[0]!.markdown).toBe("Ví dụ 1:\nĐầu vào:\n3\nĐầu ra:\n6\nVí dụ 2:\nĐầu vào:\n4\nĐầu ra:\n10");
    });

    it("chấp nhận output nhiều dòng bị parser dừng ở dòng note", async () => {
        const markdown = "Input: x\nOutput:\nhello\nnote";
        const c = content({
            starterCode: "",
            sampleSolution: "s = input()\nprint('hello')\nprint('note')\n",
            tests: [{ id: "t1", input: "x", expected: "hello\nnote" }, { id: "t2", input: "y", expected: "hello\nnote" }],
            prompt: [{ type: "TEXT", markdown }],
        });
        expect(await codeTextProblem(c)).toBeNull();
        expect(await codeTextProblem(c, undefined, true)).toBeNull();
        expect(c.prompt[0]!.markdown).toBe(markdown);
    });

    it("chấp nhận dấu chấm cuối output trong code fence", async () => {
        const c = content({
            starterCode: "",
            tests: [{ id: "t1", input: "5", expected: "15" }],
            prompt: [{ type: "TEXT", markdown: "Input: 5\nOutput:\n```\n15.\n```" }],
        });
        expect(await codeTextProblem(c)).toBeNull();
    });

    it("không tìm output xuyên qua nhãn Input của ví dụ kế tiếp", async () => {
        const c = content({
            tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "6", expected: "21" }],
            prompt: [{ type: "TEXT", markdown: "Input: 3\nOutput: 7\n\nInput: 6\nOutput: 21" }],
        });
        expect(await codeTextProblem(c)).toContain('in "task", the example with input "3"');
    });

    it("sửa mọi ví dụ trùng đầu vào khi tin kết quả chạy", async () => {
        const c = content({
            tests: [{ id: "t1", input: "3", expected: "7" }, { id: "t2", input: "10", expected: "55" }, { id: "t3", input: "4", expected: "10" }, { id: "t4", input: "100", expected: "5050" }],
            prompt: [{ type: "TEXT", markdown: "Example:\nInput: 3\nOutput: 7\n\nAnother example:\nInput: 3\nOutput: 7" }],
        });
        expect(await codeTextProblem(c, undefined, true)).toBeNull();
        expect(c.prompt[0]!.markdown).toBe("Example:\nInput: 3\nOutput: 6\n\nAnother example:\nInput: 3\nOutput: 6");
    });

    it("nhận diện nhãn Markdown, ranh giới nhãn và dấu phân cách cho ví dụ", async () => {
        const boldSingle = content({
            tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "10", expected: "55" }],
            prompt: [{ type: "TEXT", markdown: "**Input:** 3\n**Output:** 7" }],
        });
        expect(await codeTextProblem(boldSingle)).toContain('in "task", the example with input "3"');
        const boldValue = content({
            tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "10", expected: "55" }],
            prompt: [{ type: "TEXT", markdown: "Input: **3**\nOutput: 7" }],
        });
        expect(await codeTextProblem(boldValue)).toContain('in "task", the example with input "3"');

        const reverse = content({
            starterCode: "",
            sampleSolution: "print(' '.join(w[::-1] for w in input().split()))\n",
            tests: [{ id: "t1", input: "hello world", expected: "olleh dlrow" }, { id: "t2", input: "python coding", expected: "nohtyp gnidoc" }],
            prompt: [{ type: "TEXT", markdown: "Reverse each word.\n\n**Input:** hello world\n**Output:** dlrow olleh" }],
        });
        expect(await codeTextProblem(reverse)).toContain('in "task", the example with input "hello world"');

        const reinput = content({
            prompt: [{ type: "TEXT", markdown: "Read n.\nReinput: 3\n\nExample: input `10`, output `55`." }],
        });
        expect(await codeTextProblem(reinput)).toBeNull();

        const list = content({
            starterCode: "",
            sampleSolution: "print(input())\n",
            tests: [{ id: "t1", input: "1", expected: "1" }, { id: "t2", input: "2", expected: "2" }],
            prompt: [{ type: "TEXT", markdown: "Input: 1, 2 or 3 are allowed.\n\nExample:\nInput: 2\nOutput: 2" }],
        });
        expect(await codeTextProblem(list)).toBeNull();
    });

    it("xét một ký tự Unicode theo code point và tin ví dụ đã có output đúng", async () => {
        const identity = (prompt: string) => content({
            starterCode: "",
            sampleSolution: "print(input())\n",
            tests: [{ id: "t1", input: "😀", expected: "😀" }, { id: "t2", input: "ab", expected: "ab" }],
            prompt: [{ type: "TEXT", markdown: prompt }],
        });
        expect(await codeTextProblem(identity("Send 😀 to start.\n\nExample:\nInput: ab\nOutput: ab"))).toBeNull();
        expect(await codeTextProblem(identity("Input: 😀\nOutput: x\n\nExample:\nInput: ab\nOutput: ab"))).toContain('in "task", the example with input "😀"');

        const trusted = content({
            tests: [{ id: "t1", input: "3", expected: "7" }, { id: "t2", input: "10", expected: "55" }, { id: "t3", input: "4", expected: "10" }, { id: "t4", input: "100", expected: "5050" }],
            prompt: [{ type: "TEXT", markdown: "Read n and print 1 + 2 + ... + n.\n\nExample:\nInput: 3\nOutput: 6" }],
        });
        const markdown = trusted.prompt[0]!.markdown;
        expect(await codeTextProblem(trusted, undefined, true)).toBeNull();
        expect(trusted.tests[0]!.expected).toBe("6");
        expect(trusted.prompt[0]!.markdown).toBe(markdown);

        // Output sai cũ ("10") nằm ở ví dụ khác phía sau: không được sửa nhầm ví dụ của đầu vào 4, vì ví dụ của 3 đúng sẵn và gần hơn.
        const nearest = content({
            tests: [{ id: "t1", input: "3", expected: "10" }, { id: "t2", input: "10", expected: "55" }, { id: "t3", input: "4", expected: "10" }, { id: "t4", input: "100", expected: "5050" }],
            prompt: [{ type: "TEXT", markdown: "Read n and print 1 + 2 + ... + n.\n\nExample:\nInput: 3\nOutput: 6\n\nInput: 4\nOutput: 10" }],
        });
        const before = nearest.prompt[0]!.markdown;
        expect(await codeTextProblem(nearest, undefined, true)).toBeNull();
        expect(nearest.tests[0]!.expected).toBe("6");
        expect(nearest.prompt[0]!.markdown).toBe(before);
    });

    it("đếm ký tự Unicode theo code point khi tìm ví dụ", async () => {
        const c = content({
            starterCode: "",
            sampleSolution: "print(input())\n",
            tests: [{ id: "t1", input: "😀", expected: "😀" }, { id: "t2", input: "ab", expected: "ab" }],
            prompt: [{ type: "TEXT", markdown: "Range: 😀\n\nExample:\nInput: ab\nOutput: ab" }],
        });
        expect(await codeTextProblem(c)).toBeNull();
    });

    it("chấp nhận output thực tế rỗng khi tin kết quả chạy", async () => {
        const c = content({
            starterCode: "",
            sampleSolution: "s = input()\nprint(s if s != 'none' else '')\n",
            tests: [{ id: "t1", input: "none", expected: "zero" }, { id: "t2", input: "ab", expected: "ab" }, { id: "t3", input: "cd", expected: "cd" }],
            prompt: [{ type: "TEXT", markdown: "Echo the line.\n\nExample:\nInput: ab\nOutput: ab" }],
        });
        expect(await codeTextProblem(c, undefined, true)).toBeNull();
        expect(c.tests[0]!.expected).toBe("");
    });

    it("chữ input trong câu giữa đầu vào và output không cắt cửa sổ tìm output", async () => {
        const reverse = content({
            starterCode: "",
            sampleSolution: "print(' '.join(w[::-1] for w in input().split()))\n",
            tests: [{ id: "t1", input: "hello world", expected: "olleh dlrow" }, { id: "t2", input: "ab", expected: "ba" }],
            prompt: [{ type: "TEXT", markdown: "Reverse each word.\n\nExample:\n```\nhello world\n```\nOutput (for the input above):\n```\nolleh dlrow\n```" }],
        });
        expect(await codeTextProblem(reverse)).toBeNull();
    });

    it("chỉ kiểm tra ví dụ có nhãn cấu trúc, kể cả dạng inline và code fence", async () => {
        const check = (markdown: string, tests: { id: string; input: string; expected: string }[], sampleSolution: string) =>
            codeTextProblem(content({ starterCode: "", tests, sampleSolution, prompt: [{ type: "TEXT", markdown }] }));
        const sumTests = [{ id: "t1", input: "3", expected: "6" }];
        const sumCode = "n = int(input())\nprint(n * (n + 1) // 2)\n";
        for (const markdown of [
            "Example:\nInput: 3\nOutput: 6",
            "Example: input `3`, output `6`.",
            "Input: 3, Output: 6",
        ]) {
            const tests = markdown.includes("10") ? [{ id: "t1", input: "10", expected: "55" }] : sumTests;
            expect(await check(markdown, tests, sumCode)).toBeNull();
        }

        expect(await check(
            "Input:\nhello\nOutput:\nhello\nHELLO",
            [{ id: "t1", input: "hello", expected: "hello\nHELLO" }, { id: "t2", input: "HELLO", expected: "HELLO\nHELLO" }],
            "s = input()\nprint(s)\nprint(s.upper())\n",
        )).toBeNull();
        expect(await check(
            "Input:\n```\n5\n1 2 3 4 5\n```\nOutput:\n```\n5\n```",
            [{ id: "t1", input: "5\n1 2 3 4 5", expected: "5" }],
            "import sys\nprint(max(map(int, sys.stdin.read().split())))\n",
        )).toBeNull();
    });

    it("đọc fence ngay sau nhãn, kiểm tra và sửa đúng nội dung, giữ nguyên hàng rào", async () => {
        const tests = [{ id: "t1", input: "10", expected: "55" }, { id: "t2", input: "3", expected: "6" }];
        const fenced = (output: string) => ["**Input:**", "```", "10", "```", "**Output:**", "```text", output, "```"].join("\n");
        const correct = content({ starterCode: "", tests, sampleSolution: "n=int(input())\nprint(n*(n+1)//2)\n", prompt: [{ type: "TEXT", markdown: fenced("55") }] });
        expect(await codeTextProblem(correct)).toBeNull();

        const wrong = content({ starterCode: "", tests, sampleSolution: "n=int(input())\nprint(n*(n+1)//2)\n", prompt: [{ type: "TEXT", markdown: fenced("54") }] });
        expect(await codeTextProblem(wrong)).toContain('shows the output "54" but the sample solution prints "55"');

        const trusted = content({ starterCode: "", tests, sampleSolution: "n=int(input())\nprint(n*(n+1)//2)\n", prompt: [{ type: "TEXT", markdown: fenced("54") }] });
        expect(await codeTextProblem(trusted, undefined, true)).toBeNull();
        expect(trusted.prompt[0]!.markdown).toBe(fenced("55"));
    });

    it("đọc fence sau nhãn cùng dòng và giữ nguyên khoảng trắng của output nhiều dòng", async () => {
        const check = (markdown: string, tests: { id: string; input: string; expected: string }[], sampleSolution: string, trust = false, starterCode = "") =>
            codeTextProblem(content({ starterCode, tests, sampleSolution, prompt: [{ type: "TEXT", markdown }] }), undefined, trust);
        expect(await check("Input: 4\nOutput:\n```\n10\n```", [{ id: "t1", input: "4", expected: "10" }], "print(int(input()) + 6)\n")).toBeNull();
        expect(await check("Input: 4\nOutput:\n```\n11\n```", [{ id: "t1", input: "4", expected: "10" }], "print(int(input()) + 6)\n")).toContain('shows the output "11"');

        const tests = [{ id: "t1", input: "2", expected: " *\n***" }, { id: "t2", input: "3", expected: "  *\n ***\n*****" }];
        const triangle = "n = int(input())\nfor i in range(1, n + 1):\n    print(' ' * (n - i) + '*' * (2 * i - 1))\n";
        expect(await check("Input: 2\nOutput:\n```\n *\n***\n```", tests, triangle)).toBeNull();
        const wrong = content({
            starterCode: "", tests, sampleSolution: triangle,
            prompt: [{ type: "TEXT", markdown: "Input: 2\nOutput:\n```\n*\n**\n```" }],
        });
        expect(await codeTextProblem(wrong, undefined, true)).toBeNull();
        expect(wrong.prompt[0]!.markdown).toBe("Input: 2\nOutput:\n```\n *\n***\n```");
    });

    it("cập nhật: chấp nhận dấu chấm câu ngoài output và output bọc bằng nhiều backtick", async () => {
        const echo = (markdown: string, expected: string) => content({
            starterCode: "",
            tests: [{ id: "t1", input: "Hello", expected }, { id: "t2", input: "Other", expected: "Other." }],
            sampleSolution: "print(input() + '.')\n",
            prompt: [{ type: "TEXT", markdown }],
        });
        expect(await codeTextProblem(echo("Input: Hello\nOutput: Hello.", "Hello."))).toBeNull();

        const doubled = content({
            starterCode: "", sampleSolution: "print(int(input()) * 2)\n",
            tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "4", expected: "8" }],
            prompt: [{ type: "TEXT", markdown: "Input: 3\n**Output:** **6**." }],
        });
        expect(await codeTextProblem(doubled)).toBeNull();
        const boldWrong = content({
            starterCode: "", sampleSolution: "print(int(input()) * 2)\n",
            tests: [{ id: "t1", input: "3", expected: "7" }, { id: "t2", input: "4", expected: "8" }],
            prompt: [{ type: "TEXT", markdown: "Input: 3\n**Output:** **7**." }],
        });
        expect(await codeTextProblem(boldWrong, undefined, true)).toBeNull();
        expect(boldWrong.prompt[0]!.markdown).toBe("Input: 3\n**Output:** **6**.");

        const plainWrong = content({
            starterCode: "", sampleSolution: "print(int(input()) * 2)\n",
            tests: [{ id: "t1", input: "3", expected: "7" }, { id: "t2", input: "4", expected: "8" }],
            prompt: [{ type: "TEXT", markdown: "Input: 3\nOutput: 7." }],
        });
        expect(await codeTextProblem(plainWrong, undefined, true)).toBeNull();
        expect(plainWrong.prompt[0]!.markdown).toBe("Input: 3\nOutput: 6.");

        const doubleBacktick = content({
            starterCode: "", sampleSolution: "n = int(input())\nprint(n * (n + 1) // 2)\n",
            tests: [{ id: "t1", input: "3", expected: "6" }],
            prompt: [{ type: "TEXT", markdown: "Input: 3\nOutput: ``6``" }],
        });
        expect(await codeTextProblem(doubleBacktick)).toBeNull();
    });

    it("bỏ qua fence không đóng và nhận tiền tố ví dụ có số", async () => {
        const c = (markdown: string) => content({
            starterCode: "", sampleSolution: "n=int(input())\nprint(n*(n+1)//2)\n",
            tests: [{ id: "t1", input: "4", expected: "10" }, { id: "t2", input: "3", expected: "6" }],
            prompt: [{ type: "TEXT", markdown }],
        });
        const unclosed = "Input: 4\nOutput:\n```\n10\n";
        expect(await codeTextProblem(c(unclosed))).toBeNull();
        expect(await codeTextProblem(c("Input: 4\nOutput:\n```\n\n```"))).toBeNull();
        const trusted = c(unclosed);
        trusted.tests[0]!.expected = "11";
        expect(await codeTextProblem(trusted, undefined, true)).toBeNull();
        expect(trusted.prompt[0]!.markdown).toBe(unclosed);

        expect(await codeTextProblem(c("Ví dụ 1: Input: 4, Output: 11"))).toContain('shows the output "11"');
        expect(await codeTextProblem(c("Example 1: Input: 4, Output: 11"))).toContain('shows the output "11"');
    });

    it("không coi văn xuôi và giới hạn là ví dụ", async () => {
        const samples = [
            ["Read a *single* line…", "single"],
            ["Read n (for example: 10)…", "10"],
            ["Upper bound: 100", "100"],
            ["Dòng 1: 10", "10"],
            ["Note about input: it is positive.", "positive"],
        ];
        for (const [prose, value] of samples) {
            const c = content({
                starterCode: "", tests: [{ id: "t1", input: value!, expected: value! }], sampleSolution: "print(input())\n",
                prompt: [{ type: "TEXT", markdown: `Input:\n${prose}\nOutput:\n${value}` }],
            });
            expect(await codeTextProblem(c)).toBeNull();
        }
    });

    it("báo chính xác cách sửa mọi ví dụ sai", async () => {
        const cases = [
            { input: "3", expected: "6", shown: "7", code: "n=int(input())\nprint(n*(n+1)//2)\n", text: "Input: 3\nOutput: 7" },
            { input: "hello world", expected: "olleh dlrow", shown: "omeh dlrow", code: "print(' '.join(w[::-1] for w in input().split()))\n", text: "Input:\nhello world\nOutput:\nomeh dlrow" },
            { input: "3", expected: "6", shown: "7", code: "n=int(input())\nprint(n*(n+1)//2)\n", text: "Input: 3\nOutput: 7\n\nInput: 6\nOutput: 21", tests: [{ id: "t1", input: "3", expected: "6" }, { id: "t2", input: "6", expected: "21" }] },
            { input: "3", expected: "6", shown: "7", code: "n=int(input())\nprint(n*(n+1)//2)\n", text: "Đầu vào: 3\nĐầu ra: 7" },
        ];
        for (const item of cases) {
            const tests = item.tests ?? [{ id: "t1", input: item.input, expected: item.expected }];
            const c = content({ starterCode: "", tests, sampleSolution: item.code, prompt: [{ type: "TEXT", markdown: item.text }] });
            const message = await codeTextProblem(c);
            expect(message, item.text).toContain(`in "task", the example with input ${JSON.stringify(item.input)} shows the output ${JSON.stringify(item.shown)} but the sample solution prints ${JSON.stringify(item.expected)}; change that example's output to exactly ${JSON.stringify(item.expected)}`);
        }
    });

    it("trust chỉ sửa span output sai, không chạm output đúng hay giới hạn", async () => {
        const base = {
            starterCode: "",
            tests: [{ id: "t1", input: "hello world", expected: "olleh dlrow" }, { id: "t2", input: "other", expected: "rehto" }, { id: "t3", input: "third", expected: "driht" }, { id: "t4", input: "fourth", expected: "htruof" }],
            sampleSolution: "print(' '.join(w[::-1] for w in input().split()))\n",
        };
        const reverse = (value: string) => value.split(" ").map((word) => [...word].reverse().join("")).join(" ");
        const c = content({ ...base, tests: [{ ...base.tests[0], expected: "omeh dlrow" }, ...base.tests.slice(1)], prompt: [{ type: "TEXT", markdown: "Input:\nhello world\nOutput:\nomeh dlrow\n\nInput:\nhello world\nOutput:\nomeh dlrow\n\nInput: other\nOutput: rehto\n\nUpper bound for the answer: 210" }] });
        expect(reverse("hello world")).toBe("olleh dlrow");
        expect(await codeTextProblem(c, undefined, true)).toBeNull();
        expect(c.prompt[0]!.markdown).toContain("Output:\nolleh dlrow\n\nInput:\nhello world\nOutput:\nolleh dlrow");
        expect(c.prompt[0]!.markdown).toContain("Input: other\nOutput: rehto");
        expect(c.prompt[0]!.markdown).toContain("Upper bound for the answer: 210");

        const inline = content({
            ...base,
            tests: [{ id: "t1", input: "3", expected: "7" }, { id: "t2", input: "4", expected: "10" }, { id: "t3", input: "5", expected: "15" }, { id: "t4", input: "6", expected: "21" }],
            sampleSolution: "n=int(input())\nprint(n*(n+1)//2)\n",
            prompt: [{ type: "TEXT", markdown: "Example: input `3`, output `7`." }],
        });
        expect(await codeTextProblem(inline, undefined, true)).toBeNull();
        expect(inline.prompt[0]!.markdown).toBe("Example: input `3`, output `6`.");
    });

    it("bỏ qua input hoặc expected rỗng", async () => {
        const c = content({
            starterCode: "", tests: [{ id: "empty-input", input: "", expected: "0" }, { id: "empty-output", input: "x", expected: "" }],
            sampleSolution: "s=input()\nprint('0' if not s else '')\n",
            prompt: [{ type: "TEXT", markdown: "Input:\n\nOutput:\nwrong\n\nInput: x\nOutput: wrong" }],
        });
        expect(await codeTextProblem(c)).toBeNull();
    });

    it("AI viết lời giải sai 2 lần → 422, không trả bài có lời giải sai", async () => {
        const gateway = await import("../src/llm/gateway.js");
        const llm = vi.spyOn(gateway, "streamChat");
        const calls = llm.mock.calls.length;
        await expect(generateActivity({ ...input, instructions: "[wrong-solution]" })).rejects.toMatchObject({ status: 422, body: { error: { code: GENERATION_INVALID.code, reason: "TYPE_FAILED" } } });
        expect(llm.mock.calls.length - calls).toBe(2);
        expect(String(llm.mock.calls.at(-1)?.[0].messages.at(-1)?.content)).toMatch(/expected "6" but printed "3"/);
        const { activity } = await generateActivity(input);
        expect(activity.content).toMatchObject({ tests: [{ id: "t1" }, { id: "t2" }, { id: "t3", hidden: true }] });
    });

    it("lượt làm lại có lời giải chạy sai, lượt đầu chỉ lỗi mềm mà chạy đúng → trả bài lượt đầu, không 422 (review 09/12)", async () => {
        const gateway = await import("../src/llm/gateway.js");
        const raw = (title: string, sampleSolution: string) => ({ content: JSON.stringify({ title, task: "Read n and print 1 + 2 + ... + n.", language: "PYTHON", starterCode: "n = int(input())\n# viết code của em ở đây\n", timeLimitSeconds: 2, sampleSolution, explanation: "Dùng công thức tổng.", tests: [{ input: "3", expected: "6" }, { input: "10", expected: "55" }] }), usage: { promptTokens: 10, completionTokens: 5 }, model: "test" }) as never;
        const spy = vi.spyOn(gateway, "streamChat")
            .mockResolvedValueOnce(raw("Sum to n", "n = int(input())\nprint(n * (n + 1) // 2)\n"))
            .mockResolvedValueOnce(raw("Tính tổng", "n = int(input())\nprint(-1)\n"));
        const { activity } = await generateActivity(input);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(activity.title).toBe("Sum to n");
        spy.mockRestore();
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

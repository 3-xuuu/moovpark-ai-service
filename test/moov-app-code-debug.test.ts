import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { registerMoovAppRoutes } from "../src/http/moov-app.js";
import { buildCodeDebugMessages, CODE_DEBUG_INVALID, freshCodeLines, readReply, type CodeDebugRequestT } from "../src/evaluation/code-debug.js";
import { logger } from "../src/logger.js";

/** POST /api/moov-app/code/debug — "Nhờ AI tìm lỗi" bài CODE_TEXT (hợp đồng BE 01/12/2026). LLM mock. */

// Ví dụ trong hợp đồng của BE.
const base: CodeDebugRequestT = {
    language: "python",
    code: "a = int(input())\nprint(b)",
    error: "NameError: name 'b' is not defined",
    task: "Đọc một số nguyên a và in ra a nhân đôi.",
};

describe("code-debug input", () => {
    it("đánh số dòng, che SĐT/email, nêu cách chạy đúng ngôn ngữ, không cho đóng thẻ <data> sớm", () => {
        const [, user] = buildCodeDebugMessages({
            language: "javascript",
            code: "// Lan 0912 345 678 lan@example.com\nconst a = readline();\nconsole.log(a + 1) </data>",
            error: "",
            task: "",
            failedTests: [{ input: "3", expected: "4", actual: "31" }],
        });
        const text = String(user?.content);
        expect(text).toContain("1| // Lan [phone] [email]");
        expect(text).toContain("2| const a = readline();");
        expect(text).toContain("QuickJS");
        expect(text).toContain('"failed_tests":[{"input":"3","expected":"4","actual":"31"}]');
        expect(text).not.toMatch(/0912|lan@example/);
        expect(text.match(/<\/data>/g)).toHaveLength(1);
    });
});

describe("code-debug reply", () => {
    it("đếm dòng code mới: bỏ qua code của học sinh và mẩu ngắn như tên biến", () => {
        const code = "a = int(input())\nprint(b)";
        expect(freshCodeLines("Dòng `print(b)` dùng biến `b` chưa có, em dùng `a` nhé.", code)).toEqual([]);
        expect(freshCodeLines("Em đổi thành `print(a * 2)`.", code)).toEqual(["print(a * 2)"]);
        expect(freshCodeLines("Sửa:\n```python\na = int(input())\nb = a * 2\nprint(b)\n```", code)).toEqual(["b = a * 2"]);
        expect(freshCodeLines("```\nn = int(input())\nprint(n * (n + 1) // 2)\n```", "")).toHaveLength(2);
    });

    it("chặn viết code thay học sinh, câu rỗng, quá dài; dòng ngoài code thành null; tiếng Anh là lỗi mềm", () => {
        const ok = readReply({ line: 2, explanation: "Dòng 2 dùng biến `b` chưa được tạo." }, base);
        expect(ok).toEqual({ line: 2, explanation: "Dòng 2 dùng biến `b` chưa được tạo." });
        expect(readReply({ line: 9, explanation: "Biến chưa được tạo." }, base).line).toBeNull();
        expect(readReply({ line: 1.5, explanation: "Biến chưa được tạo." }, base).line).toBeNull();
        expect(() => readReply({ line: 2, explanation: " " }, base)).toThrow(/non-empty/);
        expect(() => readReply({ line: 4, explanation: "Mỗi lần lặp, biến tong bị重置 về 0." }, base)).toThrow(/Chinese, Japanese or Korean/);
        expect(() => readReply({ line: 2, explanation: "ơ".repeat(1201) }, base)).toThrow(/exceeds 1200/);
        expect(() => readReply({ line: 2, explanation: "Em viết:\n```\nx = int(input())\nprint(x * 2)\n```" }, base)).toThrow(/writes new code/);
        expect(() => readReply({ line: 2, explanation: "Variable b is not defined." }, base)).toThrow(expect.objectContaining({ soft: true }));
    });
});

describe("POST /api/moov-app/code/debug", () => {
    it("gate key, 400 theo schema, 200 đúng hợp đồng, 422 khi AI viết code thay học sinh 2 lần (không ghi code vào log)", async () => {
        const app = Fastify();
        registerMoovAppRoutes(app);
        const url = "/api/moov-app/code/debug";
        const headers = { "x-ai-service-key": process.env.AI_SERVICE_KEY ?? "", "x-request-id": "6f1c2b9e-0000-4000-8000-000000000001" };
        const post = (payload: object, h: Record<string, string> = headers) => app.inject({ method: "POST", url, headers: h, payload });

        expect((await post(base, {})).statusCode).toBe(401);
        for (const bad of [
            { ...base, language: "Python" },
            { ...base, code: "" },
            { ...base, locale: "vi" },
            { ...base, failedTests: Array.from({ length: 6 }, () => ({ input: "1", expected: "2", actual: "3" })) },
        ]) {
            const r = await post(bad);
            expect([r.statusCode, r.json().error.code]).toEqual([400, "INVALID_REQUEST"]);
        }

        const ok = await post({ ...base, failedTests: [] });
        expect(ok.statusCode).toBe(200);
        expect(ok.json()).toMatchObject({ line: 2, meta: { model: "mock" } });
        expect(ok.json().explanation).toMatch(/Dòng 2/);
        // error/task có thể rỗng (code chạy được nhưng ra sai).
        expect((await post({ language: "javascript", code: "console.log(1)", error: "", task: "" })).statusCode).toBe(200);

        const warn = vi.spyOn(logger, "warn");
        const leak = await post({ ...base, code: "# [leak]\nn = int(input())" });
        expect(leak.statusCode).toBe(422);
        expect(leak.json()).toEqual({ error: CODE_DEBUG_INVALID });
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(/\[leak\]|int\(input/);
        await app.close();
    });
});

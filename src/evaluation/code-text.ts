/**
 * Bài lập trình bằng chữ (CODE_TEXT, hợp đồng V2 trang 13): AI phải tự chạy lời giải mẫu trên mọi test và chỉ trả bài khi
 * đúng hết (moov-app không chạy code nên lời giải sai sẽ lọt vào bản nháp). Code chạy trong container code-runner riêng
 * (src/runner/server.ts), không bao giờ trong tiến trình ai-service — trừ test (CODE_RUNNER_URL=inline).
 */
import { AiActionError } from "../billing/charged.js";
import { config } from "../config.js";
import type { Job } from "../runner/child.js";
import type { RunResult } from "../runner/engines.js";
import type { ApiError } from "./activity-generate.js";

export const CODE_RUNNER_UNAVAILABLE: ApiError = {
    code: "CODE_RUNNER_UNAVAILABLE",
    message: "Chưa kiểm được lời giải mẫu của bài lập trình. Vui lòng thử lại sau ít phút.",
};

/** Hàm so đầu ra của moov-app (BE gửi 01/12/2026), chép nguyên: bỏ khác biệt kiểu xuống dòng, khoảng trắng cuối dòng và cuối bài. */
export function normalizeOutput(text: string): string {
    return text
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((line) => line.replace(/[ \t\v\f]+$/, ""))
        .join("\n")
        .replace(/[ \t\v\f\n]+$/, "");
}

export const codeRunner = {
    /** [chương trình][đầu vào] → kết quả, null = không chạy tới (lượt trước quá giờ). Lỗi kết nối → 503. */
    async run(job: Job, signal?: AbortSignal): Promise<(RunResult | null)[][]> {
        if (config.codeRunner.url === "inline") {
            // shortcut: chạy ngay trong tiến trình, KHÔNG cách ly và không ngắt được Python lặp vô hạn — chỉ để test.
            const { run } = await import("../runner/engines.js");
            const out: (RunResult | null)[][] = [];
            for (const code of job.programs) {
                const row: RunResult[] = [];
                for (const input of job.inputs) row.push(await run(job.language, code, input, job.timeLimitMs));
                out.push(row);
            }
            return out;
        }
        let res: Response;
        try {
            res = await fetch(`${config.codeRunner.url}/run`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(job), signal });
        } catch (error) {
            if ((error as Error).name === "AbortError" || signal?.aborted) throw error;
            throw new AiActionError(503, { error: CODE_RUNNER_UNAVAILABLE }, `code runner unreachable: ${(error as Error).message}`);
        }
        if (!res.ok) throw new AiActionError(503, { error: CODE_RUNNER_UNAVAILABLE }, `code runner ${res.status}`);
        return ((await res.json()) as { results: (RunResult | null)[][] }).results;
    },
};

interface CodeTextContent {
    language: "PYTHON" | "JAVASCRIPT";
    starterCode: string;
    timeLimitSeconds: number;
    tests: { id: string; input: string; expected: string }[];
    sampleSolution: string;
}

const show = (s: string) => JSON.stringify(s.length > 120 ? `${s.slice(0, 120)}…` : s);
const lastLine = (error: string) => error.trim().split("\n").pop() ?? error;

/**
 * Chạy lời giải mẫu (và mã khởi đầu, nếu có) trên mọi test. Trả lý do cho model sửa, hoặc null khi đạt: lời giải mẫu đúng hết,
 * mã khởi đầu chạy được (không lỗi cú pháp) và chưa giải sẵn bài.
 */
export async function codeTextProblem(content: CodeTextContent, signal?: AbortSignal): Promise<string | null> {
    const starter = content.starterCode.trim() ? content.starterCode : null;
    const results = await codeRunner.run(
        { language: content.language, timeLimitMs: content.timeLimitSeconds * 1000, programs: starter ? [content.sampleSolution, starter] : [content.sampleSolution], inputs: content.tests.map((t) => t.input) },
        signal,
    );
    const failing = content.tests.flatMap((t, i) => {
        const r = results[0]?.[i];
        if (!r) return [`${t.id} did not run because an earlier test timed out`];
        if (r.timedOut) return [`${t.id} (input ${show(t.input)}) ran longer than ${content.timeLimitSeconds} s`];
        if (r.error) return [`${t.id} (input ${show(t.input)}) raised ${show(lastLine(r.error))}`];
        if (normalizeOutput(r.output) !== normalizeOutput(t.expected)) return [`${t.id} (input ${show(t.input)}) expected ${show(t.expected)} but printed ${show(r.output)}`];
        return [];
    });
    if (failing.length) {
        return `the sample solution must pass every test when run, but ${failing.slice(0, 3).join("; ")}. Recompute the expected outputs from the task, fix the sample solution, and keep both consistent with the input format in the task`;
    }
    if (starter) {
        const runs = results[1] ?? [];
        const syntax = runs.find((r) => r?.error && /SyntaxError|IndentationError/.test(lastLine(r.error)));
        if (syntax?.error) return `starterCode does not run: ${show(lastLine(syntax.error))}; keep it valid code (use pass in an empty Python block)`;
        if (runs.every((r, i) => r && !r.error && normalizeOutput(r.output) === normalizeOutput(content.tests[i]!.expected))) {
            return "starterCode already solves every test; give only a start (reading the input or a skeleton) and leave the solving part to the learner";
        }
    }
    return null;
}

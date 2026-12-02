/**
 * Bài lập trình bằng chữ (CODE_TEXT, hợp đồng V2 trang 13): AI phải tự chạy lời giải mẫu trên mọi test và chỉ trả bài khi
 * đúng hết (moov-app không chạy code nên lời giải sai sẽ lọt vào bản nháp). Code chạy trong container code-runner riêng
 * (src/runner/server.ts), không bao giờ trong tiến trình ai-service — trừ test (CODE_RUNNER_URL=inline).
 */
import { AiActionError } from "../billing/charged.js";
import { config } from "../config.js";
import { logger } from "../logger.js";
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
    /** Đề bài (khối TEXT); chỉ cần khi `trust` để sửa ví dụ trong đề. */
    prompt?: { markdown?: string }[];
}

const show = (s: string) => JSON.stringify(s.length > 120 ? `${s.slice(0, 120)}…` : s);
const lastLine = (error: string) => error.trim().split("\n").pop() ?? error;

const LETTER = /[\p{L}\p{N}]/u;
/** Vị trí `word` đứng riêng (không dính chữ/số hai bên) trong text[from..to], hoặc -1. */
function tokenAt(text: string, word: string, from: number, to: number): number {
    for (let k = text.indexOf(word, from); k >= 0 && k <= to; k = text.indexOf(word, k + 1)) {
        if (!LETTER.test(text[k - 1] ?? "") && !LETTER.test(text[k + word.length] ?? "")) return k;
    }
    return -1;
}
/**
 * Mọi chỗ đề chép đầu vào `input` LÀM VÍ DỤ: đứng riêng ("10" không khớp trong "1000"), và đứng tách khỏi câu văn — đầu dòng hay sau
 * ":", trong `…`/"…" hay ngoặc, cuối dòng hay trước dấu câu. Chữ "single" trong "a single line", "1000" trong "n ≤ 1000" không phải ví dụ.
 */
function shownAt(text: string, input: string): number[] {
    const out: number[] = [];
    for (let k = tokenAt(text, input, 0, text.length); k >= 0; k = tokenAt(text, input, k + 1, text.length)) {
        const before = text.slice(Math.max(0, k - 20), k).replace(/[ \t]+$/, "");
        const after = text.slice(k + input.length, k + input.length + 20).replace(/^[ \t]+/, "");
        if ((before === "" || /[\n`"'“(:]$/.test(before)) && (after === "" || /^[\n`"'”),.]/.test(after))) out.push(k);
    }
    return out;
}
const NEAR = 300;

/**
 * Ghi kết quả chạy thật vào `expected` của các test lệch, và sửa output trong ví dụ của đề nếu đề chép đầu vào của test đó
 * (tìm output cũ đứng riêng trong 300 ký tự sau đầu vào). Đề có chép đầu vào mà không tìm được output cũ → false, không sửa gì:
 * thà 422 còn hơn trả đề có ví dụ sai.
 */
function adoptOutputs(content: CodeTextContent, fixes: { i: number; output: string }[]): boolean {
    const blocks = (content.prompt ?? []).filter((b): b is { markdown: string } => typeof b.markdown === "string");
    const edits = new Map<string, { b: { markdown: string }; k: number; old: string; output: string }>();
    for (const { i, output } of fixes) {
        const needle = content.tests[i]!.input.trim();
        const old = normalizeOutput(content.tests[i]!.expected);
        if (!needle) continue;
        let shown = false;
        let found = false;
        blocks.forEach((b, n) => {
            for (const p of shownAt(b.markdown, needle)) {
                shown = true;
                const k = old ? tokenAt(b.markdown, old, p + needle.length, p + needle.length + NEAR) : -1;
                if (k >= 0 && !found) {
                    edits.set(`${n}:${k}`, { b, k, old, output });
                    found = true;
                }
            }
        });
        if (shown && !found) return false;
    }
    // Sửa từ cuối khối lên để vị trí các chỗ sửa trước chưa bị xê dịch.
    for (const e of [...edits.values()].sort((x, y) => y.k - x.k)) e.b.markdown = e.b.markdown.slice(0, e.k) + e.output + e.b.markdown.slice(e.k + e.old.length);
    for (const { i, output } of fixes) content.tests[i]!.expected = output;
    return true;
}

/**
 * Chạy lời giải mẫu (và mã khởi đầu, nếu có) trên mọi test. Trả lý do cho model sửa, hoặc null khi đạt: lời giải mẫu đúng hết,
 * mã khởi đầu chạy được (không lỗi cú pháp) và chưa giải sẵn bài.
 *
 * `trust` (lượt cuối; user chốt 2026-12-02): lời giải chạy không lỗi, ít nhất nửa số test khớp, vài test in khác `expected` → tin
 * kết quả chạy, ghi đè `expected` NGAY TRONG `content` và sửa ví dụ trong đề (`adoptOutputs`). Mọi lần lệch đã gặp đều do AI tính
 * nhẩm sai ("Python is fun" có 4 nguyên âm, "Activity" đảo thành "yticitA"), chưa lần nào lời giải sai. Lệch quá nửa = lời giải có
 * thể hiểu sai đề → vẫn trả lý do (422). Rủi ro còn lại: lời giải sai đúng ở vài test lệch thì bài sai theo, giáo viên duyệt mới thấy.
 */
export async function codeTextProblem(content: CodeTextContent, signal?: AbortSignal, trust = false): Promise<string | null> {
    const starter = content.starterCode.trim() ? content.starterCode : null;
    const results = await codeRunner.run(
        { language: content.language, timeLimitMs: content.timeLimitSeconds * 1000, programs: starter ? [content.sampleSolution, starter] : [content.sampleSolution], inputs: content.tests.map((t) => t.input) },
        signal,
    );
    // Tách 2 kiểu hỏng: lời giải chạy lỗi → sửa code; in khác expected → thường là model tính nhẩm sai expected ("hello" → "omehl",
    // eval 2026-12-02), bảo model đối chiếu đề từng test rồi chép đúng output nếu chương trình đúng thay vì tính nhẩm lại từ đầu.
    const crashed: string[] = [];
    const differs: { i: number; output: string }[] = [];
    content.tests.forEach((t, i) => {
        const r = results[0]?.[i];
        if (!r) crashed.push(`${t.id} did not run because an earlier test timed out`);
        else if (r.timedOut) crashed.push(`${t.id} (input ${show(t.input)}) ran longer than ${content.timeLimitSeconds} s`);
        else if (r.error) crashed.push(`${t.id} (input ${show(t.input)}) raised ${show(lastLine(r.error))}`);
        else if (normalizeOutput(r.output) !== normalizeOutput(t.expected)) differs.push({ i, output: normalizeOutput(r.output) });
    });
    if (crashed.length) {
        // Model quen viết JS kiểu Node (require("readline"), process.stdin) dù prompt đã nói không có.
        // Python thì ngược lại: chép readline() của JavaScript (eval 2026-12-02, 3/6 lượt đầu bài đảo chữ).
        const hint = content.language === "JAVASCRIPT" && crashed.some((x) => /require|process|module|fs\b/.test(x))
            ? " JavaScript here has no require, process or fs: read each input line with readline() and print with console.log()."
            : content.language === "PYTHON" && crashed.some((x) => /'readline' is not defined/.test(x)) ? " Python has no readline(): read each input line with input()." : "";
        return `the sample solution must run on every test, but ${crashed.slice(0, 3).join("; ")}. Fix the sample solution.${hint}`;
    }
    if (differs.length) {
        if (!(trust && differs.length * 2 <= content.tests.length && adoptOutputs(content, differs))) {
            const list = differs.slice(0, 3).map(({ i, output }) => `${content.tests[i]!.id} (input ${show(content.tests[i]!.input)}) expected ${show(content.tests[i]!.expected)} but printed ${show(output)}`);
            return `the sample solution must pass every test, but ${list.join("; ")}. For each of these tests follow the task step by step on its input: if the program is right, set "expected" to exactly what it printed (and fix the task example if it shows that input); if the program is wrong, fix it`;
        }
        // Chỉ ghi id + số test, không ghi nội dung (đề do giáo viên/AI viết, không cần trong log).
        logger.warn({ tests: differs.map(({ i }) => content.tests[i]!.id), total: content.tests.length }, "CODE_TEXT expected outputs taken from the sample solution");
    }
    // Ví dụ trong đề không được kiểm ở đâu khác: AI viết test đúng nhưng ví dụ sai ("python coding" → "nhtyp gnidoc", eval 2026-12-02, 1/5 bài).
    // shortcut: bỏ qua đầu vào 1 ký tự (dễ trùng chữ khác trong đề).
    const task = (content.prompt ?? []).map((b) => b.markdown ?? "").join("\n");
    const wrong = content.tests.find((t) => {
        const input = t.input.trim();
        const want = normalizeOutput(t.expected);
        const at = input.length >= 2 && want ? shownAt(task, input) : [];
        return at.length > 0 && !at.some((p) => tokenAt(task, want, p + input.length, p + input.length + NEAR) >= 0);
    });
    if (wrong) {
        return `the example in the task uses the input of test ${wrong.id} (${show(wrong.input)}) but does not show its output ${show(normalizeOutput(wrong.expected))}, which is what the sample solution prints; copy the example from a visible test exactly, input and output`;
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

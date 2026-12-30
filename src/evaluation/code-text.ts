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

interface ParsedExample {
    input: string;
    output: ParsedValue | null;
}

interface Label { kind: "input" | "output"; start: number; end: number }
interface ParsedValue { value: string; start: number; end: number; replaceEnd: number; sameLine: boolean; period: number | null }

const LABEL_WORDS = /(?<![\p{L}\p{N}])(?<open>[*_]{0,2})(?<word>inputs?|đầu\s+vào|outputs?|đầu\s+ra|kết\s+quả)(?:[ \t]*\d+)?(?<close>[*_]{0,2})[ \t]*(?::[ \t]*|(?=`))/giu;
const STOP_WORD = /^(?:input|inputs|output|outputs|đầu vào|đầu ra|kết quả|example|ví dụ|explanation|giải thích|note|constraints|giới hạn)(?![\p{L}\p{N}])/iu;

function labelsIn(text: string): Label[] {
    const labels: Label[] = [];
    for (const match of text.matchAll(LABEL_WORDS)) {
        const start = match.index!;
        const lineStart = text.lastIndexOf("\n", start - 1) + 1;
        const prefix = text.slice(lineStart, start).trim();
        const inlinePrefix = /^(?:[*_]*)(?:example|ví dụ)[*_]*(?:[ \t]*\d+)?[ \t]*:[ \t]*$/iu.test(prefix);
        const separated = /[,;→][ \t]*$/u.test(prefix);
        if (prefix && !inlinePrefix && !separated) continue;
        const word = match.groups!.word!.toLocaleLowerCase("en");
        labels.push({ kind: /^(?:inputs?|đầu\s+vào)$/u.test(word) ? "input" : "output", start, end: start + match[0].length });
    }
    return labels;
}

function trimSpan(text: string, start: number, end: number): { value: string; start: number; end: number } {
    while (start < end && /[ \t*_]/u.test(text[start]!)) start++;
    while (end > start && /[ \t*_]/u.test(text[end - 1]!)) end--;
    return { value: text.slice(start, end), start, end };
}

function readFence(text: string, start: number): ParsedValue | null | undefined {
    const opening = /^(?:`{3,}|~{3,})/.exec(text.slice(start));
    if (!opening) return undefined;
    const fence = opening[0];
    const openingEnd = text.indexOf("\n", start);
    if (openingEnd < 0) return null;
    const close = new RegExp(`(?:^|\\n)[ \\t]*${fence[0]}{${fence.length},}[ \\t]*(?:\\n|$)`, "gu");
    close.lastIndex = openingEnd + 1;
    const match = close.exec(text);
    if (!match) return null;
    const valueStart = openingEnd + 1;
    let end = match.index;
    while (end > valueStart && text[end - 1] === "\n") end--;
    return { value: text.slice(valueStart, end), start: valueStart, end, replaceEnd: end, sameLine: false, period: null };
}

function readValue(text: string, label: Label, followingLabels: Label[]): ParsedValue | null {
    let start = label.end;
    while (start < text.length && /[ \t*_]/u.test(text[start]!)) start++;
    if (text[start] === "\n" || start === text.length) {
        if (text[start] === "\n") start++;
        let fenceStart = start;
        while (/[ \t]/u.test(text[fenceStart] ?? "")) fenceStart++;
        const fenced = readFence(text, fenceStart);
        if (fenced !== undefined) return fenced;
        const lineStart = start;
        let end = start;
        while (end < text.length) {
            const nextLine = text.indexOf("\n", end);
            const lineEnd = nextLine < 0 ? text.length : nextLine;
            const line = text.slice(end, lineEnd);
            const stripped = line.trim().replace(/^[*_#-]+\s*/u, "");
            if (!line.trim() || /^[ \t]*(?:```|~~~|[)\]}])/u.test(line) || STOP_WORD.test(stripped)) break;
            end = nextLine < 0 ? text.length : nextLine + 1;
        }
        while (end > lineStart && text[end - 1] === "\n") end--;
        return { value: text.slice(lineStart, end), start: lineStart, end, replaceEnd: end, sameLine: false, period: null };
    }
    const fenced = readFence(text, start);
    if (fenced !== undefined) return fenced;
    if (text[start] === "`" && text[start + 1] !== "`") {
        const close = text.indexOf("`", start + 1);
        if (close >= 0 && text[close + 1] !== "`") return { value: text.slice(start + 1, close), start: start + 1, end: close, replaceEnd: close, sameLine: true, period: null };
    }
    const lineEnd = text.indexOf("\n", start);
    let end = lineEnd < 0 ? text.length : lineEnd;
    for (const following of followingLabels) {
        if (following.start < start || following.start >= end) continue;
        const separator = /[,;→][ \t]*$/u.exec(text.slice(start, following.start));
        if (separator) end = start + separator.index;
    }
    const span = trimSpan(text, start, end);
    const dot = label.kind === "output" ? text.lastIndexOf(".", end - 1) : -1;
    if (dot >= span.start && !text.slice(dot + 1, end).trim()) {
        const core = trimSpan(text, span.start, dot);
        return { value: `${core.value}.`, start: core.start, end: span.end, replaceEnd: core.end, sameLine: true, period: dot };
    }
    return { ...span, replaceEnd: span.end, sameLine: true, period: null };
}

/** Chỉ ghép dữ liệu nằm sau nhãn cấu trúc để văn xuôi và giới hạn không thành ví dụ. */
function parseExamples(text: string): ParsedExample[] {
    const labels = labelsIn(text);
    const inputs = labels.filter((label) => label.kind === "input");
    return inputs.map((input, index) => {
        const nextInput = inputs[index + 1]?.start ?? text.length;
        const value = readValue(text, input, labels);
        if (!value) return { input: "", output: null };
        const outputLabel = labels.find((label) => label.kind === "output" && label.start >= value.end && label.start < nextInput);
        const output = outputLabel ? readValue(text, outputLabel, labels) : null;
        return { input: value?.value ?? "", output: output?.value ? output : null };
    });
}

/** Chỉ cập nhật expected; việc sửa ví dụ dùng span đã được parse riêng. */
function adoptOutputs(content: CodeTextContent, fixes: { i: number; output: string }[]): boolean {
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
    const blocks = (content.prompt ?? []).map((b) => b.markdown ?? "");
    const offsets: number[] = [];
    let task = "";
    blocks.forEach((block, i) => {
        if (i) task += "\n";
        offsets[i] = task.length;
        task += block;
    });
    const wrong: { i: number; output: ParsedValue; expected: string }[] = [];
    for (const example of parseExamples(task)) {
        if (!example.output || !normalizeOutput(example.output.value)) continue;
        const input = normalizeOutput(example.input);
        for (let i = 0; i < content.tests.length; i++) {
            const test = content.tests[i]!;
            const expected = normalizeOutput(test.expected);
            if (!test.input.trim() || !expected || input !== normalizeOutput(test.input)) continue;
            const actual = normalizeOutput(example.output.value);
            const withoutPeriod = actual.endsWith(".") ? actual.slice(0, -1) : actual;
            const withoutBackticks = actual.replace(/^`+|`+$/g, "");
            const nextCharacter = Array.from(actual.slice(expected.length))[0] ?? "";
            if (actual !== expected && withoutPeriod !== expected && withoutBackticks !== expected
                && !(actual.startsWith(expected) && !/[\p{L}\p{N}]/u.test(nextCharacter))
                && !expected.startsWith(`${actual}\n`)) {
                wrong.push({ i, output: example.output, expected });
            }
        }
    }
    if (wrong.length && !trust) {
        const first = wrong[0]!;
        const test = content.tests[first.i]!;
        return `in "task", the example with input ${show(normalizeOutput(test.input))} shows the output ${show(normalizeOutput(first.output.value))} but the sample solution prints ${show(first.expected)}; change that example's output to exactly ${show(first.expected)}`;
    }
    if (wrong.length) {
        const edits = new Map<string, { block: number; start: number; end: number; value: string; id: string }>();
        for (const item of wrong) {
            const block = offsets.findIndex((start, i) => item.output.start >= start && item.output.end <= start + blocks[i]!.length);
            if (block < 0) continue;
            const base = offsets[block]!;
            const test = content.tests[item.i]!;
            const end = item.output.sameLine && item.output.period !== null ? item.output.replaceEnd : item.output.end;
            edits.set(`${block}:${item.output.start}:${end}`, {
                block, start: item.output.start - base, end: end - base,
                value: item.output.period !== null && item.expected.endsWith(".") ? item.expected.slice(0, -1) : item.expected, id: test.id,
            });
        }
        const corrected = new Set<string>();
        for (const edit of [...edits.values()].sort((a, b) => b.start - a.start)) {
            const markdown = blocks[edit.block]!;
            blocks[edit.block] = markdown.slice(0, edit.start) + edit.value + markdown.slice(edit.end);
            corrected.add(edit.id);
        }
        blocks.forEach((markdown, i) => {
            // Khối IMAGE (ảnh tài liệu đầu đề) không có chữ: không thêm `markdown` vào nó.
            if (content.prompt?.[i] && typeof content.prompt[i]!.markdown === "string") content.prompt[i]!.markdown = markdown;
        });
        if (corrected.size) logger.warn({ tests: [...corrected], total: content.tests.length }, "CODE_TEXT task example outputs corrected from the sample solution");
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

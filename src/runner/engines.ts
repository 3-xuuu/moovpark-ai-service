/**
 * Chạy code học sinh/AI viết y như nút "Chạy thử" của moov-app (BE trả lời 01/12/2026): Python = Pyodide 0.29.3 (Python 3.13),
 * JavaScript = QuickJS (quickjs-emscripten 0.32.0), cùng phiên bản ghim trong package.json. Cả hai chạy trong WebAssembly.
 *
 * Đầu vào: tách theo \n (chuẩn hoá \r\n), mỗi dòng thêm \n; đầu vào kết thúc bằng \n thì có thêm 1 dòng rỗng. Python hết dữ
 * liệu → EOFError; JS readline() trả null. Đầu ra tối đa 5.000 ký tự. Mỗi lần chạy một namespace mới.
 *
 * File này chỉ được chạy trong container code-runner (src/runner/server.ts → child.ts), hoặc trong test (CODE_RUNNER_URL=inline):
 * code chạy ở đây là code lạ.
 */
import { loadPyodide, type PyodideInterface } from "pyodide";
import { getQuickJS, shouldInterruptAfterDeadline, type QuickJSWASMModule } from "quickjs-emscripten";

export interface RunResult {
    output: string;
    error: string | null;
    timedOut: boolean;
}
export type RunLanguage = "PYTHON" | "JAVASCRIPT";

export const OUTPUT_MAX = 5_000;
const ERROR_MAX = 800;
const inputLines = (input: string) => input.replace(/\r\n?/g, "\n").split("\n");

let pyodide: Promise<PyodideInterface> | undefined;
let quickjs: Promise<QuickJSWASMModule> | undefined;

/** Nạp sẵn engine (Pyodide mất 1–3 giây) để giờ chạy từng test không tính phần nạp. */
export function warmUp(language: RunLanguage): Promise<unknown> {
    return language === "PYTHON" ? (pyodide ??= loadPyodide()) : (quickjs ??= getQuickJS());
}

export async function runPython(code: string, input: string): Promise<RunResult> {
    const py = await (pyodide ??= loadPyodide());
    const lines = inputLines(input).map((line) => `${line}\n`);
    let next = 0;
    // autoEOF false: mỗi lần trả 1 dòng, hết thì undefined = EOF (để sys.stdin.read() đọc được mọi dòng).
    py.setStdin({ stdin: () => (next < lines.length ? lines[next++] : undefined), autoEOF: false });
    let output = "";
    const decoder = new TextDecoder();
    py.setStdout({ write: (bytes: Uint8Array) => ((output += decoder.decode(bytes, { stream: true })), bytes.length) });
    py.setStderr({ write: (bytes: Uint8Array) => bytes.length });
    const globals = py.toPy({});
    let error: string | null = null;
    try {
        py.runPython(code, { globals });
    } catch (e) {
        error = String((e as Error).message ?? e).trim().slice(-ERROR_MAX);
    } finally {
        py.runPython("import sys\nsys.stdout.flush()");
        globals.destroy();
    }
    return { output: output.slice(0, OUTPUT_MAX), error, timedOut: false };
}

export async function runJavascript(code: string, input: string, timeLimitMs: number): Promise<RunResult> {
    const qjs = await (quickjs ??= getQuickJS());
    const runtime = qjs.newRuntime();
    runtime.setMemoryLimit(32 * 1024 * 1024);
    runtime.setMaxStackSize(512 * 1024);
    const deadline = Date.now() + timeLimitMs;
    runtime.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
    const vm = runtime.newContext();
    const lines = inputLines(input);
    let next = 0;
    let output = "";
    const readline = vm.newFunction("readline", () => (next < lines.length ? vm.newString(lines[next++]!) : vm.null));
    const write = vm.newFunction("__write", (text) => {
        if (output.length < OUTPUT_MAX) output += `${vm.getString(text)}\n`;
    });
    vm.setProp(vm.global, "readline", readline);
    vm.setProp(vm.global, "__write", write);
    readline.dispose();
    write.dispose();
    // Chỉ có console.log và readline như trình chạy của moov-app; in mọi giá trị bằng String().
    vm.unwrapResult(vm.evalCode('globalThis.console = { log: (...a) => __write(a.map((x) => String(x)).join(" ")) };')).dispose();
    let error: string | null = null;
    let timedOut = false;
    const result = vm.evalCode(code);
    if (result.error) {
        const e = vm.dump(result.error) as { name?: string; message?: string } | string;
        result.error.dispose();
        timedOut = Date.now() >= deadline;
        error = (typeof e === "object" && e ? `${e.name ?? "Error"}: ${e.message ?? ""}` : String(e)).slice(-ERROR_MAX);
    } else {
        result.value.dispose();
    }
    vm.dispose();
    runtime.dispose();
    return { output: output.slice(0, OUTPUT_MAX), error, timedOut };
}

export function run(language: RunLanguage, code: string, input: string, timeLimitMs: number): Promise<RunResult> {
    return language === "PYTHON" ? runPython(code, input) : runJavascript(code, input, timeLimitMs);
}

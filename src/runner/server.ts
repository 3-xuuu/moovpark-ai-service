/**
 * code-runner — container riêng chạy code AI viết cho bài CODE_TEXT (chủ dự án chốt 01/12/2026). Chỉ nằm trong mạng nội bộ
 * `code-sandbox` cùng ai-service: không internet, không tới được database hay BE, không có biến môi trường bí mật, ổ đĩa chỉ đọc.
 *
 * POST /run {language, timeLimitMs, programs[], inputs[]} → {results: [chương trình][đầu vào] = {output, error, timedOut} | null}.
 * null = không chạy tới (lượt trước đó quá giờ nên tiến trình con bị giết). Mỗi lúc 1 việc để giới hạn bộ nhớ (Pyodide ~150 MB).
 */
import { fork } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import type { ChildMessage, Job } from "./child.js";
import type { RunResult } from "./engines.js";

const PORT = Number(process.env.PORT ?? 8091);
/** Trần cả việc (nạp engine + mọi lượt chạy): ai-service tự dừng sinh bài sau 40 giây. */
const JOB_LIMIT_MS = 30_000;
/** Pyodide nạp 1–3 giây trước lượt đầu: chưa tính vào giờ chạy của lượt nào. */
const LOAD_LIMIT_MS = 15_000;
const BODY_MAX = 400_000;
// Chạy bằng tsx (dev, test) thì con là .ts và thừa hưởng loader qua execArgv; bản build chạy .js.
const CHILD = fileURLToPath(new URL(import.meta.url.endsWith(".ts") ? "./child.ts" : "./child.js", import.meta.url));

export function validJob(v: unknown): v is Job {
    const j = v as Job;
    return (
        !!j &&
        (j.language === "PYTHON" || j.language === "JAVASCRIPT") &&
        Number.isInteger(j.timeLimitMs) && j.timeLimitMs >= 100 && j.timeLimitMs <= 10_000 &&
        Array.isArray(j.programs) && j.programs.length >= 1 && j.programs.length <= 2 && j.programs.every((p) => typeof p === "string" && p.length <= 20_000) &&
        Array.isArray(j.inputs) && j.inputs.length >= 1 && j.inputs.length <= 20 && j.inputs.every((i) => typeof i === "string" && i.length <= 2_000)
    );
}

export function runJob(job: Job): Promise<(RunResult | null)[][]> {
    const results: (RunResult | null)[][] = job.programs.map(() => job.inputs.map(() => null));
    return new Promise((resolve) => {
        const child = fork(CHILD, [], { env: {}, stdio: ["ignore", "ignore", "ignore", "ipc"] });
        let timer: NodeJS.Timeout | undefined;
        let current: { program: number; test: number } | null = null;
        const finish = () => {
            clearTimeout(timer);
            clearTimeout(whole);
            if (child.exitCode === null) child.kill("SIGKILL");
            resolve(results);
        };
        const whole = setTimeout(finish, JOB_LIMIT_MS);
        const arm = (ms: number, onTimeout: () => void) => {
            clearTimeout(timer);
            timer = setTimeout(onTimeout, ms);
        };
        arm(LOAD_LIMIT_MS, finish);
        child.on("message", (m: ChildMessage) => {
            if (m.kind === "start") {
                current = { program: m.program, test: m.test };
                // Quá giờ (cộng 200ms cho IPC): ghi lượt này là quá giờ, giết tiến trình; các lượt sau giữ null.
                arm(job.timeLimitMs + 200, () => {
                    if (current) results[current.program]![current.test] = { output: "", error: "time limit exceeded", timedOut: true };
                    finish();
                });
            } else if (m.kind === "result") {
                clearTimeout(timer);
                results[m.program]![m.test] = { output: m.output, error: m.error, timedOut: m.timedOut };
            } else if (m.kind === "done") {
                finish();
            }
        });
        child.on("exit", finish);
        child.send(job);
    });
}

// Một việc một lúc: Pyodide chiếm ~150 MB, container giới hạn 320 MB.
let queue: Promise<unknown> = Promise.resolve();

export function startServer(port = PORT) {
    const server = createServer((req, res) => {
        if (req.method === "GET" && req.url === "/healthz") return void res.end("ok");
        if (req.method !== "POST" || req.url !== "/run") return void res.writeHead(404).end();
        let body = "";
        req.on("data", (chunk: Buffer) => {
            body += chunk.toString("utf8");
            if (body.length > BODY_MAX) req.destroy();
        });
        req.on("end", () => {
            let job: unknown;
            try {
                job = JSON.parse(body);
            } catch {
                job = null;
            }
            if (!validJob(job)) return void res.writeHead(400, { "content-type": "application/json" }).end('{"error":"invalid job"}');
            const work = queue.then(() => runJob(job));
            queue = work.catch(() => undefined);
            work.then(
                (results) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ results })),
                () => res.writeHead(500).end(),
            );
        });
    });
    return server.listen(port);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) startServer();

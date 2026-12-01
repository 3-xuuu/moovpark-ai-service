/**
 * Tiến trình con của code-runner: nhận 1 việc qua IPC, chạy từng chương trình trên từng đầu vào, báo kết quả từng lượt.
 * Mỗi việc một tiến trình mới (env rỗng) rồi thoát: code lạ không giữ được gì sang việc sau. Python không ngắt được giữa chừng
 * → tiến trình cha giết tiến trình này khi 1 lượt chạy quá giờ.
 */
import { run, warmUp, type RunLanguage } from "./engines.js";

export interface Job {
    language: RunLanguage;
    timeLimitMs: number;
    programs: string[];
    inputs: string[];
}
export type ChildMessage =
    | { kind: "ready" }
    | { kind: "start"; program: number; test: number }
    | { kind: "result"; program: number; test: number; output: string; error: string | null; timedOut: boolean }
    | { kind: "done" };

const send = (message: ChildMessage) => new Promise<void>((resolve) => process.send!(message, () => resolve()));

process.once("message", async (job: Job) => {
    await warmUp(job.language);
    await send({ kind: "ready" });
    for (const [program, code] of job.programs.entries()) {
        for (const [test, input] of job.inputs.entries()) {
            await send({ kind: "start", program, test });
            const result = await run(job.language, code, input, job.timeLimitMs);
            await send({ kind: "result", program, test, ...result });
        }
    }
    await send({ kind: "done" });
    process.exit(0);
});

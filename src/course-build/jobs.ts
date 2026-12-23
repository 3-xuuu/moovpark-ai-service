import { logger } from "../logger.js";
import { DraftStore, DraftStoreError, newJobId } from "./draft-store.js";
import { buildCourse } from "./pipeline.js";
import type { CourseSpec } from "./schema.js";
import { courseToDraft } from "./to-draft.js";

/**
 * Job dựng khoá (T2, BE `TRA-LOI-DEV-AI-LAN-4` 2.1): POST nhận thông số khoá → chạy `buildCourse` nền → bản nháp T1 vào `DraftStore`;
 * giáo viên dán `draftId` vào `from-ai` của moov-app. Chạy lần lượt từng job (một job đã gọi model 4 lượt song song, container 400 MB),
 * hàng chờ ≤ `maxQueued`, đầy thì 429 BUSY.
 * shortcut: trạng thái job chỉ nằm trong RAM — khởi động lại giữa chừng thì job đang chạy/chờ mất (GET 404, dựng lại), job đã xong vẫn đọc
 * được `draft_id` từ kho. Khi Studio gọi (nhiều giáo viên bấm) thì ghi trạng thái xuống đĩa.
 */

export type BuildRequest = { targetCenterId: string; description: string; spec: CourseSpec };
type Problem = { where: string; code: string; message: string };
export type JobStatus = {
    job_id: string;
    status: "queued" | "running" | "done" | "failed";
    draft_id: string | null;
    version: number | null;
    /** Khoá qua hết lượt soát + kiểm chéo, không còn chỗ nào cần kiểm tra. */
    publishable: boolean | null;
    problems: Problem[];
    needs_review: string[];
    /** Báo cáo tự kiểm tra (Markdown, T3 bước 4) cho người duyệt khoá; chỉ có khi job xong trong lần chạy này của máy chủ. */
    report: string | null;
    error: { code: string; message: string } | null;
    created_at: string | null;
    finished_at: string | null;
};

export class BusyError extends Error {}

/** Danh sách lỗi soát trả về tối đa chừng này mục (đủ để đọc; khoá hỏng nặng có thể hàng trăm). */
const MAX_PROBLEMS = 200;

export class CourseJobs {
    private readonly jobs = new Map<string, JobStatus>();
    private readonly queue: { id: string; req: BuildRequest }[] = [];
    private running = false;

    constructor(private readonly store: DraftStore, private readonly opts: { maxQueued: number; deadlineMs: number; build?: typeof buildCourse }) {}

    start(req: BuildRequest): JobStatus {
        if (this.queue.length >= this.opts.maxQueued) throw new BusyError();
        this.prune();
        const job: JobStatus = {
            job_id: newJobId(), status: "queued", draft_id: null, version: null, publishable: null, problems: [], needs_review: [], report: null, error: null,
            created_at: new Date().toISOString(), finished_at: null,
        };
        this.jobs.set(job.job_id, job);
        this.queue.push({ id: job.job_id, req });
        void this.next();
        return job;
    }

    async status(jobId: string): Promise<JobStatus | null> {
        const job = this.jobs.get(jobId);
        if (job) return job;
        // Sau khởi động lại: job đã xong vẫn có bản nháp trong kho; putDraft ghi "draftId" đầu tiên nên chỉ cần đọc phần đầu.
        const body = await this.store.getDraft(jobId).catch(() => null);
        const draftId = body?.subarray(0, 200).toString("utf8").match(/^\{"draftId":"([^"]+)"/)?.[1];
        if (!draftId) return null;
        return {
            job_id: jobId, status: "done", draft_id: draftId, version: Number(draftId.split(":v")[1]), publishable: null, problems: [], needs_review: [], report: null, error: null,
            created_at: null, finished_at: null,
        };
    }

    private async next(): Promise<void> {
        if (this.running) return;
        const item = this.queue.shift();
        if (!item) return;
        this.running = true;
        const job = this.jobs.get(item.id)!;
        job.status = "running";
        let deadline: AbortSignal | undefined;
        try {
            deadline = AbortSignal.timeout(this.opts.deadlineMs);
            const built = await (this.opts.build ?? buildCourse)(item.req.spec, { signal: deadline });
            const saved = await this.store.putDraft(item.id, courseToDraft(built.course, item.req.targetCenterId, item.req.description));
            Object.assign(job, {
                status: "done", draft_id: saved.draftId, version: saved.version, publishable: built.course.publishable,
                problems: built.problems.slice(0, MAX_PROBLEMS).map(({ where, code, message }) => ({ where, code, message })), needs_review: built.course.needs_review,
                report: built.report ?? null,
            });
            logger.info({ jobId: item.id, draftId: saved.draftId, problems: built.problems.length, calls: built.usage.calls, promptTokens: built.usage.promptTokens, completionTokens: built.usage.completionTokens }, "course build done");
        } catch (e) {
            job.status = "failed";
            job.error = e instanceof DraftStoreError ? { code: e.code, message: e.message }
                : deadline?.aborted ? { code: "DEADLINE", message: `Dựng khoá quá ${Math.round(this.opts.deadlineMs / 60_000)} phút nên đã dừng: thử khoá ít bài hơn hoặc dựng lại sau.` }
                : { code: "BUILD_FAILED", message: `Không dựng được khoá: ${String((e as Error).message ?? e).slice(0, 300)}` };
            logger.warn({ err: e, jobId: item.id }, "course build failed");
        } finally {
            job.finished_at = new Date().toISOString();
            this.running = false;
            void this.next();
        }
    }

    /** Bỏ trạng thái job đã xong quá hạn giữ bản nháp (bản nháp cũng đã bị xoá, giữ lại chỉ tốn RAM). */
    private prune(): void {
        const cutoff = Date.now() - this.store.keepMs;
        for (const [id, job] of this.jobs) if (job.finished_at && Date.parse(job.finished_at) < cutoff) this.jobs.delete(id);
    }
}

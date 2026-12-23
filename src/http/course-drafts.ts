import { access, constants, mkdir } from "node:fs/promises";
import { Type } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import type { FastifyInstance, FastifyReply } from "fastify";
import { maskPii } from "../chat/pii.js";
import { config } from "../config.js";
import { DRAFT_MAX_BYTES, DraftStore, DraftStoreError } from "../course-build/draft-store.js";
import { BusyError, CourseJobs } from "../course-build/jobs.js";
import { CourseSpec, examSizes } from "../course-build/schema.js";
import { maxActivities } from "../course-build/to-draft.js";
import { logger } from "../logger.js";
import { requireServiceKey } from "./auth.js";
import { invalidBody } from "./run-free.js";

/**
 * Bản nháp khoá (T1) cho moov-app kéo về — hợp đồng BE `TRA-LOI-BE-LAN-3` (21/12), client BE: `HttpAiMediaSource`.
 *   POST /api/moov-app/courses/build                            dựng khoá nền (T2): {targetCenterId, description?, spec} → 202 trạng thái job; hàng chờ đầy → 429 BUSY
 *   GET  /api/moov-app/courses/build/:jobId                     trạng thái job: queued | running | done (draft_id) | failed (error)
 *   GET  /api/moov-app/courses/build/:jobId/draft[?version=n]   bản nháp JSON (mới nhất khi không nêu version); 404 khi không có/hết hạn/còn thiếu media
 *   GET  /api/moov-app/courses/build/:jobId/media/:sha256       file ảnh / dự án mẫu
 *   PUT  /api/moov-app/courses/build/:jobId/draft                lưu phiên bản mới (job dựng khoá, bộ chuyển khoá mẫu); trả draftId + media còn thiếu
 *   PUT  /api/moov-app/courses/build/:jobId/media/:sha256        lưu một file (application/octet-stream), sha256 phải khớp
 * Mọi đường đều cần x-ai-service-key (kiểm trước khi nhận body). BE dán đủ `draftId` (`jobId:vN`): GET không nêu version trả bản mới nhất,
 * `draftId` trong body khi đó có thể khác mã BE đang chờ.
 */

/** File media = trần BE `MAX_MEDIA_BYTES`. */
const MEDIA_MAX_BYTES = 32 * 1024 * 1024;
const SWEEP_EVERY_MS = 3600 * 1000;

type Params = { jobId: string; sha?: string };
const UUID = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
/** ≤ 7 bài tập mỗi bài học: 40 bài ≤ 280 bài tập + đề, dưới trần 500 bài tập/khoá của moov-app và kịp hạn 60 phút. */
const BUILD_MAX_LESSONS = 40;
/** `targetCenterId` = trung tâm nhận khoá (BE so với trung tâm của giáo viên bấm nhập); `description` ≤ 2000 như `ImportValidator`. */
const BuildBody = Type.Object({ targetCenterId: Type.String({ pattern: UUID }), description: Type.Optional(Type.String({ maxLength: 2000 })), spec: CourseSpec }, { additionalProperties: false });

export function registerCourseDraftRoutes(
    app: FastifyInstance,
    store = new DraftStore(config.courseDrafts.dir, config.courseDrafts.maxBytes, config.courseDrafts.keepMs),
    jobs = new CourseJobs(store, { maxQueued: config.courseDrafts.buildMaxQueued, deadlineMs: config.courseDrafts.buildDeadlineMs }),
) {
    // Plugin riêng: parser octet-stream chỉ áp cho các đường này.
    app.register(async (sub) => {
        sub.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: MEDIA_MAX_BYTES }, (_req, body, done) => done(null, body));
        sub.addHook("onRequest", async (req, reply) => {
            if (!requireServiceKey(req, reply)) return reply;
        });

        sub.post<{ Body: unknown }>("/api/moov-app/courses/build", async (req, reply) => {
            if (!Value.Check(BuildBody, req.body)) return invalidBody(reply, BuildBody, req.body);
            const { targetCenterId, description = "", spec } = req.body;
            if (spec.age_min > spec.age_max || spec.lessons_min > spec.lessons_max || spec.stages > spec.lessons_max || spec.lessons_max > BUILD_MAX_LESSONS) {
                return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: `spec: age_min ≤ age_max, lessons_min ≤ lessons_max, stages ≤ lessons_max ≤ ${BUILD_MAX_LESSONS}.` } });
            }
            if (spec.stages > 19) {
                return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "spec.stages tối đa 19: đề chứng chỉ bốc câu theo từng chặng, moov-app cho tối đa 20 nhóm (19 chặng + phần thực hành)." } });
            }
            const perStage = spec.lessons_per_stage;
            if (perStage && (perStage * spec.stages < spec.lessons_min || perStage * spec.stages > spec.lessons_max)) {
                return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "spec: lessons_per_stage × stages phải nằm trong lessons_min..lessons_max." } });
            }
            const sizes = examSizes(spec);
            if ((spec.exams?.checkpoint_draw ?? 0) > sizes.checkpoint_questions) {
                return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "spec.exams: checkpoint_draw ≤ checkpoint_questions." } });
            }
            // Khoá chắc chắn vượt trần 500 bài tập của moov-app: báo ngay, khỏi dựng 30–60 phút rồi hỏng.
            const most = maxActivities(perStage ? { ...spec, lessons_max: Math.min(spec.lessons_max, perStage * spec.stages) } : spec, sizes);
            if (most > 500) {
                return reply.code(400).send({ error: { code: "COURSE_TOO_LARGE", message: `Khoá có thể tới ${most} bài tập, quá trần 500 của moov-app: bớt bài, bớt chặng hoặc giảm số câu đề chặng.` } });
            }
            try {
                // Chữ giáo viên gõ (Khối 1, giáo trình dán vào brief): che SĐT/email trước khi tới model (bất biến PII). Giáo trình `source` che từng khối lúc dựng.
                const mask = (s: string) => maskPii(s).masked;
                const masked = {
                    ...spec, brief: mask(spec.brief),
                    ...(spec.device ? { device: mask(spec.device) } : {}),
                    ...(spec.requirements ? { requirements: spec.requirements.map(mask) } : {}),
                    ...(spec.fix_list ? { fix_list: spec.fix_list.map(mask) } : {}),
                };
                const job = jobs.start({ targetCenterId: targetCenterId.toLowerCase(), description, spec: masked });
                logger.info({ jobId: job.job_id, tool: spec.tool, language: spec.language }, "course build queued");
                return reply.code(202).send(job);
            } catch (e) {
                if (e instanceof BusyError) return reply.code(429).send({ error: { code: "BUSY", message: "Đang dựng khoá khác và hàng chờ đã đầy: thử lại sau." } });
                throw e;
            }
        });

        sub.get<{ Params: Params }>("/api/moov-app/courses/build/:jobId", async (req, reply) => {
            const job = await jobs.status(req.params.jobId);
            if (!job) return reply.code(404).send({ error: { code: "JOB_NOT_FOUND", message: "Không có job này (sai mã, hết hạn, hoặc máy chủ khởi động lại khi job chưa xong: dựng lại)." } });
            return job;
        });

        sub.get<{ Params: Params; Querystring: { version?: string } }>("/api/moov-app/courses/build/:jobId/draft", async (req, reply) => {
            const raw = req.query.version;
            // v0 hợp lệ theo mẫu draftId của BE nhưng không bao giờ có → 404 (BE coi 4xx khác 404/410 là lỗi tạm, thử lại mãi).
            const version = raw === undefined ? undefined : /^\d{1,6}$/.test(raw) ? Number(raw) : NaN;
            if (Number.isNaN(version)) return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "version là số nguyên." } });
            const body = await store.getDraft(req.params.jobId, version);
            if (!body) return notFound(reply);
            return reply.type("application/json; charset=utf-8").send(body);
        });

        sub.get<{ Params: Params }>("/api/moov-app/courses/build/:jobId/media/:sha", async (req, reply) => {
            const file = await store.getMedia(req.params.jobId, req.params.sha ?? "");
            if (!file) return notFound(reply);
            return reply.type("application/octet-stream").header("content-length", file.size).send(file.stream);
        });

        sub.put<{ Params: Params; Body: unknown }>("/api/moov-app/courses/build/:jobId/draft", { bodyLimit: DRAFT_MAX_BYTES }, async (req, reply) => {
            const draft = req.body;
            if (!draft || typeof draft !== "object" || Array.isArray(draft)) return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "Body phải là bản nháp JSON." } });
            return guard(reply, async () => {
                const saved = await store.putDraft(req.params.jobId, draft as Record<string, unknown>);
                logger.info({ draftId: saved.draftId, missing: saved.missingMedia.length }, "course draft saved");
                return { draft_id: saved.draftId, version: saved.version, missing_media: saved.missingMedia };
            });
        });

        sub.put<{ Params: Params; Body: unknown }>("/api/moov-app/courses/build/:jobId/media/:sha", async (req, reply) => {
            if (!Buffer.isBuffer(req.body)) return reply.code(415).send({ error: { code: "INVALID_REQUEST", message: "Gửi file với Content-Type: application/octet-stream." } });
            const bytes = req.body;
            return guard(reply, async () => {
                await store.putMedia(req.params.jobId, req.params.sha ?? "", bytes);
                return reply.code(204).send();
            });
        });
    });

    const sweep = () => store.sweep().then((n) => n && logger.info({ removed: n }, "course drafts expired"), (e) => logger.warn({ err: e }, "course draft sweep failed"));
    let timer: NodeJS.Timeout | undefined;
    app.addHook("onReady", async () => {
        // Volume gắn sai quyền (root) thì chỉ lỗi ở lần PUT đầu: báo ngay lúc khởi động cho dễ thấy.
        await mkdir(store.dir, { recursive: true })
            .then(() => access(store.dir, constants.W_OK))
            .catch((e) => logger.error({ err: e, dir: store.dir }, "course draft dir not writable"));
        void sweep();
        timer = setInterval(sweep, SWEEP_EVERY_MS).unref();
    });
    app.addHook("onClose", async () => clearInterval(timer));
}

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: { code: "DRAFT_NOT_FOUND", message: "Không có (sai mã, hết hạn giữ, hoặc bản nháp chưa đủ media)." } });

async function guard(reply: FastifyReply, run: () => Promise<unknown>) {
    try {
        return await run();
    } catch (e) {
        if (e instanceof DraftStoreError) return reply.code(e.status).send({ error: { code: e.code, message: e.message } });
        throw e;
    }
}

import type { FastifyInstance, FastifyReply } from "fastify";
import type { TSchema } from "@sinclair/typebox";
import { Value } from "@sinclair/typebox/value";
import { requireServiceKey } from "./auth.js";
import { ActivityGenerateRequest, generateActivity, SOURCE_MAX_CHARS, validateActivityInput, type ActivityGenerateRequestT } from "../evaluation/activity-generate.js";
import { CourseOutlineRequest, generateOutline, validateOutlineInput, type CourseOutlineRequestT } from "../evaluation/course-outline.js";
import { cachedHint, generateHint, HintRequest, prepareHint, type HintRequestT } from "../evaluation/hint.js";
import { CodeDebugRequest, debugCode, type CodeDebugRequestT } from "../evaluation/code-debug.js";
import {
    cachedFeedback,
    generateFeedback,
    PronunciationFeedbackRequest,
    PronunciationWarrantRequest,
    preparePronunciation,
    requestWarrant,
    type PronunciationFeedbackRequestT,
    type PronunciationWarrantRequestT,
} from "../evaluation/pronunciation.js";
import { cachedTranslation, translateActivity, TranslateRequest, type TranslateRequestT } from "../evaluation/translate.js";
import { translateTexts, TranslateTextsRequest, validateTextsInput, type TranslateTextsRequestT } from "../evaluation/translate-texts.js";
import { AiActionError } from "../billing/charged.js";
import { config } from "../config.js";
import { detectKind, extractText } from "../kb/extract.js";
import { logger } from "../logger.js";
import { createHash } from "node:crypto";
import { recentEntries } from "../evaluation/recent-activities.js";

/**
 * API cho BE moov-app (gate service-key). Mọi tính năng AI của Moov App đang MIỄN PHÍ (BE chốt 2026-11-25):
 * không root_id/partner_id, không qua runCharged. Lỗi theo dạng hợp đồng `{ error: { code, message } }`, riêng 502 là
 * `{ error: "..." }`.
 */

function invalidBody(reply: FastifyReply, schema: TSchema, body: unknown) {
    const first = [...Value.Errors(schema, body)][0];
    return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: first ? `${first.path || "body"}: ${first.message}` : "Body không hợp lệ." } });
}

/** Gọi AI không tính credit: quá hạn hoặc BE ngắt kết nối thì huỷ lượt gọi để khỏi tốn token vô ích. */
async function runFree<T>(reply: FastifyReply, deadlineMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> {
    const gone = new AbortController();
    reply.raw.on("close", () => {
        if (!reply.raw.writableFinished) gone.abort();
    });
    try {
        return await run(AbortSignal.any([gone.signal, AbortSignal.timeout(deadlineMs)]));
    } catch (error) {
        if (error instanceof AiActionError) {
            reply.code(error.status).send(error.body);
        } else {
            logger.error({ err: (error as Error).message, url: reply.request.url }, "moov-app AI call failed");
            reply.code(502).send({ error: (error as Error).message });
        }
        return undefined;
    }
}

export function registerMoovAppRoutes(app: FastifyInstance) {
    // shortcut: đường kiểm TẠM (09/12) để biết BE gửi trường nào khác nhau giữa các lượt của 1 job Studio (chống trùng câu không ăn);
    // chỉ trả mã băm 8 ký tự + độ dài, không trả nội dung. Xoá khi đã sửa recentKey.
    app.get("/api/moov-app/debug/recent-keys", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        // Đúng thứ tự mảng trong recentKey (activity-generate.ts).
        const names = ["root_id", "partner_id", "lesson_kind", "subject", "level", "learner_age", "instruction_language", "content_language", "topic", "objective", "instructions", "source"];
        return {
            keys: recentEntries().map((e) => {
                const values = JSON.parse(e.key) as unknown[];
                const fields = Object.fromEntries(names.map((n, i) => {
                    const v = values[i] ?? null;
                    const digest = createHash("sha256").update(JSON.stringify(v)).digest("hex").slice(0, 8);
                    return [n, v === null ? null : `${digest}/${String(v).length}`];
                }));
                return { age_seconds: e.ageSeconds, items: e.items, fields };
            }),
        };
    });

    /** POST /api/moov-app/activities/generate — sinh 1 Activity. BE chỉ gửi `activity` sang API lưu bài, bỏ `meta`. */
    app.post<{ Body: unknown }>("/api/moov-app/activities/generate", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(ActivityGenerateRequest, req.body)) return invalidBody(reply, ActivityGenerateRequest, req.body);
        const input = req.body as ActivityGenerateRequestT;
        const issue = validateActivityInput(input);
        if (issue) return reply.code(400).send({ error: issue });

        const result = await runFree(reply, config.chat.reportDraftDeadlineMs, (signal) => generateActivity(input, signal));
        if (!result) return;
        return {
            activity: result.activity,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/activities/translate — bấm 1 nút dịch cả bài tập đã sinh (Việt ↔ Anh). Trả activity cùng cấu
     * trúc, chỉ chữ được dịch. Bài đã dịch rồi (cùng chữ, cùng ngôn ngữ đích) → trả từ cache, không gọi AI.
     */
    app.post<{ Body: unknown }>("/api/moov-app/activities/translate", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(TranslateRequest, req.body)) return invalidBody(reply, TranslateRequest, req.body);
        const input = req.body as TranslateRequestT;
        // Trần content 32.000 ký tự theo hợp đồng V1: bài đúng hợp đồng không bao giờ vượt, quá thì chắc chắn gửi nhầm.
        if (JSON.stringify(input.activity.content).length > 32_000) {
            return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "activity.content vượt 32.000 ký tự." } });
        }

        const hit = cachedTranslation(input);
        if (hit) return { activity: hit.activity, cached: true, meta: { model: hit.model, prompt_tokens: 0, completion_tokens: 0 } };
        const result = await runFree(reply, config.chat.reportDraftDeadlineMs, (signal) => translateActivity(input, signal));
        if (!result) return;
        return {
            activity: result.activity,
            cached: false,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/texts/translate — dịch chữ RỜI của khóa (tên khóa, mô tả, tên chương, tên bài học) khi thêm ngôn ngữ cho khóa. Mỗi ô có `key` (BE tự đặt, vd id chương) và trần
     * độ dài; trả `translations: [{key, text}]` theo thứ tự của request, CHỈ gồm ô dịch được (ô hỏng nằm trong `skipped`). Ô đã dịch rồi (cùng chữ, cùng ngôn ngữ đích) lấy từ cache, không gọi AI.
     */
    app.post<{ Body: unknown }>("/api/moov-app/texts/translate", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(TranslateTextsRequest, req.body)) return invalidBody(reply, TranslateTextsRequest, req.body);
        const input = req.body as TranslateTextsRequestT;
        const issue = validateTextsInput(input);
        if (issue) return reply.code(400).send({ error: issue });
        const result = await runFree(reply, config.chat.reportDraftDeadlineMs, (signal) => translateTexts(input, signal));
        if (!result) return;
        return {
            translations: result.translations,
            // Ô không dịch được (hỏng 2 lần): vắng trong `translations`, BE để trống cho giáo viên tự nhập.
            skipped: result.skipped,
            cached: result.calls === 0,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/activities/hint — học sinh làm sai, bấm "Gợi ý" (bài có hint_enabled) → 1 gợi ý theo bậc 1–3,
     * không lộ đáp án. Nhiều học sinh sai giống nhau ở cùng câu → trả từ cache, không gọi AI.
     */
    app.post<{ Body: unknown }>("/api/moov-app/activities/hint", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(HintRequest, req.body)) return invalidBody(reply, HintRequest, req.body);
        const prepared = prepareHint(req.body as HintRequestT);
        if ("error" in prepared) return reply.code(400).send({ error: prepared.error });

        const level = prepared.input.hint_level;
        const hit = cachedHint(prepared);
        if (hit) return { hint: hit.hint, hint_level: level, cached: true, meta: { model: hit.model, prompt_tokens: 0, completion_tokens: 0 } };
        const result = await runFree(reply, config.chat.hintDeadlineMs, (signal) => generateHint(prepared, signal));
        if (!result) return;
        return {
            hint: result.hint,
            hint_level: level,
            cached: false,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/code/debug — học sinh bấm "Nhờ AI tìm lỗi" ở bài CODE_TEXT → giải thích chỗ sai + số dòng, không viết
     * lời giải. Hợp đồng do BE viết (AI_CODE_DEBUG_HOP_DONG.md): moov-app chỉ đọc `explanation`, `line`; `meta` bị bỏ qua.
     */
    app.post<{ Body: unknown }>("/api/moov-app/code/debug", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(CodeDebugRequest, req.body)) return invalidBody(reply, CodeDebugRequest, req.body);
        const result = await runFree(reply, config.chat.codeDebugDeadlineMs, (signal) => debugCode(req.body as CodeDebugRequestT, signal));
        if (!result) return;
        return {
            explanation: result.explanation,
            line: result.line,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/pronunciation/warrant — vé (warrant) để app gọi máy chấm nói Alibaba bằng SDK. AppSecret ở lại
     * ai-service; vé dùng 2 giờ, gắn với user_id. Không gọi AI.
     */
    app.post<{ Body: unknown }>("/api/moov-app/pronunciation/warrant", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(PronunciationWarrantRequest, req.body)) return invalidBody(reply, PronunciationWarrantRequest, req.body);
        return runFree(reply, config.chat.pronunciationDeadlineMs, (signal) => requestWarrant(req.body as PronunciationWarrantRequestT, signal));
    });

    /**
     * POST /api/moov-app/pronunciation/feedback — app gửi kết quả chấm của Alibaba → lời nhận xét dễ hiểu + các từ cần sửa
     * (để app tô màu). Nhiều người đọc cùng câu, yếu cùng từ → trả từ cache, không gọi AI.
     */
    app.post<{ Body: unknown }>("/api/moov-app/pronunciation/feedback", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(PronunciationFeedbackRequest, req.body)) return invalidBody(reply, PronunciationFeedbackRequest, req.body);
        const prepared = preparePronunciation(req.body as PronunciationFeedbackRequestT);
        if ("error" in prepared) return reply.code(400).send({ error: prepared.error });

        // Không nghe thấy gì thì không tô từ nào: lời nhận xét chỉ bảo đọc lại.
        const focus_words = prepared.heard ? prepared.focus.map((f) => f.word) : [];
        const hit = cachedFeedback(prepared);
        if (hit) return { feedback: hit.feedback, focus_words, cached: true, meta: { model: hit.model, prompt_tokens: 0, completion_tokens: 0 } };
        const result = await runFree(reply, config.chat.pronunciationDeadlineMs, (signal) => generateFeedback(prepared, signal));
        if (!result) return;
        return {
            feedback: result.feedback,
            focus_words,
            cached: false,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/courses/outline — "AI tạo cả khóa" bước 1: dàn bài chương → bài học → kế hoạch bài tập.
     * Giáo viên sửa dàn bài, rồi BE gọi /activities/generate cho từng mục plan.
     */
    app.post<{ Body: unknown }>("/api/moov-app/courses/outline", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(CourseOutlineRequest, req.body)) return invalidBody(reply, CourseOutlineRequest, req.body);
        const input = req.body as CourseOutlineRequestT;
        const issue = validateOutlineInput(input);
        if (issue) return reply.code(400).send({ error: issue });

        const result = await runFree(reply, config.chat.courseOutlineDeadlineMs, (signal) => generateOutline(input, signal));
        if (!result) return;
        return {
            outline: result.outline,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/sources/extract — multipart 1 file (PDF, Word .docx, .txt/.md) → chữ cho `source.text`.
     * Không gọi AI nên không trừ credit. Tách khỏi API sinh bài: BE gửi file 1 lần, dùng lại chữ cho nhiều lần sinh
     * (mỗi lần sinh chỉ ra 1 Activity), và giáo viên sửa được chữ trước khi tạo bài.
     */
    app.post("/api/moov-app/sources/extract", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const fail = (status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });
        const file = req.isMultipart() ? await req.file() : undefined;
        if (!file) return fail(400, "INVALID_REQUEST", "Cần gửi 1 file qua multipart/form-data.");
        // Đọc hết file trước khi trả lỗi: bỏ dở luồng upload thì request có thể treo.
        let bytes: Buffer;
        try {
            bytes = await file.toBuffer();
        } catch (e) {
            if ((e as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") return fail(413, "FILE_TOO_LARGE", "File lớn hơn 20MB.");
            throw e;
        }
        const kind = detectKind(file.filename, file.mimetype, bytes);
        if (!kind) return fail(400, "FILE_TYPE_NOT_SUPPORTED", "Chỉ nhận PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), trang web (.html) hoặc file chữ (.txt, .md, .csv).");
        let text: string;
        try {
            text = await extractText(bytes, kind);
        } catch (e) {
            logger.warn({ err: e, kind, bytes: bytes.length }, "source extract failed");
            return fail(422, "FILE_UNREADABLE", "Không đọc được file: file hỏng, có mật khẩu hoặc không phải tài liệu chữ (ví dụ ảnh đổi đuôi).");
        }
        if (!text) return fail(422, "FILE_NO_TEXT", "File không có chữ đọc được, có thể là PDF scan hoặc ảnh. Hiện chưa hỗ trợ đọc chữ trong ảnh.");
        return { text: text.slice(0, SOURCE_MAX_CHARS), file_kind: kind, total_chars: text.length, truncated: text.length > SOURCE_MAX_CHARS };
    });
}

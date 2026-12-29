import { createWriteStream } from "node:fs";
import { mkdtemp, open, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { AiActionError } from "../billing/charged.js";
import type { FastifyInstance } from "fastify";
import { Value } from "@sinclair/typebox/value";
import { requireServiceKey } from "./auth.js";
import { invalidBody, runFree } from "./run-free.js";
import { ActivityGenerateRequest, generateActivity, SOURCE_MAX_CHARS, validateActivityInput, type ActivityGenerateRequestT } from "../evaluation/activity-generate.js";
import { CourseOutlineRequest, generateOutline, validateOutlineInput, type CourseOutlineRequestT } from "../evaluation/course-outline.js";
import { cachedHint, generateHint, HintRequest, prepareHint, type HintRequestT } from "../evaluation/hint.js";
import { CodeDebugRequest, debugCode, type CodeDebugRequestT } from "../evaluation/code-debug.js";
import { prepareLines, prepareTts, synthesize, synthesizeLines, TtsRequest, type TtsRequestT } from "../evaluation/tts.js";
import { askBuddy, BUDDY_IMAGE_MAX_BYTES, BuddyRequest, buddyImage, type BuddyRequestT } from "../evaluation/buddy.js";
import { BUDDY_PROMPT_VERSION, LOOKUP_PROMPT_VERSION, PARENT_PULSE_PROMPT_VERSION, SPEAKING_GRADE_PROMPT_VERSION, WRITING_GRADE_PROMPT_VERSION } from "../prompt/builder.js";
import { gradeSpeaking, SPEAKING_MAX_BYTES, SPEAKING_MAX_FILES, SPEAKING_RUBRIC_VERSION, SpeakingGradeRequest, speakingGradeIssue, type SpeakingGradeRequestT } from "../evaluation/speaking-grade.js";
import { gradeWriting, WRITING_RUBRIC_VERSION, WritingGradeRequest, writingGradeIssue, type WritingGradeRequestT } from "../evaluation/writing-grade.js";
import { ParentPulseRequest, parentPulseIssue, writeParentPulse, type ParentPulseRequestT } from "../evaluation/parent-pulse.js";
import { lookup, LookupRequest, lookupIssue, type LookupRequestT } from "../evaluation/lookup.js";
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
import {
    checkPronunciationText,
    PRONUN_MAX_AUDIO_BYTES,
    PRONUN_MAX_TEXT,
    isLongReading,
    PronunciationCheckRequest,
    scorePronunciation,
    textNotSupported,
    type PronunciationCheckRequestT,
} from "../evaluation/pronunciation-score.js";
import { cachedTranslation, languageIssue, translateActivity, TranslateRequest, type TranslateRequestT } from "../evaluation/translate.js";
import { translateTexts, TranslateTextsRequest, validateTextsInput, type TranslateTextsRequestT } from "../evaluation/translate-texts.js";
import { config } from "../config.js";
import { detectKind, docxWithImages, extractPdf, extractPdfFile, extractText, imageMediaType, legacyOffice, normalize, pptxWithImages, rawImageMark, truncateText, type ImageMediaType, type RawImage } from "../kb/extract.js";
import { isEmptyOcrText, isScannedPdf, joinPages, ocrDocument, ocrResponse, scanPages, UNREADABLE_PAGE } from "../evaluation/ocr.js";
import { describeImages, pdfImagePages, pdfImages, pickImages, placeImages } from "../evaluation/source-images.js";
import { logger } from "../logger.js";

/**
 * API cho BE moov-app (gate service-key). Mọi tính năng AI của Moov App đang MIỄN PHÍ (BE chốt 2026-11-25):
 * không root_id/partner_id, không qua runCharged. Lỗi theo dạng hợp đồng `{ error: { code, message } }`, riêng 502 là
 * `{ error: "..." }`.
 */

const TOO_LONG = "Bài đọc dài hơn 1.000 ký tự.";

// shortcut: cờ trong tiến trình, chỉ đúng khi chạy 1 instance ai-service; nhiều instance thì cần khoá chung (Redis/DB).
let imageJobBusy = false;
/** File nguồn: tới 400 MB (issue 21 hộp thư, chủ dự án chốt 28/12). Trên 30 MB thì chỉ nhận PDF, đọc thẳng từ đĩa (container trần 400 MB RAM). */
export const SOURCE_MAX_FILE_BYTES = 400 * 1024 * 1024;
export const SOURCE_IN_MEMORY_BYTES = 30 * 1024 * 1024;
/** Tối đa 2 file lớn cùng lúc: mỗi file chiếm tới 400 MB đĩa tạm. */
let bigFiles = 0;
const bigFileWaiters: (() => void)[] = [];
export async function withBigFileSlot<T>(fn: () => Promise<T>): Promise<T> {
    // Hết chỗ thì xếp hàng; người ra trao thẳng chỗ cho người đứng đầu hàng (khỏi bị người mới chen).
    if (bigFiles >= 2) await new Promise<void>((resolve) => bigFileWaiters.push(resolve));
    else bigFiles++;
    try {
        return await fn();
    } finally {
        const next = bigFileWaiters.shift();
        if (next) next();
        else bigFiles--;
    }
}
/** Upload dừng giữa chừng mà không đóng kết nối (Fastify không tự hết giờ) → bỏ, khỏi giữ chỗ và file tạm mãi. App chờ 180 giây mỗi file. */
const UPLOAD_MAX_MS = 170_000;
const PDFTOTEXT_MAX_MS = 150_000;

export function registerMoovAppRoutes(app: FastifyInstance) {
    /** POST /api/moov-app/activities/generate — sinh 1 Activity. BE chỉ gửi `activity` sang API lưu bài, bỏ `meta`. */
    app.post<{ Body: unknown }>("/api/moov-app/activities/generate", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(ActivityGenerateRequest, req.body)) return invalidBody(reply, ActivityGenerateRequest, req.body);
        const input = req.body as ActivityGenerateRequestT;
        const issue = validateActivityInput(input);
        if (issue) return reply.code(400).send({ error: issue });

        const result = await runFree(reply, config.chat.activityGenerateDeadlineMs, (signal) => generateActivity(input, signal));
        if (!result) return;
        return {
            activity: result.activity,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens, ...(input.difficulty ? { difficulty: input.difficulty } : {}) },
        };
    });

    /**
     * POST /api/moov-app/activities/translate — bấm 1 nút dịch cả bài tập đã sinh (Việt ↔ Anh, hoặc sang zh, fr, es, id kèm `source_language`). Trả activity cùng cấu
     * trúc, chỉ chữ được dịch. Bài đã dịch rồi (cùng chữ, cùng ngôn ngữ đích) → trả từ cache, không gọi AI.
     */
    app.post<{ Body: unknown }>("/api/moov-app/activities/translate", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(TranslateRequest, req.body)) return invalidBody(reply, TranslateRequest, req.body);
        const input = req.body as TranslateRequestT;
        const pair = languageIssue(input, true);
        if (pair) return reply.code(400).send({ error: pair });
        // Trần content 32.000 ký tự theo hợp đồng V1: bài đúng hợp đồng không bao giờ vượt, quá thì chắc chắn gửi nhầm.
        if (JSON.stringify(input.activity.content).length > 32_000) {
            return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "activity.content vượt 32.000 ký tự." } });
        }

        const hit = cachedTranslation(input);
        if (hit) return { activity: hit.activity, cached: true, meta: { model: hit.model, prompt_tokens: 0, completion_tokens: 0, ...(input.glossary ? { glossary_missed: hit.glossaryMissed } : {}) } };
        const result = await runFree(reply, config.chat.activityTranslateDeadlineMs, (signal) => translateActivity(input, signal));
        if (!result) return;
        return {
            activity: result.activity,
            cached: false,
            // glossary_missed: số ô chữ vẫn thiếu thuật ngữ glossary sau lượt làm lại (chỉ có khi gửi glossary) → BE gắn cờ cần kiểm tra.
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens, ...(input.glossary ? { glossary_missed: result.glossaryMissed } : {}) },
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
        const result = await runFree(reply, config.chat.activityTranslateDeadlineMs, (signal) => translateTexts(input, signal));
        if (!result) return;
        return {
            translations: result.translations,
            // Ô không dịch được (hỏng 2 lần): vắng trong `translations`, BE để trống cho giáo viên tự nhập.
            skipped: result.skipped,
            cached: result.calls === 0,
            meta: { model: result.model, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens, ...(input.glossary ? { glossary_missed: result.glossaryMissed } : {}) },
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

    /** POST /api/moov-app/code/buddy — trẻ hỏi tự do về dự án khối; Buddy gợi mở để em tự làm. */
    // Body = ảnh base64 (~2,8 MB) + phần chữ (≤ 1 MB) + block_tree (≤ 2 MB, trần riêng): dự án nhiều nhân vật không bị tính vào trần chữ.
    app.post<{ Body: unknown }>("/api/moov-app/code/buddy", {
        bodyLimit: 6 * 1024 * 1024,
        // Kiểm key trước khi nhận body: không có key thì không bắt server đọc 4 MB.
        onRequest: async (req, reply) => {
            if (!requireServiceKey(req, reply)) return reply;
        },
        // Phần chữ và block_tree có trần riêng nên body vượt 6 MB gần như luôn do ảnh: báo rõ thay cho lỗi 413 mặc định của Fastify.
        errorHandler: (error, _req, reply) => {
            if (error.code !== "FST_ERR_CTP_BODY_TOO_LARGE") throw error;
            reply.code(400).send({ error: { code: "INVALID_REQUEST", message: `Ảnh lớn hơn ${BUDDY_IMAGE_MAX_BYTES / 1024 / 1024} MB (hoặc body vượt 6 MB).` } });
        },
    }, async (req, reply) => {
        if (!Value.Check(BuddyRequest, req.body)) return invalidBody(reply, BuddyRequest, req.body);
        const input = req.body as BuddyRequestT;
        if (!input.question.trim()) return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "question không được để trống." } });
        const tree = input.project_summary?.block_tree;
        if (tree !== undefined && Buffer.byteLength(JSON.stringify(tree) ?? "") > 2 * 1024 * 1024) return reply.code(413).send({ error: { code: "INVALID_REQUEST", message: "block_tree vượt 2 MB." } });
        const text = { ...input, image: undefined, project_summary: input.project_summary && { ...input.project_summary, block_tree: undefined } };
        if (Buffer.byteLength(JSON.stringify(text)) > 1024 * 1024) return reply.code(413).send({ error: { code: "INVALID_REQUEST", message: "Body vượt 1 MB (không tính ảnh và block_tree)." } });
        const image = input.image ? buddyImage(input.image) : null;
        if (image && "error" in image) return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: image.error } });
        const result = await runFree(reply, config.chat.hintDeadlineMs, (signal) => askBuddy(input, signal));
        if (!result) return;
        return {
            answer: result.answer,
            meta: { model: result.model, prompt_version: BUDDY_PROMPT_VERSION, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/parent-pulse — nhận xét tiến độ ngắn cho phụ huynh sau một mốc học (hợp đồng BE 16/12). BE chèn vào email;
     * lỗi hoặc quá hạn (BE chờ 20s) thì BE gửi mẫu email cũ. Gọi con là "con"/"your child", không có tên thật.
     */
    app.post<{ Body: unknown }>("/api/moov-app/parent-pulse", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(ParentPulseRequest, req.body)) return invalidBody(reply, ParentPulseRequest, req.body);
        const input = req.body as ParentPulseRequestT;
        const issue = parentPulseIssue(input);
        if (issue) return reply.code(400).send({ error: issue });
        const result = await runFree(reply, config.chat.hintDeadlineMs, (signal) => writeParentPulse(input, signal));
        if (!result) return;
        return {
            summary: result.summary,
            strengths: result.strengths,
            next_steps: result.next_steps,
            meta: { model: result.model, prompt_version: PARENT_PULSE_PROMPT_VERSION, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/writing/grade — chấm một bài Luyện viết tiếng Anh theo thang Cambridge (W1), IELTS (W2) hoặc TOEIC Writing (W3), hợp đồng BE 23/12 mục 4.1. moov-app chờ 45 giây.
     * Bài của học sinh không lưu, không log: lỗi chỉ log mã (`privateInput`), mọi lỗi theo dạng `{ error: { code, message } }`.
     */
    app.post<{ Body: unknown }>("/api/moov-app/writing/grade", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(WritingGradeRequest, req.body)) return invalidBody(reply, WritingGradeRequest, req.body);
        const input = req.body as WritingGradeRequestT;
        const issue = writingGradeIssue(input);
        if (issue) return reply.code(400).send({ error: issue });
        const graded = await runFree(reply, config.chat.writingGradeDeadlineMs, (signal) => gradeWriting(input, signal), { privateInput: true });
        if (!graded) return;
        return {
            ...graded.result,
            meta: { model: graded.model, rubric_version: WRITING_RUBRIC_VERSION, prompt_version: WRITING_GRADE_PROMPT_VERSION, prompt_tokens: graded.usage.promptTokens, completion_tokens: graded.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/lookup — học sinh bôi đen chữ ở trang học: 1 từ → tra từ điển (nghĩa theo từ loại, phiên âm, ví dụ), cụm/câu/đoạn → dịch
     * (hợp đồng 22/12). BE tính lượt miễn phí/Kim cương; ai-service miễn phí như mọi API Moov App. moov-app đọc 15 giây.
     */
    app.post<{ Body: unknown }>("/api/moov-app/lookup", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(LookupRequest, req.body)) return invalidBody(reply, LookupRequest, req.body);
        const input = req.body as LookupRequestT;
        const issue = lookupIssue(input);
        if (issue) return reply.code(400).send({ error: issue });
        const result = await runFree(reply, config.chat.lookupDeadlineMs, (signal) => lookup(input, signal));
        if (!result) return;
        return {
            kind: result.kind,
            source_language: result.source_language,
            target_language: result.target_language,
            text: result.text,
            word: result.word,
            translation: result.translation,
            cached: result.cached,
            meta: { model: result.model, prompt_version: LOOKUP_PROMPT_VERSION, prompt_tokens: result.usage.promptTokens, completion_tokens: result.usage.completionTokens },
        };
    });

    /**
     * POST /api/moov-app/tts — đọc to (BE 12/12 mục 8.1). Thành công trả BYTE audio mp3 (Google Chirp 3 HD, mono 24 kHz), không phải JSON; lỗi vẫn là
     * JSON `{ error: { code, message } }`. Câu đã đọc lấy từ cache (header `x-tts-cached: true`), không gọi lại máy đọc.
     * Bài nghe (26/12) gửi `lines` thay `text`: nhiều giọng nối thành một file, chỉ đọc bằng Google (không dự phòng Alibaba vì khác định dạng mp3).
     */
    app.post<{ Body: unknown }>("/api/moov-app/tts", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(TtsRequest, req.body)) return invalidBody(reply, TtsRequest, req.body);
        const body = req.body as TtsRequestT;
        if ((body.text === undefined) === (body.lines === undefined)) return reply.code(400).send({ error: { code: "INVALID_REQUEST", message: "Gửi một trong hai: text hoặc lines." } });
        const prepared = body.lines ? prepareLines({ ...body, lines: body.lines }) : prepareTts({ ...body, text: body.text! });
        if ("error" in prepared) return reply.code(400).send({ error: prepared.error });
        const result = "lines" in prepared
            ? await runFree(reply, config.chat.ttsLinesDeadlineMs, (signal) => synthesizeLines(prepared, signal))
            : await runFree(reply, config.chat.ttsDeadlineMs, (signal) => synthesize(prepared, signal));
        if (!result) return;
        return reply.header("content-type", result.contentType).header("x-tts-cached", String(result.cached)).header("x-tts-model", result.model).send(result.audio);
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
     * POST /api/moov-app/speaking/pronunciation — chấm đọc to (hợp đồng BE 23/12 mục 4.2, thay `/v1/pronunciation`). multipart `text`, `language` = en,
     * `audio` webm/mp4/wav ≤ 2 MB. Câu ≤ 200 ký tự và ≤ 60 từ (bản ghi ≤ 15 giây): dừng sau `PRONUN_DEADLINE_MS` 12 giây, moov-app chờ 15 giây.
     * Bài đọc dài hơn (tới 1.000 ký tự, 150 từ, bản ghi 60 giây; máy chấm tự cắt câu): dừng sau `PRONUN_LONG_DEADLINE_MS` 50 giây, moov-app chờ 55 giây.
     * Không lưu, không log câu hay giọng nói; mọi lỗi `{ error: { code, message } }`.
     */
    app.post("/api/moov-app/speaking/pronunciation", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const startedAt = Date.now(); // hạn tính từ lúc nhận request, gồm cả lúc đọc upload
        const fail = (status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });
        if (!req.isMultipart()) return fail(400, "INVALID_REQUEST", "Cần gửi multipart/form-data gồm text, language, audio.");
        const fields: Record<string, string> = {};
        let audio: Buffer | undefined;
        let tooBig = false;
        try {
            // Đọc hết mọi phần trước khi trả lời: bỏ dở luồng upload thì request có thể treo.
            for await (const part of req.parts({ limits: { fileSize: PRONUN_MAX_AUDIO_BYTES, files: 1, fields: 8, fieldSize: 4096 } })) {
                if (part.type === "field") fields[part.fieldname] = String(part.value);
                else {
                    const bytes = await part.toBuffer();
                    // toBuffer chỉ ném lỗi khi thấy cờ cắt giữa chừng; cờ đặt sau mảnh cuối thì nhận về bản bị cắt (xem sources/extract).
                    if (part.file.truncated) tooBig = true;
                    else if (part.fieldname === "audio") audio = bytes;
                }
            }
        } catch (e) {
            if ((e as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") return fail(400, "INVALID_REQUEST", "Bản ghi lớn hơn 2 MB.");
            return fail(400, "INVALID_REQUEST", "multipart không hợp lệ (chỉ gửi một file audio).");
        }
        if (tooBig) return fail(400, "INVALID_REQUEST", "Bản ghi lớn hơn 2 MB.");
        const text = (fields.text ?? "").trim();
        if (!text) return fail(400, "INVALID_REQUEST", "Thiếu text (câu học sinh phải đọc).");
        if ([...text].length > PRONUN_MAX_TEXT) return reply.code(400).send(textNotSupported(TOO_LONG));
        if ((fields.language ?? "en").trim().toLowerCase() !== "en") return fail(400, "INVALID_REQUEST", "Hiện chỉ chấm tiếng Anh (language = en).");
        if (!audio?.length) return fail(400, "INVALID_REQUEST", "Thiếu file audio.");
        if (!config.pronun.url || !config.pronun.key) return fail(503, "NOT_CONFIGURED", "Chấm phát âm chưa được bật trên máy chủ AI.");
        const left = Math.max(1_000, startedAt + (isLongReading(text) ? config.pronun.longDeadlineMs : config.pronun.deadlineMs) - Date.now());
        return runFree(reply, left, (signal) => scorePronunciation(text, audio, signal, left), { privateInput: true });
    });

    /**
     * POST /api/moov-app/speaking/grade — chấm nói tự do (N2 Cambridge, N3 IELTS + TOEIC câu 1–11, câu 1–2 đọc to không gọi model; hợp đồng BE 23/12 mục 4.3): multipart `payload` (JSON) + một file mỗi `audio_field`, 1–12 file,
     * tổng ≤ 20 MB và ≤ 10 phút. Dừng sau `SPEAKING_GRADE_DEADLINE_MS` 100 giây tính từ lúc nhận request, moov-app chờ 110 giây.
     * Không lưu, không log giọng nói hay bản chữ; mọi lỗi `{ error: { code, message } }`.
     */
    app.post("/api/moov-app/speaking/grade", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const startedAt = Date.now();
        const fail = (status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });
        if (!req.isMultipart()) return fail(400, "INVALID_REQUEST", "Cần gửi multipart/form-data gồm payload và các file ghi âm.");
        let payload: string | undefined;
        const audio = new Map<string, Buffer>();
        let [total, tooBig] = [0, false];
        try {
            // Đọc hết mọi phần trước khi trả lời: bỏ dở luồng upload thì request có thể treo.
            // fieldSize 1 MB: 12 phần × (đề + mô tả tranh 4.000 ký tự) mà BE ghi \uXXXX thì gần 300 KB.
            for await (const part of req.parts({ limits: { fileSize: SPEAKING_MAX_BYTES, files: SPEAKING_MAX_FILES, fields: 4, fieldSize: 1_000_000 } })) {
                if (part.type === "field") {
                    // phần payload gửi kèm Content-Type application/json (Spring MultipartBodyBuilder mặc định) thì @fastify/multipart đã đọc thành object
                    if (part.fieldname === "payload") payload = typeof part.value === "string" ? part.value : JSON.stringify(part.value);
                } else if (tooBig) {
                    for await (const _ of part.file); // đã quá 20 MB: đọc bỏ phần còn lại, đừng giữ 12 × 20 MB trong RAM
                } else {
                    const bytes = await part.toBuffer();
                    // toBuffer chỉ ném lỗi khi thấy cờ cắt giữa chừng; cờ đặt sau mảnh cuối thì nhận về bản bị cắt (xem sources/extract).
                    total += bytes.length;
                    if (part.file.truncated || total > SPEAKING_MAX_BYTES) {
                        tooBig = true;
                        audio.clear();
                    } else audio.set(part.fieldname, bytes);
                }
            }
        } catch (e) {
            const code = (e as { code?: string }).code;
            if (code === "FST_REQ_FILE_TOO_LARGE") return fail(400, "INVALID_REQUEST", "Bản ghi lớn hơn 20 MB.");
            if (code === "FST_FILES_LIMIT") return fail(400, "INVALID_REQUEST", `Tối đa ${SPEAKING_MAX_FILES} file ghi âm.`);
            return fail(400, "INVALID_REQUEST", "multipart không hợp lệ.");
        }
        if (tooBig) return fail(400, "INVALID_REQUEST", "Tổng các bản ghi lớn hơn 20 MB.");
        let body: unknown;
        try {
            body = JSON.parse(payload ?? "");
        } catch {
            return fail(400, "INVALID_REQUEST", "Thiếu payload hoặc payload không phải JSON.");
        }
        if (!Value.Check(SpeakingGradeRequest, body)) return invalidBody(reply, SpeakingGradeRequest, body);
        const input = body as SpeakingGradeRequestT;
        const issue = speakingGradeIssue(input);
        if (issue) return reply.code(400).send({ error: issue });
        const missing = input.responses.find((r) => !audio.get(r.audio_field)?.length);
        if (missing) return fail(400, "INVALID_REQUEST", `Thiếu file ghi âm của phần ${missing.id} (${missing.audio_field}).`);
        if (!config.pronun.url || !config.pronun.key) return fail(503, "NOT_CONFIGURED", "Chấm nói chưa được bật trên máy chủ AI.");
        const endAt = startedAt + config.chat.speakingGradeDeadlineMs;
        const graded = await runFree(reply, Math.max(1_000, endAt - Date.now()), (signal) => gradeSpeaking(input, audio, endAt, signal), { privateInput: true });
        if (!graded) return;
        return {
            ...graded.result,
            meta: {
                model: graded.model,
                rubric_version: SPEAKING_RUBRIC_VERSION,
                prompt_version: SPEAKING_GRADE_PROMPT_VERSION,
                prompt_tokens: graded.usage.promptTokens,
                completion_tokens: graded.usage.completionTokens,
                engine: graded.engine,
            },
        };
    });

    /**
     * POST /api/moov-app/speaking/pronunciation/check — giáo viên soạn câu đọc to: máy chấm có chấm được câu này không (chữ số, từ máy chưa biết đọc, quá dài),
     * trước khi học sinh đọc (BE 25/12, hộp thư #7). JSON `{text, language?}` → `{supported, message, unsupported_words}`; không chạy model, trả trong vài chục ms.
     */
    app.post<{ Body: unknown }>("/api/moov-app/speaking/pronunciation/check", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        if (!Value.Check(PronunciationCheckRequest, req.body)) return invalidBody(reply, PronunciationCheckRequest, req.body);
        const input = req.body as PronunciationCheckRequestT;
        const fail = (status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });
        const text = input.text.trim();
        if (!text) return fail(400, "INVALID_REQUEST", "Thiếu text (câu học sinh phải đọc).");
        if ((input.language ?? "en").trim().toLowerCase() !== "en") return fail(400, "INVALID_REQUEST", "Hiện chỉ chấm tiếng Anh (language = en).");
        if ([...text].length > PRONUN_MAX_TEXT) return { supported: false, message: TOO_LONG, unsupported_words: [] };
        if (!config.pronun.url || !config.pronun.key) return fail(503, "NOT_CONFIGURED", "Chấm phát âm chưa được bật trên máy chủ AI.");
        return runFree(reply, config.pronun.deadlineMs, (signal) => checkPronunciationText(text, signal), { privateInput: true });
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
     * POST /api/moov-app/sources/extract — multipart 1 file → chữ cho `source.text`; ảnh và PDF scan đi đường OCR (gọi AI, không trừ credit; BE tính tiền theo `ocr.prompt_tokens`/`completion_tokens`).
     * Tách khỏi API sinh bài: BE gửi file 1 lần, dùng lại chữ cho nhiều lần sinh
     * (mỗi lần sinh chỉ ra 1 Activity), và giáo viên sửa được chữ trước khi tạo bài.
     */
    app.post("/api/moov-app/sources/extract", async (req, reply) => {
        if (!requireServiceKey(req, reply)) return;
        const fail = (status: number, code: string, message: string) => reply.code(status).send({ error: { code, message } });
        // T6: `?images=1` → trả kèm ảnh trong file (mô tả + cờ có chữ). BE gọi từ job nền: đọc tới OCR_JOB_MAX_PAGES trang scan, hạn SOURCE_JOB_DEADLINE_MS.
        const withImages = /^(1|true)$/i.test(String((req.query as Record<string, unknown> | undefined)?.images ?? ""));
        const maxPages = withImages ? config.ocr.jobMaxPages : config.ocr.maxPages;
        const budgetMs = withImages ? config.ocr.jobDeadlineMs : config.chat.ocrDeadlineMs;
        const startedAt = Date.now();
        /** Phần hạn còn lại tính từ lúc nhận request (BE chờ budget + 10 giây kể từ lúc gửi). */
        const left = () => Math.max(1_000, startedAt + budgetMs - Date.now()); // không âm: AbortSignal.timeout(âm) ném lỗi → 502
        const file = req.isMultipart() ? await req.file({ limits: { fileSize: SOURCE_MAX_FILE_BYTES, files: 1 } }) : undefined;
        if (!file) return fail(400, "INVALID_REQUEST", "Cần gửi 1 file qua multipart/form-data.");
        const upload = file;
        const busy = () => fail(429, "BUSY", "Đang đọc ảnh của một file khác, thử lại sau ít phút.");
        // Đang bận thì đọc bỏ luồng upload (không giữ 30MB trong RAM) rồi mới trả 429: bỏ dở luồng thì request có thể treo.
        if (withImages && imageJobBusy) {
            for await (const chunk of file.file) void chunk;
            return busy();
        }
        // Upload lớn chờ lượt trước khi ghi ra đĩa (đĩa tạm, không phải RAM). Không có Content-Length (gửi chunked) thì coi là lớn.
        if (!(Number(req.headers["content-length"]) <= SOURCE_IN_MEMORY_BYTES)) return withBigFileSlot(() => receive());
        return receive();

        async function receive() {
            const dir = await mkdtemp(path.join(os.tmpdir(), "source-"));
            try {
                return await fromDisk(path.join(dir, "upload"));
            } finally {
                await rm(dir, { recursive: true, force: true });
            }
        }

        async function fromDisk(onDisk: string) {
            // Đọc hết file trước khi trả lỗi: bỏ dở luồng upload thì request có thể treo. Ghi ra đĩa, không giữ cả file trong RAM.
            try {
                await pipeline(upload.file, createWriteStream(onDisk), { signal: AbortSignal.timeout(UPLOAD_MAX_MS) });
            } catch (e) {
                if ((e as { code?: string }).code === "FST_REQ_FILE_TOO_LARGE") return fail(413, "FILE_TOO_LARGE", "File lớn hơn 400MB.");
                if ((e as Error).name === "AbortError" || (e as Error).name === "TimeoutError") return fail(408, "UPLOAD_TIMEOUT", "Tải file lên quá lâu, hãy thử lại.");
                throw e;
            }
            // busboy có thể đặt cờ cắt sau mảnh cuối mà không ném lỗi (trước đây với toBuffer: test 11/15 lần ra 422).
            if (upload.file.truncated) return fail(413, "FILE_TOO_LARGE", "File lớn hơn 400MB.");
            const size = (await stat(onDisk)).size;
            if (size > SOURCE_IN_MEMORY_BYTES) return bigFile(onDisk);
            const bytes = await readFile(onDisk);
            const extract = async () => {
                const legacy = () => fail(400, "FILE_TYPE_NOT_SUPPORTED", "File Word/PowerPoint/Excel đời cũ (.doc, .ppt, .xls) chưa đọc được. Hãy mở file, chọn Lưu thành .docx/.pptx/.xlsx (hoặc PDF) rồi gửi lại.");
                // Byte đầu kiểu Office đời cũ (OLE2) → báo cách lưu lại, kể cả file .doc bị đổi tên thành .docx.
                if (legacyOffice(undefined, bytes)) {
                    // Word/Excel/PowerPoint mới có mật khẩu cũng nằm trong vỏ OLE2 (luồng EncryptedPackage): báo mật khẩu, đừng bảo lưu lại .docx.
                    if (bytes.includes(Buffer.from("EncryptedPackage", "utf16le"))) return fail(422, "FILE_UNREADABLE", "File có mật khẩu nên không đọc được. Hãy gỡ mật khẩu rồi gửi lại.");
                    return legacy();
                }
                const kind = detectKind(upload.filename, upload.mimetype, bytes);
                if (!kind) {
                    if (legacyOffice(upload.filename, bytes)) return legacy();
                    return fail(400, "FILE_TYPE_NOT_SUPPORTED", "Chỉ nhận PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), trang web (.html), file chữ (.txt, .md, .csv) hoặc ảnh PNG/JPG/WebP.");
                }
                const unreadable = (e: unknown) => {
                    logger.warn({ err: e, kind, bytes: bytes.length }, "source extract failed");
                    return fail(422, "FILE_UNREADABLE", "Không đọc được file: file hỏng, có mật khẩu hoặc không phải tài liệu chữ (ví dụ ảnh đổi đuôi).");
                };
                /** Ảnh trong file (chỉ khi `?images=1`): lọc, đánh số theo chữ đã cắt trần, nhờ model mô tả trong phần hạn còn lại. */
                const withSourceImages = async (text: string, raw: RawImage[], signal: AbortSignal) => {
                    const picked = pickImages(text, raw);
                    // Bỏ ảnh xong mà không còn chữ (Word chỉ có ảnh trang trí, PowerPoint toàn hình nhỏ): như đường không xin ảnh.
                    if (!picked.text.replace(/\[ẢNH img-\d+\]/gu, "").trim()) throw new AiActionError(422, { error: { code: "FILE_NO_TEXT", message: "File không có chữ đọc được." } }, "no text after image pick");
                    const source = truncateText(picked.text, SOURCE_MAX_CHARS);
                    // Cắt trần giữa dấu ảnh → bỏ mẩu "[ẢNH img-1" thừa cuối chữ (ảnh đó đếm vào over_limit).
                    if (source.truncated) source.text = source.text.replace(/\[ẢNH[^\]\n]{0,12}$/u, "");
                    const images = placeImages(source.text, picked.images, picked.skipped);
                    const described = images.length && left() > 1000 ? await describeImages(images, source.text, AbortSignal.any([signal, AbortSignal.timeout(left())])) : null;
                    return {
                        ...source,
                        images: images.map(({ data, ...img }) => ({ ...img, data: data.toString("base64") })),
                        image_info: {
                            found: raw.length,
                            returned: images.length,
                            skipped: picked.skipped,
                            model: described?.model ?? null,
                            prompt_tokens: described?.usage.promptTokens ?? 0,
                            completion_tokens: described?.usage.completionTokens ?? 0,
                        },
                    };
                };
                const noImages = withImages ? { images: [], image_info: { found: 0, returned: 0, skipped: { small: 0, decoration: 0, duplicate: 0, format: 0, too_large: 0, over_limit: 0 }, model: null, prompt_tokens: 0, completion_tokens: 0 } } : {};
                // Đường OCR (ảnh, PDF scan): hạn route dài hơn ngân sách trang 10 giây để kịp trả các trang đã đọc.
                const ocr = async (page: { mediaType?: ImageMediaType; pages: number; isPdf: boolean }) => {
                    const result = await runFree(reply, left() + 10_000, (signal) => ocrDocument({ buf: bytes, ...page, signal, budgetMs: left() }));
                    if (!result) return;
                    if (isEmptyOcrText(result.text)) {
                        // Không còn chữ đọc được: có trang lỗi phía model thì cho thử lại (502); còn lại là ảnh trắng hoặc quá mờ (422, không retry).
                        if (result.failed_pages > 0) return fail(502, "OCR_FAILED", "Không đọc được chữ trong file lúc này, thử lại sau.");
                        return fail(422, "FILE_NO_TEXT", result.text.includes(UNREADABLE_PAGE) ? "Ảnh quá mờ, không đọc được chữ. Hãy chụp hoặc scan lại rõ hơn." : "Không thấy chữ trong ảnh/PDF.");
                    }
                    return { ...ocrResponse(result, SOURCE_MAX_CHARS), file_kind: kind, ...noImages };
                };
                if (kind === "image") {
                    if (bytes.length > config.ocr.maxImageBytes) return fail(413, "IMAGE_TOO_LARGE", `Ảnh lớn hơn ${config.ocr.maxImageBytes / 1024 / 1024} MB.`);
                    const mediaType = imageMediaType(bytes);
                    if (!mediaType) return fail(422, "FILE_UNREADABLE", "Không đọc được ảnh này.");
                    return ocr({ mediaType, pages: 1, isPdf: false });
                }
                if (kind === "pdf") {
                    let pdf: Awaited<ReturnType<typeof extractPdf>>;
                    try {
                        pdf = await extractPdf(bytes);
                    } catch (e) {
                        return unreadable(e);
                    }
                    if (isScannedPdf(pdf.text, pdf.pages)) {
                        if (pdf.pages > maxPages) return fail(422, "TOO_MANY_PAGES", `PDF scan có ${pdf.pages} trang, hiện đọc tối đa ${maxPages} trang mỗi lần. Hãy tách file thành các phần tối đa ${maxPages} trang rồi gửi lần lượt.`);
                        return ocr({ pages: pdf.pages, isPdf: true });
                    }
                    // PDF chữ: trang gần như không chữ mà có ảnh là trang scan → OCR riêng trang đó (T6). Quá trần thì đánh dấu, không 422 (trước đây PDF này vẫn đọc được phần chữ).
                    const thin = pdf.pageTexts.some((page) => normalize(page).length < 20);
                    const scans = thin ? scanPages(pdf.pageTexts, await pdfImagePages(bytes)) : [];
                    if (!scans.length && !withImages) {
                        if (!pdf.text) return fail(422, "FILE_NO_TEXT", "File không có chữ đọc được.");
                        return { ...truncateText(pdf.text, SOURCE_MAX_CHARS), file_kind: kind };
                    }
                    const read = scans.slice(0, maxPages);
                    return runFree(reply, left() + 10_000, async (signal) => {
                        // Có xin ảnh: chừa 60 giây cho tách ảnh + mô tả, OCR dùng phần còn lại (ít nhất 10 giây).
                        const ocrBudget = Math.max(10_000, left() - (withImages ? 60_000 : 0));
                        const done = read.length ? await ocrDocument({ buf: bytes, pages: pdf.pages, isPdf: true, signal, budgetMs: ocrBudget, only: read }) : null;
                        const ocrText = new Map(read.map((page, i) => [page, done!.pageTexts[i]!]));
                        const scanSet = new Set(scans);
                        const raw = withImages ? await pdfImages(bytes, new Set(pdf.pageTexts.flatMap((_, i) => (scanSet.has(i + 1) ? [] : [i + 1]))), signal) : [];
                        raw.forEach((img, i) => (img.n = i + 1));
                        const pages = pdf.pageTexts.map((text, i) => {
                            const page = i + 1;
                            const body = ocrText.get(page) ?? (scanSet.has(page) ? `[TRANG ${page} CHƯA ĐỌC: quá ${maxPages} trang scan mỗi lần]` : text);
                            const marks = raw.filter((img) => img.page === page).map((img) => rawImageMark(img.n));
                            return [body, ...marks].join("\n\n");
                        });
                        const text = joinPages(pages, true);
                        const ocrInfo = done ? {
                            ocr: {
                                pages: read.length,
                                skipped_pages: scans.length - read.length,
                                uncertain_marks: done.uncertain_marks,
                                failed_pages: done.failed_pages,
                                model: done.model,
                                prompt_tokens: done.usage.promptTokens,
                                completion_tokens: done.usage.completionTokens,
                            },
                        } : {};
                        if (withImages) return { ...(await withSourceImages(text, raw, signal)), file_kind: kind, ...ocrInfo };
                        return { ...truncateText(text, SOURCE_MAX_CHARS), file_kind: kind, ...ocrInfo };
                    });
                }
                let text: string;
                let raw: RawImage[] = [];
                try {
                    if (withImages && kind === "docx") ({ text, images: raw } = docxWithImages(bytes));
                    else if (withImages && kind === "pptx") ({ text, images: raw } = pptxWithImages(bytes));
                    else text = await extractText(bytes, kind);
                } catch (e) {
                    return unreadable(e);
                }
                if (!text) return fail(422, "FILE_NO_TEXT", "File không có chữ đọc được.");
                if (!withImages) return { ...truncateText(text, SOURCE_MAX_CHARS), file_kind: kind };
                if (!raw.length) return { ...truncateText(text, SOURCE_MAX_CHARS), file_kind: kind, ...noImages };
                return runFree(reply, left() + 10_000, async (signal) => ({ ...(await withSourceImages(text, raw, signal)), file_kind: kind }));
            };
            // T6 (BE 21/12): `images=1` giữ ảnh cả file trong RAM; tối đa 1 lượt cùng lúc, lượt thứ hai trả 429 BUSY (job T2 của BE tự xếp hàng).
            if (!withImages) return extract();
            if (imageJobBusy) return busy();
            imageJobBusy = true;
            try {
                return await extract();
            } finally {
                imageJobBusy = false;
            }
        }

        /** File trên 30 MB: chỉ PDF có chữ. Không tách ảnh, không OCR trang scan (đều cần nạp cả file vào RAM). */
        async function bigFile(onDisk: string) {
            const head = Buffer.alloc(8);
            const handle = await open(onDisk, "r");
            try {
                await handle.read(head, 0, 8, 0);
            } finally {
                await handle.close();
            }
            if (head.subarray(0, 5).toString("latin1") !== "%PDF-") {
                return fail(413, "FILE_TOO_LARGE", "File trên 30MB hiện chỉ nhận PDF. Hãy lưu file thành PDF, hoặc tách thành các file dưới 30MB rồi gửi lại.");
            }
            let pdf: Awaited<ReturnType<typeof extractPdfFile>>;
            try {
                pdf = await extractPdfFile(onDisk, SOURCE_MAX_CHARS * 4, PDFTOTEXT_MAX_MS);
            } catch (e) {
                logger.warn({ err: e, kind: "pdf", big: true }, "source extract failed");
                // Hết giờ không phải file hỏng: cho app thử lại.
                if (/SIGTERM|ABORT/i.test(String((e as Error).message))) return fail(502, "EXTRACT_TIMEOUT", "Đọc file quá lâu, hãy thử lại sau ít phút.");
                return fail(422, "FILE_UNREADABLE", "Không đọc được file: file hỏng, có mật khẩu hoặc không phải tài liệu chữ (ví dụ ảnh đổi đuôi).");
            }
            if (isScannedPdf(pdf.text, pdf.pages)) {
                if (pdf.pages > maxPages) return fail(422, "TOO_MANY_PAGES", `PDF scan có ${pdf.pages} trang, hiện đọc tối đa ${maxPages} trang mỗi lần. Hãy tách file thành các phần tối đa ${maxPages} trang rồi gửi lại.`);
                return fail(413, "FILE_TOO_LARGE", "PDF scan trên 30MB chưa đọc được. Hãy nén PDF (giảm chất lượng ảnh) xuống dưới 30MB rồi gửi lại.");
            }
            const noImages = withImages ? { images: [], image_info: { found: 0, returned: 0, skipped: { small: 0, decoration: 0, duplicate: 0, format: 0, too_large: 0, over_limit: 0 }, model: null, prompt_tokens: 0, completion_tokens: 0 } } : {};
            return { text: pdf.text.slice(0, SOURCE_MAX_CHARS), total_chars: pdf.totalChars, truncated: pdf.totalChars > SOURCE_MAX_CHARS, file_kind: "pdf" as const, ...noImages };
        }
    });
}

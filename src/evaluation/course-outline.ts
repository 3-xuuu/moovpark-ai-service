import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { COURSE_OUTLINE_PROMPT, COURSE_PLAN_PROMPT } from "../prompt/builder.js";
import { checkTopicRead, languageName, misreadTopic, obj, parseJson, scrub, screenSource, scrubSource, SOURCE_MAX_CHARS, str, SUPPORTED_TYPES, throwIfUnusable, topicReadNote, unique, viShare, VI_MARKS, type ApiError } from "./activity-generate.js";
import { markTerms } from "./vi-word-banks.js";

/**
 * course-outline — "AI tạo cả khóa" bước 1 (tài liệu BE AI_COURSE_GENERATION_STRUCTURE.md §4.4): soạn DÀN BÀI
 * khóa → chương (module) → bài học (lesson) → kế hoạch bài tập (dạng + chủ đề). Chưa viết bài tập: giáo viên sửa dàn
 * bài, rồi BE gọi /activities/generate cho từng mục `plan` (topic = plan.topic, objective = lesson.objective).
 * Đợt 1 chỉ bài học STANDARD (BE chốt 2026-11-25: chưa làm EXAM). Miễn phí như mọi API Moov App.
 *
 * Hai bước gọi model: (1) khung = tên chương, tên + mục tiêu bài học; (2) kế hoạch bài tập, chia lượt nhỏ chạy song song.
 * Lý do (đo live 2026-11-25, qwen3.7-flash): viết cả dàn bài 200 mục trong 1 lượt → thiếu nguyên 1 chương cả 2 lần thử;
 * 60 bài học × 3 mục mất 70 giây. Lượt nhỏ thì model đếm đúng, và lượt nào hỏng chỉ thử lại lượt đó.
 */

const Nullable = <T extends TSchema>(schema: T) => Type.Optional(Type.Union([schema, Type.Null()]));
/** Dạng dàn bài: mọi dạng `activities/generate` soạn được (issue 24 hộp thư, 30/12). TALK chỉ cho khoá tiếng Anh (`effectiveTypes`). */
export const OUTLINE_TYPES = SUPPORTED_TYPES;
/** BE không gửi activity_types → 5 dạng cũ: Studio chỉ mở dạng mới khi AI báo xong (hợp đồng V2 trang 2). */
const DEFAULT_OUTLINE_TYPES = ["MCQ", "FILL_BLANK", "MATCH", "ORDER", "FLASHCARD"] as const;
const ActivityType = Type.Union(OUTLINE_TYPES.map((t) => Type.Literal(t)));
type ActivityTypeT = Static<typeof ActivityType>;

/** Trần nền tảng PlatformSettings `content.max_*` (BE chốt 2026-11-25): 30 chương, 30 bài học/chương, 30 bài tập/bài học. */
const MAX_PER_LEVEL = 30;
/**
 * Trần cho MỘT lần soạn (30×30×30 của nền tảng = 27.000 mục). Số bài tập phải ≥ trần của `ai.studio_course_max_activities` bên moov-app
 * (`SettingValidator`), không thì BE nhận yêu cầu rồi bị từ chối ở đây.
 */
export const OUTLINE_MAX_LESSONS = 500;
export const OUTLINE_MAX_ACTIVITIES = 2500;
/** Số mục plan tối đa mỗi lượt bước 2, và số lượt chạy cùng lúc. */
const PLAN_ENTRIES_PER_CALL = 40;
const PLAN_CONCURRENCY = 5;
// Có nguồn: mỗi bài học một lượt (lượt nhỏ, nhanh) nên chạy song song nhiều hơn. Live 23/12, 60 bài học, nguồn 53k ký tự: bước 2 mất 17 giây.
const LESSON_PLAN_CONCURRENCY = 8;
// Dàn bài lớn (BE 28/12: tới 500 bài học): trên mốc này bước 2 chỉ gửi khung các chương có bài đang lên kế hoạch và chạy song song nhiều hơn,
// kẻo mỗi lượt mang cả 500 bài học (live 28/12, 500 bài học: 746k token vào, 174 giây) và lượt mỗi bài học của dàn bài có nguồn quá hạn 480 giây của app.
const BIG_OUTLINE_LESSONS = 100;
const BIG_PLAN_CONCURRENCY = 10;
const BIG_LESSON_PLAN_CONCURRENCY = 12;
// Lượt khung đầu xong sau mốc này (tính từ lúc nhận yêu cầu) thì lỗi mềm khỏi làm lại: lượt hai chậm ngang lượt đầu (live 60 bài học: ~20 giây mỗi lượt),
// cộng bước 2 dễ quá hạn 90 giây và mất cả dàn bài. Bản trả về vẫn là bản code đã sửa khối. Dàn bài lớn: các nhóm chương thường xong sau mốc này
// (lượt tên chương ~10 giây + nhóm ~25 giây) nên lỗi mềm của nhóm trả luôn, chỉ lỗi cứng (thiếu bài, JSON hỏng) mới làm lại.
const SKELETON_SOFT_RETRY_MS = 30_000;

export const CourseOutlineRequest = Type.Object(
    {
        subject: Nullable(Type.String({ maxLength: 60 })),
        level: Nullable(Type.String({ maxLength: 40 })),
        learner_age: Nullable(Type.Integer({ minimum: 2, maximum: 99 })),
        instruction_language: Type.String({ minLength: 2, maxLength: 10 }),
        content_language: Type.String({ minLength: 2, maxLength: 10 }),
        topic: Nullable(Type.String({ maxLength: 300 })),
        objective: Nullable(Type.String({ maxLength: 1000 })),
        source: Nullable(Type.Object({ kind: Type.Literal("TEXT"), text: Type.String({ maxLength: SOURCE_MAX_CHARS }) }, { additionalProperties: false })),
        instructions: Nullable(Type.String({ maxLength: 2000 })),
        // Quy mô đều: cả ba trường. Quy mô từng chương: `module_sizes` (một mục mỗi chương, theo thứ tự), ba trường kia bỏ trống.
        modules: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PER_LEVEL })),
        lessons_per_module: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PER_LEVEL })),
        activities_per_lesson: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_PER_LEVEL })),
        module_sizes: Type.Optional(
            Type.Array(
                Type.Object(
                    { lessons: Type.Integer({ minimum: 1, maximum: MAX_PER_LEVEL }), activities_per_lesson: Type.Integer({ minimum: 1, maximum: MAX_PER_LEVEL }) },
                    { additionalProperties: false },
                ),
                { minItems: 1, maxItems: MAX_PER_LEVEL },
            ),
        ),
        // Dạng bài giáo viên cho phép. Bỏ trống = 5 dạng cũ (DEFAULT_OUTLINE_TYPES).
        activity_types: Type.Optional(Type.Array(ActivityType, { minItems: 1, maxItems: OUTLINE_TYPES.length, uniqueItems: true })),
    },
    { additionalProperties: false },
);
export type CourseOutlineRequestT = Static<typeof CourseOutlineRequest>;

export const OUTLINE_INVALID: ApiError = {
    code: "COURSE_OUTLINE_INVALID",
    message: "AI chưa tạo được dàn bài đạt yêu cầu. Vui lòng thử lại; nếu vẫn lỗi, ghi chủ đề cụ thể hơn, giảm số chương/bài, hoặc gửi kèm tài liệu.",
};

type ModuleSize = { lessons: number; activities: number };

/** Quy mô từng chương: `module_sizes` nếu có, không thì quy mô đều. Gọi sau `validateOutlineInput` (đã chắc có một trong hai). */
export function moduleSizes(input: CourseOutlineRequestT): ModuleSize[] {
    if (input.module_sizes) return input.module_sizes.map((m) => ({ lessons: m.lessons, activities: m.activities_per_lesson }));
    return Array.from({ length: input.modules ?? 0 }, () => ({ lessons: input.lessons_per_module ?? 0, activities: input.activities_per_lesson ?? 0 }));
}

/** Số bài tập của từng bài học, theo thứ tự trên toàn khóa (bài học n ở vị trí n - 1). */
function lessonActivities(input: CourseOutlineRequestT): number[] {
    return moduleSizes(input).flatMap((m) => Array.from({ length: m.lessons }, () => m.activities));
}

/** Mọi chương cùng số bài học và cùng số bài tập mỗi bài học: prompt giữ dạng cũ (`lessons_per_module`, `activities_per_lesson`). */
function uniform(input: CourseOutlineRequestT): ModuleSize | null {
    const sizes = moduleSizes(input);
    const first = sizes[0]!;
    return sizes.every((m) => m.lessons === first.lessons && m.activities === first.activities) ? first : null;
}

/** Luật input không diễn được bằng schema. Chặn trước khi gọi LLM để khỏi tốn tiền. */
export function validateOutlineInput(input: CourseOutlineRequestT): ApiError | null {
    if (![input.topic, input.instructions, input.source?.text].some((s) => s?.trim())) {
        return { code: "INVALID_REQUEST", message: "Cần ít nhất một trong topic, instructions hoặc source.text." };
    }
    const evenSize = input.modules !== undefined && input.lessons_per_module !== undefined && input.activities_per_lesson !== undefined;
    if (input.module_sizes ? input.modules !== undefined && input.modules !== input.module_sizes.length : !evenSize) {
        return { code: "INVALID_REQUEST", message: "Cần module_sizes, hoặc đủ modules, lessons_per_module và activities_per_lesson." };
    }
    const sizes = moduleSizes(input);
    const lessons = sizes.reduce((sum, m) => sum + m.lessons, 0);
    const activities = sizes.reduce((sum, m) => sum + m.lessons * m.activities, 0);
    if (lessons > OUTLINE_MAX_LESSONS || activities > OUTLINE_MAX_ACTIVITIES) {
        return {
            code: "COURSE_OUTLINE_TOO_LARGE",
            message: `Một lần soạn tối đa ${OUTLINE_MAX_LESSONS} bài học và ${OUTLINE_MAX_ACTIVITIES} bài tập (đang yêu cầu ${lessons} bài học, ${activities} bài tập).`,
        };
    }
    return null;
}

const BLOCK_TOOL = /\bscratch(?:\s*(?:jr|junior))?\b|\bapp\s*inventor\b|\bblockly\b|\bmblock\b|\bmakecode\b|\bkodu\b|\btynker\b|\bthunkable\b|\bkodular\b|\bcode\.org\b|\bturbowarp\b/u;
const SCRATCH3 = /\bscratch\b(?!\s*(?:jr|junior)\b)|\bturbowarp\b/u;
const SCRATCH_JR = /\bscratch\s*(?:jr|junior)\b/u;
const TEXT_LANGUAGE = /\b(?:python|javascript|js)\b/u;
const APP_TOOL = /\bapp\s*inventor\b|\bthunkable\b|\bkodular\b/u;
const GRID_WORLD = /\brobot\b|rô\s*bốt|rôbốt|mê\s+cung|\bmaze\b/u;

/** Các dạng lập trình không phù hợp với phần mềm khối được nêu trong nguồn. */
export function blockedTypes(input: CourseOutlineRequestT): Set<string> {
    const lower = (s: string) => s.normalize("NFC").toLowerCase();
    const teacher = lower([input.topic, input.subject, input.objective, input.instructions].filter(Boolean).join(" "));
    const source = lower(input.source?.text ?? "");
    const count = (re: RegExp) => source.match(new RegExp(re.source, "gu"))?.length ?? 0;
    const tools = count(BLOCK_TOOL);
    // Bài dự án khối chỉ cho khóa dạy đúng phần mềm đó.
    if (!tools && !BLOCK_TOOL.test(teacher)) return new Set(["BLOCK_STAGE", "BLOCK_JR"]);
    // Nhắc thoáng qua không làm nó thành phần mềm của khóa: giáo trình App Inventor của BE (07/12) nhắc "robot LEGO" 1 lần → lọt 5 bài CODE_GRID.
    // shortcut: đếm số lần nhắc (≥ 3, nguồn ngắn thì ≥ số lần nhắc phần mềm khối); còn lọt thì xin BE gửi tên phần mềm của khóa.
    const threshold = Math.min(3, Math.max(tools, 1));
    const taught = (re: RegExp) => re.test(teacher) || count(re) >= threshold;
    // Giáo trình ScratchJr thật nhắc cả "chú mèo Scratch", "Scratch 3.0" (12/12): nguồn chỉ cho phần mềm được nhắc nhiều hơn, bằng nhau giữ cả hai.
    // Giáo viên ghi ScratchJr thì không bao giờ ra bài Scratch 3; ghi "Scratch" trơn thì chưa chắc (người ta gọi tắt ScratchJr như vậy).
    const [stageN, jrN, teacherStage, teacherJr] = [count(SCRATCH3), count(SCRATCH_JR), SCRATCH3.test(teacher), SCRATCH_JR.test(teacher)];
    const blocked = new Set<string>();
    if (!taught(TEXT_LANGUAGE)) blocked.add("CODE_TEXT");
    if (!taught(APP_TOOL)) blocked.add("APP_BUILDER");
    if (!taught(GRID_WORLD)) blocked.add("CODE_GRID");
    if (!teacherStage && (teacherJr || !(stageN >= threshold && stageN >= jrN))) blocked.add("BLOCK_STAGE");
    if (!teacherJr && !(jrN >= threshold && jrN >= stageN)) blocked.add("BLOCK_JR");
    return blocked;
}

function teacherTypes(input: CourseOutlineRequestT): readonly string[] {
    return input.activity_types ?? DEFAULT_OUTLINE_TYPES;
}

function effectiveTypes(input: CourseOutlineRequestT): readonly string[] {
    const teacher = teacherTypes(input);
    const blocked = blockedTypes(input);
    // TALK chỉ chấm được tiếng Anh: `activities/generate` trả 400 với khoá ngôn ngữ khác, nên không đưa vào dàn bài.
    if (!/^en(?![a-z])/i.test(input.content_language)) blocked.add("TALK");
    const effective = teacher.filter((type) => !blocked.has(type));
    // Lọc hết thì giữ lựa chọn giáo viên, trừ bài dự án khối sai phần mềm (khoá Scratch 3 mà chỉ chọn BLOCK_JR): bài đó học sinh không làm được.
    if (effective.length) return effective;
    const kept = teacher.filter((type) => !((type.startsWith("BLOCK_") || type === "TALK") && blocked.has(type)));
    return kept.length ? kept : ["MCQ"];
}

/** Phần input chung của 2 bước (đã che SĐT/email). */
function common(input: CourseOutlineRequestT) {
    return {
        subject: input.subject,
        level: input.level,
        learner_age: input.learner_age,
        instruction_language: input.instruction_language,
        content_language: input.content_language,
        topic: scrub(input.topic),
        objective: scrub(input.objective),
        instructions: scrub(input.instructions),
        activity_types: effectiveTypes(input),
    };
}

const dataBlock = (type: string, data: unknown) => `<data type="${type}">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>`;

/**
 * `source_range` của bài học (BE 16/12): BE cắt `source.text.slice(start, end)` để sinh bài tập của bài học đó, thay vì chia đều theo vị trí
 * (bài lệch bài học ở giáo trình STEM dài). Model không đếm được ký tự → server cắt nguồn thành khối đánh số "[#n]", model chọn khối đầu/cuối
 * cho từng bài học, server đổi ra vị trí trong chữ GỐC (đơn vị UTF-16 như String JS/Java). Khối cắt trên chữ gốc rồi mới che PII từng khối,
 * nên che làm chữ ngắn đi cũng không lệch vị trí.
 */
export type SourceBlock = { start: number; end: number };

// 100.000 ký tự ≈ 70–120 khối; nhãn "[#n] " ≈ 4–5 token mỗi khối.
const BLOCK_MIN = 300;
const BLOCK_MAX = 1500;
// Dòng mở đầu một phần của giáo trình: "# …", "Chương 2", "Bài 1.", "Unit 3", "1.2. Tạo dự án". Ranh giới chữ không dùng \b (chỉ biết ASCII).
const HEADING = /^(?:#{1,6}\s|(?:chương|bài|phần|chủ đề|tiết|chapter|lesson|unit|part|section|module|topic|buổi|tuần|week|session)\s*[\dIVX]+(?![\p{L}\p{N}])|\d+\.\d+(?:\.\d+)*\.?\s+\p{L})/iu;

const lineAt = (text: string, at: number) => text.slice(at, at + 200).split("\n", 1)[0]!.trim();
/**
 * Dòng "# …" in lại từ 3 lần là đầu bảng của file PDF ("# Dạng bài Đề bài luyện tập Đáp án chuẩn" ở mỗi trang), không mở bài mới: cắt ở đó thì tên bài và dòng từ vựng đứng riêng
 * một khối ngắn, model bỏ sót (giáo trình Explorer A1 27/12: 5/6 bài học mất dòng từ vựng). Dòng ngắn ("# Grammar" ở mỗi Unit) vẫn là tiêu đề.
 */
function repeatedHeads(text: string): Set<string> {
    const count = new Map<string, number>();
    for (const m of text.matchAll(/^[ \t]*(?=#)/gm)) {
        const line = lineAt(text, m.index + m[0].length);
        count.set(line, (count.get(line) ?? 0) + 1);
    }
    return new Set([...count].filter(([line, n]) => n >= 3 && line.split(/\s+/).length > 6).map(([line]) => line));
}

/** Vị trí bắt đầu khối sau khối bắt đầu ở `pos`. Ưu tiên: tiêu đề → dòng trống → xuống dòng → hết câu → khoảng trắng → cắt cứng. */
function cutAt(text: string, pos: number, hardLimit: number, tableHeads: Set<string>): number {
    const limit = Math.min(pos + BLOCK_MAX, hardLimit);
    const window = text.slice(pos, limit);
    // Không cắt "số<1 khoảng trắng>số": SĐT "0912 345\n678" bị tách thì che từng khối không bắt được.
    const cuts = (re: RegExp) =>
        [...window.matchAll(re)].map((m) => pos + m.index + m[0].length).filter((c) => c - pos >= BLOCK_MIN && c < text.length && !/^\d\s\d$/.test(text.slice(c - 2, c + 1)));
    const heading = cuts(/\n[ \t]*/g).find((c) => HEADING.test(text.slice(c, c + 80)) && !(text[c] === "#" && tableHeads.has(lineAt(text, c))));
    if (heading !== undefined) return heading;
    if (limit === hardLimit && hardLimit < text.length) return limit;
    if (limit === text.length) return limit;
    const soft = [/\n\s*\n/g, /\n/g, /[.!?…。！？]["'”’)\]]*\s+/gu, /\s+/g].map((re) => cuts(re).at(-1)).find((c) => c !== undefined);
    if (soft !== undefined) return soft;
    // Cả 1.500 ký tự không có khoảng trắng: lùi để không tách cặp surrogate (emoji) hay dấu tổ hợp (tiếng Việt NFD) khỏi chữ gốc.
    // Lùi tối đa 32 ký tự: dãy dấu tổ hợp/surrogate lẻ dài bất thường (chữ rác) thì cắt ở trần, không lùi về pos+1 (review 16/12: mỗi khối còn
    // 1 ký tự, 100.000 khối × quét 1.500 ký tự → treo cả service gần 2 phút). Ở trần vẫn không tách cặp surrogate thật.
    const floor = Math.max(pos + 1, limit - 32);
    const joined = (i: number) => /\p{M}/u.test(text[i]!) || (text.charCodeAt(i) & 0xfc00) === 0xdc00;
    let c = limit;
    while (c > floor && joined(c)) c--;
    if (joined(c)) c = (text.charCodeAt(limit) & 0xfc00) === 0xdc00 && (text.charCodeAt(limit - 1) & 0xfc00) === 0xd800 ? limit - 1 : limit;
    return c;
}

/** Một tài liệu của nguồn nhiều file: tên file và khối đầu/cuối của nó (đánh số từ 1). */
export type SourceDoc = { name: string; first: number; last: number };

// Dòng tên file moov-app ghi trước mỗi file khi giáo viên chọn từ 2 file (`StudioJobService.joinSources`, BE 23/12): chỉ nhận đúng đuôi file Studio cho chọn, để
// gạch ngang trong giáo trình ("--- ghi chú ---") không thành ranh giới. moov-app nối các file bằng dòng trống nên dòng tên đứng đầu chữ hoặc sau dòng trống
// ("--- Phụ lục.pdf ---" sát dòng chữ trong một file không thành file giả). Tên > 100 ký tự moov-app rút ngắn và giữ đuôi ≤ 10 ký tự; `.{99,100}` (99 khi cắt
// giữa cặp surrogate) cho tên không đuôi. Không cờ `u`: "." đếm theo đơn vị UTF-16 như String.length() của Java.
const DOC_HEADER = /(?:^|(?<=\n[ \t]*\n))--- (.+\.(?:pdf|docx|pptx|xlsx|txt|md|csv|html?)|.{99,100}) ---[ \t]*(?=\n|$)/gi;

/** Cắt `source.text` gốc (không chuẩn hoá, không che) thành khối liền nhau; khoảng trắng giữa hai khối không thuộc khối nào. */
// Một request gọi sourceBlocks nhiều lần (khung, kiểm khung, mỗi lượt kế hoạch, response) trên cùng chữ: nhớ lần cắt gần nhất.
let lastCut: { text: string; blocks: SourceBlock[]; docs: SourceDoc[] } | null = null;
function cached(text: string) {
    if (lastCut?.text !== text) lastCut = { text, ...cutBlocks(text) };
    return lastCut;
}
export function sourceBlocks(text: string): SourceBlock[] {
    return cached(text).blocks;
}
/** Các tài liệu khi nguồn gồm từ 2 file có chữ; nguồn 1 file thì rỗng. */
export function sourceDocs(text: string): SourceDoc[] {
    return cached(text).docs;
}
function cutBlocks(text: string): { blocks: SourceBlock[]; docs: SourceDoc[] } {
    const found = [...text.matchAll(DOC_HEADER)];
    // 1 file thì moov-app không ghi dòng tên: chỉ là nguồn nhiều file khi chữ mở đầu bằng dòng tên (dòng giống vậy giữa giáo trình 1 file không phải ranh giới).
    const heads = found[0] && !text.slice(0, found[0].index).trim() ? found : [];
    // Mỗi file cắt riêng: dòng tên là ranh giới cứng, không khối nào chứa nó hay vắt qua nó. Link và chữ dán (nối sau file cuối, không dòng tên) thuộc file cuối.
    const parts = heads.length ? heads.map((h, i) => ({ name: h[1]!, from: h.index + h[0].length, to: heads[i + 1]?.index ?? text.length })) : [{ name: "", from: 0, to: text.length }];
    const blocks: SourceBlock[] = [];
    const docs: SourceDoc[] = [];
    const tableHeads = repeatedHeads(text);
    for (const part of parts) {
        const first = blocks.length + 1;
        cutPart(text, part.from, part.to, blocks, tableHeads);
        if (blocks.length >= first) docs.push({ name: part.name, first, last: blocks.length });
    }
    return { blocks, docs: heads.length && docs.length > 1 ? docs : [] };
}
function cutPart(text: string, from: number, to: number, blocks: SourceBlock[], tableHeads: Set<string>) {
    const skipSpace = (i: number) => {
        while (i < to && /\s/.test(text[i]!)) i++;
        return i;
    };
    const marker = /^<!-- trang \d+ -->[ \t]*(?:\n|$)/gmu;
    for (let pos = skipSpace(from); pos < to; ) {
        marker.lastIndex = pos;
        const pageMarker = marker.exec(text);
        if (pageMarker?.index === pos) {
            pos = skipSpace(pos + pageMarker[0].length);
            continue;
        }
        const cut = cutAt(text, pos, Math.min(pageMarker?.index ?? to, to), tableHeads);
        let end = cut;
        while (/\s/.test(text[end - 1]!)) end--;
        blocks.push({ start: pos, end });
        pos = skipSpace(cut);
    }
}

/**
 * Nguồn cho model: từng khối mở đầu bằng nhãn "[#n]", che SĐT/email/dòng giấy tờ theo từng khối. Nguồn nhiều file: trước khối đầu của mỗi file có dòng
 * không đánh số "=== Document k/N: tên file (blocks a-b) ===" để model thấy ranh giới và độ dài từng file (live 23/12: không biết độ dài thì model chia 3/6
 * chương cho file ngắn nhất rồi bịa bài từ mục lục). Không có chữ → null như không có nguồn.
 */
function labelledSource(input: CourseOutlineRequestT): string | null {
    const text = input.source?.text ?? "";
    const blocks = sourceBlocks(text);
    const docs = sourceDocs(text);
    const head = (n: number) => {
        const k = docs.findIndex((d) => d.first === n);
        return k < 0 ? "" : `=== Document ${k + 1}/${docs.length}: ${scrubSource(docs[k]!.name) ?? ""} (blocks ${docs[k]!.first}-${docs[k]!.last}) ===\n\n`;
    };
    return blocks.length ? blocks.map((b, i) => `${head(i + 1)}[#${i + 1}] ${scrubSource(text.slice(b.start, b.end))}`).join("\n\n") : null;
}

/** `blocks` model ghi cho một bài học ([đầu, cuối] hoặc [một khối]) → cặp số khối hợp lệ; sai thì null (`fillBlocks` điền sau). */
export function readSpan(v: unknown, count: number): [number, number] | null {
    if (!Array.isArray(v) || !v.length) return null;
    // Model có lúc chép cả nhãn ("#3", "[#3]").
    const [first, last] = [v[0], v.at(-1)].map((x) => (typeof x === "number" ? x : typeof x === "string" ? Number(x.replace(/[[\]#\s]/g, "") || NaN) : NaN)) as [number, number];
    return Number.isInteger(first) && Number.isInteger(last) && first >= 1 && first <= last && last <= count ? [first, last] : null;
}

/** Chữ model viết (tên, mục tiêu, chủ đề) bỏ nhãn khối "[#n]" chép nhầm từ nguồn: giáo viên, học sinh không biết nhãn đó. */
const plain = (v: unknown) => (typeof v === "string" ? v.replace(/\s*\[#\d+\]/g, "") : v);

/** Khối đầu..cuối (đánh số từ 1) → vị trí trong `source.text` gốc, `end` không tính. */
export function sourceRange(blocks: SourceBlock[], [first, last]: [number, number]): SourceBlock {
    return { start: blocks[first - 1]!.start, end: blocks[last - 1]!.end };
}

export function buildOutlineMessages(input: CourseOutlineRequestT): LlmMessage[] {
    const sizes = moduleSizes(input);
    const even = uniform(input);
    // Quy mô đều giữ dạng cũ; từng chương thì `module_sizes` (bài học và bài tập mỗi bài học của từng chương, theo thứ tự).
    const scale = even
        ? { modules: sizes.length, lessons_per_module: even.lessons, activities_per_lesson: even.activities }
        : { modules: sizes.length, module_sizes: sizes.map((m) => ({ lessons: m.lessons, activities_per_lesson: m.activities })) };
    const data = { ...common(input), ...scale, source_text: labelledSource(input) };
    const counts = even
        ? `exactly ${sizes.length} modules with exactly ${even.lessons} lessons in each`
        : `exactly ${sizes.length} modules; the lessons in each module, in order: ${sizes.map((m) => m.lessons).join(", ")}`;
    return [
        { role: "system", content: COURSE_OUTLINE_PROMPT },
        { role: "user", content: `${dataBlock("course_outline_input", data)}\nWrite the skeleton in ${languageName(input.content_language)} (translate the source if it is in another language): ${counts}. ${topicReadNote(input.topic, "plan the course")}Return only the JSON object.` },
    ];
}

interface Skeleton {
    title: string;
    description: string;
    /** `blocks`: khối nguồn đầu/cuối của bài học; có nguồn thì bài nào cũng có (`cleanBlocks`: kẹp trong một tài liệu, điền chỗ thiếu). */
    modules: { title: string; lessons: { title: string; objective: string; blocks?: [number, number] }[] }[];
}

type PlanEntry = { type: ActivityTypeT; topic: string };

export interface CourseOutline {
    title: string;
    description: string;
    modules: { title: string; lessons: { title: string; kind: "STANDARD"; objective: string; plan: PlanEntry[]; source_range?: SourceBlock }[] }[];
}

/** Lấy đúng n mục đầu: model viết thừa thì bỏ phần thừa (vô hại), viết thiếu thì lỗi để thử lại. */
function exactly(v: unknown, n: number, field: string): unknown[] {
    if (!Array.isArray(v) || v.length < n) throw new Error(`${field} must have exactly ${n} entries, got ${Array.isArray(v) ? v.length : 0}`);
    return v.slice(0, n);
}

type SkeletonModule = Skeleton["modules"][number];
/** Tối đa 3 mục đầu cho lời nhắn gửi model, phần còn lại chỉ đếm. */
const few = (items: string[], sep = "; ") => items.slice(0, 3).join(sep) + (items.length > 3 ? ` (and ${items.length - 3} more)` : "");

/**
 * Khối của các bài học (BE 23/12, giáo viên tải nhiều file và muốn mỗi chương dạy một file). Sửa `modules` tại chỗ, trả lý do để model làm lại:
 * - bài vắt hai tài liệu → kẹp về tài liệu chiếm nhiều khối hơn của chính nó (bằng nhau: tài liệu trước);
 * - khối bài sau nhỏ hơn bài trước (mọi nguồn) → chỉ báo, lượt cuối vẫn giữ: đoạn model chọn khớp tên bài (giáo viên có thể muốn dạy file 2 trước), còn
 *   điền lại từ bài kề thì tên bài lệch nội dung (review 23/12). BE và C13 không cần thứ tự, chỉ cần mỗi bài nằm trọn một tài liệu;
 * - bài không có khối hợp lệ → điền (`fillBlocks`), không bắt làm lại;
 * - luật chương ↔ tài liệu (≥ số tài liệu: mỗi chương một tài liệu; ít hơn: không cắt một tài liệu cho hai chương; đủ bài học thì tài liệu nào cũng được dạy)
 *   xét trên khối đã sửa, chỉ báo.
 */
function cleanBlocks(modules: SkeletonModule[], docs: SourceDoc[], blockCount: number): string[] {
    const problems: string[] = [];
    if (!blockCount) return problems;
    const lessons = modules.flatMap((m) => m.lessons);
    const span = (b: [number, number]) => `[${b[0]}, ${b[1]}]`;
    // Nguồn 1 file = một tài liệu gồm mọi khối. Các tài liệu nối liền nhau, phủ hết các khối.
    const all = docs.length ? docs : [{ name: "", first: 1, last: blockCount }];
    const docOf = (block: number) => all.findIndex((d) => block <= d.last);
    const crossing: string[] = [];
    for (const l of lessons) {
        if (!l.blocks) continue;
        const [first, last] = l.blocks;
        const [a, b] = [docOf(first), docOf(last)];
        if (a === b) continue;
        crossing.push(`lesson "${l.title}" has blocks ${span(l.blocks)}, from document ${a + 1} into document ${b + 1}`);
        const inDoc = (d: SourceDoc) => Math.min(last, d.last) - Math.max(first, d.first) + 1;
        const best = all.slice(a, b + 1).reduce((x, y) => (inDoc(y) > inDoc(x) ? y : x));
        l.blocks = [Math.max(first, best.first), Math.min(last, best.last)];
    }
    if (crossing.length) problems.push(`${few(crossing)}; a lesson takes all its blocks from one document`);

    // Thứ tự: khối đầu và khối cuối của bài sau không nhỏ hơn của bài trước, qua mọi chương; hai bài kề nhau dùng chung khối ranh giới được.
    const spans = lessons.filter((l) => l.blocks);
    const inOrder = (p: SkeletonModule["lessons"][number], q: SkeletonModule["lessons"][number]) => q.blocks![0] >= p.blocks![0] && q.blocks![1] >= p.blocks![1];
    const bad = spans.findIndex((l, i) => i > 0 && !inOrder(spans[i - 1]!, l));
    if (bad > 0) {
        const [p, q] = [spans[bad - 1]!, spans[bad]!];
        problems.push(`lesson "${q.title}" has blocks ${span(q.blocks!)} but comes after lesson "${p.title}" with blocks ${span(p.blocks!)}; lessons follow the source's order, so a later lesson never starts or ends at an earlier block than the lesson before it`);
    }
    fillBlocks(modules, all);

    if (docs.length > 1) {
        const docsOf = modules.map((m) => [...new Set(m.lessons.map((l) => docOf(l.blocks![0])))]);
        const unlessTeacher = " (unless the teacher's instructions divide the modules another way)";
        if (modules.length >= docs.length) {
            const mixed = modules.flatMap((m, i) => (docsOf[i]!.length > 1 ? [`module "${m.title}" takes lessons from documents ${docsOf[i]!.map((k) => k + 1).join(" and ")}`] : []));
            if (mixed.length) problems.push(`${few(mixed)}; with at least as many modules as documents, each module is taught from one document only${unlessTeacher}`);
        } else {
            const split = docs.flatMap((_, k) => {
                const holders = modules.filter((_, i) => docsOf[i]!.includes(k));
                return holders.length > 1 ? [`document ${k + 1} is split over modules ${holders.map((m) => `"${m.title}"`).join(" and ")}`] : [];
            });
            if (split.length) problems.push(`${few(split)}; with fewer modules than documents, keep each document in one module and join only documents that come one after another${unlessTeacher}`);
        }
        // Ít bài học hơn tài liệu thì không đòi được. File chỉ 1 khối (≤ 1.500 ký tự: mục lục, đáp án, bìa) không đòi: đòi thì model bịa bài từ mục lục.
        const used = new Set(docsOf.flat());
        const unused = docs.flatMap((d, k) => (used.has(k) || d.first === d.last ? [] : [k + 1]));
        if (lessons.length >= docs.length && unused.length) {
            problems.push(`no lesson is taught from document ${unused.join(", ")}; every document needs at least one ${modules.length >= docs.length ? "module" : "lesson"}${unlessTeacher}`);
        }
    }
    return problems;
}

/**
 * Điền khối cho bài học chưa có khối hợp lệ (model bỏ trống, ghi số sai). Thiếu `source_range` thì moov-app chia đều CẢ nguồn theo vị trí bài
 * (không biết ranh giới file, bài lệch bài học) mà bước kế hoạch lại không biết đoạn đó, nên chủ đề lệch đoạn BE gửi → C13 trả 422.
 * Tài liệu của bài: tài liệu chiếm nhiều khối nhất trong các bài có khối của chương (bằng nhau: tài liệu trước; chương không bài nào có khối: chương nhận các
 * tài liệu liền nhau theo vị trí của nó, chia đều cho các bài),
 * kẹp vào khoảng giữa bài có khối liền trước và liền sau. Khối: các khối nằm GIỮA bài liền trước và bài liền sau (không lấy khối của hai bài đó, kẻo bước kế
 * hoạch lặp chủ đề của bài kề), trong tài liệu đó (không có bài thì từ đầu/tới cuối tài liệu); hai bài kề sát hoặc chồng nhau thì lấy khoảng giữa hai khối
 * ranh giới. Nhiều bài liền nhau cùng khoảng thì chia đều khoảng đó.
 * shortcut: không ưu tiên tài liệu chưa bài nào dạy (luật phủ tài liệu báo lại ở lượt đầu); cần thì chọn tài liệu trống trong khoảng trước tài liệu của chương.
 */
function fillBlocks(modules: SkeletonModule[], docs: SourceDoc[]) {
    const docOf = (block: number) => docs.findIndex((d) => block <= d.last);
    // Tài liệu muốn cho từng bài (theo thứ tự trong khoá).
    const want = modules.flatMap((m, i) => {
        const weight = docs.map(() => 0);
        for (const l of m.lessons) if (l.blocks) weight[docOf(l.blocks[0])]! += l.blocks[1] - l.blocks[0] + 1;
        const best = weight.indexOf(Math.max(...weight));
        if (weight[best]! > 0) return m.lessons.map(() => best);
        // Ít chương hơn tài liệu thì một chương gộp vài tài liệu liền nhau; đủ chương thì mỗi chương đúng một tài liệu.
        const from = Math.floor((i * docs.length) / modules.length);
        const count = Math.max(1, Math.floor(((i + 1) * docs.length) / modules.length) - from);
        return m.lessons.map((_, j) => from + Math.floor((j * count) / m.lessons.length));
    });
    const lessons = modules.flatMap((m) => m.lessons);
    const gaps: { at: number; lo: number; hi: number; shared: boolean }[] = [];
    const total = docs.at(-1)!.last;
    let prev = 0;
    for (const [i, lesson] of lessons.entries()) {
        if (lesson.blocks) {
            prev = lesson.blocks[1];
            continue;
        }
        const next = lessons.slice(i + 1).find((x) => x.blocks)?.blocks![0] ?? total + 1;
        // Hai bài kề được chồng khối (bài sau bắt đầu trước khi bài trước hết, hoặc giữ thứ tự khác nguồn): bài ở giữa nhận đúng phần chồng, không chia.
        const inner = prev + 1 <= next - 1;
        const [lo, hi] = inner ? [prev + 1, next - 1] : [Math.max(1, Math.min(prev, next)), Math.min(total, Math.max(prev, next))];
        const d = docs[Math.min(Math.max(want[i]!, docOf(lo)), docOf(hi))]!;
        gaps.push({ at: i, lo: Math.max(d.first, lo), hi: Math.min(d.last, hi), shared: !inner && prev > next });
    }
    for (let a = 0; a < gaps.length; ) {
        const g = gaps[a]!;
        let b = a + 1;
        while (b < gaps.length && gaps[b]!.at === gaps[b - 1]!.at + 1 && gaps[b]!.lo === g.lo && gaps[b]!.hi === g.hi) b++;
        const [k, n] = [g.shared ? 1 : b - a, g.hi - g.lo + 1];
        for (let j = a; j < b; j++) {
            const part = g.shared ? 0 : j - a;
            const first = g.lo + Math.floor((part * n) / k);
            lessons[gaps[j]!.at]!.blocks = [first, Math.max(first, g.lo + Math.floor(((part + 1) * n) / k) - 1)];
        }
        a = b;
    }
}

// Ký tự nguồn tối thiểu cho mỗi bài tập khi nhiều bài học dùng chung y hệt một đoạn. Live 25/12 (BE issue 1, job Stage 1 nguồn bị cắt ở trần 100.000):
// mục lục đầu file còn tên các chương bị cắt → 10 bài học tên lấy từ mục lục chen chung khối cuối 647 ký tự của một file → bài tập báo SOURCE_NO_CONTENT.
// Nhắc model (luật prompt, lỗi mềm, dòng đánh dấu chỗ cắt) đo được 8/25/14 bài dồn trên 80 (gốc 26), lúc được lúc không → code sửa.
// 200 thì nguồn đủ (165k, không cắt) cũng đổi 1–3 bài/80 có thật trong đoạn (2–3 bài chung 1.500–2.000 ký tự); đoạn bị dồn thật chỉ 645–697 ký tự.
const MIN_CHARS_PER_ACTIVITY = 100;
// Đoạn là trang mục lục: nằm trong đó ≥ 3 tên bài học KHÁC (từ 2 chữ trở lên), trung bình không quá 600 ký tự một tên. Giáo trình Fun Movers 26/12: file thiếu Unit 9–12
// và 21–24 nhưng mục lục còn tên → 5 bài học lấy trang mục lục làm nội dung, 25/25 bài tập báo SOURCE_NO_CONTENT. Đo 4 dàn bài: mục lục 92–474 ký tự/tên, bài ôn cuối sách 1.289.
const TOC_TITLES = 3;
const TOC_CHARS_PER_TITLE = 600;
// Dòng mục lục ngắn và có số (số bài, số trang; số thứ tự "1." đầu dòng không tính): bài mở đầu kể tên các bài sau trong câu văn hay danh sách "1. Rễ cây nằm dưới đất" thì không phải. Có khúc dài không
// tên bài nào là mục lục dính luôn bài thật phía sau (bài 1 lấy khối 1–11): giữ nguyên bài đó.
const TOC_LINE = 160;
const TOC_GAP = 1500;
const REVIEW_PREFIX: Record<string, string> = {
    vi: "Ôn tập: ", en: "Review: ", zh: "复习：", ja: "復習：", ko: "복습: ", th: "ทบทวน: ", id: "Latihan ulang: ", ms: "Ulang kaji: ", fr: "Révision : ", es: "Repaso: ",
};
// shortcut: tách chữ theo khoảng trắng/dấu, giữ chữ ≥ 3 ký tự: tiếng Trung/Nhật/Thái (không cách chữ) thành một chữ nên điểm luôn 0 (giữ bài đứng đầu nhóm);
// tiếng Việt bỏ "lá", "rễ" mà giữ "các", "của". Cần chính xác hơn thì so theo cụm ký tự.
const wordsOf = (s: string) => new Set(s.toLowerCase().normalize("NFKC").split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3));
const titleKey = (s: string) => s.toLowerCase().normalize("NFKC").replace(/\s+/g, " ");
const spanKey = (b: [number, number]) => b.join("-");
/** Cắt theo đơn vị UTF-16 như `str(…, 200)` và `substring` của moov-app, không tách cặp surrogate. */
const cutUnits = (s: string, n: number) => (s.length <= n ? s : s.slice(0, (s.charCodeAt(n - 1) & 0xfc00) === 0xd800 ? n - 1 : n));

/**
 * Nhóm bài học dùng chung y hệt một đoạn quá ngắn cho tổng số bài tập của nhóm: giữ các bài vừa đoạn (ưu tiên tên có nhiều chữ nằm trong đoạn; bài đứng đầu
 * luôn giữ), bài còn lại thành bài ôn tập một bài khác: khối + mục tiêu của bài đó, tên "Ôn tập: <tên bài đó>" theo ngôn ngữ khoá. Bài được ôn phải ở đoạn khác,
 * đoạn đó còn đủ chữ cho mọi bài đang dùng nó cộng bài ôn tập; trong số đó ưu tiên bài đứng trước (đã học), rồi cùng tài liệu, rồi ít lần được ôn, rồi gần nhất.
 * Không bài nào đủ thì để nguyên (bài ôn tập cũng thiếu chữ mà lại mất chủ đề). Nguồn cả khoá dưới mức tối thiểu thì buộc phải chung: không sửa.
 * shortcut: chỉ nhóm các bài trùng y hệt khối (số liệu BE 25/12 chỉ có kiểu này); bài chồng một phần ([n-1, n] cạnh [n, n]) chưa xét.
 * Sửa `skeleton` tại chỗ, trả số bài đã đổi.
 */
export function reviewThinLessons(input: CourseOutlineRequestT, skeleton: Pick<Skeleton, "modules">): number {
    const text = input.source?.text ?? "";
    const blocks = sourceBlocks(text);
    const sizes = moduleSizes(input);
    const lessons = skeleton.modules.flatMap((m, i) => m.lessons.map((l) => ({ l, acts: sizes[i]!.activities }))).map((x, at) => ({ ...x, at }));
    if (!blocks.length || text.length < MIN_CHARS_PER_ACTIVITY * lessons.reduce((sum, x) => sum + x.acts, 0)) return 0;
    type Item = (typeof lessons)[number];
    const chars = (span: [number, number]) => {
        const r = sourceRange(blocks, span);
        return r.end - r.start;
    };
    const groups = new Map<string, Item[]>();
    for (const x of lessons) {
        if (!x.l.blocks) continue;
        const group = groups.get(spanKey(x.l.blocks));
        if (group) group.push(x);
        else groups.set(spanKey(x.l.blocks), [x]);
    }
    const plainWords = (s: string) => s.toLowerCase().normalize("NFKC").split(/[^\p{L}\p{N}]+/u).filter(Boolean).join(" ");
    const isContents = (span: [number, number]) => {
        const r = sourceRange(blocks, span);
        const others = [...new Set(lessons.filter((x) => x.l.blocks && (x.l.blocks[1] < span[0] || x.l.blocks[0] > span[1])).map((x) => plainWords(x.l.title)).filter((t) => t.includes(" ")))];
        const named = new Set<string>();
        let gap = 0, longest = 0;
        for (const line of text.slice(r.start, r.end).split("\n")) {
            const inside = ` ${plainWords(line)} `;
            const found = line.length <= TOC_LINE && /\p{Nd}/u.test(line.replace(/^\s*\p{Nd}+[.)]\s*/u, "")) ? others.filter((t) => inside.includes(` ${t} `)) : [];
            for (const t of found) named.add(t);
            gap = found.length ? 0 : gap + line.length + 1;
            longest = Math.max(longest, gap);
        }
        return named.size >= TOC_TITLES && r.end - r.start <= TOC_CHARS_PER_TITLE * named.size && longest <= TOC_GAP;
    };
    const moved = new Set<Item>();
    for (const group of groups.values()) {
        // Trang mục lục không có gì để dạy: mọi bài trên đó đều thành bài ôn tập, kể cả bài đứng đầu.
        if (isContents(group[0]!.l.blocks!)) {
            for (const x of group) moved.add(x);
            continue;
        }
        const r = sourceRange(blocks, group[0]!.l.blocks!);
        const have = r.end - r.start;
        if (have >= MIN_CHARS_PER_ACTIVITY * group.reduce((sum, x) => sum + x.acts, 0)) continue;
        const inSpan = wordsOf(text.slice(r.start, r.end));
        const score = (title: string) => [...wordsOf(title)].filter((w) => inSpan.has(w)).length;
        let used = 0;
        // sort ổn định: điểm bằng nhau thì bài đứng trước giữ đoạn. Bài đầu luôn giữ nên một bài một mình không bao giờ bị đổi.
        [...group].sort((a, b) => score(b.l.title) - score(a.l.title)).forEach((x, k) => {
            if (k > 0 && (used + x.acts) * MIN_CHARS_PER_ACTIVITY > have) moved.add(x);
            else used += x.acts;
        });
    }
    if (!moved.size) return 0;
    const docs = sourceDocs(text);
    const docOf = (block: number) => docs.findIndex((d) => block <= d.last);
    // Số bài tập đang dùng mỗi đoạn (bài giữ đoạn + bài ôn tập đã gán).
    const load = new Map<string, number>();
    for (const x of lessons) if (x.l.blocks && !moved.has(x)) load.set(spanKey(x.l.blocks), (load.get(spanKey(x.l.blocks)) ?? 0) + x.acts);
    const uses = new Map<Item, number>();
    const prefix = REVIEW_PREFIX[input.content_language.slice(0, 2).toLowerCase()] ?? REVIEW_PREFIX.en!;
    // "Review: X", "Reviewing term 1", "Ôn tập chương 1" đã là bài ôn tập: không thêm tiền tố lần nữa.
    const prefixWord = titleKey(prefix).replace(/[\s:：]+$/u, "");
    const better = (a: number[], b: number[]) => {
        const k = a.findIndex((v, j) => v !== b[j]);
        return k >= 0 && a[k]! < b[k]!;
    };
    // Lượt 1: chọn bài được ôn cho từng bài bị đổi (theo thứ tự khoá); không bài nào đủ chữ thì để nguyên, bài đó vẫn chiếm chỗ trên đoạn của nó.
    const picks = new Map<Item, Item>();
    for (const x of lessons) {
        if (!moved.has(x)) continue;
        // Đoạn đang bị dồn không bao giờ `fits` (bài bị đổi là vì đoạn hết chỗ) nên không cần loại riêng.
        const fits = (d: Item) => chars(d.l.blocks!) >= MIN_CHARS_PER_ACTIVITY * ((load.get(spanKey(d.l.blocks!)) ?? 0) + x.acts);
        const pool = lessons.filter((d) => d.l.blocks && !moved.has(d) && fits(d));
        if (!pool.length) {
            load.set(spanKey(x.l.blocks!), (load.get(spanKey(x.l.blocks!)) ?? 0) + x.acts);
            continue;
        }
        const doc = docOf(x.l.blocks![0]);
        const rank = (d: Item) => [d.at < x.at ? 0 : 1, docOf(d.l.blocks![0]) === doc ? 0 : 1, uses.get(d) ?? 0, Math.abs(x.at - d.at)];
        const pick = pool.reduce((best, d) => (better(rank(d), rank(best)) ? d : best));
        picks.set(x, pick);
        uses.set(pick, (uses.get(pick) ?? 0) + 1);
        load.set(spanKey(pick.l.blocks!), (load.get(spanKey(pick.l.blocks!)) ?? 0) + x.acts);
    }
    // Lượt 2: đặt tên. Tên đã dùng = mọi bài không đổi (kể cả bài để nguyên), nên tên mới không trùng tên nào còn lại trong khoá.
    const titles = new Set(lessons.filter((x) => !picks.has(x)).map((x) => titleKey(x.l.title)));
    const changes: { from: string; to: string; chars: number }[] = [];
    for (const [x, pick] of picks) {
        const base = titleKey(pick.l.title).startsWith(prefixWord) ? pick.l.title : prefix + pick.l.title;
        let title = cutUnits(base, 200);
        for (let k = 2; titles.has(titleKey(title)); k++) title = `${cutUnits(base, 200 - ` (${k})`.length)} (${k})`;
        titles.add(titleKey(title));
        changes.push({ from: x.l.title, to: title, chars: chars(x.l.blocks!) });
        Object.assign(x.l, { title, objective: pick.l.objective, blocks: [...pick.l.blocks!] });
    }
    // Tên bài là chữ giáo trình của giáo viên: chỉ in ở mức debug. `kept` > 0: các bài đó vẫn dồn, bài tập dễ báo SOURCE_NO_CONTENT.
    logger.debug({ changes }, "course outline review lessons");
    logger.warn({ moved: changes.length, kept: moved.size - changes.length }, "course outline: lessons crowded on a short source span became review lessons");
    return changes.length;
}

/** Bước 1: output model → khung khóa đúng số chương/bài học. Sai luật → throw kèm lý do (gửi lại model ở lượt thử lại). */
export function toSkeleton(input: CourseOutlineRequestT, raw: unknown, part = false): Skeleton {
    const o = obj(raw, "output");
    const sizes = moduleSizes(input);
    const text = input.source?.text ?? "";
    const blockCount = sourceBlocks(text).length;
    const modules = exactly(o.modules, sizes.length, "modules").map((m, i) => {
        const mod = obj(m, `modules[${i}]`);
        const lessons = exactly(mod.lessons, sizes[i]!.lessons, `modules[${i}].lessons`).map((l, j) => {
            const lesson = obj(l, `modules[${i}].lessons[${j}]`);
            // Khối sai/thiếu không bắt làm lại: `cleanBlocks` điền.
            const blocks = readSpan(lesson.blocks, blockCount);
            return {
                title: str(plain(lesson.title), `modules[${i}].lessons[${j}].title`, 200),
                objective: str(plain(lesson.objective), `modules[${i}].lessons[${j}].objective`, 1000),
                ...(blocks ? { blocks } : {}),
            };
        });
        unique(lessons.map((l) => l.title), `modules[${i}].lessons title`);
        return { title: str(plain(mod.title), `modules[${i}].title`, 200), lessons };
    });
    unique(modules.map((m) => m.title), "modules title");
    const title = str(plain(o.title), "title", 200);
    const description = str(plain(o.description), "description", 1000);
    // Làm sạch khối TRƯỚC các kiểm mềm khác: callJson chỉ có 2 lượt, lượt cuối trả `value` của lỗi mềm, nên `value` nào cũng phải là dàn bài đã sạch khối.
    // `part` (một nhóm chương của dàn bài lớn): khối, thứ tự và luật tài liệu xét một lần trên cả khoá sau khi ghép (`generateOutline`).
    const problems = part ? [] : cleanBlocks(modules, sourceDocs(text), blockCount);
    const seenLessons = new Map<string, number>();
    duplicate: for (const [moduleIndex, mod] of modules.entries()) {
        for (const lesson of mod.lessons) {
            const key = titleKey(lesson.title);
            const previous = seenLessons.get(key);
            if (previous !== undefined && previous !== moduleIndex) {
                problems.push(`lesson titles must be unique across the whole course: "${lesson.title}" is used in modules ${previous + 1} and ${moduleIndex + 1}; rename lessons so each title says what that lesson teaches`);
                break duplicate;
            }
            seenLessons.set(key, moduleIndex);
        }
    }
    // Cả khoá viết theo ngôn ngữ của khoá (content_language), không theo ngôn ngữ giao diện giáo viên (instruction_language).
    // Test 27 file thật 2026-11-30: model hay viết tiếng Anh/tiếng Việt không dấu khi khoá tiếng Việt; tài liệu tiếng Việt lại hay kéo khoá tiếng Anh về tiếng Việt.
    const texts = [title, description, ...modules.flatMap((m) => [m.title, ...m.lessons.flatMap((l) => [l.title, l.objective])])];
    if (input.content_language === "vi") {
        if (texts.filter((t) => !VI_MARKS.test(t)).length > texts.length * 0.2) {
            problems.push('write the course title, description, module and lesson titles and objectives in Vietnamese with full tone marks (content_language "vi"), even when the source is in English; quote English words only when the lesson teaches them');
        }
    } else if (viShare(texts) > 0.3) {
        problems.push(`write the course title, description, module and lesson titles and objectives in ${languageName(input.content_language)} (content_language "${input.content_language}"), translating the Vietnamese source; never write them in Vietnamese`);
    }
    // "Mềm" như sinh bài: lượt cuối vẫn trả khung khóa (giáo viên sửa được), không làm hỏng cả dàn bài. Gửi mọi lý do một lần để lượt làm lại sửa hết.
    if (problems.length) throw Object.assign(new Error(problems.join("; ")), { soft: true, value: { title, description, modules } });
    return { title, description, modules };
}

/** Bước 2: kế hoạch cho các bài học số `ns` (đánh số 1.. trên toàn khóa). Model thấy cả khung khóa để khỏi lặp chủ đề bài khác. */
/**
 * Đoạn nguồn của một bài học cho bước kế hoạch: đúng các khối BE sẽ cắt cho bài đó, che PII theo từng khối, tối đa `max` ký tự (chủ đề lấy ở phần đầu vẫn nằm
 * trong đoạn BE gửi). Live 23/12 (giáo trình Cambridge "BÀI 1…20"): đưa CẢ nguồn kèm số khối thì model lấy chủ đề của "BÀI n" cho bài học thứ n của khoá,
 * lệch đoạn BE gửi → C13 chặn 30/45 bài (mỗi bài một lượt, chỉ thấy đoạn của mình: `generateOutline`).
 */
function lessonSource(text: string, [first, last]: [number, number], max: number): string {
    const joined = sourceBlocks(text).slice(first - 1, last).map((b) => scrubSource(text.slice(b.start, b.end)) ?? "").join("\n\n");
    if (joined.length <= max) return joined;
    // Không cắt giữa cặp surrogate (emoji).
    return joined.slice(0, (joined.charCodeAt(max - 1) & 0xfc00) === 0xd800 ? max - 1 : max);
}

export function buildPlanMessages(input: CourseOutlineRequestT, skeleton: Skeleton, ns: number[]): LlmMessage[] {
    const even = uniform(input);
    const counts = lessonActivities(input);
    const text = input.source?.text ?? "";
    // Mỗi lượt gửi tối đa chừng một nguồn đầy đủ dù các bài chồng khối nhau.
    const max = Math.max(4000, Math.floor(SOURCE_MAX_CHARS / ns.length));
    const big = counts.length > BIG_OUTLINE_LESSONS;
    let n = 0;
    // Quy mô từng chương: mỗi bài học mang số bài tập của nó (`activities`); quy mô đều giữ `activities_per_lesson` chung như cũ.
    const course = {
        title: skeleton.title,
        modules: skeleton.modules.map((m) => {
            // Dàn bài lớn: chương không có bài nào đang lên kế hoạch chỉ còn tên và dải số bài học.
            if (big && !ns.some((x) => x > n && x <= n + m.lessons.length)) {
                const from = n + 1;
                n += m.lessons.length;
                return { title: m.title, lessons_n: `${from}-${n}` };
            }
            return { title: m.title, lessons: m.lessons.map((l) => {
                n++;
                // `source`: chỉ bài đang lên kế hoạch, đúng đoạn BE sẽ gửi khi sinh bài tập của bài đó.
                const source = l.blocks && ns.includes(n) ? { source: lessonSource(text, l.blocks, max) } : {};
                return { n, title: l.title, objective: l.objective, ...source, ...(even ? {} : { activities: counts[n - 1] }) };
            }) };
        }),
    };
    const data = { ...common(input), ...(even ? { activities_per_lesson: even.activities } : {}), course, write_for: ns };
    const entries = even ? `exactly ${even.activities} entries each` : `exactly this many entries each: ${ns.map((x) => `lesson ${x}: ${counts[x - 1]}`).join(", ")}`;
    return [
        { role: "system", content: COURSE_PLAN_PROMPT },
        {
            role: "user",
            // Nhắc lại các dạng được dùng ở câu lệnh cuối: gợi ý dạng trong prompt nêu cả 10 dạng, model hay chọn dạng không được phép (live 2026-12-01: 2/5 lượt 422).
            content: `${dataBlock("course_plan_input", data)}\nPlan lessons ${ns.join(", ")}: ${entries}, every "type" one of ${effectiveTypes(input).join(", ")}, every "topic" written in ${languageName(input.content_language)} (translate the source if it is in another language). Return only the JSON object.`,
        },
    ];
}

// ORDER cho thứ chỉ được liệt kê, không có thứ tự đúng (báo cáo BE 07/12: menu, nhóm lệnh, công cụ vẽ, "Cách 1/Cách 2").
// Prompt giảm nhưng vẫn lọt (đo 07/12: 1/2 dàn bài Scratch "xếp các nhóm lệnh theo thứ tự trên thanh danh mục"). Có chữ "bước"… là quy trình thật, giữ.
const LIST_TOPIC = /menu|nhóm lệnh|công cụ|khu vực|biểu tượng|các cách|\d+\s+cách|cách\s+\d|categor(?:y|ies)|tools|icons/iu;
const STEP_TOPIC = /bước|thao tác|quy trình|trình tự thực hiện|diễn biến|giai đoạn|steps?|process|procedure|stages?/iu;
const isListOrder = (topic: string) => LIST_TOPIC.test(topic) && !STEP_TOPIC.test(topic);

/** Output bước 2 → plan theo đúng thứ tự `ns`. Thiếu bài nào, sai số mục, dạng bài không cho phép, trùng chủ đề → throw. */
export function toPlans(input: CourseOutlineRequestT, raw: unknown, ns: number[]): PlanEntry[][] {
    const teacher = teacherTypes(input);
    const allowed = effectiveTypes(input);
    let replacements = 0;
    let offList = "";
    const counts = lessonActivities(input);
    const o = obj(raw, "output");
    if (!Array.isArray(o.lessons)) throw new Error("lessons must be an array");
    const byN = new Map(o.lessons.map((l, i) => [Number(obj(l, `lessons[${i}]`).n), l as Record<string, unknown>]));
    const result = ns.map((n) => {
        const lesson = byN.get(n);
        if (!lesson) throw new Error(`lessons has no entry with n=${n}; write one entry for each of ${ns.join(", ")}`);
        const plan = exactly(lesson.plan, counts[n - 1]!, `lesson ${n} plan`).map((a, k) => {
            const entry = obj(a, `lesson ${n} plan[${k}]`);
            // Dạng ngoài danh sách: lỗi mềm (làm lại một lượt, lượt cuối giữ bản đã đổi dạng dự phòng). Live 28/12, 500 bài học: một mục "CONTENT" sau
            // lượt làm lại làm hỏng cả dàn bài (422) dù 62 lượt kia đều tốt.
            // Dạng giáo viên chọn mà khoá chặn (khối sai phần mềm, TALK khoá không phải tiếng Anh) thì đổi im lặng; ngoài cả hai danh sách mới bắt soạn lại.
            if (typeof entry.type !== "string" || !(teacher.includes(entry.type) || allowed.includes(entry.type))) {
                offList ||= `lesson ${n} plan[${k}].type ${JSON.stringify(entry.type)} is not allowed; use only ${allowed.join(", ")}`;
            }
            // Dạng giáo viên cho nhưng không hợp phần mềm của khóa → đổi, không bắt làm lại. Giáo viên chỉ chọn dạng lập trình thì `allowed` giữ nguyên, không đổi.
            // topic đi thẳng vào `topic` của /activities/generate (trần 300) → cùng trần.
            const topic = str(plain(entry.topic), `lesson ${n} plan[${k}].topic`, 300);
            // Dạng thay: bài luyện chữ trước, rồi mới tới dạng khác (CONTENT chỉ một bài đầu, TALK/LISTENING/WRITING đổi hẳn kỹ năng).
            const fallback = ["MCQ", "FILL_BLANK", "MATCH", "FLASHCARD"].find((t) => allowed.includes(t)) ?? allowed.find((t) => !["CODE_TEXT", "CODE_GRID", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR", "ORDER"].includes(t));
            const type = typeof entry.type !== "string" || !allowed.includes(entry.type) ? (fallback ?? allowed[0]!) : entry.type === "ORDER" && isListOrder(topic) && fallback ? fallback : entry.type;
            if (type !== entry.type) replacements++;
            return { type: type as ActivityTypeT, topic };
        });
        // Hai mục cùng chủ đề trong 1 bài học = hai bài tập hỏi cùng một ý.
        unique(plan.map((p) => p.topic), `lesson ${n} plan topic`);
        return plan;
    });
    if (replacements) logger.warn({ replacements }, "course outline replaced types unsuitable for the course (coding software or ORDER on a plain list)");
    const problems = offList ? [offList] : [];
    if (input.content_language !== "vi" && viShare(result.flat().map((p) => p.topic)) > 0.3) {
        problems.push(`write every topic in ${languageName(input.content_language)} (content_language "${input.content_language}"), translating the Vietnamese source; never write topics in Vietnamese`);
    }
    if (problems.length) throw Object.assign(new Error(problems.join("; ")), { soft: true, value: result });
    return result;
}

interface Meter {
    promptTokens: number;
    completionTokens: number;
    model: string;
}

/** 1 lượt gọi model, thử lại 1 lần kèm lý do nếu output sai luật; vẫn sai → 422. Lỗi gọi LLM ném thẳng ra (route trả 502). */
async function callJson<T>(messages: LlmMessage[], maxTokens: number, parse: (raw: unknown, attempt: number) => T, meter: Meter, signal?: AbortSignal, softRetryUntil = Infinity): Promise<T> {
    let lastError = "";
    let lastOutput = "";
    // Bản lượt đầu chỉ có lỗi mềm: lượt làm lại hỏng nặng (sai số bài, JSON hỏng) thì vẫn trả bản này thay vì 422.
    let first: { value: T } | null = null;
    let last = 2;
    for (let attempt = 1; attempt <= last; attempt++) {
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            ...(lastOutput ? [{ role: "assistant" as const, content: lastOutput }] : []),
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        const result = await streamChat({ purpose: "course-outline", messages: [...messages, ...retry], thinking: false, temperature: 0.4, maxTokens, jsonMode: true, signal });
        meter.promptTokens += result.usage.promptTokens;
        meter.completionTokens += result.usage.completionTokens;
        meter.model = result.model;
        try {
            const raw = parseJson(result.content);
            throwIfUnusable(raw, meter);
            return parse(raw, attempt);
        } catch (error) {
            if (error instanceof AiActionError) throw error;
            const softError = error as { soft?: boolean; value?: T };
            const late = Date.now() > softRetryUntil;
            if ((attempt === last || late) && softError.soft && softError.value) {
                logger.warn({ reason: (error as Error).message, late }, "course outline soft problems remain after retry, returned anyway");
                return softError.value;
            }
            if (softError.soft && softError.value) first = { value: softError.value };
            lastError = (error as Error).message;
            // Đọc sai chủ đề (`checkTopicRead`): soạn lại từ đầu, không tính vào số lượt làm lại.
            const { fresh } = error as { fresh?: boolean };
            if (fresh) last++;
            lastOutput = fresh ? "" : result.content;
            if (attempt === 1) logger.info({ reason: lastError }, "course outline retry");
        }
    }
    if (first) {
        logger.warn({ reason: lastError }, "course outline retry invalid, returned first attempt");
        return first.value;
    }
    logger.warn({ reason: lastError, usage: meter, output: lastOutput.slice(0, 500) }, "course outline invalid after retry");
    throw Object.assign(new AiActionError(422, { error: OUTLINE_INVALID }, `course outline invalid: ${lastError}`), { usage: meter });
}

/** Chạy fn cho từng phần tử, tối đa `limit` cái cùng lúc, giữ thứ tự kết quả. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const i = next++;
            out[i] = await fn(items[i] as T);
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

/** Cùng yêu cầu, quy mô theo `sizes` (từng chương). */
function withSizes(input: CourseOutlineRequestT, sizes: ModuleSize[]): CourseOutlineRequestT {
    return { ...input, modules: undefined, lessons_per_module: undefined, activities_per_lesson: undefined, module_sizes: sizes.map((m) => ({ lessons: m.lessons, activities_per_lesson: m.activities })) };
}

/** Chia các chương (chỉ số 0..) thành nhóm liền nhau, mỗi nhóm tối đa BIG_OUTLINE_LESSONS bài học (một chương luôn ≤ 30 bài nên không bị tách). */
export function moduleGroups(lessons: number[]): number[][] {
    const groups: number[][] = [];
    let sum = 0;
    lessons.forEach((count, i) => {
        if (!groups.length || sum + count > BIG_OUTLINE_LESSONS) {
            groups.push([]);
            sum = 0;
        }
        groups.at(-1)!.push(i);
        sum += count;
    });
    return groups;
}

/** Chia các bài học (đánh số 1..) thành lượt bước 2, mỗi lượt tối đa PLAN_ENTRIES_PER_CALL mục (bài học nhiều hơn trần thì một mình một lượt), giữ thứ tự. */
export function planChunks(counts: number[]): number[][] {
    const chunks: number[][] = [];
    let current: number[] = [];
    let entries = 0;
    counts.forEach((count, i) => {
        if (current.length > 0 && entries + count > PLAN_ENTRIES_PER_CALL) {
            chunks.push(current);
            current = [];
            entries = 0;
        }
        current.push(i + 1);
        entries += count;
    });
    if (current.length > 0) chunks.push(current);
    return chunks;
}

export async function generateOutline(request: CourseOutlineRequestT, signal?: AbortSignal) {
    // Chủ đề gõ không dấu đọc sai thì hỏng cả khoá ("le loi" → "Lời nói lịch sự", "tam cam" → "Tam giác"; đo 27/12: 7/24 dàn bài).
    const input = { ...request, topic: markTerms(request.topic), objective: markTerms(request.objective) };
    const planInput = { ...input };
    const started = Date.now();
    const meter: Meter = { promptTokens: 0, completionTokens: 0, model: "" };
    await screenSource(input, meter, signal);
    const counts = lessonActivities(input);
    // Một lượt hỏng hẳn (khung của một nhóm chương, kế hoạch) thì cả dàn bài hỏng → huỷ các lượt còn lại cho khỏi tốn token.
    const stop = new AbortController();
    const both = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    // maxTokens chỉ là trần (model dừng khi xong), đặt rộng theo cỡ output (+15 mỗi bài học cho "blocks").
    const head = (req: CourseOutlineRequestT, lessons: number, part = false) => callJson(buildOutlineMessages(req), 600 + lessons * 135, (raw, attempt) => {
        if (attempt === 1) checkTopicRead(input.topic, raw);
        const read = (raw as { topic_read?: unknown } | null)?.topic_read;
        // Bước kế hoạch cũng đọc chủ đề: đưa bản đã có dấu.
        if (typeof read === "string" && read.trim() && !misreadTopic(input.topic ?? "", raw)) planInput.topic = read.slice(0, 300);
        return toSkeleton(req, raw, part);
    }, meter, both, started + SKELETON_SOFT_RETRY_MS);
    let skeleton: Skeleton;
    if (counts.length > BIG_OUTLINE_LESSONS) {
        // Dàn bài lớn (live 28/12, 500 bài học một lượt: lượt khung 63–116 giây, 2/3 lượt viết thiếu bài nên làm lại thêm ~90 giây; có nguồn 200 bài học:
        // hai lượt đều thiếu một chương → 422): lượt đầu chỉ lấy tên khoá và tên chương (mỗi chương 1 bài), rồi từng nhóm chương ≤ BIG_OUTLINE_LESSONS
        // bài học viết song song. Có nguồn: mỗi nhóm vẫn thấy cả nguồn (số khối như nhau ở mọi lượt), được gợi ý dải khối theo tỉ lệ số bài học;
        // sửa/điền khối và luật thứ tự, tài liệu chạy một lần trên cả khoá đã ghép.
        const text = input.source?.text ?? "";
        const blockCount = sourceBlocks(text).length;
        const sizes = moduleSizes(input);
        const titles = await head(withSizes(input, sizes.map((m) => ({ lessons: 1, activities: m.activities }))), sizes.length, true);
        const groups = moduleGroups(sizes.map((m) => m.lessons));
        const names = titles.modules.map((m, i) => `${i + 1}. ${m.title}`).join("; ");
        const before = (i: number) => sizes.slice(0, i).reduce((sum, m) => sum + m.lessons, 0);
        let renamed = 0;
        let parts: SkeletonModule[][];
        try {
            parts = await mapLimit(groups, BIG_PLAN_CONCURRENCY, async (g) => {
                const [from, to] = [before(g[0]!), before(g.at(-1)! + 1)];
                const span = blockCount ? ` They are taught from about blocks [#${Math.floor((from * blockCount) / counts.length) + 1}] to [#${Math.max(1, Math.ceil((to * blockCount) / counts.length))}] of source_text; the other modules use the other blocks.` : "";
                const note = `This request is one part of a course titled "${titles.title}" with ${sizes.length} modules: ${names}. Write ONLY modules ${g[0]! + 1}-${g.at(-1)! + 1}, keeping exactly these module titles in this order: ${g.map((i) => JSON.stringify(titles.modules[i]!.title)).join(", ")}. Their lessons must not repeat what the other modules teach.${span}`;
                // Chủ đề lượt tên chương đã đọc (có dấu): nhóm không phải đọc lại, khỏi lời nhắc topic_read.
                const part = withSizes({ ...input, topic: planInput.topic, instructions: [input.instructions?.trim(), note].filter(Boolean).join("\n") }, g.map((i) => sizes[i]!));
                const sk = await callJson(buildOutlineMessages(part), 600 + (to - from) * 135, (raw) => toSkeleton(part, raw, true), meter, both, started + SKELETON_SOFT_RETRY_MS);
                return sk.modules.map((m, k) => {
                    const forced = titles.modules[g[k]!]!.title;
                    if (titleKey(m.title) !== titleKey(forced)) renamed++;
                    return { ...m, title: forced };
                });
            });
        } catch (error) {
            stop.abort();
            throw error;
        }
        if (renamed) logger.info({ renamed }, "course outline group renamed modules, kept the first call's titles");
        skeleton = { title: titles.title, description: titles.description, modules: parts.flat() };
        const problems = cleanBlocks(skeleton.modules, sourceDocs(text), blockCount);
        if (problems.length) logger.warn({ reason: problems.join("; ") }, "course outline block problems across groups, kept after repair");
    } else skeleton = await head(input, counts.length);
    // Sau khung, trước kế hoạch: bước kế hoạch lấy chủ đề theo tên + đoạn mới của bài ôn tập.
    reviewThinLessons(input, skeleton);

    // Có nguồn: mỗi bài học một lượt, chỉ thấy đoạn nguồn của nó. Live 23/12: chung lượt thì bài k vẫn lấy 5 bài tập "BÀI k" của giáo trình nằm trong
    // đoạn của bài khác (mỗi BÀI 5 bài tập ↔ mỗi bài học 5 mục). Tốn hơn lượt gộp cũ không nhiều (lượt cũ gửi lại cả nguồn mỗi lượt): 60 bài học ≈ 1.400đ.
    const perLesson = sourceBlocks(input.source?.text ?? "").length > 0;
    const chunks = perLesson ? counts.map((_, i) => [i + 1]) : planChunks(counts);
    let plans: PlanEntry[][][];
    try {
        const big = counts.length > BIG_OUTLINE_LESSONS;
        plans = await mapLimit(chunks, perLesson ? (big ? BIG_LESSON_PLAN_CONCURRENCY : LESSON_PLAN_CONCURRENCY) : big ? BIG_PLAN_CONCURRENCY : PLAN_CONCURRENCY, (ns) =>
            callJson(buildPlanMessages(planInput, skeleton, ns), 300 + ns.reduce((sum, x) => sum + counts[x - 1]!, 0) * 60, (raw) => toPlans(planInput, raw, ns), meter, both),
        );
    } catch (error) {
        stop.abort();
        throw error;
    }
    const flat = plans.flat();
    const blocks = sourceBlocks(input.source?.text ?? "");
    let n = 0;
    const outline: CourseOutline = {
        title: skeleton.title,
        description: skeleton.description,
        modules: skeleton.modules.map((m) => ({
            title: m.title,
            lessons: m.lessons.map((l) => ({
                title: l.title,
                kind: "STANDARD" as const,
                objective: l.objective,
                plan: flat[n++] as PlanEntry[],
                ...(l.blocks ? { source_range: sourceRange(blocks, l.blocks) } : {}),
            })),
        })),
    };
    return { outline, model: meter.model, usage: { promptTokens: meter.promptTokens, completionTokens: meter.completionTokens } };
}

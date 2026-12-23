import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { COURSE_OUTLINE_PROMPT, COURSE_PLAN_PROMPT } from "../prompt/builder.js";
import { languageName, obj, parseJson, scrub, screenSource, scrubSource, SOURCE_MAX_CHARS, str, SUPPORTED_TYPES, throwIfUnusable, unique, viShare, VI_MARKS, type ApiError } from "./activity-generate.js";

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
/** Dạng dàn bài được dùng: mọi dạng AI sinh được, trừ WRITING (chỉ bài học EXAM, dàn bài mới làm STANDARD). */
export const OUTLINE_TYPES = SUPPORTED_TYPES.filter((t) => t !== "WRITING");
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
export const OUTLINE_MAX_LESSONS = 60;
export const OUTLINE_MAX_ACTIVITIES = 500;
/** Số mục plan tối đa mỗi lượt bước 2, và số lượt chạy cùng lúc. */
const PLAN_ENTRIES_PER_CALL = 40;
const PLAN_CONCURRENCY = 5;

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
    const effective = teacher.filter((type) => !blocked.has(type));
    // Lọc hết thì giữ lựa chọn giáo viên, trừ bài dự án khối sai phần mềm (khoá Scratch 3 mà chỉ chọn BLOCK_JR): bài đó học sinh không làm được.
    if (effective.length) return effective;
    const kept = teacher.filter((type) => !(type.startsWith("BLOCK_") && blocked.has(type)));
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
const HEADING = /^(?:#{1,6}\s|(?:chương|bài|phần|chủ đề|tiết|chapter|lesson|unit|part|section|module|topic)\s*[\dIVX]+(?![\p{L}\p{N}])|\d+\.\d+(?:\.\d+)*\.?\s+\p{L})/iu;

/** Vị trí bắt đầu khối sau khối bắt đầu ở `pos`. Ưu tiên: tiêu đề → dòng trống → xuống dòng → hết câu → khoảng trắng → cắt cứng. */
function cutAt(text: string, pos: number, hardLimit = text.length): number {
    const limit = Math.min(pos + BLOCK_MAX, hardLimit);
    const window = text.slice(pos, limit);
    // Không cắt "số<1 khoảng trắng>số": SĐT "0912 345\n678" bị tách thì che từng khối không bắt được.
    const cuts = (re: RegExp) =>
        [...window.matchAll(re)].map((m) => pos + m.index + m[0].length).filter((c) => c - pos >= BLOCK_MIN && c < text.length && !/^\d\s\d$/.test(text.slice(c - 2, c + 1)));
    const heading = cuts(/\n[ \t]*/g).find((c) => HEADING.test(text.slice(c, c + 80)));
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

/** Cắt `source.text` gốc (không chuẩn hoá, không che) thành khối liền nhau; khoảng trắng giữa hai khối không thuộc khối nào. */
// Một request gọi sourceBlocks nhiều lần (khung, kiểm khung, mỗi lượt kế hoạch, response) trên cùng chữ: nhớ lần cắt gần nhất.
let lastCut: { text: string; blocks: SourceBlock[] } | null = null;
export function sourceBlocks(text: string): SourceBlock[] {
    if (lastCut?.text === text) return lastCut.blocks;
    const blocks = cutBlocks(text);
    lastCut = { text, blocks };
    return blocks;
}
function cutBlocks(text: string): SourceBlock[] {
    const blocks: SourceBlock[] = [];
    const skipSpace = (i: number) => {
        while (i < text.length && /\s/.test(text[i]!)) i++;
        return i;
    };
    const marker = /^<!-- trang \d+ -->[ \t]*(?:\n|$)/gmu;
    for (let pos = skipSpace(0); pos < text.length; ) {
        marker.lastIndex = pos;
        const pageMarker = marker.exec(text);
        if (pageMarker?.index === pos) {
            pos = skipSpace(pos + pageMarker[0].length);
            continue;
        }
        const boundary = pageMarker?.index ?? text.length;
        const cut = cutAt(text, pos, boundary);
        let end = cut;
        while (/\s/.test(text[end - 1]!)) end--;
        blocks.push({ start: pos, end });
        pos = skipSpace(cut);
    }
    return blocks;
}

/** Nguồn cho model: từng khối mở đầu bằng nhãn "[#n]", che SĐT/email/dòng giấy tờ theo từng khối. Không có chữ → null như không có nguồn. */
function labelledSource(input: CourseOutlineRequestT): string | null {
    const text = input.source?.text ?? "";
    const blocks = sourceBlocks(text);
    return blocks.length ? blocks.map((b, i) => `[#${i + 1}] ${scrubSource(text.slice(b.start, b.end))}`).join("\n\n") : null;
}

/** `blocks` model ghi cho một bài học ([đầu, cuối] hoặc [một khối]) → cặp số khối hợp lệ; sai thì null: bài đó không có source_range, BE tự chia như cũ. */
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
        { role: "user", content: `${dataBlock("course_outline_input", data)}\nWrite the skeleton in ${languageName(input.content_language)} (translate the source if it is in another language): ${counts}. Return only the JSON object.` },
    ];
}

interface Skeleton {
    title: string;
    description: string;
    /** `blocks`: khối nguồn đầu/cuối của bài học, chỉ có khi model ghi hợp lệ. */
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

/** Bước 1: output model → khung khóa đúng số chương/bài học. Sai luật → throw kèm lý do (gửi lại model ở lượt thử lại). */
export function toSkeleton(input: CourseOutlineRequestT, raw: unknown): Skeleton {
    const o = obj(raw, "output");
    const sizes = moduleSizes(input);
    const blockCount = sourceBlocks(input.source?.text ?? "").length;
    const modules = exactly(o.modules, sizes.length, "modules").map((m, i) => {
        const mod = obj(m, `modules[${i}]`);
        const lessons = exactly(mod.lessons, sizes[i]!.lessons, `modules[${i}].lessons`).map((l, j) => {
            const lesson = obj(l, `modules[${i}].lessons[${j}]`);
            // Khối sai/thiếu không bắt làm lại: bài đó chỉ thiếu source_range.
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
    const seenLessons = new Map<string, { title: string; module: number }>();
    for (const [moduleIndex, mod] of modules.entries()) {
        for (const lesson of mod.lessons) {
            const key = lesson.title.toLowerCase().normalize("NFKC").replace(/\s+/g, " ");
            const previous = seenLessons.get(key);
            if (previous && previous.module !== moduleIndex) {
                const message = `lesson titles must be unique across the whole course: "${lesson.title}" is used in modules ${previous.module + 1} and ${moduleIndex + 1}; rename lessons so each title says what that lesson teaches`;
                throw Object.assign(new Error(message), { soft: true, value: { title, description, modules } });
            }
            seenLessons.set(key, { title: lesson.title, module: moduleIndex });
        }
    }
    // Cả khoá viết theo ngôn ngữ của khoá (content_language), không theo ngôn ngữ giao diện giáo viên (instruction_language).
    // Test 27 file thật 2026-11-30: model hay viết tiếng Anh/tiếng Việt không dấu khi khoá tiếng Việt; tài liệu tiếng Việt lại hay kéo khoá tiếng Anh về tiếng Việt.
    const texts = [title, description, ...modules.flatMap((m) => [m.title, ...m.lessons.flatMap((l) => [l.title, l.objective])])];
    if (input.content_language === "vi") {
        if (texts.filter((t) => !VI_MARKS.test(t)).length > texts.length * 0.2) {
            // "Mềm" như sinh bài: lượt cuối vẫn trả khung khóa (giáo viên sửa được), không làm hỏng cả dàn bài.
            throw Object.assign(
                new Error('write the course title, description, module and lesson titles and objectives in Vietnamese with full tone marks (content_language "vi"), even when the source is in English; quote English words only when the lesson teaches them'),
                { soft: true, value: { title, description, modules } },
            );
        }
    } else if (viShare(texts) > 0.3) {
        throw Object.assign(
            new Error(`write the course title, description, module and lesson titles and objectives in ${languageName(input.content_language)} (content_language "${input.content_language}"), translating the Vietnamese source; never write them in Vietnamese`),
            { soft: true, value: { title, description, modules } },
        );
    }
    return { title, description, modules };
}

/** Bước 2: kế hoạch cho các bài học số `ns` (đánh số 1.. trên toàn khóa). Model thấy cả khung khóa để khỏi lặp chủ đề bài khác. */
export function buildPlanMessages(input: CourseOutlineRequestT, skeleton: Skeleton, ns: number[]): LlmMessage[] {
    const even = uniform(input);
    const counts = lessonActivities(input);
    let n = 0;
    // Quy mô từng chương: mỗi bài học mang số bài tập của nó (`activities`); quy mô đều giữ `activities_per_lesson` chung như cũ.
    const course = {
        title: skeleton.title,
        modules: skeleton.modules.map((m) => ({
            title: m.title,
            lessons: m.lessons.map((l) => {
                n++;
                // `blocks`: chủ đề lấy trong đúng các khối BE sẽ cắt cho bài học này, không thì bài tập hỏi thứ không có trong đoạn BE gửi.
                return { n, title: l.title, objective: l.objective, ...(l.blocks ? { blocks: l.blocks } : {}), ...(even ? {} : { activities: counts[n - 1] }) };
            }),
        })),
    };
    const data = { ...common(input), ...(even ? { activities_per_lesson: even.activities } : {}), course, write_for: ns, source_text: labelledSource(input) };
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
    const counts = lessonActivities(input);
    const o = obj(raw, "output");
    if (!Array.isArray(o.lessons)) throw new Error("lessons must be an array");
    const byN = new Map(o.lessons.map((l, i) => [Number(obj(l, `lessons[${i}]`).n), l as Record<string, unknown>]));
    const result = ns.map((n) => {
        const lesson = byN.get(n);
        if (!lesson) throw new Error(`lessons has no entry with n=${n}; write one entry for each of ${ns.join(", ")}`);
        const plan = exactly(lesson.plan, counts[n - 1]!, `lesson ${n} plan`).map((a, k) => {
            const entry = obj(a, `lesson ${n} plan[${k}]`);
            if (typeof entry.type !== "string" || !teacher.includes(entry.type)) {
                throw new Error(`lesson ${n} plan[${k}].type ${JSON.stringify(entry.type)} is not allowed; use only ${teacher.join(", ")}`);
            }
            // Dạng giáo viên cho nhưng không hợp phần mềm của khóa → đổi, không bắt làm lại. Giáo viên chỉ chọn dạng lập trình thì `allowed` giữ nguyên, không đổi.
            // topic đi thẳng vào `topic` của /activities/generate (trần 300) → cùng trần.
            const topic = str(plain(entry.topic), `lesson ${n} plan[${k}].topic`, 300);
            const fallback = allowed.includes("MCQ") ? "MCQ" : allowed.find((t) => !["CODE_TEXT", "CODE_GRID", "APP_BUILDER", "BLOCK_STAGE", "BLOCK_JR", "ORDER"].includes(t));
            const type = !allowed.includes(entry.type) ? (fallback ?? allowed[0]!) : entry.type === "ORDER" && isListOrder(topic) && fallback ? fallback : entry.type;
            if (type !== entry.type) replacements++;
            return { type: type as ActivityTypeT, topic };
        });
        // Hai mục cùng chủ đề trong 1 bài học = hai bài tập hỏi cùng một ý.
        unique(plan.map((p) => p.topic), `lesson ${n} plan topic`);
        return plan;
    });
    if (replacements) logger.warn({ replacements }, "course outline replaced types unsuitable for the course (coding software or ORDER on a plain list)");
    if (input.content_language !== "vi") {
        const topics = result.flat().map((p) => p.topic);
        if (viShare(topics) > 0.3) {
            throw Object.assign(
                new Error(`write every topic in ${languageName(input.content_language)} (content_language "${input.content_language}"), translating the Vietnamese source; never write topics in Vietnamese`),
                { soft: true, value: result },
            );
        }
    }
    return result;
}

interface Meter {
    promptTokens: number;
    completionTokens: number;
    model: string;
}

/** 1 lượt gọi model, thử lại 1 lần kèm lý do nếu output sai luật; vẫn sai → 422. Lỗi gọi LLM ném thẳng ra (route trả 502). */
async function callJson<T>(messages: LlmMessage[], maxTokens: number, parse: (raw: unknown) => T, meter: Meter, signal?: AbortSignal): Promise<T> {
    let lastError = "";
    let lastOutput = "";
    for (let attempt = 1; attempt <= 2; attempt++) {
        const retry: LlmMessage[] = attempt === 1 ? [] : [
            { role: "assistant", content: lastOutput },
            { role: "user", content: `That output is invalid: ${lastError}. Fix this problem and return the full corrected JSON object only.` },
        ];
        const result = await streamChat({ purpose: "course-outline", messages: [...messages, ...retry], thinking: false, temperature: 0.4, maxTokens, jsonMode: true, signal });
        meter.promptTokens += result.usage.promptTokens;
        meter.completionTokens += result.usage.completionTokens;
        meter.model = result.model;
        try {
            const raw = parseJson(result.content);
            throwIfUnusable(raw, meter);
            return parse(raw);
        } catch (error) {
            if (error instanceof AiActionError) throw error;
            const softError = error as { soft?: boolean; value?: T };
            if (attempt === 2 && softError.soft && softError.value) {
                logger.warn({ reason: (error as Error).message }, "course outline language still off after retry, returned anyway");
                return softError.value;
            }
            lastError = (error as Error).message;
            lastOutput = result.content;
        }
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

export async function generateOutline(input: CourseOutlineRequestT, signal?: AbortSignal) {
    const meter: Meter = { promptTokens: 0, completionTokens: 0, model: "" };
    await screenSource(input, meter, signal);
    const counts = lessonActivities(input);
    // maxTokens chỉ là trần (model dừng khi xong), đặt rộng theo cỡ output (+15 mỗi bài học cho "blocks").
    const skeleton = await callJson(buildOutlineMessages(input), 600 + counts.length * 135, (raw) => toSkeleton(input, raw), meter, signal);

    const chunks = planChunks(counts);
    // Một lượt hỏng hẳn thì cả dàn bài hỏng → huỷ các lượt còn lại cho khỏi tốn token.
    const stop = new AbortController();
    const both = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    let plans: PlanEntry[][][];
    try {
        plans = await mapLimit(chunks, PLAN_CONCURRENCY, (ns) =>
            callJson(buildPlanMessages(input, skeleton, ns), 300 + ns.reduce((sum, x) => sum + counts[x - 1]!, 0) * 60, (raw) => toPlans(input, raw, ns), meter, both),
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
    const without = blocks.length ? counts.length - skeleton.modules.reduce((sum, m) => sum + m.lessons.filter((l) => l.blocks).length, 0) : 0;
    if (without) logger.warn({ lessons: counts.length, without, blocks: blocks.length }, "course outline lessons without a valid source block span");
    return { outline, model: meter.model, usage: { promptTokens: meter.promptTokens, completionTokens: meter.completionTokens } };
}

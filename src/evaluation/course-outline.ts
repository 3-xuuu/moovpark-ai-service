import { Type, type Static, type TSchema } from "@sinclair/typebox";
import { AiActionError } from "../billing/charged.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { COURSE_OUTLINE_PROMPT, COURSE_PLAN_PROMPT } from "../prompt/builder.js";
import { languageName, obj, parseJson, scrub, screenSource, scrubSource, SOURCE_MAX_CHARS, str, SUPPORTED_TYPES, throwIfUnusable, unique, VI_MARKS, type ApiError } from "./activity-generate.js";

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
/** Trần cho MỘT lần soạn (30×30×30 của nền tảng = 27.000 mục). Cũng là trần cỡ 1 job "tạo cả khóa" bên BE. */
export const OUTLINE_MAX_LESSONS = 60;
export const OUTLINE_MAX_ACTIVITIES = 200;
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
        modules: Type.Integer({ minimum: 1, maximum: MAX_PER_LEVEL }),
        lessons_per_module: Type.Integer({ minimum: 1, maximum: MAX_PER_LEVEL }),
        activities_per_lesson: Type.Integer({ minimum: 1, maximum: MAX_PER_LEVEL }),
        // Dạng bài giáo viên cho phép. Bỏ trống = 5 dạng cũ (DEFAULT_OUTLINE_TYPES).
        activity_types: Type.Optional(Type.Array(ActivityType, { minItems: 1, maxItems: OUTLINE_TYPES.length, uniqueItems: true })),
    },
    { additionalProperties: false },
);
export type CourseOutlineRequestT = Static<typeof CourseOutlineRequest>;

export const OUTLINE_INVALID: ApiError = {
    code: "COURSE_OUTLINE_INVALID",
    message: "Không tạo được dàn bài hợp lệ. Vui lòng bổ sung nội dung nguồn hoặc thử lại.",
};

/** Luật input không diễn được bằng schema. Chặn trước khi gọi LLM để khỏi tốn tiền. */
export function validateOutlineInput(input: CourseOutlineRequestT): ApiError | null {
    if (![input.topic, input.instructions, input.source?.text].some((s) => s?.trim())) {
        return { code: "INVALID_REQUEST", message: "Cần ít nhất một trong topic, instructions hoặc source.text." };
    }
    const lessons = input.modules * input.lessons_per_module;
    const activities = lessons * input.activities_per_lesson;
    if (lessons > OUTLINE_MAX_LESSONS || activities > OUTLINE_MAX_ACTIVITIES) {
        return {
            code: "COURSE_OUTLINE_TOO_LARGE",
            message: `Một lần soạn tối đa ${OUTLINE_MAX_LESSONS} bài học và ${OUTLINE_MAX_ACTIVITIES} bài tập (đang yêu cầu ${lessons} bài học, ${activities} bài tập).`,
        };
    }
    return null;
}

/** Phần input chung của 2 bước (đã che SĐT/email). */
function common(input: CourseOutlineRequestT) {
    return {
        subject: input.subject,
        level: input.level,
        learner_age: input.learner_age,
        instruction_language: input.instruction_language,
        content_language: input.content_language,
        topic: input.topic,
        objective: input.objective,
        instructions: scrub(input.instructions),
        activities_per_lesson: input.activities_per_lesson,
        activity_types: input.activity_types ?? DEFAULT_OUTLINE_TYPES,
    };
}

const dataBlock = (type: string, data: unknown) => `<data type="${type}">${JSON.stringify(data).replace(/</g, "\\u003c")}</data>`;

export function buildOutlineMessages(input: CourseOutlineRequestT): LlmMessage[] {
    const data = { ...common(input), modules: input.modules, lessons_per_module: input.lessons_per_module, source_text: scrubSource(input.source?.text) };
    return [
        { role: "system", content: COURSE_OUTLINE_PROMPT },
        {
            role: "user",
            content: `${dataBlock("course_outline_input", data)}\nWrite the skeleton in ${languageName(input.instruction_language)}: exactly ${input.modules} modules with exactly ${input.lessons_per_module} lessons in each. Return only the JSON object.`,
        },
    ];
}

interface Skeleton {
    title: string;
    description: string;
    modules: { title: string; lessons: { title: string; objective: string }[] }[];
}

type PlanEntry = { type: ActivityTypeT; topic: string };

export interface CourseOutline {
    title: string;
    description: string;
    modules: { title: string; lessons: { title: string; kind: "STANDARD"; objective: string; plan: PlanEntry[] }[] }[];
}

/** Lấy đúng n mục đầu: model viết thừa thì bỏ phần thừa (vô hại), viết thiếu thì lỗi để thử lại. */
function exactly(v: unknown, n: number, field: string): unknown[] {
    if (!Array.isArray(v) || v.length < n) throw new Error(`${field} must have exactly ${n} entries, got ${Array.isArray(v) ? v.length : 0}`);
    return v.slice(0, n);
}

/** Bước 1: output model → khung khóa đúng số chương/bài học. Sai luật → throw kèm lý do (gửi lại model ở lượt thử lại). */
export function toSkeleton(input: CourseOutlineRequestT, raw: unknown): Skeleton {
    const o = obj(raw, "output");
    const modules = exactly(o.modules, input.modules, "modules").map((m, i) => {
        const mod = obj(m, `modules[${i}]`);
        const lessons = exactly(mod.lessons, input.lessons_per_module, `modules[${i}].lessons`).map((l, j) => {
            const lesson = obj(l, `modules[${i}].lessons[${j}]`);
            return { title: str(lesson.title, `modules[${i}].lessons[${j}].title`, 200), objective: str(lesson.objective, `modules[${i}].lessons[${j}].objective`, 1000) };
        });
        unique(lessons.map((l) => l.title), `modules[${i}].lessons title`);
        return { title: str(mod.title, `modules[${i}].title`, 200), lessons };
    });
    unique(modules.map((m) => m.title), "modules title");
    const title = str(o.title, "title", 200);
    const description = str(o.description, "description", 1000);
    // Test 27 file thật 2026-11-30: 9/24 dàn bài từ tài liệu tiếng Anh viết tên khóa/bài học bằng tiếng Anh hoặc tiếng Việt không dấu.
    if (input.instruction_language === "vi") {
        const texts = [title, description, ...modules.flatMap((m) => [m.title, ...m.lessons.flatMap((l) => [l.title, l.objective])])];
        if (texts.filter((t) => !VI_MARKS.test(t)).length > texts.length * 0.2) {
            // "Mềm" như sinh bài: lượt cuối vẫn trả khung khóa (giáo viên sửa được), không làm hỏng cả dàn bài.
            throw Object.assign(
                new Error('write the course title, description, module and lesson titles and objectives in Vietnamese with full tone marks (instruction_language "vi"), even when the source is in English; quote English words only when the lesson teaches them'),
                { soft: true, value: { title, description, modules } },
            );
        }
    }
    return { title, description, modules };
}

/** Bước 2: kế hoạch cho các bài học số `ns` (đánh số 1.. trên toàn khóa). Model thấy cả khung khóa để khỏi lặp chủ đề bài khác. */
export function buildPlanMessages(input: CourseOutlineRequestT, skeleton: Skeleton, ns: number[]): LlmMessage[] {
    let n = 0;
    const course = {
        title: skeleton.title,
        modules: skeleton.modules.map((m) => ({ title: m.title, lessons: m.lessons.map((l) => ({ n: ++n, title: l.title, objective: l.objective })) })),
    };
    const data = { ...common(input), course, write_for: ns, source_text: scrubSource(input.source?.text) };
    return [
        { role: "system", content: COURSE_PLAN_PROMPT },
        {
            role: "user",
            // Nhắc lại các dạng được dùng ở câu lệnh cuối: gợi ý dạng trong prompt nêu cả 10 dạng, model hay chọn dạng không được phép (live 2026-12-01: 2/5 lượt 422).
            content: `${dataBlock("course_plan_input", data)}\nPlan lessons ${ns.join(", ")}: exactly ${input.activities_per_lesson} entries each, every "type" one of ${(input.activity_types ?? DEFAULT_OUTLINE_TYPES).join(", ")}. Return only the JSON object.`,
        },
    ];
}

/** Output bước 2 → plan theo đúng thứ tự `ns`. Thiếu bài nào, sai số mục, dạng bài không cho phép, trùng chủ đề → throw. */
export function toPlans(input: CourseOutlineRequestT, raw: unknown, ns: number[]): PlanEntry[][] {
    const allowed: readonly string[] = input.activity_types ?? DEFAULT_OUTLINE_TYPES;
    const o = obj(raw, "output");
    if (!Array.isArray(o.lessons)) throw new Error("lessons must be an array");
    const byN = new Map(o.lessons.map((l, i) => [Number(obj(l, `lessons[${i}]`).n), l as Record<string, unknown>]));
    return ns.map((n) => {
        const lesson = byN.get(n);
        if (!lesson) throw new Error(`lessons has no entry with n=${n}; write one entry for each of ${ns.join(", ")}`);
        const plan = exactly(lesson.plan, input.activities_per_lesson, `lesson ${n} plan`).map((a, k) => {
            const entry = obj(a, `lesson ${n} plan[${k}]`);
            if (typeof entry.type !== "string" || !allowed.includes(entry.type)) {
                throw new Error(`lesson ${n} plan[${k}].type ${JSON.stringify(entry.type)} is not allowed; use only ${allowed.join(", ")}`);
            }
            // topic đi thẳng vào `topic` của /activities/generate (trần 300) → cùng trần.
            return { type: entry.type as ActivityTypeT, topic: str(entry.topic, `lesson ${n} plan[${k}].topic`, 300) };
        });
        // Hai mục cùng chủ đề trong 1 bài học = hai bài tập hỏi cùng một ý.
        unique(plan.map((p) => p.topic), `lesson ${n} plan topic`);
        return plan;
    });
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

export async function generateOutline(input: CourseOutlineRequestT, signal?: AbortSignal) {
    const meter: Meter = { promptTokens: 0, completionTokens: 0, model: "" };
    await screenSource(input, meter, signal);
    const lessonCount = input.modules * input.lessons_per_module;
    // maxTokens chỉ là trần (model dừng khi xong), đặt rộng theo cỡ output.
    const skeleton = await callJson(buildOutlineMessages(input), 600 + lessonCount * 120, (raw) => toSkeleton(input, raw), meter, signal);

    const perCall = Math.max(1, Math.floor(PLAN_ENTRIES_PER_CALL / input.activities_per_lesson));
    const chunks: number[][] = [];
    for (let n = 1; n <= lessonCount; n += perCall) chunks.push(Array.from({ length: Math.min(perCall, lessonCount - n + 1) }, (_, i) => n + i));
    // Một lượt hỏng hẳn thì cả dàn bài hỏng → huỷ các lượt còn lại cho khỏi tốn token.
    const stop = new AbortController();
    const both = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    let plans: PlanEntry[][][];
    try {
        plans = await mapLimit(chunks, PLAN_CONCURRENCY, (ns) =>
            callJson(buildPlanMessages(input, skeleton, ns), 300 + ns.length * input.activities_per_lesson * 60, (raw) => toPlans(input, raw, ns), meter, both),
        );
    } catch (error) {
        stop.abort();
        throw error;
    }
    const flat = plans.flat();
    let n = 0;
    const outline: CourseOutline = {
        title: skeleton.title,
        description: skeleton.description,
        modules: skeleton.modules.map((m) => ({
            title: m.title,
            lessons: m.lessons.map((l) => ({ title: l.title, kind: "STANDARD" as const, objective: l.objective, plan: flat[n++] as PlanEntry[] })),
        })),
    };
    return { outline, model: meter.model, usage: { promptTokens: meter.promptTokens, completionTokens: meter.completionTokens } };
}

import { languageName, parseJson, scrubSource } from "../evaluation/activity-generate.js";
import { readSpan, sourceBlocks, sourceRange, type SourceBlock } from "../evaluation/course-outline.js";
import { maxBlocksForAge, namesSprite } from "../evaluation/block-projects.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { logger } from "../logger.js";
import { Value } from "@sinclair/typebox/value";
import { checkCourse, checkFinal, checkLesson, checkPlan, checkPractice, checkTest, collectNeedsReview, EXERCISES_PER_LESSON, lessonText, type Plan, type PlanLesson, type Problem } from "./check.js";
import { courseReport } from "./report.js";
import { coursePrompt } from "./prompts.js";
import { applyCrossCheck, crossCheckUnits, unitsFromCourse, type CrossCheckResult } from "./crosscheck.js";
import { TOOL_PACKS, toolIds, withoutRawIds, type CourseTool } from "./tools.js";
import { conceptLimit, CourseSpec as CourseSpecSchema, examSizes, type Course as CourseT, type CourseSpec, type DslBlock, type Exercise, type Final, type Image, type Lesson, type Practice, type Rubric, type Test } from "./schema.js";

export type Meter = { promptTokens: number; completionTokens: number; model: string; calls: number };
type PlannedLesson = PlanLesson & { number: number; stage: number };
type PlannedStage = { title: string; lessons: PlannedLesson[] };
type Kind = "plan" | "lesson" | "stage" | "final";
const asObject = (value: unknown, where: string): Record<string, unknown> => {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where} must be an object`);
    return value as Record<string, unknown>;
};
const asArray = (value: unknown, where: string): unknown[] => {
    if (!Array.isArray(value)) throw new Error(`${where} must be an array`);
    return value;
};
const asString = (value: unknown, where: string): string => {
    if (typeof value !== "string") throw new Error(`${where} must be a string`);
    return value;
};
// Trường T3 thiếu thì để rỗng: bộ soát báo thiếu (lỗi cụ thể gửi lại model), không đánh hỏng cả bản JSON.
const list = (value: unknown, where: string): unknown[] => (value === undefined || value === null ? [] : asArray(value, where));
const text = (value: unknown, where: string): string => (value === undefined || value === null ? "" : asString(value, where));
const numbers = (value: unknown, where: string): number[] => list(value, where).map((x) => (typeof x === "number" ? x : Number(x))).filter(Number.isInteger);
const conceptId = (id: unknown) => (typeof id === "string" ? id : asString(asObject(id, "concept").id, "concept.id"));
// Tên model hay viết thay id thật: khối đỏ "Kết thúc" của ScratchJr là endstack (dựng thử 23/12 ghi "end" ở ảnh, bài tập, rubric).
// Thu âm tắt (Sân khấu Bé): rubric ghi khối thu âm thì đòi "Phát âm thanh" như checkJrRubric, đừng để bước lọc id bỏ mất yêu cầu âm thanh.
const ALIASES: Partial<Record<CourseTool, Record<string, string>>> = { SCRATCHJR: { end: "endstack", playusersnd: "playsnd" } };
const canon = (id: string, tool: CourseTool) => ALIASES[tool]?.[id] ?? id;
const dataBlock = (kind: Kind, data: unknown) => `<data type="course_build_${kind}">${JSON.stringify(data).replace(/</gu, "\\u003c")}</data>`;
// Có trần: lỗi đọc JSON có thể chép lại cả đoạn output dài của model.
const problemText = (problems: Problem[]) => problems.slice(0, 30).map((p) => `${p.where} [${p.code}]: ${p.message}`.slice(0, 300)).join("\n");
type Choice<T> = { value: T; problems: Problem[]; broken?: boolean; told?: Problem[] };
// Bản JSON hỏng (thay bằng bản rỗng) chỉ được chọn khi không còn bản nào khác: bản rỗng ít lỗi hơn không có nghĩa là tốt hơn.
const score = (c: Choice<unknown>) => (c.broken ? Infinity : c.problems.reduce((n, p) => n + (p.weight ?? 1), 0));
const pick = <T>(choices: Choice<T>[]) => choices.reduce((a, b) => (score(b) < score(a) ? b : a));

function parsePlan(raw: unknown, tool: CourseSpec["tool"], sourceBlockCount = 0): Plan {
    const root = asObject(raw, "plan");
    return {
        title: withoutRawIds(asString(root.title, "plan.title"), tool),
        description: withoutRawIds(text(root.description, "plan.description"), tool),
        promises: list(root.promises, "plan.promises").map((entry, i) => {
            const promise = asObject(entry, `plan.promises[${i}]`);
            return { text: text(promise.text, `plan.promises[${i}].text`), lessons: numbers(promise.lessons, `plan.promises[${i}].lessons`) };
        }),
        fixes: list(root.fixes, "plan.fixes").map((entry, i) => {
            const fix = asObject(entry, `plan.fixes[${i}]`);
            return { item: Number(fix.item), how: text(fix.how, `plan.fixes[${i}].how`), lessons: numbers(fix.lessons, `plan.fixes[${i}].lessons`) };
        }),
        stages: asArray(root.stages, "plan.stages").map((item, i) => {
            const stage = asObject(item, `plan.stages[${i}]`);
            return {
                title: withoutRawIds(asString(stage.title, `plan.stages[${i}].title`), tool),
                lessons: asArray(stage.lessons, `plan.stages[${i}].lessons`).map((entry, j) => {
                    const lesson = asObject(entry, `plan.stages[${i}].lessons[${j}]`);
                    const at = `plan.stages[${i}].lessons[${j}]`;
                    return {
                        title: withoutRawIds(asString(lesson.title, `${at}.title`), tool),
                        new_concepts: asArray(lesson.new_concepts, `${at}.new_concepts`).map(conceptId),
                        review: list(lesson.review, `${at}.review`).map(conceptId),
                        project: withoutRawIds(text(lesson.project, `${at}.project`), tool),
                        difficulty: Number(lesson.difficulty),
                        kind: lesson.kind === "debug" ? "debug" as const : "standard" as const,
                        source_blocks: readSpan(lesson.source_blocks, sourceBlockCount),
                    };
                }),
            };
        }),
    };
}

function parseExercise(raw: unknown, where: string, tool: CourseTool): Exercise {
    const item = asObject(raw, where);
    const type = asString(item.type, `${where}.type`);
    if (type !== "MCQ" && type !== "FILL_BLANK" && type !== "ORDER") throw new Error(`${where}.type must be MCQ, FILL_BLANK, or ORDER`);
    return {
        type,
        question: asString(item.question, `${where}.question`),
        // Bài sắp xếp model hay ghi đáp án thành mảng dòng; bài điền/sắp xếp hay bỏ hoặc để null "distractors" (dựng thử 23/12: 3 lượt hỏng liền mất cả đề chặng).
        answer: typeof item.answer === "number" ? String(item.answer) : Array.isArray(item.answer) ? item.answer.map((x, i) => asString(x, `${where}.answer[${i}]`)).join("\n") : asString(item.answer, `${where}.answer`),
        distractors: list(item.distractors, `${where}.distractors`).map((x) => asString(x, `${where}.distractor`)),
        uses: list(item.uses, `${where}.uses`).map((x) => canon(asString(x, `${where}.use`), tool)),
        ...(item.explanation === undefined || item.explanation === null ? {} : { explanation: asString(item.explanation, `${where}.explanation`) }),
        ...(Number.isInteger(Number(item.taught_in)) && item.taught_in !== null && item.taught_in !== "" ? { taught_in: Number(item.taught_in) } : {}),
        ...(item.difficulty === "easy" || item.difficulty === "medium" || item.difficulty === "hard" ? { difficulty: item.difficulty } : {}),
    };
}

function parseTest(raw: unknown, where: string, tool: CourseTool): Test {
    const root = asObject(raw, where);
    return { questions: asArray(root.questions, `${where}.questions`).map((q, i) => parseExercise(q, `${where}.questions[${i}]`, tool)) };
}

function parseImage(raw: unknown, where: string, tool: CourseTool): Image {
    const item = asObject(raw, where);
    const id = asString(item.id, `${where}.id`);
    const caption = asString(item.caption, `${where}.caption`);
    const kind = asString(item.kind, `${where}.kind`);
    // Model hay bỏ lớp "source" (dsl/scenario/description để thẳng trong ảnh) hoặc ghi source là chữ: đọc theo đúng ý, không đánh hỏng cả bài (dựng thử 23/12: 3 lượt hỏng liền).
    const source = typeof item.source === "string" ? { scenario: item.source, description: item.source } : asObject(item.source ?? item, `${where}.source`);
    if (kind === "blocks") {
        const dsl = asObject(source.dsl, `${where}.source.dsl`);
        const parseBlock = (entry: unknown, at: string, depth: number): DslBlock => {
            if (depth > 12) throw new Error(`${at} nests blocks too deep`);
            const block = asObject(entry, at);
            const opcode = canon(asString(block.opcode, `${at}.opcode`), tool);
            const rawInputs = block.inputs === undefined || block.inputs === null ? {} : asObject(block.inputs, `${at}.inputs`);
            const inputs = Object.fromEntries(Object.entries(rawInputs).map(([key, value]) => {
                if (typeof value === "number" || typeof value === "string") return [key, value];
                if (Array.isArray(value)) return [key, value.map((x, k) => parseBlock(x, `${at}.inputs.${key}[${k}]`, depth + 1))];
                if (value && typeof value === "object" && typeof (value as Record<string, unknown>).opcode === "string") return [key, parseBlock(value, `${at}.inputs.${key}`, depth + 1)];
                // Ô model để null/true/{} là ô trống: bỏ ô đó, không đánh hỏng cả bài (dựng thử 23/12: 3 lượt hỏng liền).
                return [key, null];
            }).filter(([, value]) => value !== null));
            return { opcode, ...(Object.keys(inputs).length ? { inputs } : {}) };
        };
        const scripts = asArray(dsl.scripts, `${where}.source.dsl.scripts`).map((script, i) => asArray(script, `${where}.scripts[${i}]`).map((entry, j) => parseBlock(entry, `${where}.scripts[${i}][${j}]`, 0)));
        return { id, kind, caption, source: { dsl: { scripts } } };
    }
    // Model hay đổi chỗ scenario/description hay bỏ trống (dựng khoá 23/12: để trống 3 lượt liền dù đã nhắc): lấy chữ có được, cuối cùng là caption (cũng tả ảnh).
    const said = (kind === "stage" ? [source.description, source.scenario, caption] : [source.scenario, source.description, caption]).find((x): x is string => typeof x === "string" && x.trim() !== "") ?? "";
    if (kind === "screenshot") return { id, kind, caption, source: { scenario: said } };
    if (kind === "stage") return { id, kind, caption, source: { description: said } };
    throw new Error(`${where}.kind must be blocks, screenshot, or stage`);
}

/**
 * `task`: chữ đề mà rubric chấm (như bộ soát dùng). Sửa bằng code chỗ không đổi ý đề: bỏ "data_variable" (ô biến, không phải khối nên không chấm được),
 * khối mũ Scratch 3 về requiredEvents, tên nhân vật đề không dặn đặt (em không biết phải đặt tên đó, dựng thử 23/12: "Tạo một nhân vật 'Quả táo'").
 * Id lạ khác giữ nguyên để bộ soát báo và model sửa (bỏ lặng lẽ thì rubric chấm thiếu khối đề đòi).
 */
function parseRubric(raw: unknown, tool: CourseSpec["tool"], where: string, task: string): Rubric {
    const pack = TOOL_PACKS[tool];
    const value = asObject(raw, where);
    const ids = (list: unknown, at: string) => asArray(list, at).map((x) => canon(asString(x, "required opcode"), tool)).filter((id) => id !== "data_variable");
    const minBlocks = typeof value.minBlocks === "number" && Number.isInteger(value.minBlocks) ? value.minBlocks : (() => { throw new Error(`${where}.minBlocks must be an integer`); })();
    // ScratchJr đặt cả khối bắt đầu trong requiredOpcodes; Xưởng App dùng requiredComponents thay cho sprites/opcodes.
    if (pack.rubricKind === "app") {
        return {
            requiredComponents: asArray(value.requiredComponents, `${where}.requiredComponents`).map((x) => asString(x, "required component")),
            requiredEvents: asArray(value.requiredEvents, `${where}.requiredEvents`).map((x) => asString(x, "required event")),
            minBlocks,
        };
    }
    if (pack.rubricKind === "jr") {
        const all = [...ids(Array.isArray(value.requiredEvents) ? value.requiredEvents : [], `${where}.requiredEvents`), ...ids(value.requiredOpcodes, `${where}.requiredOpcodes`)];
        return { requiredOpcodes: [...new Set(all)], minSprites: typeof value.minSprites === "number" ? value.minSprites : 1, minPages: typeof value.minPages === "number" ? value.minPages : 1, minBlocks };
    }
    if ("requiredEvents" in value) {
        const all = [...new Set([...ids(value.requiredEvents, `${where}.requiredEvents`), ...ids(value.requiredOpcodes, `${where}.requiredOpcodes`)])];
        return {
            requiredEvents: all.filter((id) => pack.eventIds.includes(id)), requiredOpcodes: all.filter((id) => !pack.eventIds.includes(id)),
            requiredSprites: asArray(value.requiredSprites, `${where}.requiredSprites`).map((x) => asString(x, "required sprite")).filter((name) => namesSprite(task, name)), minBlocks,
        };
    }
    return {
        requiredOpcodes: asArray(value.requiredOpcodes, `${where}.requiredOpcodes`).map((x) => asString(x, "required opcode")),
        minSprites: typeof value.minSprites === "number" ? value.minSprites : 1,
        minPages: typeof value.minPages === "number" ? value.minPages : 1,
        minBlocks,
    };
}

function parsePractice(raw: unknown, tool: CourseSpec["tool"]): Practice {
    const item = asObject(raw, "practice");
    const levels = asObject(item.levels ?? {}, "practice.levels");
    const task = text(item.task, "practice.task");
    const level = { good: text(levels.good, "practice.levels.good"), pass: text(levels.pass, "practice.levels.pass"), retry: text(levels.retry, "practice.levels.retry") };
    return {
        title: withoutRawIds(text(item.title, "practice.title"), tool), task, levels: level,
        rubric: parseRubric(item.rubric, tool, "practice.rubric", `${task}\n${level.good}\n${level.pass}\n${level.retry}`), needs_review: list(item.needs_review, "practice.needs_review").map((x) => asString(x, "practice.needs_review[]")),
    };
}

function parseFinal(raw: unknown, tool: CourseSpec["tool"]): Final {
    const root = asObject(raw, "final");
    const capstone = asObject(root.capstone, "final.capstone");
    return {
        cert_practicals: asArray(root.cert_practicals, "final.cert_practicals").map((entry, i) => {
            const at = `final.cert_practicals[${i}]`;
            const p = asObject(entry, at);
            const task = text(p.task, `${at}.task`);
            return { title: withoutRawIds(text(p.title, `${at}.title`), tool), task, teacher_criteria: text(p.teacher_criteria, `${at}.teacher_criteria`), rubric: parseRubric(p.rubric, tool, `${at}.rubric`, task) };
        }),
        capstone: {
            title: withoutRawIds(text(capstone.title, "final.capstone.title"), tool), task: text(capstone.task, "final.capstone.task"),
            criteria: list(capstone.criteria, "final.capstone.criteria").map((entry, i) => {
                const c = asObject(entry, `final.capstone.criteria[${i}]`);
                return { name: text(c.name, `final.capstone.criteria[${i}].name`), description: text(c.description, `final.capstone.criteria[${i}].description`) };
            }),
            rubric: parseRubric(capstone.rubric, tool, "final.capstone.rubric", text(capstone.task, "final.capstone.task")),
        },
        needs_review: list(root.needs_review, "final.needs_review").map((x) => asString(x, "final.needs_review[]")),
    };
}

function parseLesson(raw: unknown, plan: PlannedLesson, language: "vi" | "en", tool: CourseSpec["tool"], range?: SourceBlock): Lesson {
    const item = asObject(raw, `lesson ${plan.number}`);
    const pack = TOOL_PACKS[tool];
    const concepts = plan.new_concepts.map((id) => ({ id, labels: { vi: pack.label(id, "vi"), en: pack.label(id, "en") } }));
    const steps = asArray(item.steps, "lesson.steps").map((entry, i) => {
        const step = asObject(entry, `lesson.steps[${i}]`);
        const imageId = step.image_id;
        return { text: asString(step.text, `lesson.steps[${i}].text`), image_id: typeof imageId === "string" ? imageId : null };
    });
    const images = asArray(item.images, "lesson.images").map((image, i) => parseImage(image, `lesson.images[${i}]`, tool));
    const exercises = asArray(item.exercises, "lesson.exercises").map((exercise, i) => parseExercise(exercise, `lesson.exercises[${i}]`, tool));
    const extensions = list(item.extensions, "lesson.extensions").map((entry, i) => {
        // Model hay ghi "Thử thêm" thành chữ trần (dựng thử 23/12: 3 lượt hỏng liền mất cả bài học).
        const extension = typeof entry === "string" ? { text: entry, uses: [] } : asObject(entry, `lesson.extensions[${i}]`);
        return {
            label: language === "vi" ? "Tuỳ chọn – không có trong bài kiểm tra" : "Optional – not in any test",
            text: asString(extension.text, `lesson.extensions[${i}].text`),
            uses: list(extension.uses, `lesson.extensions[${i}].uses`).map((id) => canon(asString(id, `lesson.extensions[${i}].uses[]`), tool)),
        };
    });
    const sample = item.sample_project;
    const sampleProject = sample === null ? null : (() => {
        const value = asObject(sample, "lesson.sample_project");
        return { description: asString(value.description, "lesson.sample_project.description"), required_sprites: asArray(value.required_sprites, "lesson.sample_project.required_sprites").map((x) => asString(x, "required sprite")) };
    })();
    const theory = asString(item.theory, "lesson.theory");
    const rubric = item.rubric === null ? null : parseRubric(item.rubric, tool, "lesson.rubric", [theory, ...steps.map((step) => step.text), sampleProject?.description ?? ""].join("\n"));
    return {
        number: plan.number, title: plan.title, new_concepts: concepts, theory, steps, images,
        exercises, extensions, sample_project: sampleProject, rubric,
        needs_review: asArray(item.needs_review, "lesson.needs_review").map((x) => asString(x, "lesson.needs_review[]")),
        story: text(item.story, "lesson.story"), goals: list(item.goals, "lesson.goals").map((x) => asString(x, "lesson.goals[]")),
        parent_note: text(item.parent_note, "lesson.parent_note"), read_aloud: text(item.read_aloud, "lesson.read_aloud"),
        review: plan.review ?? [], project_title: plan.project ?? "", kind: plan.kind ?? "standard",
        ...(Number.isInteger(plan.difficulty) ? { difficulty: plan.difficulty } : {}),
        ...(range ? { source_range: range } : {}),
    };
}

function taughtData(ids: readonly string[], language: "vi" | "en", tool: CourseSpec["tool"]) {
    const pack = TOOL_PACKS[tool];
    return ids.map((id) => ({ id, printed_name: pack.label(id, language) }));
}

function messages(system: string, kind: Kind, data: unknown, instruction: string, corrections: { output: string; problems: Problem[] }[]): LlmMessage[] {
    const history: LlmMessage[] = corrections.flatMap((entry) => [
        { role: "assistant", content: entry.output },
        { role: "user", content: `The previous output failed code checks. Fix these exact problems, change only the parts they name and keep everything else as it was. Return the full corrected JSON only:\n${problemText(entry.problems)}` },
    ]);
    return [
        { role: "system", content: system },
        { role: "user", content: `${dataBlock(kind, data)}\n${instruction}\nReturn only the JSON object.` },
        ...history,
    ];
}

export async function callModel(messages: LlmMessage[], maxTokens: number, signal: AbortSignal | undefined, meter: Meter) {
    for (let attempt = 0; attempt < 2; attempt++) {
        meter.calls++;
        try {
            const result = await streamChat({ purpose: "course-build", messages, thinking: false, maxTokens, jsonMode: true, signal });
            meter.promptTokens += result.usage.promptTokens;
            meter.completionTokens += result.usage.completionTokens;
            meter.model = result.model;
            return result.content;
        } catch (error) {
            if (attempt === 1 || signal?.aborted) throw error;
        }
    }
    throw new Error("Course build model call failed twice");
}

export async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    // Một bài hỏng hẳn (lỗi gọi model) thì dừng nhận bài mới: các bài sau sinh ra cũng bị bỏ.
    let failed = false;
    const worker = async () => {
        while (!failed && next < items.length) {
            const index = next++;
            try {
                out[index] = await fn(items[index]!);
            } catch (error) {
                failed = true;
                throw error;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
    return out;
}

function plannedStages(plan: Plan): PlannedStage[] {
    let number = 0;
    return plan.stages.map((stage, index) => ({
        title: stage.title,
        lessons: stage.lessons.map((lesson) => ({ ...lesson, number: ++number, stage: index + 1 })),
    }));
}

type Corrections = { output: string; problems: Problem[] }[];
type Ctx = { prompt: string; signal: AbortSignal | undefined; meter: Meter };

/**
 * Giữ `min`–`max` mục, ưu tiên mục không lỗi, đúng thứ tự cũ; không đổi gì thì trả lại chính mảng cũ.
 * Lỗi model lặp lại dù đã thêm luật prompt 2 lần (lựa chọn sai nêu khối chưa dạy, đáp số lạ, 23/12): bỏ câu đó khi còn đủ câu tốt.
 */
export function keepGood<E>(items: E[], faulty: (index: number) => boolean, min: number, max: number): E[] {
    const order = [...items.keys()].sort((a, b) => Number(faulty(a)) - Number(faulty(b)) || a - b);
    const good = order.filter((i) => !faulty(i)).length;
    const chosen = new Set(order.slice(0, Math.max(min, Math.min(max, good))));
    return chosen.size === items.length ? items : items.filter((_, i) => chosen.has(i));
}

/** Một phần của khoá: gọi model, soát bằng code, sinh lại phần lỗi kèm danh sách lỗi (≤ 3 lượt), giữ bản ít lỗi nhất. `repair`: sửa bằng code theo lỗi vừa soát (null = không đổi), soát lại bản đã sửa. */
async function generate<T>(ctx: Ctx, kind: Kind, data: unknown, instruction: string, maxTokens: number, where: string, read: (raw: unknown) => T, check: (value: T) => Problem[], broken: T, repair?: (value: T, problems: Problem[]) => T | null): Promise<Choice<T>> {
    const choices: Choice<T>[] = [];
    const corrections: Corrections = [];
    for (let attempt = 0; attempt < 3; attempt++) {
        const output = await callModel(messages(ctx.prompt, kind, data, instruction, corrections), maxTokens, ctx.signal, ctx.meter);
        let choice: Choice<T>;
        try {
            const value = read(parseJson(output));
            const problems = check(value);
            const fixed = repair?.(value, problems);
            const after = fixed ? check(fixed) : [];
            // Lượt sửa gửi model lỗi của chính bản nó viết (số câu khớp output của nó), chấm chọn bản theo bản đã sửa bằng code.
            // Bỏ câu có thể sinh lỗi mới (vd câu duy nhất ôn khối cũ): bản sửa tệ hơn thì giữ bản gốc.
            choice = fixed && score({ value: fixed, problems: after }) <= score({ value, problems }) ? { value: fixed, problems: after, told: problems } : { value, problems };
        } catch (error) {
            choice = { value: broken, problems: [{ where, code: "COUNTS", message: (error as Error).message }], broken: true };
        }
        choices.push(choice);
        logger.info({ where, attempt: attempt + 1, problems: choice.problems.length, ...(choice.told ? { model_problems: choice.told.length } : {}), codes: [...new Set(choice.problems.map((p) => p.code))], ...(choice.broken ? { unreadable: choice.problems[0]?.message.slice(0, 160) } : {}) }, "course-build attempt");
        if (!choice.problems.length) break;
        corrections.push({ output, problems: choice.told ?? choice.problems });
    }
    return pick(choices);
}

/** Câu đề chặng xin thêm để bỏ câu lỗi mà vẫn đủ `checkpoint_questions`. */
const SPARE_QUESTIONS = 3;
/** Đoạn giáo trình gửi model mỗi bài: đủ cho một bài học cũ, không kéo cả giáo trình vào mỗi lượt. */
const EXCERPT_MAX = 12000;
const IMAGE_MARK = /\[ẢNH (img-\d{1,4})\]/gu;

/** `crossCheck: false` bỏ lượt kiểm chéo T11 (chỉ dùng khi thử nhanh: khoá không kiểm chéo thì không nên xuất bản). */
export async function buildCourse(spec: CourseSpec, options: { signal?: AbortSignal; concurrency?: number; crossCheck?: boolean } = {}) {
    if (!Value.Check(CourseSpecSchema, spec)) throw new Error("Invalid course spec");
    if (spec.age_min > spec.age_max || spec.lessons_min > spec.lessons_max) throw new Error("Course age and lesson ranges must be ordered");
    const pack = TOOL_PACKS[spec.tool];
    const ids = toolIds(spec.tool);
    const prompt = coursePrompt(spec.subject, spec.tool);
    const meter: Meter = { promptTokens: 0, completionTokens: 0, model: "", calls: 0 };
    const ctx: Ctx = { prompt: prompt.prompt, signal: options.signal, meter };
    const concurrency = Math.max(1, Math.min(4, options.concurrency ?? 4));
    const lang = languageName(spec.language);
    const sizes = examSizes(spec);
    const limit = conceptLimit(spec);
    const taught = (list: readonly string[]) => taughtData(list, spec.language, spec.tool);

    // Nguồn (T5): giáo trình cũ chia khối có nhãn "[#n]" (như dàn bài moov-app), dàn bài ghi khối mỗi bài đọc. Mỗi khối che SĐT/email/dòng giấy tờ riêng.
    const source = spec.source?.text ?? "";
    const blocks = source ? sourceBlocks(source) : [];
    const imageNotes = new Map((spec.source?.images ?? []).map((image) => [image.source_ref, (scrubSource(image.description) ?? "").replace(/\s+/g, " ").trim()]));
    const sourceText = (start: number, end: number) => (scrubSource(source.slice(start, end)) ?? "").replace(IMAGE_MARK, (mark, ref: string) => (imageNotes.get(ref) ? `[ẢNH ${ref}: ${imageNotes.get(ref)}]` : mark));
    const { source: _source, ...specForModel } = spec;
    const common = { brief: spec.brief, tool: pack.displayName, tool_facts: pack.facts, language: spec.language, age_min: spec.age_min, age_max: spec.age_max, max_rubric_blocks: maxBlocksForAge(spec.age_max), device: spec.device, requirements: spec.requirements ?? [] };

    const planData = {
        prompt_version: prompt.version, spec: specForModel, max_new_concepts: limit,
        allowed_concepts: ids.map((id) => ({ id, printed_names: { vi: pack.label(id, "vi"), en: pack.label(id, "en") } })), tool: pack.displayName, tool_facts: pack.facts,
        ...(blocks.length ? { source_blocks: blocks.map((b, i) => `[#${i + 1}] ${sourceText(b.start, b.end)}`).join("\n\n") } : {}),
    };
    const planRules = [
        `exactly ${spec.stages} stages and ${spec.lessons_min} to ${spec.lessons_max} lessons in total`,
        ...(spec.lessons_per_stage ? [`exactly ${spec.lessons_per_stage} lessons in every stage`] : []),
        `at most ${limit} new concept${limit > 1 ? "s" : ""} per lesson`,
        ...(spec.min_debug_lessons ? [`at least ${spec.min_debug_lessons} lessons with kind "debug", spread over the course`] : []),
        ...(spec.fix_list?.length ? [`one fixes entry for each of the ${spec.fix_list.length} fix_list items`] : []),
        ...(blocks.length ? ["source_blocks for every lesson that rewrites part of the old course"] : []),
    ];
    const bestPlan = await generate<Plan | null>(ctx, "plan", planData, `Plan call: write the course plan in ${lang}. Required: ${planRules.join("; ")}.`, 8000, "plan",
        (raw) => parsePlan(raw, spec.tool, blocks.length), (plan) => checkPlan(plan!, spec), null);
    // Không có dàn khoá đọc được thì không có gì để sinh tiếp: dừng hẳn thay vì sinh khoá rỗng.
    if (!bestPlan.value) throw new Error(`Course plan unreadable after 3 attempts: ${problemText(bestPlan.problems)}`);
    const plan = bestPlan.value;
    const outline = plannedStages(plan);
    const allLessons = outline.flatMap((stage) => stage.lessons);
    const fixesFor = (n: number) => (plan.fixes ?? []).filter((f) => f.lessons.includes(n) && spec.fix_list?.[f.item - 1]).map((f) => ({ problem: spec.fix_list![f.item - 1], how: f.how }));

    const lessons = await mapLimit(allLessons, concurrency, async (planned) => {
        const prior = allLessons.filter((item) => item.number < planned.number).flatMap((item) => item.new_concepts);
        const upcoming = allLessons.filter((item) => item.number > planned.number).map((item) => item.title);
        const range = planned.source_blocks ? sourceRange(blocks, planned.source_blocks) : undefined;
        const data = {
            ...common, course_title: plan.title, stage_title: outline[planned.stage - 1]!.title,
            lesson: { number: planned.number, title: planned.title, kind: planned.kind, project: planned.project, difficulty: planned.difficulty, new_concepts: taught(planned.new_concepts), review: taught(planned.review ?? []) },
            taught_before: taught(prior), next_lessons: upcoming, parent_read_aloud: !!spec.parent_read_aloud, fixes: fixesFor(planned.number),
            ...(range ? { source_excerpt: sourceText(range.start, range.end).slice(0, EXCERPT_MAX) } : {}),
        };
        // Chưa dạy khối nào ngoài khối bắt đầu (bài 1 chỉ dạy cờ xanh) thì không có dự án chấm được: rubric bắt buộc ít nhất một khối hành động.
        const canBuild = [...prior, ...planned.new_concepts].some((id) => pack.blockIds.includes(id));
        const extra = `${planned.kind === "debug" ? " This is a find-and-fix-the-bug lesson (kind debug)." : ""}${spec.parent_read_aloud ? " Include read_aloud." : ""}${canBuild ? "" : " Only start blocks are taught so far: sample_project and rubric are null."}`;
        const empty = parseLesson({ theory: "", steps: [], images: [], exercises: [], extensions: [], sample_project: null, rubric: null, needs_review: [] }, planned, spec.language, spec.tool, range);
        // 5 câu (trần): còn chỗ bỏ câu lỗi mà vẫn đủ 3.
        return generate<Lesson>(ctx, "lesson", data, `Lesson call: write lesson ${planned.number} in ${lang} with ${EXERCISES_PER_LESSON.max} exercises. Its new concepts are exactly: ${planned.new_concepts.join(", ") || "none"}.${extra}`, 8000, `lesson ${planned.number}`,
            (raw) => { const lesson = parseLesson(raw, planned, spec.language, spec.tool, range); return canBuild ? lesson : { ...lesson, sample_project: null, rubric: null }; },
            (lesson) => checkLesson(lesson, prior, spec, { concepts: false }), empty,
            // Bài debug không tự bỏ câu: câu "khối nào sai" nêu tên khối nên dễ bị soát bắt, mà code không kiểm bài debug còn câu đó.
            planned.kind === "debug" ? undefined : (lesson, problems) => {
                const faulty = (i: number) => problems.some((p) => p.where === `lesson ${lesson.number}, exercise ${i + 1}`);
                const exercises = keepGood(lesson.exercises, faulty, EXERCISES_PER_LESSON.min, EXERCISES_PER_LESSON.max);
                return exercises === lesson.exercises ? null : { ...lesson, exercises };
            });
    });
    const lessonByNumber = new Map(lessons.map((entry) => [entry.value.number, entry.value]));

    // Cuối mỗi chặng (T3): "Thử thách chặng" (đề CHECKPOINT, mỗi câu ghi bài dạy + độ khó) và "Thực hành chặng" (dự án, rubric 3 mức), một lượt mỗi chặng.
    const stageResults = await mapLimit(outline.map((stage, index) => ({ stage, index })), concurrency, async ({ stage, index }) => {
        const upTo = allLessons.filter((lesson) => lesson.stage <= index + 1);
        const known = upTo.flatMap((lesson) => lesson.new_concepts);
        const taughtIn = new Map(upTo.map((lesson) => [lesson.number, lesson.new_concepts]));
        const texts = new Map(upTo.map((lesson) => [lesson.number, lessonText(lessonByNumber.get(lesson.number)!)]));
        const asked = sizes.checkpoint_questions + SPARE_QUESTIONS;
        const data = {
            ...common, course_title: plan.title, stage: { number: index + 1, title: stage.title, lessons: stage.lessons.map((l) => ({ number: l.number, title: l.title, new_concepts: taught(l.new_concepts) })) },
            taught: taught(known), taught_by_lesson: upTo.map((l) => ({ lesson: l.number, concepts: l.new_concepts })), checkpoint_questions: sizes.checkpoint_questions, spare_questions: SPARE_QUESTIONS,
        };
        const where = `stage ${index + 1}`;
        return generate<{ test: Test; practice: Practice | null; practiceError?: string }>(ctx, "stage", data,
            `Stage call: write the checkpoint test (exactly ${sizes.checkpoint_questions} questions, then ${SPARE_QUESTIONS} spare questions at the end: ${asked} in total) and the practice project for stage ${index + 1} in ${lang}. Use only concepts in the taught list.`, 8000, where,
            (raw) => {
                const root = asObject(raw, "stage");
                const test = parseTest(root.checkpoint, "checkpoint", spec.tool);
                try {
                    return { test, practice: parsePractice(root.practice, spec.tool), practiceError: "" };
                } catch (error) {
                    return { test, practice: null, practiceError: (error as Error).message }; // giữ đề chặng đúng; bộ soát báo lỗi đọc Thực hành chặng để sinh lại
                }
            },
            (value) => [
                ...checkTest(value.test, known, `${where} test`, { min: sizes.checkpoint_questions, max: asked }, spec.tool, taughtIn, texts),
                ...(value.practice
                    ? checkPractice(value.practice, new Set(known), spec, `${where} practice`)
                    // Nặng hơn mọi bản Thực hành đọc được: lượt mất Thực hành không thắng lượt có Thực hành còn vài lỗi.
                    : [{ where: `${where} practice`, code: "COUNTS" as const, weight: 10, message: `${where} practice could not be read (${(value.practiceError ?? "").slice(0, 200)}); return it in the Practice shape (title, task, levels, rubric).` }]),
            ],
            { test: { questions: [] }, practice: null },
            // Xin thừa SPARE_QUESTIONS câu ở cuối danh sách, giữ đúng checkpoint_questions câu: câu lỗi bỏ trước, đủ câu tốt thì bỏ câu dự phòng (phần đầu đã phủ đủ bài).
            (value, problems) => {
                const n = sizes.checkpoint_questions;
                const faulty = (i: number) => problems.some((p) => p.where === `${where} test, question ${i + 1}`);
                const questions = keepGood(value.test.questions, faulty, n, n);
                return questions === value.test.questions ? null : { ...value, test: { questions } };
            });
    });
    const stages: CourseT["stages"] = outline.map((stagePlan, index) => {
        const { test, practice } = stageResults[index]!.value;
        return { title: stagePlan.title, lessons: stagePlan.lessons.map((planned) => lessonByNumber.get(planned.number)!), stage_test: test, ...(practice ? { practice } : {}) };
    });

    // Chặng cuối (T3 bước 3): đề thực hành chứng chỉ (bốc 1) + dự án tốt nghiệp; thi thử và lý thuyết chứng chỉ bốc lại câu đề chặng (to-draft).
    const everything = allLessons.flatMap((lesson) => lesson.new_concepts);
    const finalChoice = await generate<Final | null>(ctx, "final", {
        ...common, course_title: plan.title, description: plan.description, taught: taught(everything),
        lessons: allLessons.map((l) => ({ number: l.number, title: l.title, project: l.project })), cert_practicals: sizes.cert_practicals,
    }, `Final call: write ${sizes.cert_practicals} certificate practical${sizes.cert_practicals > 1 ? "s" : ""} and the capstone project in ${lang}. Use only concepts in the taught list.`, 6000, "final",
    (raw) => parseFinal(raw, spec.tool), (value) => checkFinal(value!, new Set(everything), spec, sizes.cert_practicals), null);

    const course: CourseT = {
        subject: spec.subject, tool: spec.tool, language: spec.language, title: plan.title, age_min: spec.age_min, age_max: spec.age_max, stages,
        description: plan.description ?? "", promises: plan.promises ?? [],
        fixes: (plan.fixes ?? []).flatMap((f) => (spec.fix_list?.[f.item - 1] ? [{ ...f, problem: spec.fix_list[f.item - 1]! }] : [])),
        exams: sizes, ...(finalChoice.value ? { final: finalChoice.value } : {}),
        needs_review: [] as string[], publishable: false,
    };
    let crossCheck: CrossCheckResult | null = null;
    if (options.crossCheck !== false) {
        crossCheck = await crossCheckUnits(unitsFromCourse(course), { tool: spec.tool, language: spec.language, source: spec.brief }, { signal: options.signal, concurrency: options.concurrency });
        applyCrossCheck(course, crossCheck);
    }
    const review = collectNeedsReview(course);
    course.needs_review = review;
    const generated = [bestPlan, ...lessons, ...stageResults, finalChoice].flatMap((entry) => entry.problems);
    const problems = [...generated, ...checkCourse(course, spec)].filter((problem, i, all) => all.findIndex((other) => other.where === problem.where && other.code === problem.code && other.message === problem.message) === i);
    course.publishable = review.length === 0 && problems.length === 0;
    return { course, problems, usage: meter, crossCheck, report: courseReport(course, problems, spec) };
}

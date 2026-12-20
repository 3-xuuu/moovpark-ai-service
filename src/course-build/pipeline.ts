import { languageName, parseJson } from "../evaluation/activity-generate.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import { Value } from "@sinclair/typebox/value";
import { checkCourse, checkLesson, checkPlan, checkTest, collectNeedsReview, type Plan, type Problem } from "./check.js";
import { coursePrompt } from "./prompts.js";
import { applyCrossCheck, crossCheckUnits, unitsFromCourse, type CrossCheckResult } from "./crosscheck.js";
import { TOOL_PACKS, toolIds, withoutRawIds } from "./tools.js";
import { CourseSpec as CourseSpecSchema, type Course as CourseT, type CourseSpec, type DslBlock, type Exercise, type Image, type Lesson, type Test } from "./schema.js";

export type Meter = { promptTokens: number; completionTokens: number; model: string; calls: number };
type PlannedLesson = { number: number; title: string; new_concepts: string[]; stage: number };
type PlannedStage = { title: string; lessons: PlannedLesson[] };
type Kind = "plan" | "lesson" | "test";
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
const dataBlock = (kind: Kind, data: unknown) => `<data type="course_build_${kind}">${JSON.stringify(data).replace(/</gu, "\\u003c")}</data>`;
// Có trần: lỗi đọc JSON có thể chép lại cả đoạn output dài của model.
const problemText = (problems: Problem[]) => problems.slice(0, 30).map((p) => `${p.where} [${p.code}]: ${p.message}`.slice(0, 300)).join("\n");
type Choice<T> = { value: T; problems: Problem[]; broken?: boolean };
// Bản JSON hỏng (thay bằng bản rỗng) chỉ được chọn khi không còn bản nào khác: bản rỗng ít lỗi hơn không có nghĩa là tốt hơn.
const score = (c: Choice<unknown>) => (c.broken ? Infinity : c.problems.length);
const pick = <T>(choices: Choice<T>[]) => choices.reduce((a, b) => (score(b) < score(a) ? b : a));

function parsePlan(raw: unknown, tool: CourseSpec["tool"]): Plan {
    const root = asObject(raw, "plan");
    return {
        title: withoutRawIds(asString(root.title, "plan.title"), tool),
        stages: asArray(root.stages, "plan.stages").map((item, i) => {
            const stage = asObject(item, `plan.stages[${i}]`);
            return {
                title: withoutRawIds(asString(stage.title, `plan.stages[${i}].title`), tool),
                lessons: asArray(stage.lessons, `plan.stages[${i}].lessons`).map((entry, j) => {
                    const lesson = asObject(entry, `plan.stages[${i}].lessons[${j}]`);
                    return {
                        title: withoutRawIds(asString(lesson.title, `plan.stages[${i}].lessons[${j}].title`), tool),
                        new_concepts: asArray(lesson.new_concepts, `plan.stages[${i}].lessons[${j}].new_concepts`).map((id) => typeof id === "string" ? id : asString(asObject(id, "concept").id, "concept.id")),
                    };
                }),
            };
        }),
    };
}

function parseExercise(raw: unknown, where: string): Exercise {
    const item = asObject(raw, where);
    const type = asString(item.type, `${where}.type`);
    if (type !== "MCQ" && type !== "FILL_BLANK" && type !== "ORDER") throw new Error(`${where}.type must be MCQ, FILL_BLANK, or ORDER`);
    return {
        type,
        question: asString(item.question, `${where}.question`),
        answer: typeof item.answer === "number" ? String(item.answer) : asString(item.answer, `${where}.answer`),
        distractors: asArray(item.distractors, `${where}.distractors`).map((x) => asString(x, `${where}.distractor`)),
        uses: asArray(item.uses, `${where}.uses`).map((x) => asString(x, `${where}.use`)),
    };
}

function parseTest(raw: unknown): Test {
    const root = asObject(raw, "test");
    return { questions: asArray(root.questions, "test.questions").map((q, i) => parseExercise(q, `test.questions[${i}]`)) };
}

function parseImage(raw: unknown, where: string): Image {
    const item = asObject(raw, where);
    const id = asString(item.id, `${where}.id`);
    const caption = asString(item.caption, `${where}.caption`);
    const kind = asString(item.kind, `${where}.kind`);
    const source = asObject(item.source, `${where}.source`);
    if (kind === "blocks") {
        const dsl = asObject(source.dsl, `${where}.source.dsl`);
        const parseBlock = (entry: unknown, at: string, depth: number): DslBlock => {
            if (depth > 12) throw new Error(`${at} nests blocks too deep`);
            const block = asObject(entry, at);
            const opcode = asString(block.opcode, `${at}.opcode`);
            const rawInputs = block.inputs === undefined || block.inputs === null ? {} : asObject(block.inputs, `${at}.inputs`);
            const inputs = Object.fromEntries(Object.entries(rawInputs).map(([key, value]) => {
                if (typeof value === "number" || typeof value === "string") return [key, value];
                if (Array.isArray(value)) return [key, value.map((x, k) => parseBlock(x, `${at}.inputs.${key}[${k}]`, depth + 1))];
                if (value && typeof value === "object") return [key, parseBlock(value, `${at}.inputs.${key}`, depth + 1)];
                throw new Error(`${at}.inputs.${key} must be a number, a short text, a block or a list of blocks`);
            }));
            return { opcode, ...(Object.keys(inputs).length ? { inputs } : {}) };
        };
        const scripts = asArray(dsl.scripts, `${where}.source.dsl.scripts`).map((script, i) => asArray(script, `${where}.scripts[${i}]`).map((entry, j) => parseBlock(entry, `${where}.scripts[${i}][${j}]`, 0)));
        return { id, kind, caption, source: { dsl: { scripts } } };
    }
    if (kind === "screenshot") return { id, kind, caption, source: { scenario: asString(source.scenario, `${where}.source.scenario`) } };
    if (kind === "stage") return { id, kind, caption, source: { description: asString(source.description, `${where}.source.description`) } };
    throw new Error(`${where}.kind must be blocks, screenshot, or stage`);
}

function parseLesson(raw: unknown, plan: PlannedLesson, language: "vi" | "en", tool: CourseSpec["tool"]): Lesson {
    const item = asObject(raw, `lesson ${plan.number}`);
    const pack = TOOL_PACKS[tool];
    const concepts = plan.new_concepts.map((id) => ({ id, labels: { vi: pack.label(id, "vi"), en: pack.label(id, "en") } }));
    const steps = asArray(item.steps, "lesson.steps").map((entry, i) => {
        const step = asObject(entry, `lesson.steps[${i}]`);
        const imageId = step.image_id;
        if (typeof imageId !== "string" && imageId !== null) throw new Error(`lesson.steps[${i}].image_id must be a string or null`);
        return { text: asString(step.text, `lesson.steps[${i}].text`), image_id: imageId };
    });
    const images = asArray(item.images, "lesson.images").map((image, i) => parseImage(image, `lesson.images[${i}]`));
    const exercises = asArray(item.exercises, "lesson.exercises").map((exercise, i) => parseExercise(exercise, `lesson.exercises[${i}]`));
    const extensions = asArray(item.extensions, "lesson.extensions").map((entry, i) => {
        const extension = asObject(entry, `lesson.extensions[${i}]`);
        return {
            label: language === "vi" ? "Tuỳ chọn – không có trong bài kiểm tra" : "Optional – not in any test",
            text: asString(extension.text, `lesson.extensions[${i}].text`),
            uses: asArray(extension.uses, `lesson.extensions[${i}].uses`).map((id) => asString(id, `lesson.extensions[${i}].uses[]`)),
        };
    });
    const sample = item.sample_project;
    const sampleProject = sample === null ? null : (() => {
        const value = asObject(sample, "lesson.sample_project");
        return { description: asString(value.description, "lesson.sample_project.description"), required_sprites: asArray(value.required_sprites, "lesson.sample_project.required_sprites").map((x) => asString(x, "required sprite")) };
    })();
    const rubricRaw = item.rubric;
    const rubric = rubricRaw === null ? null : (() => {
        const value = asObject(rubricRaw, "lesson.rubric");
        const minBlocks = typeof value.minBlocks === "number" && Number.isInteger(value.minBlocks) ? value.minBlocks : (() => { throw new Error("lesson.rubric.minBlocks must be an integer"); })();
        // ScratchJr đặt cả khối bắt đầu trong requiredOpcodes; Xưởng App dùng requiredComponents thay cho sprites/opcodes.
        if (pack.rubricKind === "app") {
            return {
                requiredComponents: asArray(value.requiredComponents, "lesson.rubric.requiredComponents").map((x) => asString(x, "required component")),
                requiredEvents: asArray(value.requiredEvents, "lesson.rubric.requiredEvents").map((x) => asString(x, "required event")),
                minBlocks,
            };
        }
        if (pack.rubricKind === "jr") {
            const ids = [...(Array.isArray(value.requiredEvents) ? value.requiredEvents : []), ...asArray(value.requiredOpcodes, "lesson.rubric.requiredOpcodes")].map((x) => asString(x, "required opcode"));
            return { requiredOpcodes: [...new Set(ids)], minSprites: typeof value.minSprites === "number" ? value.minSprites : 1, minPages: typeof value.minPages === "number" ? value.minPages : 1, minBlocks };
        }
        return "requiredEvents" in value
            ? {
                requiredEvents: asArray(value.requiredEvents, "lesson.rubric.requiredEvents").map((x) => asString(x, "required event")),
                requiredOpcodes: asArray(value.requiredOpcodes, "lesson.rubric.requiredOpcodes").map((x) => asString(x, "required opcode")),
                requiredSprites: asArray(value.requiredSprites, "lesson.rubric.requiredSprites").map((x) => asString(x, "required sprite")), minBlocks,
            }
            : {
                requiredOpcodes: asArray(value.requiredOpcodes, "lesson.rubric.requiredOpcodes").map((x) => asString(x, "required opcode")),
                minSprites: typeof value.minSprites === "number" ? value.minSprites : 1,
                minPages: typeof value.minPages === "number" ? value.minPages : 1,
                minBlocks,
            };
    })();
    return {
        number: plan.number, title: plan.title, new_concepts: concepts, theory: asString(item.theory, "lesson.theory"), steps, images,
        exercises, extensions, sample_project: sampleProject, rubric,
        needs_review: asArray(item.needs_review, "lesson.needs_review").map((x) => asString(x, "lesson.needs_review[]")),
    };
}

function taughtData(ids: readonly string[], language: "vi" | "en", tool: CourseSpec["tool"]) {
    const pack = TOOL_PACKS[tool];
    return ids.map((id) => ({ id, printed_name: pack.label(id, language) }));
}

function messages(system: string, kind: Kind, data: unknown, instruction: string, corrections: { output: string; problems: Problem[] }[]): LlmMessage[] {
    const history: LlmMessage[] = corrections.flatMap((entry) => [
        { role: "assistant", content: entry.output },
        { role: "user", content: `The previous output failed code checks. Fix these exact problems and return the full corrected JSON only:\n${problemText(entry.problems)}` },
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
        lessons: stage.lessons.map((lesson) => ({ number: ++number, title: lesson.title, new_concepts: lesson.new_concepts, stage: index + 1 })),
    }));
}

/** `crossCheck: false` bỏ lượt kiểm chéo T11 (chỉ dùng khi thử nhanh: khoá không kiểm chéo thì không nên xuất bản). */
export async function buildCourse(spec: CourseSpec, options: { signal?: AbortSignal; concurrency?: number; crossCheck?: boolean } = {}) {
    if (!Value.Check(CourseSpecSchema, spec)) throw new Error("Invalid course spec");
    if (spec.age_min > spec.age_max || spec.lessons_min > spec.lessons_max) throw new Error("Course age and lesson ranges must be ordered");
    const pack = TOOL_PACKS[spec.tool];
    const ids = toolIds(spec.tool);
    const prompt = coursePrompt(spec.subject, spec.tool);
    const meter: Meter = { promptTokens: 0, completionTokens: 0, model: "", calls: 0 };
    const specData = { prompt_version: prompt.version, spec, allowed_concepts: ids.map((id) => ({ id, printed_names: { vi: pack.label(id, "vi"), en: pack.label(id, "en") } })), tool: pack.displayName, tool_facts: pack.facts };
    const planChoices: Choice<Plan | null>[] = [];
    const planCorrections: { output: string; problems: Problem[] }[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
        const output = await callModel(messages(prompt.prompt, "plan", specData, `Plan call: write the course plan in ${languageName(spec.language)}. Required: exactly ${spec.stages} stages and ${spec.lessons_min} to ${spec.lessons_max} lessons in total.`, planCorrections), 6000, options.signal, meter);
        let choice: Choice<Plan | null>;
        try {
            const plan = parsePlan(parseJson(output), spec.tool);
            choice = { value: plan, problems: checkPlan(plan, spec) };
        } catch (error) {
            choice = { value: null, problems: [{ where: "plan", code: "COUNTS", message: (error as Error).message }], broken: true };
        }
        planChoices.push(choice);
        const problems = choice.problems;
        if (!problems.length) break;
        planCorrections.push({ output, problems });
    }
    const bestPlan = pick(planChoices);
    // Không có dàn khoá đọc được thì không có gì để sinh tiếp: dừng hẳn thay vì sinh khoá rỗng.
    if (!bestPlan.value) throw new Error(`Course plan unreadable after 3 attempts: ${problemText(bestPlan.problems)}`);
    const plan = bestPlan.value;
    const outline = plannedStages(plan);
    const planProblems = bestPlan.problems;
    const allLessons = outline.flatMap((stage) => stage.lessons);
    const lessons = await mapLimit(allLessons, Math.max(1, Math.min(4, options.concurrency ?? 4)), async (planned) => {
        const prior = allLessons.filter((item) => item.number < planned.number).flatMap((item) => item.new_concepts);
        const upcoming = allLessons.filter((item) => item.number > planned.number).map((item) => item.title);
        const data = { brief: spec.brief, course_title: plan.title, stage_title: outline[planned.stage - 1]!.title, tool: pack.displayName, tool_facts: pack.facts, lesson: { ...planned, new_concepts: taughtData(planned.new_concepts, spec.language, spec.tool) }, taught_before: taughtData(prior, spec.language, spec.tool), next_lessons: upcoming, language: spec.language, age_min: spec.age_min, age_max: spec.age_max };
        const choices: Choice<Lesson>[] = [];
        const corrections: { output: string; problems: Problem[] }[] = [];
        for (let attempt = 0; attempt < 3; attempt++) {
            const output = await callModel(messages(prompt.prompt, "lesson", data, `Lesson call: write lesson ${planned.number} in ${languageName(spec.language)}. Its new concepts are exactly: ${planned.new_concepts.join(", ") || "none"}.`, corrections), 6000, options.signal, meter);
            let choice: Choice<Lesson>;
            try {
                const lesson = parseLesson(parseJson(output), planned, spec.language, spec.tool);
                choice = { value: lesson, problems: checkLesson(lesson, prior, spec, { concepts: false }) };
            } catch (error) {
                const empty = parseLesson({ theory: "", steps: [], images: [], exercises: [], extensions: [], sample_project: null, rubric: null, needs_review: [] }, planned, spec.language, spec.tool);
                choice = { value: empty, problems: [{ where: `lesson ${planned.number}`, code: "COUNTS", message: (error as Error).message }], broken: true };
            }
            choices.push(choice);
            const problems = choice.problems;
            if (!problems.length) break;
            corrections.push({ output, problems });
        }
        return pick(choices);
    });

    const lessonByNumber = new Map(lessons.map((entry) => [entry.value.number, entry]));
    const stages: CourseT["stages"] = [];
    let globalTaught: string[] = [];
    for (const [index, stagePlan] of outline.entries()) {
        const stageLessons = stagePlan.lessons.map((planned) => lessonByNumber.get(planned.number)!.value);
        globalTaught = [...globalTaught, ...stageLessons.flatMap((lesson) => lesson.new_concepts.map((concept) => concept.id))];
        const data = { brief: spec.brief, stage: stagePlan.title, tool: pack.displayName, tool_facts: pack.facts, taught: taughtData(globalTaught, spec.language, spec.tool), language: spec.language };
        const choices: Choice<Test>[] = [];
        const corrections: { output: string; problems: Problem[] }[] = [];
        for (let attempt = 0; attempt < 3; attempt++) {
            const output = await callModel(messages(prompt.prompt, "test", data, `Test call: write the test for stage ${index + 1} in ${languageName(spec.language)}. Use only concepts in the taught list.`, corrections), 3500, options.signal, meter);
            let choice: Choice<Test>;
            try { const test = parseTest(parseJson(output)); choice = { value: test, problems: checkTest(test, globalTaught, `stage ${index + 1} test`, { min: 6, max: 10 }, spec.tool) }; }
            catch (error) { choice = { value: { questions: [] }, problems: [{ where: `stage ${index + 1} test`, code: "COUNTS", message: (error as Error).message }], broken: true }; }
            choices.push(choice);
            const problems = choice.problems;
            if (!problems.length) break;
            corrections.push({ output, problems });
        }
        const best = pick(choices);
        stages.push({ title: stagePlan.title, lessons: stageLessons, stage_test: best.value });
    }
    const certificateChoices: Choice<Test>[] = [];
    const certificateCorrections: { output: string; problems: Problem[] }[] = [];
    for (let attempt = 0; attempt < 3; attempt++) {
        const output = await callModel(messages(prompt.prompt, "test", { brief: spec.brief, tool: pack.displayName, tool_facts: pack.facts, taught: taughtData(globalTaught, spec.language, spec.tool), language: spec.language }, `Test call: write the certificate exam in ${languageName(spec.language)}. Use only concepts in the taught list.`, certificateCorrections), 5000, options.signal, meter);
        let choice: Choice<Test>;
        try { const test = parseTest(parseJson(output)); choice = { value: test, problems: checkTest(test, globalTaught, "certificate exam", { min: 12, max: 16 }, spec.tool) }; }
        catch (error) { choice = { value: { questions: [] }, problems: [{ where: "certificate exam", code: "COUNTS", message: (error as Error).message }], broken: true }; }
        certificateChoices.push(choice);
        const problems = choice.problems;
        if (!problems.length) break;
        certificateCorrections.push({ output, problems });
    }
    const certificate = pick(certificateChoices).value;
    const course: CourseT = {
        subject: spec.subject, tool: spec.tool, language: spec.language, title: plan.title,
        age_min: spec.age_min, age_max: spec.age_max, stages, certificate_exam: certificate,
        needs_review: [] as string[], publishable: false,
    };
    let crossCheck: CrossCheckResult | null = null;
    if (options.crossCheck !== false) {
        crossCheck = await crossCheckUnits(unitsFromCourse(course), { tool: spec.tool, language: spec.language, source: spec.brief }, { signal: options.signal, concurrency: options.concurrency });
        applyCrossCheck(course, crossCheck);
    }
    const review = collectNeedsReview(course);
    course.needs_review = review;
    const problems = [...planProblems, ...lessons.flatMap((entry) => entry.problems), ...checkCourse(course, spec)].filter((problem, i, all) => all.findIndex((other) => other.where === problem.where && other.code === problem.code && other.message === problem.message) === i);
    course.publishable = review.length === 0 && problems.length === 0;
    return { course, problems, usage: meter, crossCheck };
}

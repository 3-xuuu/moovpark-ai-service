import type { Course, CourseSpec, DslBlock, Exercise, Lesson, Test } from "./schema.js";
import { TOOL_PACKS, toolIds, type CourseTool } from "./tools.js";

export type ProblemCode = "UNTAUGHT" | "UNTAUGHT_OPTION_WARNING" | "UNTAUGHT_EXAM" | "WRONG_STAGE" | "DESCRIPTION_MISMATCH" | "PRACTICAL_UNTAUGHT" | "INVALID_TEACHES_AT" | "TOO_MANY_NEW" | "NO_REUSE" | "UNKNOWN_CONCEPT" | "REINTRODUCED" | "IMAGE_MISSING" | "IMAGE_REF" | "IMAGE_TEXT" | "ANSWER_MISMATCH" | "RUBRIC" | "COUNTS";
export type Problem = { where: string; code: ProblemCode; message: string };
export type Plan = { title: string; stages: { title: string; lessons: { title: string; new_concepts: string[] }[] }[] };
// Giá trị trong ô của ảnh khối: số hoặc chữ ngắn một dòng ("Xin chào", "space"); câu dài là chữ đóng vào ảnh.
const SHORT_VALUE = /^[^\n<>]{1,30}$/u;
// Thẻ cần kiểm tra: không phân biệt hoa thường, lý do tuỳ chọn ("[CẦN KIỂM TRA]" như file giao việc viết).
/** Số bài tập mỗi bài học, số câu đề chặng / đề chứng chỉ (to-draft cắt theo đây để khoá không vượt 500 bài tập của moov-app). */
export const EXERCISES_PER_LESSON = { min: 3, max: 5 };
export const STAGE_TEST_QUESTIONS = { min: 6, max: 10 };
export const CERT_QUESTIONS = { min: 12, max: 16 };
export const REVIEW = /\[\s*(?:cần kiểm tra|needs review)\b[^\]]*\]/giu;
const named = (id: string, tool: CourseTool) => (toolIds(tool).includes(id) ? `${id} ("${TOOL_PACKS[tool].label(id, "vi")}" / "${TOOL_PACKS[tool].label(id, "en")}")` : id);
const mentions = (text: string, tool: CourseTool) => TOOL_PACKS[tool].mentions(text);
const opcodes = (text: string, tool: CourseTool) => [...new Set(mentions(text, tool).flat())];
const rubricIds = (rubric: NonNullable<Lesson["rubric"]>): string[] => {
    const value = rubric as Record<string, unknown>;
    return [...(Array.isArray(value.requiredComponents) ? value.requiredComponents : []), ...(Array.isArray(value.requiredEvents) ? value.requiredEvents : []), ...(Array.isArray(value.requiredOpcodes) ? value.requiredOpcodes : [])].filter((id): id is string => typeof id === "string");
};
/** Mọi khối trong ảnh, kể cả khối lồng trong ô và chuỗi khối bên trong khối chữ C. */
const dslBlocks = (block: DslBlock): DslBlock[] => [block, ...Object.values(block.inputs ?? {}).flatMap((v) => (Array.isArray(v) ? v.flatMap(dslBlocks) : typeof v === "object" ? dslBlocks(v) : []))];
const imageOpcodes = (lesson: Lesson) => lesson.images.flatMap((image) => (image.kind === "blocks" ? image.source.dsl.scripts.flat().flatMap(dslBlocks).map((b) => b.opcode) : []));
const numbers = (s: string) => s.match(/(?<![\p{L}\p{N}])-?\d+(?:[.,]\d+)?(?![\p{L}\p{N}])/gu) ?? [];
const idOf = (value: string | { id: string }) => typeof value === "string" ? value : value.id;
const unique = <T>(values: T[]) => [...new Set(values)];

function exerciseProblems(exercise: Exercise, where: string, taught: ReadonlySet<string>, out: Problem[], context = "", tool: CourseTool = "SCRATCH3") {
    const allowed = new Set(toolIds(tool));
    for (const id of unique(exercise.uses)) {
        if (!allowed.has(id)) out.push({ where, code: "UNKNOWN_CONCEPT", message: `${where} uses unknown programming concept ${id}.` });
        else if (!taught.has(id)) out.push({ where, code: "UNTAUGHT", message: `${where} uses ${named(id, tool)}, which is not taught yet; use only taught blocks, also in the options.` });
    }
    // Từng lựa chọn riêng: lựa chọn chỉ ghi tên khối ("nói", "ẩn") cũng là hỏi tới khối đó. Lần nhắc có nhiều khả năng thì một khả năng đã dạy là đủ.
    for (const ids of [exercise.question, exercise.answer, ...exercise.distractors].flatMap((text) => mentions(text, tool))) {
        if (!ids.some((id) => taught.has(id)) && !exercise.uses.includes(ids[0]!)) out.push({ where, code: "UNTAUGHT", message: `${where} uses ${named(ids[0]!, tool)}, which is not taught yet; use only taught blocks, also in the options.` });
    }
    if (exercise.type === "MCQ") {
        const answer = exercise.answer.trim().toLocaleLowerCase();
        const options = [exercise.answer, ...exercise.distractors].map((x) => x.trim().toLocaleLowerCase());
        if (!answer || new Set(options).size !== options.length || exercise.distractors.some((x) => x.trim().toLocaleLowerCase() === answer) || exercise.distractors.length < 2 || exercise.distractors.length > 3) {
            out.push({ where, code: "ANSWER_MISMATCH", message: `${where} MCQ needs a non-empty answer, 2-3 unique distractors, no answer in distractors.` });
        }
    }
    if (exercise.type === "FILL_BLANK" && (exercise.question.match(/___/g) ?? []).length !== 1) {
        out.push({ where, code: "ANSWER_MISMATCH", message: `${where} FILL_BLANK question must contain exactly one blank written ___.` });
    }
    // Bài sắp xếp liệt kê khối kèm giá trị ("đợi 2 giây"): số đó là giá trị trong khối, không phải đáp số.
    if (exercise.type === "ORDER") {
        const items = exercise.answer.split(/\r?\n/u).map((x) => x.trim()).filter(Boolean);
        if (items.length < 2 || exercise.distractors.length > 0) {
            out.push({ where, code: "ANSWER_MISMATCH", message: `${where} ORDER needs at least two ordered lines in the answer and no distractors.` });
        }
        return;
    }
    const seenNumbers = new Set(numbers(`${exercise.question} ${context}`));
    // Đáp số tính từ 2 số trong đề ("Đợi 2 giây" lặp 3 lần → 6 giây) là đúng, không phải lệch số (dựng thử 18/12).
    // Chỉ khi đề hỏi kết quả ("tổng", "bao nhiêu", "giá trị mới"…): "đợi 2 giây rồi đi 3 bước, em đi ___ bước" mà đáp 5 vẫn bị bắt (review 18/12).
    const computes = /tổng|tất cả|bao nhiêu|sau khi|giá trị mới|còn lại|total|altogether|in all|how many|how much|after|new value/iu.test(exercise.question);
    const asked = computes ? numbers(exercise.question).map((x) => Number(x.replace(",", "."))) : [];
    for (const a of asked) for (const b of asked) for (const r of [a + b, a - b, a * b, b !== 0 ? a / b : NaN]) if (Number.isInteger(r)) seenNumbers.add(String(r));
    // Số viết trong đề/bài so không dấu trừ: đề "đặt Di chuyển … bước là -5" mà đáp "đi lùi 5 bước" là đúng (prod 22/12 bị chặn xuất bản vì câu này).
    // Số tính ra thì giữ dấu: x = 100 đổi -150 mà đáp 50 (đúng là -50) vẫn bị bắt (review 22/12).
    const writtenAbs = new Set(numbers(`${exercise.question} ${context}`).map((x) => x.replace(/^-/, "")));
    for (const n of numbers(exercise.answer)) if (!seenNumbers.has(n) && !writtenAbs.has(n.replace(/^-/, ""))) {
        out.push({ where, code: "ANSWER_MISMATCH", message: `${where} answer contains ${n}, which appears in neither its question nor the lesson theory or steps.` });
    }
}

export function checkPlan(plan: Plan, spec: CourseSpec): Problem[] {
    const tool = spec.tool;
    const allowed = new Set(toolIds(tool));
    const out: Problem[] = [];
    if (plan.stages.length !== spec.stages) out.push({ where: "plan", code: "COUNTS", message: `Plan has ${plan.stages.length} stages; exactly ${spec.stages} are required.` });
    const count = plan.stages.reduce((sum, stage) => sum + stage.lessons.length, 0);
    if (count < spec.lessons_min || count > spec.lessons_max) out.push({ where: "plan", code: "COUNTS", message: `Plan has ${count} lessons; required range is ${spec.lessons_min}..${spec.lessons_max}.` });
    const taught = new Set<string>();
    let number = 0;
    for (const [si, stage] of plan.stages.entries()) {
        if (!stage.lessons.length) out.push({ where: `stage ${si + 1}`, code: "COUNTS", message: `Stage ${si + 1} has no lessons.` });
        for (const lesson of stage.lessons) {
            number++;
            const where = `lesson ${number}`;
            const limit = spec.age_max <= 7 ? 1 : 2;
            if (lesson.new_concepts.length === 0) out.push({ where, code: "COUNTS", message: `${where} introduces no concept; expected 1-${limit}.` });
            if (lesson.new_concepts.length > limit) out.push({ where, code: "TOO_MANY_NEW", message: `${where} introduces ${lesson.new_concepts.length} concepts; the limit is ${limit} for this age range.` });
            for (const id of lesson.new_concepts) {
                if (!allowed.has(id)) out.push({ where, code: "UNKNOWN_CONCEPT", message: `${where} introduces unknown programming concept ${id}.` });
                else if (taught.has(id)) out.push({ where, code: "REINTRODUCED", message: `${where} introduces ${id} again; it was already introduced earlier.` });
                taught.add(id);
            }
        }
    }
    return out;
}

/** `concepts: false` khi dây chuyền gọi: khái niệm mới do dàn khoá đặt, sinh lại bài không sửa được (đã báo ở checkPlan). */
export function checkLesson(lesson: Lesson, taughtBefore: readonly (string | { id: string })[], spec: Pick<CourseSpec, "age_max"> & Partial<Pick<CourseSpec, "tool">>, { concepts = true } = {}): Problem[] {
    const tool = spec.tool ?? "SCRATCH3";
    const pack = TOOL_PACKS[tool];
    const allowed = new Set(toolIds(tool));
    const out: Problem[] = [];
    const before = new Set(taughtBefore.map(idOf));
    const current = lesson.new_concepts.map((concept) => concept.id);
    const taught = new Set([...before, ...current]);
    const where = `lesson ${lesson.number}`;
    const limit = spec.age_max <= 7 ? 1 : 2;
    if (concepts && (current.length === 0 || current.length > limit)) out.push({ where, code: "TOO_MANY_NEW", message: `${where} introduces ${current.length} concepts; expected 1-${limit}.` });
    for (const id of concepts ? current : []) {
        if (!allowed.has(id)) out.push({ where, code: "UNKNOWN_CONCEPT", message: `${where} introduces unknown programming concept ${id}.` });
        if (before.has(id)) out.push({ where, code: "REINTRODUCED", message: `${where} introduces ${id} again; it was already introduced earlier.` });
    }
    if (!lesson.theory.trim()) out.push({ where, code: "COUNTS", message: `${where} has empty theory.` });
    if (lesson.steps.length < 4 || lesson.steps.length > 8) out.push({ where, code: "COUNTS", message: `${where} has ${lesson.steps.length} steps; expected 4-8.` });
    const { min, max } = EXERCISES_PER_LESSON;
    if (lesson.exercises.length < min || lesson.exercises.length > max) out.push({ where, code: "COUNTS", message: `${where} has ${lesson.exercises.length} exercises; expected ${min}-${max}.` });
    const imageIds = new Set(lesson.images.map((image) => image.id));
    for (const [i, step] of lesson.steps.entries()) {
        const stepWhere = `${where}, step ${i + 1}`;
        const foundMentions = mentions(step.text, tool);
        if (foundMentions.length && step.image_id === null) out.push({ where: stepWhere, code: "IMAGE_MISSING", message: `${stepWhere} names a programming concept but has no ${pack.stepImageKind ?? "image"} image_id.` });
        for (const ids of foundMentions.filter((m) => !m.some((x) => taught.has(x)))) out.push({ where: stepWhere, code: "UNTAUGHT", message: `${stepWhere} uses ${named(ids[0]!, tool)}, which is not taught yet.` });
        if (step.image_id !== null && !imageIds.has(step.image_id)) out.push({ where: stepWhere, code: "IMAGE_REF", message: `${stepWhere} references missing image ${step.image_id}.` });
        else if (foundMentions.length && pack.stepImageKind && step.image_id !== null && lesson.images.find((image) => image.id === step.image_id)?.kind !== pack.stepImageKind) {
            out.push({ where: stepWhere, code: "IMAGE_TEXT", message: `${stepWhere} names an App component or block and must reference a ${pack.stepImageKind} image, not a blocks DSL image.` });
        }
    }
    for (const [i, image] of lesson.images.entries()) {
        if (!image.caption.trim()) out.push({ where: `${where}, image ${i + 1}`, code: "IMAGE_MISSING", message: `${where} image ${i + 1} has an empty caption.` });
        if (!pack.imageKinds.includes(image.kind)) out.push({ where: `${where}, image ${i + 1}`, code: "IMAGE_TEXT", message: `${where} image ${i + 1} has kind ${image.kind}; ${pack.displayName} only allows ${pack.imageKinds.join(", ")} images.` });
        if (image.kind === "screenshot" && !image.source.scenario.trim()) out.push({ where: `${where}, image ${i + 1}`, code: "IMAGE_MISSING", message: `${where} image ${i + 1} has an empty screenshot scenario.` });
        if (image.kind === "stage" && !image.source.description.trim()) out.push({ where: `${where}, image ${i + 1}`, code: "IMAGE_MISSING", message: `${where} image ${i + 1} has an empty stage description.` });
        if (image.kind !== "blocks" || !("dsl" in image.source)) continue;
        if (image.source.dsl.scripts.flat().length === 0) out.push({ where: `${where}, image ${i + 1}`, code: "IMAGE_MISSING", message: `${where} image ${i + 1} has no blocks.` });
        for (const [si, script] of image.source.dsl.scripts.entries()) for (const [bi, block] of script.flatMap(dslBlocks).entries()) {
            const blockWhere = `${where}, image ${i + 1}, script ${si + 1}, block ${bi + 1}`;
            if (!allowed.has(block.opcode)) out.push({ where: blockWhere, code: "IMAGE_TEXT", message: `${blockWhere} has unknown ${pack.displayName} opcode ${block.opcode}.` });
            else if (!taught.has(block.opcode)) out.push({ where: blockWhere, code: "UNTAUGHT", message: `${blockWhere} uses ${named(block.opcode, tool)}, which is not taught yet.` });
            for (const [key, value] of Object.entries(block.inputs ?? {})) if (typeof value === "string" && !SHORT_VALUE.test(value)) {
                out.push({ where: blockWhere, code: "IMAGE_TEXT", message: `${blockWhere} input ${key} is too long; a block input holds a number or at most 30 characters on one line.` });
            }
        }
    }
    const prior = new Set(before);
    const referenced = [
        ...opcodes(lesson.theory, tool),
        ...lesson.steps.flatMap((step) => opcodes(step.text, tool)),
        ...imageOpcodes(lesson),
        ...lesson.exercises.flatMap((exercise) => [...exercise.uses, ...[exercise.question, exercise.answer, ...exercise.distractors].flatMap((text) => opcodes(text, tool))]),
        ...(lesson.rubric ? rubricIds(lesson.rubric) : []),
    ];
    if (lesson.number > 1 && !referenced.some((id) => prior.has(id))) out.push({ where, code: "NO_REUSE", message: `${where} does not reuse any concept from an earlier lesson in its steps, exercises, or rubric.` });
    const context = `${lesson.theory} ${lesson.steps.map((step) => step.text).join(" ")}`;
    lesson.exercises.forEach((exercise, i) => exerciseProblems(exercise, `${where}, exercise ${i + 1}`, taught, out, context, tool));
    if (lesson.sample_project !== null && lesson.rubric === null) out.push({ where: `${where}, rubric`, code: "RUBRIC", message: `${where} has a sample project but no rubric.` });
    if (lesson.rubric) {
        const rubric = lesson.rubric;
        const value = rubric as Record<string, unknown>;
        const ids = rubricIds(rubric);
        const requiredOpcodes = Array.isArray(value.requiredOpcodes) ? value.requiredOpcodes.filter((id): id is string => typeof id === "string") : [];
        const requiredEvents = Array.isArray(value.requiredEvents) ? value.requiredEvents.filter((id): id is string => typeof id === "string") : [];
        const wrongEvents = requiredEvents.some((id) => !pack.eventIds.includes(id));
        const wrongBlocks = requiredOpcodes.some((id) => !pack.blockIds.includes(id) && !(pack.rubricKind === "jr" && pack.eventIds.includes(id)));
        const task = [lesson.theory, ...lesson.steps.map((step) => step.text), lesson.sample_project?.description ?? ""].join("\n");
        // Lý do cụ thể gửi lại model để nó sửa được (câu chung chung thì 18/18 bài Scratch 3 sửa mãi không qua, 18/12).
        const reasons: string[] = [];
        if (pack.rubricKind !== "app" && (wrongEvents || wrongBlocks || ids.some((id) => !allowed.has(id)))) reasons.push(`requiredEvents takes ${pack.displayName} hat blocks only and requiredOpcodes takes non-hat blocks only`);
        // checkJrRubric bỏ qua requiredEvents → khối bắt đầu để ở đó sẽ không được chấm (review 18/12).
        if (pack.rubricKind === "jr" && requiredEvents.length) reasons.push("a ScratchJr rubric lists every required block, start blocks included, in requiredOpcodes; requiredEvents must be []");
        const untaught = ids.filter((id) => allowed.has(id) && !taught.has(id));
        if (untaught.length) reasons.push(`${untaught.join(", ")} not taught by this lesson or earlier`);
        // requiredSprites chỉ khi đề dặn đặt tên nhân vật (file giao việc BE 18/12); checker báo khi đề không dặn.
        try { pack.rubricChecker(rubric, task, spec.age_max); } catch (error) { reasons.push((error as Error).message); }
        if (reasons.length) out.push({ where: `${where}, rubric`, code: "RUBRIC", message: `${where} rubric: ${reasons.join("; ")}.` });
    }
    return out;
}

export function checkTest(test: Test, taught: readonly (string | { id: string })[], at = "test", limits?: { min: number; max: number }, tool: CourseTool = "SCRATCH3"): Problem[] {
    const out: Problem[] = [];
    if (!test.questions.length) out.push({ where: at, code: "COUNTS", message: `${at} has no questions.` });
    if (limits && (test.questions.length < limits.min || test.questions.length > limits.max)) out.push({ where: at, code: "COUNTS", message: `${at} has ${test.questions.length} questions; expected ${limits.min}-${limits.max}.` });
    const known = new Set(taught.map(idOf));
    test.questions.forEach((question, i) => exerciseProblems(question, `${at}, question ${i + 1}`, known, out, "", tool));
    return out;
}

export function checkCourse(course: Course, spec?: CourseSpec): Problem[] {
    const out: Problem[] = [];
    const tool = spec?.tool ?? course.tool;
    if (spec && course.stages.length !== spec.stages) out.push({ where: "course", code: "COUNTS", message: `Course has ${course.stages.length} stages; exactly ${spec.stages} are required.` });
    const lessonCount = course.stages.reduce((sum, stage) => sum + stage.lessons.length, 0);
    if (spec && (lessonCount < spec.lessons_min || lessonCount > spec.lessons_max)) out.push({ where: "course", code: "COUNTS", message: `Course has ${lessonCount} lessons; required range is ${spec.lessons_min}..${spec.lessons_max}.` });
    let taught: string[] = [];
    let number = 0;
    for (const [si, stage] of course.stages.entries()) {
        if (!stage.lessons.length) out.push({ where: `stage ${si + 1}`, code: "COUNTS", message: `Stage ${si + 1} has no lessons.` });
        for (const lesson of stage.lessons) {
            number++;
            if (lesson.number !== number) out.push({ where: `lesson ${number}`, code: "COUNTS", message: `Lesson number is ${lesson.number}; expected ${number}.` });
            out.push(...checkLesson(lesson, taught, spec ?? { age_max: course.age_max, tool }));
            taught = [...taught, ...lesson.new_concepts.map((concept) => concept.id)];
        }
        out.push(...checkTest(stage.stage_test, taught, `stage ${si + 1} test`, STAGE_TEST_QUESTIONS, tool));
    }
    out.push(...checkTest(course.certificate_exam, taught, "certificate exam", CERT_QUESTIONS, tool));
    return out;
}

export function collectNeedsReview(value: unknown): string[] {
    const found: string[] = [];
    const visit = (item: unknown) => {
        if (typeof item === "string") found.push(...(item.normalize("NFC").match(REVIEW) ?? []));
        else if (Array.isArray(item)) item.forEach(visit);
        else if (item && typeof item === "object") for (const [key, v] of Object.entries(item)) {
            // Ghi chú model để trong needs_review mà không viết dạng thẻ vẫn chặn xuất bản.
            if (key === "needs_review" && Array.isArray(v)) found.push(...v.filter((x): x is string => typeof x === "string" && !!x.trim()).map((x) => x.normalize("NFC").trim()));
            else visit(v);
        }
    };
    visit(value);
    return unique(found);
}

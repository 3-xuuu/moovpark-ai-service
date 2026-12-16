import { BLOCK_NAMES, blockMentions, opcodesInText, STAGE_BLOCKS, STAGE_EVENTS } from "../evaluation/block-projects.js";
import type { Course, CourseSpec, DslBlock, Exercise, Lesson, Test } from "./schema.js";

export type ProblemCode = "UNTAUGHT" | "TOO_MANY_NEW" | "NO_REUSE" | "UNKNOWN_CONCEPT" | "REINTRODUCED" | "IMAGE_MISSING" | "IMAGE_REF" | "IMAGE_TEXT" | "ANSWER_MISMATCH" | "RUBRIC" | "COUNTS";
export type Problem = { where: string; code: ProblemCode; message: string };
export type Plan = { title: string; stages: { title: string; lessons: { title: string; new_concepts: string[] }[] }[] };
const ALLOWED = new Set([...STAGE_EVENTS, ...STAGE_BLOCKS]);
// Giá trị trong ô của ảnh khối: số hoặc chữ ngắn một dòng ("Xin chào", "space"); câu dài là chữ đóng vào ảnh.
const SHORT_VALUE = /^[^\n<>]{1,30}$/u;
// Thẻ cần kiểm tra: không phân biệt hoa thường, lý do tuỳ chọn ("[CẦN KIỂM TRA]" như file giao việc viết).
const REVIEW = /\[\s*(?:cần kiểm tra|needs review)\b[^\]]*\]/giu;
const named = (id: string) => (BLOCK_NAMES[id] ? `${id} ("${BLOCK_NAMES[id]!.vi}" / "${BLOCK_NAMES[id]!.en}")` : id);
/** Mọi khối trong ảnh, kể cả khối lồng trong ô và chuỗi khối bên trong khối chữ C. */
const dslBlocks = (block: DslBlock): DslBlock[] => [block, ...Object.values(block.inputs ?? {}).flatMap((v) => (Array.isArray(v) ? v.flatMap(dslBlocks) : typeof v === "object" ? dslBlocks(v) : []))];
const imageOpcodes = (lesson: Lesson) => lesson.images.flatMap((image) => (image.kind === "blocks" ? image.source.dsl.scripts.flat().flatMap(dslBlocks).map((b) => b.opcode) : []));
const numbers = (s: string) => s.match(/(?<![\p{L}\p{N}])-?\d+(?:[.,]\d+)?(?![\p{L}\p{N}])/gu) ?? [];
const idOf = (value: string | { id: string }) => typeof value === "string" ? value : value.id;
const unique = <T>(values: T[]) => [...new Set(values)];

function exerciseProblems(exercise: Exercise, where: string, taught: ReadonlySet<string>, out: Problem[], context = "") {
    for (const id of unique(exercise.uses)) {
        if (!ALLOWED.has(id)) out.push({ where, code: "UNKNOWN_CONCEPT", message: `${where} uses unknown Scratch 3 concept ${id}.` });
        else if (!taught.has(id)) out.push({ where, code: "UNTAUGHT", message: `${where} uses ${named(id)}, which is not taught yet; use only taught blocks, also in the options.` });
    }
    // Từng lựa chọn riêng: lựa chọn chỉ ghi tên khối ("nói", "ẩn") cũng là hỏi tới khối đó. Lần nhắc có nhiều khả năng thì một khả năng đã dạy là đủ.
    for (const ids of [exercise.question, exercise.answer, ...exercise.distractors].flatMap(blockMentions)) {
        if (!ids.some((id) => taught.has(id)) && !exercise.uses.includes(ids[0]!)) out.push({ where, code: "UNTAUGHT", message: `${where} uses ${named(ids[0]!)}, which is not taught yet; use only taught blocks, also in the options.` });
    }
    if (exercise.type === "MCQ") {
        const answer = exercise.answer.trim().toLocaleLowerCase();
        const options = [exercise.answer, ...exercise.distractors].map((x) => x.trim().toLocaleLowerCase());
        if (!answer || new Set(options).size !== options.length || exercise.distractors.some((x) => x.trim().toLocaleLowerCase() === answer) || exercise.distractors.length < 2) {
            out.push({ where, code: "ANSWER_MISMATCH", message: `${where} MCQ needs a non-empty answer, unique options, no answer in distractors, and at least two distractors.` });
        }
    }
    // Bài sắp xếp liệt kê khối kèm giá trị ("đợi 2 giây"): số đó là giá trị trong khối, không phải đáp số.
    if (exercise.type === "ORDER") return;
    const seenNumbers = new Set(numbers(`${exercise.question} ${context}`));
    for (const n of numbers(exercise.answer)) if (!seenNumbers.has(n)) {
        out.push({ where, code: "ANSWER_MISMATCH", message: `${where} answer contains ${n}, which appears in neither its question nor the lesson theory or steps.` });
    }
}

export function checkPlan(plan: Plan, spec: CourseSpec): Problem[] {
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
            if (lesson.new_concepts.length > limit) out.push({ where, code: "TOO_MANY_NEW", message: `${where} introduces ${lesson.new_concepts.length} concepts; the limit is ${limit} for this age range.` });
            for (const id of lesson.new_concepts) {
                if (!ALLOWED.has(id)) out.push({ where, code: "UNKNOWN_CONCEPT", message: `${where} introduces unknown Scratch 3 concept ${id}.` });
                else if (taught.has(id)) out.push({ where, code: "REINTRODUCED", message: `${where} introduces ${id} again; it was already introduced earlier.` });
                taught.add(id);
            }
        }
    }
    return out;
}

/** `concepts: false` khi dây chuyền gọi: khái niệm mới do dàn khoá đặt, sinh lại bài không sửa được (đã báo ở checkPlan). */
export function checkLesson(lesson: Lesson, taughtBefore: readonly (string | { id: string })[], spec: Pick<CourseSpec, "age_max">, { concepts = true } = {}): Problem[] {
    const out: Problem[] = [];
    const before = new Set(taughtBefore.map(idOf));
    const current = lesson.new_concepts.map((concept) => concept.id);
    const taught = new Set([...before, ...current]);
    const where = `lesson ${lesson.number}`;
    const limit = spec.age_max <= 7 ? 1 : 2;
    if (concepts && current.length > limit) out.push({ where, code: "TOO_MANY_NEW", message: `${where} introduces ${current.length} concepts; the limit is ${limit} for this age range.` });
    for (const id of concepts ? current : []) {
        if (!ALLOWED.has(id)) out.push({ where, code: "UNKNOWN_CONCEPT", message: `${where} introduces unknown Scratch 3 concept ${id}.` });
        if (before.has(id)) out.push({ where, code: "REINTRODUCED", message: `${where} introduces ${id} again; it was already introduced earlier.` });
    }
    const imageIds = new Set(lesson.images.map((image) => image.id));
    for (const [i, step] of lesson.steps.entries()) {
        const stepWhere = `${where}, step ${i + 1}`;
        const mentions = blockMentions(step.text);
        if (mentions.length && step.image_id === null) out.push({ where: stepWhere, code: "IMAGE_MISSING", message: `${stepWhere} names a Scratch block but has no image_id.` });
        for (const ids of mentions.filter((m) => !m.some((x) => taught.has(x)))) out.push({ where: stepWhere, code: "UNTAUGHT", message: `${stepWhere} uses ${named(ids[0]!)}, which is not taught yet.` });
        if (step.image_id !== null && !imageIds.has(step.image_id)) out.push({ where: stepWhere, code: "IMAGE_REF", message: `${stepWhere} references missing image ${step.image_id}.` });
    }
    for (const [i, image] of lesson.images.entries()) {
        if (image.kind !== "blocks" || !("dsl" in image.source)) continue;
        for (const [si, script] of image.source.dsl.scripts.entries()) for (const [bi, block] of script.flatMap(dslBlocks).entries()) {
            const blockWhere = `${where}, image ${i + 1}, script ${si + 1}, block ${bi + 1}`;
            if (!ALLOWED.has(block.opcode)) out.push({ where: blockWhere, code: "IMAGE_TEXT", message: `${blockWhere} has unknown Scratch 3 opcode ${block.opcode}.` });
            else if (!taught.has(block.opcode)) out.push({ where: blockWhere, code: "UNTAUGHT", message: `${blockWhere} uses ${named(block.opcode)}, which is not taught yet.` });
            for (const [key, value] of Object.entries(block.inputs ?? {})) if (typeof value === "string" && !SHORT_VALUE.test(value)) {
                out.push({ where: blockWhere, code: "IMAGE_TEXT", message: `${blockWhere} input ${key} is too long; a block input holds a number or at most 30 characters on one line.` });
            }
        }
    }
    const prior = new Set(before);
    const referenced = [
        ...lesson.steps.flatMap((step) => opcodesInText(step.text)),
        ...imageOpcodes(lesson),
        ...lesson.exercises.flatMap((exercise) => [...exercise.uses, ...[exercise.question, exercise.answer, ...exercise.distractors].flatMap(opcodesInText)]),
        ...(lesson.rubric ? [...lesson.rubric.requiredEvents, ...lesson.rubric.requiredOpcodes] : []),
    ];
    if (lesson.number > 1 && !referenced.some((id) => prior.has(id))) out.push({ where, code: "NO_REUSE", message: `${where} does not reuse any concept from an earlier lesson in its steps, exercises, or rubric.` });
    const context = `${lesson.theory} ${lesson.steps.map((step) => step.text).join(" ")}`;
    lesson.exercises.forEach((exercise, i) => exerciseProblems(exercise, `${where}, exercise ${i + 1}`, taught, out, context));
    if (lesson.rubric) {
        const rubric = lesson.rubric;
        const ids = [...rubric.requiredEvents, ...rubric.requiredOpcodes];
        if (ids.some((id) => !ALLOWED.has(id)) || ids.some((id) => !taught.has(id)) || (lesson.sample_project !== null && rubric.requiredSprites.length === 0)) {
            out.push({ where: `${where}, rubric`, code: "RUBRIC", message: `${where} rubric must use Scratch 3 ids taught by this lesson or earlier, and a sample project needs at least one required sprite.` });
        }
    }
    return out;
}

export function checkTest(test: Test, taught: readonly (string | { id: string })[], at = "test"): Problem[] {
    const out: Problem[] = [];
    if (!test.questions.length) out.push({ where: at, code: "COUNTS", message: `${at} has no questions.` });
    const known = new Set(taught.map(idOf));
    test.questions.forEach((question, i) => exerciseProblems(question, `${at}, question ${i + 1}`, known, out));
    return out;
}

export function checkCourse(course: Course, spec?: CourseSpec): Problem[] {
    const out: Problem[] = [];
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
            out.push(...checkLesson(lesson, taught, spec ?? { age_max: course.age_max }));
            taught = [...taught, ...lesson.new_concepts.map((concept) => concept.id)];
        }
        out.push(...checkTest(stage.stage_test, taught, `stage ${si + 1} test`));
    }
    out.push(...checkTest(course.certificate_exam, taught, "certificate exam"));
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

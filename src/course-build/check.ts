import { conceptLimit, type Course, type CourseSpec, type DslBlock, type Exercise, type Final, type Lesson, type Practice, type Rubric, type Test } from "./schema.js";
import { TOOL_PACKS, toolIds, type CourseTool } from "./tools.js";

export type ProblemCode = "UNTAUGHT" | "UNTAUGHT_OPTION_WARNING" | "UNTAUGHT_EXAM" | "WRONG_STAGE" | "DESCRIPTION_MISMATCH" | "PRACTICAL_UNTAUGHT" | "INVALID_TEACHES_AT" | "TOO_MANY_NEW" | "NO_REUSE" | "UNKNOWN_CONCEPT" | "REINTRODUCED" | "IMAGE_MISSING" | "IMAGE_REF" | "IMAGE_TEXT" | "ANSWER_MISMATCH" | "RUBRIC" | "COUNTS" | "PROMISE" | "FIX_LIST";
/** `weight`: chọn bản tốt nhất giữa các lượt tính lỗi này bằng bấy nhiêu lỗi (mặc định 1). */
export type Problem = { where: string; code: ProblemCode; message: string; weight?: number };
export type PlanLesson = { title: string; new_concepts: string[]; review?: string[]; project?: string; difficulty?: number; kind?: "standard" | "debug"; source_blocks?: [number, number] | null };
/** Dàn bài (bước 1): mô tả khoá + lời hứa ↔ bài chứng minh (luật 5), cách sửa từng mục "LỖI PHẢI SỬA", bảng bài (ôn lại, dự án, độ khó). */
export type Plan = { title: string; description?: string; promises?: { text: string; lessons: number[] }[]; fixes?: { item: number; how: string; lessons: number[] }[]; stages: { title: string; lessons: PlanLesson[] }[] };
// Giá trị trong ô của ảnh khối: số hoặc chữ ngắn một dòng ("Xin chào", "space"); câu dài là chữ đóng vào ảnh.
const SHORT_VALUE = /^[^\n<>]{0,30}$/u; // "" = ô để trống (khung điều kiện chưa gắn khối)
// Thẻ cần kiểm tra: không phân biệt hoa thường, lý do tuỳ chọn ("[CẦN KIỂM TRA]" như file giao việc viết).
/** Số bài tập mỗi bài học, số câu đề chặng / đề chứng chỉ (to-draft cắt theo đây để khoá không vượt 500 bài tập của moov-app). */
export const EXERCISES_PER_LESSON = { min: 3, max: 5 };
export const STAGE_TEST_QUESTIONS = { min: 6, max: 10 };
export const CERT_QUESTIONS = { min: 12, max: 16 };
export const REVIEW = /\[\s*(?:cần kiểm tra|needs review)\b[^\]]*\]/giu;
// Thi thử, thi chứng chỉ, dự án tốt nghiệp do lượt cuối viết; dàn bài ScratchJr dựng thử 23/12 vẫn đặt bài 20 "Dự án tốt nghiệp".
const EXAM_TITLE = /tốt nghiệp|thi thử|chứng chỉ|graduation|capstone|mock exam|certificate/iu;
const VARIABLE_BLOCKS = ["data_setvariableto", "data_changevariableby", "data_showvariable", "data_hidevariable"];
const named = (id: string, tool: CourseTool) => (toolIds(tool).includes(id) ? `${id} ("${TOOL_PACKS[tool].label(id, "vi")}" / "${TOOL_PACKS[tool].label(id, "en")}")` : id);
// Bộ soát coi mỗi nhóm là "một trong các khối" (một khả năng đã dạy là đủ) nên bật anyOf.
const mentions = (text: string, tool: CourseTool, shortNames = true) => TOOL_PACKS[tool].mentions(text, { shortNames, anyOf: true });
const opcodes = (text: string, tool: CourseTool) => [...new Set(mentions(text, tool).flat())];
const rubricIds = (rubric: Rubric): string[] => {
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
    // Đáp án không phải tên khối thì các lựa chọn là chữ thường: "Nhỏ hơn" cạnh đáp án "Sáng hơn" không phải khối "… < …" (dựng thử 23/12); tên trong ngoặc vẫn tính.
    const blockOptions = mentions(exercise.answer, tool).length > 0;
    const options = exercise.distractors.filter((text) => blockOptions || /["“”'‘’_]/u.test(text));
    // Đáp án bài điền là mảnh chữ trong câu: xét câu đã điền; câu đã điền không nhắc khối nào thì xét đáp án riêng, chỉ khi là trọn tên khối ("Ẩn").
    // "Màu" của "Thay đổi hiệu ứng ___" là đầu nhãn "Màu … đang chạm màu …?", không tính (dựng thử 23/12).
    const fill = exercise.type === "FILL_BLANK" && exercise.question.includes("___");
    const found = [...(fill ? [exercise.question.replace("___", () => exercise.answer)] : [exercise.question, exercise.answer]), ...options].flatMap((text) => mentions(text, tool));
    for (const ids of fill && !found.length ? mentions(exercise.answer, tool, false) : found) {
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
    // Câu "chọn khối nào" mà đáp án là khối kèm giá trị ("Đi tới điểm x: -200 y: -150"): số là giá trị trong khối như bài sắp xếp, không phải đáp số (dựng thử 23/12).
    // Đặt trong ngoặc để nhãn có ô ở mép ("Thay đổi y một lượng …") khớp được cả đáp án.
    if (exercise.type === "MCQ" && !computes && mentions(`"${exercise.answer.replace(/["“”]/gu, "")}"`, tool).length) return;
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
    const limit = conceptLimit(spec);
    let number = 0;
    for (const [si, stage] of plan.stages.entries()) {
        if (!stage.lessons.length) out.push({ where: `stage ${si + 1}`, code: "COUNTS", message: `Stage ${si + 1} has no lessons.` });
        if (spec.lessons_per_stage && stage.lessons.length !== spec.lessons_per_stage) out.push({ where: `stage ${si + 1}`, code: "COUNTS", message: `Stage ${si + 1} has ${stage.lessons.length} lessons; every stage needs exactly ${spec.lessons_per_stage}.` });
        for (const lesson of stage.lessons) {
            number++;
            const where = `lesson ${number}`;
            // Ôn lại (luật 3: mỗi bài dùng lại ít nhất 1 khái niệm cũ) chỉ được là khái niệm bài trước đã dạy.
            const review = lesson.review ?? [];
            for (const id of review) if (!taught.has(id)) out.push({ where, code: "UNTAUGHT", message: `${where} lists ${id} under review, but no earlier lesson introduces it.` });
            if (number > 1 && !review.length) out.push({ where, code: "NO_REUSE", message: `${where} reviews no earlier concept; list at least one in review.` });
            if (EXAM_TITLE.test(lesson.title)) out.push({ where, code: "COUNTS", message: `${where} "${lesson.title}" is an exam or graduation lesson; mock exams, the certificate exam and the graduation project are written by later calls, so make it a normal lesson that teaches its new concepts.` });
            if (!Number.isInteger(lesson.difficulty) || lesson.difficulty! < 1 || lesson.difficulty! > 5) out.push({ where, code: "COUNTS", message: `${where} difficulty must be an integer 1-5.` });
            if (lesson.new_concepts.length === 0) out.push({ where, code: "COUNTS", message: `${where} introduces no concept; expected 1-${limit}.` });
            if (lesson.new_concepts.length > limit) out.push({ where, code: "TOO_MANY_NEW", message: `${where} introduces ${lesson.new_concepts.length} concepts; the limit is ${limit} for this age range.` });
            for (const id of lesson.new_concepts) {
                if (!allowed.has(id)) out.push({ where, code: "UNKNOWN_CONCEPT", message: `${where} introduces unknown programming concept ${id}.` });
                else if (taught.has(id)) out.push({ where, code: "REINTRODUCED", message: `${where} introduces ${id} again; it was already introduced earlier.` });
                taught.add(id);
            }
            // Tên bài kể nhiều khối ("Ẩn và Hiện" mà bài chỉ dạy Ẩn) thì bài viết ra buộc phải dùng khối chưa dạy (ScratchJr dựng thử 23/12).
            // Chỉ xét tên có nhiều vế: tên một vế như "Phát âm thanh" là chủ đề chung, trùng đầu nhãn "Phát âm thanh … đến hết" (Scratch 3 dựng thử 23/12).
            // Tách theo dấu trước; mỗi vế xét trọn trước rồi mới tách "và": tên khối có chữ "và" ("Trò chuyện: Hỏi và đợi") không bị tách đôi.
            const pieces = lesson.title.split(/\s*[,:&+/]\s*/u).map((piece) => ({ piece, sides: piece.split(/\s+(?:và|and)\s+/u) }));
            const listed = pieces.flatMap((p) => p.sides).length > 1 ? pieces.flatMap(({ piece, sides }) => {
                const whole = mentions(piece, tool);
                return whole.length || sides.length < 2 ? whole : sides.flatMap((side) => mentions(side, tool));
            }) : [];
            for (const ids of listed) if (!ids.some((id) => taught.has(id))) {
                out.push({ where, code: "UNTAUGHT", message: `${where} title "${lesson.title}" names ${named(ids[0]!, tool)}, which neither this lesson nor an earlier one introduces; add it to this lesson's new_concepts (move a concept to another lesson if over the limit) or rename the lesson.` });
            }
        }
    }
    const valid = (lessons: number[]) => lessons.every((n) => Number.isInteger(n) && n >= 1 && n <= count);
    if (!plan.description?.trim()) out.push({ where: "plan", code: "PROMISE", message: "The plan needs a course description." });
    const promises = plan.promises ?? [];
    if (!promises.length) out.push({ where: "plan", code: "PROMISE", message: "List each promise the description makes in promises, with the lessons that prove it." });
    promises.forEach((p, i) => {
        if (!p.text.trim() || !p.lessons.length || !valid(p.lessons)) out.push({ where: "plan", code: "PROMISE", message: `promises[${i}] needs its text and the numbers (1-${count}) of the lessons that prove it.` });
    });
    (spec.fix_list ?? []).forEach((item, i) => {
        const fix = (plan.fixes ?? []).find((f) => f.item === i + 1);
        if (!fix?.how.trim()) out.push({ where: "plan", code: "FIX_LIST", message: `Fix item ${i + 1} ("${item.slice(0, 80)}") needs an entry in fixes: how it is fixed and in which lessons.` });
        else if (!valid(fix.lessons)) out.push({ where: "plan", code: "FIX_LIST", message: `fixes for item ${i + 1} lists lessons outside 1-${count}.` });
    });
    const debug = plan.stages.flatMap((stage) => stage.lessons).filter((lesson) => lesson.kind === "debug").length;
    if (spec.min_debug_lessons && debug < spec.min_debug_lessons) out.push({ where: "plan", code: "COUNTS", message: `Plan has ${debug} find-and-fix-the-bug lessons (kind "debug"); at least ${spec.min_debug_lessons} are required.` });
    return out;
}

/** `concepts: false` khi dây chuyền gọi: khái niệm mới do dàn khoá đặt, sinh lại bài không sửa được (đã báo ở checkPlan). */
type CheckSpec = Pick<CourseSpec, "age_max"> & Partial<Pick<CourseSpec, "tool" | "max_new_concepts" | "parent_read_aloud">>;
export function checkLesson(lesson: Lesson, taughtBefore: readonly (string | { id: string })[], spec: CheckSpec, { concepts = true } = {}): Problem[] {
    const tool = spec.tool ?? "SCRATCH3";
    const pack = TOOL_PACKS[tool];
    const allowed = new Set(toolIds(tool));
    const out: Problem[] = [];
    const before = new Set(taughtBefore.map(idOf));
    const current = lesson.new_concepts.map((concept) => concept.id);
    const taught = new Set([...before, ...current]);
    const where = `lesson ${lesson.number}`;
    const limit = conceptLimit(spec);
    if (concepts && (current.length === 0 || current.length > limit)) out.push({ where, code: "TOO_MANY_NEW", message: `${where} introduces ${current.length} concepts; expected 1-${limit}.` });
    for (const id of concepts ? current : []) {
        if (!allowed.has(id)) out.push({ where, code: "UNKNOWN_CONCEPT", message: `${where} introduces unknown programming concept ${id}.` });
        if (before.has(id)) out.push({ where, code: "REINTRODUCED", message: `${where} introduces ${id} again; it was already introduced earlier.` });
    }
    if (!lesson.theory.trim()) out.push({ where, code: "COUNTS", message: `${where} has empty theory.` });
    // Khung 10 mục (T3); khoá dựng trước T3 không có `goals` thì không đòi.
    if (lesson.goals !== undefined) {
        if (!lesson.story?.trim()) out.push({ where, code: "COUNTS", message: `${where} has no story (what the learner will make).` });
        const goals = lesson.goals.filter((g) => g.trim()).length;
        if (goals < 2 || goals > 3) out.push({ where, code: "COUNTS", message: `${where} has ${goals} goals; expected 2-3 measurable goals.` });
        if (!lesson.parent_note?.trim()) out.push({ where, code: "COUNTS", message: `${where} has no parent_note for parents and teachers.` });
        if (spec.parent_read_aloud && !lesson.read_aloud?.trim()) out.push({ where, code: "COUNTS", message: `${where} needs read_aloud: a short paragraph a parent reads aloud to the child.` });
        lesson.exercises.forEach((e, i) => { if (!e.explanation?.trim()) out.push({ where: `${where}, exercise ${i + 1}`, code: "COUNTS", message: `${where}, exercise ${i + 1} has no explanation.` }); });
    }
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
            // Ô tròn lấy giá trị biến ("Điểm") không phải khái niệm riêng: vẽ được khi đã dạy khối biến.
            if (tool === "SCRATCH3" && block.opcode === "data_variable") {
                if (!VARIABLE_BLOCKS.some((id) => taught.has(id))) out.push({ where: blockWhere, code: "UNTAUGHT", message: `${blockWhere} uses a variable reporter (data_variable) before any variable block is taught.` });
            } else if (!allowed.has(block.opcode)) out.push({ where: blockWhere, code: "IMAGE_TEXT", message: `${blockWhere} has unknown ${pack.displayName} opcode ${block.opcode}.` });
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
    const context = lessonText(lesson);
    lesson.exercises.forEach((exercise, i) => exerciseProblems(exercise, `${where}, exercise ${i + 1}`, taught, out, context, tool));
    if (lesson.sample_project !== null && lesson.rubric === null) out.push({ where: `${where}, rubric`, code: "RUBRIC", message: `${where} has a sample project but no rubric.` });
    if (lesson.rubric) {
        const task = [lesson.theory, ...lesson.steps.map((step) => step.text), lesson.sample_project?.description ?? ""].join("\n");
        out.push(...rubricProblems(lesson.rubric, task, taught, spec, where));
    }
    return out;
}

/** Rubric máy chấm (bài học, Thực hành chặng, đề thực hành chứng chỉ, dự án tốt nghiệp): đúng loại khối, đã dạy, đúng luật chấm của công cụ. */
function rubricProblems(rubric: Rubric, task: string, taught: ReadonlySet<string>, spec: CheckSpec, label: string): Problem[] {
    const tool = spec.tool ?? "SCRATCH3";
    const pack = TOOL_PACKS[tool];
    const allowed = new Set(toolIds(tool));
    const value = rubric as Record<string, unknown>;
    const ids = rubricIds(rubric);
    const requiredOpcodes = Array.isArray(value.requiredOpcodes) ? value.requiredOpcodes.filter((id): id is string => typeof id === "string") : [];
    const requiredEvents = Array.isArray(value.requiredEvents) ? value.requiredEvents.filter((id): id is string => typeof id === "string") : [];
    const wrongEvents = requiredEvents.some((id) => !pack.eventIds.includes(id));
    const wrongBlocks = requiredOpcodes.some((id) => !pack.blockIds.includes(id) && !(pack.rubricKind === "jr" && pack.eventIds.includes(id)));
    // Lý do cụ thể gửi lại model để nó sửa được (câu chung chung thì 18/18 bài Scratch 3 sửa mãi không qua, 18/12).
    const reasons: string[] = [];
    if (pack.rubricKind !== "app" && (wrongEvents || wrongBlocks || ids.some((id) => !allowed.has(id)))) reasons.push(`requiredEvents takes ${pack.displayName} hat blocks only and requiredOpcodes takes non-hat blocks only`);
    // checkJrRubric bỏ qua requiredEvents → khối bắt đầu để ở đó sẽ không được chấm (review 18/12).
    if (pack.rubricKind === "jr" && requiredEvents.length) reasons.push("a ScratchJr rubric lists every required block, start blocks included, in requiredOpcodes; requiredEvents must be []");
    const untaught = ids.filter((id) => allowed.has(id) && !taught.has(id));
    if (untaught.length) reasons.push(`${untaught.join(", ")} not taught by this lesson or earlier`);
    // requiredSprites chỉ khi đề dặn đặt tên nhân vật (file giao việc BE 18/12); checker báo khi đề không dặn.
    try { pack.rubricChecker(rubric, task, spec.age_max); } catch (error) { reasons.push((error as Error).message); }
    return reasons.length ? [{ where: `${label}, rubric`, code: "RUBRIC", message: `${label} rubric: ${reasons.join("; ")}.` }] : [];
}

/** Chữ bài dạy (lý thuyết + các bước): số trong đáp án phải có ở đề hoặc ở đây. */
export const lessonText = (lesson: Pick<Lesson, "theory" | "steps">) => `${lesson.theory} ${lesson.steps.map((step) => step.text).join(" ")}`;

/** `taughtIn` (bài → khái niệm mới, các bài tới hết chặng): đề chặng T3, mỗi câu ghi "Dạy ở bài", độ khó và lời giải. `texts`: chữ bài dạy theo số bài; câu đề chặng so số trong đáp án với bài ghi ở `taught_in` ("Thay đổi x một lượng 10" mà bài dạy dùng 10 là đúng). */
export function checkTest(test: Test, taught: readonly (string | { id: string })[], at = "test", limits?: { min: number; max: number }, tool: CourseTool = "SCRATCH3", taughtIn?: ReadonlyMap<number, string[]>, texts?: ReadonlyMap<number, string>): Problem[] {
    const out: Problem[] = [];
    if (!test.questions.length) out.push({ where: at, code: "COUNTS", message: `${at} has no questions.` });
    if (limits && (test.questions.length < limits.min || test.questions.length > limits.max)) out.push({ where: at, code: "COUNTS", message: limits.min === limits.max ? `${at} has ${test.questions.length} questions; exactly ${limits.min} are required.` : `${at} has ${test.questions.length} questions; expected ${limits.min}-${limits.max}.` });
    const known = new Set(taught.map(idOf));
    test.questions.forEach((question, i) => exerciseProblems(question, `${at}, question ${i + 1}`, known, out, question.taught_in === undefined ? "" : texts?.get(question.taught_in) ?? "", tool));
    if (taughtIn) test.questions.forEach((q, i) => {
        const where = `${at}, question ${i + 1}`;
        const lesson = q.taught_in === undefined ? undefined : taughtIn.get(q.taught_in);
        const range = `${Math.min(...taughtIn.keys())}-${Math.max(...taughtIn.keys())}`;
        if (!lesson) out.push({ where, code: "INVALID_TEACHES_AT", message: `${where} needs taught_in: the number (${range}) of the lesson that teaches what it asks.` });
        // Câu chỉ dùng khái niệm cũ hơn bài ghi ở taught_in là ghi sai bài (khoá làm tay: "Dạy ở bài" lệch, BUOC4).
        else if (q.uses.length && !q.uses.some((id) => lesson.includes(id))) out.push({ where, code: "INVALID_TEACHES_AT", message: `${where} says taught_in ${q.taught_in}, but lesson ${q.taught_in} introduces ${lesson.join(", ") || "nothing"}; use the lesson that introduces a concept the question uses.` });
        if (!q.difficulty) out.push({ where, code: "COUNTS", message: `${where} needs difficulty easy, medium or hard.` });
        if (!q.explanation?.trim()) out.push({ where, code: "COUNTS", message: `${where} has no explanation.` });
    });
    return out;
}

export function checkPractice(practice: Practice, taught: ReadonlySet<string>, spec: CheckSpec, at: string): Problem[] {
    const out: Problem[] = [];
    if (!practice.title.trim() || !practice.task.trim()) out.push({ where: at, code: "COUNTS", message: `${at} needs a title and a task.` });
    const { good, pass, retry } = practice.levels;
    if (![good, pass, retry].every((x) => x.trim())) out.push({ where: at, code: "RUBRIC", message: `${at} needs all three levels: good, pass and retry.` });
    out.push(...rubricProblems(practice.rubric, `${practice.task}\n${good}\n${pass}\n${retry}`, taught, spec, at));
    return out;
}

const CRITERIA = [/ý tưởng|idea/iu, /k[ỹĩ] thuật|techni/iu, /sáng tạo|creativ/iu, /trình bày|present/iu];

/** Chặng cuối: `practicals` đề thực hành chứng chỉ (bốc 1) + dự án tốt nghiệp 4 tiêu chí (màn chấm moov-app: ý tưởng, kỹ thuật, sáng tạo, trình bày). */
export function checkFinal(final: Final, taught: ReadonlySet<string>, spec: CheckSpec, practicals: number): Problem[] {
    const out: Problem[] = [];
    if (final.cert_practicals.length !== practicals) out.push({ where: "certificate practicals", code: "COUNTS", message: `There are ${final.cert_practicals.length} certificate practicals; exactly ${practicals} are required.` });
    final.cert_practicals.forEach((p, i) => {
        const at = `certificate practical ${i + 1}`;
        if (!p.title.trim() || !p.task.trim() || !p.teacher_criteria.trim()) out.push({ where: at, code: "COUNTS", message: `${at} needs a title, a task and teacher_criteria.` });
        out.push(...rubricProblems(p.rubric, p.task, taught, spec, at));
    });
    const c = final.capstone;
    if (!c.title.trim() || !c.task.trim()) out.push({ where: "capstone", code: "COUNTS", message: "The capstone needs a title and a task." });
    if (c.criteria.length !== 4 || c.criteria.some((x) => !x.name.trim() || !x.description.trim())) out.push({ where: "capstone", code: "RUBRIC", message: `The capstone needs exactly 4 criteria (idea, technique, creativity, presentation, in that order), each with a name and a description; it has ${c.criteria.length}.` });
    // to-draft gắn nhãn màn chấm moov-app theo vị trí: tiêu chí sai thứ tự thì mô tả nằm dưới nhãn khác.
    else c.criteria.forEach((x, i) => {
        if (!CRITERIA[i]!.test(x.name)) out.push({ where: "capstone", code: "RUBRIC", message: `Capstone criterion ${i + 1} is "${x.name}"; the order must be idea, technique, creativity, presentation.` });
    });
    out.push(...rubricProblems(c.rubric, c.task, taught, spec, "capstone"));
    return out;
}

export function checkCourse(course: Course, spec?: CourseSpec): Problem[] {
    const out: Problem[] = [];
    const tool = spec?.tool ?? course.tool;
    if (spec && course.stages.length !== spec.stages) out.push({ where: "course", code: "COUNTS", message: `Course has ${course.stages.length} stages; exactly ${spec.stages} are required.` });
    const lessonCount = course.stages.reduce((sum, stage) => sum + stage.lessons.length, 0);
    if (spec && (lessonCount < spec.lessons_min || lessonCount > spec.lessons_max)) out.push({ where: "course", code: "COUNTS", message: `Course has ${lessonCount} lessons; required range is ${spec.lessons_min}..${spec.lessons_max}.` });
    const checkSpec: CheckSpec = spec ?? { age_max: course.age_max, tool };
    // Khoá T3 có `exams` (cỡ đề đã chốt): đề chặng đúng cỡ, câu ghi bài dạy, có Thực hành chặng, chặng cuối.
    const sizes = course.exams;
    const taughtIn = new Map<number, string[]>();
    const texts = new Map<number, string>();
    let taught: string[] = [];
    let number = 0;
    for (const [si, stage] of course.stages.entries()) {
        if (!stage.lessons.length) out.push({ where: `stage ${si + 1}`, code: "COUNTS", message: `Stage ${si + 1} has no lessons.` });
        for (const lesson of stage.lessons) {
            number++;
            if (lesson.number !== number) out.push({ where: `lesson ${number}`, code: "COUNTS", message: `Lesson number is ${lesson.number}; expected ${number}.` });
            out.push(...checkLesson(lesson, taught, checkSpec));
            taught = [...taught, ...lesson.new_concepts.map((concept) => concept.id)];
            taughtIn.set(lesson.number, lesson.new_concepts.map((concept) => concept.id));
            texts.set(lesson.number, lessonText(lesson));
        }
        const limits = sizes ? { min: sizes.checkpoint_questions, max: sizes.checkpoint_questions } : STAGE_TEST_QUESTIONS;
        out.push(...checkTest(stage.stage_test, taught, `stage ${si + 1} test`, limits, tool, sizes ? taughtIn : undefined, texts));
        if (stage.practice) out.push(...checkPractice(stage.practice, new Set(taught), checkSpec, `stage ${si + 1} practice`));
        else if (sizes) out.push({ where: `stage ${si + 1} practice`, code: "COUNTS", message: `Stage ${si + 1} has no practice project.` });
    }
    if (course.final) out.push(...checkFinal(course.final, new Set(taught), checkSpec, sizes?.cert_practicals ?? 3));
    else if (sizes) out.push({ where: "capstone", code: "COUNTS", message: "The course has no certificate practicals and no capstone." });
    if (course.certificate_exam) out.push(...checkTest(course.certificate_exam, taught, "certificate exam", CERT_QUESTIONS, tool));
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

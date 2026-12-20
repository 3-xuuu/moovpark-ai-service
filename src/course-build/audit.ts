import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Problem, ProblemCode } from "./check.js";
import { TOOL_PACKS, toolIds, type CourseTool } from "./tools.js";

export type AuditSection = { heading: string; markdown: string };
export type AuditExercise = { type: string; text: string; frames: number; wrongOptions?: string[]; tests?: string; teachesAt?: string; spare?: boolean };
export type AuditProject = { rubric: string; prompt: string; requiredOpcodes: string[]; requiredEvents: string[]; requiredComponents?: string[] };
export type AuditLesson = {
    code: string;
    title: string;
    sections: AuditSection[];
    images: number;
    exercises: AuditExercise[];
    project?: AuditProject;
    newOpcodes: string[];
    /** Khối dùng trong phần chính của bài (ngoài thử thách mở rộng): học sinh đã làm thì tính là đã dạy, nhưng không đếm vào giới hạn khái niệm mới. */
    usedOpcodes: string[];
    newConceptText: string;
    explicitNewConcepts?: number;
};
export type AuditQuestion = { code?: string; type: string; text: string; wrongOptions?: string[]; tests?: string; teachesAt?: string; spare?: boolean; frames?: number };
export type AuditExam = { code: string; title: string; role: "CHECKPOINT" | "MOCK" | "CERT"; stageNumber?: number; questions: AuditQuestion[]; practical?: { title: string; text: string; rubric: string; opcodes?: string[] }[] };
export type AuditStage = { title: string; lessons: AuditLesson[]; checkpoint?: AuditExam; practice?: AuditExam };
export type AuditCourse = { title: string; description: string; ageMax?: number; maxNewPerLesson: number; stages: AuditStage[]; exams: AuditExam[]; tool?: CourseTool; desiredLessons?: string; knownErrors?: string[] };
export type Khoi1 = { ageMin?: number; ageMax?: number; young: boolean; maxNewPerLesson: number; desiredLessons?: string; knownErrors: string[] };

type Obj = Record<string, unknown>;
const obj = (value: unknown): Obj => value && typeof value === "object" && !Array.isArray(value) ? value as Obj : {};
const arr = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const str = (value: unknown) => typeof value === "string" ? value : "";
const norm = (value: string) => value.normalize("NFD").replace(/\p{Diacritic}/gu, "").replace(/đ/giu, "d").toLocaleLowerCase("vi");
const unique = <T>(values: T[]) => [...new Set(values)];
const lessonNumber = (code: string) => Number(code.match(/\d+/u)?.[0] ?? 0);

const FAMILY_OPCODES: Record<string, string[]> = {
    "events/start": ["event_whenflagclicked", "event_whenthisspriteclicked", "event_whenstageclicked", "event_whenbackdropswitchesto"],
    "motion basics": ["motion_movesteps", "motion_turnright", "motion_turnleft", "motion_goto", "motion_glideto", "motion_glidesecstoxy", "motion_ifonedgebounce"],
    "direction/orientation": ["motion_pointindirection", "motion_pointtowards", "motion_setrotationstyle"],
    "coordinates x/y": ["motion_gotoxy", "motion_setx", "motion_sety", "motion_xposition", "motion_yposition", "sensing_mousex", "sensing_mousey"],
    "x coordinate changes": ["motion_changexby"],
    "y coordinate changes": ["motion_changeyby"],
    "looks/costumes": ["looks_say", "looks_sayforsecs", "looks_think", "looks_thinkforsecs", "looks_show", "looks_hide", "looks_nextcostume", "looks_switchcostumeto", "looks_changesizeby", "looks_setsizeto", "looks_gotofrontback", "looks_nextbackdrop", "looks_switchbackdropto"],
    "graphic effects": ["looks_changeeffectby", "looks_seteffectto", "looks_cleargraphiceffects"],
    "sound/music": ["sound_play", "sound_playuntildone", "sound_stopallsounds", "sound_changevolumeby", "sound_setvolumeto", "music_playDrumForBeats", "music_restForBeats", "music_playNoteForBeats", "music_setInstrument", "music_setTempo"],
    pen: ["pen_clear", "pen_stamp", "pen_penDown", "pen_penUp", "pen_setPenColorToColor", "pen_changePenColorParamBy", "pen_setPenSizeTo", "pen_changePenSizeBy"],
    "timing/wait": ["control_wait", "control_wait_until", "sensing_resettimer", "sensing_timer"],
    "simple loops": ["control_repeat", "control_forever", "control_repeat_until"],
    conditions: ["control_if", "control_if_else", "operator_gt", "operator_lt", "operator_equals"],
    "sensing/input": ["sensing_mousedown", "sensing_touchingobject", "sensing_touchingcolor", "sensing_coloristouchingcolor", "event_whentouchingobject"],
    "keyboard input": ["sensing_keypressed", "event_whenkeypressed"],
    variables: ["data_setvariableto", "data_showvariable", "data_hidevariable"],
    "variable updates": ["data_changevariableby"],
    "operators/math": ["operator_add", "operator_subtract", "operator_multiply", "operator_divide", "operator_mod", "operator_round"],
    "random values": ["operator_random"],
    "text operators": ["operator_join"],
    "logic and/or/not": ["operator_and", "operator_or", "operator_not"],
    "broadcast messages": ["event_whenbroadcastreceived", "event_broadcast", "event_broadcastandwait"],
    clones: ["control_start_as_clone", "control_create_clone_of", "control_delete_this_clone"],
    "custom blocks": ["procedures_definition", "procedures_call", "argument_reporter_string_number"],
    "ask/answer": ["sensing_askandwait", "sensing_answer"],
};
const OPCODE_FAMILY = new Map(Object.entries(FAMILY_OPCODES).flatMap(([family, ids]) => ids.map((id) => [id, family])));
const FAMILY_WORDS: Record<string, RegExp> = {
    "nested loops": /(?:lap long|long nhau|vong lap trong|nested loop)/u,
    "events/start": /(?:su kien|co xanh|bat dau chuong trinh)/u,
    "motion basics": /(?:di chuyen|xoay|luot|huong|bat lai neu cham canh)/u,
    "coordinates x/y": /(?:toa do|truc x|truc y|dat x bang|dat y bang)/u,
    "looks/costumes": /(?:trang phuc|phong nen|kich thuoc|noi\s|nghi\s|hien bong|an nhan vat)/u,
    "graphic effects": /(?:hieu ung do hoa|hieu ung mau|do mo|mau sac)/u,
    "sound/music": /(?:am nhac|am thanh|not nhac|nhac cu|trong|nhip do)/u,
    pen: /(?:but ve|dat but|nhac but|in hinh|xoa tat ca)/u,
    "timing/wait": /(?:doi .*giay|dong ho bam gio|timer)/u,
    "simple loops": /(?:lap lai|lien tuc|vong lap)/u,
    conditions: /(?:dieu kien|neu <|neu khong thi|so sanh)/u,
    "sensing/input": /(?:cam bien|cham vao|chuot duoc nhan)/u,
    "keyboard input": /(?:ban phim|bam phim|phim duoc bam)/u,
    variables: /(?:bien so|tao bien|dat bien|thay doi bien)/u,
    "operators/math": /(?:phep tinh|chia lay du|phep nhan|phep chia|phep cong|phep tru|arithmetic)/u,
    "random values": /(?:ngau nhien|random)/u,
    "text operators": /(?:noi chu|ket hop)/u,
    "logic and/or/not": /(?:logic|and\/or\/not|va\/hoac|khong phai)/u,
    "broadcast messages": /(?:tin nhan|phat tin)/u,
    clones: /(?:ban sao|tao clone)/u,
    "custom blocks": /(?:khoi tu tao|khoi rieng|dinh nghia khoi|tham so)/u,
    "ask/answer": /(?:hoi .*va doi|tra loi|cau tra loi)/u,
};
const nestedText = /(?:lặp\s+lồng|lồng\s+nhau|vòng\s+lặp\s+trong|nested\s+loops?)/iu;
const requiresNestedLoops = (text: string, opcodes: string[], tool: CourseTool) => nestedText.test(text) || (opcodes.includes(tool === "SCRATCHJR" ? "repeat" : "control_repeat") && /mỗi\s+[^\n.]{1,80}\s+là\s+/iu.test(text) && /\b\d+\s+(?:cánh|ô|hình|phần)\b/iu.test(text));

function familiesFor(opcodes: string[], text = "", tool: CourseTool = "SCRATCH3"): Set<string> {
    const families = new Set(opcodes.map((id) => OPCODE_FAMILY.get(id) ?? id));
    const normalized = norm(text);
    if (tool === "SCRATCH3") for (const [family, pattern] of Object.entries(FAMILY_WORDS)) if (pattern.test(normalized)) families.add(family);
    if (nestedText.test(text)) families.add("nested loops");
    return families;
}

function auditBlockMentions(text: string, tool: CourseTool = "SCRATCH3"): string[][] {
    const groups = TOOL_PACKS[tool].mentions(text).map((group) => group.filter((opcode) => {
        if (opcode === "motion_goto" && /đi tới (?:lớp|điểm)/iu.test(text)) return false;
        if (opcode === "operator_subtract" && (/(?:trái\s*-\s*phải|(?:lượng|thay đổi)\s*\([^)]*-\s*\d)/iu.test(text))) return false;
        if (opcode === "operator_and" && !/(?:<[^>\n]{1,60}>\s*và\s*<|\bvà\s*\/\s*không phải\b|["“]và["”]|operator_and)/iu.test(text)) return false;
        return true;
    })).filter((group) => group.length);
    const add = (opcode: string) => groups.push([opcode]);
    if (tool === "SCRATCH3") {
        if (/đi tới điểm/iu.test(text)) add("motion_gotoxy");
        if (/(?:so sánh lớn hơn|<\s*\([^>\n]{0,60}>\s*\([^>\n]{0,60}\)\s*>)/iu.test(text)) add("operator_gt");
        if (/(?:so sánh nhỏ hơn|<\s*\([^<\n]{0,60}<\s*\([^<\n]{0,60}\)\s*>)/iu.test(text)) add("operator_lt");
        if (/<\s*\([^=\n]{0,60}=\s*\([^=\n]{0,60}\)\s*>/u.test(text)) add("operator_equals");
    }
    return groups.filter((group, index) => groups.findIndex((other) => other.join("|") === group.join("|")) === index);
}

const auditOpcodesInText = (text: string, tool: CourseTool = "SCRATCH3") => unique(auditBlockMentions(text, tool).flat());

function splitSections(markdown: string): AuditSection[] {
    const result: AuditSection[] = [];
    let heading = "Nội dung";
    let lines: string[] = [];
    const flush = () => { if (lines.join("\n").trim()) result.push({ heading, markdown: lines.join("\n").trim() }); };
    for (const line of markdown.split(/\r?\n/u)) {
        const found = line.match(/^#{1,6}\s+(.+)$/u);
        if (found) { flush(); heading = found[1]!.trim(); lines = []; }
        else lines.push(line);
    }
    flush();
    return result;
}

function visibleText(value: unknown): string {
    const parts: string[] = [];
    const visit = (item: unknown) => {
        if (typeof item === "string") parts.push(item);
        else if (Array.isArray(item)) item.forEach(visit);
        else if (item && typeof item === "object") Object.values(item).forEach(visit);
    };
    visit(value);
    return parts.join("\n");
}

function questionFromActivity(activity: Obj): AuditQuestion {
    const content = obj(activity.content);
    const text = [str(activity.title), str(activity.tests), visibleText(content)].filter(Boolean).join("\n");
    return {
        ...(str(activity.code) ? { code: str(activity.code) } : {}), type: str(activity.type) || "UNKNOWN", text,
        ...(str(activity.tests) ? { tests: str(activity.tests) } : {}),
        ...(str(activity.teachesAt) ? { teachesAt: str(activity.teachesAt) } : {}),
        ...(typeof activity.spare === "boolean" ? { spare: activity.spare } : {}),
        frames: arr(activity.frames).length + arr(activity.images).length + arr(content.prompt).filter((block) => str(obj(block).type) === "IMAGE").length,
        wrongOptions: arr(content.options).filter((option) => obj(option).correct === false).map((option) => str(obj(option).text)).filter(Boolean),
    };
}

function sectionsAndImages(activities: unknown[]) {
    const sections: AuditSection[] = [];
    let images = 0;
    for (const raw of activities) {
        const activity = obj(raw);
        if (str(activity.type) !== "CONTENT") continue;
        for (const blockRaw of arr(obj(activity.content).blocks)) {
            const block = obj(blockRaw);
            if (str(block.type) === "IMAGE") images++;
            if (str(block.type) === "TEXT") sections.push(...splitSections(str(block.markdown)));
        }
    }
    return { sections, images };
}

function taughtSection(sections: AuditSection[], backup: boolean): { text: string; explicit?: number } {
    const candidates = sections.filter((section) => {
        const heading = norm(section.heading);
        const newBlocks = heading.includes("khoi") && heading.includes("moi") && heading.includes("on lai");
        return backup ? heading.includes("em se hoc duoc") || newBlocks : newBlocks;
    });
    const text = candidates.map((section) => section.markdown).join("\n");
    if (!text) return { text: "" };
    const beforeReview = text.split(/(?:^|\n)\s*(?:\*\*)?\s*Ôn lại\s*(?:\*\*)?\s*:?/iu)[0] ?? text;
    const taught = beforeReview.split(/(?:^|\n)\s*#{1,6}\s*Thử thách mở rộng/iu)[0] ?? beforeReview;
    const groups = [...taught.matchAll(/\*\*\s*Khái niệm\s+\d+\s*[–—-]/giu)];
    return { text: taught, ...(groups.length ? { explicit: groups.length } : {}) };
}

function makeLesson(code: string, title: string, sections: AuditSection[], images: number, exercises: AuditExercise[], project?: AuditProject, backup = false, tool: CourseTool = "SCRATCH3"): AuditLesson {
    const extracted = taughtSection(sections, backup);
    return {
        code, title, sections, images, exercises, ...(project ? { project } : {}),
        newConceptText: extracted.text,
        // shortcut: dự án của bài là phần luyện của chính bài đó nên rubric tính là đã dạy; nhãn khối trong chữ bài còn bắt sót (vd. "chạm vào …?"), khi T10 đọc được DSL/khối mới của khuôn T1 thì bỏ.
        newOpcodes: unique(auditOpcodesInText(extracted.text, tool).concat(project?.requiredComponents ?? [], project?.requiredOpcodes ?? [], project?.requiredEvents ?? [])),
        usedOpcodes: auditOpcodesInText(sections.filter((section) => !/thu thach mo rong|tuy chon|^du an$/u.test(norm(section.heading).trim())).map((section) => section.markdown.split(/(?:^|\n)\s*#{1,6}\s*Thử thách mở rộng/iu)[0]).join("\n"), tool),
        ...(extracted.explicit ? { explicitNewConcepts: extracted.explicit } : {}),
    };
}

function makeProject(activity: Obj): AuditProject {
    const content = obj(activity.content);
    const rubric = obj(content.rubric);
    const prompt = visibleText(content.prompt);
    const requiredOpcodes = arr(rubric.requiredOpcodes).map(str).filter(Boolean);
    const requiredEvents = arr(rubric.requiredEvents).map(str).filter(Boolean);
    const requiredComponents = arr(rubric.requiredComponents).map(str).filter(Boolean);
    return { rubric: `${visibleText(rubric)}\n${str(content.explanation)}`, prompt, requiredOpcodes, requiredEvents, ...(requiredComponents.length ? { requiredComponents } : {}) };
}

// APP_BUILDER chỉ là dự án khi audit App Inventor để không đổi cách đọc khoá Scratch.
const isProject = (activity: Record<string, unknown>, tool: CourseTool = "SCRATCH3") => ["BLOCK_STAGE", "BLOCK_JR"].includes(str(activity.type)) || (tool === "APPINVENTOR" && str(activity.type) === "APP_BUILDER");

function lessonFromImport(raw: unknown, tool: CourseTool): AuditLesson {
    const lesson = obj(raw);
    const activities = arr(lesson.activities).map(obj);
    const { sections, images } = sectionsAndImages(activities);
    const projects = activities.filter((activity) => isProject(activity, tool)).map(makeProject);
    const exercises = activities.filter((activity) => str(activity.type) !== "CONTENT" && !isProject(activity, tool)).map((activity) => {
        const question = questionFromActivity(activity);
        return { type: question.type, text: question.text, frames: question.frames ?? 0, wrongOptions: question.wrongOptions };
    });
    const project = projects[0];
    if (project) sections.push({ heading: "Dự án", markdown: `${project.prompt}\n${project.rubric}` });
    return makeLesson(str(lesson.code), str(lesson.title), sections, images, exercises, project, false, tool);
}

function importExam(raw: unknown, role: AuditExam["role"], stageNumber?: number, tool: CourseTool = "SCRATCH3"): AuditExam {
    const exam = obj(raw);
    const activities = arr(exam.activities).map(obj);
    const questions = activities.filter((activity) => !isProject(activity, tool)).map(questionFromActivity);
    const practical = activities.filter((activity) => isProject(activity, tool)).map((activity) => {
        const project = makeProject(activity);
        return { title: str(activity.title), text: `${project.prompt}\n${project.rubric}`, rubric: project.rubric, opcodes: [...(project.requiredComponents ?? []), ...project.requiredOpcodes, ...project.requiredEvents] };
    });
    return { code: str(exam.code), title: str(exam.title), role, ...(stageNumber ? { stageNumber } : {}), questions, ...(practical.length ? { practical } : {}) };
}

export function loadImportDir(dir: string, tool: CourseTool = "SCRATCH3"): AuditCourse {
    const files = readdirSync(dir).filter((file) => file.endsWith(".json"));
    const read = (file: string) => JSON.parse(readFileSync(path.resolve(dir, file), "utf8")) as unknown;
    const lessonFiles = files.filter((file) => /^B\d+\.json$/u.test(file)).sort((a, b) => lessonNumber(a) - lessonNumber(b));
    if (!lessonFiles.length) throw new Error(`${dir} has no BNN.json lessons`);
    const lessons = lessonFiles.map((file) => read(file));
    const stages: AuditStage[] = [];
    // shortcut: thư mục import không ghi bài nào thuộc chặng nào nên chia đều theo số đề chặng; khi khuôn T1 có chặng rõ ràng thì đọc thẳng.
    const checkpointCount = Math.max(0, ...files.map((file) => Number(file.match(/^EX-chang(\d+)\.json$/iu)?.[1] ?? 0)));
    const stageCount = checkpointCount || 4;
    const lessonsPerStage = Math.ceil(lessons.length / stageCount);
    for (let first = 0; first < lessons.length; first += lessonsPerStage) {
        const stageNumber = Math.floor(first / lessonsPerStage) + 1;
        stages.push({ title: `Chặng ${stageNumber}`, lessons: lessons.slice(first, first + lessonsPerStage).map((lesson) => lessonFromImport(lesson, tool)) });
    }
    for (let stageNumber = 1; stageNumber <= stages.length; stageNumber++) {
        const file = files.find((name) => name.toLowerCase() === `ex-chang${stageNumber}.json`);
        if (file) {
            stages[stageNumber - 1]!.checkpoint = importExam(read(file), "CHECKPOINT", stageNumber, tool);
            stages[stageNumber - 1]!.title = stages[stageNumber - 1]!.checkpoint!.title.replace(/^Thử thách chặng\s*\d+\s*[:：-]\s*/iu, "");
        }
        const practiceFile = files.find((name) => name.toLowerCase() === `th-chang${stageNumber}.json`);
        if (practiceFile) stages[stageNumber - 1]!.practice = importExam(read(practiceFile), "CHECKPOINT", stageNumber, tool);
    }
    if (checkpointCount > stages.length) throw new Error(`${dir}: EX-chang${checkpointCount}.json has no matching stage (only ${stages.length} stages from ${lessons.length} lessons)`);
    const exams = files.filter((file) => /^EX-(?:mock\d+|cert)\.json$/iu.test(file)).map((file) => {
        const source = obj(read(file));
        const role = /cert/iu.test(file) ? "CERT" as const : "MOCK" as const;
        const pools = arr(source.poolDraw).map((item) => str(obj(item).pool));
        const questions = stages.flatMap((stage, index) => pools.includes(`cp${index + 1}`) ? stage.checkpoint?.questions ?? [] : []);
        const practical = arr(source.practical).map((item) => {
            const activity = obj(item);
            const prompt = visibleText(activity.prompt);
            const rubric = visibleText(activity.rubric) + "\n" + visibleText(activity.graderRubric);
            const ids = obj(activity.rubric);
            return { title: str(activity.title), text: `${prompt}\n${rubric}`, rubric, opcodes: [...arr(ids.requiredComponents), ...arr(ids.requiredOpcodes), ...arr(ids.requiredEvents)].map(str).filter(Boolean) };
        });
        return { code: str(source.code), title: str(source.title), role, questions, ...(practical.length ? { practical } : {}) };
    });
    const first = obj(lessons[0]);
    return { title: "Khoá học import", description: `${str(first.title)} ${stages.map((stage, index) => `Chặng ${index + 1}: ${stage.title}`).join("; ")}`, maxNewPerLesson: 2, stages, exams, tool };
}

function prodExam(lesson: Obj, activities: Obj, role: AuditExam["role"], stageNumber?: number): AuditExam {
    const entries = arr(lesson.activities).map((reference) => activityObject(activities[str(obj(reference).id)], str(obj(reference).id)));
    const questions = entries.filter((activity) => !isProject(activity)).map(questionFromActivity);
    const practical = entries.filter((activity) => isProject(activity)).map((activity) => {
        const project = makeProject(activity);
        return { title: str(activity.title), text: `${project.prompt}\n${project.rubric}`, rubric: project.rubric, opcodes: [...(project.requiredComponents ?? []), ...project.requiredOpcodes, ...project.requiredEvents] };
    });
    return { code: str(lesson.id), title: str(lesson.title), role, ...(stageNumber ? { stageNumber } : {}), questions, ...(practical.length ? { practical } : {}) };
}

function prodLesson(lesson: Obj, activities: Obj): AuditLesson {
    const entries = arr(lesson.activities).map((reference) => activityObject(activities[str(obj(reference).id)], str(obj(reference).id)));
    const { sections, images } = sectionsAndImages(entries);
    const projectActivity = entries.find((activity) => isProject(activity));
    const project = projectActivity ? makeProject(projectActivity) : undefined;
    if (project) sections.push({ heading: "Dự án", markdown: `${project.prompt}\n${project.rubric}` });
    const exercises = entries.filter((activity) => str(activity.type) !== "CONTENT" && !isProject(activity)).map((activity) => {
        const question = questionFromActivity(activity);
        return { type: question.type, text: question.text, frames: question.frames ?? 0, wrongOptions: question.wrongOptions };
    });
    return makeLesson(str(lesson.id), str(lesson.title), sections, images, exercises, project, true);
}

function activityObject(raw: unknown, id = "?"): Obj {
    if (raw === undefined) throw new Error(`activity ${id} referenced by the course tree is missing from the activities file`);
    if (typeof raw !== "string") return obj(raw);
    try { return obj(JSON.parse(raw) as unknown); }
    catch { throw new Error(`activity ${id} is not valid JSON`); }
}

export function loadProdBackup(treeFile: string, activitiesFile: string): AuditCourse {
    const tree = obj(JSON.parse(readFileSync(path.resolve(treeFile), "utf8")) as unknown);
    const activities = obj(JSON.parse(readFileSync(path.resolve(activitiesFile), "utf8")) as unknown);
    const allModules = arr(tree.modules).map(obj);
    const stageModules = allModules.filter((module) => arr(module.lessons).some((raw) => str(obj(raw).kind) === "STANDARD") && !/(?:thi thu|tot nghiep)/u.test(norm(str(module.title))));
    const stages: AuditStage[] = [];
    const exams: AuditExam[] = [];
    for (const [index, module] of stageModules.entries()) {
        const stageNumber = index + 1;
        const moduleLessons = arr(module.lessons).map(obj);
        const main = moduleLessons.filter((lesson) => str(lesson.kind) === "STANDARD");
        const examLessons = moduleLessons.filter((lesson) => str(lesson.kind) === "EXAM");
        const stage: AuditStage = { title: str(module.title), lessons: main.map((lesson) => prodLesson(lesson, activities)) };
        for (const lesson of examLessons) {
            const title = norm(str(lesson.title));
            if (title.includes("thu thach chang") || title.includes("kiem tra chang")) stage.checkpoint = prodExam(lesson, activities, "CHECKPOINT", stageNumber);
            else if (title.includes("thi thu") || title.includes("chung chi") || title.includes("tot nghiep")) exams.push(prodExam(lesson, activities, title.includes("chung chi") ? "CERT" : "MOCK"));
        }
        stages.push(stage);
    }
    for (const module of allModules.filter((item) => !stageModules.includes(item))) for (const lesson of arr(module.lessons).map(obj).filter((item) => str(item.kind) === "EXAM")) {
        const title = norm(str(lesson.title));
        if (title.includes("thi thu") || title.includes("chung chi") || title.includes("tot nghiep")) exams.push(prodExam(lesson, activities, title.includes("chung chi") ? "CERT" : "MOCK"));
    }
    const title = str(tree.title);
    return { title, description: str(tree.description), ...(typeof tree.ageMax === "number" ? { ageMax: tree.ageMax } : {}), maxNewPerLesson: 2, stages, exams, tool: "SCRATCH3" };
}

export function parseKhoi1(text: string): Khoi1 {
    const age = text.match(/Độ tuổi\s*:\s*(\d+)\s*[–—-]\s*(\d+\s*\+?)/iu);
    const ageMin = age ? Number(age[1]) : undefined;
    const ageMax = age ? (age[2]!.includes("+") ? Number.POSITIVE_INFINITY : Number(age[2]!.trim())) : undefined;
    const override = text.match(/Mỗi bài tối đa\s*:?\s*(\d+)\s*khái niệm mới/iu) ?? text.match(/Số khái niệm mới tối đa mỗi bài\s*:\s*(\d+)/iu);
    const desiredLessons = text.match(/Số bài mong muốn\s*:\s*([^|\r\n]+)/iu)?.[1]?.trim();
    const errorsLine = text.match(/LỖI PHẢI SỬA\s*:\s*([\s\S]*?)(?=\n\s*\n|$)/iu)?.[1] ?? "";
    const knownErrors = errorsLine.split(/\r?\n/u).map((line) => line.replace(/^\s*[-*]?\s*\d+[.)]\s*/u, "").trim()).filter(Boolean);
    const young = ageMax !== undefined && ageMax <= 7;
    return { ...(ageMin !== undefined ? { ageMin } : {}), ...(ageMax !== undefined ? { ageMax } : {}), young, maxNewPerLesson: override ? Number(override[1]) : young ? 1 : 2, ...(desiredLessons ? { desiredLessons } : {}), knownErrors };
}

type TaughtRecord = { opcode: string; lesson: AuditLesson; stageNumber: number };
const lessonEvidence = (lesson: AuditLesson) => `${lesson.sections.map((section) => `${section.heading}\n${section.markdown}`).join("\n")}\n${lesson.exercises.map((exercise) => exercise.text).join("\n")}\n${lesson.project?.prompt ?? ""}\n${lesson.project?.rubric ?? ""}`;
const examMentionGroups = (question: AuditQuestion, tool: CourseTool) => [...auditBlockMentions(question.tests ?? "", tool), ...auditBlockMentions(question.text, tool)];
const issue = (where: string, code: ProblemCode, message: string): Problem => ({ where, code, message });

export function auditCourse(course: AuditCourse): Problem[] {
    const tool = course.tool ?? "SCRATCH3";
    const problems: Problem[] = [];
    const taught: TaughtRecord[] = [];
    const taughtFamilies = new Set<string>();
    const lessonByCode = new Map<string, { lesson: AuditLesson; stageNumber: number }>();
    for (const [stageIndex, stage] of course.stages.entries()) {
        const stageNumber = stageIndex + 1;
        for (const lesson of stage.lessons) {
            lessonByCode.set(lesson.code, { lesson, stageNumber });
            const beforeOpcodes = new Set(taught.map((record) => record.opcode));
            const codes = lesson.newOpcodes;
            const newOpcodes = codes.filter((opcode) => !beforeOpcodes.has(opcode));
            const extracted = { text: lesson.newConceptText, explicit: lesson.explicitNewConcepts };
            const explicitCount = lesson.explicitNewConcepts ?? extracted.explicit;
            const newFamilies = explicitCount === undefined ? familiesFor(newOpcodes, extracted.text, tool) : new Set(Array.from({ length: explicitCount }, (_, index) => `${lesson.code}:concept-${index + 1}`));
            if (newFamilies.size > course.maxNewPerLesson) problems.push(issue(lesson.title, "TOO_MANY_NEW", `Bài giới thiệu ${newFamilies.size} khái niệm mới (tối đa ${course.maxNewPerLesson}); ${explicitCount !== undefined ? "đếm theo nhóm Khái niệm trong mục khối mới" : "ước lượng theo họ khái niệm/opcode mới (heuristic)"}.`));
            const priorMentions = auditOpcodesInText(lessonEvidence(lesson), tool).some((opcode) => beforeOpcodes.has(opcode));
            if (taught.length && !priorMentions) problems.push(issue(lesson.title, "NO_REUSE", "Không thấy opcode đã học ở bài trước được dùng lại trong nội dung, bài tập hoặc dự án."));

            const newText = extracted.text;
            for (const opcode of unique([...newOpcodes, ...lesson.usedOpcodes.filter((opcode) => !beforeOpcodes.has(opcode))])) taught.push({ opcode, lesson, stageNumber });
            for (const family of familiesFor(newOpcodes, newText, tool)) taughtFamilies.add(family);
            for (const family of familiesFor(lesson.usedOpcodes, "", tool)) taughtFamilies.add(family);


            const taughtNow = new Set(taught.map((record) => record.opcode));
            for (const exercise of lesson.exercises) {
                const coreText = (exercise.wrongOptions ?? []).reduce((text, option) => text.replaceAll(option, ""), exercise.text);
                const coreGroups = auditBlockMentions(coreText, tool);
                for (const group of coreGroups) if (!group.some((opcode) => taughtNow.has(opcode))) {
                    const first = course.stages.flatMap((laterStage, laterIndex) => laterStage.lessons.map((laterLesson) => ({ laterLesson, laterStage: laterIndex + 1 }))).find(({ laterLesson }) => group.some((opcode) => (laterLesson.newOpcodes.includes(opcode) || laterLesson.usedOpcodes.includes(opcode))));
                    const evidence = first ? `được dạy lần đầu ở bài “${first.laterLesson.title}” (chặng ${first.laterStage})` : "chưa dạy trong bài chính";
                    problems.push(issue(lesson.title, "UNTAUGHT", `${group.join(" / ")} xuất hiện trong ${exercise.type}, ${evidence}.`));
                }
                for (const option of exercise.wrongOptions ?? []) for (const group of auditBlockMentions(option, tool)) if (!group.some((opcode) => taughtNow.has(opcode)) && !coreGroups.some((existing) => existing.some((opcode) => group.includes(opcode)))) {
                    const first = course.stages.flatMap((laterStage, laterIndex) => laterStage.lessons.map((laterLesson) => ({ laterLesson, laterStage: laterIndex + 1 }))).find(({ laterLesson }) => group.some((opcode) => (laterLesson.newOpcodes.includes(opcode) || laterLesson.usedOpcodes.includes(opcode))));
                    const evidence = first ? `; dạy lần đầu ở “${first.laterLesson.title}” (chặng ${first.laterStage})` : "; chưa dạy trong bài chính";
                    problems.push(issue(lesson.title, "UNTAUGHT_OPTION_WARNING", `${group.join(" / ")} chỉ xuất hiện trong phương án nhiễu của ${exercise.type}; đáp án được đánh dấu sai${evidence}.`));
                }
            }
            if (exerciseNeedsImage(lesson.exercises) || lesson.images < requiredStepImages(lesson, tool)) {
                problems.push(issue(lesson.title, "IMAGE_MISSING", `Thiếu hình minh hoạ theo heuristic: ${lesson.images} ảnh cho ${requiredStepImages(lesson, tool)} bước có nhắc khối; hoặc bài tập trực quan không có frame.`));
            }
        }
    }

    for (const stage of course.stages) {
        const stageNumber = stage.checkpoint?.stageNumber ?? course.stages.indexOf(stage) + 1;
        if (stage.checkpoint) checkExam(stage.checkpoint, stageNumber, taught, lessonByCode, problems, tool);
        if (stage.practice) checkExam(stage.practice, stageNumber, taught, lessonByCode, problems, tool);
    }
    for (const exam of course.exams) checkExam(exam, undefined, taught, lessonByCode, problems, tool);

    const describedStages = new Map<string, number>();
    course.stages.forEach((stage, index) => {
        const stageNumber = Number(norm(stage.title).match(/chang\s*(\d+)/u)?.[1] ?? index + 1);
        for (const family of familiesFor([], stage.title, tool)) describedStages.set(family, stageNumber);
    });
    for (const match of course.description.matchAll(/chang\s*(\d+)\s*[:：-]\s*([^\n.;]+)/giu)) {
        const stageNumber = Number(match[1]);
        for (const family of familiesFor([], match[2]!, tool)) describedStages.set(family, stageNumber);
    }
    for (const [family, stageNumber] of describedStages) {
        const first = taught.find((record) => (OPCODE_FAMILY.get(record.opcode) ?? record.opcode) === family || (family === "nested loops" && nestedText.test(record.lesson.newConceptText)));
        if (first && first.stageNumber !== stageNumber) problems.push(issue(first.lesson.title, "DESCRIPTION_MISMATCH", `Họ khái niệm “${family}” được mô tả ở chặng ${stageNumber} nhưng lần đầu dạy ở chặng ${first.stageNumber}.`));
    }

    const practicals: { exam: AuditExam; maxStage?: number }[] = [
        ...course.stages.flatMap((stage, index) => [stage.checkpoint, stage.practice].filter((exam): exam is AuditExam => !!exam).map((exam) => ({ exam, maxStage: exam.stageNumber ?? index + 1 }))),
        ...course.exams.map((exam) => ({ exam })),
    ];
    for (const { exam, maxStage } of practicals) for (const practical of exam.practical ?? []) {
        const inScope = taught.filter((record) => maxStage === undefined || record.stageNumber <= maxStage);
        const scopeOpcodes = new Set(inScope.map((record) => record.opcode));
        const scopeFamilies = new Set([...familiesFor([...scopeOpcodes], "", tool), ...inScope.flatMap((record) => [...familiesFor([], record.lesson.newConceptText, tool)])]);
        const text = `${practical.title}\n${practical.text}\n${practical.rubric}`;
        const known = new Set(toolIds(tool));
        const requiredOpcodes = [...new Set([...auditOpcodesInText(text, tool), ...(practical.opcodes ?? []).filter((id) => known.has(id))])];
        // Đoán họ khái niệm bằng từ khoá dễ báo nhầm nên chỉ dùng cho đề chứng chỉ; đề chặng và thi thử kiểm theo khối.
        const requirements = exam.role === "CERT" ? familiesFor(requiredOpcodes, text, tool) : new Set<string>();
        if (requiresNestedLoops(text, requiredOpcodes, tool)) requirements.add("nested loops");
        const scope = maxStage === undefined ? "ở bài chính" : `tới chặng ${maxStage}`;
        for (const opcode of requiredOpcodes) if (!scopeOpcodes.has(opcode)) problems.push(issue(`${exam.title} / ${practical.title}`, "PRACTICAL_UNTAUGHT", `${opcode} trong yêu cầu thực hành chưa được dạy ${scope}.`));
        for (const family of requirements) if (!scopeFamilies.has(family) && !(maxStage === undefined && taughtFamilies.has(family))) problems.push(issue(`${exam.title} / ${practical.title}`, "PRACTICAL_UNTAUGHT", `Yêu cầu họ khái niệm “${family}” trong thực hành chưa thấy được dạy ${scope}${family === "nested loops" ? " (phát hiện lồng vòng lặp bằng cụm từ trong đề/nội dung)" : ""}.`));
    }
    return dedupe(problems);
}

function dedupe(problems: Problem[]) {
    return problems.filter((problem, index) => problems.findIndex((other) => other.where === problem.where && other.code === problem.code && other.message === problem.message) === index);
}

function checkExam(exam: AuditExam, maxStage: number | undefined, taught: TaughtRecord[], lessons: Map<string, { lesson: AuditLesson; stageNumber: number }>, problems: Problem[], tool: CourseTool) {
    for (const question of exam.questions) {
        const where = `${exam.title} / ${question.code ?? question.type}`;
        const reference = question.teachesAt?.match(/(?:Bài\s*)?(\d+)/iu)?.[1];
        if (reference) {
            const mapped = lessons.get(`B${reference.padStart(2, "0")}`) ?? [...lessons.entries()].find(([code]) => lessonNumber(code) === Number(reference))?.[1];
            if (!mapped) problems.push(issue(where, "INVALID_TEACHES_AT", `teachesAt “${question.teachesAt}” không trỏ tới bài chính có trong khoá.`));
            else if (maxStage !== undefined && mapped.stageNumber > maxStage) problems.push(issue(where, "WRONG_STAGE", `teachesAt “${question.teachesAt}” nằm ở chặng ${mapped.stageNumber}, sau chặng thi ${maxStage}.`));
        }
        for (const group of examMentionGroups(question, tool)) {
            const first = group.map((opcode) => taught.find((record) => record.opcode === opcode)).filter((record): record is TaughtRecord => !!record);
            if (first.some((record) => maxStage === undefined || record.stageNumber <= maxStage)) continue;
            if (first.length && maxStage !== undefined) {
                const earliest = first.sort((a, b) => a.stageNumber - b.stageNumber)[0]!;
                problems.push(issue(where, "WRONG_STAGE", `${group.join(" / ")} được dạy lần đầu ở bài “${earliest.lesson.title}” (chặng ${earliest.stageNumber}), sau chặng thi ${maxStage}.`));
            } else if (!first.length) problems.push(issue(where, "UNTAUGHT_EXAM", `${group.join(" / ")} trong câu hỏi chưa được dạy ở bài chính.`));
        }
    }
}

function requiredStepImages(lesson: AuditLesson, tool: CourseTool) {
    const steps = lesson.sections.filter((section) => /(?:hướng dẫn từng bước|các bước làm)/iu.test(section.heading)).map((section) => section.markdown).join("\n");
    return (steps.match(/^\s*(?:\d+[.)]|[-*])\s+[^\n]*$/gmu) ?? []).filter((line) => auditOpcodesInText(line, tool).length > 0).length;
}

function exerciseNeedsImage(exercises: AuditExercise[]) {
    return exercises.some((exercise) => {
        if (exercise.frames) return false;
        const text = norm(exercise.text);
        const visualTask = /(?:doan ket qua|tim va sua loi|sap xep.*(?:khoi|kich ban)|khoi nao chay|du doan)/u.test(text);
        return visualTask && ["ORDER", "MATCH", "MCQ", "FILL_BLANK", "NUMERIC"].includes(exercise.type);
    });
}

export function formatAuditReport(course: AuditCourse, problems: Problem[]): string {
    const lines = [`# Báo cáo kiểm tra: ${course.title}`, "", `- Số bài chính: ${course.stages.reduce((n, stage) => n + stage.lessons.length, 0)}`, `- Số chặng: ${course.stages.length}`, `- Giới hạn khái niệm mới mỗi bài: ${course.maxNewPerLesson}`, `- Số vấn đề: ${problems.filter((problem) => problem.code !== "UNTAUGHT_OPTION_WARNING").length}`, `- Số cảnh báo: ${problems.filter((problem) => problem.code === "UNTAUGHT_OPTION_WARNING").length}`, ""];
    if (course.knownErrors?.length) lines.push("## Lỗi đã biết từ Khối 1", ...course.knownErrors.map((error) => `- ${error}`), "");
    lines.push("## Tổng hợp theo mã", "", "| Mã | Số vấn đề |", "|---|---:|");
    const codes = unique(problems.map((problem) => problem.code)).sort();
    if (!codes.length) lines.push("| Không có | 0 |");
    for (const code of codes) lines.push(`| ${code} | ${problems.filter((problem) => problem.code === code).length} |`);
    lines.push("", "## Chi tiết", "");
    if (!problems.length) lines.push("Không phát hiện vấn đề.");
    const grouped = new Map<string, Problem[]>();
    for (const problem of problems) grouped.set(problem.where, [...(grouped.get(problem.where) ?? []), problem]);
    for (const [where, items] of grouped) {
        lines.push(`### ${where}`);
        for (const problem of items) lines.push(`- **${problem.code}** — ${problem.message}`);
        lines.push("");
    }
    lines.push("## Giới hạn phát hiện", "", "- Số khái niệm mới khi không có nhóm khai báo được ước lượng theo họ opcode (chuyển động, toạ độ, hiển thị/hiệu ứng, âm thanh/nhạc, bút, thời gian/vòng lặp/điều kiện, cảm biến, biến, toán/ngẫu nhiên/chữ, logic, tin nhắn, bản sao, khối tự tạo, hỏi–đáp); phát hiện thiếu hình dựa vào số bước có nhắc khối và frame gắn với câu hỏi.", "- Họ khái niệm trong mô tả chặng và yêu cầu thực hành được phân loại bằng bảng opcode/từ khoá; vòng lặp lồng nhau còn được suy ra từ một vòng lặp có cấu trúc lặp ngoài-trong trong đề. Đây là heuristic, không thay thế rà soát nội dung thủ công.");
    return `${lines.join("\n")}\n`;
}

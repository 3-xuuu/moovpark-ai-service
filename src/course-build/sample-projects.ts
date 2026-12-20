import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { blockLabel } from "../blocks/index.js";
import { maskPii } from "../chat/pii.js";
import { parseJson } from "../evaluation/activity-generate.js";
import type { LlmMessage } from "../llm/gateway.js";
import { collectNeedsReview } from "./check.js";
import { callModel, mapLimit, type Meter } from "./pipeline.js";
import { compileJr, compileStage, jrFacts, jrInputs, JR_SOUNDS, sb3, scoreJr, scoreStage, stageFacts, stageInputs, supportedStageOpcode, type ProjectSpec, type Score } from "./projects.js";
import type { Course } from "./schema.js";

// T9: mỗi bài có rubric → AI viết lời giải bằng DSL khối, server dựng file thật và chấm bằng bản chép luật moov-app.
// Nhận khi lời giải đạt 1.0 và bài khởi đầu (cùng nhân vật, chưa có khối) < 1.0; hỏng 3 lần thì gắn [CẦN KIỂM TRA].

const PROMPT = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../prompts/course-project.system.md"), "utf8");
const VERSION = /prompt_version:\s*(\S+)/u.exec(PROMPT)?.[1] ?? "course-project";
const SYSTEM = PROMPT.replace(/^---[\s\S]*?---\s*/u, "");

type Lesson = Course["stages"][number]["lessons"][number];
export type SampleProject = { lesson: number; files: { name: string; data: Buffer }[]; problems: string[]; solution?: ProjectSpec };
export type SampleProjectsResult = { projects: SampleProject[]; usage: Meter };

function grade(course: Course, lesson: Lesson, spec: ProjectSpec): { score: Score; starter: Score; key: string } {
    const rubric = lesson.rubric!;
    const starterSpec = { sprites: spec.sprites.map((sprite) => ({ name: sprite.name, scripts: [] })), pages: spec.pages };
    if (course.tool === "SCRATCHJR") {
        const r = rubric as { requiredOpcodes: string[]; minSprites: number; minPages: number; minBlocks: number };
        return { score: scoreJr(r, jrFacts(compileJr(spec))), starter: scoreJr(r, jrFacts(compileJr(starterSpec))), key: JSON.stringify(compileJr(spec).project) };
    }
    const r = rubric as { requiredOpcodes: string[]; requiredEvents: string[]; requiredSprites: string[]; minBlocks: number };
    const project = compileStage(spec).project;
    return { score: scoreStage(r, stageFacts(project)), starter: scoreStage(r, stageFacts(compileStage(starterSpec).project)), key: JSON.stringify((project.targets as unknown[]).slice(1)) };
}

/** Lý do (tiếng Anh, gửi lại model) khi lời giải không dựng được hay không đạt rubric. */
function problemsOf(course: Course, lesson: Lesson, spec: ProjectSpec, allowed: Set<string>): string[] {
    const used = new Set<string>();
    const shapeless: string[] = [];
    const walk = (blocks: unknown[], at: string) => blocks.forEach((block) => {
        const b = block as { opcode?: unknown; inputs?: Record<string, unknown> };
        // Khối không có opcode (dựng thật 20/12: model ghi object lạ vào ô): nêu đúng ô và chữ đã ghi thay vì "undefined".
        if (typeof b?.opcode !== "string") { shapeless.push(`${at} holds ${JSON.stringify(block).slice(0, 80)}, which is not a block; a value input takes a number, a short text or a block {"opcode": …}`); return; }
        used.add(b.opcode);
        for (const [key, value] of Object.entries(b.inputs ?? {})) {
            if (Array.isArray(value)) walk(value, `${b.opcode}.${key}`);
            else if (value && typeof value === "object") walk([value], `${b.opcode}.${key}`);
        }
    });
    spec.sprites.forEach((sprite) => sprite.scripts.forEach((script) => walk(script, `sprite "${sprite.name}" script`)));
    if (shapeless.length) return shapeless.slice(0, 3);
    const stray = [...used].filter((opcode) => !allowed.has(opcode));
    // Chỉ nêu khối sai thì model đổi sang khối chưa dạy khác (dựng thật 20/12, bài 18): nhắc lại cả danh sách được dùng.
    if (stray.length) return [`uses blocks not taught yet: ${stray.join(", ")}. Rewrite with only these opcodes: ${[...allowed].join(", ")}`];
    const { score } = grade(course, lesson, spec);
    return score.checks.filter((check) => !check.ok).map((check) => `rubric check ${check.kind} ${check.name} fails`);
}

function parseSpec(raw: unknown): ProjectSpec {
    const sprites = (raw as { sprites?: unknown })?.sprites;
    if (!Array.isArray(sprites) || !sprites.length || sprites.length > 8) throw new Error("sprites must be a list of 1-8 sprites");
    return { sprites: sprites.map((sprite, i) => {
        const s = sprite as { name?: unknown; scripts?: unknown };
        if (typeof s.name !== "string" || !Array.isArray(s.scripts) || !s.scripts.every(Array.isArray)) throw new Error(`sprite ${i + 1} needs a name and scripts (a list of block lists)`);
        return { name: s.name, scripts: s.scripts as ProjectSpec["sprites"][number]["scripts"] };
    }) };
}

export async function buildSampleProjects(course: Course, options: { signal?: AbortSignal; concurrency?: number } = {}): Promise<SampleProjectsResult> {
    if (course.tool !== "SCRATCH3" && course.tool !== "SCRATCHJR") throw new Error(`sample projects are only built for SCRATCH3 and SCRATCHJR, not ${course.tool}`);
    const usage: Meter = { calls: 0, promptTokens: 0, completionTokens: 0, model: "" };
    const lessons = course.stages.flatMap((stage) => stage.lessons);
    const taughtBy = new Map<number, Set<string>>();
    const taught = new Set<string>();
    for (const lesson of lessons) {
        lesson.new_concepts.forEach((concept) => taught.add(concept.id));
        taughtBy.set(lesson.number, new Set(taught));
    }

    const one = async (lesson: Lesson): Promise<SampleProject> => {
        const rubric = lesson.rubric as Record<string, unknown>;
        const ids = [...(rubric.requiredOpcodes as string[]), ...((rubric.requiredEvents as string[] | undefined) ?? [])];
        // Rubric đòi khối bộ dựng chưa làm được (danh sách ô lấy từ trình soạn thật): gắn thẻ ngay, không tốn lượt gọi model.
        const unbuildable = ids.filter((id) => course.tool === "SCRATCH3" ? !supportedStageOpcode(id) : id === "playusersnd");
        if (unbuildable.length) return { lesson: lesson.number, files: [], problems: [`the rubric needs blocks the sample builder cannot build yet: ${unbuildable.join(", ")}`] };
        const allowed = new Set([...taughtBy.get(lesson.number)!, ...ids].filter((id) => course.tool === "SCRATCHJR" || supportedStageOpcode(id)));
        const blocks = [...allowed].map((id) => ({ id, label: blockLabel(id, course.language), inputs: course.tool === "SCRATCHJR" ? jrInputs(id) : stageInputs(id) }));
        const data = {
            prompt_version: VERSION, tool: course.tool, language: course.language, age: course.age_max, lesson: lesson.title,
            task: maskPii(lesson.sample_project?.description ?? lesson.title).masked, required_sprites: lesson.sample_project?.required_sprites ?? [],
            rubric, blocks, ...(course.tool === "SCRATCHJR" ? { sounds: JR_SOUNDS } : {}),
        };
        const messages: LlmMessage[] = [
            { role: "system", content: SYSTEM },
            { role: "user", content: `<data type="course_sample_project">${JSON.stringify(data).replace(/</gu, "\\u003c")}</data>\nWrite the solution project. Return only the JSON object.` },
        ];
        let last = "no answer";
        for (let attempt = 0; attempt < 3; attempt++) {
            let content: string;
            try {
                content = await callModel(messages, 2500, options.signal, usage);
            } catch (error) {
                // Lỗi gọi model (đã thử lại 1 lần) chỉ hỏng bài này; huỷ thì dừng cả lượt.
                if (options.signal?.aborted) throw error;
                return { lesson: lesson.number, files: [], problems: [`model call failed: ${(error as Error).message.slice(0, 200)}`] };
            }
            let problems: string[];
            let spec: ProjectSpec | undefined;
            try {
                spec = parseSpec(parseJson(content));
                // Bé không tự thêm trang được trong DSL: dựng đủ số trang rubric đòi.
                if (course.tool === "SCRATCHJR") spec.pages = Math.max(1, (rubric.minPages as number | undefined) ?? 1);
                problems = problemsOf(course, lesson, spec, allowed);
            } catch (error) {
                problems = [(error as Error).message];
            }
            if (spec && !problems.length) {
                const { starter } = grade(course, lesson, spec);
                const needs = starter.score >= 1 ? ["the rubric already gives full score to the empty starter project, so it checks nothing the learner builds"] : [];
                const stem = `B${String(lesson.number).padStart(2, "0")}`;
                const starterSpec = { sprites: spec.sprites.map((sprite) => ({ name: sprite.name, scripts: [] })), pages: spec.pages };
                const files = course.tool === "SCRATCHJR"
                    ? [{ name: `${stem}-loi-giai.json`, data: Buffer.from(JSON.stringify(compileJr(spec))) }, { name: `${stem}-khoi-dau.json`, data: Buffer.from(JSON.stringify(compileJr(starterSpec))) }]
                    : [{ name: `${stem}-loi-giai.sb3`, data: sb3(spec) }, { name: `${stem}-khoi-dau.sb3`, data: sb3(starterSpec) }];
                return { lesson: lesson.number, files, problems: needs, solution: spec };
            }
            const shown = problems.slice(0, 6).map((problem) => problem.slice(0, 600));
            last = shown.join("; ");
            messages.push({ role: "assistant", content }, { role: "user", content: `The project failed server checks. Fix these exact problems and return the full corrected JSON only:\n- ${shown.join("\n- ")}` });
        }
        return { lesson: lesson.number, files: [], problems: [`no valid solution project after 3 tries: ${last}`] };
    };

    const projects = await mapLimit(lessons.filter((lesson) => lesson.rubric), Math.max(1, Math.floor(options.concurrency ?? 4) || 4), one);
    // Hai bài cùng một lời giải = dự án mẫu lặp lại (T9: không dự án nào trùng).
    const seen = new Map<string, number>();
    for (const project of projects) {
        if (!project.solution) continue;
        const lesson = lessons.find((l) => l.number === project.lesson)!;
        const key = grade(course, lesson, project.solution).key;
        if (seen.has(key)) project.problems.push(`same solution project as lesson ${seen.get(key)}`);
        else seen.set(key, project.lesson);
    }
    return { projects, usage };
}

/** Gắn lỗi dự án mẫu vào bài để khoá không xuất bản được khi còn lỗi. */
export function applySampleProjects(course: Course, result: SampleProjectsResult): void {
    const tag = course.language === "en" ? "NEEDS REVIEW" : "CẦN KIỂM TRA";
    for (const project of result.projects) {
        const lesson = course.stages.flatMap((stage) => stage.lessons).find((l) => l.number === project.lesson)!;
        for (const problem of project.problems) lesson.needs_review.push(`[${tag}: lesson ${project.lesson}, sample project – ${problem}]`);
    }
    course.needs_review = collectNeedsReview(course);
    if (course.needs_review.length) course.publishable = false;
}

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { maskPii } from "../chat/pii.js";
import { logger } from "../logger.js";
import { config } from "../config.js";
import { parseJson } from "../evaluation/activity-generate.js";
import { streamChat, type LlmMessage } from "../llm/gateway.js";
import type { AuditCourse, AuditExam } from "./audit.js";
import type { Course, DslBlock, Exercise, Image, Test } from "./schema.js";
import { TOOL_PACKS, type CourseTool } from "./tools.js";
import jrArt from "../blocks/jr-art.json" with { type: "json" };

// T11 (A15): một model KHÁC model sinh khoá đọc lại từng bài/đề, đối chiếu sự thật về công cụ, chỉ ra lỗi kiểu mục 1.4
// (đáp án sai, đáp án nhiễu cũng đúng, ORDER 2 thứ tự, bịa menu/âm thanh, sai thời gian/hình học, hình mâu thuẫn script).
// Model chỉ được trỏ vào ô có thật và phải trích đúng chữ trong ô đó: code bỏ mọi lỗi không trích được (model bịa lỗi).

export const CROSS_CHECK_KINDS = ["WRONG_ANSWER", "DISTRACTOR_CORRECT", "MULTIPLE_ORDERS", "INVENTED", "TIMING_COUNT", "GEOMETRY", "IMAGE_MISMATCH", "INCONSISTENT_NAME"] as const;
export type CrossCheckKind = (typeof CROSS_CHECK_KINDS)[number];
export type ReviewItem = { id: string; text: string };
export type ReviewUnit = { where: string; title: string; items: ReviewItem[] };
export type CrossIssue = { where: string; item: string; kind: CrossCheckKind; quote: string; reason: string };
export type CrossCheckResult = { issues: CrossIssue[]; failed: string[]; dropped: number; usage: { promptTokens: number; completionTokens: number; calls: number; model: string } };
type Language = "vi" | "en";

const PROMPT_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../prompts/course-crosscheck.system.md");
let promptCache: { prompt: string; version: string } | null = null;
function crossCheckPrompt() {
    if (promptCache) return promptCache;
    const raw = readFileSync(PROMPT_FILE, "utf8");
    const version = /prompt_version:\s*([\w.-]+)/u.exec(raw)?.[1];
    if (!version) throw new Error("course-crosscheck.system.md is missing prompt_version");
    promptCache = { prompt: raw.replace(/^prompt_version:\s*[\w.-]+\s*$/mu, "").trim(), version };
    return promptCache;
}

const MAX_ITEM_CHARS = 4000;
const MAX_ISSUES_PER_UNIT = 8;
const clip = (text: string) => (text.length > MAX_ITEM_CHARS ? `${text.slice(0, MAX_ITEM_CHARS)}…` : text);

// Khối báo cáo lồng trong ô: in tên khối (không in opcode thô, model sẽ tưởng khối bịa).
function valueText(value: unknown, tool: CourseTool, language: Language): string {
    if (!value || typeof value !== "object" || Array.isArray(value)) return JSON.stringify(value);
    const block = value as DslBlock;
    // Ô biến không có tên khối trong danh mục: in như trên màn hình, không thì model kiểm chéo tưởng khối bịa.
    if (block.opcode === "data_variable") return `(${language === "vi" ? "biến" : "variable"} ${JSON.stringify(block.inputs?.VARIABLE ?? "")})`;
    const inner = Object.entries(block.inputs ?? {}).map(([key, v]) => `${key}=${valueText(v, tool, language)}`);
    return `(${TOOL_PACKS[tool].label(block.opcode, language)}${inner.length ? ` ${inner.join(", ")}` : ""})`;
}

function blockLine(block: DslBlock, tool: CourseTool, language: Language, depth: number): string[] {
    const pad = "  ".repeat(depth);
    const label = TOOL_PACKS[tool].label(block.opcode, language);
    const nested: string[] = [];
    const values = Object.entries(block.inputs ?? {}).map(([key, value]) => {
        if (Array.isArray(value)) {
            // Nhánh "nếu không thì" phải tách khỏi nhánh "thì", không thì hai nhánh trông như một (review 20/12).
            if (key !== "SUBSTACK") nested.push(`${pad}  ${key === "SUBSTACK2" ? (language === "vi" ? "nếu không thì:" : "else:") : `${key}:`}`);
            nested.push(...value.flatMap((inner) => blockLine(inner, tool, language, depth + 1)));
            return `${key}=[…]`;
        }
        return `${key}=${valueText(value, tool, language)}`;
    });
    return [`${pad}[${label}]${values.length ? ` ${values.join(", ")}` : ""}`, ...nested];
}

function imageText(image: Image, tool: CourseTool, language: Language): string {
    if (image.kind === "blocks") {
        const scripts = image.source.dsl.scripts.map((script, i) => [`Script ${i + 1}:`, ...script.flatMap((block) => blockLine(block, tool, language, 1))].join("\n"));
        return `Image (block script). Caption: ${image.caption}\n${scripts.join("\n")}`;
    }
    if (image.kind === "screenshot") return `Image (screenshot). Caption: ${image.caption}\nScenario: ${image.source.scenario}`;
    return `Image (stage). Caption: ${image.caption}\nShows: ${image.source.description}`;
}

const exerciseText = (exercise: Exercise) => [
    `${exercise.type}: ${exercise.question}`,
    `Correct answer (as marked): ${exercise.answer}`,
    ...(exercise.distractors.length ? [`Wrong options (as marked): ${exercise.distractors.map((d) => JSON.stringify(d)).join(" | ")}`] : []),
].join("\n");

const testUnit = (where: string, title: string, test: Test): ReviewUnit => ({ where, title, items: test.questions.map((question, i) => ({ id: `Q${i + 1}`, text: exerciseText(question) })) });

/** Khoá do course builder sinh: mỗi bài một đơn vị, mỗi đề một đơn vị, Thực hành chặng, chặng cuối (đề thực hành + dự án tốt nghiệp). */
export function unitsFromCourse(course: Course): ReviewUnit[] {
    const units: ReviewUnit[] = [];
    for (const [stageIndex, stage] of course.stages.entries()) {
        for (const lesson of stage.lessons) {
            const items: ReviewItem[] = [{ id: "THEORY", text: lesson.theory }];
            lesson.steps.forEach((step, i) => items.push({ id: `STEP${i + 1}`, text: `${step.text}${step.image_id ? `\n(uses image ${step.image_id})` : ""}` }));
            lesson.images.forEach((image) => items.push({ id: `IMG:${image.id}`, text: imageText(image, course.tool, course.language) }));
            lesson.exercises.forEach((exercise, i) => items.push({ id: `EX${i + 1}`, text: exerciseText(exercise) }));
            lesson.extensions.forEach((extension, i) => items.push({ id: `EXT${i + 1}`, text: extension.text }));
            if (lesson.sample_project) items.push({ id: "PROJECT", text: `${lesson.sample_project.description}${lesson.rubric ? `\nRubric: ${JSON.stringify(lesson.rubric)}` : ""}` });
            units.push({ where: `lesson ${lesson.number}`, title: lesson.title, items: items.filter((item) => item.text.trim()) });
        }
        units.push(testUnit(`stage ${stageIndex + 1} test`, stage.title, stage.stage_test));
        const p = stage.practice;
        if (p) units.push({ where: `stage ${stageIndex + 1} practice`, title: p.title, items: [
            { id: "TASK", text: p.task },
            { id: "LEVELS", text: `Good: ${p.levels.good}\nPass: ${p.levels.pass}\nRetry: ${p.levels.retry}\nRubric: ${JSON.stringify(p.rubric)}` },
        ].filter((item) => item.text.trim()) });
    }
    if (course.certificate_exam) units.push(testUnit("certificate exam", course.title, course.certificate_exam));
    const final = course.final;
    if (final) units.push({ where: "final", title: course.title, items: [
        ...final.cert_practicals.map((p, i) => ({ id: `PRACTICAL${i + 1}`, text: `${p.title}\n${p.task}\nTeacher criteria: ${p.teacher_criteria}\nRubric: ${JSON.stringify(p.rubric)}` })),
        { id: "CAPSTONE", text: `${final.capstone.title}\n${final.capstone.task}\n${final.capstone.criteria.map((c) => `- ${c.name}: ${c.description}`).join("\n")}\nRubric: ${JSON.stringify(final.capstone.rubric)}` },
    ] });
    return units;
}

function auditExamUnit(exam: AuditExam): ReviewUnit {
    const items: ReviewItem[] = exam.questions.map((question, i) => ({
        id: `Q${i + 1}`,
        text: `${question.type}: ${question.text}${question.wrongOptions?.length ? `\nWrong options (as marked): ${question.wrongOptions.map((d) => JSON.stringify(d)).join(" | ")}` : ""}`,
    }));
    exam.practical?.forEach((practical, i) => items.push({ id: `PRACTICAL${i + 1}`, text: `${practical.title}\n${practical.text}` }));
    return { where: exam.code || exam.title, title: exam.title, items };
}

/** Khoá đã có (thư mục import, bản sao lưu prod): để chạy kiểm chéo trên khoá làm tay khi nghiệm thu. */
export function unitsFromAudit(course: AuditCourse): ReviewUnit[] {
    const units: ReviewUnit[] = [];
    for (const stage of course.stages) {
        for (const lesson of stage.lessons) {
            const items: ReviewItem[] = lesson.sections.map((section, i) => ({ id: `SEC${i + 1}`, text: `${section.heading}\n${section.markdown}` }));
            lesson.exercises.forEach((exercise, i) => items.push({
                id: `EX${i + 1}`,
                text: `${exercise.type}: ${exercise.text}${exercise.wrongOptions?.length ? `\nWrong options (as marked): ${exercise.wrongOptions.map((d) => JSON.stringify(d)).join(" | ")}` : ""}`,
            }));
            units.push({ where: lesson.code, title: lesson.title, items: items.filter((item) => item.text.trim()) });
        }
        if (stage.checkpoint) units.push(auditExamUnit(stage.checkpoint));
        if (stage.practice) units.push(auditExamUnit(stage.practice));
    }
    // Thi thử/chứng chỉ bốc lại câu của đề chặng: chỉ phần thực hành là mới.
    for (const exam of course.exams) if (exam.practical?.length) units.push({ ...auditExamUnit({ ...exam, questions: [] }) });
    return units;
}

/** Danh mục công cụ để đối chiếu "có thật hay bịa": tên khối in trên khối, nhân vật/nền/âm thanh có sẵn (Jr). */
function toolCatalogue(tool: CourseTool, language: Language) {
    const pack = TOOL_PACKS[tool];
    const blocks = [...pack.eventIds, ...pack.blockIds].map((id) => pack.label(id, language));
    if (tool !== "SCRATCHJR") return { blocks };
    return {
        blocks,
        characters: jrArt.characters.map((c) => ({ name: c.name, sounds: c.sounds })),
        backgrounds: jrArt.backgrounds,
        sound_menu: `${jrArt.defaultSound} plus the selected character's own sounds and sounds the student records`,
    };
}

// So trích dẫn dễ dãi: bỏ dấu câu/ngoặc kép/khoảng trắng thừa, không phân biệt hoa thường; KHÔNG bỏ dấu tiếng Việt (đổi dấu = đổi chữ).
const loose = (text: string) => text.normalize("NFC").toLocaleLowerCase("vi").replace(/[\s"'“”‘’`«»()[\]{}.,;:!?…*_#>|-]+/gu, " ").trim();

// Nhãn server tự ghi ("Correct answer (as marked):", "MCQ:", "Image (stage).") không phải chữ của bài: trích chúng không tính là trích đúng.
const withoutScaffold = (text: string) => text.replace(/^(?:Correct answer \(as marked\)|Wrong options \(as marked\)|Caption|Scenario|Shows|Script \d+|[A-Z_]+):\s?/gmu, "").replace(/^Image \((?:block script|screenshot|stage)\)\.\s?/gmu, "");

export function validIssues(raw: unknown, unit: ReviewUnit): { issues: CrossIssue[]; dropped: number } {
    const list = raw && typeof raw === "object" && Array.isArray((raw as { issues?: unknown }).issues) ? (raw as { issues: unknown[] }).issues : null;
    if (!list) throw new Error("cross-check output has no issues array");
    const byId = new Map(unit.items.map((item) => [item.id, item]));
    const issues: CrossIssue[] = [];
    let dropped = 0;
    for (const entry of list) {
        const value = entry && typeof entry === "object" ? entry as Record<string, unknown> : {};
        const item = typeof value.item === "string" ? byId.get(value.item.trim()) : undefined;
        const kind = CROSS_CHECK_KINDS.find((k) => k === value.kind);
        const quote = typeof value.quote === "string" ? value.quote.trim() : "";
        const reason = typeof value.reason === "string" ? value.reason.replace(/\s+/gu, " ").replace(/[[\]]/gu, "").trim() : "";
        const core = loose(withoutScaffold(quote));
        const quoted = !!item && core.length >= 2 && loose(withoutScaffold(item.text)).includes(core);
        if (!item || !kind || !quoted || reason.length < 8 || issues.some((issue) => issue.item === item.id && issue.kind === kind)) {
            dropped++;
            continue;
        }
        issues.push({ where: unit.where, item: item.id, kind, quote: quote.slice(0, 200), reason: reason.slice(0, 300) });
    }
    return { issues: issues.slice(0, MAX_ISSUES_PER_UNIT), dropped: dropped + Math.max(0, issues.length - MAX_ISSUES_PER_UNIT) };
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out = new Array<R>(items.length);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            out[index] = await fn(items[index]!);
        }
    }));
    return out;
}

export async function crossCheckUnits(
    units: ReviewUnit[],
    context: { tool: CourseTool; language: Language; facts?: string; source?: string },
    options: { model?: string; concurrency?: number; signal?: AbortSignal } = {},
): Promise<CrossCheckResult> {
    const { prompt, version } = crossCheckPrompt();
    const model = options.model ?? config.llm.crossCheckModel;
    if (model === config.llm.moovAppModel) throw new Error(`cross-check model ${model} is the course generator model; set CROSSCHECK_MODEL to a different model`);
    const usage = { promptTokens: 0, completionTokens: 0, calls: 0, model };
    const pack = TOOL_PACKS[context.tool];
    const shared = {
        prompt_version: version,
        tool: pack.displayName,
        course_language: context.language,
        tool_facts: maskPii([pack.facts, context.facts ?? ""].filter(Boolean).join("\n\n")).masked,
        catalogue: toolCatalogue(context.tool, context.language),
        ...(context.source ? { source_excerpt: maskPii(context.source).masked.slice(0, 12000) } : {}),
    };
    const results = await mapLimit(units, Math.max(1, Math.min(4, Math.floor(options.concurrency ?? 4) || 4)), async (unit) => {
        if (!unit.items.length) return { issues: [] as CrossIssue[], dropped: 0, failed: false };
        // Che SĐT/email TRƯỚC khi cắt: cắt trước thì số bị cụt còn 7 chữ số, không khớp mẫu che nữa.
        const data = { ...shared, unit: { where: maskPii(unit.where).masked, title: maskPii(unit.title).masked, items: unit.items.map((item) => ({ id: item.id, text: clip(maskPii(item.text).masked) })) } };
        const messages: LlmMessage[] = [
            { role: "system", content: prompt },
            { role: "user", content: `<data type="course_crosscheck">${JSON.stringify(data).replace(/</gu, "\\u003c")}</data>\nReview this unit. Return only the JSON object.` },
        ];
        // Model lỗi/JSON hỏng: thử lại 1 lần, vẫn hỏng thì đơn vị này ghi "chưa kiểm chéo được" (không xuất bản được) thay vì coi là sạch.
        for (let attempt = 0; attempt < 2; attempt++) {
            options.signal?.throwIfAborted();
            usage.calls++;
            try {
                const result = await streamChat({ purpose: "course-crosscheck", model, messages, thinking: true, maxTokens: 9000, jsonMode: true, signal: options.signal, fallback: false });
                usage.promptTokens += result.usage.promptTokens;
                usage.completionTokens += result.usage.completionTokens;
                return { ...validIssues(parseJson(result.content), unit), failed: false };
            } catch (error) {
                if (options.signal?.aborted) throw error;
                logger.warn({ where: unit.where, attempt, err: String((error as Error)?.message ?? error).slice(0, 200) }, "course cross-check unit failed");
            }
        }
        return { issues: [] as CrossIssue[], dropped: 0, failed: true };
    });
    return {
        issues: results.flatMap((r) => r.issues),
        failed: units.filter((_, i) => results[i]!.failed).map((unit) => unit.where),
        dropped: results.reduce((sum, r) => sum + r.dropped, 0),
        usage,
    };
}

const tag = (language: Language, reason: string) => (language === "vi" ? `[CẦN KIỂM TRA: ${reason}]` : `[NEEDS REVIEW: ${reason}]`);
const itemName = (issue: CrossIssue) => `${issue.where}, ${issue.item}`;

/** Gắn thẻ vào đúng bài (needs_review của bài) hoặc vào needs_review của khoá cho đề; đơn vị không kiểm được cũng gắn thẻ. */
export function applyCrossCheck(course: Course, result: Pick<CrossCheckResult, "issues" | "failed">): void {
    const lessons = new Map(course.stages.flatMap((stage) => stage.lessons).map((lesson) => [`lesson ${lesson.number}`, lesson]));
    for (const issue of result.issues) {
        const text = tag(course.language, `${itemName(issue)} – ${issue.reason}`);
        const lesson = lessons.get(issue.where);
        if (lesson) lesson.needs_review.push(text);
        else course.needs_review.push(text);
    }
    for (const where of result.failed) {
        const reason = course.language === "vi" ? `${where} chưa được kiểm chéo (model kiểm lỗi)` : `${where} was not cross-checked (checker model failed)`;
        const lesson = lessons.get(where);
        (lesson ? lesson.needs_review : course.needs_review).push(tag(course.language, reason));
    }
}

export function formatCrossCheckReport(title: string, result: CrossCheckResult): string {
    const lines = [`# Kiểm chéo: ${title}`, "", `Model: ${result.usage.model}. Lượt gọi: ${result.usage.calls}. Lỗi nghi ngờ: ${result.issues.length}. Bị bỏ vì không trích đúng chữ: ${result.dropped}.`, ""];
    if (result.failed.length) lines.push(`Chưa kiểm được: ${result.failed.join(", ")}`, "");
    const groups = new Map<string, CrossIssue[]>();
    for (const issue of result.issues) groups.set(issue.where, [...(groups.get(issue.where) ?? []), issue]);
    for (const [where, issues] of groups) {
        lines.push(`## ${where}`);
        for (const issue of issues) lines.push(`- **${issue.kind}** (${issue.item}) «${issue.quote}»: ${issue.reason}`);
        lines.push("");
    }
    return `${lines.join("\n").trim()}\n`;
}

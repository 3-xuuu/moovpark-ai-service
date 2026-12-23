import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Value } from "@sinclair/typebox/value";
import { checkCourse, collectNeedsReview, type Problem } from "../src/course-build/check.js";
import { auditCourse, formatAuditReport, loadImportDir, loadProdBackup, parseKhoi1 } from "../src/course-build/audit.js";
import { Course, CourseSpec, type Course as CourseT, type CourseSpec as CourseSpecT } from "../src/course-build/schema.js";

const fail = (message: string): never => { throw new Error(message); };
const readJson = (file: string): unknown => JSON.parse(readFileSync(path.resolve(file), "utf8"));
const printProblems = (problems: Problem[]) => {
    if (!problems.length) return console.log("Problems: none");
    const groups = new Map<string, Problem[]>();
    for (const problem of problems) groups.set(problem.code, [...(groups.get(problem.code) ?? []), problem]);
    for (const [code, items] of groups) {
        console.log(`${code} (${items.length})`);
        for (const item of items) console.log(`  ${item.where}: ${item.message}`);
    }
};

const option = (name: string) => {
    const index = process.argv.indexOf(name, 3);
    return index < 0 ? undefined : process.argv[index + 1];
};
const toolOf = (value: string | undefined) => value === "scratchjr" ? "SCRATCHJR" as const : value === "appinventor" ? "APPINVENTOR" as const : value === "scratch3" || value === undefined ? "SCRATCH3" as const : fail("--tool must be scratch3, scratchjr, or appinventor");
const vnd = async (usage: { promptTokens: number; completionTokens: number; model: string }) => {
    const { costUsd } = await import("../src/llm/cost.js");
    return (costUsd({ promptTokens: usage.promptTokens, cachedTokens: 0, completionTokens: usage.completionTokens }, usage.model) * 26000).toFixed(2);
};

/** Khoá có sẵn để soát/kiểm chéo: --import <dir> hoặc --prod <tree.json> <activities.json>. */
function loadExisting() {
    const importDir = option("--import");
    const prodIndex = process.argv.indexOf("--prod", 3);
    const tool = toolOf(option("--tool"));
    if (!!importDir === (prodIndex >= 0)) fail("Use exactly one of --import <dir> or --prod <tree.json> <activities.json>");
    if (prodIndex >= 0 && tool !== "SCRATCH3") fail("--prod backups use the SCRATCH3 tool");
    return importDir
        ? loadImportDir(importDir, tool)
        : loadProdBackup(process.argv[prodIndex + 1] ?? fail("--prod requires a tree file"), process.argv[prodIndex + 2] ?? fail("--prod requires an activities file"));
}

async function main() {
    const [command, file, ...args] = process.argv.slice(2);
    if (command === "crosscheck") {
        const { crossCheckUnits, formatCrossCheckReport, unitsFromAudit, unitsFromCourse } = await import("../src/course-build/crosscheck.js");
        const facts = option("--facts") ? readFileSync(path.resolve(option("--facts")!), "utf8") : undefined;
        const model = option("--model");
        const outFile = option("--out");
        let title: string;
        let units;
        let context: { tool: "SCRATCH3" | "SCRATCHJR"; language: "vi" | "en" };
        if (file && !file.startsWith("--")) {
            const course = readJson(file);
            if (!Value.Check(Course, course)) fail("Invalid Course JSON");
            const built = course as CourseT;
            title = built.title;
            units = unitsFromCourse(built);
            context = { tool: built.tool, language: built.language };
        } else {
            const course = loadExisting();
            title = course.title;
            units = unitsFromAudit(course);
            context = { tool: course.tool ?? "SCRATCH3", language: "vi" };
        }
        const only = option("--only");
        if (only) units = units.filter((unit) => only.split(",").includes(unit.where));
        const result = await crossCheckUnits(units, { ...context, ...(facts ? { facts } : {}) }, { ...(model ? { model } : {}) });
        const report = formatCrossCheckReport(title, result);
        if (outFile) writeFileSync(path.resolve(outFile), report);
        else process.stdout.write(report);
        console.log(`${units.length} unit(s); ${result.issues.length} issue(s); ${result.dropped} dropped; failed: ${result.failed.length}; calls ${result.usage.calls}; ${result.usage.promptTokens}+${result.usage.completionTokens} tokens; cost ${await vnd(result.usage)} VND (${result.usage.model})`);
        return;
    }
    if (command === "audit") {
        const khoi1File = option("--khoi1");
        const outFile = option("--out");
        const course = loadExisting();
        if (khoi1File) {
            const settings = parseKhoi1(readFileSync(path.resolve(khoi1File), "utf8"));
            course.ageMax = settings.ageMax;
            course.maxNewPerLesson = settings.maxNewPerLesson;
            course.desiredLessons = settings.desiredLessons;
            course.knownErrors = settings.knownErrors;
        }
        const problems = auditCourse(course);
        const report = formatAuditReport(course, problems);
        if (outFile) writeFileSync(path.resolve(outFile), report);
        else process.stdout.write(report);
        const warnings = problems.filter((problem) => problem.code === "UNTAUGHT_OPTION_WARNING").length;
        const errors = problems.length - warnings;
        console.log(`${errors} problem(s), ${warnings} warning(s)${outFile ? `; report: ${path.resolve(outFile)}` : ""}`);
        if (errors) process.exitCode = 1;
        return;
    }
    if (command === "build" && file) {
        const { buildCourse } = await import("../src/course-build/pipeline.js");
        const raw = readJson(file);
        const toolOption = args.indexOf("--tool");
        if (toolOption >= 0) {
            const value = args[toolOption + 1];
            if (value !== "scratch3" && value !== "scratchjr" && value !== "appinventor") fail("--tool must be scratch3, scratchjr, or appinventor");
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("Invalid CourseSpec JSON");
            (raw as Record<string, unknown>).tool = value === "scratchjr" ? "SCRATCHJR" : value === "appinventor" ? "APPINVENTOR" : "SCRATCH3";
        }
        // T5: giáo trình cũ đi riêng (không nhét vào brief): --source <file> đọc như sources/extract (chữ, không ảnh).
        const sourceArg = args.indexOf("--source");
        if (sourceArg >= 0) {
            const { detectKind, extractText } = await import("../src/kb/extract.js");
            const sourceFile = path.resolve(args[sourceArg + 1] ?? fail("--source requires a file"));
            const bytes = readFileSync(sourceFile);
            const kind = detectKind(sourceFile, undefined, bytes) ?? fail("--source: unsupported file type");
            (raw as Record<string, unknown>).source = { text: (await extractText(bytes, kind)).slice(0, 100000) };
        }
        if (!Value.Check(CourseSpec, raw)) fail("Invalid CourseSpec JSON");
        const result = await buildCourse(raw as CourseSpecT, { crossCheck: !args.includes("--no-crosscheck") });
        if (!Value.Check(Course, result.course)) fail("The assembled course does not match the Course schema");
        const outArg = args.indexOf("--out");
        const target = outArg >= 0 ? args[outArg + 1] : path.resolve(path.dirname(path.resolve(file)), "course.json");
        if (!target) fail("--out requires a file path");
        writeFileSync(path.resolve(target), `${JSON.stringify(result.course, null, 2)}\n`);
        const reportFile = path.resolve(target).replace(/\.json$/u, "") + ".report.md";
        writeFileSync(reportFile, result.report);
        console.log(`Wrote ${path.resolve(target)} and ${reportFile}`);
        printProblems(result.problems);
        console.log(`Needs review: ${result.course.needs_review.length ? result.course.needs_review.join("; ") : "none"}`);
        console.log(`Publishable: ${result.course.publishable ? "yes" : "no"}`);
        console.log(`Calls: ${result.usage.calls}; tokens: ${result.usage.promptTokens} prompt + ${result.usage.completionTokens} completion; cost: ${await vnd(result.usage)} VND`);
        if (result.crossCheck) console.log(`Cross-check (${result.crossCheck.usage.model}): ${result.crossCheck.issues.length} issue(s), ${result.crossCheck.dropped} dropped, failed: ${result.crossCheck.failed.join(", ") || "none"}; calls ${result.crossCheck.usage.calls}; cost: ${await vnd(result.crossCheck.usage)} VND`);
        return;
    }
    if (command === "check" && file) {
        const course = readJson(file);
        if (!Value.Check(Course, course)) fail("Invalid Course JSON");
        const problems = checkCourse(course as CourseT);
        printProblems(problems);
        const review = collectNeedsReview(course);
        console.log(`Needs review: ${review.length ? review.join("; ") : "none"}`);
        if (problems.length) process.exitCode = 1;
        return;
    }
    if (command === "projects" && file) {
        // T9: lời giải + bài khởi đầu cho mỗi bài có rubric, chấm bằng bản chép luật moov-app.
        // Import muộn như build: gateway đọc cấu hình LLM, check/audit chạy không cần khoá.
        const { applySampleProjects, buildSampleProjects } = await import("../src/course-build/sample-projects.js");
        const { costUsd } = await import("../src/llm/cost.js");
        const course = readJson(file);
        if (!Value.Check(Course, course)) fail("Invalid Course JSON");
        const outIndex = args.indexOf("--out");
        const dir = outIndex >= 0 ? args[outIndex + 1] ?? fail("--out requires a directory") : fail("projects needs --out <dir>");
        const result = await buildSampleProjects(course as CourseT);
        mkdirSync(dir, { recursive: true });
        for (const project of result.projects) for (const f of project.files) writeFileSync(path.join(dir, f.name), f.data);
        applySampleProjects(course as CourseT, result);
        writeFileSync(path.join(dir, "course-with-projects.json"), JSON.stringify(course, null, 1));
        const bad = result.projects.filter((project) => project.problems.length);
        console.log(`Projects: ${result.projects.length - bad.length}/${result.projects.length} ok`);
        for (const project of bad) console.log(`  lesson ${project.lesson}: ${project.problems.join("; ")}`);
        console.log(`Calls: ${result.usage.calls}; cost: ${(costUsd({ promptTokens: result.usage.promptTokens, cachedTokens: 0, completionTokens: result.usage.completionTokens }, result.usage.model) * 26000).toFixed(2)} VND`);
        if (bad.length) process.exitCode = 1;
        return;
    }
    fail("Usage: npx tsx evals/course-build.ts build <spec.json> [--tool scratch3|scratchjr|appinventor] [--source <old-course file>] [--out course.json] [--no-crosscheck] | crosscheck (<course.json> | --import <dir> | --prod <tree.json> <activities.json>) [--tool] [--facts <file>] [--model <id>] [--only <where,...>] [--out report.md] | check <course.json> | projects <course.json> --out <dir> | audit (--import <dir> | --prod <tree.json> <activities.json>) [--tool scratch3|scratchjr|appinventor] [--khoi1 <file>] [--out report.md]");
}

main().catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
});
